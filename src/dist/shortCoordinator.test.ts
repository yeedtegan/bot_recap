import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { TaskStore } from "./taskStore";
import { startCoordinatorServer } from "./api";
import { RECAP_KIND } from "./recapCoordinator";
import { SHORT_KIND, SHORT_OUTLINE_KIND, ShortSheetDispatcher, shortOutlineTaskId, shortTaskId, type ShortItem, type ShortTaskPayload } from "./shortCoordinator";
import { RecapWorker, clipFromSource, defaultWorkerKinds } from "./recapWorker";
import { parseShortOutline, shortContext } from "../recap/shortOutline";
import { fetchRecapSheet, type SheetPart } from "../recap/sheet";
import type { FetchJobView, SourceFetcher } from "../fetch/fetchClient";

/** Chuỗi short 90 giây: bot điều phối (dàn ý → từng short) ↔ recap-worker qua HTTP thật; sheet, máy tải, Claude giả lập. */

const TOKEN = "short-coordinator-token-123";
const KINDS = [RECAP_KIND, SHORT_OUTLINE_KIND, SHORT_KIND];

const outline = (n = 3, extra: Record<string, unknown> = {}) => ({
  film: "Xuyên Không Làm Quan",
  shortName: "Làm Quan",
  narration: "first",
  protagonist: "Lâm Ngạn Chương",
  premise: "Sinh viên xuyên về triều Minh, bị ép mạo danh quan huyện.",
  characters: [{ name: "Lâm Ngạn Chương", who: "nhân vật chính" }, { name: "Dịch thừa", who: "quan trạm dịch" }],
  ending: false,
  shorts: Array.from({ length: n }, (_, i) => ({ start: `${i * 10}:00`, end: `${i * 10 + 10}:00`, title: `Mạch ${i + 1}`, summary: `Diễn biến mạch ${i + 1}.`, hook: `Nút thắt ${i + 1}` })),
  ...extra,
});

function part(n: number, title: string): SheetPart {
  return { key: `yt:long${n}`, link: `https://www.youtube.com/watch?v=long${n}`, title, partIndex: 1, partCount: 1, note: "", row: n + 1 };
}

function fakeFetcher() {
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
    source: (j) => ({ url: `http://fetch/files/${j.id}.mp4`, token: "fetch-token", ...(j.size ? { size: j.size } : {}) }),
    remove: async (id) => {
      removed.push(id);
    },
  };
  return { jobs, requested, removed, fetcher };
}

async function setup(parts: SheetPart[], extra: { sourceInUse?: (key: string) => boolean } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dist-short-"));
  const store = await TaskStore.open(path.join(root, "tasks.json"));
  const f = fakeFetcher();
  const sent: string[] = [];
  let now = 1_000_000;
  const disp = new ShortSheetDispatcher({
    store,
    sheetUrl: "https://example.invalid/sheet",
    batch: 1,
    statePath: path.join(root, "state.json"),
    readSheet: async () => parts,
    publish: async (_file, name) => `https://files.example/${name}`,
    notify: async (t) => sent.push(t),
    now: () => now,
    log: () => {},
    fetcher: f.fetcher,
    lanes: () => 1,
    ...extra,
  });
  const server = await startCoordinatorServer({ store, hooks: disp.hooks, token: TOKEN, uploadDir: path.join(root, "upload"), port: 0, host: "127.0.0.1" });
  return { root, store, disp, sent, f, server, advance: (ms: number) => (now += ms) };
}

/** Worker giả: Claude giả ghi outline.json (bước dàn ý) / recap.mp4 (bước short); cắt đoạn giả ghi lại khoảng thời gian. */
function worker(s: Awaited<ReturnType<typeof setup>>, id: string, o: { outline?: unknown; failShort?: number; clipMissing?: boolean } = {}) {
  const runs: { kind: string; payload: ShortTaskPayload; source?: string }[] = [];
  const clips: { start: number; end: number; url: string }[] = [];
  const w = new RecapWorker({
    baseUrl: `http://127.0.0.1:${s.server.port}`,
    token: TOKEN,
    workerId: id,
    workDir: path.join(s.root, id),
    heartbeatMs: 60_000,
    log: () => {},
    checkReady: async () => "ok",
    kinds: KINDS,
    clip: async (src, range, dest) => {
      clips.push({ ...range, url: src.url });
      if (o.clipMissing) return null;
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, "clip");
      return dest;
    },
    run: async () => {
      throw new Error("không được chạy recap dài");
    },
    runShort: async (kind, payload, opts) => {
      runs.push({ kind, payload, source: opts.env?.RECAP_SOURCE_FILE });
      await fs.mkdir(opts.workDir, { recursive: true });
      if (kind === SHORT_OUTLINE_KIND) {
        const file = path.join(opts.workDir, "outline.json");
        await fs.writeFile(file, JSON.stringify(o.outline ?? outline()));
        return { video: file, answer: "dàn ý xong", minutes: 3 };
      }
      if (payload.short?.index === o.failShort) throw new Error("máy chủ TTS Ngọc Huyền không trả lời");
      const file = path.join(opts.workDir, "recap.mp4");
      await fs.writeFile(file, Buffer.alloc(200_000, 3));
      return { video: file, answer: "xong", costUsd: 0.5, minutes: 9 };
    },
  });
  return { w, runs, clips };
}

