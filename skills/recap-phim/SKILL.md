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

Facebook, YouTube (cả Shorts), TikTok… Link có `&list=` chỉ tải đúng video đó. Có file cookie thì script tải BẰNG cookie trước; cookie thất bại
(hết hạn…) mới thử không cookie (video công khai); không có cookie thì tải không cookie — file cookie (`YTDLP_COOKIES`, `~/.config/yt-cookies.txt`, `~/.config/fb-cookies.txt` — xem đầu `download.sh`);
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

Đọc `references/viet-kich-ban.md` rồi viết `<workdir>/script.json`: tự xác định tên phim + số tập, ngôi kể (thứ nhất / thứ ba), tự chọn độ dài recap
(số đoạn theo độ dài), có bộ câu nhận diện FilmFever (mở đầu / giữa / kết — references). Chỉ kể điều có trong phim.
Làm **short 90 giây** (yêu cầu "short 90s" / cắt video dài thành chuỗi short): đọc thêm `references/short-90s.md` — độ dài,
câu chào / câu kết và cấu trúc 5 phần theo file đó, KHÔNG có câu giữa video.
Hình phải khớp lời: mỗi câu kể 1 cảnh (`src` dạng mảng khi đoạn có nhiều cảnh), rồi soát bằng `scenes.cjs` TRƯỚC khi dựng
(mục "Chọn cảnh" trong references):
```bash
node "$SK/scripts/scenes.cjs" --script <workdir>/script.json --src <phim gốc> --out <workdir>/scenes   # Read scenes-NN.jpg + scenes.txt
```

## 5. Dựng video

Chọn nhạc nền: đọc `references/music.md`, chọn 1 bản theo thể loại / không khí chính của phim.

```bash
node "$SK/scripts/build.cjs" --script <workdir>/script.json --src ~/Downloads/<ten>.mp4 \
  --out ~/Downloads/recap-<ten>.mp4 --title "DÒNG TIÊU ĐỀ 1|DÒNG 2" --work <workdir>/build \
  --music "$SK/assets/music/<file>.mp3"
```

- Giọng: mặc định máy chủ TTS `http://207.148.72.198:8000/tts` (POST `{"text","voice":"Ngọc Huyền"}` →
  wav), khoảng 2–8 giây mỗi lượt. Kịch bản dài thì chạy nền (`run_in_background`), ~5–10 phút.
  Kiểm tra trước: `curl -s -m 300 -X POST http://207.148.72.198:8000/tts -H "Content-Type: application/json" -d '{"text":"Thử.","voice":"Ngọc Huyền"}' -o /dev/null -w "%{http_code}\n"`.
  Máy chủ dùng chung cho nhiều máy recap nên lúc đông có thể chậm (vài phút mới trả, hoặc hết giờ): đó là BẬN, không phải hỏng —
  đợi rồi thử lại (cách 2–3 phút một lần, tối đa khoảng 60 phút), lệnh dựng chạy lại sẽ dùng lại các đoạn đã đọc xong.
  Nhiều máy TTS: `TTS_URLS` (đặt sẵn trong môi trường worker) — `build.cjs` tự gửi mỗi câu tới máy rảnh nhất, máy lỗi thì
  chuyển máy khác; không tự đặt / đổi `TTS_URLS`, `TTS_URL`.
  `build.cjs` có khoá TTS theo máy: mỗi máy TTS chỉ nhận vài câu cùng lúc từ máy này, các bản dựng khác in
  `TTS: đoạn N đang chờ khoá …` và tự đợi — đó là bình thường (không phải treo): không giết lệnh dựng, không đặt `TTS_SLOTS=0`
  hay xoá thư mục khoá để chen lên. Thời gian chờ khoá không tính vào 60 phút "máy chủ không trả lời" ở trên.
  Không vào được (cổng 8000 bị tường lửa chặn): dùng đường hầm
  `ssh -f -N -L 18000:127.0.0.1:8000 207.148.72.198` rồi `TTS_URL=http://127.0.0.1:18000`;
  xong thì `pkill -f "18000:127.0.0.1:8000"`. Không tự sửa tường lửa máy chủ.
- CHỈ đọc giọng qua lệnh dựng (`build.cjs`) gọi máy chủ 8000 có sẵn. Máy chậm cũng KHÔNG được:
  - tự bật thêm máy chủ TTS (`uvicorn api_server…` cổng 8002, 8003…, kể cả trong `/root/AI/VieNeu-TTS`), hay sửa code VieNeu-TTS;
  - tự viết script gọi TTS song song / vòng lặp chạy nền (`tts.py`, `loop*.sh`, `setsid`, `nohup`, `disown`).
  Máy chủ dùng chung: bật thêm chỉ tranh CPU / RAM của máy chủ chính làm mọi máy recap chậm hơn, và tiến trình chạy nền còn sống
  mãi sau khi việc xong / bị huỷ. Chậm thì chỉ đợi và chạy lại lệnh dựng như trên.
