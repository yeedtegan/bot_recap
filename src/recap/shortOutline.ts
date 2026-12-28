/**
 * Dàn ý chuỗi short 90 giây (skill recap-short, bước "Lập dàn ý") — file outline.json worker nộp cho bot điều phối.
 * Bot điều phối đọc dàn ý → tạo mỗi short 1 việc (đoạn [start, end] của video gốc + bối cảnh chung của phim).
 * Cùng quy tắc với skills/recap-short/scripts/check-outline.cjs (skill tự kiểm trước khi nộp) — sửa thì sửa cả 2.
 *
 * outline.json:
 *   {
 *     "film": "Tên phim đầy đủ", "shortName": "tên rút gọn ≤ 10 chữ (câu chào)",
 *     "narration": "first" | "third", "protagonist": "nhân vật chính", "premise": "bối cảnh chung 1–3 câu",
 *     "characters": [{ "name": "...", "who": "là ai / quan hệ" }],
 *     "ending": true | false,                       // phim khép lại ở cuối video này
 *     "shorts": [{ "start": "0:00", "end": "11:40", "title": "...", "summary": "2–4 câu", "hook": "nút thắt cuối đoạn" }]
 *   }
 */

export interface OutlineCharacter {
  name: string;
  who: string;
}

export interface OutlineShort {
  /** Giây trong video gốc. */
  start: number;
  end: number;
  title: string;
  summary: string;
  hook: string;
}

export interface ShortOutline {
  film: string;
  shortName: string;
  narration: "first" | "third";
  protagonist: string;
  premise: string;
  characters: OutlineCharacter[];
  ending: boolean;
  shorts: OutlineShort[];
}

export const OUTLINE_LIMITS = {
  maxShorts: 80,
  /** Mỗi short lấy tối thiểu / tối đa bao nhiêu giây phim gốc. */
  minSeconds: 60,
  maxSeconds: 40 * 60,
  /** Hai short liền nhau được chồng nhau tối đa (giây). */
  maxOverlap: 5,
};

/** "1:02:03" | "62:03" | "75" | 75 → giây; sai → NaN. */
export function timeToSeconds(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : NaN;
  if (typeof v !== "string" || !/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(v.trim())) return NaN;
  return v
    .trim()
    .split(":")
    .reduce((a, b) => a * 60 + Number(b), 0);
}

