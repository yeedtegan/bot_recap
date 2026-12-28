# Viết kịch bản short 90 giây (cắt video dài thành chuỗi short)

Dùng cho mục "B. Làm 1 short" của skill recap-short: mỗi short kể MỘT mạch truyện của một đoạn trong video gốc (đoạn do dàn ý
chọn). Những gì file này không nói thì theo `$RP/references/viet-kich-ban.md` của skill recap-phim (tên phim, câu chữ, trung thực
với phim, chọn cảnh, soát cảnh, định dạng script.json). File này THAY các mục "Độ dài video recap", "Câu thương hiệu FilmFever"
và "Cấu trúc" của viet-kich-ban.md. Ngôi kể đã chọn ở dàn ý cho cả chuỗi — không tự chọn lại.

## Độ dài

- Tổng lời dẫn **85–90 giây**, không quá 90 giây (≈ 380–400 chữ, 12–14 đoạn: giọng Ngọc Huyền ở TTS_SPEED 1.15 đọc
  ≈ 4,5 chữ/giây — đo thật: 386 chữ → 86 giây).
- Đọc lời xong mà quá 90 giây → rút gọn phần Diễn biến / Bình luận rồi đọc lại; không tăng tốc giọng quá 1.25, không bỏ câu
  thương hiệu, không bỏ câu hỏi kết.
- Mỗi short chỉ dùng cảnh trong khoảng thời gian của chính mạch truyện đó.

## Câu thương hiệu FilmFever (bắt buộc — dùng ĐÚNG NGUYÊN VĂN)

Chỉ thay `[Tên phim]` và `[k]` (số thứ tự short trong chuỗi). Mỗi câu là một đoạn riêng trong script.json (có `rate`).
**Không có câu giữa video** — short 90 giây chỉ có câu chào và câu kết.

**Câu chào** — đoạn 2, ngay sau câu gây tò mò (giây ~5), 3–4 giây:

| Vị trí short | Câu chào |
|---|---|
| Phim lẻ, gói trọn trong 1 short | FilmFever đây! Cơn sốt hôm nay mang tên [Tên phim]. |
| Phần 1 của chuỗi | FilmFever đây! Cơn sốt [Tên phim] bắt đầu. |
| Phần giữa | FilmFever đây! [Tên phim], phần [k]. |
| Phần cuối | FilmFever đây! Phần cuối cơn sốt [Tên phim]. |

**Câu kết** — đoạn CUỐI CÙNG, sau câu hỏi bình luận, ~3 giây:

| Vị trí short | Câu kết |
|---|---|
| Còn phần sau | Theo dõi FilmFever để xem phần tiếp theo nhé! |
| Hết phim (phim lẻ hoặc phần cuối) | Hết phim rồi! Hẹn bạn ở cơn sốt tiếp theo cùng FilmFever. |

- Câu hỏi bình luận ngay trước đã nhắc "FilmFever" → câu kết "còn phần sau" bỏ tên kênh: "Theo dõi để xem phần tiếp theo nhé!"
  (không nhắc tên kênh 2 lần liền).
- Tên phim dài quá 10 chữ → câu chào dùng tên rút gọn (vd "Phá Gia Chi Tử"); tên đầy đủ để trên tiêu đề video (`--title`).
- Không rõ tên phim → gọi chung như viet-kich-ban.md ("một bộ phim ngắn cực cuốn về …").
- Phần cuối / hết phim chỉ dùng khi chắc phim kết thúc trong mạch này (như quy tắc "Tập cuối" của viet-kich-ban.md).

## Cấu trúc 90 giây (5 phần)