test("parseShortOutline: đọc dàn ý đúng; chồng nhau / quá ngắn / thiếu ngôi kể → lỗi; check-outline.cjs của skill cùng quy tắc", async () => {
  const ok = parseShortOutline(JSON.stringify(outline(3)));
  assert.deepEqual(ok.shorts.map((s) => [s.start, s.end]), [[0, 600], [600, 1200], [1200, 1800]]);
  assert.equal(ok.narration, "first");
  const bad = [
    [outline(2, { narration: "ngôi 1" }), /narration/],
    [{ ...outline(2), shorts: [{ start: "0:00", end: "10:00", summary: "a" }, { start: "9:00", end: "20:00", summary: "b" }] }, /chồng lên/],
    [{ ...outline(1), shorts: [{ start: "0:00", end: "0:30", summary: "a" }] }, /mỗi short lấy/],
    [{ ...outline(1), shorts: [{ start: "0:00", end: "5:00" }] }, /thiếu summary/],
  ] as const;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "outline-"));
  const script = path.resolve(__dirname, "../../skills/recap-short/scripts/check-outline.cjs");
  const check = async (o: unknown) => {
    const file = path.join(dir, "o.json");
    await fs.writeFile(file, JSON.stringify(o));
    try {
      return execFileSync(process.execPath, [script, file], { encoding: "utf-8" });
    } catch (err) {
      return (err as { stdout?: string }).stdout ?? "";
    }
  };
  assert.match(await check(outline(3)), /^OK — Xuyên Không Làm Quan: 3 short/);
  for (const [o, re] of bad) {
    assert.throws(() => parseShortOutline(JSON.stringify(o)), re);
    assert.match(await check(o), re, "skill tự kiểm cùng quy tắc với bot");
  }
  // Bối cảnh gửi worker: vị trí trong chuỗi → câu chào / câu kết.
  assert.match(shortContext(ok, { index: 1, count: 3, partIndex: 1, partCount: 1 }), /phần 1 của chuỗi.*còn phần sau/);
  assert.match(shortContext(ok, { index: 2, count: 3, partIndex: 1, partCount: 1 }), /phần giữa.*Short trước \(chỉ để nối mạch, KHÔNG kể lại\): Diễn biến mạch 1/s);
  assert.match(shortContext({ ...ok, ending: true }, { index: 3, count: 3, partIndex: 1, partCount: 1 }), /phần cuối của chuỗi.*hết phim/);
  assert.match(shortContext(ok, { index: 3, count: 3, partIndex: 1, partCount: 1 }), /phần giữa.*còn phần sau/, "phim chưa khép lại → không phải phần cuối");
});

