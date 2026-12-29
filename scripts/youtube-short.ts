/**
 * Danh sách + sổ upload CHUỖI SHORT 90 giây lên YouTube — chạy trên máy bot điều phối. Việc upload do Claude làm qua YouTube Studio
 * (skill skills/youtube-short-upload); script này không gọi YouTube:
 *
 *   npm run youtube-short                              # in phim từ dưới lên: đã upload / sẵn sàng / đang chờ short nào
 *   npm run -s youtube-short -- --next-json [--limit N]
 *       → JSON short cần upload: phim từ DƯỚI sheet lên, trong phim short liền mạch từ đầu
 *   npm run -s youtube-short -- --mark "<key>" --video-id <id> [--playlist-id <PL…>]
 *       → ghi short đã upload + đã vào danh sách phát (chạy lại không upload lại)
 *
 * Đọc: trang RECAP_SHORT_TAB của RECAP_SHORT_SHEET_URL (mặc định RECAP_SHEET_URL), sổ short storage/recap-short/state.json.
 * Ghi: storage/youtube-upload/short-state.json, storage/youtube-upload/danh-sach-short.csv. Chế độ YT_PRIVACY, mô tả thêm YT_DESCRIPTION.
 */
import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fetchRecapSheet } from "../src/recap/sheet";
import { buildShortPlan, markShortUploaded, nextShortJobs, shortPlanCsv, type ShortLedgerItem } from "../src/youtube/shortPlan";
import { emptyUploadState, type UploadState } from "../src/youtube/uploadPlan";

const DIR = path.resolve(process.env.YT_UPLOAD_DIR ?? "./storage/youtube-upload");
const STATE = path.join(DIR, "short-state.json");
const CSV = path.join(DIR, "danh-sach-short.csv");
const LEDGER = path.resolve("./storage/recap-short/state.json");
const BOM = String.fromCharCode(0xfeff); // Excel đọc đúng tiếng Việt

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

/** Chưa có file → undefined; file hỏng → ném lỗi (coi như sổ trống thì sẽ upload trùng). */
function readJson<T>(file: string): T | undefined {
  if (!fs.existsSync(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
}

function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, text);
  fs.renameSync(`${file}.tmp`, file);
}

async function main(): Promise<void> {
  const sheetUrl = (process.env.RECAP_SHORT_SHEET_URL || process.env.RECAP_SHEET_URL)?.trim();
  const tab = process.env.RECAP_SHORT_TAB?.trim();
  if (!sheetUrl || !tab) throw new Error("Thiếu RECAP_SHORT_TAB / RECAP_SHEET_URL trong .env (chạy trên máy bot điều phối).");
  const ledger = readJson<{ items?: Record<string, ShortLedgerItem> }>(LEDGER)?.items;
  if (!ledger) throw new Error(`Chưa có sổ short ${LEDGER} (chạy trên máy bot điều phối).`);
  const privacy = process.env.YT_PRIVACY?.trim() || "public";
  if (!["public", "unlisted", "private"].includes(privacy)) throw new Error(`YT_PRIVACY không hợp lệ: ${privacy}`);
  const limit = args.includes("--limit") ? Number(opt("limit")) : Infinity;
  if (!(limit >= 1)) throw new Error("--limit phải là số ≥ 1");

  const parts = await fetchRecapSheet(sheetUrl, tab, fetch, { requireTab: true });
  const state = readJson<UploadState>(STATE) ?? emptyUploadState();
  const films = buildShortPlan(parts, ledger, state);

  if (args.includes("--mark")) {
    const key = opt("mark");
    const videoId = opt("video-id");
    if (!key || !videoId) throw new Error('--mark "<key>" cần --video-id <id>');
    const line = markShortUploaded(state, films, key, videoId, opt("playlist-id"));
    writeAtomic(STATE, JSON.stringify(state, null, 2));
    writeAtomic(CSV, BOM + shortPlanCsv(buildShortPlan(parts, ledger, state), state));
    console.log(`✅ đã ghi: ${line}`);
    return;
  }
  writeAtomic(CSV, BOM + shortPlanCsv(films, state));
  if (args.includes("--next-json")) {
    const extra = (process.env.YT_DESCRIPTION ?? "").replaceAll("\\n", "\n").trim();
    console.log(JSON.stringify({ csv: CSV, jobs: nextShortJobs(films, state, privacy, limit, extra) }, null, 2));
    return;
  }
  // Mặc định: tình hình các phim đã có short (từ dưới lên).
  for (const f of films) {
    if (!f.rows.some((r) => r.short)) continue;
    const b = f.blockedAt;
    const uploaded = f.rows.filter((r) => r.status === "đã upload").length;
    const where = b ? [b.partCount > 1 ? `phần ${b.part}` : "", b.short ? `short ${b.short}/${b.shortCount}` : ""].filter(Boolean).join(" ") : "";
    const wait = b ? `chờ ${where} (${b.status}${b.error ? `: ${b.error.slice(0, 80)}` : ""})` : "đủ short";
    console.log(`${f.toUpload.length ? "▶️" : b ? "⏸" : "✅"} ${f.film}: đã upload ${uploaded}, cần upload ${f.toUpload.length}, ${wait}`);
  }
  console.log(`Danh sách: ${CSV}`);
}

main().catch((err) => {
  console.error(`❌ ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
