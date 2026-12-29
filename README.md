# bot_recap — bot Telegram recap phim FilmFever

Tách từ repo `generate_video`: chỉ phần recap phim. Claude Code CLI (`claude -p`) làm theo skill recap: tải video, lấy lời thoại, viết kịch bản, đọc lời, nhạc nền, dựng video dọc 9:16. Bot dùng trong **chat riêng** (người có trong `ADMINS` / `BOT_USERS`), gửi link video recap vào chat riêng của họ.

## Chức năng

- **🎬 Recap phim (vi) / (en)**: gửi link phim (dòng 1) và yêu cầu thêm (dòng 2, tuỳ chọn). Bot xếp hàng, recap ngay trên máy bot rồi gửi link.
  - vi: skill `recap-phim`, giọng Ngọc Huyền.
  - en: skill `recap-reel-en`, giọng Christopher.
- **🍪 Cookies FB/YouTube**: admin gửi file cookies cho yt-dlp. Recap đang chờ cookies sẽ chạy tiếp. Bot báo khi cookies sắp hết hạn.
- **📋 Trạng thái recap**: hàng đợi, danh sách theo Google Sheet, recap-worker, kho tài khoản Claude.
- **🔎 Tìm link recap**: gửi link video gốc (1 hoặc nhiều link trong 1 tin, tối đa 30) → bot trả link video recap theo sổ Google
  Sheet, hoặc trạng thái nếu chưa xong (máy tải đang tải / chờ worker / đang recap / lỗi / chưa có trong danh sách). Mọi dạng
  link của cùng video đều ra cùng kết quả. Gửi tiếp link khác thoải mái; bấm nút khác để thoát.
- **Recap theo Google Sheet** (`RECAP_SHEET_URL`):
  - Bot đọc trang "film recap" mỗi lần tối đa 10 link mới. Worker nhận hết việc thì đọc tiếp; hết link mới thì 10 phút đọc lại một lần.
  - Bot giao việc cho **recap-worker** (máy phụ). Xong thì gửi thông báo (chat riêng ADMINS + BOT_USERS, hoặc `NOTIFY_CHAT_IDS`): `🎬 Phim <tên> phần <k>: <link>` (phim chỉ có 1 link thì không ghi phần).
  - Sổ `storage/recap-sheet/state.json` giữ các link đã xử lý, nên không recap lại.
  - API tra link: `GET /dist/recap?link=<link video gốc>` (header `Authorization: Bearer <RECAP_API_TOKEN hoặc DIST_TOKEN>`)
    trả `{found, status, recapUrl, title, episode, …}`. `status`: `queued` (chưa xong; `task` = `pending` chờ worker /
    `leased` đang recap), `done` (có `recapUrl`), `failed` (có `error`). Link chưa có trong sổ → 404. Mọi dạng link YouTube
    của cùng video (youtu.be, `watch?v=`, `shorts/`, có `&t=`…) đều ra cùng kết quả.
  - Tra nhiều link một lần: `POST /dist/recap/lookup` với body `{"links": ["…", "…"]}` (tối đa 500) → `{"results": [...]}`
    cùng thứ tự; mỗi mục giống kết quả tra 1 link (chưa có trong sổ → `found: false`; link sai → `error`).

**Sổ luôn khớp sheet:** mỗi lần đọc sheet (và ít nhất 30 phút một lần, kể cả khi hàng đợi còn việc), bot cập nhật số dòng, tên
phim, nhãn tập, số phần của mọi link đã có trong sổ theo sheet hiện tại. Chèn / xoá / đổi chỗ dòng trên sheet thì tra theo dòng
vẫn đúng sau tối đa 30 phút. Bot nhận diện link theo video nên đổi dòng không làm recap trùng hay sót.

**Link lỗi chạy lại khi khởi động lại bot điều phối:** lúc khởi động, bot bỏ các link lỗi khỏi sổ rồi đọc sheet ngay, nên các
link đó được recap lại (theo thứ tự trên sheet, theo lô). Mặc định không chạy lại link có video gốc đã bị xoá / riêng tư
(`unavailable`); `RECAP_RETRY_FAILED=all` để chạy lại cả loại đó, `RECAP_RETRY_FAILED=off` để giữ nguyên lỗi.

