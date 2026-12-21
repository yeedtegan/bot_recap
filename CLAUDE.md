# CLAUDE.md

Bot Telegram recap phim FilmFever (tách từ `generate_video`). Xem README.md cho chức năng và cấu trúc.

## Quy tắc
- Trả lời bằng tiếng Việt. Comment / tài liệu trong code bằng tiếng Việt.
- Đọc file liên quan trước khi sửa; sửa gốc lỗi; chỉ sửa file cần thiết; chạy test sau khi sửa; báo danh sách file đã sửa.
- Không xoá `storage/` (hàng đợi, sổ recap-sheet, video), không commit `.env`, cookies, token.
- Không push / deploy khi chưa được đồng ý.
- Câu thương hiệu FilmFever và cách viết kịch bản nằm trong `skills/*/references/` — sửa prompt/skill ở đó, không hard-code trong bot.

## Lệnh
```bash
npm run dev                 # bot
npm run recap-worker        # máy phụ nhận việc recap
npm run typecheck
npm test                    # hoặc 1 file: npx tsx --test src/dist/recapCoordinator.test.ts
```

## Lưu ý
- Gọi Claude: `src/claude/cli.ts` — lượt `claude -p` chạy tách tiến trình (`<workDir>/.turns/`), restart bot không giết lượt đang chạy.
  Tài khoản: bot điều phối recap tự chia cho worker (`src/claude/brokerServer.ts`, token `CLAUDE_CLI_OAUTH_TOKENS`, giao thức `/dist/claude/*` giống bot cũ — không mượn kho bot cũ).
- Giao thức worker (`src/dist/api.ts`) giữ giống `generate_video/src/distributed/coordinatorApi.ts`.
- Phải khởi động lại bot / worker để nhận thay đổi code hoặc skill.
