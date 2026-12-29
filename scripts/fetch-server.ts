import "dotenv/config";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  createFetchService,
  DEFAULT_FORMAT,
  DEFAULT_MAX_RES,
  expandFirefoxProfiles,
  firefoxProfileDirs,
  firefoxProfiles,
  parseCookieSources,
  resolveCookiesBrowser,
} from "../src/fetch/fetchServer";
import { ensureUserBinOnPath } from "../src/config";

/**
 * Server tải video cho recap-worker — chạy ở máy có IP nhà (YouTube ít chặn): `npm run fetch-server`.
 * Bot điều phối (FETCH_SERVER_URL / FETCH_SERVERS_FILE) gửi link sang đây, tải xong mới giao việc cho worker kèm link file;
 * worker kéo file về, skill không gọi yt-dlp. Nhận video recap → bot điều phối báo xoá. Chi tiết API: src/fetch/fetchServer.ts.
 *
 * Máy cần: Node, yt-dlp, ffmpeg (ghép video + tiếng), nên có deno hoặc dùng node làm JS runtime cho YouTube.
 *
 * Env:
 *   FETCH_SERVER_TOKEN        bí mật (≥ 16 ký tự) — giống token khai cho máy này ở bot điều phối
 *   FETCH_SERVER_HOST         địa chỉ lắng nghe (mặc định 0.0.0.0; nên đặt IP Tailscale của máy này)
 *   FETCH_SERVER_PORT         cổng (mặc định 8795)
 *   FETCH_SERVER_DIR          thư mục chứa video (mặc định ./storage/fetch-server)
 *   FETCH_SERVER_MAX_RES      độ phân giải tối đa (cạnh nhỏ khung hình, mặc định 1080 — tải bản tốt nhất không quá mức này)
 *   FETCH_SERVER_FORMAT       định dạng yt-dlp -f (mặc định bv*+ba/b)
 *   FETCH_SERVER_CONCURRENCY  số video tải cùng lúc (mặc định 2)
 *   FETCH_SERVER_KEEP_HOURS   giữ file bao lâu sau lần worker lấy cuối (mặc định 24)
 *   FETCH_SERVER_COOKIES_BROWSER  đọc cookie thẳng từ trình duyệt (yt-dlp --cookies-from-browser): chrome, "chrome:Profile 1",
 *                             firefox, safari… — trình duyệt đăng nhập sẵn tài khoản YouTube PHỤ; macOS hỏi Keychain lần đầu
 *                             → "Always Allow". Ưu tiên hơn FETCH_SERVER_COOKIES. Dùng khi YouTube báo "Sign in to confirm you're not a bot".
 *                             Firefox nhiều profile: "firefox:*" = mọi profile (mặc định trước), "firefox:phu" = profile tên "phu"
                             (tên trong firefox.exe -P) — mỗi profile đăng nhập 1 tài khoản YouTube, tài khoản bị chặn / giới hạn → profile kế.
                             Không đặt biến này VÀ không có FETCH_SERVER_COOKIES → mặc định "firefox:*" nếu máy có profile Firefox
 *                             (Chrome / Edge trên Windows mã hoá cookie App-Bound, yt-dlp không đọc được). "none" → tắt.
 *   FETCH_SERVER_COOKIES      file cookies Netscape (tuỳ chọn — IP nhà thường không cần). NHIỀU file: phân tách "," hoặc ";",
 *                             hoặc 1 THƯ MỤC (mọi *.txt trong đó, thả file mới vào là dùng). Cùng với FETCH_SERVER_COOKIES_BROWSER
 *                             (cũng nhận nhiều trình duyệt / profile) thành 1 danh sách: dùng 1 nguồn tới khi lỗi ("not a bot",
 *                             không đọc được cookie, 429) → chuyển nguồn kế, tải lại ngay; nguồn lỗi nghỉ FETCH_SERVER_COOKIES_COOLDOWN_MIN.
 *   FETCH_SERVER_COOKIES_COOLDOWN_MIN  nguồn cookie lỗi nghỉ bao lâu mới thử lại (mặc định 60; file được thay → dùng lại ngay)
 *   FETCH_SERVER_YTDLP        lệnh yt-dlp (mặc định yt-dlp)
 *   FETCH_SERVER_SERVE_ONLY   true → chỉ phát link file đã tải cho worker kéo về, không nhận tải video mới
 *                             (POST /fetch trả 503 — bot điều phối chuyển sang máy tải khác / worker tự tải)
 */

