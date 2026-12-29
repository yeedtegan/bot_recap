/**
 * Kế hoạch upload CHUỖI SHORT 90 giây lên YouTube (scripts/youtube-short.ts, skill youtube-short-upload) — phần thuần logic:
 * - Sheet + sổ short của bot điều phối (storage/recap-short/state.json) → các phim TỪ DƯỚI LÊN (cùng thứ tự bot làm short:
 *   filmsBottomUp); trong 1 phim: link phần 1 → phần cuối, mỗi link short 1 → N.
 * - Mỗi phim upload các short LIỀN MẠCH từ đầu, dừng ở short đầu tiên chưa xong (đang làm / lỗi / link chưa có dàn ý).
 * - Sổ riêng storage/youtube-upload/short-state.json (không đụng sổ recap dài); khoá "<khoá link>#<số short>".
 * - Tiêu đề và danh sách phát có chữ "Short" để không trùng recap dài cùng phim trên cùng kênh.
 */
import { filmsBottomUp, type SheetPart } from "../recap/sheet";
import { clean, csvCell, filmKey, fit, type UploadState } from "./uploadPlan";

/** Mục trong sổ short của bot điều phối (chỉ các trường cần). */
export interface ShortLedgerItem {
  status: "queued" | "done" | "failed";
  error?: string;
  outline?: { film?: string; shortName?: string };
  shorts?: { index: number; title?: string; status: "queued" | "done" | "failed"; url?: string; error?: string }[];
}

export type ShortStatus = "chưa có dàn ý" | "đang làm" | "lỗi" | "đã xong" | "đã upload";

export interface ShortRow {
  key: string;
  filmKey: string;
  /** Tên hiện trên YouTube: tên rút gọn tiếng Việt trong dàn ý (đúng tên đọc trong short), chưa có dàn ý → tên trên sheet. */
  film: string;
  /** Tên phim ghi trên sheet (thường là tên gốc tiếng Anh). */
  sheetTitle: string;
  /** Link thứ mấy / mấy link của phim trên sheet. */
  part: number;
  partCount: number;
  /** Số short trong link này (0 = link chưa có dàn ý) và tổng số short của link. */
  short: number;
  shortCount: number;
  shortTitle: string;
  link: string;
  recapUrl: string;
  status: ShortStatus;
  error: string;
  sheetRow: number;
  youtubeId: string;
}

export interface ShortFilm {
  filmKey: string;
  film: string;
  rows: ShortRow[];
  /** Short đầu tiên chưa xong — từ đây trở đi chờ. */
  blockedAt?: ShortRow;
  toUpload: ShortRow[];
}

export interface ShortJob {
  film: string;
  playlist: { title: string; playlistId: string | null };
  privacy: string;
  upload: { key: string; part: number; partCount: number; short: number; shortCount: number; title: string; description: string; recapUrl: string }[];
}

/** "Phần p – Short k" (phim 1 link: "Short k"). Số k trùng số phần đọc trong câu chào của short. */
const label = (r: Pick<ShortRow, "part" | "partCount" | "short">) => `${r.partCount > 1 ? `Phần ${r.part} – ` : ""}Short ${r.short}`;

export function shortVideoTitle(r: Pick<ShortRow, "film" | "part" | "partCount" | "short">): string {
  return fit(clean(r.film) || "Phim", ` | ${label(r)}`, 100);
}

export function shortPlaylistTitle(film: string): string {
  return fit(clean(film) || "Phim", " | Short", 150);
}

export function shortDescription(r: Pick<ShortRow, "film" | "sheetTitle" | "part" | "partCount" | "short" | "shortCount" | "shortTitle">, extra = ""): string {
  const original = clean(r.sheetTitle) && filmKey(r.sheetTitle) !== filmKey(r.film) ? `\nTên gốc: ${clean(r.sheetTitle)}` : "";
  const head = `${r.shortTitle ? `${clean(r.shortTitle)}\n\n` : ""}Recap phim ${clean(r.film)} – ${label(r)}/${r.shortCount}.${original}`;
  return `${head}${extra ? `\n\n${extra}` : ""}\n\n#Shorts`;
}

