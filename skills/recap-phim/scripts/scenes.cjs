#!/usr/bin/env node
// Soát cảnh TRƯỚC khi dựng: lấy 1 khung hình ở mỗi mốc `src` của script.json (cả mốc trong mảng), ghi nhãn "#đoạn.cảnh mm:ss"
// lên ảnh, ghép thành các tấm scenes-01.jpg, scenes-02.jpg… + scenes.txt: nhãn → câu kể ứng với cảnh đó.
// Ô ảnh theo tỉ lệ phim: phim ngang 320×180 (5 × 4 ô / tấm), phim dọc 200×356 (8 × 3 ô / tấm) — không phí chỗ cho dải đen.
// Read từng tấm, đối chiếu scenes.txt: cảnh không khớp câu kể (sai nhân vật / sai hành động / cảnh chuyển tiếp mờ) → sửa `src`
// trong script.json rồi chạy lại đến khi khớp hết, sau đó mới dựng (build.cjs).
//
// node scenes.cjs --script script.json --src film.mp4 --out <thư mục> [--offset 1]
//   --offset: lấy khung hình sau mốc bao nhiêu giây (mặc định 1 — mốc thường lấy sớm hơn câu thoại 1–2 giây)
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
const OFFSET = Number(arg('offset', 1));
if (!SCRIPT || !SRC || !OUT) {
	console.error('usage: scenes.cjs --script script.json --src film.mp4 --out dir [--offset 1]');
	process.exit(2);
}

const sec = (t) => String(t).split(':').reduce((a, b) => a * 60 + Number(b), 0);
const fmt = (x) => `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const filmDur = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', SRC]).toString().trim());
// Kích thước hiển thị (tính cả xoay của video quay điện thoại) → phim dọc hay ngang.
const [vw, vh, rot] = (() => {
	const out = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:stream_side_data=rotation', '-of', 'json', SRC]).toString();
	const st = JSON.parse(out).streams?.[0] ?? {};
	const r = Math.abs(Number((st.side_data_list ?? []).find((d) => d.rotation !== undefined)?.rotation ?? 0)) % 180;
	return [Number(st.width) || 16, Number(st.height) || 9, r];
})();
const PORTRAIT = rot === 90 ? vw > vh : vh > vw;

const TILE_W = PORTRAIT ? 200 : 320;
const TILE_H = PORTRAIT ? 356 : 180;
const COLS = PORTRAIT ? 8 : 5;
const PER = PORTRAIT ? 24 : 20;

async function main() {
	fs.mkdirSync(OUT, { recursive: true });
	for (const f of fs.readdirSync(OUT)) if (/^(scene-|scenes-)/.test(f)) fs.rmSync(path.join(OUT, f));
	const segs = JSON.parse(fs.readFileSync(SCRIPT, 'utf8'));
	const items = [];
	const lines = [];
	for (const [i, s] of segs.entries()) {
		const srcs = (Array.isArray(s.src) ? s.src : [s.src]).filter((x) => x !== undefined && x !== null && String(x).trim() !== '');
		// Câu k ↔ mốc k khi số câu = số mốc (như build.cjs); không thì cả đoạn.
		const sentences = String(s.text).split(/(?<=[.?!…])\s+/).filter((x) => x.trim());
		if (!srcs.length) lines.push(`#${i} THIẾU src | ${s.text}`);
		for (const [k, src] of srcs.entries()) {
			const at = sec(src);
			const label = srcs.length > 1 ? `#${i}.${k + 1}` : `#${i}`;
			const say = srcs.length > 1 && sentences.length === srcs.length ? sentences[k] : s.text;
			const warn = !Number.isFinite(at) ? ' ⚠ mốc sai định dạng' : at >= filmDur ? ` ⚠ quá độ dài phim (${fmt(filmDur)})` : '';
			lines.push(`${label} ${Number.isFinite(at) ? fmt(at) : src}${warn} | ${say}`);
			if (warn) continue;
			const f = path.join(OUT, `scene-${String(items.length).padStart(4, '0')}.jpg`);
			const t = Math.min(at + OFFSET, Math.max(0, filmDur - 0.5));
			execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', t.toFixed(2), '-i', SRC, '-frames:v', '1', '-vf', `scale=${TILE_W}:${TILE_H}:force_original_aspect_ratio=decrease,pad=${TILE_W}:${TILE_H}:(ow-iw)/2:(oh-ih)/2`, f]);
			const tag = `${label} ${fmt(at)}`;
			const svg = Buffer.from(
				`<svg width="${TILE_W}" height="${TILE_H}" xmlns="http://www.w3.org/2000/svg"><rect x="0" y="0" width="${tag.length * 11 + 14}" height="30" fill="#000" fill-opacity="0.75"/>` +
					`<text x="7" y="22" font-family="DejaVu Sans, Arial, sans-serif" font-size="19" font-weight="bold" fill="#FFD23F">${esc(tag)}</text></svg>`,
			);
			const tile = await sharp(f).composite([{ input: svg, top: 0, left: 0 }]).jpeg({ quality: 80 }).toBuffer();
			items.push(tile);
		}
	}
	const sheets = [];
	for (let p = 0; p * PER < items.length; p++) {
		const page = items.slice(p * PER, (p + 1) * PER);
		const rows = Math.ceil(page.length / COLS);
		const file = path.join(OUT, `scenes-${String(p + 1).padStart(2, '0')}.jpg`);
		await sharp({ create: { width: COLS * TILE_W, height: rows * TILE_H, channels: 3, background: '#000' } })
			.composite(page.map((input, k) => ({ input, left: (k % COLS) * TILE_W, top: Math.floor(k / COLS) * TILE_H })))
			.jpeg({ quality: 80 })
			.toFile(file);
		sheets.push(file);
	}
	for (const f of fs.readdirSync(OUT)) if (/^scene-\d+\.jpg$/.test(f)) fs.rmSync(path.join(OUT, f));
	fs.writeFileSync(path.join(OUT, 'scenes.txt'), lines.join('\n') + '\n');
	console.log(lines.join('\n'));
	console.log(`\n${items.length} cảnh (phim ${PORTRAIT ? 'dọc' : 'ngang'}, ô ${TILE_W}×${TILE_H}) → ${sheets.map((f) => path.basename(f)).join(', ')} (trong ${OUT}); nhãn ↔ câu kể: scenes.txt`);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
