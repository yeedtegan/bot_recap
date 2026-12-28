---
name: recap-short
description: Cắt một video phim dài thành CHUỖI short 90 giây (dọc 9:16, lời dẫn tiếng Việt giọng Ngọc Huyền) theo 2 bước — lập dàn ý cả video (chia các mạch truyện) rồi làm từng short. Dùng khi người dùng / bot điều phối yêu cầu "short 90s", "chuỗi short", "cắt video dài thành nhiều short".
---

# Chuỗi short 90 giây từ video dài

Trả lời bằng tiếng Việt. Skill này KHÔNG có script riêng để dựng: dùng lại script và tài liệu của skill recap-phim.

- `SK` = thư mục skill này; `RP` = `$SK/../recap-phim` (skill recap dài — chỉ ĐỌC / CHẠY script trong đó, không sửa).
- Chuẩn bị: `[ -d "$RP/node_modules/sharp" ] || (cd "$RP" && npm install)`.
- Giọng, máy chủ TTS, khoá TTS, bố cục, kiểm tra, dọn: theo `$RP/SKILL.md` các mục 2, 4, 5, 6 (đọc mục đó khi tới bước
  tương ứng). Giọng LUÔN Ngọc Huyền, không tự đổi giọng, không tự đặt `TTS_URL` / `TTS_URLS`.

Bot điều phối giao 1 trong 2 việc — làm ĐÚNG mục được giao, không làm mục kia.

## A. Lập dàn ý (cả video → outline.json)

Mục tiêu: chia CẢ video gốc thành các short, mỗi short = MỘT mạch truyện trọn (mở → diễn biến → nút thắt), để các lượt sau làm
từng short độc lập. KHÔNG viết kịch bản, KHÔNG đọc giọng, KHÔNG dựng video.

1. Tải / lấy video: `bash "$RP/scripts/download.sh" "<link>" <workdir>` (in `INFO tên | trang | độ dài`; dòng cuối = file).
   Độ dài video (giây): `ffprobe -v error -show_entries format=duration -of csv=p=0 <file>`.
2. Xem 2–3 khung hình ở các mốc khác nhau để biết phụ đề nằm đâu (như `$RP/SKILL.md` mục 2).
3. Lấy lời thoại CẢ video: `bash "$RP/scripts/subs.sh" <file> <workdir> 2 [vùng phụ đề]` (video trên 3 giờ: thay `2` bằng `3`
   cho nhanh). Lâu (phim dài chạy hàng chục phút) — chạy trực tiếp, đợi xong.
4. Đọc `subs.txt` THEO TỪNG KHÚC (Read có offset/limit, ~1500 dòng / lần — file phim dài rất lớn, không đọc 1 lần). Sau mỗi khúc
   ghi ngay vào `<workdir>/notes.md`: mốc thời gian → sự kiện chính, nhân vật mới (tên, là ai), chỗ chuyển cảnh / kết một mạch.
   Lập dàn ý từ notes.md, chỉ đọc lại subs.txt ở chỗ cần xác định mốc cắt.
5. Chia short:
   - Mỗi short ≈ **8–15 phút phim** gốc (tối thiểu 1 phút, tối đa 40 phút), đúng 1 mạch: 1 sự kiện / 1 xung đột trọn vẹn đủ kể
     90 giây. Phim 1 giờ ≈ 5–7 short; tối đa 80 short / video.
   - Cắt ở chỗ hết cảnh / hết mạch (chuyển địa điểm, chuyển ngày, câu thoại chốt) — KHÔNG cắt giữa một cuộc đối thoại; ưu tiên dừng
     ở nút thắt (cliffhanger) để short có câu kết hấp dẫn.
   - Theo thứ tự thời gian, liền nhau, không chồng nhau (lệch ≤ 5 giây). Được bỏ đoạn không có nội dung (giới thiệu đầu video,
     tóm tắt tập trước, danh đề, quảng cáo).
   - Chọn ngôi kể 1 lần cho cả chuỗi (thứ nhất khi phim xoay quanh 1 nhân vật chính rõ ràng — như `$RP/references/viet-kich-ban.md`).
