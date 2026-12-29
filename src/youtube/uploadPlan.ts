/**
 * Kế hoạch upload video recap lên YouTube (scripts/youtube-upload.ts) — phần thuần logic, không gọi mạng:
 * - Đọc sheet từ trên xuống (parseRecapSheet) + sổ recap của bot điều phối (storage/recap-sheet/state.json)
 *   → danh sách dòng: tên phim, phần k/n (thứ tự trong sheet), link gốc, link recap, trạng thái.
 * - Upload các phần LIỀN MẠCH từ phần 1 (thứ tự trên sheet) đã recap xong, dừng ở phần đầu tiên chưa xong (đang recap / lỗi /
 *   chưa xếp): vd phần 1–3 xong, 4–6 chưa, 7–8 xong → upload 1–3; khi 4–6 xong thì upload tiếp 4–8. Mỗi phim 1 danh sách
 *   phát, thứ tự trong danh sách = thứ tự phần. Sheet thêm phần mới sau này → upload thêm vào cùng danh sách phát.
 * - Sổ upload (storage/youtube-upload/state.json) đánh dấu video đã upload / đã thêm vào danh sách phát → chạy lại không
 *   upload lại.
 */
import { linkKey, splitFilmTitle, type SheetPart } from "../recap/sheet";

/** Mục trong sổ recap của bot điều phối (chỉ các trường cần). */
export interface LedgerItem {
  status: "queued" | "done" | "failed";
  url?: string;
  error?: string;
}

export interface UploadedVideo {
  videoId: string;
  title: string;
  uploadedAt: string;
  /** Đã thêm vào danh sách phát của phim. */
  inPlaylist?: boolean;
}

export interface UploadState {
  version: 1;
  /** Khoá = linkKey của link GỐC. */
  videos: Record<string, UploadedVideo>;
  /** Khoá = tên phim đã chuẩn hoá (filmKey). */
  playlists: Record<string, { playlistId: string; title: string; createdAt: string }>;
}

export const emptyUploadState = (): UploadState => ({ version: 1, videos: {}, playlists: {} });

export type RowStatus = "chưa xếp" | "đang recap" | "lỗi recap" | "đã recap" | "đã upload";

export interface PlanRow {
  key: string;
  filmKey: string;
  film: string;
  part: number;
  partCount: number;
  episode: string;
  link: string;
  recapUrl: string;
  status: RowStatus;
  error: string;
  sheetRow: number;
  youtubeId: string;
}

export interface PlanFilm {
  filmKey: string;
  film: string;
  rows: PlanRow[];
  /** Mọi phần đã recap xong (hoặc đã upload). */
  complete: boolean;
  /** Phần đầu tiên (thứ tự sheet) chưa recap xong — các phần từ đây trở đi chờ (giữ thứ tự trong danh sách phát). */
  blockedAt?: PlanRow;
  /** Phần cần upload (liền mạch từ phần 1, theo thứ tự) / đã upload mà chưa vào danh sách phát. */
  toUpload: PlanRow[];
  toAddToPlaylist: PlanRow[];
}

/** Khoá phim: tên đã bỏ nhãn [Tập …], thường hoá, gộp khoảng trắng — cùng phim = cùng danh sách phát. */
export function filmKey(title: string): string {
  return splitFilmTitle(title).title.normalize("NFC").toLocaleLowerCase("vi").replace(/\s+/g, " ").trim();
}

/** YouTube cấm "<" ">" trong tiêu đề, tối đa 100 ký tự. */
export const clean = (s: string) => s.replace(/[<>]/g, "").replace(/\s+/g, " ").trim();

export function fit(text: string, suffix: string, max: number): string {
  const room = max - suffix.length;
  const t = text.length > room ? `${text.slice(0, Math.max(1, room - 1)).trimEnd()}…` : text;
  return `${t}${suffix}`;
}

/** Tiêu đề video: "<Tên phim> | Phần k" (phim 1 phần → chỉ tên phim). */
export function videoTitle(row: Pick<PlanRow, "film" | "part" | "partCount">): string {
  const film = clean(row.film) || "Phim";
  return fit(film, row.partCount > 1 ? ` | Phần ${row.part}` : "", 100);
}

