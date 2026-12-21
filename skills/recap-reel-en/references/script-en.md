# Viết kịch bản recap tiếng Anh

Mục tiêu: người xem không lướt qua trong 3 giây đầu và xem đến hết. Lối kể của các kênh movie recap
tiếng Anh: kể liền mạch như đọc truyện, ngôi thứ ba, thì hiện tại, câu ngắn, chen vài câu bình luận.
Học lối kể, không chép câu chữ hay bắt chước giọng của một kênh/người cụ thể.

## Tên phim và số tập (tự xác định trước khi viết)

Nguồn theo thứ tự: tiêu đề video (dòng `INFO` của `download.sh`) → mô tả (`yt-dlp --skip-download --print description "<link>"`)
→ chữ trên hình (tên phim ở đầu phim, logo/watermark).
- Số tập: `[Tập 1-60]`, `Tập 3`, `Ep 3`, `Part 2`, `#3`… Khoảng `A-B` = video gộp nhiều tập. Không có → tập 1 / phim lẻ.
- Tên phim: đoạn VIẾT HOA liền mạch / cụm danh từ ngắn; bỏ tên kênh, thể loại, hashtag, "full", "thuyết minh", câu mô tả phía sau.
- Tên tiếng Anh: có tên tiếng Anh chính thức (mô tả / trên hình) → dùng; không có → dịch nghĩa ngắn gọn, tự nhiên
  (vd "Xuyên Không Làm Đệ Nhất Phá Gia Chi Tử" → "Transmigrated as the Capital's No. 1 Prodigal Son") và ghi rõ trong câu trả
  lời cuối là tên dịch. Không đặt tên mới trông như tên chính thức.
- Không tìm được tên chắc chắn → KHÔNG bịa: gọi chung ("a gripping short drama about …") và ghi rõ trong câu trả lời cuối.

## Độ dài video recap (tự tính cho hợp lý)

Người dùng có yêu cầu (vd "dưới 3 phút") → theo yêu cầu. Không có → tự chọn theo độ dài phim gốc và độ dày tình tiết:

| Phim gốc | Video recap |
|---|---|
| ≤ 5 phút | 1–2 phút (không dài quá ~½ phim gốc) |
| 5–20 phút | 2–3 phút |
| 20–60 phút | 3–5 phút |
| 1–3 giờ (gộp nhiều tập) | 5–10 phút |
| > 3 giờ | 10–15 phút |

Ít tình tiết → cận dưới; nhiều tuyến / nhiều cú lật → cận trên. Quy đổi ở tốc độ 1.3: ~7 đoạn và ~180–200 từ mỗi phút.
Ghi độ dài đã chọn + lý do 1 câu trong câu trả lời cuối.

## Câu thương hiệu FilmFever (bắt buộc — bộ câu nhận diện đồng nhất cho toàn kênh, bản tiếng Anh, dùng ĐÚNG NGUYÊN VĂN)

Viết thành đoạn riêng trong script.json (đoạn mở/kết có `rate`), chỉ thay `[Movie title]`:

| Vị trí | Lời dẫn |
|---|---|
| Phim mới (phim lẻ, hoặc 1 video chứa trọn bộ phim) | FilmFever here! Today's fever is called [Movie title]. |
| Tập đầu tiên (phần đầu của phim nhiều tập/phần) | FilmFever here! The fever begins with [Movie title]. |
| Tập tiếp theo (bắt đầu từ tập > 1, chưa phải phần cuối) | FilmFever here! The [Movie title] fever is still burning! |
| Tập cuối (phim kết thúc trong video này) | FilmFever here! It's time to break the fever called [Movie title]. |
| Giữa video | You're watching [Movie title] with FilmFever. |
| Kết thúc tập (phim còn tập sau / truyện còn bỏ ngỏ) | The fever is still burning! See you in the next episode with FilmFever. |
| Kết thúc phim (phim đã hết) | Thanks for riding along with FilmFever. See you in the next fever! |

- Chọn câu mở đầu: số tập trong tiêu đề / thông tin phần do người dùng (bot) đưa → phần đầu, phần giữa hay phần cuối; video
  có tập 1 mà không biết còn tập sau không → xem diễn biến cuối video: truyện khép lại → "Phim mới", còn bỏ ngỏ → "Tập đầu tiên".
  "Tập cuối" chỉ dùng khi chắc phim kết thúc trong video.
