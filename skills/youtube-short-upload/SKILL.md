---
name: youtube-short-upload
description: Upload chuỗi short 90 giây (FilmFever, do bot làm bằng skill recap-short) lên YouTube Shorts bằng trình duyệt qua YouTube Studio, theo Google Sheet TỪ DƯỚI LÊN — phim dưới cùng trước, trong mỗi phim short 1 → cuối; mỗi phim 1 danh sách phát short riêng; ghi sổ để không upload lại. Dùng khi người dùng muốn "upload short", "upload recap short", "đăng short lên kênh", "tiếp tục upload short". Recap dài (phim đủ tập) thì dùng skill youtube-studio-upload.
---

# Upload chuỗi short 90 giây lên YouTube (YouTube Studio)

**Đọc `../youtube-studio-upload/SKILL.md` trước** (cùng thư mục `skills/`): mục "0. Điều kiện" (trình duyệt, `RUN`, địa chỉ VPS),
"Nhịp thao tác" và "3. Dừng lại" áp dụng NGUYÊN VẸN ở đây. File này chỉ ghi phần khác. Không dùng lệnh `youtube-upload` (sổ recap dài).

| | Recap dài | Short (skill này) |
|---|---|---|
| Lệnh | `npm run -s youtube-upload` | `npm run -s youtube-short` |
| Thứ tự phim | trên → dưới | **dưới → trên** |
| Tiêu đề | `<phim> \| Phần k` | `<phim> \| Short k` hoặc `<phim> \| Phần p – Short k` |
| Danh sách phát | `<phim>` | `<phim> \| Short` (riêng, không thêm short vào danh sách recap dài) |
| Sổ | `state.json` | `short-state.json` |

## 1. Lấy việc cần làm

```bash
$RUN npm run -s youtube-short -- --next-json --limit <N>    # N mặc định 10
```

- `jobs` ĐÃ đúng thứ tự: phim dưới cùng của sheet trước, trong phim đi từ short đầu → cuối (để người xem theo được truyện). Làm
  lần lượt từ trên xuống trong JSON, **không tự đảo, không bỏ qua, không upload short ngoài `jobs`**.
- Mỗi `upload[]`: `key` (dạng `yt:<id>#<k>`), `title`, `description`, `recapUrl`; `playlist.title`, `playlist.playlistId` (null = sổ chưa có), `privacy`.
- `<phim>` trong tiêu đề là tên rút gọn tiếng Việt lấy từ dàn ý (đúng tên giọng đọc nói trong short), có thể khác tên trên sheet — dùng nguyên văn.
- Mỗi phim chỉ gồm các short liền mạch đã xong; short đang làm / lỗi chặn các short sau của phim đó, các phim phía trên vẫn upload.
- `jobs` rỗng → chạy `$RUN npm run -s youtube-short` (in từng phim đang chờ short nào), báo người dùng rồi dừng.
- Báo `Missing script` → máy bot chưa có code mới: báo người dùng `git pull` trên máy đó, dừng.

## 2. Upload từng short (xong short này mới sang short sau)

1. **Chống trùng** (bắt buộc): Studio → Nội dung → tab **Shorts**, lọc theo đúng `title`; không thấy thì xem cả tab **Video** (video
   mới upload có thể chưa được xếp sang Shorts).
   - Trùng tiêu đề và đã đăng → KHÔNG upload; lấy ID, thêm vào danh sách phát short nếu chưa có, sang bước 6.
   - Bản nháp trùng tiêu đề / tên file → mở tiếp bản nháp đó, không upload file mới.
2. Tải file: `curl -fL --retry 3 -o "<tmp>/<key, thay ':' và '#' bằng '_'>.mp4" "<recapUrl>"`, rồi kiểm:
   `ffprobe -v error -select_streams v:0 -show_entries stream=width,height:format=duration -of default=nw=1 <file>` → phải là video
   **dọc và ≤ 180 giây** thì YouTube mới xếp vào Shorts. Sai → KHÔNG upload, dừng phim này, báo người dùng, sang phim kế.
   `curl` báo 404 → file đã bị xoá trên máy bot: cũng dừng phim này và báo.
3. Studio → Tạo → Tải video lên → chọn file.
4. Trang **Chi tiết**:
   - Tiêu đề = `title`, mô tả = `description`: xoá chữ Studio tự điền, dán đúng nguyên văn (giữ `#Shorts`).
   - Danh sách phát: `playlistId` có → tích đúng `playlist.title`. null → **tìm đúng tên trước**, đã có thì tích chọn, không có mới tạo:
     tên = `playlist.title`, chế độ = `privacy`, **"Thứ tự video mặc định" = "Ngày xuất bản (cũ nhất)"** (để phát từ short 1).
     Tên phải có đuôi `| Short` — đừng chọn nhầm danh sách recap dài cùng phim.
   - Người xem: **"Không, nội dung này không dành cho trẻ em"**. Mục khác giữ mặc định.
5. Tiếp → … → **Chế độ hiển thị** theo `privacy` → Xuất bản. Chép ID: link là `youtube.com/shorts/<ID>` hoặc `youtu.be/<ID>` (11 ký tự).
   Hộp thoại hiện "Xử lý video" thay vì "Đã đăng video" → vào Nội dung kiểm tra đã đúng `privacy` chưa, không upload lại.
6. `playlistId` null → lấy ID danh sách phát (`PL…`) trong Studio → Danh sách phát. Mỗi phim chỉ cần lấy 1 lần.
7. **Ghi sổ NGAY** (không ghi thì lần sau upload trùng):
   ```bash
   $RUN npm run -s youtube-short -- --mark "<key>" --video-id <ID> [--playlist-id <PL…>]
   ```
   Phải thấy `✅ đã ghi` với đúng tiêu đề. Lỗi → sửa tham số rồi chạy lại lệnh, không upload lại video.
8. Xoá file tạm. Còn short → đợi ngẫu nhiên 4–8 phút rồi mới sang short kế.

## Mẹo khi dùng Playwright MCP

- Chỉ chọn được file nằm trong thư mục làm việc: đặt `<tmp>` = `<repo>/.playwright-mcp/yt-upload-tmp/` (đã gitignore), xong thì xoá.
- Sau khi xuất bản, Studio hay giữ hộp thoại cũ → mở lại trang tổng quan kênh rồi bấm menu "Nội dung", đừng vào thẳng `/videos/upload`.
- Trước khi sửa / tích danh sách phát, kiểm tên đang hiện đúng là danh sách cần.

## 3. Báo cáo cuối

Số short đã upload, mỗi dòng: `<title> → https://youtube.com/shorts/<ID>`; danh sách phát mới tạo (link); phim đang chờ short nào / lỗi gì;
đường dẫn `csv`; phim và short kế tiếp của lượt sau.
