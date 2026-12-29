import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { TaskStore } from "./taskStore";
import { startCoordinatorServer } from "./api";
import { RECAP_KIND, RecapSheetDispatcher, recapDoneMessage, recapTaskId, type RecapTaskPayload } from "./recapCoordinator";
import { RecapWorker, parseRecapPayload } from "./recapWorker";
import type { SheetPart } from "../recap/sheet";
import type { FetchJobView, SourceFetcher } from "../fetch/fetchClient";
import http from "node:http";
import { once } from "node:events";

/** Test recap theo Google Sheet: bot điều phối ↔ recap-worker qua HTTP thật, sheet + Claude giả lập, file trong thư mục tạm. */

const TOKEN = "recap-coordinator-token-123";

function part(n: number, title: string, partIndex: number, partCount: number, note = ""): SheetPart {
  return { key: `yt:vid${n}`, link: `https://www.youtube.com/watch?v=vid${n}`, title, partIndex, partCount, note, row: n + 1 };
}

async function setup(parts: SheetPart[], opts: { batch?: number; fetcher?: SourceFetcher; lanes?: () => number; waitingCookies?: () => string[] } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dist-recap-"));
  const store = await TaskStore.open(path.join(root, "tasks.json"));
  let now = 1_000_000;
  let reads = 0;
  const sent: string[] = [];
  const published: string[] = [];
  const sheet = { parts };
  const disp = new RecapSheetDispatcher({
    store,
    sheetUrl: "https://example.invalid/sheet",
    batch: opts.batch ?? 2,
    idleMs: 10 * 60_000,
    statePath: path.join(root, "state.json"),
    readSheet: async () => {
      reads++;
      return sheet.parts;
    },
    publish: async (file, name) => {
      const dest = path.join(root, "serve", name);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(file, dest);
      published.push(dest);
      return `https://files.example/${name}`;
    },
    notify: async (t) => sent.push(t),
    now: () => now,
    log: () => {},
    fetcher: opts.fetcher,
    lanes: opts.lanes,
    waitingCookies: opts.waitingCookies,
  });
  return {
    root,
    store,
    disp,
    sent,
    published,
    sheet,
    reads: () => reads,
    advance: (ms: number) => (now += ms),
    async done(taskId: string) {
      // Giả lập worker nhận + xong việc (không qua HTTP).
      const lease = await store.lease("w", ["claude"], [RECAP_KIND]);
      assert.equal(lease?.task.taskId, taskId);
      await store.complete(taskId, "w");
    },
  };
}

test("recapDoneMessage: 'Phim <tên> phần <k>: <link>' — không ghi tập cụ thể", () => {
  const base = { title: "Mật Danh", partIndex: 1, partCount: 3, url: "https://x/1.mp4", videoTitle: "[Tập 1-20] Mật Danh ..." };
  assert.equal(recapDoneMessage(base), "🎬 Phim Mật Danh phần 1: https://x/1.mp4");
  assert.equal(recapDoneMessage({ ...base, partIndex: 2 }), "🎬 Phim Mật Danh phần 2: https://x/1.mp4");
  assert.equal(recapDoneMessage({ ...base, partCount: 1 }), "🎬 Phim Mật Danh: https://x/1.mp4");
});

test("tick: xếp từng lô, chỉ đọc tiếp khi worker nhận hết; hết link mới → 10 phút mới đọc lại; không recap lại", async () => {
  const parts = [part(1, "Phim A", 1, 3), part(2, "Phim A", 2, 3), part(3, "Phim A", 3, 3), part(4, "Phim B", 1, 1)];
  const s = await setup(parts, { batch: 2 });
  assert.equal(await s.disp.tick(), 2);
  assert.equal(s.reads(), 1);
  // Còn việc chờ → không đọc sheet.
  assert.equal(await s.disp.tick(), 0);
  assert.equal(s.reads(), 1);
  // Worker nhận hết (leased, chưa xong) → đọc tiếp lô sau.
  await s.store.lease("w1", ["claude"], [RECAP_KIND]);
  await s.store.lease("w2", ["claude"], [RECAP_KIND]);
  assert.equal(await s.disp.tick(), 2);
  assert.equal(s.reads(), 2);
  await s.store.lease("w3", ["claude"], [RECAP_KIND]);
  await s.store.lease("w4", ["claude"], [RECAP_KIND]);
  // Hết link mới: lần này đọc (lần trước có mới), không thấy gì → các lần sau chờ 10 phút.
  assert.equal(await s.disp.tick(), 0);
  assert.equal(s.reads(), 3);
  assert.equal(await s.disp.tick(), 0);
  assert.equal(s.reads(), 3);
  s.advance(10 * 60_000);
  s.sheet.parts = [...parts, part(5, "Phim A", 4, 4)];
  assert.equal(await s.disp.tick(), 1);
  assert.equal(s.reads(), 4);
  assert.deepEqual(
    s.disp.items().map((i) => i.key).sort(),
    ["yt:vid1", "yt:vid2", "yt:vid3", "yt:vid4", "yt:vid5"],
  );
  // Sổ lưu trên đĩa: dispatcher mới (bot khởi động lại) không xếp lại link cũ.
  const again = new RecapSheetDispatcher({
    store: s.store, sheetUrl: "x", statePath: path.join(s.root, "state.json"), readSheet: async () => s.sheet.parts, log: () => {},
  });
  assert.equal(again.items().length, 5);
});

test("payload gửi worker có gợi ý số phần của phim", async () => {
  const s = await setup([part(1, "Phim A", 2, 3)]);
  await s.disp.tick();
  const t = s.store.get(recapTaskId("yt:vid1"));
  const payload = parseRecapPayload(t?.payload);
  assert.equal(payload.link, "https://www.youtube.com/watch?v=vid1");
  assert.equal(payload.lang, "vi");
  assert.match(payload.hints, /Phim A/);
  assert.match(payload.hints, /2\/3|2 \/ 3|phần 2/);
});

