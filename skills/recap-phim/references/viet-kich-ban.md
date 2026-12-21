# Viết kịch bản recap kiểu kênh review phim

Mục tiêu: người xem không lướt qua trong 3 giây đầu và xem đến hết. Lối kể giống các kênh tóm tắt phim
tiếng Việt: kể liền mạch như đọc truyện, ngôi thứ ba, thì hiện tại, chen vài câu bình luận của người kể.
Học lối kể, không bắt chước giọng hay câu chữ riêng của một kênh cụ thể.

## Tên phim và số tập (tự xác định trước khi viết)

Nguồn theo thứ tự: tiêu đề video (dòng `INFO` của `download.sh`) → mô tả (`yt-dlp --skip-download --print description "<link>"`)
→ chữ trên hình (tên phim ở đầu phim, logo/watermark trong khung hình đã xem).
- Số tập: `[Tập 1-60]`, `Tập 3`, `Ep 3`, `Phần 2`, `#3`… Khoảng `A-B` = video gộp nhiều tập. Không có → coi là tập 1 / phim lẻ.
- Tên phim: thường là đoạn VIẾT HOA liền mạch / cụm danh từ ngắn; bỏ tên kênh, thể loại, hashtag, "full", "thuyết minh",
  câu giật tít / câu mô tả có động từ phía sau. Viết lại kiểu Tên Riêng (viết hoa chữ đầu mỗi từ).
  Vd `[Tập 1-60] XUYÊN KHÔNG LÀM ĐỆ NHẤT PHÁ GIA CHI TỬ dùng kiến thức hiện đại làm kinh hỷ cả kinh sư`
  → tên "Xuyên Không Làm Đệ Nhất Phá Gia Chi Tử", tập 1–60 (câu sau là mô tả — dùng làm ý cho hook).
- Không tìm được tên chắc chắn → KHÔNG bịa: gọi chung ("một bộ phim ngắn cực cuốn về …") và ghi rõ trong câu trả lời cuối.

## Độ dài video recap (tự tính cho hợp lý)

Người dùng có yêu cầu (vd "dưới 3 phút") → theo yêu cầu. Không có → tự chọn theo độ dài phim gốc và độ dày tình tiết:

| Phim gốc | Video recap |
|---|---|
| ≤ 5 phút | 1–2 phút (không dài quá ~½ phim gốc) |
| 5–20 phút | 2–3 phút |
| 20–60 phút | 3–5 phút |
| 1–3 giờ (gộp nhiều tập) | 5–10 phút |
| > 3 giờ | 10–15 phút |

Ít tình tiết → lấy cận dưới; nhiều tuyến nhân vật / nhiều cú lật → cận trên. Quy đổi: ~7 đoạn và ~200 chữ mỗi phút
(TTS_SPEED 1.15). Ghi độ dài đã chọn + lý do 1 câu trong câu trả lời cuối.

## Câu thương hiệu FilmFever (bắt buộc — bộ câu nhận diện đồng nhất cho toàn kênh, dùng ĐÚNG NGUYÊN VĂN)

Viết thành đoạn riêng trong script.json (đoạn mở/kết có `rate`), chỉ thay `[Tên phim]` theo mục trên:

| Vị trí | Lời dẫn |
|---|---|
| Phim mới (phim lẻ, hoặc 1 video chứa trọn bộ phim) | FilmFever đây! Cơn sốt hôm nay mang tên [Tên phim]. |
| Tập đầu tiên (phần đầu của phim nhiều tập/phần, vd video "Tập 1-20" mà phim còn tập sau) | FilmFever đây! Khởi đầu cơn sốt mang tên [Tên phim]. |
| Tập tiếp theo (bắt đầu từ tập > 1, chưa phải phần cuối) | FilmFever đây! Cơn sốt [Tên phim] vẫn chưa hạ nhiệt! |
| Tập cuối (phần cuối của phim nhiều phần: phim kết thúc trong video này) | FilmFever đây! Đã đến lúc khép lại cơn sốt mang tên [Tên phim]. |
| Giữa video | Bạn đang theo dõi [Tên phim] cùng FilmFever. |
| Kết thúc tập (phim còn tập sau / truyện còn bỏ ngỏ) | Cơn sốt vẫn chưa hạ nhiệt! Hẹn gặp bạn ở tập tiếp theo cùng FilmFever. |
| Kết thúc phim (phim đã hết) | Cảm ơn bạn đã đồng hành cùng FilmFever. Hẹn gặp lại trong cơn sốt tiếp theo! |

- Chọn câu mở đầu: số tập trong tiêu đề / thông tin phần do người dùng (bot) đưa → phần đầu, phần giữa hay phần cuối; video
  có tập 1 mà không biết còn tập sau không → xem diễn biến cuối video: truyện khép lại → "Phim mới", còn bỏ ngỏ → "Tập đầu tiên".
  Phần cuối chỉ dùng khi chắc phim kết thúc trong video (tiêu đề ghi "tập cuối"/"hết"/"end", hoặc diễn biến khép lại rõ ràng).
