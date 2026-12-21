/**
 * Tìm đường dẫn lệnh CLI (claude, codex) mà KHÔNG cần đặt CLAUDE_CLI_BIN / CODEX_BIN.
 *
 * Bot chạy qua pm2/cron/systemd thường có PATH tối thiểu, không có thư mục bin của nvm — trong khi `npm i -g` (qua nvm)
 * cài lệnh vào ~/.nvm/versions/node/<bản>/bin (vd VPS: /root/.nvm/versions/node/v24.22.2/bin/codex). Thứ tự dò:
 *   1. PATH của tiến trình
 *   2. thư mục bin của Node đang chạy bot (process.execPath) — cùng chỗ `npm i -g` của bản Node đó
 *   3. /usr/local/bin, ~/.local/bin, ~/.npm-global/bin, /opt/homebrew/bin
 *   4. mọi ~/.nvm/versions/node/<bản>/bin (bản mới nhất trước)
 * Không thấy → trả lại đúng tên lệnh (spawn báo lỗi "không chạy được" như cũ).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** So sánh phiên bản dạng v24.22.2 (mới trước). */
function compareVersionDesc(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map(Number);
  const pb = b.replace(/^v/, "").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export function cliSearchDirs(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), execPath = process.execPath): string[] {
  const dirs = [
    ...(env.PATH ?? "").split(path.delimiter).filter(Boolean),
    path.dirname(execPath),
    "/usr/local/bin",
    path.join(home, ".local", "bin"),
    path.join(home, ".npm-global", "bin"),
    "/opt/homebrew/bin",
  ];
  const nvmRoot = path.join(env.NVM_DIR || path.join(home, ".nvm"), "versions", "node");
  try {
    for (const v of fs.readdirSync(nvmRoot).sort(compareVersionDesc)) dirs.push(path.join(nvmRoot, v, "bin"));
  } catch {
    /* không có nvm */
  }
  return [...new Set(dirs)];
}

/** Đường dẫn đầy đủ của lệnh `name`, null nếu không tìm thấy. */
export function findCliBin(name: string, dirs: string[] = cliSearchDirs()): string | null {
  for (const dir of dirs) {
    const file = path.join(dir, name);
    if (isExecutable(file)) return file;
  }
  return null;
}