test("end-to-end: recap-worker nhận việc, nộp video → bot điều phối phát link + gửi nhóm đúng format; lỗi hết lượt thử → báo lỗi 1 lần", async () => {
  const s = await setup([part(1, "Phim A", 1, 2), part(2, "Phim A", 2, 2)]);
  const server = await startCoordinatorServer({
    store: s.store, hooks: s.disp.hooks, token: TOKEN,
    uploadDir: path.join(s.root, "upload"), port: 0, host: "127.0.0.1",
  });
  try {
    await s.disp.tick();
    const runs: RecapTaskPayload[] = [];
    const worker = new RecapWorker({
      baseUrl: `http://127.0.0.1:${server.port}`,
      token: TOKEN,
      workerId: "test-recap",
      workDir: path.join(s.root, "worker"),
      heartbeatMs: 60_000,
      pollMs: 10,
      log: () => {},
      checkReady: async () => "ok",
      run: async (payload, o) => {
        runs.push(payload);
        // Như download.sh: ghi dòng INFO ra RECAP_VIDEO_INFO_FILE (tên có " | " vẫn đọc đúng).
        const title = payload.link.endsWith("vid1") ? "[Tập 1-20] Phim A | hay" : "[Tập 21-31] Phim A hay";
        await fs.mkdir(path.dirname(o.env!.RECAP_VIDEO_INFO_FILE), { recursive: true });
        await fs.writeFile(o.env!.RECAP_VIDEO_INFO_FILE, `INFO ${title} | Kênh A | 45:10\n`);
        await fs.mkdir(o.workDir, { recursive: true });
        const video = path.join(o.workDir, "recap.mp4");
        await fs.writeFile(video, Buffer.alloc(200_000, 7));
        return { video, answer: "xong", costUsd: 1.25, minutes: 19 };
      },
    });
    assert.equal(await worker.runOnce(), "done");
    assert.equal(await worker.runOnce(), "done");
    assert.equal(await worker.runOnce(), "idle");
    assert.equal(runs.length, 2);
    assert.deepEqual(s.sent, [
      `🎬 Phim Phim A phần 1: https://files.example/recap_vi_${recapTaskId("yt:vid1").slice(6)}.mp4`,
      `🎬 Phim Phim A phần 2: https://files.example/recap_vi_${recapTaskId("yt:vid2").slice(6)}.mp4`,
    ]);
    const items = s.disp.items();
    assert.ok(items.every((i) => i.status === "done" && i.notified && i.costUsd === 1.25));
    // Tiêu đề video lấy từ dòng INFO của download.sh (không gọi yt-dlp riêng); file INFO được dọn.
    assert.deepEqual(items.map((i) => i.videoTitle).sort(), ["[Tập 1-20] Phim A | hay", "[Tập 21-31] Phim A hay"]);
    assert.deepEqual(await fs.readdir(path.join(s.root, "worker", "info")).catch(() => []), []);
    // Thư mục làm việc của worker được dọn.
    assert.deepEqual(await fs.readdir(path.join(s.root, "worker", "tasks")).catch(() => []), []);

    // Lỗi thường: hết lượt thử → báo lỗi vào nhóm (1 lần).
    s.advance(10 * 60_000);
    s.sheet.parts = [...s.sheet.parts, part(3, "Phim C", 1, 1)];
    await s.disp.tick();
    const failing = new RecapWorker({
      baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "test-recap-2", workDir: path.join(s.root, "worker2"),
      heartbeatMs: 60_000, log: () => {}, checkReady: async () => "ok",
      run: async () => {
        throw new Error("tải video lỗi");
      },
    });
    assert.equal(await failing.runOnce(), "failed");
    assert.equal(s.sent.length, 2, "còn lượt thử → chưa báo");
    assert.equal(await failing.runOnce(), "failed");
    assert.equal(s.sent.length, 3);
    assert.match(s.sent[2], /^❌ Recap lỗi — phim Phim C .*tải video lỗi/s);
    assert.equal(s.disp.items().find((i) => i.key === "yt:vid3")?.status, "failed");
  } finally {
    await server.close();
  }
});