- **Chuỗi short 90 giây theo Google Sheet** (`RECAP_SHORT_TAB` — tên trang, được trùng trang recap dài
  `film recap`: sổ riêng nên mọi link được làm chuỗi short lần lượt TỪ CUỐI danh sách lên (trong 1 phim vẫn phần 1 → phần cuối),
  độc lập với recap dài; cùng 1 link thì máy tải chỉ
  giữ 1 file, bên xong trước để bên kia xoá. Sai tên trang → báo lỗi, không đọc nhầm trang đầu của file; skill
  `skills/recap-short`, không đụng skill recap dài). Mỗi link (video dài) làm 2 bước:
  1. Việc `recap-short-outline`: worker kéo cả video, đọc lời thoại, nộp `outline.json` — dàn ý chia video thành N short theo
     mạch truyện (mỗi short ≈ 8–15 phút phim), ngôi kể + nhân vật chung. Bot gửi `📝 Dàn ý <phim>: N short — …`.
  2. N việc `recap-short`: mỗi việc 1 đoạn `[start, end]` + bối cảnh từ dàn ý (vị trí trong chuỗi → câu chào / câu kết). Worker chỉ
     cắt đúng đoạn đó từ máy tải (ffmpeg đọc qua HTTP Range, không kéo cả video) rồi làm short → bot gửi `🎬 Short <phim> k/N: <link>`,
     hết chuỗi gửi `✅ Xong chuỗi short …`. Video gốc giữ ở máy tải tới khi mọi short xong / lỗi hẳn.
  - Sổ riêng `storage/recap-short/state.json`; mỗi lần đọc lấy `RECAP_SHORT_BATCH` link (mặc định 1). Sheet khác: `RECAP_SHORT_SHEET_URL`
    (mặc định `RECAP_SHEET_URL`).
  - 1 short lỗi hết lượt thử → báo riêng short đó, short khác vẫn làm. Khởi động lại bot điều phối → làm lại các short lỗi (short đã
    xong giữ nguyên); link lỗi ở bước dàn ý thì lập dàn ý lại.
  - Worker cần `git pull` (có skill `recap-short`) mới nhận 2 loại việc này; worker chưa cập nhật chỉ nhận recap dài.
    Tách worker theo loại việc: `RECAP_WORKER_KINDS=recap` (chỉ recap dài) | `short` (chỉ chuỗi short) | `all` (mặc định, cả hai —
    hai loại xếp chung 1 hàng theo thứ tự vào sheet, nên 1 chuỗi short dài có thể chiếm hết luồng của worker `all`).

## Upload YouTube (chạy tay trên máy bot điều phối)

`npm run youtube-upload` (`scripts/youtube-upload.ts`):
1. Đọc sheet từ trên xuống, ghép link recap trong sổ `storage/recap-sheet/state.json`, ghi
   `storage/youtube-upload/danh-sach.csv`: tên phim, phần (thứ tự trong sheet), link gốc, link recap, trạng thái, link YouTube,
   danh sách phát.
2. Mỗi phim upload các phần **liền mạch từ phần 1** (thứ tự trên sheet) đã recap xong, dừng ở phần đầu tiên chưa xong. Ví dụ phần
   1–3 xong, 4–6 chưa, 7–8 xong thì upload 1–3; khi 4–6 xong thì upload tiếp 4–8. Tạo danh sách phát (1 lần cho mỗi tên phim), upload
   theo thứ tự (`<Tên phim> | Phần k`, chế độ `YT_PRIVACY`, mặc định public) rồi thêm vào danh sách phát. Sheet thêm phần
   mới sau này thì upload tiếp vào cùng danh sách phát.
3. Sổ `storage/youtube-upload/state.json` đánh dấu video đã upload, nên chạy lại không upload lại.
4. Chống trùng cả khi sổ chưa ghi (lần trước dừng giữa chừng, upload qua Studio chưa ghi sổ, upload tay): trước khi tạo danh sách
   phát thì tìm danh sách cùng tên trên kênh để dùng lại; trước khi upload thì tìm video cùng tiêu đề trên kênh để dùng lại; không
   thêm một video vào danh sách phát hai lần.