/** Sheet + sổ short + sổ upload → các phim từ dưới lên. */
export function buildShortPlan(parts: SheetPart[], ledger: Record<string, ShortLedgerItem>, state: UploadState): ShortFilm[] {
  return filmsBottomUp(parts).map((film) => {
    const sheetTitle = film[0].title;
    const outlines = film.map((p) => ledger[p.key]?.outline).filter((o) => !!o);
    // Tên lấy từ link ĐẦU TIÊN có dàn ý → mọi short của phim cùng một tên.
    const name = outlines[0]?.shortName || sheetTitle || outlines[0]?.film || "";
    // Khoá theo tên trên sheet (không đổi khi lập dàn ý lại); sheet không ghi tên → theo link đầu, không gộp nhầm danh sách phát.
    const fk = filmKey(sheetTitle) || film[0].key;
    const rows = film.flatMap((p): ShortRow[] => {
      const it = ledger[p.key];
      const base = { filmKey: fk, film: name, sheetTitle, part: p.partIndex, partCount: p.partCount, link: p.link, sheetRow: p.row };
      if (!it?.shorts?.length) {
        const failed = it?.status === "failed";
        return [{ ...base, key: p.key, short: 0, shortCount: 0, shortTitle: "", recapUrl: "", youtubeId: "", status: failed ? "lỗi" : "chưa có dàn ý", error: failed ? (it?.error ?? "") : "" }];
      }
      const count = it.shorts.length;
      return [...it.shorts]
        .sort((a, b) => a.index - b.index)
        .map((s): ShortRow => {
          const key = `${p.key}#${s.index}`;
          const up = state.videos[key];
          return {
            ...base,
            key,
            short: s.index,
            shortCount: count,
            shortTitle: s.title ?? "",
            recapUrl: s.url ?? "",
            youtubeId: up?.videoId ?? "",
            status: up ? "đã upload" : s.status === "done" && s.url ? "đã xong" : s.status === "failed" ? "lỗi" : "đang làm",
            error: s.status === "failed" ? (s.error ?? "") : "",
          };
        });
    });
    const at = rows.findIndex((r) => r.status !== "đã xong" && r.status !== "đã upload");
    const ready = at < 0 ? rows : rows.slice(0, at);
    return { filmKey: fk, film: name, rows, ...(at < 0 ? {} : { blockedAt: rows[at] }), toUpload: ready.filter((r) => r.status === "đã xong") };
  });
}

/** Việc cho Claude (--next-json): phim từ dưới lên, mỗi phim các short liền mạch, tối đa `limit` video. */
export function nextShortJobs(films: ShortFilm[], state: UploadState, privacy: string, limit = Infinity, extra = ""): ShortJob[] {
  const out: ShortJob[] = [];
  let left = limit;
  for (const f of films) {
    if (left <= 0) break;
    const rows = f.toUpload.slice(0, left);
    if (!rows.length) continue;
    left -= rows.length;
    const pl = state.playlists[f.filmKey];
    out.push({
      film: f.film,
      playlist: { title: pl?.title ?? shortPlaylistTitle(f.film), playlistId: pl?.playlistId ?? null },
      privacy,
      upload: rows.map((r) => ({
        key: r.key, part: r.part, partCount: r.partCount, short: r.short, shortCount: r.shortCount,
        title: shortVideoTitle(r), description: shortDescription(r, extra), recapUrl: r.recapUrl,
      })),
    });
  }
  return out;
}

/** --mark: ghi short `key` đã upload và đã vào danh sách phát. Trả về dòng mô tả. */
export function markShortUploaded(state: UploadState, films: ShortFilm[], key: string, videoId: string, playlistId?: string, now = new Date()): string {
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) throw new Error(`video-id không hợp lệ: ${videoId}`);
  if (playlistId !== undefined && !/^[A-Za-z0-9_-]{10,64}$/.test(playlistId)) throw new Error(`playlist-id không hợp lệ: ${playlistId}`);
  const film = films.find((f) => f.rows.some((r) => r.key === key));
  const row = film?.rows.find((r) => r.key === key);
  if (!film || !row || !row.short) throw new Error(`không có short ${key} (dùng "key" trong --next-json)`);
  if (row.status !== "đã xong" && row.status !== "đã upload") throw new Error(`short ${key} chưa làm xong (${row.status}) — sai key?`);
  const other = Object.entries(state.videos).find(([k, v]) => k !== key && v.videoId === videoId);
  if (other) throw new Error(`video ${videoId} đã ghi cho short khác: ${other[0]}`);
  if (!playlistId && !state.playlists[film.filmKey]) {
    throw new Error(`phim "${row.film}" chưa có danh sách phát short trong sổ — thêm --playlist-id <PL…>`);
  }
  state.videos[key] = { videoId, title: shortVideoTitle(row), uploadedAt: state.videos[key]?.uploadedAt ?? now.toISOString(), inPlaylist: true };
  if (playlistId && !state.playlists[film.filmKey]) {
    state.playlists[film.filmKey] = { playlistId, title: shortPlaylistTitle(film.film), createdAt: now.toISOString() };
  }
  return `${shortVideoTitle(row)} → https://youtube.com/shorts/${videoId}`;
}

export function shortPlanCsv(films: ShortFilm[], state: UploadState): string {
  const header = ["Tên phim", "Tên trên sheet", "Phần", "Số phần", "Short", "Số short", "Nội dung", "Link gốc", "Link short", "Trạng thái", "YouTube", "Danh sách phát", "Dòng sheet", "Lỗi"];
  const lines = films.flatMap((f) =>
    f.rows.map((r) => {
      const pl = state.playlists[f.filmKey];
      return [
        r.film, r.sheetTitle, r.part, r.partCount, r.short || "", r.shortCount || "", r.shortTitle, r.link, r.recapUrl, r.status,
        r.youtubeId ? `https://youtube.com/shorts/${r.youtubeId}` : "",
        pl ? `https://www.youtube.com/playlist?list=${pl.playlistId}` : "",
        r.sheetRow, r.error,
      ].map(csvCell).join(",");
    }),
  );
  return [header.join(","), ...lines].join("\n") + "\n";
}