test("chuỗi short: máy tải → việc dàn ý → N việc short (mỗi việc chỉ cắt đúng đoạn của nó) → gửi nhóm từng short + tổng kết, xoá video gốc", async () => {
  const s = await setup([part(1, "Xuyên Không Làm Quan")]);
  try {
    await s.disp.tick();
    assert.deepEqual(s.f.requested, ["j1"]);
    s.f.jobs.set("j1", { id: "j1", status: "done", size: 5_000_000_000 });
    await s.disp.tick();
    const oid = shortOutlineTaskId("yt:long1");
    assert.equal(s.store.get(oid)?.kind, SHORT_OUTLINE_KIND);

    // Worker cũ (chỉ nhận "recap") không nhận việc short.
    const old = await s.store.lease("old", ["claude"], [RECAP_KIND]);
    assert.equal(old, null);

    // Bước 1: dàn ý (kéo cả video — không cắt).
    const a = worker(s, "w1");
    const fetched: string[] = [];
    (a.w as unknown as { fetchSource: (...x: unknown[]) => Promise<string> }).fetchSource = async (...x: unknown[]) => {
      fetched.push(String((x[0] as { url: string }).url));
      return "/tmp/full.mp4";
    };
    assert.equal(await a.w.runOnce(), "done");
    assert.equal(a.runs[0].kind, SHORT_OUTLINE_KIND);
    assert.deepEqual(fetched, ["http://fetch/files/j1.mp4"]);
    assert.match(s.sent[0], /^📝 Dàn ý Xuyên Không Làm Quan: 3 short \(ngôi thứ nhất\) — 1\. 0:00–10:00 Mạch 1; 2\. 10:00–20:00 Mạch 2; 3\. 20:00–30:00 Mạch 3$/);
    const ids = [1, 2, 3].map((k) => shortTaskId(oid, k));
    assert.deepEqual(ids.map((id) => s.store.get(id)?.status), ["pending", "pending", "pending"]);

    // Bước 2: từng short — cắt đúng đoạn, bối cảnh đúng vị trí.
    for (let k = 1; k <= 3; k++) assert.equal(await a.w.runOnce(), "done");
    assert.deepEqual(a.clips.map((c) => [c.start, c.end, c.url]), [[0, 600, "http://fetch/files/j1.mp4"], [600, 1200, "http://fetch/files/j1.mp4"], [1200, 1800, "http://fetch/files/j1.mp4"]]);
    const shortRuns = a.runs.filter((r) => r.kind === SHORT_KIND);
    assert.deepEqual(shortRuns.map((r) => r.payload.short?.index), [1, 2, 3]);
    assert.ok(shortRuns.every((r) => r.source?.endsWith(".mp4")), "skill nhận RECAP_SOURCE_FILE = đoạn đã cắt");
    assert.match(shortRuns[0].payload.short!.context, /phần 1 của chuỗi/);
    assert.match(shortRuns[1].payload.short!.context, /Nội dung short này \(theo dàn ý\): Diễn biến mạch 2\./);
    assert.deepEqual(s.sent.slice(1), [
      `🎬 Short Xuyên Không Làm Quan 1/3: https://files.example/${ids[0]}.mp4`,
      `🎬 Short Xuyên Không Làm Quan 2/3: https://files.example/${ids[1]}.mp4`,
      `🎬 Short Xuyên Không Làm Quan 3/3: https://files.example/${ids[2]}.mp4`,
      "✅ Xong chuỗi short Xuyên Không Làm Quan: 3/3 short",
    ]);
    const item = s.disp.shortItems()[0];
    assert.equal(item.status, "done");
    assert.deepEqual(s.f.removed, ["j1"], "mọi short xong mới xoá video gốc — 1 lần");
    assert.equal(await a.w.runOnce(), "idle");
  } finally {
    await s.server.close();
  }
});

test("chuỗi short: 1 short lỗi hết lượt thử → báo short đó, short khác vẫn làm; khởi động lại → chỉ làm lại short lỗi", async () => {
  const s = await setup([part(1, "Phim A")]);
  try {
    s.f.jobs.set("j1", { id: "j1", status: "done", size: 9 });
    await s.disp.tick();
    const a = worker(s, "w1", { failShort: 2 });
    (a.w as unknown as { fetchSource: () => Promise<string> }).fetchSource = async () => "/tmp/full.mp4";
    for (let i = 0; i < 5; i++) await a.w.runOnce(); // dàn ý, short 1, short 2 (lỗi), short 3, short 2 (lỗi lần 2)
    const item = () => s.disp.shortItems()[0] as ShortItem;
    assert.deepEqual(item().shorts!.map((e) => e.status), ["done", "failed", "done"]);
    assert.ok(s.sent.some((m) => /^❌ Short lỗi — phim Phim A short 2\/3 \(dòng 2\): transient: máy chủ TTS Ngọc Huyền không trả lời/.test(m)));
    assert.equal(s.sent.at(-1), "✅ Xong chuỗi short Phim A: 2/3 short (lỗi: 2 — khởi động lại bot điều phối sẽ làm lại)");
    assert.equal(item().status, "failed");
    assert.deepEqual(s.f.removed, ["j1"]);

    // Khởi động lại: chỉ short 2 làm lại (tải lại video gốc), short 1, 3 giữ link cũ; không lập dàn ý lại.
    assert.equal(s.disp.retryFailed(), 1);
    assert.equal(item().status, "queued");
    await s.disp.tick();
    assert.deepEqual(s.f.requested.slice(-1), ["j1"], "nhờ máy tải lấy lại video gốc");
    await s.disp.tick();
    const oid = shortOutlineTaskId("yt:long1");
    assert.equal(s.store.get(shortTaskId(oid, 2))?.status, "pending");
    assert.equal(s.store.get(oid)?.status, "done", "không giao lại việc dàn ý");
    const b = worker(s, "w2");
    assert.equal(await b.w.runOnce(), "done");
    assert.deepEqual(b.runs.map((r) => [r.kind, r.payload.short?.index]), [[SHORT_KIND, 2]]);
    assert.equal(item().status, "done");
    assert.equal(s.sent.at(-1), "✅ Xong chuỗi short Phim A: 3/3 short");
  } finally {
    await s.server.close();
  }
});

