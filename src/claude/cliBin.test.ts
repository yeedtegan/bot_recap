import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliSearchDirs, findCliBin } from "./cliBin";

test("cliSearchDirs/findCliBin: thấy lệnh trong nvm khi PATH không có (pm2/cron), bản Node mới trước", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "clibin-"));
  const mk = (ver: string) => {
    const dir = path.join(home, ".nvm", "versions", "node", ver, "bin");
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, "codex");
    fs.writeFileSync(f, "#!/bin/sh\n");
    fs.chmodSync(f, 0o755);
    return f;
  };
  mk("v9.1.0");
  const newest = mk("v24.22.2");
  mk("v24.3.0");
  const dirs = cliSearchDirs({ PATH: "/usr/bin:/bin" }, home, "/opt/node/bin/node");
  assert.ok(dirs.indexOf("/usr/bin") < dirs.indexOf("/opt/node/bin"), "PATH trước, rồi bin của Node đang chạy");
  assert.equal(findCliBin("codex", dirs.filter((d) => d.startsWith(home))), newest);
  assert.equal(findCliBin("khong-co-lenh-nay", dirs.filter((d) => d.startsWith(home))), null);
  // File không có quyền chạy → bỏ qua.
  const noexec = path.join(home, ".local", "bin");
  fs.mkdirSync(noexec, { recursive: true });
  fs.writeFileSync(path.join(noexec, "claude"), "x");
  assert.equal(findCliBin("claude", [noexec]), null);
});
