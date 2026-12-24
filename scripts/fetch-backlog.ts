import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fetchServersFromEnv } from "../src/fetch/fetchClient";
import { buildFetchBacklog, probeFetchServer } from "../src/fetch/fetchStatus";
import type { RecapItem } from "../src/dist/recapCoordinator";
import type { DistTask } from "../src/dist/taskStore";

/**
 * Số video đã tải xong ở máy tải nhưng CHƯA giao worker (chưa worker nào nhận) — chạy trên MÁY BOT ĐIỀU PHỐI, trong thư mục bot:
 *   npm run -s fetch-backlog              # in 1 lần
 *   npm run -s fetch-backlog -- --watch   # làm mới mỗi 15 giây (--watch 30: mỗi 30 giây), Ctrl+C để thoát
 *   npm run -s fetch-backlog -- --json    # JSON: các mục sổ đã tải chưa giao
 * Đọc sổ (storage/recap-sheet/state.json) + hàng việc (storage/dist/tasks.json); hỏi máy tải (GET /fetch, máy chạy code mới) để
 * đối chiếu: video thừa ở máy tải, máy tải xong mà bot chưa biết. Chỉ ĐỌC.
 */

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return null;
  }
}

async function once(json: boolean): Promise<string> {
  const stateFile = path.resolve(process.env.RECAP_SHEET_STATE ?? "./storage/recap-sheet/state.json");
  const tasksFile = path.resolve("./storage/dist/tasks.json");
  const state = readJson<{ items: Record<string, RecapItem> }>(stateFile);
  const store = readJson<{ tasks: DistTask[] }>(tasksFile);
  const missing = [[stateFile, state], [tasksFile, store]].filter(([, v]) => !v).map(([f]) => f);
  if (missing.length) throw new Error(`Không đọc được ${missing.join(", ")} — chạy lệnh này trên MÁY BOT ĐIỀU PHỐI, trong thư mục bot.`);
  const items = Object.values(state!.items ?? {});
  const tasks = store!.tasks ?? [];
  if (json) {
    const status = new Map(tasks.map((t) => [t.taskId, t.status]));
    const list = items.filter((i) => i.status === "queued" && i.fetch?.status === "ready" && status.get(i.taskId) === "pending");
    return JSON.stringify(list.map((i) => ({ row: i.row, title: i.title, link: i.link, part: `${i.partIndex}/${i.partCount}`, server: i.fetch?.server, id: i.fetch?.id, size: i.fetch?.size })), null, 2);
  }
  let probes;
  try {
    probes = await Promise.all((fetchServersFromEnv() ?? []).map(probeFetchServer));
  } catch (err) {
    probes = undefined;
    console.error(`(không đọc được cấu hình máy tải: ${err instanceof Error ? err.message : err})`);
  }
  return buildFetchBacklog({ items, tasks, probes, now: Date.now() });
}

async function main(): Promise<void> {
  const json = process.argv.includes("--json");
  const wi = process.argv.indexOf("--watch");
  if (wi < 0) {
    console.log(await once(json));
    return;
  }
  const sec = Math.max(5, Number(process.argv[wi + 1]) || 15);
  for (;;) {
    const text = await once(json);
    process.stdout.write(`\x1b[2J\x1b[H${text}\n\n(làm mới mỗi ${sec} giây — Ctrl+C để thoát)\n`);
    await new Promise((r) => setTimeout(r, sec * 1000));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