test("recap-worker: cookies hết phiên → báo 1 lần, giữ việc, có cookies mới thì chạy lại; dừng khi đang đợi → trả việc về hàng đợi", async () => {
  const { RecapNoOutputError } = await import("../recap/runRecap");
  const s = await setup([part(1, "Phim A", 1, 1), part(2, "Phim B", 1, 1)]);
  const server = await startCoordinatorServer({
    store: s.store, hooks: s.disp.hooks, token: TOKEN,
    uploadDir: path.join(s.root, "upload"), port: 0, host: "127.0.0.1",
  });
  try {
    await s.disp.tick();
    // Cookies YouTube giả: hết phiên tới khi "upload" (renewedAt > mốc đợi).
    let renewedAt = 0;
    const needed: string[] = [];
    const runs: (string | undefined)[] = [];
    let failFirst = false;
    const worker = new RecapWorker({
      baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "cookie-worker", workDir: path.join(s.root, "w"),
      heartbeatMs: 60_000, cookiePollMs: 5, log: () => {}, checkReady: async () => "ok",
      cookies: {
        siteOf: () => "youtube",
        renewedSince: (_site, since) => renewedAt > since,
        failureSite: (_link, text) => (/sign in to confirm/i.test(text) ? "youtube" : null),
      },
      onCookiesNeeded: (e) => {
        needed.push(`${e.site}: ${e.reason}`);
        // Admin gửi cookies mới sau 1 lúc.
        setTimeout(() => {
          renewedAt = Date.now() + 1;
        }, 20);
      },
      run: async (_payload, o) => {
        runs.push(o.turnPrefix);
        if (failFirst) {
          failFirst = false;
          throw new RecapNoOutputError("ERROR: Sign in to confirm you're not a bot", "không có recap.mp4");
        }
        await fs.mkdir(o.workDir, { recursive: true });
        const video = path.join(o.workDir, "recap.mp4");
        await fs.writeFile(video, Buffer.alloc(200_000, 7));
        return { video, answer: "xong", minutes: 1 };
      },
    });

    // 1) Không đợi cookies trước khi chạy (file cookies hết hạn cũng thế) — cookie hỏng thì skill thử không cookie, video công khai tải được.
    assert.equal(await worker.runOnce(), "done");
    assert.deepEqual(needed, []);
    assert.deepEqual(runs, [undefined]);

    // 2) yt-dlp đòi đăng nhập giữa chừng → đợi cookies mới, chạy lại với lượt Claude mới (r1), không báo lỗi.
    failFirst = true;
    assert.equal(await worker.runOnce(), "done");
    assert.deepEqual(needed, ["youtube: tải video bị đòi đăng nhập"]);
    assert.deepEqual(runs.slice(1), [undefined, "r1"]);
    assert.equal(s.sent.length, 2);
    assert.ok(s.sent.every((t) => t.startsWith("🎬 Phim ")));

    // 3) Đang đợi cookies mà worker dừng → trả việc về hàng đợi (không tính lần thử, không báo lỗi).
    s.advance(10 * 60_000);
    s.sheet.parts = [...s.sheet.parts, part(3, "Phim C", 1, 1)];
    await s.disp.tick();
    let stopperRuns = 0;
    const stopper = new RecapWorker({
      baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "cookie-worker-2", workDir: path.join(s.root, "w2"),
      heartbeatMs: 60_000, cookiePollMs: 5, log: () => {}, checkReady: async () => "ok",
      cookies: { siteOf: () => "youtube", renewedSince: () => false, failureSite: () => "youtube" },
      onCookiesNeeded: () => void setTimeout(() => stopper.stop("drain"), 10),
      run: async () => {
        stopperRuns++;
        throw new RecapNoOutputError("ERROR: Sign in to confirm you're not a bot", "không có recap.mp4");
      },
    });
    assert.equal(await stopper.runOnce(), "failed");
    assert.equal(stopperRuns, 1, "chạy thử 1 lần, bị đòi đăng nhập thì đợi, không chạy lại khi chưa có cookies");
    const t = s.store.get(recapTaskId("yt:vid3"));
    assert.equal(t?.status, "pending");
    assert.equal(t?.attempts, 0);
    assert.equal(s.sent.length, 2, "trả việc về hàng đợi → không báo lỗi vào nhóm");

    // 4) Máy khác nhận lại việc đó; video gốc đã bị xoá → báo lỗi ngay (không đợi cookies, không giao máy khác thử lại),
    //    dù câu trả lời có "Sign in".
    const goneNeeded: string[] = [];
    const gone = new RecapWorker({
      baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "cookie-worker-3", workDir: path.join(s.root, "w3"),
      heartbeatMs: 60_000, cookiePollMs: 5, log: () => {}, checkReady: async () => "ok",
      cookies: { siteOf: () => "youtube", renewedSince: () => false, failureSite: () => "youtube" },
      onCookiesNeeded: (e) => void goneNeeded.push(e.site),
      run: async () => {
        throw new RecapNoOutputError(
          "Sign in to confirm you're not a bot\nERROR: [youtube] vid3: Video unavailable. This video has been removed by the uploader",
          "không có recap.mp4",
        );
      },
    });
    assert.equal(await gone.runOnce(), "failed");
    assert.deepEqual(goneNeeded, [], "không đợi cookies");
    assert.equal(s.store.get(recapTaskId("yt:vid3"))?.status, "failed");
    assert.equal(s.sent.length, 3);
    assert.match(s.sent[2], /^❌ Recap lỗi — phim Phim C.*unavailable: video gốc không còn tải được: .*removed by the uploader/);
  } finally {
    await server.close();
  }
});

test("recap-worker khởi động lại khi đang làm dở → nhận lại chính việc đó, làm tiếp trong thư mục cũ, không nhận việc mới", async () => {
  const s = await setup([part(1, "Phim A", 1, 2), part(2, "Phim A", 2, 2)]);
  const server = await startCoordinatorServer({
    store: s.store, hooks: s.disp.hooks, token: TOKEN,
    uploadDir: path.join(s.root, "upload"), port: 0, host: "127.0.0.1",
  });
  try {
    await s.disp.tick();
    const workDir = path.join(s.root, "w");
    const seen: { taskId: string; hadDir: boolean; turnPrefix?: string }[] = [];
    const logs: string[] = [];
    let release: () => void = () => {};
    // Lần 1: recap đang chạy thì worker bị dừng (pm2 restart).
    const w1 = new RecapWorker({
      baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "vps2-recap", workDir,
      heartbeatMs: 60_000, log: () => {}, checkReady: async () => "ok",
      cookies: { siteOf: () => null, renewedSince: () => false, failureSite: () => null },
      run: async (payload, o) => {
        await fs.mkdir(o.workDir, { recursive: true });
        await fs.writeFile(path.join(o.workDir, "script.json"), "dở dang");
        seen.push({ taskId: payload.link, hadDir: false });
        await new Promise<void>((r) => (release = r));
        throw new Error("tiến trình bị giết");
      },
    });
    const p1 = w1.runOnce();
    while (!seen.length) await new Promise((r) => setTimeout(r, 5));
    w1.stop("now");
    release();
    assert.equal(await p1, "cancelled");
    await w1.goodbye(); // thoát êm (start() làm việc này khi tiến trình dừng)
    const firstId = recapTaskId("yt:vid1");
    assert.equal(s.store.get(firstId)?.status, "leased", "việc vẫn đứng tên worker");
    const dir = path.join(workDir, "tasks", firstId);
    assert.equal(await fs.readFile(path.join(dir, "script.json"), "utf-8"), "dở dang", "giữ thư mục làm việc");

    // Lần 2: worker khởi động lại (cùng workerId) → nhận lại phần 1, không phải phần 2.
    const w2 = new RecapWorker({
      baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "vps2-recap", workDir,
      heartbeatMs: 60_000, log: (m) => logs.push(m), checkReady: async () => "ok",
      cookies: { siteOf: () => null, renewedSince: () => false, failureSite: () => null },
      run: async (payload, o) => {
        const hadDir = await fs.readFile(path.join(o.workDir, "script.json"), "utf-8").then(() => true, () => false);
        seen.push({ taskId: payload.link, hadDir, turnPrefix: o.turnPrefix });
        await fs.mkdir(o.workDir, { recursive: true });
        const video = path.join(o.workDir, "recap.mp4");
        await fs.writeFile(video, Buffer.alloc(200_000, 7));
        return { video, answer: "xong", minutes: 1 };
      },
    });
    await w2.sendHeartbeat();
    assert.equal(await w2.runOnce(), "done");
    assert.equal(seen[1].taskId, "https://www.youtube.com/watch?v=vid1");
    assert.equal(seen[1].hadDir, true, "làm tiếp trong thư mục cũ");
    assert.ok(logs.some((l) => l.includes("🔁 làm tiếp việc dở")));
    assert.equal(s.store.get(firstId)?.status, "done");
    assert.equal(s.store.get(firstId)?.attempts, 0);
    await assert.rejects(fs.stat(dir), "xong thì dọn thư mục");
    // Rồi mới tới phần 2.
    assert.equal(await w2.runOnce(), "done");
    assert.match(s.sent.join("\n"), /phần 1: .*\n.*phần 2: /);
  } finally {
    await server.close();
  }
});