Tham số: `--dry-run` (chỉ ghi danh sách và in kế hoạch), `--limit N` (upload tối đa N video lần này).

Cài lần đầu:
1. Google Cloud Console: tạo dự án, bật **YouTube Data API v3**. Màn hình đồng ý OAuth: loại External, thêm tài khoản sở hữu kênh
   vào Test users, rồi **Publish app** (để Testing thì refresh token hết hạn sau 7 ngày).
2. Tạo OAuth client loại **Desktop app**, ghi `YT_CLIENT_ID`, `YT_CLIENT_SECRET` vào `.env`.
3. `npm run youtube-upload -- --auth`, mở link in ra, đăng nhập tài khoản sở hữu kênh. Chạy trên VPS thì mở đường hầm từ máy có
   trình duyệt trước: `ssh -L 8765:127.0.0.1:8765 <vps>`. Chép dòng `YT_REFRESH_TOKEN=…` vào `.env`.

Giới hạn của YouTube:
- Hạn mức mặc định 10.000 đơn vị/ngày, mỗi video tốn 1.600, nên khoảng **6 video/ngày**. Hết hạn mức thì script dừng, hôm sau chạy
  lại để làm tiếp. Muốn nhiều hơn thì xin tăng hạn mức trong Google Cloud.
- Dự án chưa qua kiểm duyệt (audit) của YouTube: video upload qua API bị **khoá ở chế độ riêng tư** dù gửi public. Bật công khai
  tay trong YouTube Studio, hoặc nộp đơn kiểm duyệt cho dự án.

### Upload bằng Claude qua trình duyệt (YouTube Studio)

Skill `skills/youtube-studio-upload`: Claude mở YouTube Studio trong trình duyệt đã đăng nhập kênh, upload từng phần, tạo hoặc chọn
danh sách phát, để công khai, rồi ghi sổ. Cách này không bị giới hạn ~6 video/ngày và không bị khoá riêng tư như API. Dùng chung sổ
`storage/youtube-upload/state.json` với cách API, nên dù upload bằng cách nào cũng không bị trùng.
- Lệnh skill dùng (chạy trên máy bot điều phối, hoặc qua `ssh`):
  - `npm run -s youtube-upload -- --next-json [--limit N]`: JSON các phần cần upload (tiêu đề, mô tả, danh sách phát, link recap).
  - `npm run -s youtube-upload -- --mark <key> --video-id <id> [--playlist-id <PL…>]`: ghi phần đã upload.
- Chạy trên máy có trình duyệt (vd Mac), không chạy trên VPS. Cần một công cụ trình duyệt chọn được file:
  Playwright MCP (`claude mcp add playwright -- npx @playwright/mcp@latest --browser chrome --user-data-dir ~/.config/yt-studio-chrome`,
  lần đầu tự đăng nhập Google trong cửa sổ đó) hoặc Claude in Chrome kèm computer use.
- Cài skill cho Claude Code trên máy đó: `ln -s <repo>/skills/youtube-studio-upload ~/.claude/skills/`, rồi nói với Claude
  "upload các phim recap lên YouTube" (cho Claude địa chỉ ssh của VPS bot).

### Upload chuỗi short 90 giây

Skill `skills/youtube-short-upload`: upload qua YouTube Studio như trên, theo sheet **từ dưới lên** (cùng thứ tự bot làm short), trong mỗi phim
đi từ short đầu tới cuối và dừng ở short đầu tiên chưa xong. Tên phim trên YouTube = tên rút gọn tiếng Việt trong dàn ý. Danh sách phát riêng `<Tên phim> | Short`, sổ riêng
`storage/youtube-upload/short-state.json`.
- `npm run youtube-short`: xem phim nào đã upload / sẵn sàng / đang chờ (kèm `storage/youtube-upload/danh-sach-short.csv`).
- `npm run -s youtube-short -- --next-json [--limit N]`, `-- --mark "<key>" --video-id <id> [--playlist-id <PL…>]`: lệnh skill dùng.
- Cài: `ln -s <repo>/skills/youtube-short-upload ~/.claude/skills/` (cần cả `youtube-studio-upload`), rồi nói "upload short lên YouTube".

