import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TaskStore, type NewTask, type TaskStoreOptions } from "./taskStore";

/** Test TaskStore — đồng hồ giả, file trong thư mục tạm của os (không đụng storage/). */

async function open(opts: TaskStoreOptions = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dist-tasks-"));
  const file = path.join(dir, "dist", "tasks.json");
  const clock = { t: 1_000_000 };
  let n = 0;
  const options: TaskStoreOptions = { leaseMs: 60_000, now: () => clock.t, newToken: () => `tok${++n}`, ...opts };
  const store = await TaskStore.open(file, options);
  return { store, file, dir, clock, options, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

const task = (taskId: string, extra: Partial<NewTask> = {}): NewTask => ({ taskId, kind: "video", group: "r1", provider: "comfyui", ...extra });

test("giao theo priority, đúng provider/kind, chỉ khi dependsOn đã done", async () => {
  const s = await open();
  try {
    await s.store.addTasks([
      task("t2_v1", { priority: [2, 1] }),
      task("t1_v2", { priority: [1, 2], dependsOn: ["t1_v1"] }),
      task("t1_v1", { priority: [1, 1] }),
      task("img", { kind: "image", provider: "pollo", priority: [0] }),
    ]);
    assert.equal((await s.store.lease("w1", ["comfyui"]))?.task.taskId, "t1_v1");
    // t1_v2 còn chờ t1_v1 → bỏ qua, lấy t2_v1.
    assert.equal((await s.store.lease("w2", ["comfyui"]))?.task.taskId, "t2_v1");
    assert.equal(await s.store.lease("w3", ["comfyui"]), null);
    assert.equal(await s.store.lease("w3", ["pollo"], ["video"]), null);
    assert.equal((await s.store.lease("w3", ["pollo"], ["image"]))?.task.taskId, "img");
    assert.equal(await s.store.complete("t1_v1", "w1"), "accepted");
    const l = await s.store.lease("w1", ["comfyui"]);
    assert.equal(l?.task.taskId, "t1_v2");
    assert.equal(l?.leaseToken, "tok4");
    assert.equal(l?.leaseUntil, s.clock.t + 60_000);
  } finally {
    await s.cleanup();
  }
});

test("addTasks: id trùng giữ nguyên tiến độ; dependsOn không tồn tại / vòng lặp → lỗi, không thêm gì", async () => {
  const s = await open();
  try {
    assert.deepEqual(await s.store.addTasks([task("a"), task("b", { dependsOn: ["a"] })]), ["a", "b"]);
    await s.store.lease("w1", ["comfyui"]);
    await s.store.complete("a", "w1");
    assert.deepEqual(await s.store.addTasks([task("a"), task("c")]), ["c"]);
    assert.equal(s.store.get("a")?.status, "done");
    await assert.rejects(s.store.addTasks([task("d", { dependsOn: ["zzz"] })]), /không tồn tại/);
    await assert.rejects(s.store.addTasks([task("e", { dependsOn: ["e"] })]), /chính nó/);
    await assert.rejects(s.store.addTasks([task("x", { dependsOn: ["y"] }), task("y", { dependsOn: ["x"] })]), /vòng lặp/);
    assert.deepEqual(s.store.list().map((t) => t.taskId).sort(), ["a", "b", "c"]);
  } finally {
    await s.cleanup();
  }
});

test("heartbeat gia hạn; lease hết hạn → pending +1 attempts; quá maxAttempts → failed", async () => {
  const s = await open({ maxAttempts: 2 });
  try {
    await s.store.addTasks([task("a")]);
    const l1 = (await s.store.lease("w1", ["comfyui"]))!;
    s.clock.t += 50_000;
    assert.deepEqual(await s.store.heartbeat("a", l1.leaseToken), { ok: true, cancel: false, leaseUntil: s.clock.t + 60_000 });
    s.clock.t += 50_000;
    assert.deepEqual(await s.store.expireLeases(), []); // vừa gia hạn → chưa hết
    s.clock.t += 20_000;
    assert.deepEqual(await s.store.expireLeases(), ["a"]);
    assert.equal(s.store.get("a")?.status, "pending");
    assert.equal(s.store.get("a")?.attempts, 1);
    assert.match(s.store.get("a")?.error ?? "", /lease hết hạn \(worker w1\)/);
    assert.deepEqual(await s.store.heartbeat("a", l1.leaseToken), { ok: false, cancel: true });
    // lease() cũng tự thu hồi lease quá hạn trước khi chọn.
    const l2 = (await s.store.lease("w2", ["comfyui"]))!;
    s.clock.t += 61_000;
    assert.equal(await s.store.lease("w3", ["comfyui"]), null);
    assert.equal(s.store.get("a")?.status, "failed");
    assert.equal(await s.store.fail("a", l2.leaseToken, "transient", "late"), false);
  } finally {
    await s.cleanup();
  }
});

test("complete nhận cả kết quả muộn (lease cũ) nếu chưa done; worker đang giữ bị báo dừng", async () => {
  const s = await open();
  try {
    await s.store.addTasks([task("a")]);
    await s.store.lease("w1", ["comfyui"]);
    s.clock.t += 61_000;
    const l2 = (await s.store.lease("w2", ["comfyui"]))!;
    assert.equal(l2.task.taskId, "a");
    assert.equal(await s.store.complete("a", "w1"), "accepted");
    assert.equal(s.store.get("a")?.doneBy, "w1");
    assert.deepEqual(await s.store.heartbeat("a", l2.leaseToken), { ok: false, cancel: true });
    assert.equal(await s.store.complete("a", "w2"), "duplicate");
    assert.equal(await s.store.complete("nope", "w2"), "unknown");
  } finally {
    await s.cleanup();
  }
});

test("fail theo loại: transient tính lần thử, account_limit không tính, content_violation → blocked rồi requeue", async () => {
  const s = await open({ maxAttempts: 2 });
  try {
    await s.store.addTasks([task("a"), task("b"), task("c")]);
    const la = (await s.store.lease("w1", ["comfyui"]))!;
    assert.equal(await s.store.fail("a", "sai-token", "transient", "x"), false);
    assert.equal(await s.store.fail("a", la.leaseToken, "account_limit", "Pollo hết lượt"), true);
    assert.equal(s.store.get("a")?.status, "pending");
    assert.equal(s.store.get("a")?.attempts, 0);
    assert.equal(s.store.get("a")?.workerId, null);

    const la2 = (await s.store.lease("w1", ["comfyui"]))!;
    await s.store.fail("a", la2.leaseToken, "transient", "comfy down");
    assert.equal(s.store.get("a")?.attempts, 1);
    const la3 = (await s.store.lease("w1", ["comfyui"]))!;
    await s.store.fail("a", la3.leaseToken, "bad_output", "ffprobe lỗi");
    assert.equal(s.store.get("a")?.status, "failed");

    const lb = (await s.store.lease("w1", ["comfyui"]))!;
    assert.equal(lb.task.taskId, "b");
    await s.store.fail("b", lb.leaseToken, "content_violation", "policy");
    assert.equal(s.store.get("b")?.status, "blocked");
    assert.equal(await s.store.requeue("c"), false); // pending → không requeue
    assert.equal(await s.store.requeue("b", { payload: { prompt: "đã sửa" } }), true);
    assert.deepEqual(s.store.get("b")?.payload, { prompt: "đã sửa" });
    assert.equal(await s.store.requeue("a"), true);
    assert.equal(s.store.get("a")?.attempts, 0);

    // unavailable (video gốc bị xoá): failed ngay, không thử lại dù còn lượt.
    const lc = (await s.store.lease("w1", ["comfyui"]))!;
    await s.store.fail(lc.task.taskId, lc.leaseToken, "unavailable", "video bị xoá");
    assert.equal(s.store.get(lc.task.taskId)?.status, "failed");
    assert.equal(s.store.get(lc.task.taskId)?.attempts, 0);
  } finally {
    await s.cleanup();
  }
});

test("progress: unreachable khi phụ thuộc failed (cả gián tiếp); settled khi không còn gì chạy", async () => {
  const s = await open({ maxAttempts: 1 });
  try {
    await s.store.addTasks([task("a"), task("b", { dependsOn: ["a"] }), task("c", { dependsOn: ["b"] }), task("x", { group: "r2" })]);
    let p = s.store.progress("r1");
    assert.equal(p.total, 3);
    assert.equal(p.settled, false);
    const l = (await s.store.lease("w1", ["comfyui"]))!;
    assert.equal(s.store.progress("r1").byStatus.leased, 1);
    await s.store.fail("a", l.leaseToken, "transient", "x");
    p = s.store.progress("r1");
    assert.deepEqual(p.unreachable, ["b", "c"]);
    assert.equal(p.byStatus.failed, 1);
    assert.equal(p.settled, true);
    assert.equal(s.store.progress("r2").settled, false);
  } finally {
    await s.cleanup();
  }
});

test("cancelGroup: huỷ pending/leased của nhóm, heartbeat báo dừng, kết quả nộp sau bị từ chối", async () => {
  const s = await open();
  try {
    await s.store.addTasks([task("a"), task("b"), task("x", { group: "r2" })]);
    const l = (await s.store.lease("w1", ["comfyui"]))!;
    assert.deepEqual((await s.store.cancelGroup("r1")).sort(), ["a", "b"]);
    assert.deepEqual(await s.store.heartbeat(l.task.taskId, l.leaseToken), { ok: false, cancel: true });
    assert.equal(await s.store.complete(l.task.taskId, "w1"), "cancelled");
    assert.equal(s.store.get("x")?.status, "pending");
    assert.equal((await s.store.lease("w1", ["comfyui"]))?.task.taskId, "x");
    assert.equal(s.store.progress("r1").settled, true);
  } finally {
    await s.cleanup();
  }
});

test("lưu file sau mỗi thay đổi, mở lại đọc đúng trạng thái (bot khởi động lại); file hỏng → lỗi, không ghi đè", async () => {
  const s = await open();
  try {
    await s.store.addTasks([task("a", { payload: { file: "tap1.json", entryIds: ["VID_01"] } }), task("b")]);
    const l = (await s.store.lease("w1", ["comfyui"]))!;
    await s.store.complete("b", "w2");
    await s.store.flush();
    const reopened = await TaskStore.open(s.file, s.options);
    assert.equal(reopened.get("a")?.status, "leased");
    assert.equal(reopened.get("a")?.leaseToken, l.leaseToken);
    assert.deepEqual(reopened.get("a")?.payload, { file: "tap1.json", entryIds: ["VID_01"] });
    assert.equal(reopened.get("b")?.status, "done");
    // Worker vẫn heartbeat được với bot vừa khởi động lại.
    assert.equal((await reopened.heartbeat("a", l.leaseToken)).ok, true);
    assert.deepEqual((await fs.readdir(path.dirname(s.file))).filter((f) => f.endsWith(".tmp")), []);

    await fs.writeFile(s.file, "{hỏng");
    await assert.rejects(TaskStore.open(s.file, s.options));
    assert.equal(await fs.readFile(s.file, "utf-8"), "{hỏng");
  } finally {
    await s.cleanup();
  }
});

test("get/list trả bản sao — sửa bên ngoài không làm hỏng store", async () => {
  const s = await open();
  try {
    await s.store.addTasks([task("a", { dependsOn: [] })]);
    const t = s.store.get("a")!;
    t.status = "done";
    s.store.list()[0].dependsOn.push("zzz");
    assert.equal(s.store.get("a")?.status, "pending");
    assert.deepEqual(s.store.get("a")?.dependsOn, []);
  } finally {
    await s.cleanup();
  }
});

test("updateTask chỉ sửa việc chưa giao; removeGroup xoá cả nhóm, chặn nếu việc nhóm khác phụ thuộc", async () => {
  const s = await open();
  try {
    await s.store.addTasks([task("a"), task("b", { dependsOn: ["a"], payload: { x: 1 } }), task("o", { group: "r2" })]);
    assert.equal(await s.store.updateTask("b", { dependsOn: [], payload: { x: 2 } }), true);
    assert.deepEqual(s.store.get("b")?.dependsOn, []);
    assert.deepEqual(s.store.get("b")?.payload, { x: 2 });
    await assert.rejects(s.store.updateTask("b", { dependsOn: ["zzz"] }), /không hợp lệ/);
    await s.store.lease("w1", ["comfyui"]);
    assert.equal(await s.store.updateTask("a", { payload: {} }), false); // đang giao
    await s.store.addTasks([task("c", { group: "r2", dependsOn: ["a"] })]);
    await assert.rejects(s.store.removeGroup("r1"), /ngoài nhóm/);
    await s.store.removeGroup("r2");
    assert.deepEqual((await s.store.removeGroup("r1")).sort(), ["a", "b"]);
    assert.equal(s.store.list().length, 0);
  } finally {
    await s.cleanup();
  }
});

test("heartbeat chỉ gia hạn trong bộ nhớ, không ghi lại file; removeTasks/clear xoá hẳn", async () => {
  const s = await open();
  try {
    await s.store.addTasks([task("a"), task("b"), task("c")]);
    const l = (await s.store.lease("w1", ["comfyui"]))!;
    await s.store.flush();
    const before = await fs.stat(s.file);
    const content = await fs.readFile(s.file, "utf-8");
    await new Promise((r) => setTimeout(r, 20));
    s.clock.t += 30_000;
    assert.equal((await s.store.heartbeat("a", l.leaseToken)).ok, true);
    await s.store.flush();
    assert.equal(await fs.readFile(s.file, "utf-8"), content);
    assert.equal((await fs.stat(s.file)).mtimeMs, before.mtimeMs);
    // Lease vẫn được gia hạn (trong bộ nhớ): quá hạn cũ mà chưa quá hạn mới → chưa bị thu hồi.
    s.clock.t += 40_000;
    assert.deepEqual(await s.store.expireLeases(), []);

    assert.deepEqual((await s.store.removeTasks(["b", "zzz"])).sort(), ["b"]);
    assert.deepEqual(s.store.list().map((t) => t.taskId).sort(), ["a", "c"]);
    assert.equal(await s.store.clear(), 2);
    await s.store.flush();
    const reopened = await TaskStore.open(s.file, s.options);
    assert.equal(reopened.list().length, 0);
  } finally {
    await s.cleanup();
  }
});

test("cancelAll: huỷ mọi việc chưa xong của mọi nhóm, giữ việc đã xong; heartbeat của việc đang giao trả cancel", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "taskstore-cancelall-"));
  const store = await TaskStore.open(path.join(dir, "tasks.json"));
  await store.addTasks([
    { taskId: "a", kind: "video", group: "g1", provider: "comfyui" },
    { taskId: "b", kind: "video", group: "g1", provider: "comfyui" },
    { taskId: "c", kind: "image", group: "g2", provider: "pollo" },
  ]);
  const lease = (await store.lease("w1", ["comfyui"]))!;
  await store.complete("b", "w2");
  const ids = await store.cancelAll();
  assert.deepEqual(ids.sort(), ["a", "c"]);
  assert.equal(store.get("b")!.status, "done");
  assert.deepEqual(await store.heartbeat(lease.task.taskId, lease.leaseToken), { ok: false, cancel: true });
  await fs.rm(dir, { recursive: true, force: true });
});

