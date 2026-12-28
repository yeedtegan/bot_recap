# Thư viện nhạc nền (`assets/music/`)

**Mặc định KHÔNG ghép nhạc nền** (video chỉ có lời dẫn). Chỉ dùng file này khi người dùng yêu cầu rõ có nhạc.

Chọn **một** bản theo thể loại và không khí CHÍNH của phim, truyền bằng `--music "$SK/assets/music/<file>"`.
Âm lượng tự cân (MUSIC_LUFS = -28): bài nào cũng nằm cùng một mức dưới giọng đọc, không chỉnh tay theo từng bản.

## Danh sách chính (kênh đã chọn theo thể loại — ưu tiên dùng)

| File | Bài | Hợp với phim |
|---|---|---|
| `For_Your_Future.mp3` | For Your Future (送给未来的你) | xuyên không, gia đình |
| `Else_-_Paris.mp3` | Else – Paris | sinh tồn, bí ẩn, giả tưởng |
| `Illusionary_Daytime.mp3` | Illusionary Daytime (幻昼) | bi kịch, tình cảm, nghị lực |
| `Asphyxia.mp3` | Asphyxia – 逆時針向 | tổng tài, chủ tịch giả nghèo |
| `Time_Back.mp3` | Bad Style – Time Back | kịch tính, hồi hộp, báo thù dồn dập; **bản người dùng đã duyệt** |
| `Fiction_Sad_Beat_Piano.mp3` | Fiction – Sad Beat Piano | tâm lý, kể chuyện, cảm động |
| `Nu_Cuoi_Cua_Co_Ay.mp3` | Nụ Cười Của Cô Ấy (她的微笑) | bí ẩn, cú twist |
| `Late_Night_Melancholy.mp3` | Late Night Melancholy | buồn, cô độc, bi kịch |
| `Limitless_Despair.mp3` | Limitless (Despair) – Seven.13 | hành động, trả thù |
| `Star_Sky_Remix.mp3` | Star Sky – Remix | siêu năng lực, chiến đấu |
| `Melody_of_the_Night_5.mp3` | The 5th Melody of the Night | tình cảm, kể chuyện |
| `Snowfall.mp3` | Snowfall – Øneheart (124 giây, tự lặp) | tâm lý, cảm động |
| `Memory_Reboot.mp3` | Memory Reboot | viễn tưởng, hành động |
| `Experience_Einaudi.mp3` | Experience – Ludovico Einaudi | cao trào cảm xúc |
| `Time_Hans_Zimmer.mp3` | Time – Hans Zimmer | kịch tính, phiêu lưu |

## Bổ sung (Kevin MacLeod, CC BY 4.0 — khi danh sách chính không hợp, hoặc cần nhạc ít rủi ro bản quyền)

| File | Cảm giác | Hợp với phim |
|---|---|---|
| `Volatile_Reaction.mp3` | điện tử, căng, giục giã | hành động, rượt đuổi, đếm ngược |
| `Exhilarate.mp3` | rock/điện tử, phấn khích | thể thao, lội ngược dòng, hài hành động |
| `Hitman.mp3` | trinh thám, lạnh, bí ẩn | sát thủ, điệp viên, gangster, phá án |
| `Interloper.mp3` | âm u, hồi hộp, chậm | âm mưu cung đấu, giật gân, kinh dị nhẹ |
| `Five_Armies.mp3` | sử thi, trống trận, hùng tráng | cổ trang, chiến tranh, đế vương, tiên hiệp |
| `Heroic_Age.mp3` | anh hùng, sử thi (97 giây, tự lặp) | võ hiệp, hồi sinh/phục thù |
| `Crusade_-_Heavy_Industry.mp3` | sử thi tối, nặng | chiến tranh, tận thế, ma vương |
| `Unholy_Knight.mp3` | dark, kịch tính | huyền huyễn, ma pháp, phản diện mạnh |
| `Rynos_Theme.mp3` | nhẹ, ấm, kể chuyện | chữa lành, đời thường |

Cách chọn:
- Theo thể loại / không khí chiếm phần lớn phim, không theo một cảnh lẻ. Ưu tiên danh sách chính
  (vd xuyên không cổ trang báo thù → `Limitless_Despair`; xuyên không làm ăn, gia đình ấm áp → `For_Your_Future`).
- Thể loại không có trong danh sách chính (cổ trang sử thi, ma pháp, sát thủ…) → bảng bổ sung.
- Phim nhiều phần (phần k/n): giữ cùng một bản cho mọi phần nếu biết bản đã dùng ở phần trước.
- Người dùng chỉ định bài / "không nhạc" → theo người dùng (`--music none`).
- Không chắc: `Time_Back.mp3`. Ghi trong câu trả lời cuối: bài đã chọn + lý do 1 câu.

## Bản quyền (nhắc khi giao)

- Bảng bổ sung: Kevin MacLeod (incompetech.com), CC BY 4.0 — ghi nguồn khi đăng:
  `Music: "<Tên bài>" by Kevin MacLeod (incompetech.com), licensed under CC BY 4.0`
  (tên bài: Volatile Reaction, Exhilarate, Hitman, Interloper, Five Armies, Heroic Age,
  Crusade - Heavy Industry, Unholy Knight, Rynos Theme).
- Danh sách chính: nhạc thương mại có bản quyền (tải từ YouTube). Dễ bị YouTube Content ID / Facebook rights manager
  nhận diện (tắt tiếng, chặn, chia doanh thu). Nhắc người dùng trong câu trả lời cuối; đăng TikTok / Reels có thể xuất
  `--music none` rồi gắn nhạc từ thư viện của ứng dụng.

Thêm bài mới: chép mp3 vào `assets/music/`, thêm 1 dòng vào bảng (bài, thể loại phim hợp, giấy phép).