## Máy tải video gốc (fetch-server)

VPS hay bị YouTube chặn ("Sign in to confirm you're not a bot") và cookie chết nhanh. Máy có IP nhà tải thay:
1. Bot điều phối đọc sheet; link thuộc nguồn của máy tải (mặc định YouTube) **chưa giao worker** mà gửi sang máy tải.
2. Máy tải xếp hàng, tải **2 video song song** (`FETCH_SERVER_CONCURRENCY`), chất lượng tốt nhất, tối đa 1080p (`FETCH_SERVER_MAX_RES`).
3. Video xong thì bot điều phối mới giao việc cho worker, kèm link file trên đúng máy đã tải. Worker kéo file về (tải tiếp khi
   đứt mạng), `download.sh` dùng luôn file đó, không gọi yt-dlp, không cần cookie.
4. Bot điều phối luôn giữ số video chờ sẵn = số luồng recap đang online (video đang tải + việc đã giao chưa ai nhận).
5. Nhận video recap (hoặc việc lỗi hẳn) thì báo máy tải xoá video gốc. Máy tải báo video không còn thì báo lỗi luôn. Link máy tải nhận thì **không bao giờ giao worker tự tải**:
   - Máy tải lỗi (vd YouTube chặn "not a bot") → `FETCH_SERVER_RETRY_MIN` (10) phút sau nhờ tải lại, mãi tới khi được; báo "máy tải bị
     YouTube chặn — cần cookie" (mỗi máy ≤ 1 lần / 2 giờ). Đang tải lâu cũng cứ đợi (máy tải tự huỷ lượt tải quá 2 giờ rồi nhờ lại).
   - Worker không kéo được file từ máy tải (máy tải mất file / không với tới) → worker báo lỗi `SOURCE_MISSING`, bot rút việc, nhờ máy tải
     tải lại rồi giao lại.
   - Việc sổ cũ đã giao worker tự tải mà chưa ai nhận / worker đứng đợi cookies → rút lại, đưa qua máy tải.
   Link không máy tải nào nhận (`sites`) thì vẫn giao worker như cũ.

Nhiều máy tải: chép `fetch-servers.example.json` thành `fetch-servers.json`, điền máy + token, rồi đặt
`FETCH_SERVERS_FILE=./fetch-servers.json` trong `.env` bot điều phối. Mỗi máy có `sites` riêng (youtube, facebook, tiktok, all, tên
miền). Bot chia link cho máy nhận nguồn đó và đang giữ ít việc nhất; máy không với tới thì sang máy kế.

**Cài máy tải** (Mac / Linux có IP nhà, nên nối Tailscale cùng mạng với bot và worker):
```bash
git clone <repo> && cd bot_recap && npm install
brew install yt-dlp ffmpeg              # hoặc apt install ffmpeg && pip install -U yt-dlp
echo 'FETCH_SERVER_TOKEN=<bí mật ≥16 ký tự>' >> .env
echo 'FETCH_SERVER_HOST=<ip tailscale máy này>' >> .env
pm2 start npm --name fetch-server -- run fetch-server && pm2 save
curl http://<ip tailscale>:8795/health   # {"ok":true}
```
Rồi ở bot điều phối đặt `FETCH_SERVER_URL` + `FETCH_SERVER_TOKEN` (hoặc `FETCH_SERVERS_FILE`) và khởi động lại bot. Worker không cần
cấu hình thêm, nhưng phải với tới máy tải (cùng Tailscale) và chạy code mới.

