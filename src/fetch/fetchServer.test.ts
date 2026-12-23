import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { createFetchService, jobIdFor, youtubeId, ytdlpCookieArgs } from "./fetchServer";
import { MultiSourceFetcher, fetchErrorUnavailable, linkMatchesSites, sourceFetcherFromEnv } from "./fetchClient";

/** Test server tải: yt-dlp giả (script node) — ghi file theo -o, in INFO + đường dẫn; link "gone" → lỗi video bị xoá. */

const TOKEN = "fetch-server-token-1234";

const FAKE_YTDLP = `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const a = process.argv.slice(2);
const out = a[a.indexOf("-o") + 1];
const logDir = a[a.indexOf("--fake-log") + 1];
const url = a[a.length - 1];
const me = path.join(logDir, process.pid + ".run");
fs.writeFileSync(me, "");
fs.writeFileSync(path.join(logDir, "peak-" + process.pid), String(fs.readdirSync(logDir).filter((f) => f.endsWith(".run")).length));
setTimeout(() => {
  fs.rmSync(me, { force: true });
  if (url.includes("gone")) {
    process.stderr.write("WARNING: thử lại\\nERROR: [youtube] gone: Video unavailable. This video has been removed by the uploader\\n");
    process.exit(1);
  }
  const file = out.replace("%(ext)s", "mp4");
  fs.writeFileSync(file, "VIDEO:" + url);
  process.stdout.write("INFO\\tTên " + url.slice(-11) + "\\tKênh\\t1:00\\n" + file + "\\n");
}, url.includes("slow") ? 300 : 10);
`;

async function setup(dirName = "fs") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "fetch-server-"));
  const logDir = path.join(root, "log");
  await fs.mkdir(logDir);
  const ytdlp = path.join(root, "yt-dlp");
  await fs.writeFile(ytdlp, FAKE_YTDLP, { mode: 0o755 });
  const mk = () => createFetchService({ dir: path.join(root, dirName), token: TOKEN, ytdlp, concurrency: 2, extraArgs: ["--fake-log", logDir], log: () => {} });
  const svc = mk();
  const server = http.createServer(svc.handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${p}`, { method, headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { root, logDir, svc, mk, base, call, close: () => (svc.close(), server.close()) };
}

test("youtubeId / jobIdFor: mọi dạng link cùng video → cùng 1 việc", () => {
  for (const l of ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=x", "https://youtu.be/dQw4w9WgXcQ?t=3", "https://m.youtube.com/shorts/dQw4w9WgXcQ"]) {
    assert.equal(youtubeId(l), "dQw4w9WgXcQ");
    assert.equal(jobIdFor(l), "yt-dQw4w9WgXcQ");
  }
  assert.equal(youtubeId("https://www.facebook.com/reel/123"), null);
  assert.match(jobIdFor("https://www.facebook.com/reel/123"), /^u-[0-9a-f]{16}$/);
  assert.ok(fetchErrorUnavailable("ERROR: [youtube] x: Video unavailable. This video has been removed by the uploader"));
  assert.ok(!fetchErrorUnavailable("ERROR: unable to download video data: HTTP Error 403: Forbidden"));
});

test("server tải: cần token, hàng đợi 2 luồng song song, phát file có Range, lỗi yt-dlp trả nguyên văn, xoá theo yêu cầu", async () => {
  const s = await setup();
  try {
    assert.equal((await fetch(`${s.base}/health`)).status, 200);
    assert.equal((await fetch(`${s.base}/fetch`, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await s.call("POST", "/fetch", { url: "ftp://x" })).status, 400);

    const ids = ["slowAAAAAA1", "slowAAAAAA2", "slowAAAAAA3", "slowAAAAAA4"];
    for (const v of ids) assert.equal((await s.call("POST", "/fetch", { url: `https://www.youtube.com/watch?v=${v}` })).status, 200);
    // Cùng video, dạng link khác → không tải lại.
    const dup = (await (await s.call("POST", "/fetch", { url: "https://youtu.be/slowAAAAAA1" })).json()) as { id: string };
    assert.equal(dup.id, "yt-slowAAAAAA1");
    const q4 = (await (await s.call("GET", "/fetch/yt-slowAAAAAA4")).json()) as { status: string; position?: number };
    assert.equal(q4.status, "queued");
    assert.equal(q4.position, 2);
    await s.svc.idle();
    const peaks = (await fs.readdir(s.logDir)).filter((f) => f.startsWith("peak-"));
    assert.equal(peaks.length, 4, "yt-dlp chạy đúng 4 lần (link trùng không tải lại)");
    const peak = Math.max(...(await Promise.all(peaks.map(async (f) => Number(await fs.readFile(path.join(s.logDir, f), "utf-8"))))));
    assert.equal(peak, 2, "tối đa 2 lượt tải song song");

    const j = (await (await s.call("GET", "/fetch/yt-slowAAAAAA1")).json()) as { status: string; info: string; file: string; size: number };
    assert.equal(j.status, "done");
    assert.equal(j.info, "INFO Tên slowAAAAAA1 | Kênh | 1:00");
    assert.equal(j.file, "/files/yt-slowAAAAAA1.mp4");
    const body = "VIDEO:https://www.youtube.com/watch?v=slowAAAAAA1";
    assert.equal(j.size, body.length);
    assert.equal((await fetch(`${s.base}${j.file}`)).status, 401);
    assert.equal(await (await s.call("GET", j.file)).text(), body);
    const part = await s.call("GET", j.file, undefined, { Range: "bytes=6-" });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), body.slice(6));

    // Video bị xoá: lỗi yt-dlp trả về (dòng ERROR), không có file.
    await s.call("POST", "/fetch", { url: "https://www.youtube.com/watch?v=goneAAAAAAA" });
    await s.svc.idle();
    const g = (await (await s.call("GET", "/fetch/yt-goneAAAAAAA")).json()) as { status: string; error: string };
    assert.equal(g.status, "failed");
    assert.match(g.error, /removed by the uploader/);
    assert.ok(fetchErrorUnavailable(g.error));

    // Xoá: file + việc biến mất.
    assert.equal((await s.call("DELETE", "/fetch/yt-slowAAAAAA1")).status, 200);
    assert.equal((await s.call("GET", "/fetch/yt-slowAAAAAA1")).status, 404);
    assert.equal((await s.call("GET", j.file)).status, 404);
    assert.ok(!(await fs.readdir(path.join(s.root, "fs"))).some((f) => f.startsWith("yt-slowAAAAAA1")));
  } finally {
    s.close();
  }
});

