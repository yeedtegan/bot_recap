import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fetchRecapSheet } from "../src/recap/sheet";
import { filmStatusAt, formatFilmStatus, parseRows, type LedgerItem } from "../src/recap/filmStatus";

/**
 * Tra phim theo dòng trên Google Sheet (chạy trên máy bot điều phối — cần sổ storage/recap-sheet/state.json):
 *   npm run film-status -- 3,9          # dòng 3 và 9
 *   npm run film-status -- 12-20        # khoảng dòng
 *   npm run film-status -- 3 --json     # in JSON
 * In cả phim chứa dòng đó: mọi phần (dòng liền nhau cùng tên), trạng thái từng phần, link video recap, đã xong hết chưa.
 * Chỉ ĐỌC sheet + sổ, không sửa gì (chạy lúc bot đang chạy được).
 *
 * Env: RECAP_SHEET_URL, RECAP_SHEET_TAB (như bot), RECAP_SHEET_STATE (sổ, mặc định ./storage/recap-sheet/state.json).
 */
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const rows = parseRows(args.filter((a) => a !== "--json"));
  if (!rows.length) throw new Error("Cần số dòng: npm run film-status -- 3,9 (hoặc 12-20)");
  const sheetUrl = process.env.RECAP_SHEET_URL?.trim();
  if (!sheetUrl) throw new Error("Thiếu RECAP_SHEET_URL trong .env");
  const statePath = path.resolve(process.env.RECAP_SHEET_STATE ?? "./storage/recap-sheet/state.json");
  let items: Record<string, LedgerItem> = {};
  try {
    items = (JSON.parse(fs.readFileSync(statePath, "utf-8")) as { items?: Record<string, LedgerItem> }).items ?? {};
  } catch {
    console.warn(`(không đọc được sổ ${statePath} — mọi dòng hiện "chưa đọc tới")`);
  }
  const parts = await fetchRecapSheet(sheetUrl, process.env.RECAP_SHEET_TAB?.trim() || "film recap");
  const out = rows.map((row) => ({ row, film: filmStatusAt(parts, items, row) }));
  if (json) {
    console.log(JSON.stringify(out.map((o) => o.film ?? { row: o.row, error: "không có link trên sheet" }), null, 2));
    return;
  }
  // Nhiều dòng cùng 1 phim → in phim đó 1 lần.
  const shown = new Set<string>();
  for (const { row, film } of out) {
    if (!film) {
      console.log(`dòng ${row}: không có link trên sheet\n`);
      continue;
    }
    const id = `${film.parts[0].row}-${film.title}`;
    if (shown.has(id)) continue;
    shown.add(id);
    console.log(`${formatFilmStatus(film)}\n`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