Máy tải trên **Windows** (chạy nền bằng Task Scheduler, tự chạy lại khi lỗi / khi đăng nhập): clone repo, mở PowerShell
**Run as Administrator** trong thư mục repo:
```powershell
$env:TS_AUTHKEY = "tskey-auth-…"   # tuỳ chọn: cài + vào mạng Tailscale bằng auth key (hoặc -TailscaleAuthKey)
powershell -ExecutionPolicy Bypass -File scripts\windows\fetch-server.ps1 setup -Concurrency 1 -CookiesBrowser firefox
powershell -ExecutionPolicy Bypass -File scripts\windows\fetch-server.ps1 status    # start | stop | restart | logs | uninstall
```
`setup` cài + kết nối Tailscale bằng auth key (máy chưa vào mạng; tên máy `fetch-<tên máy>`, đổi bằng `-TailscaleHostname`),
cài Node / yt-dlp / ffmpeg (winget) nếu thiếu, `npm ci`, ghi `FETCH_SERVER_*` vào `.env` (host mặc định IP Tailscale, token
giữ cũ hoặc tự tạo), mở tường lửa, tạo tác vụ `RecapFetchServer`, rồi in dòng khai cho `fetch-servers.json`. Mặc định chạy khi đăng
nhập; `-AtStartup` chạy khi bật máy (không cần đăng nhập, nhưng không đọc được cookie trình duyệt — dùng `-CookiesFile`). Chrome / Edge
trên Windows mã hoá cookie kiểu App-Bound nên yt-dlp thường không đọc được: dùng Firefox hoặc file cookies. Không đặt
`FETCH_SERVER_COOKIES_BROWSER` lẫn `FETCH_SERVER_COOKIES` → máy tải tự dùng cookie của **mọi profile Firefox** (`firefox:*`, profile mặc định
trước; `none` → tắt). **Nhiều tài khoản YouTube**: mỗi tài khoản 1 profile Firefox (`firefox.exe -P` → Create Profile → mở profile đó
đăng nhập YouTube, rồi `fetch-server.ps1 restart`) — tài khoản đang dùng bị chặn / giới hạn tốc độ ("rate-limited… try again later")
thì máy tải tự chuyển sang profile kế. Chọn profile theo tên: `FETCH_SERVER_COOKIES_BROWSER=firefox:default-release,firefox:phu`. Log:
`storage\fetch-server-logs\fetch-server.log`.

YouTube báo `Sign in to confirm you're not a bot` ở máy tải → cho máy tải đọc cookie thẳng từ trình duyệt (luôn là cookie mới nhất,
không lo file cookie chết): đăng nhập tài khoản YouTube **phụ** trên Chrome của máy tải, thử trước
`yt-dlp --cookies-from-browser chrome --skip-download --print title "<link>"` (macOS hỏi Keychain → "Always Allow"), rồi đặt
`FETCH_SERVER_COOKIES_BROWSER=chrome` (profile khác: `chrome:Profile 1`; hoặc `firefox`, `safari`) trong `.env` và khởi động lại
fetch-server.

**Nhiều file cookies — file này lỗi thì chuyển sang file khác**: `FETCH_SERVER_COOKIES` nhận nhiều file (`a.txt,b.txt`) hoặc 1 **thư mục**
(mọi `*.txt` trong đó, đọc lại mỗi lượt tải — thả file mới vào là dùng, không cần khởi động lại); `FETCH_SERVER_COOKIES_BROWSER` cũng
nhận nhiều trình duyệt / profile (`firefox,chrome:Profile 1`). Tất cả gộp thành 1 danh sách (trình duyệt trước, rồi file): máy tải dùng
1 nguồn tới khi lỗi (YouTube chặn "not a bot", không đọc được cookie, 429) → đánh dấu nguồn đó lỗi, nghỉ
`FETCH_SERVER_COOKIES_COOLDOWN_MIN` (60) phút, **tải lại ngay bằng nguồn kế**. File lỗi được thay (lưu đè file mới) → dùng lại ngay.
Mọi nguồn đều lỗi → việc báo lỗi, bot điều phối báo "máy tải bị YouTube chặn" và nhờ lại sau. Xem nguồn nào đang dùng / đang lỗi:
`npm run -s fetch-status` (dòng 🍪) hoặc log máy tải.

