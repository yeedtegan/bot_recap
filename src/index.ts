import "dotenv/config";
import { Telegraf } from "telegraf";
import { config, ensureUserBinOnPath, requireBotConfig } from "./config";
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
  // Recap theo Google Sheet: link video recap gửi vào nhóm chính.
  setRecapSheetNotifier((text) => bot.telegram.sendMessage(config.groupChatId, text));
  dist = await startCoordinator();
  initRecapQueue(bot.telegram);
  // Cookies Facebook / YouTube: báo nhóm khi sắp / đã hết hạn theo ngày trong file (lúc khởi động + mỗi 6 giờ).
  startCookieExpiryMonitor(bot.telegram, config.groupChatId);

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