test("chuỗi short: worker không cắt được đoạn (máy tải mất video) → rút việc chưa ai nhận, nhờ máy tải tải lại rồi giao lại", async () => {
  const s = await setup([part(1, "Phim A")]);
  try {
    s.f.jobs.set("j1", { id: "j1", status: "done", size: 9 });
    await s.disp.tick();
    const a = worker(s, "w1");
    (a.w as unknown as { fetchSource: () => Promise<string> }).fetchSource = async () => "/tmp/full.mp4";
    assert.equal(await a.w.runOnce(), "done"); // dàn ý
    const oid = shortOutlineTaskId("yt:long1");
    const broken = worker(s, "w2", { clipMissing: true });
    assert.equal(await broken.w.runOnce(), "failed");
    assert.deepEqual([1, 2, 3].map((k) => s.store.get(shortTaskId(oid, k))?.status), ["cancelled", "cancelled", "cancelled"]);
    assert.equal(s.disp.lookup(part(1, "").link).fetch, "idle");
    s.f.jobs.delete("j1");
    s.advance(10 * 60_000 + 1);
    await s.disp.tick();
    s.f.jobs.set("j1", { id: "j1", status: "done", size: 9 });
    await s.disp.tick();
    assert.deepEqual([1, 2, 3].map((k) => s.store.get(shortTaskId(oid, k))?.status), ["pending", "pending", "pending"]);
    assert.equal(s.store.get(oid)?.status, "done", "không lập dàn ý lại");
  } finally {
    await s.server.close();
  }
});

