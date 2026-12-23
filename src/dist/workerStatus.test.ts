import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ago, buildWorkerStatus } from "./workerStatus";
import { latestFileIn } from "./recapWorker";
import type { DistTask } from "./taskStore";
import type { RecapItem } from "./recapCoordinator";
import type { WorkerRecord } from "./workers";

const NOW = 10_000_000_000;
const MIN = 60_000;

function task(taskId: string, status: DistTask["status"], extra: Partial<DistTask> = {}): DistTask {
  return {
    taskId, kind: "recap", group: "recap-sheet", provider: "claude", payload: { link: "x" }, meta: null, dependsOn: [], priority: [],
    status, attempts: status === "leased" ? 1 : 0, maxAttempts: 2, workerId: null, leaseToken: null, leaseUntil: 0, doneBy: null, error: null,
    createdAt: 0, updatedAt: 0, ...extra,
  };
}
function item(n: number, status: RecapItem["status"], extra: Partial<RecapItem> = {}): RecapItem {
  return { key: `k${n}`, link: `https://youtu.be/v${n}`, title: `Phim ${n}`, partIndex: 1, partCount: 1, note: "", row: n, taskId: `t${n}`, status, queuedAt: 0, updatedAt: 0, ...extra };
}
function worker(id: string, extra: Partial<WorkerRecord> = {}): WorkerRecord {
  return { workerId: id, firstSeen: 0, lastSeen: NOW - 10_000, health: "online", state: "idle", version: "abc123", ...extra };
}

test("ago: phút / giờ", () => {
  assert.equal(ago(20_000), "<1p");
  assert.equal(ago(42 * MIN), "42p");
  assert.equal(ago(65 * MIN), "1h05p");
});

test("buildWorkerStatus: worker bận (phim, lần thử, đã chạy, bước, file mới), hàng đợi, máy tải, cảnh báo", () => {
  const items: Record<string, RecapItem> = {
    k12: item(12, "queued", { title: "Mật Danh", partIndex: 2, partCount: 5 }),
    k13: item(13, "queued"),
    k14: item(14, "queued"),
    k15: item(15, "queued", { fetch: { status: "waiting", server: "linhnt", requestedAt: NOW - 3 * MIN } }),
    k16: item(16, "queued", { fetch: { status: "idle" } }),
    k20: item(20, "queued"),
    k1: item(1, "done"),
    k2: item(2, "failed"),
  };
  const tasks = [
    task("t12", "leased", { workerId: "recap-1" }),
    task("t13", "leased", { workerId: "recap-4" }),
    task("t14", "pending", { payload: { link: "x", source: { url: "u", token: "t" } } }),
    task("t20", "leased", { workerId: "recap-9" }),
  ];
  const workers = [
    worker("recap-1", {
      state: "busy",
      task: { taskId: "t12", phase: "recapping", progressAt: NOW - 40 * MIN, startedAt: NOW - 42 * MIN, latestFile: "voice.mp3", latestAt: NOW - MIN },
    }),
    worker("recap-1-2"),
    worker("recap-4", {
      state: "busy",
      health: "stale",
      lastSeen: NOW - 3 * MIN,
      task: { taskId: "t13", phase: "recapping", progressAt: NOW - 90 * MIN, startedAt: NOW - 95 * MIN, latestFile: "kich-ban.md", latestAt: NOW - 50 * MIN },
    }),
  ];
  const out = buildWorkerStatus({ workers, tasks, items, now: NOW });
  assert.match(out, /Worker: 3 \(online 2, mất tín hiệu 1, offline 0\) — bận 2/);
  assert.match(out, /recap-1: busy · code abc123\n {6}dòng 12 · Mật Danh phần 2\/5 · lần 1\/2\n {6}đã chạy 42p · bước: recap \(Claude\) \(40p\) · file mới: voice\.mp3 \(1p trước\)/);
  assert.match(out, /recap-1-2: idle/);
  assert.match(out, /Việc: đang làm 3 · chờ worker nhận 1 · máy tải đang tải 1 · chưa gửi máy tải 1/);
  assert.match(out, /dòng 14 · Phim 14 · 📦 có video tải sẵn/);
  assert.match(out, /dòng 15 · Phim 15 · linhnt · 3p/);
  assert.match(out, /Sổ sheet: 8 link — xong 1, đang làm\/chờ 6, lỗi 1/);
  // Cảnh báo
  assert.match(out, /recap-4 mất tín hiệu 3p/);
  assert.match(out, /recap-4: 50p không có file mới/);
  assert.match(out, /t20 .* đang giao recap-9 nhưng worker không báo/);
  assert.doesNotMatch(out, /recap-1: \d+p không có file mới/);
});

test("buildWorkerStatus: không gọi được API → vẫn báo hàng đợi theo file, không cảnh báo nhầm", () => {
  const out = buildWorkerStatus({ workers: null, tasks: [task("t1", "leased", { workerId: "w" })], items: { k1: item(1, "queued") }, now: NOW });
  assert.match(out, /không gọi được API/);
  assert.match(out, /đang làm 1/);
  assert.doesNotMatch(out, /Cần xem/);
});

test("latestFileIn: file mới nhất (bỏ .turns / thư mục ẩn / venv), tên tương đối", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "latest-"));
  await fs.mkdir(path.join(dir, "sub"), { recursive: true });
  await fs.mkdir(path.join(dir, ".turns"));
  await fs.mkdir(path.join(dir, "venv"));
  await fs.writeFile(path.join(dir, "reel.mp4"), "a");
  await fs.writeFile(path.join(dir, "sub", "voice.mp3"), "b");
  await fs.writeFile(path.join(dir, ".turns", "t.out"), "c");
  await fs.writeFile(path.join(dir, "venv", "x.py"), "d");
  const t = Date.now() / 1000;
  await fs.utimes(path.join(dir, "reel.mp4"), t - 100, t - 100);
  await fs.utimes(path.join(dir, "sub", "voice.mp3"), t - 10, t - 10);
  const r = await latestFileIn(dir);
  assert.equal(r.latestFile, path.join("sub", "voice.mp3"));
  assert.ok(r.latestAt && Math.abs(r.latestAt - (t - 10) * 1000) < 2000);
  assert.deepEqual(await latestFileIn(path.join(dir, "khong-co")), {});
});
