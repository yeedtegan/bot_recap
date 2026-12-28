#!/usr/bin/env node
// Builds a vertical (9:16) recap video from a script: narration (TTS) + clips from the source video
// + caption PNGs + background music. See ../SKILL.md.
//
// script.json: [{ "src": "02:04" | ["02:04", "02:31"], "text": "...", "rate"?: n }] — src dạng mảng = mỗi câu 1 cảnh.
// node build.cjs --script script.json --src film.mp4 --out recap.mp4 \
//   [--title "DÒNG 1|DÒNG 2"] [--music file.mp3|none] [--work dir] [--only N]
//   [--delogo x,y,w,h[;x,y,w,h…]]  fractions of the source frame: logos / watermarks to erase (ffmpeg delogo — filled from
//                      the surrounding pixels, no visible box). Several regions: separate with ";" or repeat --delogo.
//                      Off unless given.
//   [--blur x,y,w,h]   fractions of the source frame to blur out (burned-in subtitles in the MIDDLE of the frame, typical
//                      of vertical reels) — keeps the whole picture instead of cropping it away. Same band as subs.sh.
//   Vertical source (9:16): default crop 0,0,1,1 (whole frame), NO title (--title ignored), the frame fills the full width
//   (9:16 = full screen), captions over the lower part of the picture — or exactly over the --blur band (the burned-in
//   subtitles), so the new captions cover the old ones; horizontal source: as below.
//   [--crop x,y,w,h]   fractions of the source frame shown in the middle (horizontal default .125,0,.75,.8:
//                      centre 3/4 of the width, top 80% so burned-in subtitles are cut off)
// Env: TTS_URL (default http://207.148.72.198:8000, "linh" = macOS voice Linh (Linux: edge-tts vi-VN-HoaiMyNeural),
// "edge:en-US-AvaNeural" = Microsoft voice via edge-tts), TTS_VOICE
// (default "Ngọc Huyền"), TTS_SPEED (default 1.15), MUSIC_LUFS (default -33: every music track is gain-matched to this
// loudness under the voice — same level Interloper had at the old fixed volume 0.24), MUSIC_VOLUME (extra multiplier, default 1),
// SOURCE_VOLUME (default 0: the source's dialogue is not heard), TTS_URLS (nhiều máy TTS, ngăn bởi dấu phẩy — mỗi câu tới
// máy rảnh nhất; không đặt = TTS_URL), TTS_SLOTS (câu cùng lúc tới 1 máy TTS từ máy này; mặc định = workers máy TTS báo,
// chưa biết thì 1; 0 = tắt khoá), TTS_COOLDOWN_S (180: máy lỗi nghỉ), TTS_LOCK_DIR (default <tmp>/recap-tts-lock)
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const sharp = require(path.join(__dirname, '..', 'node_modules', 'sharp'));

const arg = (name, def) => {
	const i = process.argv.indexOf(`--${name}`);
	return i > -1 ? process.argv[i + 1] : def;
};
const SCRIPT = arg('script');
const SRC = arg('src');
const OUT = arg('out');
if (!SCRIPT || !SRC || !OUT) {
	console.error('usage: build.cjs --script script.json --src film.mp4 --out recap.mp4 [--title "A|B"] [--music f|none]');
	process.exit(2);
}
const TITLE = arg('title', '').split('|').filter(Boolean);
// Mặc định KHÔNG ghép nhạc nền (chỉ lời dẫn); chỉ ghép khi truyền rõ --music file.mp3
const MUSIC = arg('music', 'none');
const WORK = path.resolve(arg('work', path.join(path.dirname(path.resolve(OUT)), '.recap-work-' + path.basename(OUT, '.mp4'))));
const only = arg('only') !== undefined ? Number(arg('only')) : null;
const CROP_ARG = arg('crop');
const BLUR_ARG = arg('blur');
/** Mọi vùng --delogo (lặp tham số hoặc ngăn bằng ";"), toạ độ tỉ lệ khung gốc. */
const DELOGO = process.argv
	.flatMap((a, i) => (a === '--delogo' ? [process.argv[i + 1] ?? ''] : []))
	.flatMap((v) => v.split(';'))
	.map((v) => v.split(',').map(Number))
	.filter((r) => r.length === 4 && r.every(Number.isFinite) && r[2] > 0 && r[3] > 0);