test("clipFromSource: ffmpeg cắt đúng đoạn qua HTTP có token (chỉ kéo phần cần); máy tải không còn file → null", { skip: !hasFfmpeg() }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "clip-"));
  const src = path.join(dir, "j1.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-f", "lavfi", "-i", "sine=frequency=440", "-t", "20", "-g", "25", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", src]);
  const { createFileHandler } = await import("../files/fileServer");
  const serve = createFileHandler(dir);
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== "Bearer fetch-token") return void res.writeHead(401).end();
    req.url = (req.url ?? "").replace(/^\/files/, "");
    serve(req, res);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/files`;
  try {
    const out = await clipFromSource({ url: `${base}/j1.mp4`, token: "fetch-token" }, { start: 5, end: 12 }, path.join(dir, "out", "clip.mp4"));
    assert.ok(out);
    const d = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", out!]).toString());
    assert.ok(d > 6.5 && d < 8.5, `đoạn cắt dài ${d}s (cần ≈ 7s)`);
    assert.equal(await clipFromSource({ url: `${base}/khong-co.mp4`, token: "fetch-token" }, { start: 0, end: 5 }, path.join(dir, "out", "x.mp4")), null);
  } finally {
    server.close();
  }
});

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

test("RECAP_WORKER_KINDS: tách worker recap / short — worker short không nhận recap dài dù recap vào hàng trước, và ngược lại", async () => {
  assert.deepEqual(defaultWorkerKinds({}), [RECAP_KIND, SHORT_OUTLINE_KIND, SHORT_KIND]);
  assert.deepEqual(defaultWorkerKinds({ RECAP_WORKER_KINDS: " ALL " }), [RECAP_KIND, SHORT_OUTLINE_KIND, SHORT_KIND]);
  assert.deepEqual(defaultWorkerKinds({ RECAP_WORKER_KINDS: "recap" }), [RECAP_KIND]);
  assert.deepEqual(defaultWorkerKinds({ RECAP_WORKER_KINDS: "short" }), [SHORT_OUTLINE_KIND, SHORT_KIND]);
  assert.throws(() => defaultWorkerKinds({ RECAP_WORKER_KINDS: "shorts" }), /không hợp lệ — dùng all \| recap \| short/);
  assert.throws(
    () => defaultWorkerKinds({ RECAP_WORKER_KINDS: "short", RECAP_SHORT_SKILL_DIR: path.join(os.tmpdir(), "khong-co-skill-recap-short") }),
    /không thấy skill recap-short/,
  );
  // skill không có + all → chỉ recap (máy chưa cập nhật)
  assert.deepEqual(defaultWorkerKinds({ RECAP_SHORT_SKILL_DIR: path.join(os.tmpdir(), "khong-co-skill-recap-short") }), [RECAP_KIND]);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "short-kinds-"));
  try {
    const store = await TaskStore.open(path.join(root, "tasks.json"));
    const payload = { link: "https://x", lang: "vi", extra: "", hints: "" };
    await store.addTasks([
      { taskId: "recap_a", kind: RECAP_KIND, group: "recap-sheet", provider: "claude", payload, priority: [1] },
      { taskId: "recap_b", kind: RECAP_KIND, group: "recap-sheet", provider: "claude", payload, priority: [2] },
      { taskId: "short_x", kind: SHORT_OUTLINE_KIND, group: "recap-short", provider: "claude", payload, priority: [3, 1, 0] },
    ]);
    const shortOnly = defaultWorkerKinds({ RECAP_WORKER_KINDS: "short" });
    const recapOnly = defaultWorkerKinds({ RECAP_WORKER_KINDS: "recap" });
    assert.equal((await store.lease("w-short", ["claude"], shortOnly))?.task.taskId, "short_x");
    assert.equal(await store.lease("w-short-2", ["claude"], shortOnly), null);
    assert.equal((await store.lease("w-recap", ["claude"], recapOnly))?.task.taskId, "recap_a");
    assert.equal((await store.lease("w-recap-2", ["claude"], recapOnly))?.task.taskId, "recap_b");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("đọc trang short: sai tên trang (Google lặng lẽ trả trang đầu tiên) → lỗi, không đọc nhầm; đúng tên → đọc bình thường", async () => {
  const tabs: Record<string, string> = {
    "remake": '"STT","Tên"\n"1","khác"\n',
    "short 90s": '"STT","Danh sách","Link"\n"1","Phim A","https://youtu.be/aaaaaaaaaaa"\n',
  };
  const fake = (async (url: string) => {
    const tab = decodeURIComponent(new URL(url).searchParams.get("sheet") ?? "");
    return new Response(tabs[tab] ?? tabs["remake"]); // như Google: không có trang → trang đầu
  }) as unknown as typeof fetch;
  const ok = await fetchRecapSheet("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdEF/edit", "short 90s", fake, { requireTab: true });
  assert.equal(ok.length, 1);
  await assert.rejects(
    fetchRecapSheet("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdEF/edit", "Short 90s ", fake, { requireTab: true }),
    /không thấy trang "Short 90s " trong sheet/,
  );
});

test("cùng link ở recap dài và chuỗi short (máy tải chung 1 file): bên kia còn dùng → không xoá video gốc", async () => {
  const asked: string[] = [];
  let recapStillNeeds = true;
  const s = await setup([part(1, "Xuyên Không Làm Quan")], { sourceInUse: (key) => (asked.push(key), recapStillNeeds) });
  try {
    await s.disp.tick();
    s.f.jobs.set("j1", { id: "j1", status: "done", size: 5_000_000_000 });
    await s.disp.tick();
    assert.equal(s.disp.needsSource("yt:long1"), true);
    const a = worker(s, "w1");
    (a.w as unknown as { fetchSource: () => Promise<string> }).fetchSource = async () => "/tmp/full.mp4";
    for (let k = 0; k < 4; k++) assert.equal(await a.w.runOnce(), "done");
    assert.equal(s.disp.shortItems()[0].status, "done");
    assert.deepEqual(s.f.removed, [], "recap dài còn dùng → giữ file");
    assert.deepEqual(asked, ["yt:long1"]);
    assert.equal(s.disp.needsSource("yt:long1"), false, "chuỗi short xong → recap dài được xoá khi nó xong");
  } finally {
    await s.server.close();
  }
});

test("chuỗi short lấy phim từ cuối danh sách lên; trong 1 phim vẫn phần 1 → phần cuối", async () => {
  const p = (n: number, title: string, partIndex: number, partCount: number): SheetPart => ({ ...part(n, title), partIndex, partCount });
  const s = await setup([p(1, "Phim A", 1, 2), p(2, "Phim A", 2, 2), p(3, "Phim B", 1, 1), p(4, "Phim C", 1, 2), p(5, "Phim C", 2, 2)]);
  try {
    const order: number[] = [];
    for (let k = 0; k < 5; k++) {
      await s.disp.tick();
      const queued = s.disp.shortItems().filter((it) => it.status === "queued");
      assert.equal(queued.length, 1);
      order.push(queued[0].row - 1);
      queued[0].status = "done"; // giả như chuỗi đã xong → lần đọc sau lấy link kế
      s.advance(60 * 60_000);
    }
    assert.deepEqual(order, [4, 5, 3, 1, 2]);
  } finally {
    await s.server.close();
  }
});
