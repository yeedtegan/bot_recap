import "dotenv/config";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ProxyAgent } from "undici";
import { RecapWorker, defaultWorkerKinds } from "../src/dist/recapWorker";
import { isPrivateHost } from "../src/claude/broker";
import { useWorkerCookieFiles } from "../src/cookies/siteCookies";
import { ensureUserBinOnPath } from "../src/config";

/**
 * Recap-worker cho bot điều phối — chạy trên máy phụ: `npm run recap-worker` (tách riêng khỏi video-worker).
 * Nhận việc recap phim (danh sách trong Google Sheet của bot điều phối — RECAP_SHEET_URL), chạy skill recap bằng Claude Code CLI
 * trên máy này rồi nộp video; bot điều phối gửi link vào nhóm.
 *
 * Máy cần: claude CLI (npm i -g @anthropic-ai/claude-code), mượn tài khoản từ kho của bot điều phối recap (mặc định) hoặc
 * đăng nhập sẵn trên máy; môi trường skill (bash deploy/setup-vps.sh — yt-dlp, ffmpeg, tesseract,
 * edge-tts, sharp); mạng tới máy TTS Ngọc Huyền.
 *
 * Env:
 *   DIST_COORDINATOR_URL   http(s)://<bot điều phối>:<cổng>  (HTTP chỉ cho localhost / mạng riêng / Tailscale)
 *   DIST_TOKEN             bí mật dùng chung (≥ 16 ký tự)
 *   DIST_WORKER_PROXY      HTTP proxy cho API điều phối (tuỳ chọn)
 *   RECAP_WORKER_ID        tên worker (mặc định <hostname>-recap); nhiều luồng thêm đuôi -2, -3...
 *   RECAP_WORKER_DIR       thư mục làm việc (mặc định ./storage/recap-worker) — mỗi việc 1 thư mục con, xoá khi xong
 *   RECAP_WORKER_LANES     số phim recap cùng lúc (mặc định 1; mỗi luồng 1 lượt Claude + tải/dựng video riêng)
 *   RECAP_WORKER_KINDS     loại việc nhận: recap (chỉ recap phim dài) | short (chỉ chuỗi short 90 giây: dàn ý + từng short,
 *                           skill recap-short) | all (mặc định: cả hai; máy chưa có skill recap-short thì chỉ recap)
 *   RECAP_VI_SKILL_DIR     thư mục skill recap-phim (mặc định skills/recap-phim trong repo)
 *   (tài khoản Claude: luôn mượn từ kho của bot điều phối recap — CLAUDE_BROKER_URL / CLAUDE_BROKER_TOKEN bị bỏ qua)
 *   RECAP_WORKER_COOKIES_DIR thư mục gốc cookies riêng từng worker (mặc định ~/.config/recap-cookies) → <gốc>/<id worker>/
 *                           fb-cookies.txt, yt-cookies.txt. MỖI worker 1 bộ riêng — cả từng luồng (<id>, <id>-2, …) lẫn nhiều tiến trình
 *                           trên 1 máy. FB_/YT_COOKIES_FILE trong .env bị bỏ qua. Cookies hết phiên → recap giữ việc, đợi file
 *                           mới chép tay vào đây (bot điều phối có máy tải thì rút việc đó qua máy tải).
 * Ctrl+C lần 1: làm nốt phim đang recap rồi thoát; lần 2: thoát ngay (bot điều phối tự thu hồi lease, giao lại việc).
 */

