import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cookieFilesEnv, cookieStatus, saveUploadedCookies, useWorkerCookieFiles } from "./siteCookies";

const netscape = (rows: [string, string, number][]) =>
  ["# Netscape HTTP Cookie File", ...rows.map(([d, n, e]) => [d, "TRUE", "/", "TRUE", String(e), n, "v"].join("\t"))].join("\n");

// Mỗi worker (cả từng luồng trong 1 tiến trình) 1 bộ file cookies riêng; chỉ worker được phép mới chép file chung cũ.
test("useWorkerCookieFiles + saveUploadedCookies: mỗi worker 1 file riêng", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wck-"));
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    fs.mkdirSync(path.join(home, ".config"));
    fs.writeFileSync(path.join(home, ".config", "yt-cookies.txt"), "chung");
    const env = { RECAP_WORKER_COOKIES_DIR: path.join(home, "ck") };

    const a = useWorkerCookieFiles("may1-recap", { copyShared: true, env });
    const b = useWorkerCookieFiles("may1-recap-2", { env });
    assert.equal(a.files.youtube, path.join(home, "ck", "may1-recap", "yt-cookies.txt"));
    assert.equal(b.files.youtube, path.join(home, "ck", "may1-recap-2", "yt-cookies.txt"));
    assert.deepEqual(a.copiedFromShared, ["youtube"]);
    assert.deepEqual(b.copiedFromShared, []);
    assert.equal(fs.readFileSync(a.files.youtube, "utf-8"), "chung");
    assert.equal(fs.statSync(a.files.youtube).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(b.files.youtube), false);
    // Khởi động lại: đã có file riêng → không chép đè.
    fs.writeFileSync(a.files.youtube, "riêng A");
    assert.deepEqual(useWorkerCookieFiles("may1-recap", { copyShared: true, env }).copiedFromShared, []);

    // Upload qua bot cho worker B → chỉ file của B đổi.
    const exp = Math.floor(Date.now() / 1000) + 30 * 86400;
    const saved = saveUploadedCookies(netscape([[".youtube.com", "SID", exp]]), Date.now(), b.files, b.alertsFile);
    assert.equal(saved[0].path, b.files.youtube);
    assert.equal(cookieStatus("youtube", b.files).loggedIn, true);
    assert.equal(fs.readFileSync(a.files.youtube, "utf-8"), "riêng A");

    // Env cho lượt Claude của worker B.
    assert.deepEqual(cookieFilesEnv(b.files), { FB_COOKIES_FILE: b.files.facebook, YT_COOKIES_FILE: b.files.youtube });
  } finally {
    process.env.HOME = oldHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
