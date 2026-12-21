import "dotenv/config";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ProxyAgent } from "undici";
import { RecapWorker } from "../src/dist/recapWorker";
import { isPrivateHost } from "../src/claude/broker";
import { startWorkerCookieBot, type WorkerCookieBot } from "../src/cookies/workerCookieBot";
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
 *   RECAP_VI_SKILL_DIR     thư mục skill recap-phim (mặc định skills/recap-phim trong repo)
 *   (tài khoản Claude: luôn mượn từ kho của bot điều phối recap — CLAUDE_BROKER_URL / CLAUDE_BROKER_TOKEN bị bỏ qua)
 *   RECAP_WORKER_BOT_TOKEN  bot Telegram RIÊNG của máy này để admin gửi file cookies FB/YouTube (tuỳ chọn; src/cookies/workerCookieBot.ts)
 *                           cookies hết phiên → recap giữ việc, báo admin qua bot này, có file mới thì chạy tiếp
 *   RECAP_WORKER_BOT_CHAT_ID nhóm nhận lệnh + báo hạn cookies (tuỳ chọn; trống = chat riêng với admin)
 *   ADMINS                  id Telegram admin được gửi cookies (phân tách bằng dấu phẩy)
 *   RECAP_WORKER_COOKIES_DIR thư mục gốc cookies riêng từng worker (mặc định ~/.config/recap-cookies) → <gốc>/<id worker>/
 *                           fb-cookies.txt, yt-cookies.txt. MỖI worker 1 bộ riêng — cả từng luồng (<id>, <id>-2, …) lẫn nhiều tiến trình
 *                           trên 1 máy; bot cookies có 1 nút / worker. FB_/YT_COOKIES_FILE trong .env bị bỏ qua.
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
  let version: string | undefined;
  try {
    version = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf-8" }).trim();
  } catch {
    version = undefined;
  }
  // Cookies FB / YouTube riêng của TỪNG worker (luồng). Chỉ worker đầu nhận lại file dùng chung cũ ~/.config khi nâng cấp —
  // worker khác cần cookies tài khoản khác, gửi qua nút của nó trên bot cookies.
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
  // Bot cookies riêng của máy này (tuỳ chọn): báo admin khi recap đợi cookies, nhận file mới → worker chạy tiếp ngay.
  const botToken = process.env.RECAP_WORKER_BOT_TOKEN?.trim();
  const admins = (process.env.ADMINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  let workers: RecapWorker[] = [];
  let cookieBot: WorkerCookieBot | null = null;
  if (botToken) {
    if (!admins.length) console.warn(`[recap-worker ${workerId}] có RECAP_WORKER_BOT_TOKEN nhưng thiếu ADMINS — không ai gửi được cookies.`);
    cookieBot = startWorkerCookieBot({
      token: botToken,
      workerId,
      workers: laneCookies.map((c) => ({ id: c.id, files: c.files, alertsFile: c.alertsFile })),
      admins,
      chatId: Number(process.env.RECAP_WORKER_BOT_CHAT_ID ?? 0) || 0,
      onCookiesSaved: (id) => workers[laneIds.indexOf(id)]?.poke(),
    });
  } else {
    console.warn(`[recap-worker ${workerId}] chưa đặt RECAP_WORKER_BOT_TOKEN — cookies hết phiên chỉ ghi log; chép file cookies mới vào thư mục cookies của worker thì recap tự chạy tiếp.`);
  }
  const stopCookieBot = () => cookieBot?.stop();
  workers = Array.from(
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
        onCookiesNeeded: (e) => cookieBot?.notifyCookiesNeeded(e),
      }),
  );
  let signals = 0;
  const onSignal = () => {
    signals++;
    // Dừng bot cookies ngay (polling Telegram giữ tiến trình sống) — worker vẫn làm nốt phim đang recap.
    stopCookieBot();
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
  await Promise.all(workers.map((w) => w.start()));
  stopCookieBot();
  console.log(`[recap-worker ${workerId}] đã dừng.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