async function main(): Promise<void> {
  ensureUserBinOnPath();
  const baseUrl = process.env.DIST_COORDINATOR_URL?.replace(/\/$/, "");
  const token = process.env.DIST_TOKEN;
  if (!baseUrl || !token || token.length < 16) throw new Error("Cần DIST_COORDINATOR_URL và DIST_TOKEN (ít nhất 16 ký tự).");
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isPrivateHost(url.hostname))) {
    throw new Error("DIST_COORDINATOR_URL phải dùng HTTPS, hoặc HTTP trong mạng riêng/Tailscale.");
  }
  // Tài khoản Claude LUÔN do bot điều phối recap chia (kho riêng, cùng URL + DIST_TOKEN) — không mượn kho của bot cũ.
  // Kho trống / không với tới → tài khoản trên máy này (CLAUDE_CLI_OAUTH_TOKENS / đăng nhập sẵn).
  const oldBroker = process.env.CLAUDE_BROKER_URL?.trim().replace(/\/+$/, "");
  if (oldBroker && oldBroker !== baseUrl) console.warn(`[recap-worker] bỏ qua CLAUDE_BROKER_URL=${oldBroker} — tài khoản Claude do bot điều phối recap (${baseUrl}) chia.`);
  process.env.CLAUDE_BROKER_URL = baseUrl;
  process.env.CLAUDE_BROKER_TOKEN = token;
  const workerId = (process.env.RECAP_WORKER_ID || `${os.hostname()}-recap`).replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 50);
  const lanes = Math.max(1, Math.min(8, Number(process.env.RECAP_WORKER_LANES ?? 1) || 1));
  const kinds = defaultWorkerKinds(); // sai RECAP_WORKER_KINDS → ném lỗi, worker dừng ngay
  let version: string | undefined;
  try {
    version = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
  } catch {
    version = undefined;
  }
  // Cookies FB / YouTube riêng của TỪNG worker (luồng). Chỉ worker đầu nhận lại file dùng chung cũ ~/.config khi nâng cấp —
  // worker khác cần cookies tài khoản khác, chép tay vào thư mục của nó.
  const laneIds = Array.from({ length: lanes }, (_, i) => (i === 0 ? workerId : `${workerId}-${i + 1}`));
  const laneCookies = laneIds.map((id, i) => ({ id, ...useWorkerCookieFiles(id, { copyShared: i === 0 }) }));
  for (const c of laneCookies) {
    console.log(`[recap-worker ${c.id}] cookies riêng: ${c.dir}`);
    if (c.copiedFromShared.length) console.warn(`[recap-worker ${c.id}] đã chép cookies dùng chung ~/.config (${c.copiedFromShared.join(", ")}) sang thư mục riêng.`);
  }
  if (process.env.FB_COOKIES_FILE || process.env.YT_COOKIES_FILE) {
    console.warn(`[recap-worker ${workerId}] bỏ qua FB_COOKIES_FILE / YT_COOKIES_FILE trong env — mỗi worker dùng file riêng ở thư mục trên.`);
  }
  const proxyUrl = process.env.DIST_WORKER_PROXY?.trim();
  const workDir = path.resolve(process.env.RECAP_WORKER_DIR ?? "./storage/recap-worker");
  // Không chạy bot Telegram nhận cookies nữa: video YouTube do máy tải (bot điều phối — FETCH_SERVER_*) tải sẵn; việc đứng đợi
  // cookies được bot điều phối rút lại đưa qua máy tải. Worker phải tự tải mà cookies hết phiên → đợi file mới chép tay vào
  // thư mục cookies của luồng (in lúc khởi động) thì tự chạy tiếp.
  if (process.env.RECAP_WORKER_BOT_TOKEN?.trim()) {
    console.warn(`[recap-worker ${workerId}] bỏ qua RECAP_WORKER_BOT_TOKEN — worker không còn chạy bot nhận cookies (video tải qua máy tải của bot điều phối).`);
  }
  const workers = Array.from(
    { length: lanes },
    (_, i) =>
      new RecapWorker({
        baseUrl,
        token,
        workerId: laneIds[i],
        cookieFiles: laneCookies[i].files,
        workDir,
        dispatcher: proxyUrl ? new ProxyAgent(proxyUrl) : undefined,
        version,
        kinds,
      }),
  );
  let signals = 0;
  const onSignal = () => {
    signals++;
    if (signals === 1) {
      console.log(`[recap-worker ${workerId}] nhận tín hiệu dừng — làm nốt phim đang recap rồi thoát (Ctrl+C lần nữa để thoát ngay).`);
      for (const w of workers) w.stop("drain");
    } else {
      for (const w of workers) w.stop("now");
      setTimeout(() => process.exit(130), 2000).unref();
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  console.log(`[recap-worker ${workerId}] kết nối ${url.origin} (code ${version ?? "?"}) — ${lanes} luồng recap, thư mục ${workDir}`);
  console.log(`[recap-worker ${workerId}] nhận loại việc: ${kinds.join(", ")}`);
  await Promise.all(workers.map((w) => w.start()));
  console.log(`[recap-worker ${workerId}] đã dừng.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
