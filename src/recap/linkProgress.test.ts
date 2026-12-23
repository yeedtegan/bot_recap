import assert from "node:assert/strict";
import { test } from "node:test";
import { formatLinkProgress, linkProgress } from "./linkProgress";
import type { RecapItem } from "../dist/recapCoordinator";
import type { DistTask } from "../dist/taskStore";
import type { WorkerRecord } from "../dist/workers";

const now = 10 * 3600_000;
const item = (id: string, row: number, extra: Partial<RecapItem> = {}): RecapItem => ({
  key: `yt:${id}`,
  link: `https://youtu.be/${id}`,
  title: "Mật Danh",
  partIndex: 1,
  partCount: 2,
  note: "",
  row,
  taskId: `t-${id}`,
  status: "queued",
  queuedAt: 0,
  updatedAt: 0,
  ...extra,
});
const task = (id: string, status: DistTask["status"], workerId: string | null = null): DistTask =>
  ({ taskId: `t-${id}`, kind: "recap", status, attempts: 1, maxAttempts: 3, workerId }) as DistTask;

test("linkProgress: đang recap → worker, lần thử, đã chạy, bước, file mới", () => {
  const items = { "yt:a": item("a", 5) };
  const workers = [
    { workerId: "recap-1", health: "online", lastSeen: now, firstSeen: 0, task: { taskId: "t-a", phase: "recapping", startedAt: now - 42 * 60_000, latestFile: "script.md", latestAt: now - 3 * 60_000 } },
  ] as WorkerRecord[];
  const [p] = linkProgress({ links: ["https://www.youtube.com/watch?v=a&list=x"], items, tasks: [task("a", "leased", "recap-1")], workers, now });
  const out = formatLinkProgress(p, now);
  assert.match(out, /^🎬 Mật Danh phần 1\/2 — dòng 5\n {3}⏳ Chưa xong — worker đang recap\./);
  assert.match(out, /👷 recap-1 · lần 1\/3 · đã chạy 42p/);
  assert.match(out, /bước: recap \(Claude\) · file mới: script\.md \(3p trước\)/);
});

test("linkProgress: giao worker mà worker không báo → cảnh báo; chờ nhận; máy tải đang tải; chưa có trong sổ theo sheet", () => {
  const items = {
    "yt:a": item("a", 5),
    "yt:b": item("b", 6),
    "yt:c": item("c", 7, { fetch: { status: "waiting", server: "mac", requestedAt: now - 5 * 60_000 } }),
  };
  const tasks = [task("a", "leased", "recap-2"), task("b", "pending")];
  const links = ["https://youtu.be/a", "https://youtu.be/b", "https://youtu.be/c", "https://youtu.be/d", "https://youtu.be/e"];
  const res = linkProgress({ links, items, tasks, workers: [], sheetRows: new Map([["yt:d", 120]]), now });
  const out = res.map((r) => formatLinkProgress(r, now));
  assert.match(out[0], /👷 giao recap-2 · lần 1\/3\n {3}⚠️ worker không báo/);
  assert.match(out[1], /chờ worker nhận\.\n {3}đã thử 1\/3 lần/);
  assert.match(out[2], /máy tải đang tải video gốc\.\n {3}📦 máy tải mac · đang tải 5p/);
  assert.match(out[3], /dòng 120 nhưng bot chưa đọc tới/);
  assert.match(out[4], /không có trên sheet/);
});

test("linkProgress: xong / lỗi → chỉ thông báo như bot", () => {
  const items = { "yt:a": item("a", 5, { status: "done", url: "http://x/r.mp4" }), "yt:b": item("b", 6, { status: "failed", error: "unavailable: Private video" }) };
  const res = linkProgress({ links: ["https://youtu.be/a", "https://youtu.be/b"], items, tasks: [], workers: null, now });
  assert.equal(formatLinkProgress(res[0], now), "🎬 Mật Danh phần 1/2 — dòng 5\n   ✅ http://x/r.mp4");
  assert.match(formatLinkProgress(res[1], now), /Video gốc đã bị xoá/);
});