const TTS_URL = (process.env.TTS_URL ?? 'http://207.148.72.198:8000').replace(/\/$/, '');
/** "linh" = macOS voice (say). Not on macOS (Linux VPS) → Microsoft vi-VN-HoaiMyNeural through edge-tts instead. */
const WANT_LINH = TTS_URL.toLowerCase() === 'linh';
const USE_LINH = WANT_LINH && process.platform === 'darwin';
/** TTS_URL=edge:<voice> uses Microsoft voices through edge-tts (English etc.), e.g. edge:en-US-AvaNeural */
const EDGE_VOICE = TTS_URL.startsWith('edge:') ? TTS_URL.slice(5) : WANT_LINH && !USE_LINH ? 'vi-VN-HoaiMyNeural' : null;
if (WANT_LINH && !USE_LINH) console.error('TTS_URL=linh needs macOS — using edge-tts vi-VN-HoaiMyNeural');
const EDGE_TTS = path.join(process.env.HOME, '.local/bin/edge-tts');
const TTS_VOICE = EDGE_VOICE ?? process.env.TTS_VOICE ?? 'Ngọc Huyền';
const TTS_SPEED = Number(process.env.TTS_SPEED ?? 1.15);
const MUSIC_VOLUME = Number(process.env.MUSIC_VOLUME ?? 1);
const MUSIC_LUFS = Number(process.env.MUSIC_LUFS ?? -33);
/** The source's own sound (dialogue, dub, music): off by default so only the narration and music are heard */
const SOURCE_VOLUME = Number(process.env.SOURCE_VOLUME ?? 0);

