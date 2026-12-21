# bot_recap — bot Telegram recap phim FilmFever

Tách từ repo `generate_video`: chỉ phần recap phim. Claude Code CLI (`claude -p`) làm theo skill recap: tải video, lấy lời thoại, viết kịch bản, đọc lời, nhạc nền, dựng video dọc 9:16. Bot gửi link video recap vào nhóm.

## Chức năng

- **🎬 Recap phim (vi) / (en)**: gửi link phim (dòng 1) và yêu cầu thêm (dòng 2, tuỳ chọn). Bot xếp hàng, recap ngay trên máy bot rồi gửi link.
  - vi: skill `recap-phim`, giọng Ngọc Huyền.
  - en: skill `recap-reel-en`, giọng Christopher.
- **🍪 Cookies FB/YouTube**: admin gửi file cookies cho yt-dlp. Recap đang chờ cookies sẽ chạy tiếp. Bot báo khi cookies sắp hết hạn.
- **📋 Trạng thái recap**: hàng đợi, danh sách theo Google Sheet, recap-worker, kho tài khoản Claude.
- **Recap theo Google Sheet** (`RECAP_SHEET_URL`):
  - Bot đọc trang "film recap" mỗi lần tối đa 10 link mới. Worker nhận hết việc thì đọc tiếp; hết link mới thì 10 phút đọc lại một lần.
  - Bot giao việc cho **recap-worker** (máy phụ). Xong thì gửi vào nhóm: `🎬 Phim <tên> phần <k>: <link>` (phim chỉ có 1 link thì không ghi phần).
  - Sổ `storage/recap-sheet/state.json` giữ các link đã xử lý, nên không recap lại.

## Tài khoản Claude

Bot mượn tài khoản từ **kho chung của bot cũ** (`generate_video`, bot điều phối, endpoint `/dist/claude/*`) giống các bot khác. Cần đặt:
- `CLAUDE_BROKER_URL`: bằng `DIST_COORDINATOR_URL` bên bot cũ.
- `CLAUDE_BROKER_TOKEN`: bằng `DIST_TOKEN` bên bot cũ.

Nếu kho không với tới được, bot dùng `CLAUDE_CLI_OAUTH_TOKENS`. Không có token thì dùng tài khoản `claude` đăng nhập sẵn trên máy.

## Cài đặt

```bash
npm install
cp .env.example .env            # điền BOT_TOKEN (bot RIÊNG), GROUP_CHAT_ID, ADMINS, PUBLIC_BASE_URL, CLAUDE_BROKER_*
bash deploy/setup-vps.sh        # ffmpeg, tesseract, yt-dlp, edge-tts, sharp cho skill… (Ubuntu/Debian)
npm run dev                     # chạy bot (tsx watch)
npm run build && npm start      # bản build
```

Lên VPS từ máy này: `bash deploy/deploy.sh root@<ip> [--yt-cookies f] [--fb-cookies f]`. Lệnh này rsync repo và chạy `setup-vps.sh`.

**Máy recap-worker:** cài như trên. Trong `.env` đặt `DIST_COORDINATOR_URL`, `DIST_TOKEN` (giống bot recap) và `CLAUDE_BROKER_*`. Chạy bằng `npm run recap-worker`, hoặc bằng pm2: `pm2 start pm2.worker.config.js` (env của worker nằm trong file này). Bot điều phối: `pm2 start pm2.bot.config.js` (đọc `.env`).

Mỗi máy worker dùng file cookies riêng (`~/.config/fb-cookies.txt`, `~/.config/yt-cookies.txt` trên máy đó). Đặt `RECAP_WORKER_BOT_TOKEN` (mỗi máy 1 bot riêng tạo bằng @BotFather) và `ADMINS` thì worker chạy thêm một bot Telegram có nút **🍪 Cookies `<workerId>`** để admin gửi file cookies cho máy đó. Cookies hết phiên thì worker giữ việc, báo admin qua bot này rồi đợi; nhận file mới thì chạy lại recap. Worker bị dừng khi đang đợi thì trả việc về hàng đợi cho máy khác.

## Cấu trúc

| Thư mục | Nội dung |
|---|---|
| `src/index.ts`, `src/bot.ts` | khởi động, nút và hội thoại Telegram |
| `src/recap/` | `runRecap.ts` (1 lần recap), `recapQueue.ts` (hàng đợi nút recap), `sheet.ts` (đọc Google Sheet) |
| `src/dist/` | bot điều phối recap: `api.ts` (HTTP cho worker), `taskStore.ts`, `recapCoordinator.ts` (sheet → việc → link vào nhóm), `recapWorker.ts` |
| `src/claude/` | `cli.ts` (chạy `claude -p` tách tiến trình, chọn tài khoản), `broker.ts` (kho chung của bot cũ) |
| `src/cookies/` | cookies Facebook / YouTube cho yt-dlp |
| `src/files/` | server phát link video |
| `skills/` | skill `recap-phim`, `recap-reel-en` (SKILL.md, references, scripts, nhạc) |
| `deploy/` | `deploy.sh`, `setup-vps.sh`, `run-recap.sh` (chạy tay ngoài bot, có ghi chi phí) |

## Lệnh

```bash
npm run typecheck
npm test                        # node:test (tsx --test 'src/**/*.test.ts')
```

Phải khởi động lại bot / worker để nhận code hoặc skill mới.