/**
 * Danh sách phát đã có trên kênh của phim (cùng tên, kể cả tạo tay / bằng YouTube Studio / lần chạy trước chưa ghi sổ) → dùng lại,
 * không tạo trùng. So tên đúng như tiêu đề script đặt, hoặc cùng khoá phim (bỏ nhãn [Tập …], hoa thường, khoảng trắng).
 * Nhiều danh sách cùng tên → lấy cái đầu tiên YouTube trả về.
 */
export function findPlaylist(playlists: { id: string; title: string }[], film: string): { id: string; title: string } | undefined {
  const title = playlistTitle(film);
  const key = filmKey(film);
  return playlists.find((p) => p.title === title) ?? playlists.find((p) => filmKey(p.title) === key);
}

/**
 * Video đã có trên kênh với đúng tiêu đề sẽ đặt (lần trước upload xong mà chưa kịp ghi sổ, upload qua Studio mà chưa --mark,
 * upload tay) → dùng lại video đó, không upload trùng. So sau khi gộp khoảng trắng.
 */
export function findUploaded(uploads: { id: string; title: string }[], title: string): { id: string; title: string } | undefined {
  const norm = (s: string) => s.normalize("NFC").replace(/\s+/g, " ").trim();
  const want = norm(title);
  return uploads.find((u) => norm(u.title) === want);
}

/** Mô tả video: "Recap phim <tên> – Phần k/n." + phần thêm (YT_DESCRIPTION). */
export function videoDescription(row: Pick<PlanRow, "film" | "part" | "partCount">, extra = ""): string {
  const head = `Recap phim ${clean(row.film)}${row.partCount > 1 ? ` – Phần ${row.part}/${row.partCount}` : ""}.`;
  return extra ? `${head}\n\n${extra}` : head;
}

/** Tiêu đề danh sách phát: tên phim (tối đa 150 ký tự). */
export function playlistTitle(film: string): string {
  return fit(clean(film) || "Phim", "", 150);
}

/** Dòng sheet + sổ recap + sổ upload → danh sách dòng (thứ tự sheet) và các phim. */
export function buildPlan(parts: SheetPart[], ledger: Record<string, LedgerItem>, state: UploadState): { rows: PlanRow[]; films: PlanFilm[] } {
  const rows: PlanRow[] = parts.map((p) => {
    const key = p.key || linkKey(p.link);
    const it = ledger[key];
    const up = state.videos[key];
    const status: RowStatus = up
      ? "đã upload"
      : !it
        ? "chưa xếp"
        : it.status === "done" && it.url
          ? "đã recap"
          : it.status === "failed"
            ? "lỗi recap"
            : "đang recap";
    return {
      key,
      filmKey: filmKey(p.title),
      film: p.title,
      part: p.partIndex,
      partCount: p.partCount,
      episode: p.episode ?? "",
      link: p.link,
      recapUrl: it?.url ?? "",
      status,
      error: it?.status === "failed" ? (it.error ?? "") : "",
      sheetRow: p.row,
      youtubeId: up?.videoId ?? "",
    };
  });
  // Nhóm theo phim như sheet: phần 1 mở đầu một phim (các dòng liền nhau cùng tên).
  const groups: PlanRow[][] = [];
  for (const r of rows) {
    if (r.part === 1 || !groups.length) groups.push([]);
    groups[groups.length - 1].push(r);
  }
  const films = groups.map((g): PlanFilm => {
    const ok = (r: PlanRow) => r.status === "đã recap" || r.status === "đã upload";
    const blockedAt = g.find((r) => !ok(r));
    const ready = blockedAt ? g.slice(0, g.indexOf(blockedAt)) : g;
    return {
      filmKey: g[0].filmKey,
      film: g[0].film,
      rows: g,
      complete: !blockedAt,
      ...(blockedAt ? { blockedAt } : {}),
      toUpload: ready.filter((r) => r.status === "đã recap"),
      toAddToPlaylist: g.filter((r) => r.status === "đã upload" && !state.videos[r.key]?.inPlaylist),
    };
  });
  return { rows, films };
}