- Câu kết khớp câu mở: "Phim mới" / "Tập cuối" → "Kết thúc phim"; "Tập đầu tiên" / "Tập tiếp theo" → "Kết thúc tập".
- Giữa video: 1 lần nếu recap < 3 phút, thêm 1 lần mỗi ~2–3 phút sau đó; ở chỗ chuyển cảnh, KHÔNG chen vào cao trào hay ngay
  sau câu bỏ lửng.
- Không rõ tên phim: "FilmFever here! Today's fever is a gripping short drama about …"; giữa video: "You're watching this recap with FilmFever."
- Không thêm số tập vào các câu này.

## Cấu trúc (số đoạn theo độ dài đã chọn)

0. **Opening (đoạn 1):** câu mở FilmFever ở bảng trên — ngắn, 3–5 giây.

1. **Hook (đoạn 2–3, ngay sau câu mở đầu):** nghịch lý/hiểm nguy ngay câu đầu.
   "Qin Shi Huang was supposed to die at Shaqiu. But that night… a stranger from two thousand years
   in the future appeared, and pulled him back from death."
2. **Setup (2–3 đoạn):** ai, ở đâu, luật chơi của phim (cái giá phải trả, đồng hồ đếm ngược).
3. **Story (phần lớn số đoạn):** theo thứ tự phim, mỗi đoạn một tình tiết. Cứ 4–5 đoạn gài một câu giữ chân:
   "But he has no idea… he is the one being hunted.", "And what he risked his life to carry… wasn't a weapon."
4. **Emotional peak (2–3 đoạn):** câu thoại đắt nhất (dịch sát nghĩa), hy sinh, nhân vật thay đổi.
5. **Ending (1 đoạn):** nút thắt còn mở + câu hỏi nếu còn phần sau, hoặc câu chốt nếu phim đã hết.
6. **FilmFever outro (đoạn cuối):** như mục "Câu thương hiệu" ở trên.

## Câu chữ

- Câu ngắn, dồn dập: "Zhao Gao forges the imperial decree. Huhai takes the throne. Xianyang Palace burns."
- Mỗi đoạn 1–3 câu, 25–50 từ (khoảng 7–12 giây ở tốc độ 1.3). Tổng số đoạn / từ theo độ dài đã chọn ở trên.
- "…" = ngừng 0,45 giây trước tình tiết bất ngờ. Tối đa 1 lần mỗi đoạn.
- Tên riêng: dùng phiên âm chuẩn tiếng Anh, nhất quán (Pinyin cho phim Trung: Qin Shi Huang, Zhao Gao,
  Li Si, Fusu; giữ tên gốc cho phim Hàn/Nhật). Phụ đề OCR có thể sai: đối chiếu nhiều dòng.
- Số đọc tự nhiên: "two thousand years", "thirty kilos", "three hundred thousand soldiers".
- Tránh chữ viết tắt và ký hiệu khó đọc (%, &, km) → viết thành chữ.
- Phụ đề trong phim là tiếng Việt/Trung: hiểu nội dung rồi viết lại bằng tiếng Anh tự nhiên, không dịch máy từng câu.

## Trung thực với phim

- Chỉ kể điều có trong phụ đề/khung hình. Được nhấn mạnh, không bịa tình tiết hay kết cục.
- Video chỉ là một phần: nói rõ còn phần sau, không đoán kết.

## Chọn cảnh (`src`)

- `src` là mốc mm:ss trong video gốc nơi cảnh khớp lời kể (tìm theo subs.txt). Lấy sớm hơn câu thoại 1–2 giây.
- Đoạn liền sau không dùng lại cảnh của đoạn trước. Câu trích thoại: đúng cảnh nhân vật nói.

## Định dạng script.json

```json
[
  { "src": "00:00", "rate": 1, "text": "Hook…" },
  { "src": "02:04", "text": "Normal narration." }
]
```

`rate` (tuỳ chọn, giá trị bất kỳ) đánh dấu đoạn đọc chậm hơn một chút để nhấn (TTS_SPEED − 0.08):
hook, câu thoại đắt, kết.