/** Giây → "m:ss" / "h:mm:ss". */
export function formatSeconds(sec: number): string {
  const t = Math.max(0, Math.round(sec));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const str = (v: unknown, max = 600): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Đọc + kiểm outline.json. Sai → ném lỗi (nói rõ chỗ sai). `durationSec`: độ dài video gốc nếu biết (end không vượt quá). */
export function parseShortOutline(text: string, durationSec?: number): ShortOutline {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`outline.json không phải JSON: ${err instanceof Error ? err.message : err}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("outline.json phải là 1 object");
  const film = str(raw.film, 200);
  if (!film) throw new Error("thiếu film (tên phim)");
  const narration = raw.narration === "first" || raw.narration === "third" ? raw.narration : null;
  if (!narration) throw new Error('narration phải là "first" hoặc "third"');
  if (!Array.isArray(raw.shorts) || raw.shorts.length === 0) throw new Error("shorts phải là mảng, ít nhất 1 short");
  if (raw.shorts.length > OUTLINE_LIMITS.maxShorts) throw new Error(`tối đa ${OUTLINE_LIMITS.maxShorts} short (có ${raw.shorts.length})`);
  const shorts = raw.shorts.map((s, i): OutlineShort => {
    const o = (s ?? {}) as Record<string, unknown>;
    const start = timeToSeconds(o.start);
    const end = timeToSeconds(o.end);
    const k = i + 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error(`short ${k}: start/end phải dạng "m:ss" hoặc "h:mm:ss"`);
    const len = end - start;
    if (len < OUTLINE_LIMITS.minSeconds || len > OUTLINE_LIMITS.maxSeconds) {
      throw new Error(`short ${k}: dài ${formatSeconds(len)} — mỗi short lấy ${formatSeconds(OUTLINE_LIMITS.minSeconds)}–${formatSeconds(OUTLINE_LIMITS.maxSeconds)} phim gốc`);
    }
    if (durationSec !== undefined && end > durationSec + 2) throw new Error(`short ${k}: end ${formatSeconds(end)} vượt độ dài video ${formatSeconds(durationSec)}`);
    const summary = str(o.summary, 1200);
    if (!summary) throw new Error(`short ${k}: thiếu summary`);
    return { start, end, title: str(o.title, 200), summary, hook: str(o.hook, 600) };
  });
  shorts.forEach((s, i) => {
    if (i && s.start < shorts[i - 1].end - OUTLINE_LIMITS.maxOverlap) {
      throw new Error(`short ${i + 1} (${formatSeconds(s.start)}) chồng lên short ${i} (hết ${formatSeconds(shorts[i - 1].end)}) — các short theo thứ tự thời gian, không chồng nhau`);
    }
  });
  const characters = (Array.isArray(raw.characters) ? raw.characters : [])
    .map((c) => ({ name: str((c as Record<string, unknown>)?.name, 100), who: str((c as Record<string, unknown>)?.who, 300) }))
    .filter((c) => c.name)
    .slice(0, 30);
  return {
    film,
    shortName: str(raw.shortName, 120) || film,
    narration,
    protagonist: str(raw.protagonist, 100),
    premise: str(raw.premise, 1500),
    characters,
    ending: raw.ending === true,
    shorts,
  };
}

/** Vị trí 1 short trong cả chuỗi của phim (chọn câu chào / câu kết FilmFever). */
export interface ShortPosition {
  /** Số thứ tự short trong video này (1-based) và số short của video. */
  index: number;
  count: number;
  /** Video này là phần mấy / mấy phần đã biết của phim trên sheet. */
  partIndex: number;
  partCount: number;
}

/**
 * Bối cảnh cho lượt Claude làm 1 short (bot điều phối gửi kèm việc): tên phim, ngôi kể, nhân vật, nội dung short này + short
 * trước / sau, vị trí trong chuỗi → câu chào / câu kết nào.
 */
export function shortContext(o: ShortOutline, pos: ShortPosition): string {
  const k = pos.index;
  const s = o.shorts[k - 1];
  const prev = o.shorts[k - 2];
  const next = o.shorts[k];
  const firstOfFilm = pos.partIndex <= 1 && k === 1;
  const lastOfVideo = k === pos.count;
  const lastOfFilm = lastOfVideo && pos.partIndex >= pos.partCount && o.ending;
  const single = firstOfFilm && lastOfFilm && pos.count === 1;
  const where = single
    ? "phim lẻ gói trọn trong 1 short"
    : firstOfFilm
      ? "phần 1 của chuỗi"
      : lastOfFilm
        ? "phần cuối của chuỗi (phim khép lại)"
        : "phần giữa của chuỗi";
  const seriesNo = pos.partCount > 1 ? `${k} (của video phần ${pos.partIndex}/${pos.partCount} trên sheet)` : String(k);
  return [
    `Phim: ${o.film}${o.shortName !== o.film ? ` (tên rút gọn cho câu chào: ${o.shortName})` : ""}.`,
    `Short số ${seriesNo} / ${pos.count} short của video này — vị trí: ${where}${lastOfFilm || single ? " → câu kết \"hết phim\"" : " → câu kết \"còn phần sau\""}.`,
    `Đoạn phim gốc của short này: ${formatSeconds(s.start)} – ${formatSeconds(s.end)}${s.title ? ` — "${s.title}"` : ""}.`,
    `Ngôi kể của cả chuỗi: ${o.narration === "first" ? `thứ nhất (xưng theo ${o.protagonist || "nhân vật chính"})` : "thứ ba"} — giữ nguyên.`,
    ...(o.protagonist ? [`Nhân vật chính: ${o.protagonist}.`] : []),
    ...(o.premise ? [`Bối cảnh chung: ${o.premise}`] : []),
    ...(o.characters.length ? [`Nhân vật: ${o.characters.map((c) => `${c.name}${c.who ? ` — ${c.who}` : ""}`).join("; ")}.`] : []),
    `Nội dung short này (theo dàn ý): ${s.summary}`,
    ...(s.hook ? [`Nút thắt cuối short này: ${s.hook}`] : []),
    ...(prev ? [`Short trước (chỉ để nối mạch, KHÔNG kể lại): ${prev.summary}`] : []),
    ...(next ? [`Short sau (KHÔNG kể trước, không nhá nội dung): ${next.title || next.summary.slice(0, 120)}`] : []),
  ].join("\n");
}
