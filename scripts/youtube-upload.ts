/**
 * Upload video recap lên YouTube theo Google Sheet — chạy tay trên máy bot điều phối:
 *
 *   npm run youtube-upload                 # ghi danh sách + upload các phần đã recap xong (liền mạch từ phần 1)
 *   npm run youtube-upload -- --dry-run    # chỉ ghi danh sách + in kế hoạch, không upload
 *   npm run youtube-upload -- --limit 3    # upload tối đa 3 video lần này
 *   npm run youtube-upload -- --auth       # lần đầu: lấy YT_REFRESH_TOKEN (ghi vào .env)
 *
 * Upload bằng Claude qua trình duyệt (skill skills/youtube-studio-upload — không cần API, không giới hạn ~6 video/ngày):
 *   npm run -s youtube-upload -- --next-json [--limit N]
 *       → JSON việc cần làm: các phần liền mạch đã recap xong, tiêu đề / mô tả / danh sách phát / link recap của từng phần chưa upload
 *   npm run -s youtube-upload -- --mark <key> --video-id <id> [--playlist-id <id>]
 *       → ghi vào sổ upload là phần <key> đã upload (đã vào danh sách phát của phim) — chạy lại không upload lại
 *
 * Mỗi lần chạy:
 * 1. Đọc sheet (RECAP_SHEET_URL, trang RECAP_SHEET_TAB) từ trên xuống + sổ recap storage/recap-sheet/state.json
 *    → ghi storage/youtube-upload/danh-sach.csv: tên phim, phần k (thứ tự trong sheet), link gốc, link recap, trạng thái,
 *    link YouTube, danh sách phát.
 * 2. Mỗi phim: upload các phần LIỀN MẠCH từ phần 1 (thứ tự sheet) đã recap xong, dừng ở phần đầu tiên chưa xong (vd 1–3 xong,
 *    4–6 chưa, 7–8 xong → upload 1–3; 4–6 xong thì upload tiếp 4–8). Tạo danh sách phát (1 lần / tên phim), thêm theo thứ tự. Tiêu đề "<Tên phim> | Phần k", chế độ YT_PRIVACY (mặc định public).
 * 3. Sổ storage/youtube-upload/state.json đánh dấu video đã upload / đã vào danh sách phát → chạy lại không upload lại.
 *    Hết hạn mức YouTube (~6 video/ngày) → dừng, lần sau chạy tiếp.
 */
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fetchRecapSheet } from "../src/recap/sheet";
import {
  buildPlan,
  emptyUploadState,
  findPlaylist,
  findUploaded,
  markUploaded,
  nextJobs,
  planCsv,
  playlistTitle,
  videoDescription,
  videoTitle,
  type LedgerItem,
  type PlanFilm,
  type PlanRow,
  type UploadState,
} from "../src/youtube/uploadPlan";
import { QuotaExceededError, YoutubeClient, authorizeInteractive, credsFromEnv, type Privacy } from "../src/youtube/youtubeApi";

const DIR = path.resolve(process.env.YT_UPLOAD_DIR ?? "./storage/youtube-upload");
const STATE = path.join(DIR, "state.json");
const CSV = path.join(DIR, "danh-sach.csv");
const LOCK = path.join(DIR, ".lock");
const LEDGER = path.resolve(process.env.RECAP_SHEET_STATE ?? "./storage/recap-sheet/state.json");
const SERVE_DIR = path.resolve(process.env.SERVE_DIR ?? "./storage/serve");

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

function saveState(state: UploadState): void {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(`${STATE}.tmp`, JSON.stringify(state, null, 2));
  fs.renameSync(`${STATE}.tmp`, STATE);
}

function writeCsv(rows: PlanRow[], state: UploadState): void {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(CSV, "\uFEFF" + planCsv(rows, state)); // BOM: Excel đọc đúng tiếng Việt
}

/** File video recap: bản trong SERVE_DIR (link do chính bot phát) nếu có, không thì tải về thư mục tạm. */
async function localVideo(url: string): Promise<{ file: string; temp: boolean }> {
  const name = decodeURIComponent(path.basename(new URL(url).pathname));
  const local = path.join(SERVE_DIR, name);
  if (name && fs.existsSync(local)) return { file: local, temp: false };
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`tải video recap lỗi HTTP ${res.status}: ${url}`);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "yt-up-")), name || "recap.mp4");
  await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), fs.createWriteStream(file));
  return { file, temp: true };
}

const DESCRIPTION_EXTRA = (process.env.YT_DESCRIPTION ?? "").replace(/\\n/g, "\n").trim();
const description = (row: PlanRow) => videoDescription(row, DESCRIPTION_EXTRA);

/** Danh sách phát / video của kênh — đọc 1 lần mỗi lần chạy (thêm cái mới tạo vào đây). */
let channelPlaylists: { id: string; title: string }[] | null = null;
let channelUploads: { id: string; title: string }[] | null = null;
const playlistMembers = new Map<string, Set<string>>();

