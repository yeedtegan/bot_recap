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
  - API tra link: `GET /dist/recap?link=<link video gốc>` (header `Authorization: Bearer <RECAP_API_TOKEN hoặc DIST_TOKEN>`)
    trả `{found, status, recapUrl, title, episode, …}`. `status`: `queued` (chưa xong; `task` = `pending` chờ worker /
    `leased` đang recap), `done` (có `recapUrl`), `failed` (có `error`). Link chưa có trong sổ → 404. Mọi dạng link YouTube
    của cùng video (youtu.be, `watch?v=`, `shorts/`, có `&t=`…) đều ra cùng kết quả.
  - Tra nhiều link một lần: `POST /dist/recap/lookup` với body `{"links": ["…", "…"]}` (tối đa 500) → `{"results": [...]}`
    cùng thứ tự; mỗi mục giống kết quả tra 1 link (chưa có trong sổ → `found: false`; link sai → `error`).

## Tài khoản Claude

Bot điều phối recap **tự chia tài khoản Claude** cho các recap-worker, không dùng kho của bot cũ:
- Khai token trong `.env` của máy bot: `CLAUDE_CLI_OAUTH_TOKENS=tok1,tok2,...` (mỗi tài khoản 1 token, tạo bằng `claude setup-token`). Sửa `.env` là có hiệu lực, không cần khởi động lại.
- Worker tự mượn qua API của bot (`/dist/claude/*`, cùng `DIST_COORDINATOR_URL` + `DIST_TOKEN`), không cần cấu hình gì thêm. Mỗi lượt recap mượn 1 tài khoản, ưu tiên tài khoản đang rảnh và còn nhiều lượt nhất. Tài khoản hết lượt thì mọi worker cùng bỏ qua tới giờ đặt lại.
- Chính bot (nút recap) cũng mượn từ kho này. Nút 📋 hiện từng tài khoản: đã dùng bao nhiêu %, đang cho máy nào mượn.

Kho chưa có token hoặc worker không với tới bot thì máy đó dùng `CLAUDE_CLI_OAUTH_TOKENS` của chính nó, không có nữa thì dùng tài khoản `claude` đăng nhập sẵn.

## Cài đặt

```bash
npm install
cp .env.example .env            # điền BOT_TOKEN (bot RIÊNG), GROUP_CHAT_ID, ADMINS, PUBLIC_BASE_URL, DIST_TOKEN, CLAUDE_CLI_OAUTH_TOKENS
bash deploy/setup-vps.sh        # ffmpeg, tesseract, yt-dlp, edge-tts, sharp cho skill… (Ubuntu/Debian)
npm run dev                     # chạy bot (tsx watch)
npm run build && npm start      # bản build
```

Lên VPS từ máy này: `bash deploy/deploy.sh root@<ip> [--yt-cookies f] [--fb-cookies f]`. Lệnh này rsync repo và chạy `setup-vps.sh`.

**Máy recap-worker:** cài như trên. Trong `.env` đặt `DIST_COORDINATOR_URL`, `DIST_TOKEN` (giống bot recap); tài khoản Claude tự mượn từ bot. Chạy bằng `npm run recap-worker`, hoặc bằng pm2: `pm2 start pm2.worker.config.js` (env của worker nằm trong file này). Bot điều phối: `pm2 start pm2.bot.config.js` (đọc `.env`).

Mỗi máy worker dùng file cookies riêng (`~/.config/fb-cookies.txt`, `~/.config/yt-cookies.txt` trên máy đó). Đặt `RECAP_WORKER_BOT_TOKEN` (mỗi máy 1 bot riêng tạo bằng @BotFather) và `ADMINS` thì worker chạy thêm một bot Telegram có nút **🍪 Cookies `<workerId>`** để admin gửi file cookies cho máy đó. Cookies hết phiên thì worker giữ việc, báo admin qua bot này rồi đợi; nhận file mới thì chạy lại recap. Worker bị dừng khi đang đợi thì trả việc về hàng đợi cho máy khác.

## Cấu trúc

| Thư mục | Nội dung |
|---|---|
| `src/index.ts`, `src/bot.ts` | khởi động, nút và hội thoại Telegram |
| `src/recap/` | `runRecap.ts` (1 lần recap), `recapQueue.ts` (hàng đợi nút recap), `sheet.ts` (đọc Google Sheet) |
| `src/dist/` | bot điều phối recap: `api.ts` (HTTP cho worker), `taskStore.ts`, `recapCoordinator.ts` (sheet → việc → link vào nhóm), `recapWorker.ts` |
| `src/claude/` | `cli.ts` (chạy `claude -p` tách tiến trình, chọn tài khoản), `broker.ts` (mượn tài khoản từ kho), `brokerServer.ts` (kho tài khoản của bot điều phối) |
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
