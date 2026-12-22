import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import * as m from "./siteCookies";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-cookies-"));
process.env.FB_COOKIES_FILE = path.join(dir, "fb.txt");
process.env.YT_COOKIES_FILE = path.join(dir, "yt.txt");
process.env.COOKIES_ALERTS_FILE = path.join(dir, "alerts-state.json");

// cookiesPath đọc env lúc gọi → đặt trước khi test chạy là đủ.
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-21T00:00:00Z");
const sec = (ms: number) => Math.floor(ms / 1000);

function netscape(rows: [string, string, number][]): string {
  return ["# Netscape HTTP Cookie File", "", ...rows.map(([d, n, e]) => `${n === "xs" ? "#HttpOnly_" : ""}${d}\tTRUE\t/\tTRUE\t${e}\t${n}\tval-${n}`)].join("\n");
}

test("parseCookies: Netscape (#HttpOnly_) và JSON Cookie-Editor", () => {
  const n = m.parseCookies(netscape([[".facebook.com", "c_user", 1900000000], [".facebook.com", "xs", 1800000000]]));
  assert.equal(n.length, 2);
  assert.equal(n[1].httpOnly, true);
  assert.equal(n[1].name, "xs");
  const j = m.parseCookies(JSON.stringify([{ domain: ".youtube.com", name: "SID", value: "a", path: "/", expirationDate: 1900000000.5, hostOnly: false, secure: true }, { domain: "www.youtube.com", name: "X", value: "b", session: true, hostOnly: true }]));
  assert.deepEqual([j[0].expires, j[0].includeSubdomains, j[1].expires, j[1].includeSubdomains, j[1].domain], [1900000000, true, 0, false, "www.youtube.com"]);
  assert.throws(() => m.parseCookies("hello"), /Không thấy cookie/);
});

test("toNetscape ↔ parseCookies giữ nguyên", () => {
  const c = m.parseCookies(netscape([[".facebook.com", "c_user", 1900000000], [".facebook.com", "xs", 1800000000]]));
  assert.deepEqual(m.parseCookies(m.toNetscape(c)), c);
});

test("inspectSite: FB cần đủ c_user + xs, hạn = sớm nhất; YouTube cần cookie youtube.com", () => {
  const fb = m.inspectSite(m.parseCookies(netscape([[".facebook.com", "c_user", 1900000000], [".facebook.com", "xs", 1800000000]])), "facebook");
  assert.deepEqual([fb.missing, fb.expiresAt], [[], 1800000000 * 1000]);
  assert.deepEqual(m.inspectSite(m.parseCookies(netscape([[".facebook.com", "c_user", 1900000000]])), "facebook").missing, ["xs"]);
  assert.equal(m.inspectSite(m.parseCookies(netscape([[".google.com", "SID", 1900000000]])), "youtube").missing.length, 1);
  assert.equal(m.inspectSite(m.parseCookies(netscape([[".youtube.com", "LOGIN_INFO", 1900000000]])), "youtube").missing.length, 0);
});

test("saveUploadedCookies: ghi file từng site quyền 600; hết hạn / thiếu → lỗi", () => {
  const text = netscape([[".facebook.com", "c_user", sec(NOW + 30 * DAY)], [".facebook.com", "xs", sec(NOW + 20 * DAY)], [".youtube.com", "SID", sec(NOW + 90 * DAY)], [".facebook.com", "old", sec(NOW - DAY)]]);
  const saved = m.saveUploadedCookies(text, NOW);
  assert.deepEqual(saved.map((s) => s.site), ["facebook", "youtube"]);
  assert.equal(fs.statSync(process.env.FB_COOKIES_FILE!).mode & 0o777, 0o600);
  const fbFile = fs.readFileSync(process.env.FB_COOKIES_FILE!, "utf-8");
  assert.match(fbFile, /c_user/);
  assert.doesNotMatch(fbFile, /\told\t|youtube/);
  assert.throws(() => m.saveUploadedCookies(netscape([[".facebook.com", "c_user", sec(NOW + DAY)]]), NOW), /thiếu cookie đăng nhập xs/);
  assert.throws(() => m.saveUploadedCookies(netscape([[".facebook.com", "c_user", sec(NOW - DAY)], [".facebook.com", "xs", sec(NOW - DAY)]]), NOW), /đã hết hạn/);
});