test("server tải: khởi động lại vẫn phát file đã tải; quá hạn thì xoá; client của bot điều phối", async () => {
  const s = await setup();
  try {
    const f = new MultiSourceFetcher({ servers: [{ name: "nha", url: s.base, token: TOKEN, publicUrl: "http://may-tai:8795" }] });
    assert.ok(f.wants("https://youtu.be/dQw4w9WgXcQ"));
    assert.ok(!f.wants("https://www.facebook.com/reel/1"));
    const first = await f.request("https://youtu.be/keepAAAAAA1");
    assert.equal(first.id, "yt-keepAAAAAA1");
    assert.equal(first.server, "nha");
    await s.svc.idle();
    const done = (await f.status(first.id, "nha"))!;
    assert.equal(done.status, "done");
    assert.deepEqual(f.source(done), { url: "http://may-tai:8795/files/yt-keepAAAAAA1.mp4", token: TOKEN, info: "INFO Tên keepAAAAAA1 | Kênh | 1:00", size: done.size });
    assert.equal(await f.status("yt-khongcoAAA"), null);

    // Khởi động lại: nạp lại việc đã xong.
    const again = s.mk();
    try {
      assert.equal(again.get("yt-keepAAAAAA1")?.status, "done");
      again.sweep(Date.now() + 25 * 3600_000);
      assert.equal(again.get("yt-keepAAAAAA1"), undefined);
      assert.ok(!(await fs.readdir(path.join(s.root, "fs"))).includes("yt-keepAAAAAA1.mp4"));
    } finally {
      again.close();
    }
    await f.remove("yt-khongcoAAA", "nha"); // 404 không lỗi
  } finally {
    s.close();
  }
});

