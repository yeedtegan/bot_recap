# Viết kịch bản recap kiểu kênh review phim

Mục tiêu: người xem không lướt qua trong 3 giây đầu và xem đến hết. Lối kể giống các kênh tóm tắt phim
tiếng Việt: kể liền mạch như đọc truyện, thì hiện tại, chen vài câu bình luận của người kể. Ngôi kể (thứ nhất / thứ ba) tự
chọn theo phim — mục "Ngôi kể".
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

## Ngôi kể (tự xác định trước khi viết)

Đọc `subs.txt` (+ khung hình) để biết phim gốc được kể thế nào, rồi chọn ngôi cho CẢ video:

- **Ngôi thứ nhất** — phim có lời tự sự của nhân vật chính xuyên suốt: nhân vật tự giới thiệu / kể chuyện mình ("Tôi vốn là…",
  "Kiếp trước ta…", "Không ai biết rằng tôi…"), độc thoại nội tâm, lời dẫn đọc đè lên cảnh mà nhân vật không mở miệng —
  lặp lại nhiều lần trong phim, không chỉ 1–2 câu. "Tôi / ta" trong lời thoại qua lại giữa các nhân vật KHÔNG tính.
- **Ngôi thứ ba** (mặc định) — mọi trường hợp còn lại, hoặc không chắc.

Kể ngôi thứ nhất:
- Người kể = nhân vật chính. Xưng như chính nhân vật xưng trong phim ("tôi"; phim cổ trang nhân vật xưng "ta" thì dùng "ta"),
  nhất quán toàn video. Gọi người khác theo góc nhìn nhân vật ("cha tôi", "Chu Nguyên Chương", "nàng").
- Đoạn ngay sau câu chào FilmFever (đoạn 3) cho người xem biết "tôi" là ai: "Tôi là Chu Hùng Anh, đích trưởng tôn của Đại Minh… và
  tôi đáng lẽ đã chết từ năm tám tuổi."
- Chỉ kể điều nhân vật chính biết / chứng kiến; cảnh nhân vật không có mặt → gói gọn bằng góc nhìn của nhân vật
  ("Tôi đâu biết rằng, cùng lúc đó ở phủ Yên vương…"), không đổi sang ngôi thứ ba giữa chừng.
- Câu bình luận chen vào là suy nghĩ của nhân vật ("Tôi hiểu, lùi một bước lúc này là mất cả giang sơn."), không phải lời
  người dẫn kênh.
- Câu thương hiệu FilmFever (mở / giữa / kết) GIỮ NGUYÊN VĂN — đó là giọng người dẫn kênh; viết thành đoạn riêng, không
  ghép chung đoạn với câu "tôi".

Ghi ngôi đã chọn + lý do 1 câu trong câu trả lời cuối (vd "ngôi thứ nhất: phim có lời tự sự của Chu Hùng Anh xuyên suốt").

## Độ dài video recap (tự tính cho hợp lý)

Người dùng có yêu cầu (vd "dưới 3 phút") → theo yêu cầu. Không có → tự chọn theo độ dài phim gốc và độ dày tình tiết:

| Phim gốc | Video recap |
|---|---|
| ≤ 5 phút | 1–2 phút (không dài quá ~½ phim gốc) |
| 5–20 phút | 2–4 phút |
| 20–45 phút | 4–8 phút |
| 45–75 phút (~1 giờ) | 10–12 phút |
| 75 phút – 2 giờ | 12–16 phút |
| 2–3 giờ | 16–20 phút |
| > 3 giờ | 20–25 phút |

Ít tình tiết → lấy cận dưới; nhiều tuyến nhân vật / nhiều cú lật → cận trên. Quy đổi: ~7 đoạn và ~200 chữ mỗi phút
(TTS_SPEED 1.15) — vd phim gốc 1 giờ → recap 10–12 phút ≈ 70–85 đoạn, ~2.000–2.400 chữ. Kịch bản phải ĐỦ độ dài này
(đếm số đoạn trước khi đọc lời); không cắt ngắn vì phim dài. Ghi độ dài đã chọn + lý do 1 câu trong câu trả lời cuối.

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

- Câu chào FilmFever là ĐOẠN 2, ngay sau câu gây tò mò mở video (mục "Cấu trúc") — không đứng đầu video.
- Chọn câu chào: số tập trong tiêu đề / thông tin phần do người dùng (bot) đưa → phần đầu, phần giữa hay phần cuối; video
  có tập 1 mà không biết còn tập sau không → xem diễn biến cuối video: truyện khép lại → "Phim mới", còn bỏ ngỏ → "Tập đầu tiên".
  Phần cuối chỉ dùng khi chắc phim kết thúc trong video (tiêu đề ghi "tập cuối"/"hết"/"end", hoặc diễn biến khép lại rõ ràng).
- Câu kết khớp câu mở: "Phim mới" / "Tập cuối" → "Kết thúc phim"; "Tập đầu tiên" / "Tập tiếp theo" → "Kết thúc tập".
- Giữa video: 1 lần nếu recap < 3 phút, thêm 1 lần mỗi ~2–3 phút sau đó; ở chỗ chuyển cảnh/chuyển tuyến, KHÔNG chen vào cao
  trào hay ngay sau câu bỏ lửng (đoạn ngắn riêng hoặc câu cuối của một đoạn kể).
- Không rõ tên phim: thay `[Tên phim]` bằng cách gọi chung ("một bộ phim ngắn cực cuốn"), vd "FilmFever đây! Cơn sốt hôm nay là
  một bộ phim ngắn cực cuốn về …"; giữa video: "Bạn đang theo dõi bản recap cùng FilmFever."