test("priority [thứ tự tập, vị trí clip]: gen hết tập trước rồi mới sang tập sau; updateTask đổi priority việc đang chờ", async () => {
  const s = await open();
  try {
    // Tập 2 (thứ tự 2) tạo trước, tập 1 (thứ tự 1) tạo sau — vẫn phải giao hết tập 1 trước.
    await s.store.addTasks([
      task("tapB_v1", { group: "B", priority: [2, 0] }),
      task("tapB_v2", { group: "B", priority: [2, 1] }),
      task("tapA_v1", { group: "A", priority: [1, 0] }),
      task("tapA_v2", { group: "A", priority: [1, 1] }),
      task("tapA_v3", { group: "A", priority: [1, 2] }),
    ]);
    const order: string[] = [];
    for (let i = 0; i < 5; i++) order.push((await s.store.lease(`w${i}`, ["comfyui"]))!.task.taskId);
    assert.deepEqual(order, ["tapA_v1", "tapA_v2", "tapA_v3", "tapB_v1", "tapB_v2"]);

    // Việc cũ chỉ có [vị trí clip] → updateTask xếp lại theo thứ tự tập.
    await s.store.addTasks([task("old_v1", { group: "C", priority: [0] }), task("new_v1", { group: "D", priority: [1, 0] })]);
    assert.equal(await s.store.updateTask("old_v1", { priority: [2, 0] }), true);
    assert.equal((await s.store.lease("w9", ["comfyui"]))?.task.taskId, "new_v1");
  } finally {
    await s.cleanup();
  }
});

