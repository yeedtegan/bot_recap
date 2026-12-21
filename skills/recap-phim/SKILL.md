---
name: recap-phim
description: Tóm tắt, review và dựng video recap phim (dọc 9:16, lời dẫn tiếng Việt giọng Ngọc Huyền, phụ đề, nhạc nền) từ một link video (Facebook reel, YouTube…) hoặc file video có phụ đề in sẵn. Dùng khi người dùng gửi link phim và muốn "recap", "tóm tắt", "review", "làm video recap/review phim".
---

# Recap phim → tóm tắt, review, video recap

Quy trình đã dùng cho phim "Xuyên không 2000 năm cứu Tần Thủy Hoàng". Trả lời người dùng bằng tiếng Việt.
`SK` = thư mục skill này (`~/.claude/skills/recap-phim`). Làm việc trong scratchpad của phiên, video
thành phẩm để ở `~/Downloads`.

## 0. Chuẩn bị (lần đầu)

```bash
which yt-dlp ffmpeg || brew install yt-dlp ffmpeg
[ -d "$SK/node_modules/sharp" ] || (cd "$SK" && npm install)
```

`subs.sh` tự biên dịch `scripts/ocr` (Swift, macOS Vision) lần đầu chạy.
Linux (VPS): không dùng brew — các công cụ đã cài bằng `setup-vps.sh` (apt: ffmpeg, tesseract + vie, fonts; pipx: edge-tts,
yt-dlp; npm: sharp). `subs.sh` tự đổi sang tesseract (OCR kém macOS Vision hơn: đọc kỹ `subs.txt`, đoán theo ngữ cảnh).

## 1. Tải video và đọc thông tin

```bash
bash "$SK/scripts/download.sh" "<link>" [thư mục=~/Downloads]   # in INFO tên | trang | độ dài; dòng cuối = đường dẫn reel-<id>.mp4
```

Facebook, YouTube (cả Shorts), TikTok… Link có `&list=` chỉ tải đúng video đó. Script tải KHÔNG cookie trước; bị chặn
(video riêng tư / YouTube chặn IP VPS) mới tự tải lại bằng file cookie (`YTDLP_COOKIES`, `~/.config/yt-cookies.txt`, `~/.config/fb-cookies.txt` — xem đầu `download.sh`);
trên Mac có thể `YTDLP_BROWSER=chrome` (hỏi người dùng trước).

## 2. Lấy lời thoại (phụ đề in trên hình)

Xem một khung hình để biết phụ đề nằm đâu:
`ffmpeg -v error -ss 300 -i video.mp4 -frames:v 1 -vf scale=960:-1 probe.jpg` rồi Read ảnh.

```bash
bash "$SK/scripts/subs.sh" video.mp4 <workdir>            # phụ đề ở đáy (mặc định)
bash "$SK/scripts/subs.sh" video.mp4 <workdir> 2 "iw*0.8:ih*0.14:iw*0.1:ih*0.70"   # vị trí khác
```

Đọc `<workdir>/subs.txt` (mm:ss + câu). OCR có lỗi lẻ tẻ: đoán theo ngữ cảnh, bỏ dòng rác.
Không có phụ đề in sẵn: chỉ dựa vào khung hình (xem nhiều ảnh) và nói rõ hạn chế; không bịa.

## 3. Tóm tắt và review (nếu được hỏi)

- Tên phim, trang đăng, độ dài. Tóm tắt: bối cảnh, diễn biến theo mạch, điểm dừng của video.
- Review: điểm mạnh, điểm yếu, điểm /10, hợp với ai.
- Ghi chú: video đăng lại của bên thứ ba thì bản quyền thuộc hãng gốc.

## 4. Kịch bản

Đọc `references/viet-kich-ban.md` rồi viết `<workdir>/script.json`: tự xác định tên phim + số tập, tự chọn độ dài recap
(số đoạn theo độ dài), có bộ câu nhận diện FilmFever (mở đầu / giữa / kết — references). Chỉ kể điều có trong phim.

## 5. Dựng video

```bash
node "$SK/scripts/build.cjs" --script <workdir>/script.json --src ~/Downloads/<ten>.mp4 \
  --out ~/Downloads/recap-<ten>.mp4 --title "DÒNG TIÊU ĐỀ 1|DÒNG 2" --work <workdir>/build
```