- Giọng đọc LUÔN là Ngọc Huyền (giọng của kênh). KHÔNG tự đổi sang giọng khác (`TTS_URL=linh`, `edge:…`) khi máy chủ TTS chậm /
  lỗi: đợi và thử lại như trên; quá khoảng 60 phút vẫn không đọc được thì DỪNG, không dựng video, trả lời rõ "máy chủ TTS Ngọc Huyền
  không trả lời" để việc được làm lại sau.
- `TTS_URL=linh` (giọng Linh của macOS; trên Linux là giọng Microsoft `vi-VN-HoaiMyNeural` qua edge-tts) chỉ dùng khi người dùng
  yêu cầu rõ giọng đó.
- Tuỳ chỉnh: `TTS_SPEED` (1.15), `MUSIC_VOLUME` (hệ số thêm, mặc định 1: 1.4 to hơn / 0.7 nhỏ hơn — nhạc đã tự cân về `MUSIC_LUFS` -33), `SOURCE_VOLUME` (mặc định 0: bỏ hẳn tiếng gốc, vì lời thoại gốc lẫn với lời dẫn; chỉ đặt 0.05–0.1 khi người dùng muốn nghe tiếng nền phim),
  `--music none|file.mp3`, `--crop x,y,w,h` (phần khung hình giữ lại), `--blur x,y,w,h` (vùng làm mờ),
  `--delogo x,y,w,h[;…]` (xoá logo), `--only N` để dựng lại một đoạn.
- **Phim ngang hay dọc** (`build.cjs` tự nhận theo khung gốc):
  - Ngang: mặc định `--crop .125,0,.75,.8` (bỏ hai mép và dải phụ đề gốc ở đáy); phụ đề nằm cao hơn thì giảm h.
  - Dọc (9:16, reel / phim ngắn quay dọc): KHÔNG có dòng tiêu đề phía trên (`--title` bị bỏ qua); giữ TRỌN khung, phủ
    kín chiều ngang (full hai bên, phim 9:16 = full màn hình); phụ đề lời dẫn đè lên phần dưới khung (~80% chiều cao); có `--blur` thì phụ đề lời dẫn đặt ĐÈ đúng lên dải
    phụ đề gốc (che luôn chữ gốc, màn hình chỉ còn 1 dải chữ).
    Phụ đề gốc của phim dọc thường nằm GIỮA khung (~60–75% chiều cao) → BẮT BUỘC làm mờ nó bằng `--blur x,y,w,h`
    (tỉ lệ khung gốc), lấy đúng dải đã dùng cho `subs.sh` ở bước 2 — vùng `subs.sh` `"iw*W:ih*H:iw*X:ih*Y"` → `--blur X,Y,W,H`
    (nới thêm ~0.01 mỗi phía). Vd phụ đề ở 63–71% chiều cao: `--blur 0.1,0.63,0.8,0.08`. Kiểm bằng 1 khung hình: chữ gốc đã mờ.
- **Xoá logo / watermark** (`--delogo x,y,w,h`, nhiều vùng: ngăn bằng `;` hoặc lặp tham số): CHỈ dùng khi người dùng yêu cầu
  ("bỏ logo", "xoá watermark"…) — mặc định không xoá. Xác định vùng: xem 3–4 khung hình ở các thời điểm khác nhau
  (`ffmpeg -ss <giây> -i <phim> -frames:v 1 f.jpg`, Read), logo là hình / chữ đứng yên ở cùng chỗ (thường ở góc); đo theo
  tỉ lệ khung gốc, nới ~0.01 mỗi phía. Vd logo tròn góc trên trái phim dọc: `--delogo 0.01,0.225,0.17,0.095`. Dựng xong
  Read 1 khung hình kiểm: logo đã mất, không còn vệt lạ. Logo to / nằm đè lên mặt người thì báo người dùng (xoá sẽ để lại vệt nhoè).
- Bố cục: nền là chính cảnh đó làm mờ, tiêu đề vàng phía trên, cảnh phim ở giữa, phụ đề lời dẫn bên dưới.
  Âm lượng cuối chuẩn hoá -14 LUFS.

## 6. Kiểm tra trước khi giao

```bash
bash "$SK/scripts/sheet.sh" <workdir>/build      # Read sheet.jpg: bố cục, cảnh giữa mỗi đoạn (đã soát chi tiết bằng scenes.cjs)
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
- Nhạc: tên bài đã chọn + lý do 1 câu. "Interloper" (Kevin MacLeod, CC BY 4.0) → nhắc ghi nguồn khi đăng:
  `Music: "Interloper" by Kevin MacLeod (incompetech.com), licensed under CC BY 4.0`. Bài khác trong `references/music.md`
  là nhạc thương mại → nhắc dễ bị Content ID / rights manager nhận diện (mục "Bản quyền" trong đó).
- Nhắc ngắn: cảnh phim thuộc hãng gốc; đăng recap có thể bị gỡ/khiếu nại; không đưa lên snapshort.tv
  khi chưa có quyền.
- Không bắt chước hay nhái giọng của một người thật (YouTuber, diễn viên): chỉ học lối kể.