test("recoverAfterRestart: việc của worker nội bộ (chết cùng process) về hàng chờ ngay, không tính lần thử; worker ngoài giữ lease", async () => {
  const s = await open();
  try {
    await s.store.addTasks([task("local", { priority: [1] }), task("remote", { priority: [2] }), task("wait", { priority: [3] })]);
    await s.store.lease("coordinator-local", ["comfyui"]);
    await s.store.lease("vps-2", ["comfyui"]);
    const before = s.store.get("remote")!.leaseUntil;
    s.clock.t += 30_000;
    const r = await s.store.recoverAfterRestart(() => false, (id) => id === "coordinator-local");
    assert.deepEqual(r, { kept: 3, removed: 0, requeued: 1 });
    const local = s.store.get("local")!;
    assert.equal(local.status, "pending");
    assert.equal(local.workerId, null);
    assert.equal(local.attempts, 0);
    const remote = s.store.get("remote")!;
    assert.equal(remote.status, "leased");
    assert.ok(remote.leaseUntil > before, "lease worker ngoài được gia hạn");
    // Giao lại được ngay cho worker nội bộ mới.
    assert.equal((await s.store.lease("coordinator-local", ["comfyui"]))?.task.taskId, "local");
  } finally {
    await s.cleanup();
  }
});

