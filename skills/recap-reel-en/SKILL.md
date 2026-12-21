---
name: recap-reel-en
description: Từ một link Facebook reel (hoặc YouTube, TikTok…) chứa phim ngắn: tải video, đọc phụ đề in sẵn, viết kịch bản recap tiếng Anh, đọc bằng giọng Christopher (Microsoft, edge-tts) tốc độ 1.3, tự chọn nhạc nền hợp thể loại phim và dựng video dọc 9:16 có tiêu đề và phụ đề tiếng Anh. Dùng khi người dùng gửi link reel/phim và muốn "recap tiếng Anh", "video review tiếng Anh", "English recap", "làm video recap giọng Christopher".
---

# Reel → video recap tiếng Anh (giọng Christopher, nhạc hợp phim)

Trả lời người dùng bằng tiếng Việt; nội dung video bằng tiếng Anh.
`SK` = `~/.claude/skills/recap-reel-en`. Làm việc trong scratchpad của phiên (`W=<scratchpad>/<tên phim>`),
video tải về và thành phẩm để ở `~/Downloads`.

## 0. Chuẩn bị (lần đầu)

```bash
which yt-dlp ffmpeg || brew install yt-dlp ffmpeg
[ -x ~/.local/bin/edge-tts ] || (brew install pipx; pipx install edge-tts)
[ -d "$SK/node_modules/sharp" ] || (cd "$SK" && npm install)
~/.local/bin/edge-tts --voice en-US-ChristopherNeural --text "Test." --write-media "$W/t.mp3"   # cần mạng
```

`subs.sh` tự biên dịch `scripts/ocr` (Swift, macOS Vision) lần đầu chạy.
Linux (VPS): không dùng brew — các công cụ đã cài bằng `setup-vps.sh` (apt: ffmpeg, tesseract, fonts; pipx: edge-tts, yt-dlp;
npm: sharp). `subs.sh` tự đổi sang tesseract (OCR kém macOS Vision hơn: đọc kỹ `subs.txt`, đoán theo ngữ cảnh).

## 1. Tải video từ link reel

```bash
bash "$SK/scripts/download.sh" "<link>"        # dòng cuối = đường dẫn file ~/Downloads/reel-<id>.mp4
```

In ra tên, trang đăng, độ dài, kích thước. Facebook không cho đọc trang khi chưa đăng nhập, nhưng yt-dlp tải
được reel công khai. Reel riêng tư/cần đăng nhập: hỏi người dùng trước rồi thêm
`--cookies-from-browser chrome` vào lệnh yt-dlp. Tải hỏng: thử `brew upgrade yt-dlp`.

## 2. Lấy lời thoại (phụ đề in trên hình)

Xem một khung hình để biết phụ đề nằm đâu và là tiếng gì:
`ffmpeg -v error -ss 300 -i video.mp4 -frames:v 1 -vf scale=960:-1 "$W/probe.jpg"` rồi Read ảnh.

```bash
bash "$SK/scripts/subs.sh" video.mp4 "$W"                     # phụ đề tiếng Việt ở đáy (mặc định)
bash "$SK/scripts/subs.sh" video.mp4 "$W" 2 "iw*0.8:ih*0.16:iw*0.1:ih*0.82" zh-Hans   # tiếng Trung
bash "$SK/scripts/subs.sh" video.mp4 "$W" 2 "iw*0.8:ih*0.14:iw*0.1:ih*0.70" en-US     # vị trí/ngôn ngữ khác
```

Đọc `$W/subs.txt` (mm:ss + câu). OCR có lỗi lẻ tẻ: đoán theo ngữ cảnh, bỏ dòng rác.
Không có phụ đề in sẵn: dựa vào khung hình (xem nhiều ảnh), nói rõ hạn chế với người dùng, không bịa.

## 3. Tóm tắt nhanh cho người dùng (tiếng Việt, 4–6 dòng)

Tên phim, độ dài, thể loại, mạch chính, phim đã hết hay còn phần sau. Dùng để chọn nhạc và viết kịch bản.

## 4. Kịch bản tiếng Anh

Đọc `references/script-en.md` rồi viết `$W/script-en.json`: tự xác định tên phim + số tập, tự chọn độ dài recap
(số đoạn theo độ dài), có bộ câu nhận diện FilmFever (mở đầu / giữa / kết — references). Chỉ kể điều có trong phim.
Nghĩ một tiêu đề 2 dòng IN HOA, ngắn, gây tò mò (mỗi dòng ≤ 26 ký tự), ví dụ
`2,000 YEARS BACK|TO SAVE THE FIRST EMPEROR`.