test("API GET /dist/recap: link video gốc (mọi dạng link) → link video recap; token chỉ-đọc chỉ gọi được endpoint này", async () => {
  const s = await setup([{ ...part(1, "Phim A", 1, 2), episode: "Tập 1-20" }, part(2, "Phim A", 2, 2)]);
  const READ = "read-only-token-abcdef";
  const server = await startCoordinatorServer({
    store: s.store, hooks: s.disp.hooks, token: TOKEN, readToken: READ,
    lookupRecap: (link) => s.disp.lookup(link),
    uploadDir: path.join(s.root, "upload"), port: 0, host: "127.0.0.1",
  });
  const base = `http://127.0.0.1:${server.port}`;
  const get = async (p: string, token = READ) => {
    const res = await fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const q = (link: string) => `/dist/recap?link=${encodeURIComponent(link)}`;
  try {
    await s.disp.tick();
    const worker = new RecapWorker({
      baseUrl: base, token: TOKEN, workerId: "api-worker", workDir: path.join(s.root, "w"),
      heartbeatMs: 60_000, log: () => {}, checkReady: async () => "ok",
      run: async (_payload, o) => {
        await fs.mkdir(o.workDir, { recursive: true });
        const video = path.join(o.workDir, "recap.mp4");
        await fs.writeFile(video, Buffer.alloc(200_000, 7));
        return { video, answer: "xong", minutes: 1 };
      },
    });
    assert.equal(await worker.runOnce(), "done");

    // Xong: dạng link khác (youtu.be, có tham số thời gian) vẫn ra đúng video.
    const done = await get(q("https://youtu.be/vid1?t=30"));
    assert.equal(done.status, 200);
    assert.equal(done.body.status, "done");
    assert.match(String(done.body.recapUrl), /^https:\/\/files\.example\/recap_vi_.*\.mp4$/);
    assert.equal(done.body.episode, "Tập 1-20");
    assert.equal(done.body.title, "Phim A");

    // Đã xếp, chưa xong → không có recapUrl.
    const queued = await get(q("https://www.youtube.com/watch?v=vid2"));
    assert.equal(queued.status, 200);
    assert.equal(queued.body.status, "queued");
    assert.equal(queued.body.task, "pending");
    assert.equal(queued.body.recapUrl, undefined);

    const missing = await get(q("https://www.youtube.com/watch?v=khongco"));
    assert.equal(missing.status, 404);
    assert.equal(missing.body.found, false);

    assert.equal((await get("/dist/recap")).status, 400);
    assert.equal((await get(q("https://youtu.be/vid1"), TOKEN)).status, 200, "DIST_TOKEN cũng tra được");
    assert.equal((await get(q("https://youtu.be/vid1"), "sai-token-1234567890")).status, 401);
    assert.equal((await get("/dist/workers")).status, 401, "token chỉ-đọc không gọi được API của worker");

    // Tra nhiều link một lần: giữ thứ tự, link sai không làm hỏng cả lô.
    const post = async (body: unknown, token = READ) => {
      const res = await fetch(`${base}/dist/recap/lookup`, {
        method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as { results?: Record<string, unknown>[] } };
    };
    const many = await post({ links: ["https://youtu.be/vid1", "https://www.youtube.com/watch?v=vid2", "https://youtu.be/khongco", "abc"] });
    assert.equal(many.status, 200);
    assert.deepEqual(
      many.body.results?.map((r) => [r.found, r.status ?? null, typeof r.recapUrl === "string", r.error ?? null]),
      [
        [true, "done", true, null],
        [true, "queued", false, null],
        [false, null, false, null],
        [false, null, false, "link không hợp lệ"],
      ],
    );
    assert.equal((await post({ links: [] })).status, 400);
    assert.equal((await post({ links: Array(501).fill("https://youtu.be/vid1") })).status, 400);
    assert.equal((await post({ links: ["https://youtu.be/vid1"] }, "sai-token-1234567890")).status, 401);
  } finally {
    await server.close();
  }
});

test("2 tiến trình cùng workerId: tiến trình đến sau không được giao việc (409 duplicate_worker), không giành việc của bên kia", async () => {
  const s = await setup([part(1, "Phim A", 1, 1), part(2, "Phim B", 1, 1)]);
  const server = await startCoordinatorServer({
    store: s.store, hooks: s.disp.hooks, token: TOKEN,
    uploadDir: path.join(s.root, "upload"), port: 0, host: "127.0.0.1",
  });
  try {
    await s.disp.tick();
    let release: () => void = () => {};
    let runs = 0;
    const mk = (dir: string, logs: string[]) =>
      new RecapWorker({
        baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "recap-1", workDir: path.join(s.root, dir),
        heartbeatMs: 60_000, log: (m) => logs.push(m), checkReady: async () => "ok",
        cookies: { siteOf: () => null, renewedSince: () => false, failureSite: () => null },
        run: async (_p, o) => {
          runs++;
          await new Promise<void>((r) => (release = r));
          await fs.mkdir(o.workDir, { recursive: true });
          const video = path.join(o.workDir, "recap.mp4");
          await fs.writeFile(video, Buffer.alloc(200_000, 7));
          return { video, answer: "xong", minutes: 1 };
        },
      });
    const logsA: string[] = [];
    const logsB: string[] = [];
    const a = mk("a", logsA);
    const b = mk("b", logsB);
    await a.sendHeartbeat();
    const pa = a.runOnce();
    while (!runs) await new Promise((r) => setTimeout(r, 5));
    await b.sendHeartbeat();
    // B cùng tên: không nhận việc dở của A, cũng không nhận việc mới.
    assert.equal(await b.runOnce(), "idle");
    assert.equal(runs, 1, "B không mở lượt Claude");
    assert.ok(logsB.some((l) => l.includes("⚠️") && l.includes("recap-1")), "B in cảnh báo trùng tên");
    // A vẫn giữ việc: heartbeat không bị huỷ, làm xong bình thường.
    await a.sendHeartbeat();
    release();
    assert.equal(await pa, "done");
    assert.ok(!logsA.some((l) => l.includes("yêu cầu dừng")));
    // A thoát êm → B nhận việc được.
    await a.goodbye();
    const pb = b.runOnce();
    while (runs < 2) await new Promise((r) => setTimeout(r, 5));
    release();
    assert.equal(await pb, "done");
  } finally {
    await server.close();
  }
});

test("cookies đã biết là hết phiên → việc sau đợi cookies luôn, không mở lượt Claude, báo admin 1 lần (nhớ qua khởi động lại)", async () => {
  const { RecapNoOutputError } = await import("../recap/runRecap");
  const s = await setup([part(1, "Phim A", 1, 1), part(2, "Phim B", 1, 1)]);
  const server = await startCoordinatorServer({
    store: s.store, hooks: s.disp.hooks, token: TOKEN,
    uploadDir: path.join(s.root, "upload"), port: 0, host: "127.0.0.1",
  });
  try {
    await s.disp.tick();
    const workDir = path.join(s.root, "w");
    let renewedAt = 0;
    let runs = 0;
    const needed: string[] = [];
    const mk = (onNeeded: () => void) =>
      new RecapWorker({
        baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "dead-cookie", workDir,
        heartbeatMs: 60_000, cookiePollMs: 5, log: () => {}, checkReady: async () => "ok",
        cookies: { siteOf: () => "youtube", renewedSince: (_s, since) => renewedAt > since, failureSite: () => "youtube" },
        onCookiesNeeded: (e) => {
          needed.push(e.reason);
          onNeeded();
        },
        run: async (_p, o) => {
          runs++;
          if (!renewedAt) throw new RecapNoOutputError("ERROR: Sign in to confirm you're not a bot", "không có recap.mp4");
          await fs.mkdir(o.workDir, { recursive: true });
          const video = path.join(o.workDir, "recap.mp4");
          await fs.writeFile(video, Buffer.alloc(200_000, 7));
          return { video, answer: "xong", minutes: 1 };
        },
      });
    // Lần 1: mở Claude, bị đòi đăng nhập → đợi; worker dừng khi đang đợi → trả việc.
    const w1 = mk(() => setTimeout(() => w1.stop("drain"), 10));
    assert.equal(await w1.runOnce(), "failed");
    assert.equal(runs, 1);
    assert.equal(needed.length, 1);
    await w1.goodbye();

    // Khởi động lại (tiến trình mới, cùng thư mục): cookies chưa thay → đợi luôn, KHÔNG mở Claude, KHÔNG báo admin lại.
    const w2 = mk(() => {});
    const p2 = w2.runOnce();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(runs, 1, "chưa mở lượt Claude");
    assert.equal(needed.length, 1, "không báo admin lần 2");
    // Admin gửi cookies mới → chạy recap.
    renewedAt = Date.now() + 1;
    assert.equal(await p2, "done");
    assert.equal(runs, 2);
  } finally {
    await server.close();
  }
});

/** Máy tải giả: việc theo link (j<số cuối link>), test đổi trạng thái bằng jobs.set. */
function fakeFetcher(base = "http://fetch") {
  const jobs = new Map<string, FetchJobView>();
  const requested: string[] = [];
  const removed: string[] = [];
  const fetcher: SourceFetcher = {
    wants: (l) => l.includes("youtube"),
    request: async (l) => {
      const id = `j${l.slice(-1)}`;
      requested.push(id);
      if (!jobs.has(id)) jobs.set(id, { id, status: "downloading" });
      return jobs.get(id)!;
    },
    status: async (id) => jobs.get(id) ?? null,
    source: (j) => ({ url: `${base}/files/${j.id}.mp4`, token: "fetch-token", ...(j.info ? { info: j.info } : {}), ...(j.size ? { size: j.size } : {}) }),
    remove: async (id) => {
      removed.push(id);
    },
  };
  return { jobs, requested, removed, fetcher };
}

test("máy tải: tải trước số video = số luồng, xong mới giao việc kèm source; video không còn → báo lỗi; lỗi khác → nhờ tải lại; nhận recap → xoá video gốc", async () => {
  const f = fakeFetcher();
  const parts = [1, 2, 3, 4, 5].map((n) => part(n, `Phim ${n}`, 1, 1));
  let lanes = 2;
  const s = await setup(parts, { batch: 5, fetcher: f.fetcher, lanes: () => lanes });
  await s.disp.tick();
  assert.deepEqual(f.requested, ["j1", "j2"], "2 luồng → chỉ nhờ tải 2 video");
  assert.equal(s.store.list({}).length, 0, "chưa có video → chưa giao worker");

  f.jobs.set("j1", { id: "j1", status: "done", info: "INFO Tên 1 | Kênh | 1:00", size: 123 });
  f.jobs.set("j2", { id: "j2", status: "failed", error: "ERROR: [youtube] vid2: Video unavailable. This video has been removed by the uploader" });
  await s.disp.tick();
  const t1 = s.store.get(recapTaskId("yt:vid1"))!;
  assert.equal(t1.status, "pending");
  assert.deepEqual((t1.payload as RecapTaskPayload).source, { url: "http://fetch/files/j1.mp4", token: "fetch-token", info: "INFO Tên 1 | Kênh | 1:00", size: 123 });
  assert.equal(s.disp.lookup(parts[1].link).status, "failed");
  assert.ok(s.sent.some((m) => m.startsWith("❌") && m.includes("Phim 2")));
  assert.ok(f.removed.includes("j2"));
  assert.equal(s.store.get(recapTaskId("yt:vid2")), undefined, "video không còn → không giao worker");
  // 1 video chờ sẵn (j1) → nhờ tải thêm 1 cho đủ 2.
  assert.deepEqual(f.requested, ["j1", "j2", "j3"]);

  // Máy tải lỗi (không phải video hỏng) → KHÔNG giao worker ngay: 10 phút sau nhờ tải lại; YouTube chặn "not a bot" → báo nhóm 1 lần.
  f.jobs.set("j3", { id: "j3", status: "failed", error: "ERROR: [youtube] vid3: Sign in to confirm you’re not a bot. Use --cookies-from-browser or --cookies" });
  await s.disp.tick();
  assert.equal(s.store.get(recapTaskId("yt:vid3")), undefined, "máy tải lỗi → chưa giao worker");
  assert.equal(s.sent.filter((m) => m.includes("bị YouTube chặn")).length, 1);
  assert.deepEqual(f.requested, ["j1", "j2", "j3", "j4"], "j3 đợi thử lại → nhờ tải j4 cho đủ chờ sẵn");
  f.jobs.set("j4", { id: "j4", status: "failed", error: "ERROR: [youtube] vid4: Sign in to confirm you’re not a bot." });
  await s.disp.tick();
  assert.equal(s.sent.filter((m) => m.includes("bị YouTube chặn")).length, 1, "cùng máy → không báo lại trong 2 giờ");
  assert.deepEqual(f.requested, ["j1", "j2", "j3", "j4", "j5"], "j4 cũng đợi thử lại → nhờ tải j5");
  // Chưa tới giờ thử lại → không nhờ lại dù còn chỗ.
  lanes = 3;
  await s.disp.tick();
  assert.equal(f.requested.length, 5);
  s.advance(10 * 60_000 + 1);
  f.jobs.set("j3", { id: "j3", status: "done", size: 9 });
  await s.disp.tick();
  const t3 = s.store.get(recapTaskId("yt:vid3"))!;
  assert.equal((t3.payload as RecapTaskPayload).source?.url, "http://fetch/files/j3.mp4", "nhờ tải lại được → giao kèm video");

  // Worker nhận + nộp video recap việc 1 → báo máy tải xoá video gốc j1.
  const lease = await s.store.lease("w", ["claude"], [RECAP_KIND]);
  assert.equal(lease?.task.taskId, t1.taskId);
  const tmp = path.join(s.root, "r.mp4");
  await fs.writeFile(tmp, Buffer.alloc(200_000, 1));
  await s.disp.hooks.acceptResult(lease!.task, "", tmp, { bytes: 200_000, ext: "mp4", info: {} } as never);
  await s.store.complete(t1.taskId, "w");
  await s.disp.hooks.onComplete!(lease!.task, "w");
  assert.ok(f.removed.includes("j1"));
  assert.equal(s.disp.lookup(parts[0].link).status, "done");
  assert.equal(s.disp.lookup(parts[0].link).status, "done");
});

test("máy tải: lỗi mãi / tải lâu bao nhiêu cũng KHÔNG giao worker tự tải — cứ nhờ máy tải tải lại", async () => {
  const f = fakeFetcher();
  const s = await setup([part(1, "Phim A", 1, 1)], { fetcher: f.fetcher, lanes: () => 1 });
  await s.disp.tick();
  const id = recapTaskId("yt:vid1");
  for (let i = 0; i < 30; i++) {
    f.jobs.set("j1", { id: "j1", status: "failed", error: "ERROR: [youtube] vid1: Sign in to confirm you’re not a bot." });
    await s.disp.tick();
    assert.equal(s.store.get(id), undefined, `lỗi lần ${i + 1} → chưa giao worker`);
    s.advance(10 * 60_000 + 1);
    f.jobs.set("j1", { id: "j1", status: "downloading" });
    await s.disp.tick();
  }
  assert.equal(f.requested.length, 31, "mỗi 10 phút nhờ tải lại");
  // Đang tải 10 giờ vẫn đợi.
  s.advance(10 * 3600_000);
  await s.disp.tick();
  assert.equal(s.disp.lookup(part(1, "", 1, 1).link).fetch, "waiting");
  assert.equal(s.store.get(id), undefined);
  f.jobs.set("j1", { id: "j1", status: "done", size: 7 });
  await s.disp.tick();
  assert.equal((s.store.get(id)!.payload as RecapTaskPayload).source?.url, "http://fetch/files/j1.mp4");
});

test("worker không kéo được video gốc từ máy tải (SOURCE_MISSING) → rút việc, nhờ máy tải tải lại, không để worker tự tải", async () => {
  const f = fakeFetcher();
  f.jobs.set("j1", { id: "j1", status: "done", size: 7 });
  const s = await setup([part(1, "Phim A", 1, 1)], { fetcher: f.fetcher, lanes: () => 1 });
  await s.disp.tick();
  const id = recapTaskId("yt:vid1");
  const l = await s.store.lease("w", ["claude"], [RECAP_KIND]);
  assert.equal(l?.task.taskId, id);
  const err = "SOURCE_MISSING: không kéo được video gốc từ máy tải (http://fetch/files/j1.mp4)";
  await s.store.fail(id, l!.leaseToken, "transient", err);
  await s.disp.hooks.onFail!(s.store.get(id)!, "transient", err);
  assert.equal(s.store.get(id)?.status, "cancelled", "còn lượt thử cũng không để worker làm lại (sẽ tự tải)");
  assert.equal(s.disp.lookup(part(1, "", 1, 1).link).status, "queued");
  assert.equal(s.disp.lookup(part(1, "", 1, 1).link).fetch, "idle");
  f.jobs.delete("j1"); // máy tải mất file → tải lại
  s.advance(10 * 60_000 + 1);
  await s.disp.tick();
  assert.equal(s.disp.lookup(part(1, "", 1, 1).link).fetch, "waiting");
  f.jobs.set("j1", { id: "j1", status: "done", size: 7 });
  await s.disp.tick();
  assert.equal(s.store.get(id)?.status, "pending");
  assert.equal((s.store.get(id)!.payload as RecapTaskPayload).source?.url, "http://fetch/files/j1.mp4");
});

test("worker: việc có video tải sẵn → kéo file từ máy tải, skill nhận RECAP_SOURCE_FILE, không đợi cookies đã chết", async () => {
  // Máy tải giả: phát file cần token, hỗ trợ Range.
  const video = Buffer.alloc(300_000, 9);
  const { createFileHandler } = await import("../files/fileServer");
  const serveDir = await fs.mkdtemp(path.join(os.tmpdir(), "fetch-serve-"));
  await fs.writeFile(path.join(serveDir, "j1.mp4"), video);
  const serve = createFileHandler(serveDir);
  const fileServer = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer fetch-token") return void res.writeHead(401).end();
    req.url = (req.url ?? "").replace(/^\/files/, "");
    serve(req, res);
  });
  fileServer.listen(0, "127.0.0.1");
  await once(fileServer, "listening");
  const f = fakeFetcher(`http://127.0.0.1:${(fileServer.address() as { port: number }).port}`);
  f.jobs.set("j1", { id: "j1", status: "done", info: "INFO Tên video gốc | Kênh | 1:00", size: video.length });
  const s = await setup([part(1, "Phim A", 1, 1)], { fetcher: f.fetcher });
  const server = await startCoordinatorServer({
    store: s.store, hooks: s.disp.hooks, token: TOKEN,
    uploadDir: path.join(s.root, "upload"), port: 0, host: "127.0.0.1",
  });
  try {
    await s.disp.tick();
    const workDir = path.join(s.root, "w");
    // Cookies YouTube đã biết là chết — có video tải sẵn thì không cần đợi.
    await fs.mkdir(path.join(workDir, "cookies-dead"), { recursive: true });
    await fs.writeFile(path.join(workDir, "cookies-dead", "src-worker.json"), JSON.stringify({ youtube: { at: 1, notified: true } }));
    let seen: { file?: string; info?: string; bytes?: number } = {};
    const w = new RecapWorker({
      baseUrl: `http://127.0.0.1:${server.port}`, token: TOKEN, workerId: "src-worker", workDir,
      heartbeatMs: 60_000, log: () => {}, checkReady: async () => "ok",
      cookies: { siteOf: () => "youtube", renewedSince: () => false, failureSite: () => null },
      run: async (_p, o) => {
        const file = o.env?.RECAP_SOURCE_FILE;
        seen = { file, info: o.env?.RECAP_SOURCE_INFO, bytes: file ? (await fs.stat(file)).size : 0 };
        await fs.mkdir(o.workDir, { recursive: true });
        const out = path.join(o.workDir, "recap.mp4");
        await fs.writeFile(out, Buffer.alloc(200_000, 7));
        return { video: out, answer: "xong", minutes: 1 };
      },
    });
    assert.equal(await w.runOnce(), "done");
    assert.equal(seen.bytes, video.length);
    assert.equal(seen.info, "INFO Tên video gốc | Kênh | 1:00");
    assert.equal(s.disp.lookup(part(1, "", 1, 1).link).videoTitle, "Tên video gốc");
    assert.ok(f.removed.includes("j1"), "nhận video recap → máy tải xoá video gốc");
    await assert.rejects(fs.stat(seen.file!), "xong việc → xoá video gốc trên worker");
  } finally {
    await server.close();
    fileServer.close();
  }
});