test("worker xin việc khi vẫn giữ việc dở (khởi động lại) → giao lại chính việc đó, token mới, không giao việc mới", async () => {
  const s = await open();
  try {
    await s.store.addTasks([task("a", { priority: [1] }), task("b", { priority: [2] })]);
    const first = await s.store.lease("w1", ["comfyui"]);
    assert.equal(first?.task.taskId, "a");
    assert.equal(first?.resumed, undefined);
    s.clock.t += 30_000;
    const again = await s.store.lease("w1", ["comfyui"]);
    assert.equal(again?.task.taskId, "a");
    assert.equal(again?.resumed, true);
    assert.notEqual(again?.leaseToken, first?.leaseToken);
    assert.equal(again?.leaseUntil, s.clock.t + 60_000);
    assert.equal(again?.task.attempts, 0, "làm tiếp không tính thêm lần thử");
    // Worker khác vẫn nhận việc kế.
    assert.equal((await s.store.lease("w2", ["comfyui"]))?.task.taskId, "b");
    // Token cũ hết hiệu lực: báo lỗi bằng token cũ bị bỏ qua.
    assert.equal(await s.store.fail("a", first!.leaseToken, "transient", "x"), false);
    // Lease đã hết hạn (worker tắt quá lâu) → về hàng chờ như cũ, worker nào cũng nhận được.
    s.clock.t += 61_000;
    const later = await s.store.lease("w3", ["comfyui"]);
    assert.equal(later?.task.taskId, "a");
    assert.equal(later?.resumed, undefined);
  } finally {
    await s.cleanup();
  }
});
