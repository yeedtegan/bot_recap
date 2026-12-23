/**
 * Tra phim theo DÒNG trên Google Sheet hiện tại (npm run film-status): dòng → link → trạng thái trong sổ recap-sheet
 * (storage/recap-sheet/state.json), kèm mọi phần của cả phim (các dòng liền nhau cùng tên — như bot gộp phần).
 * Tra theo link nên đúng kể cả khi số dòng trong sổ đang lệch so với sheet.
 */
import { sameFilmTitle, type SheetPart } from "./sheet";

/** Phần cần biết của 1 mục trong sổ. */
export interface LedgerItem {
  status: string;
  url?: string;
  error?: string;
}

export type PartState = "done" | "failed" | "queued" | "unread";

export interface FilmPartStatus {
  row: number;
  partIndex: number;
  episode?: string;
  link: string;
  state: PartState;
  url?: string;
  error?: string;
}

export interface FilmStatus {
  row: number;
  title: string;
  parts: FilmPartStatus[];
  done: number;
  complete: boolean;
}

/** Trạng thái cả phim chứa dòng `row`; dòng không có link → null. */
export function filmStatusAt(parts: SheetPart[], items: Record<string, LedgerItem>, row: number): FilmStatus | null {
  const i = parts.findIndex((p) => p.row === row);
  if (i < 0) return null;
  const at = parts[i];
  let a = i;
  let b = i;
  while (a > 0 && sameFilmTitle(parts[a - 1].title, at.title)) a--;
  while (b < parts.length - 1 && sameFilmTitle(parts[b + 1].title, at.title)) b++;
  const film = parts.slice(a, b + 1).map((p): FilmPartStatus => {
    const it = items[p.key];
    const state: PartState = !it ? "unread" : it.status === "done" ? "done" : it.status === "failed" ? "failed" : "queued";
    return {
      row: p.row,
      partIndex: p.partIndex,
      ...(p.episode ? { episode: p.episode } : {}),
      link: p.link,
      state,
      ...(state === "done" && it?.url ? { url: it.url } : {}),
      ...(state === "failed" && it?.error ? { error: it.error } : {}),
    };
  });
  const done = film.filter((p) => p.state === "done").length;
  // Tên phim lấy từ phần đầu (các dòng có thể ghi hơi khác: hoa/thường, dấu cách).
  return { row, title: parts[a].title, parts: film, done, complete: done === film.length };
}

/** In ra cho người đọc (terminal). */
export function formatFilmStatus(f: FilmStatus): string {
  const label: Record<PartState, (p: FilmPartStatus) => string> = {
    done: (p) => `✅ ${p.url ?? ""}`.trimEnd(),
    failed: (p) => `❌ ${(p.error ?? "").slice(0, 110)}`,
    queued: () => "⏳ đang làm / chờ",
    unread: () => "⏸ chưa đọc tới",
  };
  return [
    `🎬 ${f.title} — ${f.done}/${f.parts.length} phần xong${f.complete ? " ✅ HOÀN THÀNH" : ""}`,
    ...f.parts.map((p) => `  ${p.row === f.row ? "👉" : "  "} dòng ${p.row} phần ${p.partIndex}${p.episode ? ` [${p.episode}]` : ""}: ${label[p.state](p)}`),
  ].join("\n");
}

/** "3,9 12-14" → [3, 9, 12, 13, 14] (bỏ trùng, giữ thứ tự). */
export function parseRows(args: string[]): number[] {
  const out: number[] = [];
  for (const tok of args.join(",").split(/[,\s]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(tok);
    if (!m) throw new Error(`Số dòng không hợp lệ: "${tok}" (vd 3,9 hoặc 12-14)`);
    const from = Number(m[1]);
    const to = m[2] ? Number(m[2]) : from;
    if (to < from || to - from > 500) throw new Error(`Khoảng dòng không hợp lệ: "${tok}"`);
    for (let r = from; r <= to; r++) if (!out.includes(r)) out.push(r);
  }
  return out;
}