test("bật máy tải sau: việc đã giao worker tự tải mà chưa ai nhận / worker đang đợi cookies → rút lại, tải qua máy tải; việc đang recap giữ nguyên", async () => {
  const parts = [1, 2, 3, 4].map((n) => part(n, `Phim ${n}`, 1, 1));
  // Lúc đầu chưa có máy tải: 4 việc giao thẳng worker.
  const s0 = await setup(parts, { batch: 4 });
  await s0.disp.tick();
  const ids = parts.map((p) => recapTaskId(p.key));
  const l1 = await s0.store.lease("w1", ["claude"], [RECAP_KIND]); // việc 1: đang recap bình thường
  const l2 = await s0.store.lease("w2", ["claude"], [RECAP_KIND]); // việc 2: worker đứng đợi cookies
  assert.deepEqual([l1?.task.taskId, l2?.task.taskId], [ids[0], ids[1]]);

  // Bot khởi động lại, có máy tải (cùng sổ + hàng đợi).
  const f = fakeFetcher();
  const disp = new RecapSheetDispatcher({
    store: s0.store, sheetUrl: "x", batch: 4, statePath: path.join(s0.root, "state.json"),
    readSheet: async () => parts, notify: async () => {}, log: () => {},
    fetcher: f.fetcher, lanes: () => 4, waitingCookies: () => [ids[1]],
  });
  await disp.tick();
  assert.equal(s0.store.get(ids[0])?.status, "leased", "đang recap → không đụng");
  assert.equal(s0.store.get(ids[1])?.status, "cancelled", "đợi cookies → huỷ (worker nhận lệnh dừng ở heartbeat)");
  assert.equal(s0.store.get(ids[2])?.status, "cancelled");
  assert.deepEqual(f.requested.sort(), ["j2", "j3", "j4"]);
  assert.equal(disp.lookup(parts[1].link).fetch, "waiting");

  // Máy tải xong → giao lại cùng mã việc, kèm source.
  f.jobs.set("j2", { id: "j2", status: "done", size: 5 });
  await disp.tick();
  const t2 = s0.store.get(ids[1])!;
  assert.equal(t2.status, "pending");
  assert.equal((t2.payload as RecapTaskPayload).source?.url, "http://fetch/files/j2.mp4");
  assert.equal(await disp.reroute(), 0, "việc đã có video tải sẵn → không rút lại nữa");
});