- Câu kết khớp câu mở: "Phim mới" / "Tập cuối" → "Kết thúc phim"; "Tập đầu tiên" / "Tập tiếp theo" → "Kết thúc tập".
- Giữa video: 1 lần nếu recap < 3 phút, thêm 1 lần mỗi ~2–3 phút sau đó; ở chỗ chuyển cảnh/chuyển tuyến, KHÔNG chen vào cao
  trào hay ngay sau câu bỏ lửng (đoạn ngắn riêng hoặc câu cuối của một đoạn kể).
- Không rõ tên phim: thay `[Tên phim]` bằng cách gọi chung ("một bộ phim ngắn cực cuốn"), vd "FilmFever đây! Cơn sốt hôm nay là
  một bộ phim ngắn cực cuốn về …"; giữa video: "Bạn đang theo dõi bản recap cùng FilmFever."
- Không thêm số tập vào các câu này. Giữ nguyên chữ "FilmFever" (giọng Ngọc Huyền đọc thành "phim phi-vơ", phụ đề hiện đúng tên kênh).

## Cấu trúc (số đoạn theo độ dài đã chọn)

0. **Mở đầu (đoạn 1):** câu mở FilmFever ở bảng trên — ngắn, 3–5 giây.

1. **Hook (đoạn 2–3, ngay sau câu mở đầu):** câu đầu là điều gây sốc hoặc nghịch lý của phim, nói ra ngay cái giá/hiểm nguy.
   Ví dụ: "Tần Thủy Hoàng lẽ ra đã chết ở Sa Khâu. Nhưng đêm đó… có một người từ hai nghìn năm sau
   xuất hiện, và kéo ông trở về từ cõi chết."
2. **Bối cảnh (2–3 đoạn):** ai, ở đâu, luật chơi của phim (ví dụ: mỗi người xuyên không chỉ sống vài ngày).
3. **Diễn biến (phần lớn số đoạn):** theo thứ tự phim, mỗi đoạn một tình tiết. Cứ 4–5 đoạn gài một câu
   giữ chân: "Nhưng hắn đâu biết…", "Và thứ anh mang theo… không phải súng đạn, mà là…",
   "Cảnh tượng không cuốn sử nào ghi lại đã xảy ra."
4. **Cao trào cảm xúc (2–3 đoạn):** câu thoại đắt nhất của phim (trích gần nguyên văn), sự hy sinh,
   khoảnh khắc nhân vật thay đổi.
5. **Kết (1 đoạn):** nút thắt còn bỏ ngỏ + câu hỏi (nếu phim còn phần sau), hoặc câu chốt ý nghĩa nếu phim đã hết.
6. **Lời kết FilmFever (đoạn cuối):** như mục "Câu thương hiệu" ở trên.

## Câu chữ

- Câu ngắn, dồn dập khi kể sự kiện: "Triệu Cao giả chiếu. Hồ Hợi lên ngôi. Cung Hàm Dương chìm trong biển lửa."
- Mỗi đoạn 1–3 câu, 20–45 từ (6–12 giây đọc).
- Dấu "…" = ngừng 0,45 giây trước tình tiết bất ngờ. Chỉ 1 lần mỗi đoạn, không lạm dụng.
- Dấu ":" trước lời thoại hoặc lời giải thích.
- Có đồng hồ đếm ngược nếu phim có (còn ba ngày, giờ Tý ngày kia…).
- Bình luận người kể vừa phải: "Phải nói, đây mới đúng là tâm thuật đế vương."
- Tên riêng nhất quán, viết đúng chính tả (phụ đề OCR có thể sai: đối chiếu nhiều dòng).
- Số viết bằng chữ khi đọc tự nhiên hơn ("ba mươi cân", "hai nghìn năm").

## Trung thực với phim

- Chỉ kể điều có trong phụ đề/khung hình. Được nhấn mạnh, không được bịa tình tiết hay kết cục.
- Nếu video là một phần (chưa hết phim) thì nói rõ là phần tiếp theo, không đoán kết.

## Chọn cảnh (`src`)

- `src` là mốc mm:ss trong video gốc nơi cảnh khớp với lời kể (tìm theo subs.txt).
- Lấy sớm hơn câu thoại liên quan 1–2 giây. Đoạn sau không nên dùng lại cảnh của đoạn liền trước.
- Câu trích thoại: chọn đúng cảnh nhân vật nói câu đó.

## Định dạng script.json

```json
[
  { "src": "00:00", "rate": 215, "text": "Câu hook…" },
  { "src": "02:04", "text": "Đoạn kể bình thường." }
]
```

`rate` (tuỳ chọn) đánh dấu đoạn cần đọc chậm, nhấn: mở đầu, câu thoại đắt, kết.
Với giọng máy chủ: đoạn có `rate` tăng tốc ít hơn (TTS_SPEED − 0.08). Với giọng Linh: là tốc độ đọc.