## 5. Chọn nhạc nền

Đọc `references/music.md`, chọn một bản theo thể loại và nhịp phim. Không chắc thì dùng `Time_Back.mp3`.

## 6. Dựng video

```bash
node "$SK/scripts/build.cjs" --script "$W/script-en.json" --src ~/Downloads/reel-<id>.mp4 \
  --out ~/Downloads/recap-<ten-phim>-EN.mp4 --title "LINE ONE|LINE TWO" \
  --music "$SK/assets/music/<file>.mp3" --work "$W/build"
```

- Mặc định: giọng `edge:en-US-ChristopherNeural`, tốc độ 1.3, nhạc cân về -28 LUFS dưới giọng đọc,
  bỏ hẳn tiếng gốc, âm lượng cuối -14 LUFS. ~25 đoạn mất 2–4 phút: chạy nền (`run_in_background`) nếu lâu.
- Tuỳ chỉnh bằng biến môi trường: `TTS_SPEED=1.15` (chậm hơn), `TTS_URL=edge:en-US-AndrewNeural`
  (giọng khác: `edge-tts --list-voices | grep en-`), `MUSIC_VOLUME=1.4` (nhạc to hơn) / `0.7` (nhỏ hơn),
  `SOURCE_VOLUME=0.06` (nghe nhẹ tiếng nền phim).
- Tham số: `--music none`, `--crop x,y,w,h` (phần khung hình giữ lại, mặc định `.125,0,.75,.8`: bỏ hai mép và
  dải phụ đề gốc ở đáy; phụ đề nằm cao hơn thì giảm h), `--only N` để dựng lại một đoạn.
- Giọng và đoạn đã dựng được lưu đệm trong `--work`: sửa lời một đoạn rồi chạy lại cùng lệnh, chỉ đoạn đó gọi lại TTS.
- edge-tts lỗi (mất mạng, dịch vụ đóng kết nối): chờ một lúc chạy lại; không tự đổi sang giọng khác mà không báo.

## 7. Kiểm tra trước khi giao

```bash
bash "$SK/scripts/sheet.sh" "$W/build"     # Read $W/build/sheet.jpg: cảnh khớp lời kể, tiêu đề không tràn
ffmpeg -nostats -i out.mp4 -af ebur128 -f null - 2>&1 | grep -E '^\s+I:' | tail -1   # ≈ -14 LUFS
```

Lấy thêm 1 khung hình đầy đủ (`-ss 30 … -vf scale=540:-1`) và Read để xem bố cục. Cảnh lệch: sửa `src`
rồi dựng lại. Không nghe được âm thanh: nói rõ là chưa nghe, nhờ người dùng nghe thử.

**Dọn (bắt buộc, sau khi kiểm tra đạt):** kết quả cuối CHỈ còn file video recap. Xoá phim gốc đã tải (`reel-<id>.mp4` / file
tải từ link, trong `~/Downloads` hoặc thư mục làm việc) và TOÀN BỘ file trung gian: âm thanh tách ra, khung hình, `subs.txt`,
`ocr.tsv`, kịch bản, thư mục `build/`, venv tạm… Video recap nằm trong thư mục làm việc thì xoá mọi thứ khác quanh nó.
```bash
rm -f "<đường dẫn phim gốc>"; rm -rf "<thư mục làm việc>"    # video recap ở ~/Downloads (mặc định)
find "<thư mục làm việc>" -mindepth 1 ! -path "<video recap>" -delete   # video recap nằm trong thư mục làm việc
```
Cần sửa / dựng lại sau đó → làm lại từ đầu (tải lại phim bằng `download.sh`). Báo người dùng là đã dọn.

## 8. Giao cho người dùng

- Đường dẫn file, độ dài, giọng, tốc độ, nhạc đã chọn (kèm 1 câu lý do).
- Ghi nguồn nhạc theo `references/music.md` (Kevin MacLeod CC BY 4.0), hoặc cảnh báo Content ID nếu dùng `Time_Back`.
- Nhắc ngắn: cảnh phim thuộc hãng gốc (trang reel thường là bên đăng lại); đăng recap có thể bị gỡ/khiếu nại;
  không đưa lên snapshort.tv khi chưa có quyền.
- Không bắt chước giọng của một người thật (YouTuber, diễn viên).
- Muốn bản tiếng Việt giọng Ngọc Huyền: dùng skill `recap-phim`.
