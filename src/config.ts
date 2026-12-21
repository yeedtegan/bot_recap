/**
 * Cấu hình từ .env (nạp bằng `import "dotenv/config"` ở điểm vào: src/index.ts, scripts/recap-worker.ts).
 * Biến bắt buộc của bot (BOT_TOKEN, GROUP_CHAT_ID) chỉ kiểm khi khởi động bot (requireBotConfig) — worker / test không cần.
 */
import os from "node:os";
import path from "node:path";

const num = (v: string | undefined, def: number) => {
  const n = Number(v);
  return v !== undefined && v.trim() !== "" && Number.isFinite(n) ? n : def;
};

export const config = {
  botToken: (process.env.BOT_TOKEN ?? "").trim(),
  groupChatId: num(process.env.GROUP_CHAT_ID, 0),
  /** Nhóm thử (tuỳ chọn) — bot cũng nhận lệnh ở nhóm này. */
  groupChatIdTest: num(process.env.GROUP_CHAT_ID_TEST, 0),
  admins: (process.env.ADMINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),

  /** Server phát link video recap (không xác thực — tên file khó đoán). */
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? "").trim(),
  fileServerPort: num(process.env.FILE_SERVER_PORT, 8788),
  serveDir: path.resolve(process.env.SERVE_DIR ?? "./storage/serve"),

  /** API cho recap-worker (bot điều phối recap). Chỉ mở khi có DIST_TOKEN ≥ 16 ký tự. */
  distHost: process.env.DIST_HOST ?? "127.0.0.1",
  distPort: num(process.env.DIST_PORT, 8791),
  distToken: (process.env.DIST_TOKEN ?? "").trim(),

  /** Claude Code CLI. */
  claudeCliBin: (process.env.CLAUDE_CLI_BIN ?? "").trim(),
  claudeCliModel: process.env.CLAUDE_CLI_MODEL ?? "opus",
  claudeCliEffort: process.env.CLAUDE_CLI_EFFORT ?? "medium",
  claudeCliMaxOutputTokens: num(process.env.CLAUDE_CLI_MAX_OUTPUT_TOKENS, 64000),
};

/** Kiểm biến bắt buộc của bot Telegram — thiếu → ném lỗi rõ ràng. */
export function requireBotConfig(): void {
  const missing = [!config.botToken && "BOT_TOKEN", !config.groupChatId && "GROUP_CHAT_ID"].filter(Boolean);
  if (missing.length) throw new Error(`Thiếu ${missing.join(", ")} trong .env (xem .env.example).`);
}

export function isAdmin(userId: number): boolean {
  return config.admins.includes(String(userId));
}

export function isAllowedGroup(chatId: number): boolean {
  return chatId === config.groupChatId || (config.groupChatIdTest !== 0 && chatId === config.groupChatIdTest);
}

/**
 * Thêm ~/.local/bin vào PATH (deploy/setup-vps.sh cài yt-dlp, edge-tts bằng pipx vào đó). pm2 / systemd thường chạy với PATH
 * không có thư mục này → worker báo "missing:yt-dlp", skill không tải được video. Gọi ở điểm vào (bot, recap-worker).
 */
export function ensureUserBinOnPath(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): void {
  const dir = path.join(home, ".local", "bin");
  const parts = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (!parts.includes(dir)) env.PATH = [dir, ...parts].join(path.delimiter);
}