test("sổ bản cũ: việc máy tải đã bỏ (skipped, worker tự tải) chưa ai nhận / worker đợi cookies → rút lại đưa qua máy tải; đang recap thì giữ", async () => {
  const f = fakeFetcher();
  const stuck: string[] = [];
  const parts = [part(1, "Phim A", 1, 1), part(2, "Phim B", 1, 1), part(3, "Phim C", 1, 1)];
  const s = await setup(parts, { batch: 3, fetcher: f.fetcher, lanes: () => 0, waitingCookies: () => stuck });
  await s.disp.tick();
  // Giả lập sổ bản cũ: 3 việc đã bị "bỏ máy tải" và giao worker tự tải.
  const ids = parts.map((p) => recapTaskId(p.key));
  const state = JSON.parse(await fs.readFile(path.join(s.root, "state.json"), "utf-8"));
  for (const k of Object.keys(state.items)) state.items[k].fetch = { status: "skipped", id: "x" };
  await fs.writeFile(path.join(s.root, "state.json"), JSON.stringify(state));
  await s.store.addTasks(ids.map((taskId, i) => ({ taskId, kind: RECAP_KIND, group: "recap-sheet", provider: "claude", payload: { link: parts[i].link, lang: "vi", extra: "", hints: "" }, meta: { key: parts[i].key }, priority: [i], maxAttempts: 2 })));
  const l1 = await s.store.lease("w1", ["claude"], [RECAP_KIND]);
  const l2 = await s.store.lease("w2", ["claude"], [RECAP_KIND]);
  assert.deepEqual([l1?.task.taskId, l2?.task.taskId], [ids[0], ids[1]]);
  stuck.push(ids[1]);
  const disp = new RecapSheetDispatcher({
    store: s.store, sheetUrl: "x", batch: 3, statePath: path.join(s.root, "state.json"),
    readSheet: async () => parts, notify: async () => {}, log: () => {},
    fetcher: f.fetcher, lanes: () => 3, waitingCookies: () => stuck,
  });
  await disp.tick();
  assert.equal(s.store.get(ids[0])?.status, "leased", "đang recap → giữ");
  assert.equal(s.store.get(ids[1])?.status, "cancelled", "đợi cookies → rút");
  assert.equal(s.store.get(ids[2])?.status, "cancelled", "chưa ai nhận → rút");
  assert.equal(disp.lookup(parts[2].link).fetch, "waiting");
});

