#!/usr/bin/env node
// Builds a vertical (9:16) recap video from a script: narration (TTS) + clips from the source video
// + caption PNGs + background music. See ../SKILL.md.
//
// node build.cjs --script script.json --src film.mp4 --out recap.mp4 \
//   [--title "DÒNG 1|DÒNG 2"] [--music file.mp3|none] [--work dir] [--only N]
//   [--crop x,y,w,h]   fractions of the source frame shown in the middle (default .125,0,.75,.8:
//                      centre 3/4 of the width, top 80% so burned-in subtitles are cut off)
// Env: TTS_URL (default "edge:en-US-ChristopherNeural" = Microsoft voice via edge-tts; an http URL =
// the VieNeu TTS server with TTS_VOICE; "linh" = macOS voice Linh), TTS_SPEED (default 1.3),
// MUSIC_LUFS (default -28: the music bed is gain-matched to this loudness, whatever the track),
// MUSIC_VOLUME (extra multiplier on top, default 1), SOURCE_VOLUME (default 0: the source's dialogue is not heard)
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
const MUSIC = arg('music', 'none');
const WORK = path.resolve(arg('work', path.join(path.dirname(path.resolve(OUT)), '.recap-work-' + path.basename(OUT, '.mp4'))));
const only = arg('only') !== undefined ? Number(arg('only')) : null;
const [cx, cy, cw, ch] = arg('crop', '.125,0,.75,.8').split(',').map(Number);

const TTS_URL = (process.env.TTS_URL ?? 'edge:en-US-ChristopherNeural').replace(/\/$/, '');
const USE_LINH = TTS_URL.toLowerCase() === 'linh';
/** TTS_URL=edge:<voice> uses Microsoft voices through edge-tts (English etc.), e.g. edge:en-US-AvaNeural */
const EDGE_VOICE = TTS_URL.startsWith('edge:') ? TTS_URL.slice(5) : null;
const EDGE_TTS = path.join(process.env.HOME, '.local/bin/edge-tts');
const TTS_VOICE = EDGE_VOICE ?? process.env.TTS_VOICE ?? 'Ngọc Huyền';
const TTS_SPEED = Number(process.env.TTS_SPEED ?? 1.3);
const MUSIC_LUFS = Number(process.env.MUSIC_LUFS ?? -28);
const MUSIC_VOLUME = Number(process.env.MUSIC_VOLUME ?? 1);
/** The source's own sound (dialogue, dub, music): off by default so only the narration and music are heard */
const SOURCE_VOLUME = Number(process.env.SOURCE_VOLUME ?? 0);

fs.mkdirSync(WORK, { recursive: true });
const segs = JSON.parse(fs.readFileSync(SCRIPT, 'utf8'));

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sec = (t) => String(t).split(':').reduce((a, b) => a * 60 + Number(b), 0);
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
			try {
				if (EDGE_VOICE)
					execFileSync(EDGE_TTS, ['--voice', EDGE_VOICE, '--text', piece, '--write-media', out], { stdio: 'pipe' });
				else
					execFileSync('curl', ['-sf', '-m', '300', '-X', 'POST', `${TTS_URL}/tts`, '-H', 'Content-Type: application/json', '--data-binary', `@${body}`, '-o', out]);
				if (fs.statSync(out).size > 1000) return out;
				throw new Error('empty audio');
			} catch (e) {
				if (attempt >= 3) throw new Error(`TTS failed for segment ${id}: ${e.message}`);
				execFileSync('sleep', [String(attempt * 5)]);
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
	const [sw, sh] = probe(SRC, ['-select_streams', 'v:0', '-show_entries', 'stream=width,height']).split(',').map(Number);
	const hasAudio = probe(SRC, ['-select_streams', 'a', '-show_entries', 'stream=index']) !== '';
	const crop = [cw * sw, ch * sh, cx * sw, cy * sh].map((v) => Math.round(v / 2) * 2);
	const fgH = Math.round((1080 * crop[1]) / crop[0] / 2) * 2;
	const fgY = Math.max(470, Math.round((1920 - fgH) / 2 - 60));
	const capY = Math.min(1700, fgY + fgH + 50);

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

		const args = ['-y', '-v', 'error', '-ss', String(sec(s.src)), '-t', total.toFixed(3), '-i', SRC, '-i', title];
		for (const c of caps) args.push('-i', c.f);
		args.push('-i', voice);
		const vIdx = 2 + caps.length;
		let fc =
			`[0:v]fps=30,split[a][b];` +
			`[a]scale=-2:480,crop=270:480,boxblur=12:2,scale=1080:1920,eq=brightness=-0.22,setsar=1[bg];` +
			`[b]crop=${crop.join(':')},scale=1080:${fgH},setsar=1[fg];` +
			`[bg][fg]overlay=0:${fgY}[v0];[v0][1:v]overlay=0:${Math.max(60, fgY - 300)}[v1]`;
		caps.forEach((c, k) => {
			fc += `;[v${k + 1}][${k + 2}:v]overlay=0:${capY}:enable='between(t,${c.a.toFixed(3)},${c.b.toFixed(3)})'[v${k + 2}]`;
		});
		fc += hasAudio && SOURCE_VOLUME > 0
			? `;[0:a]volume=${SOURCE_VOLUME}[oa];[${vIdx}:a]aresample=48000,apad[na];[oa][na]amix=inputs=2:duration=first:normalize=0,aformat=sample_rates=48000:channel_layouts=stereo[aout]`
			: `;[${vIdx}:a]aresample=48000,apad,aformat=sample_rates=48000:channel_layouts=stereo[aout]`;
		args.push('-filter_complex', fc, '-map', `[v${caps.length + 1}]`, '-map', '[aout]', '-t', total.toFixed(3),
			'-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-b:a', '160k', part);
		execFileSync('ffmpeg', args);
		console.log(id, total.toFixed(1) + 's', s.src);
	}
	if (only !== null) return;

	const list = path.join(WORK, 'list.txt');
	fs.writeFileSync(list, parts.map((p) => `file '${p}'`).join('\n'));
	const joined = path.join(WORK, 'joined.mp4');
	execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', joined]);
	const len = dur(joined);
	const music = MUSIC === 'none' ? MUSIC : musicFromFirstSound(MUSIC);
	// Gain that brings the music track to MUSIC_LUFS, so every track sits at the same level under the voice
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
				`[1:a]atrim=0:${len},asetpts=N/SR/TB,volume=${musicGain.toFixed(4)},afade=t=in:d=0.3,afade=t=out:st=${(len - 3).toFixed(2)}:d=3,aresample=48000[m];` +
					`[0:a][m]amix=inputs=2:duration=first:normalize=0,${norm}[a]`, '-map', '0:v', '-map', '[a]'];
	execFileSync('ffmpeg', ['-y', '-v', 'error', ...mix, '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', OUT]);
	console.log('OUT', OUT, len.toFixed(1) + 's', 'work:', WORK);
})().catch((e) => {
	console.error(e.message);
	process.exit(1);
});