export interface UploadJob {
  film: string;
  playlist: { title: string; playlistId: string | null };
  privacy: string;
  upload: { key: string; part: number; partCount: number; title: string; description: string; recapUrl: string }[];
  /** Đã upload mà chưa vào danh sách phát: thêm vào danh sách phát rồi --mark lại cùng video-id. */
  addToPlaylist: { key: string; part: number; videoId: string }[];
}

/** Việc cần làm cho Claude upload qua YouTube Studio (--next-json): các phần liền mạch đã recap xong, theo thứ tự sheet, tối đa `limit` video. */
export function nextJobs(films: PlanFilm[], state: UploadState, privacy: string, limit = Infinity, extra = ""): UploadJob[] {
  const out: UploadJob[] = [];
  let n = 0;
  for (const f of films) {
    if (n >= limit) break;
    const parts = f.toUpload.slice(0, Math.max(0, limit - n));
    if (!parts.length && !f.toAddToPlaylist.length) continue;
    n += parts.length;
    const pl = state.playlists[f.filmKey];
    out.push({
      film: f.film,
      playlist: { title: pl?.title ?? playlistTitle(f.film), playlistId: pl?.playlistId ?? null },
      privacy,
      upload: parts.map((r) => ({
        key: r.key, part: r.part, partCount: r.partCount, title: videoTitle(r), description: videoDescription(r, extra), recapUrl: r.recapUrl,
      })),
      addToPlaylist: f.toAddToPlaylist.map((r) => ({ key: r.key, part: r.part, videoId: state.videos[r.key].videoId })),
    });
  }
  return out;
}

/** --mark: ghi phần `key` đã upload và đã vào danh sách phát (upload qua YouTube Studio). Trả về dòng mô tả. */
export function markUploaded(state: UploadState, films: PlanFilm[], key: string, videoId: string, playlistId?: string, now = new Date()): string {
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(videoId)) throw new Error(`video-id không hợp lệ: ${videoId}`);
  if (playlistId !== undefined && !/^[A-Za-z0-9_-]{10,64}$/.test(playlistId)) throw new Error(`playlist-id không hợp lệ: ${playlistId}`);
  const film = films.find((f) => f.rows.some((r) => r.key === key));
  const row = film?.rows.find((r) => r.key === key);
  if (!film || !row) throw new Error(`không có phần ${key} trên sheet (dùng "key" trong --next-json)`);
  // Sổ chưa có danh sách phát của phim → bắt buộc ghi ID (lần sau chọn lại đúng danh sách, không tạo trùng).
  if (!playlistId && !state.playlists[film.filmKey]) {
    throw new Error(`phim "${row.film}" chưa có danh sách phát trong sổ — thêm --playlist-id <PL…> (ID danh sách phát đã chọn / tạo trong Studio)`);
  }
  state.videos[key] = { videoId, title: videoTitle(row), uploadedAt: state.videos[key]?.uploadedAt ?? now.toISOString(), inPlaylist: true };
  if (playlistId && !state.playlists[film.filmKey]) {
    state.playlists[film.filmKey] = { playlistId, title: playlistTitle(film.film), createdAt: now.toISOString() };
  }
  return `${row.film} | Phần ${row.part} → https://youtu.be/${videoId}`;
}

/** Ô CSV (Excel mở được tiếng Việt nhờ BOM khi ghi file). */
export const csvCell = (v: string | number) => {
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function planCsv(rows: PlanRow[], state: UploadState): string {
  const header = ["Tên phim", "Phần", "Số phần", "Nhãn tập", "Link gốc", "Link recap", "Trạng thái", "YouTube", "Danh sách phát", "Dòng sheet", "Lỗi"];
  const lines = rows.map((r) => {
    const pl = state.playlists[r.filmKey];
    return [
      r.film,
      r.part,
      r.partCount,
      r.episode,
      r.link,
      r.recapUrl,
      r.status,
      r.youtubeId ? `https://youtu.be/${r.youtubeId}` : "",
      pl ? `https://www.youtube.com/playlist?list=${pl.playlistId}` : "",
      r.sheetRow,
      r.error,
    ]
      .map(csvCell)
      .join(",");
  });
  return [header.join(","), ...lines].join("\n") + "\n";
}
