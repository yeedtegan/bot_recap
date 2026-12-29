---
name: youtube-studio-upload
description: Upload các video recap phim (FilmFever) lên YouTube bằng trình duyệt qua YouTube Studio, theo danh sách Google Sheet của bot recap — mỗi phim 1 danh sách phát, upload các phần liền mạch đã recap xong theo thứ tự sheet, đánh dấu vào sổ upload để không upload lại. Dùng khi người dùng muốn "upload recap lên YouTube", "đăng video recap lên kênh", "upload phim đủ tập", "upload bằng Claude / bằng trình duyệt".
---

# Upload video recap lên YouTube qua YouTube Studio (trình duyệt)

Cách thứ hai bên cạnh `npm run youtube-upload` (YouTube Data API). Hai cách dùng **chung** sổ upload
(`storage/youtube-upload/state.json` trên máy bot điều phối): video đã upload bằng cách này thì cách kia bỏ qua, và ngược lại.
Upload qua Studio không bị giới hạn ~6 video/ngày và để công khai được ngay (API thì bị khoá riêng tư khi chưa qua kiểm duyệt).

## 0. Điều kiện

- Máy đang chạy có trình duyệt **đã đăng nhập tài khoản sở hữu kênh YouTube** và một công cụ trình duyệt chọn được FILE để upload:
  - Playwright MCP (khuyên dùng, có thao tác `browser_file_upload`) — cài:
    `claude mcp add playwright -- npx @playwright/mcp@latest --browser chrome --user-data-dir ~/.config/yt-studio-chrome`;
    lần đầu người dùng tự đăng nhập Google trong cửa sổ đó (Google chặn đăng nhập → dùng cách dưới).
  - Hoặc Claude in Chrome (Chrome thật của người dùng); hộp chọn file của hệ điều hành thì dùng computer use.
  - Không có công cụ nào chọn được file → DỪNG, báo người dùng cài một trong hai, không tìm cách khác.
- Lệnh của bot (`--next-json`, `--mark`) chạy trên **máy bot điều phối** (nơi có sổ recap và sổ upload). Đặt
  `RUN` = cách chạy lệnh trong thư mục repo ở máy đó:
  - đang ở chính máy bot: `RUN='cd ~/bot_recap &&'` (hoặc thư mục repo hiện tại);
  - từ máy khác (vd Mac): chạy qua ssh bằng shell đăng nhập (để có `npm` của nvm / pm2 trong PATH):
    `ssh <user@vps-bot> 'bash -lc "cd ~/bot_recap && npm run -s youtube-upload -- <tham số>"'` — địa chỉ VPS lấy từ
    `YT_STUDIO_VPS` trong môi trường, không có thì hỏi người dùng. ssh phải vào được không cần mật khẩu (khoá ssh).
- Thư mục tạm `<tmp>` (scratchpad) để tải video về rồi xoá sau khi upload.

## 1. Lấy việc cần làm

```bash
$RUN npm run -s youtube-upload -- --next-json --limit <N>    # N mặc định 10 nếu người dùng không nói
```

JSON `jobs`: mỗi mục là một phim ĐỦ TẬP, theo thứ tự sheet:
- `film`, `playlist.title`, `playlist.playlistId` (null = chưa có danh sách phát), `privacy` (public / unlisted / private);
- `upload[]` theo thứ tự phần: `key`, `part`, `partCount`, `title`, `description`, `recapUrl`;
- `addToPlaylist[]`: phần đã upload nhưng chưa vào danh sách phát (`key`, `videoId`).

`jobs` chỉ gồm các phần LIỀN MẠCH từ phần 1 đã recap xong (phần sau chỗ còn đang recap / lỗi thì chờ lần sau) — không tự upload
phần nào ngoài `jobs`. `jobs` rỗng → báo "không có phần nào cần upload" (kèm file `csv` trong JSON để người dùng xem), dừng.

## Nhịp thao tác (BẮT BUỘC — giống người thật, tránh bị YouTube coi là bot)