| Phần | Thời lượng | ~Số chữ | Nội dung |
|---|---|---|---|
| 1. Mở đầu gây tò mò | 0–5 giây | ~15–20 | 1 câu: nghịch lý / cái giá / bí mật của mạch truyện này. Không chào, không nhắc tên kênh. |
| 2. Giới thiệu nhân vật | 5–25 giây | ~80 | Câu chào FilmFever, rồi: nhân vật là ai, hoàn cảnh thế nào, vì sao câu chuyện bắt đầu. |
| 3. Kể diễn biến | 25–55 giây | ~120 | Chỉ 2–3 tình tiết quan trọng của mạch này, theo thứ tự phim, không kể lan man. |
| 4. Bình luận và phân tích | 55–75 giây | ~90 | Động cơ, tâm lý nhân vật, ý nghĩa của hành động. |
| 5. Kết thúc hấp dẫn | 75–90 giây | ~65 | Nhận xét chốt hoặc câu hỏi để người xem bình luận, rồi câu kết FilmFever. |

**Phần 4 — Bình luận và phân tích (bắt buộc đủ ~20 giây, 2–3 đoạn):**
- Phải GIẢI THÍCH, không kể tiếp: ít nhất 2 trong 3 ý — động cơ của nhân vật (vì sao chọn làm vậy), tâm lý (của nhân vật chính
  hoặc phía đối đầu: vì sao kẻ kia thử / nghi / ép), ý nghĩa của hành động (điều gì thật sự giúp / hại nhân vật, bài học rút ra).
- KHÔNG dùng câu bỏ lửng, câu nhá phần sau, câu hỏi bí ẩn ("Nhưng kẻ nào…?", "… mới là hang hổ") ở phần 4 — các câu đó để ở
  phần 5, làm nút thắt ngay trước câu hỏi bình luận.
- Không lặp lại tình tiết vừa kể ở phần 3; chỉ nhắc lại đủ để làm rõ ý phân tích.
- Kể ngôi thứ nhất: phân tích viết thành suy nghĩ của nhân vật chính ("Ta hiểu: …", "Thứ cứu ta không phải …, mà là …").
- Tự soát trước khi đọc lời: bỏ đi phần 4 mà mạch truyện không mất gì → đúng là phân tích; mất một tình tiết → đang kể, viết lại.

**Phần 5 — Kết thúc hấp dẫn:** nút thắt còn bỏ ngỏ (nếu còn phần sau) hoặc nhận xét chốt (nếu hết phim) → câu hỏi bình luận →
câu kết FilmFever.

Ví dụ:
- Bình luận (ngôi thứ nhất): "Ta hiểu: kẻ mạo danh run tay mới lộ, còn mệnh quan thật thì có quyền nổi giận. Lão Dịch thừa thử ta,
  ta liền đem cả Lại Bộ ra ép ngược lại. Thứ cứu ta không phải tờ cáo thân, mà là hiểu luật chơi quan trường: ai nắm quy củ, người
  đó nắm quyền tra hỏi."
- Mở đầu: "Cô gái bị cả gia tộc ruồng bỏ, nhưng không ai ngờ thân phận thật sự của cô lại khiến tất cả phải khiếp sợ."
- Kết (phần giữa): "Một người cha nhẫn tâm đến vậy, liệu có đáng được tha thứ? Bình luận cho FilmFever biết nhé. Theo dõi để
  xem phần tiếp theo nhé!"
- Kết có nút thắt (phần 1): "Nhưng kẻ nào cần một Lâm Ngạn Chương giả ngồi ở Giang Phố? Nếu là bạn, bạn sẽ bỏ chạy mang tiếng
  giết quan, hay liều mạo danh mệnh quan triều đình? Để lại bình luận nhé. Theo dõi FilmFever để xem phần tiếp theo nhé!"

## Short trong chuỗi

- Mỗi short phải **xem riêng vẫn hiểu**: người lướt Shorts có thể chưa xem phần trước → phần 2 luôn giới thiệu lại nhân vật
  chính và hoàn cảnh trong 1–2 câu, không viết "như ở phần trước".
- Không kể tình tiết của mạch sau; mạch còn bỏ ngỏ thì dừng ở nút thắt, không đoán kết.
- Câu hỏi bình luận gắn với tình tiết của chính short này (lựa chọn của nhân vật, "nếu là bạn…"), không hỏi chung chung
  ("bạn thấy phim thế nào?"). Các short trong cùng chuỗi không lặp lại câu hỏi.
- Ngôi kể chọn 1 lần cho cả chuỗi, giữ nguyên ở mọi short.