// Máy chủ TTS (VieNeu) dùng chung cho mọi máy recap; có thể có NHIỀU máy: TTS_URLS="http://a:8000,http://b:8000"
// (không đặt thì dùng TTS_URL). MỌI máy phải cùng model VieNeu + giọng — 1 video có thể ghép câu đọc từ nhiều máy.
// Mỗi câu: hỏi GET /health mọi máy (running, waiting, workers) → chọn máy rảnh nhất = (running + waiting) / workers.
// Máy không trả /health kịp (đang quá tải) vẫn được dùng nhưng xếp cuối.
// Khoá theo máy TTS, chung mọi bản dựng trên máy recap này: <TTS_LOCK_DIR>/<máy>/slot-N (mkdir nguyên tử + file owner
// "<pid> <ms>"), mỗi máy TTS tối đa `workers` câu cùng lúc (TTS_SLOTS ghi đè; 0 = tắt khoá); giữ trong 1 câu rồi trả.
// Hết chỗ ở mọi máy → chờ khoá. Tiến trình chết giữa chừng → khoá dọn khi pid không còn sống / giữ quá TTS_LOCK_STALE_MIN phút.
// Máy lỗi (hết giờ, 429/503, file rỗng) → nghỉ TTS_COOLDOWN_S giây (file <máy>/cooldown, mọi bản dựng trên máy này đều thấy),
// câu đó chuyển ngay sang máy khác. Chỉ 1 máy: không hỏi /health, không cho nghỉ (như trước: thử lại có giãn cách).
const os = require('node:os');
const TTS_SERVERS = [...new Set((process.env.TTS_URLS || TTS_URL).split(/[\s,]+/).map((u) => u.replace(/\/$/, '')).filter((u) => /^https?:\/\//.test(u)))];
const TTS_SLOTS_ENV = process.env.TTS_SLOTS?.trim();
const TTS_LOCK_OFF = TTS_SLOTS_ENV !== undefined && TTS_SLOTS_ENV !== '' && Number(TTS_SLOTS_ENV) === 0;
const TTS_LOCK_DIR = process.env.TTS_LOCK_DIR || path.join(os.tmpdir(), 'recap-tts-lock');
const TTS_LOCK_STALE_MS = Number(process.env.TTS_LOCK_STALE_MIN ?? 15) * 60_000;
const TTS_COOLDOWN_MS = Number(process.env.TTS_COOLDOWN_S ?? 180) * 1000;
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const serverKey = (u) => u.replace(/^https?:\/\//, '').replace(/[^A-Za-z0-9.-]+/g, '_');
const serverName = (u) => u.replace(/^https?:\/\//, '');
/** Số câu cùng lúc tới 1 máy TTS từ máy recap này: TTS_SLOTS, không thì số workers máy TTS báo (chưa biết → 1). */
const slotsFor = (workers) =>
	TTS_SLOTS_ENV ? Math.max(1, Math.floor(Number(TTS_SLOTS_ENV)) || 1) : Math.max(1, Math.min(8, Math.floor(Number(workers)) || 1));
let heldTtsSlot = null;
const ttsUsed = new Map(); // máy → số câu đã đọc (in khi xong)
const knownWorkers = new Map();

function pidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e.code === 'EPERM';
	}
}

/** Khoá bỏ quên: chủ đã chết, giữ quá lâu, hoặc chưa kịp ghi owner mà đã cũ (chết ngay sau mkdir). */
function ttsLockStale(dir) {
	try {
		const [pid, at] = fs.readFileSync(path.join(dir, 'owner'), 'utf8').trim().split(/\s+/).map(Number);
		return !pidAlive(pid) || Date.now() - at > TTS_LOCK_STALE_MS;
	} catch {
		try {
			return Date.now() - fs.statSync(dir).mtimeMs > 30_000;
		} catch {
			return false; // vừa bị trả
		}
	}
}

function tryLock(dir) {
	try {
		fs.mkdirSync(dir);
		fs.writeFileSync(path.join(dir, 'owner'), `${process.pid} ${Date.now()}`);
		return true;
	} catch (e) {
		if (e.code !== 'EEXIST') throw e;
		if (ttsLockStale(dir)) fs.rmSync(dir, { recursive: true, force: true });
		return false;
	}
}

const cooldownFile = (u) => path.join(TTS_LOCK_DIR, serverKey(u), 'cooldown');
function cooldownUntil(u) {
	try {
		return Number(fs.readFileSync(cooldownFile(u), 'utf8')) || 0;
	} catch {
		return 0;
	}
}
function setCooldown(u) {
	fs.mkdirSync(path.dirname(cooldownFile(u)), { recursive: true });
	fs.writeFileSync(cooldownFile(u), String(Date.now() + TTS_COOLDOWN_MS));
}
function clearCooldown(u) {
	if (cooldownUntil(u)) fs.rmSync(cooldownFile(u), { force: true });
}

// Hỏi /health mọi máy song song (1 tiến trình node phụ, vì build chạy đồng bộ); máy không trả kịp → 30 s sau mới hỏi lại.
const PROBE = `const t=+process.argv[1];Promise.all(process.argv.slice(2).map(u=>fetch(u+'/health',{signal:AbortSignal.timeout(t)}).then(r=>r.ok?r.json():null).catch(()=>null))).then(a=>process.stdout.write(JSON.stringify(a)))`;
const healthSkipUntil = new Map();
let healthCache = { at: 0, map: new Map() };
function probeHealth() {
	const now = Date.now();
	if (now - healthCache.at < 2000) return healthCache.map;
	const ask = TTS_SERVERS.filter((u) => (healthSkipUntil.get(u) ?? 0) <= now);
	let res = [];
	if (ask.length)
		try {
			res = JSON.parse(execFileSync(process.execPath, ['-e', PROBE, '2500', ...ask], { timeout: 8000 }).toString());
		} catch {
			res = [];
		}
	const map = new Map();
	ask.forEach((u, i) => {
		const h = res[i];
		if (h && typeof h === 'object') {
			map.set(u, h);
			knownWorkers.set(u, h.workers);
		} else healthSkipUntil.set(u, now + 30_000);
	});
	healthCache = { at: Date.now(), map };
	return map;
}

/** Chọn máy TTS rảnh nhất còn chỗ (giữ khoá 1 chỗ của máy đó) — hết chỗ thì chờ. Trả về URL máy. */
function acquireTtsServer(id) {
	const t0 = Date.now();
	let lastLog = t0;
	for (;;) {
		const now = Date.now();
		const health = TTS_SERVERS.length > 1 ? probeHealth() : new Map();
		let pool = TTS_SERVERS.filter((u) => cooldownUntil(u) <= now);
		// Mọi máy đang nghỉ → dùng máy sắp hết nghỉ nhất (không đứng chờ suông)
		if (!pool.length) pool = [...TTS_SERVERS].sort((a, b) => cooldownUntil(a) - cooldownUntil(b)).slice(0, 1);
		const load = (u) => {
			const h = health.get(u);
			return h ? ((Number(h.running) || 0) + (Number(h.waiting) || 0)) / Math.max(1, Number(h.workers) || 1) : 1e6;
		};
		const order = pool.map((u) => [u, load(u) + Math.random() * 1e-3]).sort((a, b) => a[1] - b[1]).map(([u]) => u);
		for (const u of order) {
			if (TTS_LOCK_OFF) return u;
			fs.mkdirSync(path.join(TTS_LOCK_DIR, serverKey(u)), { recursive: true });
			for (let n = 0; n < slotsFor(knownWorkers.get(u)); n++) {
				const dir = path.join(TTS_LOCK_DIR, serverKey(u), `slot-${n}`);
				if (!tryLock(dir)) continue;
				heldTtsSlot = dir;
				const waited = Math.round((Date.now() - t0) / 1000);
				if (waited >= 5) console.error(`TTS: đoạn ${id} có khoá sau ${waited}s chờ`);
				return u;
			}
		}
		if (Date.now() - lastLog >= 60_000) {
			lastLog = Date.now();
			console.error(`TTS: đoạn ${id} đang chờ khoá (bản dựng khác trên máy này đang đọc) — ${Math.round((lastLog - t0) / 1000)}s`);
		}
		sleepMs(300 + Math.random() * 700);
	}
}

function releaseTtsSlot() {
	if (!heldTtsSlot) return;
	fs.rmSync(heldTtsSlot, { recursive: true, force: true });
	heldTtsSlot = null;
}
process.on('exit', () => {
	releaseTtsSlot();
	if (TTS_SERVERS.length > 1 && ttsUsed.size)
		console.error(`TTS: ${[...ttsUsed].map(([u, n]) => `${serverName(u)} ${n} câu`).join(', ')}`);
});

fs.mkdirSync(WORK, { recursive: true });
const segs = JSON.parse(fs.readFileSync(SCRIPT, 'utf8'));

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sec = (t) => String(t).split(':').reduce((a, b) => a * 60 + Number(b), 0);
const fmt = (x) => `${String(Math.floor(x / 60)).padStart(2, '0')}:${(x % 60).toFixed(0).padStart(2, '0')}`;
const probe = (f, what) =>
	execFileSync('ffprobe', ['-v', 'error', ...what, '-of', 'csv=p=0', f]).toString().trim();
const dur = (f) => Number(probe(f, ['-show_entries', 'format=duration']));

/**
 * Many tracks open with a long near-silent intro (Interloper: ~78 s, Exhilarate: ~27 s, Heroic Age: ~36 s), so a short
 * recap would have no audible music at all. Cut the leading silence (below -45 dB) into WORK/music-start.flac and loop
 * that, so the music is heard from the first second of the video. Returns the original file when it starts audibly.
 */
function musicFromFirstSound(file) {
	const log = require('node:child_process')
		.spawnSync('ffmpeg', ['-nostats', '-hide_banner', '-t', '240', '-i', file, '-af', 'silencedetect=noise=-45dB:d=0.3', '-f', 'null', '-'])
		.stderr.toString();
	const m = log.match(/silence_start: (-?[\d.]+)\s[\s\S]*?silence_end: ([\d.]+)/);
	const start = m && Number(m[1]) <= 0.05 ? Number(m[2]) : 0;
	if (start < 0.3) return file;
	const out = path.join(WORK, 'music-start.flac');
	execFileSync('ffmpeg', ['-y', '-v', 'error', '-ss', start.toFixed(3), '-i', file, '-vn', '-c:a', 'flac', out]);
	console.log('music', path.basename(file), 'skips', start.toFixed(1) + 's of silent intro');
	return out;
}

/** One line if it fits, else the most balanced two lines */
function wrap(text, max) {
	if (text.length <= max) return [text];
	const words = text.split(' ');
	let best = null;
	for (let i = 1; i < words.length; i++) {
		const a = words.slice(0, i).join(' ');
		const b = words.slice(i).join(' ');
		const score = Math.max(a.length, b.length);
		if (!best || score < best[0]) best = [score, [a, b]];
	}
	return best[1];
}

function textSvg(lines, { size, fill, stroke = 10, lineH = 1.25, width = 1080, height }) {
	const h = height ?? Math.ceil(lines.length * size * lineH + size);
	const tspans = lines
		.map((l, i) => `<tspan x="${width / 2}" dy="${i ? size * lineH : size * 1.05}">${esc(l)}</tspan>`)
		.join('');
	return Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${h}"><text font-family="Arial" font-weight="bold" font-size="${size}" fill="${fill}" stroke="#000" stroke-width="${stroke}" stroke-linejoin="round" paint-order="stroke" text-anchor="middle">${tspans}</text></svg>`
	);
}

/** Caption chunks: split at phrase breaks (incl. "…"), at most 9 words each */
/**
 * Cảnh của 1 đoạn: `src` là 1 mốc ("02:04") hoặc mảng mốc (["02:04", "05:31"] — mỗi câu kể 1 cảnh). Chia thời lượng đọc
 * `total` cho các cảnh: số câu = số mốc → theo độ dài từng câu (câu k ↔ mốc k); không thì chia đều.
 */
function shots(s, total) {
	const srcs = (Array.isArray(s.src) ? s.src : [s.src]).filter((x) => x !== undefined && x !== null && String(x).trim() !== '');
	if (!srcs.length) throw new Error(`đoạn thiếu src: ${String(s.text).slice(0, 60)}`);
	const sentences = String(s.text).split(/(?<=[.?!…])\s+/).filter((x) => x.trim());
	const weight = sentences.length === srcs.length ? sentences.map((x) => x.length + 6) : srcs.map(() => 1);
	const sum = weight.reduce((a, b) => a + b, 0);
	return srcs.map((src, k) => ({ at: sec(src), d: (total * weight[k]) / sum }));
}

function chunks(text) {
	const out = [];
	for (const phrase of text.split(/(?<=[.,:?!…])\s+/)) {
		const words = phrase.split(' ');
		const n = Math.ceil(words.length / 9);
		const per = Math.ceil(words.length / n);
		for (let i = 0; i < words.length; i += per) out.push(words.slice(i, i + per).join(' '));
	}
	return out;
}

function ttsServer(id, s, voice) {
	// One request per piece; a 0.45 s pause wherever the script has "…"
	const pieces = s.text.split(/…\s*/).filter(Boolean);
	const files = pieces.map((piece, k) => {
		const body = path.join(WORK, `req-${id}-${k}.json`);
		const out = path.join(WORK, `tts-${id}-${k}.${EDGE_VOICE ? 'mp3' : 'wav'}`);
		const request = JSON.stringify({ text: piece, voice: TTS_VOICE });
		// Raw speech is cached per request, so a new speed or pause needs no new call
		if (fs.existsSync(out) && fs.existsSync(body) && fs.readFileSync(body, 'utf8') === request) return out;
		fs.writeFileSync(body, request);
		for (let attempt = 1; ; attempt++) {
			let server = null;
			try {
				if (EDGE_VOICE)
					execFileSync(EDGE_TTS, ['--voice', EDGE_VOICE, '--text', piece, '--write-media', out], { stdio: 'pipe' });
				else {
					// Máy rảnh nhất + giữ khoá đúng 1 câu; nghỉ chờ thử lại (catch bên dưới) là lúc đã trả khoá
					server = acquireTtsServer(id);
					try {
						fs.rmSync(out, { force: true });
						execFileSync('curl', ['-sf', '-m', '300', '-X', 'POST', `${server}/tts`, '-H', 'Content-Type: application/json', '--data-binary', `@${body}`, '-o', out], { stdio: 'pipe' });
					} finally {
						releaseTtsSlot();
					}
				}
				if (fs.statSync(out).size > 1000) {
					if (server) {
						clearCooldown(server);
						ttsUsed.set(server, (ttsUsed.get(server) ?? 0) + 1);
					}
					return out;
				}
				throw new Error('empty audio');
			} catch (e) {
				// Máy chủ TTS dùng chung, lúc đông trả chậm / hết giờ → thử lại lâu hơn (≈ 6 lần, nghỉ tăng dần tới 60 s);
				// nhiều máy: máy lỗi nghỉ TTS_COOLDOWN_S, câu chuyển ngay sang máy khác còn chạy (không nghỉ).
				const tries = EDGE_VOICE ? 3 : Math.max(6, 2 * TTS_SERVERS.length);
				const why = e.status != null ? `curl ${e.status}` : e.message;
				if (attempt >= tries) throw new Error(`TTS failed for segment ${id}: ${why}`);
				if (server && TTS_SERVERS.length > 1) {
					setCooldown(server);
					const others = TTS_SERVERS.some((u) => cooldownUntil(u) <= Date.now());
					console.error(`TTS: ${serverName(server)} lỗi (${why}) — nghỉ ${TTS_COOLDOWN_MS / 1000}s${others ? `, đoạn ${id} chuyển máy khác` : ''}`);
					if (others) continue;
				}
				execFileSync('sleep', [String(Math.min(60, attempt * (EDGE_VOICE ? 5 : 15)))]);
			}
		}
	});
	const speed = s.rate ? Math.max(1, TTS_SPEED - 0.08) : TTS_SPEED;
	const inputs = files.flatMap((f) => ['-i', f]);
	const chain = files
		.map((_, k) => `[${k}:a]aresample=48000,aformat=channel_layouts=mono${k < files.length - 1 ? ',apad=pad_dur=0.45' : ''}[p${k}]`)
		.join(';');
	const join = files.map((_, k) => `[p${k}]`).join('') + `concat=n=${files.length}:v=0:a=1`;
	execFileSync('ffmpeg', ['-y', '-v', 'error', ...inputs, '-filter_complex',
		`${chain};${join},atempo=${speed},acompressor=threshold=-20dB:ratio=2.5:attack=5:release=80:makeup=1.5`, voice]);
}

function ttsLinh(id, s, voice) {
	const spoken = s.text.replace(/…\s*/g, ' [[slnc 450]] ').replace(/:\s*/g, ': [[slnc 220]] ');
	const raw = path.join(WORK, `raw-${id}.aiff`);
	execFileSync('say', ['-v', 'Linh', '-r', String(s.rate ?? 235), '-o', raw, spoken]);
	execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', raw, '-af',
		'equalizer=f=160:t=q:w=1:g=3,equalizer=f=3200:t=q:w=1.2:g=3,acompressor=threshold=-20dB:ratio=3:attack=5:release=80:makeup=2', voice]);
}