**Chế độ chỉ phát file**: `FETCH_SERVER_SERVE_ONLY=true` trong `.env` máy tải (rồi khởi động lại fetch-server) → máy tải chỉ phát link
các video đã tải sẵn cho worker kéo về (`/files/…`, hỏi trạng thái, xoá vẫn chạy), **không nhận tải video mới**: `POST /fetch` với
video chưa có trả 503 `serve_only`, bot điều phối chuyển sang máy tải kế (hết máy thì đợi rồi nhờ lại). `/health` báo
`serveOnly`. Không cần yt-dlp / ffmpeg ở chế độ này. Dùng khi muốn ngừng tải trên máy đó mà vẫn giữ video đang chờ worker lấy.

## Tài khoản Claude

Bot điều phối recap **tự chia tài khoản Claude** cho các recap-worker, không dùng kho của bot cũ:
- Khai token trong `.env` của máy bot: `CLAUDE_CLI_OAUTH_TOKENS=tok1,tok2,...` (mỗi tài khoản 1 token, tạo bằng `claude setup-token`). Sửa `.env` là có hiệu lực, không cần khởi động lại.
- Worker tự mượn qua API của bot (`/dist/claude/*`, cùng `DIST_COORDINATOR_URL` + `DIST_TOKEN`), không cần cấu hình gì thêm. Mỗi lượt recap mượn 1 tài khoản, ưu tiên tài khoản đang rảnh và còn nhiều lượt nhất. Tài khoản hết lượt thì mọi worker cùng bỏ qua tới giờ đặt lại.
- Chính bot (nút recap) cũng mượn từ kho này. Nút 📋 hiện từng tài khoản: đã dùng bao nhiêu %, đang cho máy nào mượn.

Tài khoản bị tổ chức tắt quyền (`Your organization has disabled Claude subscription access for Claude Code`): kho **loại hẳn**
tài khoản đó (ghi `storage/claude-disabled.json`, khởi động lại vẫn loại), lượt đang chạy đổi sang tài khoản khác, nhóm Telegram
nhận tin xin tài khoản mới — thêm token mới (`claude setup-token`) vào `CLAUDE_CLI_OAUTH_TOKENS`, bỏ token cũ. Dùng lại token cũ (admin
đã bật lại): xoá dòng id của nó trong `storage/claude-disabled.json` rồi khởi động lại bot.
Kho chưa có token hoặc worker không với tới bot thì máy đó dùng `CLAUDE_CLI_OAUTH_TOKENS` của chính nó, không có nữa thì dùng tài khoản `claude` đăng nhập sẵn.

## Máy chủ TTS Ngọc Huyền (VieNeu-TTS)

Skill `recap-phim` đọc giọng qua máy chủ VieNeu-TTS (CPU, ONNX; trên Windows chạy được cả GPU NVIDIA) — mặc định `http://207.148.72.198:8000/tts`. Cài / chạy trên
máy Linux (root, không cần sudo; cần curl, git):

```bash
bash scripts/setup_and_run_vieneu_api.sh [start]   # cài (uv, clone VieNeu-TTS vào /root/AI/VieNeu-TTS) + chạy nền, nghe 0.0.0.0:8000
bash scripts/setup_and_run_vieneu_api.sh status    # còn chạy không + GET /queue
bash scripts/setup_and_run_vieneu_api.sh logs | restart | stop
```

