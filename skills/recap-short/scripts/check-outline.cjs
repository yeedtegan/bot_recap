#!/usr/bin/env node
// Kiểm outline.json (dàn ý chuỗi short) trước khi nộp — cùng quy tắc với bot điều phối (src/recap/shortOutline.ts: sửa thì sửa cả 2).
// node check-outline.cjs <outline.json> [video gốc]   → in "OK" + bảng short, hoặc "LỖI: …" (exit 1)
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const LIMITS = { maxShorts: 80, minSeconds: 60, maxSeconds: 40 * 60, maxOverlap: 5 };
const toSec = (v) => {
	if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : NaN;
	if (typeof v !== 'string' || !/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(v.trim())) return NaN;
	return v.trim().split(':').reduce((a, b) => a * 60 + Number(b), 0);
};
const fmt = (sec) => {
	const t = Math.max(0, Math.round(sec));
	const h = Math.floor(t / 3600);
	const m = Math.floor((t % 3600) / 60);
	const s = String(t % 60).padStart(2, '0');
	return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
};
const fail = (msg) => {
	console.log(`LỖI: ${msg}`);
	process.exit(1);
};

const [file, video] = process.argv.slice(2);
if (!file) fail('cách dùng: node check-outline.cjs <outline.json> [video gốc]');
let o;
try {
	o = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
	fail(`không đọc được JSON: ${e.message}`);
}
if (!o || typeof o !== 'object' || Array.isArray(o)) fail('outline.json phải là 1 object');
if (typeof o.film !== 'string' || !o.film.trim()) fail('thiếu film (tên phim)');
if (o.narration !== 'first' && o.narration !== 'third') fail('narration phải là "first" hoặc "third"');
if (!Array.isArray(o.shorts) || !o.shorts.length) fail('shorts phải là mảng, ít nhất 1 short');
if (o.shorts.length > LIMITS.maxShorts) fail(`tối đa ${LIMITS.maxShorts} short (có ${o.shorts.length})`);
let duration;
if (video) {
	try {
		duration = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video]).toString().trim());
	} catch {
		duration = undefined;
	}
}
const rows = o.shorts.map((s, i) => {
	const k = i + 1;
	const start = toSec(s && s.start);
	const end = toSec(s && s.end);
	if (!Number.isFinite(start) || !Number.isFinite(end)) fail(`short ${k}: start/end phải dạng "m:ss" hoặc "h:mm:ss"`);
	const len = end - start;
	if (len < LIMITS.minSeconds || len > LIMITS.maxSeconds) fail(`short ${k}: dài ${fmt(len)} — mỗi short lấy ${fmt(LIMITS.minSeconds)}–${fmt(LIMITS.maxSeconds)} phim gốc`);
	if (duration && end > duration + 2) fail(`short ${k}: end ${fmt(end)} vượt độ dài video ${fmt(duration)}`);
	if (typeof s.summary !== 'string' || !s.summary.trim()) fail(`short ${k}: thiếu summary`);
	return { k, start, end, title: s.title || '' };
});
rows.forEach((r, i) => {
	if (i && r.start < rows[i - 1].end - LIMITS.maxOverlap) fail(`short ${r.k} (${fmt(r.start)}) chồng lên short ${r.k - 1} (hết ${fmt(rows[i - 1].end)})`);
});
console.log(`OK — ${o.film}: ${rows.length} short, ngôi ${o.narration === 'first' ? 'thứ nhất' : 'thứ ba'}${duration ? `, video ${fmt(duration)}` : ''}`);
for (const r of rows) console.log(`${String(r.k).padStart(2)}. ${fmt(r.start)} – ${fmt(r.end)} (${fmt(r.end - r.start)}) ${r.title}`);
