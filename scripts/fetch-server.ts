import "dotenv/config";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createFetchService, DEFAULT_FORMAT } from "../src/fetch/fetchServer";
import { ensureUserBinOnPath } from "../src/config";

/**
 * Server tải video cho recap-worker — chạy ở máy có IP nhà (YouTube ít chặn): `npm run fetch-server`.
 * Worker đặt YTDLP_FETCH_SERVER=http://<máy này>:8795 + YTDLP_FETCH_TOKEN → download.sh gửi link YouTube sang đây, kéo file về;
 * server không dùng được thì worker tự tải như cũ. Chi tiết API: src/fetch/fetchServer.ts.
 *
 * Máy cần: Node, yt-dlp, ffmpeg (ghép video + tiếng), nên có deno hoặc dùng node làm JS runtime cho YouTube.
 *
 * Env:
 *   FETCH_SERVER_TOKEN        bí mật (≥ 16 ký tự) — giống YTDLP_FETCH_TOKEN của worker
 *   FETCH_SERVER_HOST         địa chỉ lắng nghe (mặc định 0.0.0.0; nên đặt IP Tailscale của máy này)
 *   FETCH_SERVER_PORT         cổng (mặc định 8795)
 *   FETCH_SERVER_DIR          thư mục chứa video (mặc định ./storage/fetch-server)
 *   FETCH_SERVER_FORMAT       định dạng yt-dlp -f (mặc định ≤ 720p)
 *   FETCH_SERVER_CONCURRENCY  số video tải cùng lúc (mặc định 2)
 *   FETCH_SERVER_KEEP_HOURS   giữ file bao lâu sau lần worker lấy cuối (mặc định 24)
 *   FETCH_SERVER_COOKIES      file cookies Netscape (tuỳ chọn — IP nhà thường không cần)
 *   FETCH_SERVER_YTDLP        lệnh yt-dlp (mặc định yt-dlp)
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
  if (!hasCmd(ytdlp)) throw new Error(`Không thấy ${ytdlp} — cài yt-dlp trước (brew install yt-dlp / pip install -U yt-dlp).`);
  if (!hasCmd("ffmpeg")) console.warn("[fetch-server] không thấy ffmpeg — yt-dlp không ghép được video + tiếng.");
  const host = process.env.FETCH_SERVER_HOST?.trim() || "0.0.0.0";
  const port = Number(process.env.FETCH_SERVER_PORT ?? 8795) || 8795;
  const dir = path.resolve(process.env.FETCH_SERVER_DIR ?? "./storage/fetch-server");
  const svc = createFetchService({
    dir,
    token,
    ytdlp,
    format: process.env.FETCH_SERVER_FORMAT?.trim() || DEFAULT_FORMAT,
    concurrency: Number(process.env.FETCH_SERVER_CONCURRENCY ?? 2) || 2,
    keepMs: (Number(process.env.FETCH_SERVER_KEEP_HOURS ?? 24) || 24) * 3600_000,
    cookiesFile: process.env.FETCH_SERVER_COOKIES?.trim() || undefined,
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
