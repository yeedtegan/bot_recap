import assert from "node:assert/strict";
import { test } from "node:test";
import { formatFetchLedger, formatFetchServer } from "./fetchStatus";
import type { RecapItem } from "../dist/recapCoordinator";

const NOW = Date.UTC(2026, 11, 24, 3, 0);
const MIN = 60_000;

test("formatFetchServer: đếm + liệt kê đang tải / chờ / đã tải / lỗi; máy chết; máy code cũ", () => {
  const text = formatFetchServer(
    {
      name: "lamtran",
      url: "http://w:8795",
      view: {
        concurrency: 2,
        serveOnly: false,
        now: NOW,
        jobs: [
          { id: "yt-a", url: "https://youtu.be/a", status: "downloading", queuedAt: NOW - 20 * MIN, startedAt: NOW - 12 * MIN, lastAccess: NOW, downloaded: 1.5e9 },
          { id: "yt-b", url: "https://youtu.be/b", status: "queued", queuedAt: NOW - 5 * MIN, lastAccess: NOW, position: 1 },
          { id: "yt-c", url: "https://youtu.be/c", status: "done", title: "Phim C", size: 2e9, queuedAt: 0, finishedAt: NOW - 30 * MIN, lastAccess: NOW - 3 * MIN },
          { id: "yt-d", url: "https://youtu.be/d", status: "failed", error: "WARNING: x\nERROR: Sign in to confirm you're not a bot", queuedAt: 0, finishedAt: NOW - MIN, lastAccess: NOW },
        ],
      },
    },
    NOW,
  );
  assert.match(text, /lamtran .*tải 2 luồng/);
  assert.match(text, /đang tải 1 · ⏳ chờ tải 1 · ✅ đã tải 1 \(2\.00 GB\) · ❌ lỗi 1/);
  assert.match(text, /⬇️ yt-a {2}1\.50 GB {2}đã 12 phút/);
  assert.match(text, /⏳ #1 yt-b {2}chờ 5 phút — https:\/\/youtu\.be\/b/);
  assert.match(text, /✅ yt-c .*xong 30 phút trước.*— Phim C/);
  assert.match(text, /❌ yt-d .*Sign in to confirm/);
  assert.match(formatFetchServer({ name: "mac", url: "http://m", error: "ECONNREFUSED" }, NOW), /không hỏi được: ECONNREFUSED/);
  assert.match(formatFetchServer({ name: "mac", url: "http://m", oldCode: true }, NOW), /code cũ/);
});

test("formatFetchLedger: việc chưa xong theo máy tải, chờ nhờ lại, bỏ cuộc", () => {
  const it = (fetch: RecapItem["fetch"], status: RecapItem["status"] = "queued") => ({ status, fetch }) as RecapItem;
  const text = formatFetchLedger(
    [
      it({ status: "waiting", server: "lamtran" }),
      it({ status: "waiting", server: "lamtran" }),
      it({ status: "ready", server: "lamtran" }),
      it({ status: "idle", retryAt: NOW + 10 * MIN, failures: 1 }),
      it({ status: "skipped" }),
      it({ status: "waiting", server: "lamtran" }, "done"),
      it(undefined),
    ],
    NOW,
  );
  assert.match(text, /lamtran: nhờ tải chưa xong 2 · đã tải, giao worker 1/);
  assert.match(text, /chờ nhờ tải lại: 1 \(sớm nhất 10:10\)/);
  assert.match(text, /worker tự tải: 1/);
  assert.match(formatFetchLedger([], NOW), /không có việc nào/);
});

test("buildFetchBacklog: đã tải chưa giao (pending) theo máy, worker giữ, mất việc, video thừa, máy chưa báo, máy code cũ", async () => {
  const { buildFetchBacklog } = await import("./fetchStatus");
  const item = (n: number, fetch: RecapItem["fetch"], status: RecapItem["status"] = "queued") =>
    ({ key: `k${n}`, link: `https://youtu.be/v${n}`, title: `Phim ${n}`, partIndex: 1, partCount: n === 1 ? 2 : 1, row: 10 + n, taskId: `t${n}`, status, fetch, queuedAt: n }) as RecapItem;
  const task = (n: number, status: string, attempts = 0) => ({ taskId: `t${n}`, status, attempts, maxAttempts: 2 }) as unknown as import("../dist/taskStore").DistTask;
  const text = buildFetchBacklog({
    now: NOW,
    items: [
      item(1, { status: "ready", server: "lamtran", id: "yt-v1", size: 2e9 }),
      item(2, { status: "ready", server: "lamtran", id: "yt-v2", size: 1e9 }),
      item(3, { status: "ready", server: "mac", id: "yt-v3", size: 5e8 }),
      item(4, { status: "ready", server: "lamtran", id: "yt-v4", size: 1e9 }),
      item(5, { status: "ready", server: "lamtran", id: "yt-v5" }),
      item(6, { status: "waiting", server: "lamtran", id: "yt-v6" }),
      item(7, { status: "ready", server: "lamtran", id: "yt-v7" }, "done"),
    ],
    tasks: [task(1, "pending"), task(2, "pending", 1), task(3, "pending"), task(4, "leased"), task(5, "failed"), task(6, "pending"), task(7, "done")],
    probes: [
      {
        name: "lamtran",
        url: "http://w",
        view: {
          concurrency: 2,
          serveOnly: false,
          now: NOW,
          jobs: [
            { id: "yt-v1", url: "u", status: "done", size: 2e9, queuedAt: 0, finishedAt: NOW - 40 * MIN, lastAccess: NOW },
            { id: "yt-v6", url: "u", status: "done", size: 1e9, queuedAt: 0, finishedAt: NOW - MIN, lastAccess: NOW },
            { id: "yt-v7", url: "u", status: "done", title: "Phim 7", size: 3e9, queuedAt: 0, finishedAt: NOW - 90 * MIN, lastAccess: NOW },
          ],
        },
      },
      { name: "mac", url: "http://m", oldCode: true },
    ],
  });
  assert.match(text, /Tổng: 3 video \(3\.50 GB\) · worker đang giữ .*: 1/);
  assert.match(text, /🖥 lamtran: 2 video \(3\.00 GB\)/);
  assert.match(text, /dòng 11 · Phim 1 \(phần 1\/2\) · 2\.00 GB · tải xong 40 phút trước/);
  assert.match(text, /dòng 12 · Phim 2 · 1\.00 GB · worker trả lại, chờ giao lại \(đã thử 1\/2\)/);
  assert.match(text, /🖥 mac: 1 video \(500 MB\)/);
  assert.match(text, /không có việc worker.*: 1\n {3}• dòng 15 · Phim 5 · việc failed/);
  assert.match(text, /lamtran: đã tải xong 1 video, bot chưa nhận tin/);
  assert.match(text, /lamtran: 1 video thừa \(3\.00 GB\)[^\n]*\n {3}• yt-v7 · 3\.00 GB · Phim 7/);
  assert.match(text, /mac: máy tải chạy code cũ/);
  assert.doesNotMatch(text, /Phim 4 ·/);
});
