import assert from "node:assert/strict";
import { test } from "node:test";
import { extractLinks, formatLookup, lookupReply } from "./lookupReply";
import type { RecapLookup } from "../dist/recapCoordinator";

test("extractLinks: nhiều link, bỏ dấu câu cuối, bỏ trùng", () => {
  assert.deepEqual(extractLinks("xem https://youtu.be/abc, và\nhttps://www.youtube.com/watch?v=x&list=y. https://youtu.be/abc"), [
    "https://youtu.be/abc",
    "https://www.youtube.com/watch?v=x&list=y",
  ]);
  assert.deepEqual(extractLinks("không có link"), []);
});

test("formatLookup: xong → link recap; đang làm / máy tải / chờ; lỗi; chưa có", () => {
  const base: RecapLookup = { found: true, link: "https://youtu.be/a", key: "yt:a", title: "Mật Danh", partIndex: 2, partCount: 5, row: 12, episode: "Tập 6-10" };
  assert.equal(formatLookup({ ...base, status: "done", recapUrl: "http://x/r.mp4" }), "🎬 Mật Danh phần 2/5 [Tập 6-10] — dòng 12\n   ✅ http://x/r.mp4");
  assert.match(formatLookup({ ...base, status: "queued", task: "leased" }), /⏳ Chưa xong — worker đang recap/);
  assert.match(formatLookup({ ...base, status: "queued", task: "pending" }), /chờ worker nhận/);
  assert.match(formatLookup({ ...base, status: "queued", fetch: "waiting" }), /máy tải đang tải video gốc/);
  assert.match(
    formatLookup({ ...base, status: "queued", fetch: "idle", fetchRetryAt: "2026-12-23T07:40:00Z", fetchFailures: 2, fetchError: "ERROR: Sign in to confirm you’re not a bot" }),
    /máy tải lỗi 2 lần \(YouTube chặn máy tải — cần cookie\), nhờ tải lại lúc 14:40/,
  );
  assert.match(formatLookup({ ...base, status: "failed", error: "bad_output: thiếu recap.mp4" }), /❌ Recap lỗi: bad_output: thiếu recap.mp4\n {3}\(khởi động lại/);
  assert.match(formatLookup({ found: false, link: "https://youtu.be/z", key: "yt:z" }), /❓ https:\/\/youtu\.be\/z\n {3}Chưa có trong danh sách/);
  assert.match(formatLookup({ found: true, link: "l", key: "k", title: "Phim 1 link", partIndex: 1, partCount: 1, status: "done", recapUrl: "u" }), /^🎬 Phim 1 link\n/);
});

test("formatLookup: lỗi video gốc không còn / lỗi mạng / chưa có theo sheet", () => {
  const base: RecapLookup = { found: true, link: "l", key: "k", title: "Phim", partIndex: 1, partCount: 1, row: 86, status: "failed" };
  const gone = formatLookup({ ...base, error: "unavailable: video gốc không còn tải được (máy tải): Private video" });
  assert.match(gone, /Video gốc đã bị xoá \/ riêng tư/);
  assert.doesNotMatch(gone, /khởi động lại/);
  const net = formatLookup({ ...base, error: "transient: claude -p lỗi (mã 1): API Error: Can't reach the API server (EAI_AGAIN)" });
  assert.match(net, /❌ Recap lỗi do mạng \(mất kết nối tạm thời\)\.\n {3}\(khởi động lại/);
  assert.doesNotMatch(net, /EAI_AGAIN/);
  const nf = { found: false, link: "https://youtu.be/z", key: "yt:z" };
  assert.match(formatLookup(nf, null), /Link không có trên sheet recap/);
  assert.match(formatLookup(nf, 120), /^🕓 https:\/\/youtu\.be\/z\n {3}Có trên sheet ở dòng 120 nhưng bot chưa đọc tới/);
});

test("lookupReply: link không có trong sổ → đọc sheet 1 lần; không cần thì không đọc; đọc lỗi → báo chung", async () => {
  const sheet = [{ key: "yt:b", link: "https://youtu.be/b", title: "B", partIndex: 1, partCount: 1, note: "", row: 40 }];
  let reads = 0;
  const readSheet = async () => (reads++, sheet);
  const lookup = (l: string): RecapLookup =>
    l.endsWith("/a") ? { found: true, link: l, key: "yt:a", title: "A", partIndex: 1, partCount: 1, status: "done", recapUrl: "u" } : { found: false, link: l, key: `yt:${l.slice(-1)}` };
  const out = await lookupReply("https://youtu.be/a https://youtu.be/b https://youtu.be/c", lookup, readSheet);
  assert.equal(reads, 1);
  assert.match(out, /dòng 40 nhưng bot chưa đọc tới/);
  assert.match(out, /youtu\.be\/c\n {3}Link không có trên sheet/);
  await lookupReply("https://youtu.be/a", lookup, readSheet);
  assert.equal(reads, 1);
  const failed = await lookupReply("https://youtu.be/c", lookup, async () => Promise.reject(new Error("403")));
  assert.match(failed, /Chưa có trong danh sách recap/);
});

test("lookupReply: tra từng link theo thứ tự, không có link → hướng dẫn, quá nhiều → cắt", async () => {
  const seen: string[] = [];
  const out = await lookupReply("https://youtu.be/a https://youtu.be/b", (l) => {
    seen.push(l);
    return { found: false, link: l, key: l };
  });
  assert.deepEqual(seen, ["https://youtu.be/a", "https://youtu.be/b"]);
  assert.equal(out.split("❓").length - 1, 2);
  assert.match(await lookupReply("xin chào", () => ({ found: false, link: "", key: "" })), /Gửi link video gốc/);
  const many = Array.from({ length: 35 }, (_, i) => `https://youtu.be/v${i}`).join(" ");
  assert.match(await lookupReply(many, (l) => ({ found: false, link: l, key: l })), /Chỉ tra 30 link đầu/);
});