test("retryFailed: bỏ link lỗi khỏi sổ → đọc sheet lại là recap lại (mặc định giữ link video gốc không còn)", async () => {
  const parts = [part(1, "Phim A", 1, 1), part(2, "Phim B", 1, 1)];
  const s = await setup(parts, { batch: 2 });
  await s.disp.tick();
  for (const id of [recapTaskId("yt:vid1"), recapTaskId("yt:vid2")]) {
    const l = await s.store.lease("w", ["claude"], [RECAP_KIND]);
    assert.equal(l?.task.taskId, id);
    const kind = id === recapTaskId("yt:vid1") ? "unavailable" : "transient";
    await s.store.fail(id, l!.leaseToken, kind, kind === "unavailable" ? "video gốc không còn" : "API Error: EAI_AGAIN");
    await s.disp.hooks.onFail!(s.store.get(id)!, kind, kind === "unavailable" ? "video gốc không còn" : "API Error: EAI_AGAIN");
    if (kind === "transient") {
      // còn 1 lần thử → lần 2 cũng lỗi mạng
      const l2 = await s.store.lease("w", ["claude"], [RECAP_KIND]);
      await s.store.fail(id, l2!.leaseToken, kind, "API Error: EAI_AGAIN");
      await s.disp.hooks.onFail!(s.store.get(id)!, kind, "API Error: EAI_AGAIN");
    }
  }
  assert.equal(s.disp.lookup(parts[0].link).status, "failed");
  assert.equal(s.disp.lookup(parts[1].link).status, "failed");

  assert.equal(s.disp.retryFailed(), 1, "mặc định: chỉ link lỗi mạng");
  assert.equal(s.disp.lookup(parts[1].link).found, false);
  assert.equal(s.disp.lookup(parts[0].link).status, "failed", "video gốc không còn → giữ lỗi");
  // Đọc sheet ngay (không đợi 10 phút) → xếp lại việc, cùng mã việc.
  assert.equal(await s.disp.tick(), 1);
  assert.equal(s.store.get(recapTaskId("yt:vid2"))?.status, "pending");
  assert.equal(s.store.get(recapTaskId("yt:vid2"))?.attempts, 0, "việc mới — đủ lượt thử");

  assert.equal(s.disp.retryFailed(true), 1, "all: cả link video gốc không còn");
  assert.equal(s.disp.lookup(parts[0].link).found, false);
});