function hasCmd(cmd: string): boolean {
  try {
    execFileSync(process.platform === "win32" ? "where" : "which", [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  ensureUserBinOnPath();
  const token = (process.env.FETCH_SERVER_TOKEN ?? "").trim();
  if (token.length < 16) throw new Error("Cần FETCH_SERVER_TOKEN (ít nhất 16 ký tự).");
  const ytdlp = process.env.FETCH_SERVER_YTDLP?.trim() || "yt-dlp";
  const serveOnly = /^(1|true|yes|on)$/i.test(process.env.FETCH_SERVER_SERVE_ONLY?.trim() ?? "");
  if (serveOnly) console.log("[fetch-server] chế độ CHỈ PHÁT FILE (FETCH_SERVER_SERVE_ONLY) — không nhận tải video mới.");
  else if (!hasCmd(ytdlp)) throw new Error(`Không thấy ${ytdlp} — cài yt-dlp trước (brew install yt-dlp / pip install -U yt-dlp).`);
  if (!serveOnly && !hasCmd("ffmpeg")) console.warn("[fetch-server] không thấy ffmpeg — yt-dlp không ghép được video + tiếng.");
  const host = process.env.FETCH_SERVER_HOST?.trim() || "0.0.0.0";
  const port = Number(process.env.FETCH_SERVER_PORT ?? 8795) || 8795;
  const dir = path.resolve(process.env.FETCH_SERVER_DIR ?? "./storage/fetch-server");
  const cookiesFile = process.env.FETCH_SERVER_COOKIES?.trim();
  // Không đặt cả FETCH_SERVER_COOKIES_BROWSER lẫn FETCH_SERVER_COOKIES → mặc định cookie Firefox (nếu máy có Firefox).
  // "firefox:*" / "firefox:<tên profile>" → đường dẫn profile Firefox thật (đọc profiles.ini).
  const cookiesBrowser = expandFirefoxProfiles(
    resolveCookiesBrowser(process.env.FETCH_SERVER_COOKIES_BROWSER, cookiesFile, () => firefoxProfileDirs().some((d) => fs.existsSync(d))),
    firefoxProfiles(),
  );
  const cookieSources = parseCookieSources(cookiesBrowser, cookiesFile);
  console.log(
    `[fetch-server] cookie: ${cookieSources.length ? `${cookieSources.length} nguồn (lỗi thì chuyển nguồn kế): ${cookieSources.map((s) => (s.kind === "browser" ? `trình duyệt ${s.browser}` : s.file)).join(", ")}` : "không dùng"}`,
  );
  const svc = createFetchService({
    dir,
    token,
    ytdlp,
    format: process.env.FETCH_SERVER_FORMAT?.trim() || DEFAULT_FORMAT,
    maxRes: Number(process.env.FETCH_SERVER_MAX_RES ?? DEFAULT_MAX_RES) || DEFAULT_MAX_RES,
    concurrency: Number(process.env.FETCH_SERVER_CONCURRENCY ?? 2) || 2,
    keepMs: (Number(process.env.FETCH_SERVER_KEEP_HOURS ?? 24) || 24) * 3600_000,
    cookiesFile: cookiesFile || undefined,
    cookiesBrowser,
    cookiesCooldownMs: (Number(process.env.FETCH_SERVER_COOKIES_COOLDOWN_MIN ?? 60) || 60) * 60_000,
    serveOnly,
    extraArgs: !hasCmd("deno") && hasCmd("node") ? ["--js-runtimes", "node"] : [],
  });
  const server = http.createServer(svc.handler);
  server.listen(port, host, () => console.log(`[fetch-server] lắng nghe http://${host}:${port}, thư mục ${dir}`));
  const stop = () => {
    console.log("[fetch-server] dừng — huỷ lượt tải đang chạy.");
    svc.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main().catch((err) => {
  console.error(`[fetch-server] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