Windows (PowerShell, nên "Run as Administrator" để mở tường lửa; chạy nền bằng Task Scheduler tác vụ `RecapVieneuTts`, tự chạy lại khi lỗi;
dùng chung `api_server.py` lấy từ script `.sh` trên):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\vieneu-tts.ps1 setup [-Dir C:\AI\VieNeu-TTS] [-Port 8000] [-Workers 1] [-Device auto|gpu|cpu] [-AtStartup]
powershell -ExecutionPolicy Bypass -File scripts\windows\vieneu-tts.ps1 status | logs | restart | stop | uninstall
```

Windows cấu hình bằng tham số của `setup` (không đọc env `VIENEU_*`): `-Dir`, `-ListenHost` (mặc định IP Tailscale, không có thì 0.0.0.0), `-Port`,
`-Workers`, `-QueueMax`, `-QueueTimeout`, `-AtStartup` (chạy khi bật máy). Chạy lại `setup` giữ cấu hình đã lưu, chỉ đổi tham số ghi ra;
muốn về mặc định thì `uninstall` rồi `setup` lại.

GPU trên Windows: `-Device auto` (mặc định) thấy GPU NVIDIA thì cài torch CUDA (tải vài GB), đọc thử 1 câu, không chạy được thì tự về CPU;
`gpu` = bắt buộc GPU, lỗi thì dừng; `cpu` = chỉ CPU. Cần RTX 20 / GTX 16 trở lên và driver mới, mỗi worker khoảng 1 GB VRAM.
Kết quả được lưu; đổi card / cập nhật driver xong thì chạy lại `setup -Device auto`. Đang chạy bằng gì: `GET /health` (`device`: `cuda` / `cpu`).

Env (Linux): `VIENEU_DIR`, `VIENEU_HOST`, `VIENEU_PORT`, `VIENEU_WORKERS` (số câu đọc cùng lúc, mặc định 1 — mỗi bản model ~1,5 GB RAM,
chỉ tăng khi máy dư nhân CPU), `VIENEU_QUEUE_MAX` (200), `VIENEU_QUEUE_TIMEOUT` (0 = chờ không giới hạn).
API không có khoá: chặn cổng bằng tường lửa nếu cần. Nhiều máy chủ (chia tải): chạy script trên máy khác rồi đặt cho worker
`TTS_URLS=http://207.148.72.198:8000,http://<máy>:8000` — `build.cjs` gửi mỗi câu tới máy rảnh nhất theo `/health`
((running + waiting) / workers), mỗi máy recap gửi tối đa `workers` câu cùng lúc tới 1 máy TTS, máy lỗi nghỉ 3 phút và câu chuyển
máy khác. Mọi máy phải cùng model VieNeu + giọng (1 video có thể ghép câu từ nhiều máy).

## Cài đặt

```bash
npm install
cp .env.example .env            # điền BOT_TOKEN (bot RIÊNG), ADMINS (+ BOT_USERS), mỗi người nhắn /start cho bot, PUBLIC_BASE_URL, DIST_TOKEN, CLAUDE_CLI_OAUTH_TOKENS
bash deploy/setup-vps.sh        # ffmpeg, tesseract, yt-dlp, edge-tts, sharp cho skill… (Ubuntu/Debian)
npm run dev                     # chạy bot (tsx watch)
npm run build && npm start      # bản build
```

Lên VPS từ máy này: `bash deploy/deploy.sh root@<ip> [--yt-cookies f] [--fb-cookies f]`. Lệnh này rsync repo và chạy `setup-vps.sh`.

**Máy recap-worker:** cài như trên. Trong `.env` đặt `DIST_COORDINATOR_URL`, `DIST_TOKEN` (giống bot recap); tài khoản Claude tự mượn từ bot. Chạy bằng `npm run recap-worker`, hoặc bằng pm2: `pm2 start pm2.worker.config.js` (env của worker nằm trong file này). Bot điều phối: `pm2 start pm2.bot.config.js` (đọc `.env`).

**recap-worker trên Windows** (chạy trong Ubuntu WSL2 bằng pm2, như VPS — skill cần bash, tesseract của Linux). PowerShell
"Run as Administrator" trong repo:

```powershell
$env:DIST_TOKEN = "<như bot điều phối>"
powershell -ExecutionPolicy Bypass -File scripts\windows\recap-worker-wsl.ps1 setup -CoordinatorUrl http://100.64.236.123:8791 [-Lanes 2] [-Kinds recap|short|all]
powershell -ExecutionPolicy Bypass -File scripts\windows\recap-worker-wsl.ps1 status | logs | update | restart | stop | shell | uninstall
```

Lần đầu `setup` bật WSL rồi dừng: khởi động lại Windows, chạy lại đúng lệnh đó. Ubuntu cài vào ổ trống nhiều nhất (không phải C:,
đổi bằng `-InstallDir`); `.wslconfig` đặt mạng `mirrored` (WSL với tới Tailscale và TTS trên chính máy), không tự tắt, `-MemoryGB` (16).
Code trong WSL (`/root/bot_recap`) kéo từ repo Windows: `update` = `git pull` repo Windows → WSL kéo theo → `npm ci` → restart.
Tác vụ `RecapWorkerWSL` mở WSL + `pm2 resurrect` khi đăng nhập Windows (máy cần tự đăng nhập). TTS mặc định: máy chủ TTS trên chính
máy (tác vụ `RecapVieneuTts`) trước, rồi `207.148.72.198:8000`.

