import assert from "node:assert/strict";
import test from "node:test";
import { buildRecapPrompt, formatRecapMessage, parseRecapInput } from "./recapQueue";

test("parseRecapInput: dòng 1 link, dòng sau là yêu cầu thêm", () => {
  assert.deepEqual(parseRecapInput("  https://www.youtube.com/watch?v=P9-9osFDpnI \n dưới 3 phút\n\nnhạc giục giã "), {
    link: "https://www.youtube.com/watch?v=P9-9osFDpnI",
    extra: "dưới 3 phút nhạc giục giã",
  });
  assert.deepEqual(parseRecapInput("https://www.facebook.com/reel/123"), { link: "https://www.facebook.com/reel/123", extra: "" });
});

test("parseRecapInput: dòng 1 không phải link → lỗi", () => {
  assert.throws(() => parseRecapInput("recap phim này https://youtu.be/x"), /Dòng 1 phải là link/);
  assert.throws(() => parseRecapInput(""), /Dòng 1 phải là link/);
});

test("buildRecapPrompt: trỏ tới SKILL.md, ghi video đúng chỗ, không hỏi lại", () => {
  const p = buildRecapPrompt({ link: "https://youtu.be/abc", extra: "dưới 3 phút", lang: "vi" }, "/w/job1", "/skills/recap-phim");
  assert.match(p, /recap phim TIẾNG VIỆT cho link: https:\/\/youtu\.be\/abc/);
  assert.match(p, /Yêu cầu thêm của người dùng: dưới 3 phút/);
  assert.match(p, /\/skills\/recap-phim\/SKILL\.md/);
  assert.match(p, /\/w\/job1\/recap\.mp4/);
  assert.match(p, /KHÔNG hỏi lại/);
  const en = buildRecapPrompt({ link: "https://youtu.be/abc", extra: "", lang: "en" }, "/w", "/skills/recap-reel-en");
  assert.match(en, /recap phim TIẾNG ANH/);
  assert.match(en, /\/skills\/recap-reel-en\/SKILL\.md/);
  assert.doesNotMatch(en, /Yêu cầu thêm/);
});

test("formatRecapMessage: link + chi phí + trả lời", () => {
  const m = formatRecapMessage({ label: "Recap phim (vi)", url: "http://x/recap.mp4", answer: "Phim A — 4:20", costUsd: 1.2548, minutes: 19 });
  assert.match(m, /19 phút · ≈ \$1\.25 quy đổi API/);
  assert.match(m, /🔗 http:\/\/x\/recap\.mp4/);
  assert.match(m, /Phim A — 4:20/);
  assert.equal(formatRecapMessage({ label: "Recap phim (en)", url: "u", answer: "", minutes: 0 }), "✅ Recap phim (en) xong\n🔗 u");
});

