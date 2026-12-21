/**
 * PM2 — bot điều phối recap (máy chính: bot Telegram, API cho recap-worker, Google Sheet, phát link video).
 *
 *   pm2 start pm2.bot.config.js
 *   pm2 restart pm2.bot.config.js          # sau khi sửa code / skill / .env
 *   pm2 logs bot_recap
 *   pm2 save && pm2 startup                # tự chạy lại khi khởi động máy
 *
 * - Cấu hình lấy từ .env (xem .env.example) như `npm run dev`.
 * - Recap-worker (máy phụ) dùng file riêng: pm2.worker.config.js.
 * - Chạy bằng `node --import tsx` (1 tiến trình, không cần build), không watch.
 * - treekill: false — lượt `claude -p` chạy tách tiến trình (src/claude/cli.ts), restart không được giết theo.
 */
module.exports = {
  apps: [
    {
      name: "bot_recap",
      script: "src/index.ts",
      cwd: __dirname,
      interpreter: "node",
      interpreter_args: "--import tsx",
      watch: false,
      autorestart: true,
      treekill: false,
      restart_delay: 5000,
      max_restarts: 50,
      kill_timeout: 10000,
      time: true,
      merge_logs: true,
      env: { NODE_ENV: "production" },
    },
  ],
};