6. Ghi `<workdir>/outline.json`:
   ```json
   {
     "film": "Tên phim đầy đủ (theo danh sách của kênh nếu có, sửa chính tả)",
     "shortName": "Tên rút gọn ≤ 10 chữ cho câu chào",
     "narration": "first",
     "protagonist": "Tên nhân vật chính",
     "premise": "Bối cảnh chung 1–3 câu: ai, ở đâu, chuyện gì bắt đầu",
     "characters": [{ "name": "Lâm Ngạn Chương", "who": "nhân vật chính, sinh viên xuyên không mạo danh quan huyện" }],
     "ending": false,
     "shorts": [
       { "start": "0:00", "end": "12:10", "title": "Mạo danh quan", "summary": "2–4 câu: diễn biến chính của mạch này, đúng thứ tự phim", "hook": "nút thắt ở cuối đoạn" }
     ]
   }
   ```
   `narration`: `"first"` | `"third"`. `ending`: true chỉ khi phim KHÉP LẠI ở cuối video này. Mốc `"m:ss"` / `"h:mm:ss"` theo
   video gốc. `summary` chỉ ghi điều có trong phim (đã thấy trong lời thoại / khung hình), không đoán.
7. Kiểm: `node "$SK/scripts/check-outline.cjs" <workdir>/outline.json <file video>` → phải in `OK`. Lỗi → sửa outline.json, kiểm lại.
8. Dọn: xoá video, ảnh, `strips/`, `ocr*`; GIỮ `outline.json` (và `notes.md`).

## B. Làm 1 short (1 đoạn phim → recap.mp4)

Bot gửi kèm bối cảnh từ dàn ý: tên phim, short số mấy / bao nhiêu, vị trí trong chuỗi (phần 1 / giữa / cuối → câu chào, câu kết),
ngôi kể, nhân vật, nội dung short này, nút thắt, short trước / sau. Theo đúng bối cảnh đó.

1. Video: `bash "$RP/scripts/download.sh" "<link>" <workdir>` — worker đã CẮT SẴN đúng đoạn của short này (RECAP_SOURCE_FILE):
   file chỉ có đoạn đó, mốc thời gian trong file tính từ 0. Không có file cắt sẵn (download.sh tải cả video) → tự cắt:
   `ffmpeg -v error -ss <start> -to <end> -i <file> -c copy <workdir>/clip.mp4` rồi chỉ dùng clip.mp4.
2. Lời thoại của đoạn: `bash "$RP/scripts/subs.sh" <clip> <workdir> 2 [vùng phụ đề]` (xem 1 khung hình trước như `$RP/SKILL.md` mục 2).
3. Kịch bản: đọc `$SK/references/short-90s.md` (độ dài, câu chào / câu kết, cấu trúc 5 phần) và `$RP/references/viet-kich-ban.md`
   (phần short-90s.md không nói) → `<workdir>/script.json`. Mọi `src` là mốc trong clip. Chỉ kể điều có trong đoạn này;
   short trước chỉ để nối mạch, không kể lại; không kể trước short sau.
4. Soát cảnh: `node "$RP/scripts/scenes.cjs" --script <workdir>/script.json --src <clip> --out <workdir>/scenes` → Read từng tấm, sửa
   `src` tới khi khớp lời (mục "Chọn cảnh" trong viet-kich-ban.md).
5. Dựng (như `$RP/SKILL.md` mục 5) — KHÔNG ghép nhạc nền: luôn truyền `--music none`:
   ```bash
   node "$RP/scripts/build.cjs" --script <workdir>/script.json --src <clip> --out <video thành phẩm> \
     --title "TÊN PHIM|PHẦN <k>" --work <workdir>/build --music none
   ```
6. Kiểm: độ dài `ffprobe -v error -show_entries format=duration -of csv=p=0 <video>` phải **85–90 giây** (quá 90 → rút lời phần 3 / 4
   rồi dựng lại; dưới 85 → thêm phân tích ở phần 4); `bash "$RP/scripts/sheet.sh" <workdir>/build` + Read sheet.jpg; âm lượng
   ≈ -14 LUFS (`$RP/SKILL.md` mục 6).
7. Dọn như `$RP/SKILL.md` mục 6: chỉ còn video thành phẩm.

Câu trả lời cuối: theo yêu cầu trong tin nhắn của bot (ngắn, tiếng Việt).