test("nhiều máy tải: chọn máy theo nguồn link + ít việc nhất, máy chết thì sang máy kế, link file về đúng máy", async () => {
  assert.ok(linkMatchesSites("https://www.facebook.com/reel/1", ["facebook"]));
  assert.ok(linkMatchesSites("https://vt.tiktok.com/x", ["tiktok"]));
  assert.ok(linkMatchesSites("https://player.vimeo.com/1", ["vimeo.com"]));
  assert.ok(!linkMatchesSites("https://www.youtube.com/feed/history", ["youtube"]), "trang không phải video");
  assert.ok(linkMatchesSites("https://example.org/a", ["all"]));

  const a = await setup("a");
  const b = await setup("b");
  try {
    const cfg = path.join(a.root, "fetch-servers.json");
    await fs.writeFile(
      cfg,
      JSON.stringify(
        [
          { name: "chet", url: "http://127.0.0.1:1", token: TOKEN, sites: ["youtube"] },
          { name: "A", url: a.base, token: TOKEN, sites: ["youtube"] },
          { name: "B", url: b.base, token: TOKEN, sites: ["youtube", "facebook"], publicUrl: "http://b-public:8795" },
        ],
        null,
        2,
      ),
    );
    const f = sourceFetcherFromEnv({ FETCH_SERVERS_FILE: cfg })!;
    assert.ok(!f.wants("https://www.tiktok.com/@x/video/1"), "không máy nào nhận TikTok");
    // Facebook: chỉ B.
    const fb = await f.request("https://www.facebook.com/reel/123");
    assert.equal(fb.server, "B");
    // YouTube: máy "chet" không với tới → sang máy ít việc nhất (A: 0, B: 1).
    const y1 = await f.request("https://youtu.be/multiAAAAA1");
    assert.equal(y1.server, "A");
    const y2 = await f.request("https://youtu.be/multiAAAAA2");
    assert.equal(y2.server, "A", "A 1 việc, B 1 việc → A (đứng trước)");
    const y3 = await f.request("https://youtu.be/multiAAAAA3");
    assert.equal(y3.server, "B");
    await Promise.all([a.svc.idle(), b.svc.idle()]);
    const d3 = (await f.status(y3.id, "B"))!;
    assert.equal(d3.status, "done");
    assert.equal(f.source(d3).url, "http://b-public:8795/files/yt-multiAAAAA3.mp4");
    assert.equal(await f.status(y3.id, "A"), null, "A không có video này");
    await f.remove(y1.id, "A");
    assert.equal(a.svc.get(y1.id), undefined);
    await fs.writeFile(cfg, "[{");
    assert.throws(() => sourceFetcherFromEnv({ FETCH_SERVERS_FILE: cfg }), /JSON/);
    assert.throws(() => sourceFetcherFromEnv({ FETCH_SERVERS_FILE: path.join(a.root, "khong-co.json") }), /không đọc được/);
    await fs.writeFile(cfg, JSON.stringify({ servers: [{ name: "A", url: a.base, token: TOKEN }] }));
    assert.ok(sourceFetcherFromEnv({ FETCH_SERVERS_FILE: cfg })!.wants("https://youtu.be/dQw4w9WgXcQ"), "dạng {servers:[…]}");
    assert.equal(sourceFetcherFromEnv({}), null);
  } finally {
    a.close();
    b.close();
  }
});

test("ytdlpCookieArgs: trình duyệt ưu tiên hơn file; file → bản làm việc; không có → []", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fetch-cookie-"));
  const file = path.join(dir, "cookies.txt");
  await fs.writeFile(file, "# Netscape HTTP Cookie File\n");
  assert.deepEqual(ytdlpCookieArgs({ cookiesBrowser: " chrome:Profile 1 ", cookiesFile: file }, dir), ["--cookies-from-browser", "chrome:Profile 1"]);
  assert.deepEqual(ytdlpCookieArgs({ cookiesFile: file }, dir), ["--cookies", path.join(dir, "cookies.work.txt")]);
  assert.equal(await fs.readFile(path.join(dir, "cookies.work.txt"), "utf-8"), "# Netscape HTTP Cookie File\n");
  assert.deepEqual(ytdlpCookieArgs({}, dir), []);
  assert.deepEqual(ytdlpCookieArgs({ cookiesBrowser: "  ", cookiesFile: path.join(dir, "khong-co.txt") }, dir), []);
});