test("alertLevel + cookiesExpired theo ngày trong file", () => {
  assert.equal(m.alertLevel({ exists: false, loggedIn: false, expiresAt: null }, NOW), null);
  assert.equal(m.alertLevel({ exists: true, loggedIn: true, expiresAt: NOW + 10 * DAY }, NOW, 3), null);
  assert.equal(m.alertLevel({ exists: true, loggedIn: true, expiresAt: NOW + 2 * DAY }, NOW, 3), "soon");
  assert.equal(m.alertLevel({ exists: true, loggedIn: true, expiresAt: NOW - 1 }, NOW, 3), "expired");
  assert.equal(m.alertLevel({ exists: true, loggedIn: false, expiresAt: null }, NOW, 3), "expired");
  // file FB ghi ở test trên: xs hết hạn NOW+20 ngày
  assert.equal(m.cookiesExpired("facebook", NOW), false);
  assert.equal(m.cookiesExpired("facebook", NOW + 21 * DAY), true);
});

test("collectCookieAlerts: mỗi mức báo 1 lần / bản file", () => {
  const alerts = path.join(dir, "alerts.json");
  const later = NOW + 18 * DAY; // FB còn 2 ngày, YouTube còn 72 ngày
  const first = m.collectCookieAlerts(later, alerts);
  assert.equal(first.length, 1);
  assert.match(first[0], /Facebook sắp hết hạn/);
  assert.deepEqual(m.collectCookieAlerts(later, alerts), []);
  const after = m.collectCookieAlerts(NOW + 21 * DAY, alerts);
  assert.equal(after.length, 1);
  assert.match(after[0], /Facebook ĐÃ HẾT HẠN/);
  assert.match(after[0], /"🍪 Cookies FB\/YouTube"/);
});

test("collectCookieAlerts: recap-worker báo kèm tên máy + nút riêng", () => {
  const msgs = m.collectCookieAlerts(NOW + 18 * DAY, path.join(dir, "alerts-worker.json"), { button: "🍪 Cookies vps2-recap", prefix: "[vps2-recap]" });
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /^\[vps2-recap\] 🍪⚠️ Cookies Facebook/);
  assert.match(msgs[0], /"🍪 Cookies vps2-recap"/);
});

test("cookieFailureSite: chỉ link FB/YouTube + câu lỗi đăng nhập", () => {
  assert.equal(m.cookieFailureSite("https://www.youtube.com/watch?v=x", "ERROR: Sign in to confirm you’re not a bot"), "youtube");
  assert.equal(m.cookieFailureSite("https://youtu.be/x", "Trả lời: COOKIES_EXPIRED: youtube …"), "youtube");
  assert.equal(m.cookieFailureSite("https://www.facebook.com/reel/1", "This video is only available for registered users"), "facebook");
  assert.equal(m.cookieFailureSite("https://www.facebook.com/reel/1", "ffmpeg lỗi"), null);
  assert.equal(m.cookieFailureSite("https://www.tiktok.com/@a/video/1", "login required"), null);
  assert.equal(m.siteOfLink("https://fb.watch/abc"), "facebook");
});

test("videoUnavailableReason: video bị xoá / riêng tư → không phải lỗi cookies", () => {
  const yt = "https://www.youtube.com/watch?v=MzX73vBgjKY";
  // Câu trả lời thật: lần không cookie bị "Sign in to confirm", lần có cookie ra lỗi bị xoá.
  const answer =
    "Mình chưa làm được video recap vì không tải được video gốc. Lần đầu: Sign in to confirm you're not a bot. yt-dlp báo lỗi:\n" +
    "ERROR: [youtube] MzX73vBgjKY: Video unavailable. This video has been removed by the uploader\n- Người đăng đã xoá video này.";
  assert.match(m.videoUnavailableReason(answer) ?? "", /removed by the uploader/);
  assert.equal(m.cookieFailureSite(yt, answer), null);
  assert.equal(m.videoUnavailableReason("VIDEO_UNAVAILABLE: người đăng đã xoá video\nERROR: ..."), "người đăng đã xoá video");
  assert.ok(m.videoUnavailableReason("ERROR: [youtube] x: Video unavailable. This video is no longer available because the YouTube account associated with this video has been terminated."));
  assert.ok(m.videoUnavailableReason("ERROR: [youtube] x: Private video. Sign in if you've been granted access to this video"));
  // Chặn tạm theo phiên / cần đăng nhập → vẫn là lỗi cookies.
  assert.equal(m.videoUnavailableReason("ERROR: [youtube] x: Video unavailable. This content isn't available, try again later."), null);
  assert.equal(m.videoUnavailableReason("ERROR: Sign in to confirm you're not a bot"), null);
  assert.equal(m.cookieFailureSite(yt, "COOKIES_EXPIRED: youtube\nERROR: Sign in to confirm you're not a bot"), "youtube");
});