Mỗi máy worker dùng file cookies riêng (`~/.config/fb-cookies.txt`, `~/.config/yt-cookies.txt` trên máy đó). Worker không chạy bot Telegram nhận cookies: link YouTube do máy tải của bot điều phối tải sẵn (xem "Máy tải video gốc"). Khi worker phải tự tải mà cookies hết phiên thì worker giữ việc và đợi; bot điều phối có máy tải sẽ rút việc đó sang máy tải, không có thì chép file cookies mới vào thư mục cookies của luồng (`~/.config/recap-cookies/<workerId>/`, in lúc khởi động) là recap chạy tiếp. Worker bị dừng khi đang đợi thì trả việc về hàng đợi cho máy khác.

## Cấu trúc

| Thư mục | Nội dung |
|---|---|
| `src/index.ts`, `src/bot.ts` | khởi động, nút và hội thoại Telegram |
| `src/recap/` | `runRecap.ts` (1 lần recap), `recapQueue.ts` (hàng đợi nút recap), `sheet.ts` (đọc Google Sheet), `filmStatus.ts` (tra phim theo dòng) |
| `src/dist/` | bot điều phối recap: `api.ts` (HTTP cho worker), `taskStore.ts`, `recapCoordinator.ts` (sheet → việc → link gửi thông báo), `recapWorker.ts`, `workerStatus.ts` (báo cáo tiến độ) |
| `src/claude/` | `cli.ts` (chạy `claude -p` tách tiến trình, chọn tài khoản), `broker.ts` (mượn tài khoản từ kho), `brokerServer.ts` (kho tài khoản của bot điều phối) |
| `src/cookies/` | cookies Facebook / YouTube cho yt-dlp |
| `src/files/` | server phát link video |
| `src/fetch/` | máy tải video gốc: `fetchServer.ts` (server, hàng đợi yt-dlp), `fetchClient.ts` (bot điều phối gọi các máy tải) |
| `src/youtube/` | `uploadPlan.ts` (sheet + sổ recap → danh sách, phần liền mạch cần upload), `youtubeApi.ts` (YouTube Data API: upload, danh sách phát) |
| `skills/` | skill `recap-phim`, `recap-reel-en` (SKILL.md, references, scripts, nhạc), `youtube-studio-upload` (upload qua YouTube Studio) |
| `deploy/` | `deploy.sh`, `setup-vps.sh`, `run-recap.sh` (chạy tay ngoài bot, có ghi chi phí) |

## Lệnh

```bash
npm run typecheck
npm test                        # node:test (tsx --test 'src/**/*.test.ts')
npm run youtube-upload -- --dry-run   # danh sách phim + link recap, kế hoạch upload YouTube
npm run -s worker-status -- --watch   # máy bot điều phối: worker đang làm phim nào, bước nào, bao lâu; hàng đợi; cảnh báo treo
npm run -s film-status -- 3,9         # máy bot điều phối: phim ở dòng 3, 9 trên sheet — từng phần xong chưa, link recap (12-20: khoảng dòng; --json)
npm run -s link-status -- <link> …     # máy bot điều phối: tiến độ theo link video gốc — như nút 🔎 + worker nào, bước nào, bao lâu (--watch, --json, --file links.txt)
npm run -s fetch-status                # hàng chờ máy tải: đang tải (bao nhiêu GB, bao lâu), chờ tải, đã tải chờ worker, lỗi + sổ bot (--server tên, --url U --token T, --all, --watch, --json)
npm run -s fetch-backlog               # máy bot điều phối: video đã tải ở máy tải nhưng CHƯA giao worker (theo máy, GB, chờ bao lâu) + video thừa ở máy tải (--watch, --json)
```

Phải khởi động lại bot / worker để nhận code hoặc skill mới.
