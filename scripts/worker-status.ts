import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { buildWorkerStatus } from "../src/dist/workerStatus";
import type { DistTask } from "../src/dist/taskStore";
import type { WorkerRecord } from "../src/dist/workers";
import type { RecapItem } from "../src/dist/recapCoordinator";

/**
 * Tiến độ các việc recap của worker — chạy trên máy bot điều phối:
 *   npm run -s worker-status              # in 1 lần
 *   npm run -s worker-status -- --watch   # làm mới mỗi 15 giây (--watch 30: mỗi 30 giây), Ctrl+C để thoát
 *   npm run -s worker-status -- --json    # JSON thô (worker + việc chưa xong)
 * Mỗi worker: sống / bận, việc đang làm (dòng sheet, phim, phần, lần thử), đã chạy bao lâu, bước, file mới nhất trong thư mục
 * việc. Hàng đợi: việc chờ worker, video đang ở máy tải. Cảnh báo: worker mất tín hiệu, việc treo, đợi cookies.
 * Chỉ ĐỌC (API GET /dist/workers + storage/dist/tasks.json + storage/recap-sheet/state.json).
 *
 * Env (như bot): DIST_TOKEN, DIST_HOST, DIST_PORT; RECAP_SHEET_STATE (sổ, mặc định ./storage/recap-sheet/state.json).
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

async function once(json: boolean): Promise<string> {
  const tasksFile = path.resolve("./storage/dist/tasks.json");
  const stateFile = path.resolve(process.env.RECAP_SHEET_STATE ?? "./storage/recap-sheet/state.json");
  const tasks = readJson<{ tasks: DistTask[] }>(tasksFile, { tasks: [] }).tasks;
  const items = readJson<{ items: Record<string, RecapItem> }>(stateFile, { items: {} }).items;
  const missing = [tasksFile, stateFile].filter((f) => !fs.existsSync(f));
  const workers = await fetchWorkers();
  if (json) {
    const open = tasks.filter((t) => t.kind === "recap" && (t.status === "leased" || t.status === "pending")).map(({ payload: _p, ...t }) => t);
    return JSON.stringify({ workers, tasks: open }, null, 2);
  }
  const text = buildWorkerStatus({ workers, tasks, items, now: Date.now() });
  return missing.length
    ? `${text}\n\n⚠️ Không thấy ${missing.join(", ")} — chạy lệnh này trên MÁY BOT ĐIỀU PHỐI (trong thư mục bot) để có tên phim / hàng đợi.`
    : text;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const w = args.indexOf("--watch");
  if (w < 0) {
    console.log(await once(json));
    return;
  }
  const every = Math.max(5, Number(args[w + 1]) || 15) * 1000;
  for (;;) {
    const text = await once(json);
    process.stdout.write("\x1b[2J\x1b[H");
    console.log(`${text}\n\n(làm mới mỗi ${every / 1000} giây — Ctrl+C để thoát)`);
    await new Promise((r) => setTimeout(r, every));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