/** Thêm video vào danh sách phát — bỏ qua nếu đã có trong danh sách (không thêm 2 lần). */
async function addToPlaylistOnce(yt: YoutubeClient, playlistId: string, videoId: string): Promise<boolean> {
  let members = playlistMembers.get(playlistId);
  if (!members) {
    members = await yt.listPlaylistVideoIds(playlistId);
    playlistMembers.set(playlistId, members);
  }
  if (members.has(videoId)) return false;
  await yt.addToPlaylist(playlistId, videoId);
  members.add(videoId);
  return true;
}

async function ensurePlaylist(yt: YoutubeClient, state: UploadState, film: PlanFilm, privacy: Privacy): Promise<string> {
  const have = state.playlists[film.filmKey];
  if (have) return have.playlistId;
  // Sổ chưa có: tìm trên kênh danh sách cùng tên (tạo tay / qua Studio / lần trước chưa ghi sổ) → dùng lại, không tạo trùng.
  channelPlaylists ??= await yt.listMyPlaylists();
  const found = findPlaylist(channelPlaylists, film.film);
  if (found) {
    state.playlists[film.filmKey] = { playlistId: found.id, title: found.title, createdAt: new Date().toISOString() };
    saveState(state);
    console.log(`  📃 dùng lại danh sách phát đã có "${found.title}": https://www.youtube.com/playlist?list=${found.id}`);
    return found.id;
  }
  const title = playlistTitle(film.film);
  const playlistId = await yt.createPlaylist(title, `Recap phim ${film.film}`, privacy);
  state.playlists[film.filmKey] = { playlistId, title, createdAt: new Date().toISOString() };
  channelPlaylists.push({ id: playlistId, title });
  saveState(state);
  console.log(`  📃 tạo danh sách phát "${title}": https://www.youtube.com/playlist?list=${playlistId}`);
  return playlistId;
}

