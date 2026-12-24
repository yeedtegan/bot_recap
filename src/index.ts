import "dotenv/config";
import { Telegraf } from "telegraf";
import { config, ensureUserBinOnPath, notifyTargets, requireBotConfig } from "./config";
import { registerHandlers } from "./bot";
import { startCookieExpiryMonitor } from "./cookies/siteCookies";
import { startCoordinator, type CoordinatorState } from "./dist/coordinator";
import { setRecapSheetNotifier } from "./dist/recapCoordinator";
import { startFileServer } from "./files/fileServer";
import { initRecapQueue } from "./recap/recapQueue";

// Lỗi lạc của 1 việc không được làm chết cả bot.
process.on("unhandledRejection", (err) => console.error("[bot] unhandledRejection:", err));
process.on("uncaughtException", (err) => console.error("[bot] uncaughtException:", err));

async function main(): Promise<void> {
  ensureUserBinOnPath();
  requireBotConfig();
  const bot = new Telegraf(config.botToken, { handlerTimeout: 120_000 });
  let dist: CoordinatorState | null = null;
  registerHandlers(bot, () => dist);
  bot.catch((err) => console.error("[bot] lỗi xử lý tin nhắn:", err));

  startFileServer();
  // Thông báo (link recap theo Google Sheet, lỗi, máy tải bị chặn…) → chat riêng của ADMINS / BOT_USERS (hoặc NOTIFY_CHAT_IDS / nhóm).
  const targets = notifyTargets();
  if (!targets.length) console.warn("[bot] không có chat nhận thông báo — đặt ADMINS / BOT_USERS hoặc NOTIFY_CHAT_IDS.");
  setRecapSheetNotifier(async (text) => {
    const r = await Promise.allSettled(targets.map((id) => bot.telegram.sendMessage(id, text)));
    r.forEach((x, i) => x.status === "rejected" && console.warn(`[bot] không gửi được thông báo tới ${targets[i]} (người đó đã nhắn /start cho bot chưa?):`, x.reason instanceof Error ? x.reason.message : x.reason));
    if (r.length && r.every((x) => x.status === "rejected")) throw (r[0] as PromiseRejectedResult).reason;
  });
  dist = await startCoordinator();
  initRecapQueue(bot.telegram);
  // Cookies Facebook / YouTube: báo khi sắp / đã hết hạn theo ngày trong file (lúc khởi động + mỗi 6 giờ).
  startCookieExpiryMonitor(bot.telegram, targets);

  const stop = async (signal: string) => {
    console.log(`[bot] nhận ${signal} — dừng.`);
    bot.stop(signal);
    await dist?.close().catch(() => {});
    process.exit(0);
  };
  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));

  console.log("[bot] bot recap đang chạy.");
  await bot.launch();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
