# Thư viện nhạc nền (`assets/music/`)

Chọn **một** bản theo thể loại và nhịp của phim, truyền bằng `--music "$SK/assets/music/<file>"`.
Âm lượng tự cân (MUSIC_LUFS = -28), không cần chỉnh tay theo từng bản.

| File | Cảm giác | Nhịp | Hợp với phim |
|---|---|---|---|
| `Time_Back.mp3` | điện tử, dồn dập, hiện đại, cuốn | nhanh | xuyên không, hành động, báo thù, trả thù, tổng tài, "ngược" kịch tính; **bản người dùng đã duyệt** |
| `Volatile_Reaction.mp3` | điện tử, căng, giục giã | nhanh | hành động, rượt đuổi, khoa học viễn tưởng, đếm ngược |
| `Exhilarate.mp3` | rock/điện tử, phấn khích | nhanh | thể thao, phiêu lưu, lội ngược dòng, hài hành động |
| `Hitman.mp3` | trinh thám, lạnh, bí ẩn | vừa | sát thủ, điệp viên, gangster, phá án |
| `Interloper.mp3` | âm u, hồi hộp, chậm | chậm | âm mưu cung đấu, giật gân, bí ẩn, kinh dị nhẹ |
| `Five_Armies.mp3` | sử thi, trống trận, hùng tráng | vừa–nhanh | cổ trang, chiến tranh, đế vương, tiên hiệp |
| `Heroic_Age.mp3` | anh hùng, sử thi, ngắn (97 giây, tự lặp) | vừa | cổ trang, võ hiệp, hồi sinh/phục thù |
| `Crusade_-_Heavy_Industry.mp3` | sử thi tối, nặng | chậm–vừa | chiến tranh, tận thế, ma vương, bi tráng |
| `Unholy_Knight.mp3` | dark, kịch tính | vừa | huyền huyễn, ma pháp, phản diện mạnh |
| `Rynos_Theme.mp3` | nhẹ, ấm, kể chuyện | chậm | tình cảm gia đình, chữa lành, đời thường |

Cách chọn:
- Phim tình cảm/ngôn tình nhẹ nhàng: `Rynos_Theme`. Hài nhẹ: `Exhilarate`.
- Cổ trang nhưng dựng nhanh, giật: `Time_Back` hoặc `Volatile_Reaction`. Muốn trang nghiêm: `Five_Armies`.
- Không chắc: `Time_Back` (mặc định đã duyệt). Nói rõ với người dùng đã chọn bản nào và vì sao (1 câu).
- Người dùng muốn bỏ nhạc: `--music none`.

## Bản quyền (nhắc khi giao)

- Tất cả trừ `Time_Back`: Kevin MacLeod (incompetech.com), CC BY 4.0. Ghi nguồn khi đăng:
  `Music: "<Tên bài>" by Kevin MacLeod (incompetech.com), licensed under CC BY 4.0`
  (tên bài: Volatile Reaction, Exhilarate, Hitman, Interloper, Five Armies, Heroic Age,
  Crusade - Heavy Industry, Unholy Knight, Rynos Theme).
- `Time_Back`: "Time Back" của Bad Style, nhạc thương mại (tải từ YouTube 6utRlET4V6A). Dễ bị
  YouTube Content ID / Facebook rights manager nhận diện: tắt tiếng hoặc chia doanh thu. Khi đăng TikTok/
  Reels nên xuất `--music none` rồi gắn nhạc trong thư viện của ứng dụng.

Thêm bài mới: chép mp3 vào `assets/music/`, thêm một dòng vào bảng (cảm giác, nhịp, thể loại, giấy phép).