test("retryFailed: link bị đánh unavailable nhầm vì YouTube giới hạn tốc độ máy tải → luôn bỏ khỏi sổ để recap lại", async () => {
  const parts = [part(1, "Phim A", 1, 1)];
  const s = await setup(parts, { batch: 1 });
  await s.disp.tick();
  const id = recapTaskId("yt:vid1");
  const l = await s.store.lease("w", ["claude"], [RECAP_KIND]);
  const err = "ERROR: [youtube] vid1: Video unavailable. This content isn't available, try again later. Your account has been rate-limited by YouTube for up to an hour.";
  await s.store.fail(id, l!.leaseToken, "unavailable", err);
  await s.disp.hooks.onFail!(s.store.get(id)!, "unavailable", err);
  assert.equal(s.disp.lookup(parts[0].link).status, "failed");
  assert.equal(s.disp.retryFailed(), 1);
  assert.equal(s.disp.lookup(parts[0].link).found, false);
});

test("đồng bộ sổ với sheet: đổi chỗ / chèn dòng → số dòng, tên, số phần trong sổ cập nhật; hàng đợi bận vẫn đồng bộ mỗi 30 phút", async () => {
  const a = [part(1, "[Tập 1-5] Phim A", 1, 1), part(2, "Phim B", 1, 2), part(3, "Phim B", 2, 2)];
  const s = await setup(a, { batch: 3 });
  await s.disp.tick(); // đọc + xếp 3 việc (còn pending → các tick sau không đọc lô mới)
  assert.equal(s.disp.lookup(a[0].link).row, 2);
  // Người dùng đổi chỗ: Phim B lên đầu, Phim A xuống dưới, tên A bỏ nhãn, chèn 1 dòng mới.
  s.sheet.parts = [
    { ...part(2, "Phim B", 1, 2), row: 2 },
    { ...part(3, "Phim B", 2, 2), row: 3 },
    { ...part(9, "Phim C", 1, 1), row: 4 },
    { ...part(1, "Phim A", 1, 1), row: 5 },
  ];
  s.advance(10 * 60_000);
  await s.disp.tick();
  assert.equal(s.reads(), 1, "chưa tới 30 phút, hàng đợi còn việc → chưa đọc");
  assert.equal(s.disp.lookup(a[0].link).row, 2);
  s.advance(21 * 60_000);
  await s.disp.tick();
  assert.equal(s.reads(), 2, "30 phút → đọc chỉ để đồng bộ");
  assert.equal(s.disp.lookup(a[0].link).row, 5);
  assert.equal(s.disp.lookup(a[0].link).title, "Phim A");
  assert.equal(s.disp.lookup(a[1].link).row, 2);
  assert.equal(s.disp.lookup(a[2].link).row, 3);
  assert.equal(s.disp.lookup("https://www.youtube.com/watch?v=vid9").found, false, "đồng bộ không xếp link mới khi hàng đợi bận");
  // Lần đọc lô bình thường cũng đồng bộ (không đọc 2 lần).
  for (let i = 0; i < 3; i++) await s.store.lease(`w${i}`, ["claude"], [RECAP_KIND]);
  s.sheet.parts = s.sheet.parts.map((p) => (p.key === "yt:vid1" ? { ...p, row: 7 } : p));
  s.advance(60_000);
  assert.equal(await s.disp.tick(), 1, "xếp link mới vid9");
  assert.equal(s.reads(), 3);
  assert.equal(s.disp.lookup(a[0].link).row, 7);
});
