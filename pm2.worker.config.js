/**
 * PM2 — recap-worker (máy phụ nhận việc recap từ bot điều phối).
 *
 *   pm2 start pm2.worker.config.js
 *   pm2 restart pm2.worker.config.js --update-env   # sau khi sửa env bên dưới / code / skill
 *   pm2 logs recap-worker
 *   pm2 save && pm2 startup                         # tự chạy lại khi khởi động máy
 *
 * - Bot điều phối dùng file riêng: pm2.bot.config.js.
 * - Env của worker ở khối WORKER_ENV dưới đây (ưu tiên hơn .env — dotenv không ghi đè biến đã có).
 *   File này chứa token: KHÔNG commit sau khi điền (hoặc để trống ở đây và đặt trong .env / biến môi trường của shell).
 * - Chạy bằng `node --import tsx` (1 tiến trình, không cần build), không watch.
 * - treekill: false — lượt `claude -p` chạy tách tiến trình (src/claude/cli.ts), restart không được giết theo.
 */

/** Env cần cho recap-worker (máy phụ). Giá trị trống = lấy từ biến môi trường / .env của máy. */
const WORKER_ENV = {
  // Bot điều phối recap, vd http://<ip-tailscale-bot-recap>:8791 (HTTP chỉ cho mạng riêng / Tailscale)
  DIST_COORDINATOR_URL: process.env.DIST_COORDINATOR_URL || "",
  // Giống DIST_TOKEN của bot điều phối (≥ 16 ký tự)
  DIST_TOKEN: process.env.DIST_TOKEN || "",
  // Kho tài khoản Claude chung (bot cũ generate_video, vd http://<ip-tailscale-bot-cu>:8790) — trống thì dùng tài khoản `claude` đăng nhập sẵn trên máy
  CLAUDE_BROKER_URL: process.env.CLAUDE_BROKER_URL || "",
  CLAUDE_BROKER_TOKEN: process.env.CLAUDE_BROKER_TOKEN || "",
  // Tên worker (mặc định <hostname>-recap); nhiều luồng thêm đuôi -2, -3...
  RECAP_WORKER_ID: process.env.RECAP_WORKER_ID || "",
  // Thư mục làm việc — mỗi việc 1 thư mục con, xoá khi xong
  RECAP_WORKER_DIR: process.env.RECAP_WORKER_DIR || "./storage/recap-worker",
  // Số phim recap cùng lúc trên máy này (1–8)
  RECAP_WORKER_LANES: process.env.RECAP_WORKER_LANES || "1",
  // HTTP proxy cho API điều phối (tuỳ chọn)
  DIST_WORKER_PROXY: process.env.DIST_WORKER_PROXY || "",
  // Bot Telegram RIÊNG của máy này (tạo qua @BotFather, mỗi worker 1 bot) — admin gửi file cookies FB/YouTube cho máy này.
  // Trống = không chạy bot cookies (cookies chép tay vào ~/.config/ hoặc qua deploy.sh --yt-cookies/--fb-cookies).
  RECAP_WORKER_BOT_TOKEN: process.env.RECAP_WORKER_BOT_TOKEN || "",
  // Nhóm nhận lệnh + báo hạn cookies (tuỳ chọn, vd -100123...). Trống = chỉ chat riêng với admin.
  RECAP_WORKER_BOT_CHAT_ID: process.env.RECAP_WORKER_BOT_CHAT_ID || "",
  // Id Telegram admin được gửi cookies (phân tách bằng dấu phẩy)
  ADMINS: process.env.ADMINS || "",
  // Tối đa 3 giờ / 1 phim
  RECAP_TIMEOUT_MS: process.env.RECAP_TIMEOUT_MS || "10800000",
  // Tuỳ chọn: đường dẫn claude CLI (mặc định tự dò), model, effort
  // CLAUDE_CLI_BIN: "/root/.nvm/versions/node/v22/bin/claude",
  // CLAUDE_CLI_MODEL: "opus",
  // CLAUDE_CLI_EFFORT: "medium",
};

// Bỏ biến trống để code dùng mặc định của nó (vd RECAP_WORKER_ID = <hostname>-recap).
const clean = (env) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));

module.exports = {
  apps: [
    {
      name: "recap-worker",
      script: "scripts/recap-worker.ts",
      cwd: __dirname,
      interpreter: "node",
      interpreter_args: "--import tsx",
      watch: false,
      autorestart: true,
      treekill: false,
      restart_delay: 5000,
      max_restarts: 50,
      // SIGTERM lần 1 = làm nốt phim rồi thoát (đang đợi cookies → trả việc ngay); quá hạn pm2 SIGKILL, bot điều phối tự thu hồi lease.
      kill_timeout: 30000,
      time: true,
      merge_logs: true,
      env: { NODE_ENV: "production", ...clean(WORKER_ENV) },
    },
  ],
};