- **Sau mỗi bước nhập dữ liệu** trên Studio (dán tiêu đề, dán mô tả, chọn file, chọn / tạo danh sách phát, chọn "không dành cho
  trẻ em", chọn chế độ hiển thị, bấm Tiếp / Lưu / Xuất bản…): đợi **ngẫu nhiên 5–20 giây** rồi mới làm bước tiếp:
  ```bash
  s=$((5 + RANDOM % 16)); echo "đợi ${s}s"; sleep $s
  ```
- **Sau khi upload xong 1 video** (đã xuất bản và đã `--mark`, bước 2.7–2.8): đợi **ngẫu nhiên 4–8 phút** rồi mới sang video kế
  (gọi Bash với `timeout` 600000):
  ```bash
  s=$((240 + RANDOM % 241)); echo "đợi $((s / 60))p$((s % 60))s trước video kế"; sleep $s
  ```
  Video cuối cùng của lần chạy thì không cần đợi. Phần được dùng lại (trùng tiêu đề, không upload) không tính là upload xong.
- Mỗi lần đợi tính lại số ngẫu nhiên mới (không dùng một con số cố định). Không gộp nhiều bước nhập vào một lần để bỏ qua lúc đợi.

## 2. Upload từng phần (đúng thứ tự, xong phần này mới sang phần sau)

Với mỗi phim, mỗi mục `upload[]` (nhớ đợi theo mục "Nhịp thao tác" ở trên):

1. Làm bước 2 (chống trùng) TRƯỚC; chỉ khi cần upload mới tải video: `curl -fL --retry 3 -o "<tmp>/<key không có ':'>.mp4" "<recapUrl>"` (kiểm file > 1 MB).
2. **Chống upload trùng** (bắt buộc, mỗi phần): mở **studio.youtube.com → Nội dung (Content)**, ô tìm kiếm / lọc theo đúng `title`.
   - Đã có video trùng tiêu đề (lần trước upload xong mà chưa `--mark`, upload tay, hoặc cách API đã upload) → KHÔNG upload:
     lấy ID video đó; chưa nằm trong danh sách phát của phim thì thêm vào (xem mục `addToPlaylist`), rồi sang bước 6.
   - Có **bản nháp (Draft)** / video đang xử lý trùng tiêu đề hoặc tên file `<key>` (lần trước upload dở) → mở tiếp bản nháp đó
     làm bước 4–5, KHÔNG upload file mới.
   - Không có → upload (bước 3). Không chạy song song với `npm run youtube-upload` (cách API) cùng lúc.
3. Studio → **Tạo (Create) → Tải video lên (Upload videos)** → chọn file vừa tải.
4. Trang **Chi tiết (Details)**:
   - Tiêu đề = `title` (xoá tên file Studio tự điền, dán đúng nguyên văn); Mô tả = `description`.
   - **Danh sách phát** (mỗi phim đúng 1 danh sách — KHÔNG tạo trùng):
     - `playlistId` có → tích chọn danh sách đúng tên `playlist.title`.
     - `playlistId` null → mở ô chọn danh sách phát, **tìm theo đúng tên `playlist.title` trước** (có thể đã tạo ở lần trước mà
       chưa ghi sổ, hoặc tạo tay): đã có → tích chọn nó, KHÔNG tạo mới. Chỉ khi không có mới "Tạo danh sách phát mới /
       New playlist", tên = `playlist.title`, chế độ = `privacy`, **"Thứ tự video mặc định" = "Ngày xuất bản (cũ nhất)"**
       (BẮT BUỘC — danh sách phát phải chạy từ Phần 1 tới phần cuối; mặc định của Studio là "mới nhất" làm phần cuối phát trước)
       → Tạo → tích chọn nó → Xong.
     - Danh sách đã có mà thứ tự KHÔNG phải "Ngày xuất bản (cũ nhất)" → Studio → Danh sách phát → mở danh sách đó → chỉnh sửa →
       đổi "Thứ tự video mặc định" thành "Ngày xuất bản (cũ nhất)" → Lưu.
     - Thấy nhiều danh sách cùng tên → chọn cái đầu, báo người dùng trong báo cáo cuối (không tự xoá).
   - Người xem: **"Không, nội dung này không dành cho trẻ em"**.
   - Các mục khác giữ mặc định.
5. **Tiếp (Next)** tới trang **Chế độ hiển thị (Visibility)** → chọn theo `privacy` (public = Công khai) → **Lưu / Xuất bản**.
   Không cần đợi YouTube xử lý HD / kiểm tra bản quyền xong. Chép **đường liên kết video** hiện trong hộp thoại
   (`https://youtu.be/<videoId>`) trước khi đóng.
6. `playlistId` còn null (dù vừa tạo mới hay dùng lại danh sách có sẵn): mở Studio → **Danh sách phát (Playlists)**, mở danh sách
   đúng tên → lấy ID trong đường dẫn (`list=PL…`). BẮT BUỘC truyền `--playlist-id` ở bước 7 — thiếu thì `--mark` báo lỗi
   (sổ phải biết ID để lần sau chọn đúng, không tạo trùng); khi đó lấy ID rồi chạy lại `--mark`, KHÔNG upload lại.
7. Ghi sổ NGAY (bước bắt buộc — không ghi thì lần sau upload lại):
   ```bash
   $RUN npm run -s youtube-upload -- --mark "<key>" --video-id <videoId> [--playlist-id <PL…>]
   ```
   Lỗi (sai key / ID) → sửa rồi chạy lại lệnh, không upload lại video.
8. Xoá file tạm của phần này.
9. Còn video cần upload → đợi ngẫu nhiên 4–8 phút (mục "Nhịp thao tác") rồi mới sang phần kế.

Mục `addToPlaylist[]`: Studio → mở video `videoId` → Chi tiết → Danh sách phát → **đã tích sẵn `playlist.title` thì giữ nguyên**
(không thêm lần 2), chưa thì tích chọn → Lưu, rồi `--mark "<key>" --video-id <videoId>` (cùng ID).

## 3. Dừng lại và báo người dùng khi

- Trang đăng nhập Google, xác minh danh tính / CAPTCHA, cảnh báo tài khoản: không tự đăng nhập, không nhập mật khẩu.
- Studio báo hết giới hạn upload trong ngày / kênh bị hạn chế tính năng.
- Không chắc một video đã xuất bản hay chưa → kiểm trong mục Nội dung trước, không upload thử lại cho chắc.
- Không đổi cài đặt kênh, không xoá / sửa video khác ngoài video vừa upload.

## 4. Báo cáo cuối

Số video đã upload, mỗi dòng: `<film> | Phần k → https://youtu.be/<id>`; danh sách phát mới tạo (link); phim còn chờ / lỗi
(nếu có); đường dẫn file danh sách `csv`. Nhắc: nhạc nền thương mại có thể bị Content ID nhận diện (xem trong Studio → Nội dung →
cột Hạn chế).