- Không thêm số tập vào các câu này. Giữ nguyên chữ "FilmFever" (giọng Ngọc Huyền đọc thành "phim phi-vơ", phụ đề hiện đúng tên kênh).

## Cấu trúc (số đoạn theo độ dài đã chọn)

0. **Câu gây tò mò (đoạn 1 — câu ĐẦU TIÊN của video, trước câu chào):** 1–2 câu, ~5–8 giây: điều gây sốc / nghịch lý
   của phim, nói ra ngay cái giá / hiểm nguy. Không chào, không nhắc tên kênh. Ví dụ:
   "Cả Đại Minh bao năm không thắng nổi một trận lớn. Vậy mà một thanh niên đến từ tương lai lại chỉ cần đúng hai ngày
   để thay đổi tất cả."
1. **Câu chào FilmFever (đoạn 2):** câu mở ở bảng trên, đúng nguyên văn — ngắn, 3–5 giây. Vd sau câu trên:
   "FilmFever đây! Cơn sốt Thanh Niên Xuyên Không Về Sùng Trinh vẫn chưa hạ nhiệt!"
   Tiếp theo (đoạn 3, tuỳ phim): 1 đoạn đẩy hook sâu hơn trước khi vào bối cảnh, vd "Tần Thủy Hoàng lẽ ra đã chết ở
   Sa Khâu. Nhưng đêm đó… có một người từ hai nghìn năm sau xuất hiện, và kéo ông trở về từ cõi chết."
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
- Bình luận người kể vừa phải: "Phải nói, đây mới đúng là tâm thuật đế vương." (ngôi thứ nhất: suy nghĩ của nhân vật).
- Tên riêng nhất quán, viết đúng chính tả (phụ đề OCR có thể sai: đối chiếu nhiều dòng).
- Số viết bằng chữ khi đọc tự nhiên hơn ("ba mươi cân", "hai nghìn năm").

## Trung thực với phim

- Chỉ kể điều có trong phụ đề/khung hình. Được nhấn mạnh, không được bịa tình tiết hay kết cục.
- Nếu video là một phần (chưa hết phim) thì nói rõ là phần tiếp theo, không đoán kết.

## Chọn cảnh (`src`) — hình phải khớp lời kể

- `src` là mốc mm:ss trong video gốc nơi cảnh khớp lời kể. Tìm theo `subs.txt`: câu kể dựa vào câu thoại nào thì lấy mốc
  của câu thoại đó, sớm hơn 1–2 giây. Không ước lượng mốc theo tỉ lệ thời gian, không đoán.
- **Mỗi câu kể 1 cảnh:** đoạn có nhiều câu kể các sự việc ở những chỗ khác nhau trong phim → `src` là MẢNG mốc, mỗi câu
  1 mốc theo đúng thứ tự câu (`"src": ["12:04", "12:31", "13:10"]` cho đoạn 3 câu). Số mốc = số câu (kết thúc bằng . ? ! …)
  thì mỗi cảnh dài đúng bằng lúc đọc câu đó; khác số câu thì chia đều. Chỉ dùng 1 mốc khi cả đoạn kể cùng 1 cảnh liên tục.
  Đoạn dài hơn ~7 giây đọc mà chỉ 1 mốc → kiểm lại: cảnh có thật sự kéo dài suốt lời kể không.
- Cảnh khớp = đúng nhân vật đang được nhắc (nói tên ai thì thấy người đó), đúng hành động / sự kiện đang kể, đúng thời
  điểm (trước / sau cú lật). Câu trích thoại: đúng cảnh nhân vật nói câu đó.
- Câu thương hiệu FilmFever, câu bình luận chung: cảnh đẹp, rõ mặt nhân vật chính, hợp không khí đoạn đó.
- Tránh cảnh chuyển tiếp (màn đen, mờ, chữ chạy, logo) và cảnh trùng với đoạn liền trước.
- Video gốc gộp nhiều tập: mốc là thời điểm trong FILE đã tải (không phải trong từng tập).
- **Soát trước khi dựng (bắt buộc):** `node "$SK/scripts/scenes.cjs" --script script.json --src <phim gốc> --out <workdir>/scenes`
  → Read từng `scenes-NN.jpg`, đối chiếu nhãn `#đoạn.cảnh` với câu kể trong `scenes.txt`. Cảnh nào không khớp → tìm lại mốc
  trong `subs.txt` (hoặc lấy thêm khung hình quanh đó: `ffmpeg -ss <giây> -i <phim> -frames:v 1 -vf scale=480:-1 f.jpg`),
  sửa `src`, chạy lại `scenes.cjs` tới khi khớp hết rồi mới dựng.

## Định dạng script.json

```json
[
  { "src": "12:30", "rate": 215, "text": "Câu gây tò mò mở video…" },
  { "src": "00:05", "rate": 215, "text": "FilmFever đây! Cơn sốt hôm nay mang tên …" },
  { "src": "02:04", "text": "Đoạn kể cùng một cảnh liên tục." },
  { "src": ["05:10", "05:42", "06:15"], "text": "Câu một ở cảnh thứ nhất. Câu hai ở cảnh thứ hai. Câu ba ở cảnh thứ ba." }
]
```

`rate` (tuỳ chọn) đánh dấu đoạn cần đọc chậm, nhấn: mở đầu, câu thoại đắt, kết.
Với giọng máy chủ: đoạn có `rate` tăng tốc ít hơn (TTS_SPEED − 0.08). Với giọng Linh: là tốc độ đọc.
