import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fetchServersFromEnv, type FetchServerConfig } from "../src/fetch/fetchClient";
import { formatFetchLedger, formatFetchServer, probeFetchServer as probe } from "../src/fetch/fetchStatus";
import type { RecapItem } from "../src/dist/recapCoordinator";

/**
 * Hàng chờ tải của các máy tải — đang tải, chờ tải, đã tải chờ worker kéo, lỗi:
 *   npm run -s fetch-status                     # mọi máy tải khai trong .env (FETCH_SERVERS_FILE / FETCH_SERVER_URL)
 *   npm run -s fetch-status -- --server lamtran # chỉ 1 máy (theo tên)
 *   npm run -s fetch-status -- --url http://100.101.86.126:8795 --token <token>   # hỏi thẳng 1 máy
 *   npm run -s fetch-status -- --all            # liệt kê hết việc đã tải / lỗi (mặc định 5 việc mỗi loại)
 *   npm run -s fetch-status -- --watch 15       # làm mới mỗi 15 giây, Ctrl+C để thoát
 *   npm run -s fetch-status -- --json
 * Chạy trên máy bot điều phối: kèm phần sổ (storage/recap-sheet/state.json). Chạy ngay trên máy tải (chỉ có FETCH_SERVER_TOKEN):
 * tự hỏi máy tải của chính nó (FETCH_SERVER_HOST / FETCH_SERVER_PORT). Chỉ ĐỌC.
 */

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(name);

function servers(): FetchServerConfig[] {
  const url = arg("--url");
  if (url) {
    const token = arg("--token") ?? process.env.FETCH_SERVER_TOKEN?.trim();
    if (!token) throw new Error("--url cần kèm --token");
    return [{ name: "may-tai", url, token }];
  }
  let list = fetchServersFromEnv();
  if (!list) {
    // Trên máy tải: hỏi máy tải của chính nó.
    const token = process.env.FETCH_SERVER_TOKEN?.trim();
    if (!token) throw new Error("Chưa khai máy tải: đặt FETCH_SERVERS_FILE / FETCH_SERVER_URL + FETCH_SERVER_TOKEN, hoặc dùng --url --token");
    const host = (process.env.FETCH_SERVER_HOST?.trim() || "127.0.0.1").replace(/^0\.0\.0\.0$/, "127.0.0.1");
    list = [{ name: "may-nay", url: `http://${host}:${process.env.FETCH_SERVER_PORT?.trim() || 8795}`, token }];
  }
  const only = arg("--server");
  if (only) {
    list = list.filter((s) => s.name === only);
    if (!list.length) throw new Error(`không có máy tải tên "${only}" trong cấu hình`);
  }
  return list;
}

function ledger(): RecapItem[] | null {
  const file = path.resolve(process.env.RECAP_SHEET_STATE ?? "./storage/recap-sheet/state.json");
  try {
    return Object.values((JSON.parse(fs.readFileSync(file, "utf-8")) as { items: Record<string, RecapItem> }).items ?? {});
  } catch {
    return null;
  }
}

async function once(list: FetchServerConfig[]): Promise<string> {
  const probes = await Promise.all(list.map(probe));
  const items = ledger();
  if (flag("--json")) return JSON.stringify({ servers: probes, ledger: items?.filter((i) => i.status === "queued" && i.fetch).map((i) => ({ row: i.row, link: i.link, fetch: i.fetch })) ?? null }, null, 2);
  const now = Date.now();
  const time = new Date(now).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
  const parts = [`📦 Hàng chờ máy tải — ${time}`, ...probes.map((p) => formatFetchServer(p, now, { all: flag("--all") }))];
  if (items) parts.push(formatFetchLedger(items, now));
  return parts.join("\n\n");
}

async function main(): Promise<void> {
  const list = servers();
  const w = arg("--watch");
  if (!flag("--watch")) {
    console.log(await once(list));
    return;
  }
  const sec = Math.max(5, Number(w) || 15);
  for (;;) {
    const text = await once(list);
    process.stdout.write(`\x1b[2J\x1b[H${text}\n\n(làm mới mỗi ${sec} giây — Ctrl+C để thoát)\n`);
    await new Promise((r) => setTimeout(r, sec * 1000));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
