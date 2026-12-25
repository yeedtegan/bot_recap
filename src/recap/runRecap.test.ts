import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { liveTurns } from "../claude/cli";
import { mp4Complete, runRecap } from "./runRecap";

const hasFfmpeg = (() => {
  try {
    execFileSync("ffprobe", ["-version"], { stdio: "ignore" });
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "run-recap-"));

test("liveTurns: chỉ tính lượt có .pid còn sống và chưa có .code", () => {
  const dir = tmp();
  const turns = path.join(dir, ".turns");
  fs.mkdirSync(turns);
  assert.deepEqual(liveTurns(path.join(dir, "khong-co")), []);
  fs.writeFileSync(path.join(turns, "a1.pid"), `${process.pid} ${process.pid}`); // đang chạy
  fs.writeFileSync(path.join(turns, "a2.pid"), `${process.pid} ${process.pid}`);
  fs.writeFileSync(path.join(turns, "a2.code"), "0"); // đã xong
  fs.writeFileSync(path.join(turns, "a3.pid"), "999999999 999999999"); // chết
  assert.deepEqual(liveTurns(dir), ["a1"]);
});

test("mp4Complete: file ghi dở (thiếu moov) → false; mp4 trọn → true", { skip: !hasFfmpeg && "không có ffmpeg" }, () => {
  const dir = tmp();
  const good = path.join(dir, "good.mp4");
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", good]);
  assert.equal(mp4Complete(good), true);
  const half = path.join(dir, "half.mp4");
  // Ghi dở: mdat có, moov (ở cuối) chưa kịp ghi.
  const buf = fs.readFileSync(good);
  fs.writeFileSync(half, buf.subarray(0, Math.floor(buf.length / 3)));
  assert.equal(mp4Complete(half), false);
});

test("runRecap: đã có recap.mp4 trọn, không còn lượt chạy → trả luôn, không gọi Claude", { skip: !hasFfmpeg && "không có ffmpeg" }, async () => {
  const dir = tmp();
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=black:s=64x64:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(dir, "recap.mp4")]);
  const r = await runRecap({ link: "https://youtu.be/x", lang: "vi" } as never, { jobId: "t", workDir: dir });
  assert.equal(r.video, path.join(dir, "recap.mp4"));
  assert.equal(r.minutes, 0);
});