- Giọng: mặc định máy chủ TTS `http://207.148.72.198:8000/tts` (POST `{"text","voice":"Ngọc Huyền"}` →
  wav), khoảng 2–8 giây mỗi lượt. Kịch bản dài thì chạy nền (`run_in_background`), ~5–10 phút.
  Kiểm tra trước: `curl -s -m 30 -X POST http://207.148.72.198:8000/tts -H "Content-Type: application/json" -d '{"text":"Thử.","voice":"Ngọc Huyền"}' -o /dev/null -w "%{http_code}\n"`.
  Không vào được (cổng 8000 bị tường lửa chặn): dùng đường hầm
  `ssh -f -N -L 18000:127.0.0.1:8000 207.148.72.198` rồi `TTS_URL=http://127.0.0.1:18000`;
  xong thì `pkill -f "18000:127.0.0.1:8000"`. Không tự sửa tường lửa máy chủ.
- Dự phòng: `TTS_URL=linh` (giọng Linh của macOS, máy, kém tự nhiên hơn; trên Linux tự dùng giọng Microsoft
  `vi-VN-HoaiMyNeural` qua edge-tts). Báo người dùng khi dùng.
- Tuỳ chỉnh: `TTS_SPEED` (1.15), `MUSIC_VOLUME` (0.24), `SOURCE_VOLUME` (mặc định 0: bỏ hẳn tiếng gốc, vì lời thoại gốc lẫn với lời dẫn; chỉ đặt 0.05–0.1 khi người dùng muốn nghe tiếng nền phim),
  `--music none|file.mp3`, `--crop x,y,w,h` (phần khung hình giữ lại, mặc định bỏ dải phụ đề gốc ở đáy
  và hai mép), `--only N` để dựng lại một đoạn.
- Bố cục: nền là chính cảnh đó làm mờ, tiêu đề vàng phía trên, cảnh phim ở giữa, phụ đề lời dẫn bên dưới.
  Âm lượng cuối chuẩn hoá -14 LUFS.

## 6. Kiểm tra trước khi giao

```bash
bash "$SK/scripts/sheet.sh" <workdir>/build      # Read sheet.jpg: cảnh có khớp lời kể không
ffmpeg -i out.mp4 -af ebur128 -f null - 2>&1 | grep -A1 Integrated | tail -1   # ≈ -14 LUFS
```

Cảnh lệch hoặc cần sửa lời: sửa `script.json` rồi chạy lại đúng lệnh dựng. Giọng đọc được lưu đệm theo
nội dung, nên chỉ những đoạn đổi lời mới gọi lại TTS.
Không nghe được âm thanh: nói rõ là chưa nghe, nhờ người dùng nghe thử.

**Dọn (bắt buộc, sau khi kiểm tra đạt):** kết quả cuối CHỈ còn file video recap. Xoá phim gốc đã tải (`reel-<id>.mp4` / file
tải từ link, trong `~/Downloads` hoặc thư mục làm việc) và TOÀN BỘ file trung gian: âm thanh tách ra, khung hình, `subs.txt`,
`ocr.tsv`, kịch bản, thư mục `build/`, venv tạm… Video recap nằm trong thư mục làm việc thì xoá mọi thứ khác quanh nó.
```bash
rm -f "<đường dẫn phim gốc>"; rm -rf "<thư mục làm việc>"    # video recap ở ~/Downloads (mặc định)
find "<thư mục làm việc>" -mindepth 1 ! -path "<video recap>" -delete   # video recap nằm trong thư mục làm việc
```
Cần sửa / dựng lại sau đó → làm lại từ đầu (tải lại phim bằng `download.sh`). Báo người dùng là đã dọn.

## 7. Giao cho người dùng

- Đường dẫn file, độ dài, giọng, nhạc. `open` file để người dùng xem.
- Nhạc mặc định "Interloper" (Kevin MacLeod, CC BY 4.0): nhắc ghi nguồn khi đăng:
  `Music: "Interloper" by Kevin MacLeod (incompetech.com), licensed under CC BY 4.0`
- Nhắc ngắn: cảnh phim thuộc hãng gốc; đăng recap có thể bị gỡ/khiếu nại; không đưa lên snapshort.tv
  khi chưa có quyền.
- Không bắt chước hay nhái giọng của một người thật (YouTuber, diễn viên): chỉ học lối kể.