(async () => {
	// Kích thước khung SAU khi ffmpeg tự xoay (video quay điện thoại có rotation 90 → đổi chiều).
	let [sw, sh] = probe(SRC, ['-select_streams', 'v:0', '-show_entries', 'stream=width,height']).split(',').map(Number);
	const rot = Math.abs(Number(probe(SRC, ['-select_streams', 'v:0', '-show_entries', 'stream_side_data=rotation']).split(/\s+/)[0] || 0)) % 180;
	if (rot === 90) [sw, sh] = [sh, sw];
	const PORTRAIT = sh > sw;
	const hasAudio = probe(SRC, ['-select_streams', 'a', '-show_entries', 'stream=index']) !== '';
	const [cx, cy, cw, ch] = (CROP_ARG ?? (PORTRAIT ? '0,0,1,1' : '.125,0,.75,.8')).split(',').map(Number);
	const even = (v) => Math.max(2, Math.round(v / 2) * 2); // kích thước
	const at = (v) => Math.max(0, Math.round(v / 2) * 2); // toạ độ
	const crop = [even(cw * sw), even(ch * sh), at(cx * sw), at(cy * sh)];
	crop[2] = Math.min(crop[2], sw - crop[0]);
	crop[3] = Math.min(crop[3], sh - crop[1]);
	// Dải làm mờ (phụ đề gốc), toạ độ trên khung gốc.
	const blur = BLUR_ARG ? BLUR_ARG.split(',').map(Number) : null;
	// delogo: vùng phải nằm trong khung, cách mép ≥ 1 px (yêu cầu của ffmpeg).
	const delogoPx = DELOGO.map(([x, y, w, h]) => {
		const px = Math.min(Math.max(1, Math.round(x * sw)), sw - 4);
		const py = Math.min(Math.max(1, Math.round(y * sh)), sh - 4);
		return [px, py, Math.max(2, Math.min(Math.round(w * sw), sw - 1 - px)), Math.max(2, Math.min(Math.round(h * sh), sh - 1 - py))];
	});
	const delogoF = delogoPx.map(([x, y, w, h]) => `,delogo=x=${x}:y=${y}:w=${w}:h=${h}`).join('');
	const blurPx = blur ? [even(blur[2] * sw), even(blur[3] * sh), at(blur[0] * sw), at(blur[1] * sh)] : null;
	// Bố cục 1080×1920. Ngang: tiêu đề trên, khung phim rộng 1080 ở giữa. Dọc: KHÔNG có tiêu đề — khung phim phủ kín chiều
	// ngang (full hai bên; 9:16 = full màn hình), phụ đề lời kể (chữ viền đen) đè lên phần dưới khung.
	let fgW, fgH, fgX, fgY, titleY, capY;
	if (PORTRAIT) {
		fgW = 1080;
		fgH = even((1080 * crop[1]) / crop[0]);
		if (fgH > 1920) {
			// Khung cao hơn 9:16 (hiếm): vừa chiều cao, giữ tỉ lệ.
			fgW = even((1920 * crop[0]) / crop[1]);
			fgH = 1920;
		}
		fgX = Math.round((1080 - fgW) / 2);
		fgY = Math.round((1920 - fgH) / 2);
		titleY = -1; // không có tiêu đề
		capY = 1540;
		// Có --blur (dải phụ đề gốc): đặt phụ đề lời kể ĐÈ đúng lên dải đó — tâm dòng chữ đầu (~y 50 trong ảnh phụ đề) trùng
		// tâm dải; lớp mờ bên dưới che phần chữ gốc dài hơn chữ mới.
		if (blurPx) {
			const bandMid = fgY + ((blurPx[3] + blurPx[1] / 2 - crop[3]) * fgH) / crop[1];
			capY = Math.round(Math.min(1700, Math.max(700, bandMid - 50)));
		}
	} else {
		fgW = 1080;
		fgH = even((1080 * crop[1]) / crop[0]);
		fgX = 0;
		fgY = Math.max(470, Math.round((1920 - fgH) / 2 - 60));
		titleY = Math.max(60, fgY - 300);
		capY = Math.min(1700, fgY + fgH + 50);
	}
	console.log(`khung gốc ${sw}x${sh} (${PORTRAIT ? 'dọc, không tiêu đề' : 'ngang'}), crop ${crop.join(':')}${blurPx ? `, làm mờ ${blurPx.join(':')}` : ''}${delogoPx.length ? `, xoá logo ${delogoPx.map((r) => r.join(':')).join(' ')}` : ''} → ${fgW}x${fgH} tại y=${fgY}`);

	const title = path.join(WORK, 'title.png');
	const titleSize = Math.min(78, Math.floor(1000 / (0.7 * Math.max(1, ...TITLE.map((l) => l.length)))));
	await sharp(textSvg(TITLE.length ? TITLE : [' '], { size: titleSize, fill: '#FFD23F', stroke: 12, height: 230 })).png().toFile(title);

	const parts = [];
	for (const [i, s] of segs.entries()) {
		const id = String(i).padStart(2, '0');
		const part = path.join(WORK, `part-${id}.mp4`);
		parts.push(part);
		if (only !== null && only !== i) continue;
		const voice = path.join(WORK, `voice-${id}.wav`);
		// Reuse the narration when text, emphasis and voice settings are unchanged
		const key = JSON.stringify([s.text, s.rate ?? null, USE_LINH ? 'linh' : TTS_VOICE, TTS_SPEED]);
		const keyFile = voice + '.key';
		if (!(fs.existsSync(voice) && fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === key)) {
			(USE_LINH ? ttsLinh : ttsServer)(id, s, voice);
			fs.writeFileSync(keyFile, key);
		}
		const vd = dur(voice);
		const total = vd + 0.15;

		const cs = chunks(s.text);
		const weight = cs.map((c) => c.length + 6);
		const sum = weight.reduce((a, b) => a + b, 0);
		let t = 0;
		const caps = [];
		for (const [k, c] of cs.entries()) {
			const d = (vd * weight[k]) / sum;
			const f = path.join(WORK, `cap-${id}-${k}.png`);
			await sharp(textSvg(wrap(c, 26), { size: 62, fill: '#FFFFFF', height: 200 })).png().toFile(f);
			caps.push({ f, a: t, b: k === cs.length - 1 ? total : t + d });
			t += d;
		}

		// Mỗi cảnh 1 input (cắt -ss/-t từ phim gốc), nối lại; tpad giữ khung cuối nếu cảnh hụt (cuối phim).
		const sh = shots(s, total);
		const useSrcAudio = hasAudio && SOURCE_VOLUME > 0;
		const args = ['-y', '-v', 'error'];
		for (const x of sh) args.push('-ss', x.at.toFixed(3), '-t', (x.d + 0.05).toFixed(3), '-i', SRC);
		const n = sh.length;
		args.push('-i', title);
		for (const c of caps) args.push('-i', c.f);
		args.push('-i', voice);
		const tIdx = n;
		const vIdx = n + 1 + caps.length;
		const join =
			n === 1
				? `[0:v]setpts=PTS-STARTPTS[cv];` + (useSrcAudio ? `[0:a]asetpts=PTS-STARTPTS[ca];` : '')
				: sh.map((_, k) => `[${k}:v]setpts=PTS-STARTPTS,trim=duration=${sh[k].d.toFixed(3)},setpts=PTS-STARTPTS${useSrcAudio ? `[s${k}v];[${k}:a]atrim=duration=${sh[k].d.toFixed(3)},asetpts=PTS-STARTPTS[s${k}a]` : `[s${k}v]`};`).join('') +
					sh.map((_, k) => `[s${k}v]` + (useSrcAudio ? `[s${k}a]` : '')).join('') +
					`concat=n=${n}:v=1:a=${useSrcAudio ? 1 : 0}[cv]${useSrcAudio ? '[ca]' : ''};`;
		let fc =
			join +
			`[cv]fps=30,tpad=stop_mode=clone:stop=-1${delogoF},split[a][b];` +
			`[a]scale=-2:480,crop=270:480,boxblur=12:2,scale=1080:1920,eq=brightness=-0.22,setsar=1[bg];` +
			(blurPx
				? `[b]split[b0][b1];[b1]crop=${blurPx.join(':')},boxblur=24:4[bz];[b0][bz]overlay=${blurPx[2]}:${blurPx[3]}[bb];[bb]`
				: `[b]`) +
			`crop=${crop.join(':')},scale=${fgW}:${fgH},setsar=1[fg];` +
			`[bg][fg]overlay=${fgX}:${fgY}[v0];` +
			(titleY < 0 ? `[v0]null[v1]` : `[v0][${tIdx}:v]overlay=0:${titleY}[v1]`);
		caps.forEach((c, k) => {
			fc += `;[v${k + 1}][${tIdx + 1 + k}:v]overlay=0:${capY}:enable='between(t,${c.a.toFixed(3)},${c.b.toFixed(3)})'[v${k + 2}]`;
		});
		fc += useSrcAudio
			? `;[ca]volume=${SOURCE_VOLUME}[oa];[${vIdx}:a]aresample=48000,apad[na];[oa][na]amix=inputs=2:duration=first:normalize=0,aformat=sample_rates=48000:channel_layouts=stereo[aout]`
			: `;[${vIdx}:a]aresample=48000,apad,aformat=sample_rates=48000:channel_layouts=stereo[aout]`;
		args.push('-filter_complex', fc, '-map', `[v${caps.length + 1}]`, '-map', '[aout]', '-t', total.toFixed(3),
			'-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-b:a', '160k', part);
		execFileSync('ffmpeg', args);
		console.log(id, total.toFixed(1) + 's', sh.map((x) => `${fmt(x.at)}(${x.d.toFixed(1)}s)`).join(' + '));
	}
	if (only !== null) return;

	const list = path.join(WORK, 'list.txt');
	fs.writeFileSync(list, parts.map((p) => `file '${p}'`).join('\n'));
	const joined = path.join(WORK, 'joined.mp4');
	execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined]);
	const len = dur(joined);
	const music = MUSIC === 'none' ? MUSIC : musicFromFirstSound(MUSIC);
	// Cân nhạc về MUSIC_LUFS: bài nào cũng nằm cùng một mức dưới giọng đọc (các bài chênh nhau tới ~14 dB).
	let musicGain = 1;
	if (MUSIC !== 'none') {
		const log = require('node:child_process').spawnSync('ffmpeg', ['-nostats', '-i', music, '-af', 'ebur128', '-f', 'null', '-']).stderr.toString();
		const m = [...String(log).matchAll(/I:\s+(-?[\d.]+) LUFS/g)].pop();
		const lufs = m ? Number(m[1]) : -14;
		musicGain = MUSIC_VOLUME * Math.pow(10, (MUSIC_LUFS - lufs) / 20);
		console.log('music', path.basename(MUSIC), lufs + ' LUFS', 'gain ' + musicGain.toFixed(3));
	}
	const norm = 'loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000';
	const mix =
		MUSIC === 'none'
			? ['-i', joined, '-af', norm, '-map', '0:v', '-map', '0:a']
			: ['-i', joined, '-stream_loop', '-1', '-i', music, '-filter_complex',
				`[1:a]atrim=0:${len},asetpts=N/SR/TB,volume=${musicGain.toFixed(4)},afade=t=in:d=0.3,afade=t=out:st=${Math.max(0, len - 3).toFixed(2)}:d=${Math.min(3, len).toFixed(2)},aresample=48000[m];` +
					`[0:a][m]amix=inputs=2:duration=first:normalize=0,${norm}[a]`, '-map', '0:v', '-map', '[a]'];
	execFileSync('ffmpeg', ['-y', '-v', 'error', ...mix, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', OUT]);
	console.log('OUT', OUT, len.toFixed(1) + 's', 'work:', WORK);
})().catch((e) => {
	console.error(e.message);
	process.exit(1);
});
