import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { extractLinks } from "../src/recap/lookupReply";
import { formatLinkProgress, linkProgress } from "../src/recap/linkProgress";
import { fetchRecapSheet } from "../src/recap/sheet";
import type { RecapItem } from "../src/dist/recapCoordinator";
import type { DistTask } from "../src/dist/taskStore";
import type { WorkerRecord } from "../src/dist/workers";

/**
 * Tiến độ recap theo LINK video gốc — chạy trên máy bot điều phối (trong thư mục bot):
 *   npm run -s link-status -- https://youtu.be/aaa https://youtu.be/bbb
 *   npm run -s link-status -- --file links.txt          # mỗi dòng / chỗ nào có link đều lấy
 *   pbpaste | npm run -s link-status                     # đọc link từ stdin
 *   npm run -s link-status -- <link> --watch 30          # làm mới mỗi 30 giây (mặc định 15), Ctrl+C để thoát
 *   npm run -s link-status -- <link> --json
 * Mỗi link: thông báo như nút "🔎 Tìm link recap" (xong → link recap / lỗi / chưa có) + chi tiết: worker nào đang làm, lần thử,
 * đã chạy bao lâu, bước, file mới nhất; máy tải nào đang tải. Link chưa có trong sổ → đọc sheet để báo dòng / không có trên sheet.
 * Chỉ ĐỌC (sổ + hàng đợi + API GET /dist/workers + sheet), chạy lúc bot đang chạy được.
 *
 * Env (như bot): DIST_TOKEN, DIST_HOST, DIST_PORT, RECAP_SHEET_URL, RECAP_SHEET_TAB, RECAP_SHEET_STATE.
 */

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return fallback;
  }
}

async function fetchWorkers(): Promise<WorkerRecord[] | null> {
  const token = process.env.DIST_TOKEN?.trim();
  if (!token) return null;
  const host = (process.env.DIST_HOST ?? "127.0.0.1").replace(/^0\.0\.0\.0$/, "127.0.0.1");
  const port = process.env.DIST_PORT ?? "8791";
  try {
    const res = await fetch(`http://${host}:${port}/dist/workers`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    return ((await res.json()) as { workers: WorkerRecord[] }).workers;
  } catch {
    return null;
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf-8");
}

async function once(links: string[], json: boolean): Promise<string> {
  const tasksFile = path.resolve("./storage/dist/tasks.json");
  const stateFile = path.resolve(process.env.RECAP_SHEET_STATE ?? "./storage/recap-sheet/state.json");
  const tasks = readJson<{ tasks: DistTask[] }>(tasksFile, { tasks: [] }).tasks;
  const items = readJson<{ items: Record<string, RecapItem> }>(stateFile, { items: {} }).items;
  const workers = await fetchWorkers();
  const now = Date.now();
  let result = linkProgress({ links, items, tasks, workers, now });
  // Có link chưa có trong sổ → đọc sheet 1 lần để báo dòng.
  const sheetUrl = process.env.RECAP_SHEET_URL?.trim();
  if (sheetUrl && result.some((r) => !r.lookup.found)) {
    const parts = await fetchRecapSheet(sheetUrl, process.env.RECAP_SHEET_TAB?.trim() || "film recap").catch((err) => {
      console.warn(`(không đọc được sheet: ${err instanceof Error ? err.message : err})`);
      return null;
    });
    if (parts) {
      const sheetRows = new Map<string, number>();
      for (const p of parts) if (!sheetRows.has(p.key)) sheetRows.set(p.key, p.row);
      result = linkProgress({ links, items, tasks, workers, sheetRows, now });
    }
  }
  if (json) return JSON.stringify(result, null, 2);
  const notes: string[] = [];
  if (workers === null) notes.push("⚠️ Không gọi được API bot điều phối (bot tắt / sai DIST_TOKEN / DIST_HOST) — không có tiến độ worker.");
  const missing = [tasksFile, stateFile].filter((f) => !fs.existsSync(f));
  if (missing.length) notes.push(`⚠️ Không thấy ${missing.join(", ")} — chạy lệnh này trên MÁY BOT ĐIỀU PHỐI (trong thư mục bot).`);
  const head = `🔎 Tiến độ ${links.length} link — ${new Date(now).toLocaleString("vi-VN", { hour12: false })}`;
  return [head, "", result.map((r) => formatLinkProgress(r, now, workers !== null)).join("\n\n"), ...(notes.length ? ["", ...notes] : [])].join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const f = args.indexOf("--file");
  const w = args.indexOf("--watch");
  let text = args.join(" ");
  if (f >= 0) text += `\n${fs.readFileSync(args[f + 1], "utf-8")}`;
  const links = extractLinks(text);
  if (!links.length) links.push(...extractLinks(await readStdin()));
  if (!links.length) throw new Error("Cần link video gốc: npm run -s link-status -- <link> [<link>…] (hoặc --file links.txt, hoặc qua stdin)");
  if (w < 0) {
    console.log(await once(links, json));
    return;
  }
  const every = Math.max(5, Number(args[w + 1]) || 15) * 1000;
  for (;;) {
    const out = await once(links, json);
    process.stdout.write("\x1b[2J\x1b[H");
    console.log(`${out}\n\n(làm mới mỗi ${every / 1000} giây — Ctrl+C để thoát)`);
    await new Promise((r) => setTimeout(r, every));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