async function main(): Promise<void> {
  if (flag("auth")) {
    const id = process.env.YT_CLIENT_ID?.trim();
    const secret = process.env.YT_CLIENT_SECRET?.trim();
    if (!id || !secret) throw new Error("Thiếu YT_CLIENT_ID / YT_CLIENT_SECRET trong .env (OAuth client loại Desktop app).");
    const token = await authorizeInteractive(id, secret, Number(opt("port") ?? 8765));
    console.log(`\nThêm dòng này vào .env (giữ bí mật):\nYT_REFRESH_TOKEN=${token}`);
    return;
  }

  const sheetUrl = process.env.RECAP_SHEET_URL?.trim();
  if (!sheetUrl) throw new Error("Thiếu RECAP_SHEET_URL trong .env");
  const nextJson = flag("next-json");
  const markKey = opt("mark");
  const dryRun = flag("dry-run");
  const limit = Number(opt("limit") ?? Infinity);
  const privacy = (process.env.YT_PRIVACY?.trim() || "public") as Privacy;
  if (!["public", "unlisted", "private"].includes(privacy)) throw new Error(`YT_PRIVACY không hợp lệ: ${privacy}`);

  fs.mkdirSync(DIR, { recursive: true });
  if (nextJson) {
    // Chỉ đọc: không khoá, chỉ in JSON ra stdout (Claude đọc).
    const parts = await fetchRecapSheet(sheetUrl, process.env.RECAP_SHEET_TAB?.trim() || "film recap");
    const ledger = readJson<{ items?: Record<string, LedgerItem> }>(LEDGER, {}).items ?? {};
    const state = readJson<UploadState>(STATE, emptyUploadState());
    const plan = buildPlan(parts, ledger, state);
    writeCsv(plan.rows, state);
    console.log(JSON.stringify({ csv: CSV, jobs: nextJobs(plan.films, state, privacy, limit, DESCRIPTION_EXTRA) }, null, 2));
    return;
  }
  // Không cho 2 lần chạy cùng lúc (upload trùng).
  try {
    fs.writeFileSync(LOCK, String(process.pid), { flag: "wx" });
  } catch {
    const pid = Number(fs.readFileSync(LOCK, "utf-8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      /* tiến trình cũ đã chết */
    }
    if (alive) throw new Error(`Đang có lần chạy khác (pid ${pid}).`);
    fs.writeFileSync(LOCK, String(process.pid));
  }
  try {
    const parts = await fetchRecapSheet(sheetUrl, process.env.RECAP_SHEET_TAB?.trim() || "film recap");
    const ledger = readJson<{ items?: Record<string, LedgerItem> }>(LEDGER, {}).items ?? {};
    const state = readJson<UploadState>(STATE, emptyUploadState());
    let plan = buildPlan(parts, ledger, state);
    if (markKey) {
      const videoId = opt("video-id");
      if (!videoId) throw new Error("--mark cần --video-id <id>");
      console.log(`✅ đã ghi: ${markUploaded(state, plan.films, markKey, videoId, opt("playlist-id"))}`);
      saveState(state);
      writeCsv(buildPlan(parts, ledger, state).rows, state);
      return;
    }
    writeCsv(plan.rows, state);
    console.log(`Sheet: ${plan.rows.length} link, ${plan.films.length} phim → ${CSV}`);

    const ready = plan.films.filter((f) => f.toUpload.length || f.toAddToPlaylist.length);
    for (const f of plan.films) {
      if (!f.blockedAt) continue;
      const b = f.blockedAt;
      const done = f.rows.filter((r) => r.part < b.part).length;
      console.log(`⏸ ${f.film}: ${done ? `upload tới phần ${done}, ` : ""}chờ phần ${b.part}/${b.partCount} (${b.status}${b.error ? `: ${b.error.slice(0, 80)}` : ""})`);
    }
    if (!ready.length) {
      console.log("Không có video nào cần upload.");
      return;
    }
    for (const f of ready) console.log(`▶️ ${f.film}: upload ${f.toUpload.map((r) => `phần ${r.part}`).join(", ") || "—"}${f.toAddToPlaylist.length ? `; thêm vào danh sách phát ${f.toAddToPlaylist.length} video đã upload` : ""}`);
    if (dryRun) {
      console.log("--dry-run: không upload.");
      return;
    }

    const creds = credsFromEnv();
    if (!creds) throw new Error("Thiếu YT_CLIENT_ID / YT_CLIENT_SECRET / YT_REFRESH_TOKEN trong .env (lấy refresh token: npm run youtube-upload -- --auth).");
    const yt = new YoutubeClient(creds);
    const ch = await yt.channel();
    console.log(`Kênh: ${ch.title} (https://www.youtube.com/channel/${ch.id}), chế độ ${privacy}`);

    let uploaded = 0;
    try {
      for (const f of ready) {
        console.log(`\n🎬 ${f.film}`);
        const playlistId = await ensurePlaylist(yt, state, f, privacy);
        for (const r of f.toAddToPlaylist) {
          const added = await addToPlaylistOnce(yt, playlistId, state.videos[r.key].videoId);
          state.videos[r.key].inPlaylist = true;
          saveState(state);
          console.log(`  ➕ phần ${r.part} ${added ? "vào danh sách phát" : "đã có trong danh sách phát"}`);
        }
        for (const r of f.toUpload) {
          if (uploaded >= limit) throw new LimitReached();
          const title = videoTitle(r);
          // Video cùng tiêu đề đã có trên kênh (upload trước mà chưa ghi sổ / qua Studio chưa --mark / upload tay) → dùng lại.
          channelUploads ??= await yt.listMyUploads();
          const existing = findUploaded(channelUploads, title);
          if (existing) {
            state.videos[r.key] = { videoId: existing.id, title, uploadedAt: new Date().toISOString() };
            saveState(state);
            await addToPlaylistOnce(yt, playlistId, existing.id);
            state.videos[r.key].inPlaylist = true;
            saveState(state);
            console.log(`  ♻️ "${title}" đã có trên kênh → https://youtu.be/${existing.id} (không upload lại)`);
            continue;
          }
          const { file, temp } = await localVideo(r.recapUrl);
          try {
            let last = 0;
            const up = await yt.uploadVideo(file, { title, description: description(r), privacy }, (sent, total) => {
              const pct = Math.floor((sent / total) * 10) * 10;
              if (pct > last) {
                last = pct;
                process.stdout.write(`\r  ⬆️ phần ${r.part}: ${pct}%`);
              }
            });
            process.stdout.write("\n");
            // Ghi ngay sau khi upload — lỗi bước sau (danh sách phát) không làm upload lại.
            state.videos[r.key] = { videoId: up.id, title, uploadedAt: new Date().toISOString() };
            saveState(state);
            uploaded++;
            console.log(`  ✅ "${title}" → https://youtu.be/${up.id}${up.privacyStatus !== privacy ? ` (YouTube để ${up.privacyStatus})` : ""}`);
            channelUploads.push({ id: up.id, title });
            await addToPlaylistOnce(yt, playlistId, up.id);
            state.videos[r.key].inPlaylist = true;
            saveState(state);
          } finally {
            if (temp) fs.rmSync(path.dirname(file), { recursive: true, force: true });
          }
        }
      }
    } catch (err) {
      if (err instanceof LimitReached) console.log(`\nĐã upload ${uploaded} video (--limit) — chạy lại để làm tiếp.`);
      else if (err instanceof QuotaExceededError) console.log(`\n⏸ ${err.message}`);
      else throw err;
    } finally {
      plan = buildPlan(parts, ledger, state);
      writeCsv(plan.rows, state);
    }
    console.log(`\nXong: upload ${uploaded} video. Danh sách: ${CSV}`);
  } finally {
    fs.rmSync(LOCK, { force: true });
  }
}

class LimitReached extends Error {}

main().catch((err) => {
  console.error(`❌ ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
