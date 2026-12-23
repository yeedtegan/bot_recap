/**
 * Nút "🔎 Tìm link recap" của bot Telegram: người dùng gửi link video gốc (1 hoặc nhiều link / tin) → bot tra sổ recap theo
 * Google Sheet (RecapSheetDispatcher.lookup — khớp theo video: watch?v=, youtu.be, &list=… đều cùng 1) → trả link video recap
 * hoặc trạng thái (đang làm / chờ / lỗi / chưa có).
 */
import type { RecapLookup } from "../dist/recapCoordinator";
import type { SheetPart } from "./sheet";

export const MAX_LOOKUP_LINKS = 30;

/** Các link http(s) trong tin nhắn (bỏ dấu câu dính cuối, bỏ trùng, giữ thứ tự). */
export function extractLinks(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
    const link = m[0].replace(/[),.;!?]+$/, "");
    if (!out.includes(link)) out.push(link);
  }
  return out;
}

function filmLine(r: RecapLookup): string {
  const part = (r.partCount ?? 0) > 1 ? ` phần ${r.partIndex}/${r.partCount}` : "";
  const ep = r.episode ? ` [${r.episode}]` : "";
  return `${r.title || r.videoTitle || "(chưa có tên)"}${part}${ep}${r.row ? ` — dòng ${r.row}` : ""}`;
}

/** Lỗi mạng tạm thời (DNS / mất kết nối / hết giờ) — người dùng không cần đọc nguyên văn. */
const NETWORK_ERROR = /EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EPIPE|socket hang up|fetch failed|Can't reach the API|network/i;

/** Lý do lỗi trong sổ ("<kind>: <chi tiết>") → dòng báo người dùng. */
export function failedText(error: string | undefined): string {
  const err = error ?? "";
  if (/^unavailable\b/.test(err)) return "❌ Video gốc đã bị xoá / riêng tư / chặn vùng — không recap được.";
  const retry = "(khởi động lại bot điều phối sẽ tự recap lại)";
  if (NETWORK_ERROR.test(err)) return `❌ Recap lỗi do mạng (mất kết nối tạm thời).\n   ${retry}`;
  return `❌ Recap lỗi: ${err.slice(0, 200)}\n   ${retry}`;
}

/** Link không có trong sổ → báo theo sheet: `row` = dòng trên sheet (bot chưa đọc tới), null = không có trên sheet, undefined = không tra được sheet. */
export function notFoundText(link: string, row?: number | null): string {
  if (row === undefined) return `❓ ${link}\n   Chưa có trong danh sách recap (link chưa có trên sheet, hoặc bot chưa đọc tới dòng đó).`;
  if (row === null) return `❓ ${link}\n   Link không có trên sheet recap — thêm vào sheet để bot recap.`;
  return `🕓 ${link}\n   Có trên sheet ở dòng ${row} nhưng bot chưa đọc tới — chờ bot xếp lượt recap.`;
}

/** 1 kết quả tra → vài dòng cho Telegram. `sheetRow`: xem notFoundText (chỉ dùng khi link không có trong sổ). */
export function formatLookup(r: RecapLookup, sheetRow?: number | null): string {
  if (!r.found) return notFoundText(r.link, sheetRow);
  const head = `🎬 ${filmLine(r)}`;
  if (r.status === "done" && r.recapUrl) return `${head}\n   ✅ ${r.recapUrl}`;
  if (r.status === "failed") return `${head}\n   ${failedText(r.error)}`;
  if (r.fetch === "idle" && r.fetchRetryAt) {
    const at = new Date(r.fetchRetryAt).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Ho_Chi_Minh" });
    const why = r.fetchError && /not a bot|sign in to confirm/i.test(r.fetchError) ? " (YouTube chặn máy tải — cần cookie)" : "";
    return `${head}\n   ⏳ Chưa xong — máy tải lỗi ${r.fetchFailures ?? 1} lần${why}, nhờ tải lại lúc ${at}.`;
  }
  const state =
    r.fetch === "idle"
      ? "chờ gửi máy tải video"
      : r.fetch === "waiting"
        ? "máy tải đang tải video gốc"
        : r.task === "leased"
          ? "worker đang recap"
          : r.task === "pending"
            ? "chờ worker nhận"
            : "đang xử lý";
  return `${head}\n   ⏳ Chưa xong — ${state}.`;
}

/**
 * Trả lời cho cả tin nhắn: tra từng link trong sổ (tối đa MAX_LOOKUP_LINKS). Có link không có trong sổ và có `readSheet` → đọc
 * sheet 1 lần để phân biệt "không có trên sheet" với "có ở dòng N, bot chưa đọc tới" (đọc lỗi → báo chung như cũ).
 */
export async function lookupReply(
  text: string,
  lookup: (link: string) => RecapLookup,
  readSheet?: () => Promise<SheetPart[]>,
): Promise<string> {
  const links = extractLinks(text);
  if (!links.length) return "Gửi link video gốc (YouTube, Facebook…) — mỗi tin 1 hoặc nhiều link — bot trả link video recap.";
  const results = links.slice(0, MAX_LOOKUP_LINKS).map((l) => lookup(l));
  let rows: Map<string, number> | undefined;
  if (readSheet && results.some((r) => !r.found)) {
    const parts = await readSheet().catch(() => undefined);
    if (parts) {
      rows = new Map();
      for (const p of parts) if (!rows.has(p.key)) rows.set(p.key, p.row);
    }
  }
  const shown = results.map((r) => formatLookup(r, r.found || !rows ? undefined : (rows.get(r.key) ?? null)));
  const more = links.length > MAX_LOOKUP_LINKS ? `\n\n(Chỉ tra ${MAX_LOOKUP_LINKS} link đầu — gửi phần còn lại ở tin sau.)` : "";
  return (shown.join("\n\n") + more).slice(0, 4000);
}
