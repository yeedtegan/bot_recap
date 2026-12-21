/**
 * Báo lý do khi bot bị nhắn từ chỗ không có quyền (thay vì im lặng) — dùng chung cho bot recap (src/bot.ts) và bot cookies của
 * worker (src/cookies/workerCookieBot.ts). Kèm id Telegram để người dùng biết cần thêm gì vào cấu hình.
 * - Chat riêng: luôn trả lời (tối đa 1 lần / chat / phút — không bị spam khi gõ nhiều).
 * - Nhóm chưa cấu hình: chỉ trả lời khi có lệnh (/start, /test…) — không chen vào mọi tin của nhóm lạ.
 */
import type { Context, MiddlewareFn } from "telegraf";

export interface DeniedInfo {
  chatType: string;
  chatId: number;
  userId?: number;
  isCommand: boolean;
}

export type DenyReason = (info: DeniedInfo) => string | null;

const THROTTLE_MS = 60_000;

/**
 * Middleware: `allowed(ctx)` → chạy tiếp; không → trả lời `reason(...)` (null = im lặng) rồi dừng.
 * Chỉ xét update có tin nhắn (message); update khác (bot được thêm vào nhóm…) cho qua.
 */
export function accessGuard(allowed: (ctx: Context) => boolean, reason: DenyReason, now: () => number = Date.now): MiddlewareFn<Context> {
  const lastReply = new Map<number, number>();
  return async (ctx, next) => {
    const msg = ctx.message;
    if (!msg || !ctx.chat) return next();
    if (allowed(ctx)) return next();
    const text = "text" in msg && typeof msg.text === "string" ? msg.text : "";
    const info: DeniedInfo = { chatType: ctx.chat.type, chatId: ctx.chat.id, userId: ctx.from?.id, isCommand: text.startsWith("/") };
    if (ctx.chat.type !== "private" && !info.isCommand) return;
    const t = now();
    if (!info.isCommand && t - (lastReply.get(ctx.chat.id) ?? 0) < THROTTLE_MS) return;
    const out = reason(info);
    if (!out) return;
    lastReply.set(ctx.chat.id, t);
    await ctx.reply(out).catch(() => {});
  };
}

/** Lý do cho bot recap chính: chỉ nhận lệnh trong nhóm GROUP_CHAT_ID / GROUP_CHAT_ID_TEST. */
export function recapBotDenyReason(info: DeniedInfo): string {
  if (info.chatType === "private") {
    return [
      "⛔ Bot recap chỉ nhận lệnh trong nhóm đã cấu hình (GROUP_CHAT_ID), không nhận chat riêng.",
      `Id Telegram của bạn: ${info.userId ?? "?"} (thêm vào ADMINS nếu cần gửi cookies).`,
      "Thêm bot vào nhóm rồi gõ /start trong nhóm.",
    ].join("\n");
  }
  return [
    `⛔ Nhóm này chưa được cấu hình cho bot recap (id nhóm: ${info.chatId}).`,
    `Đặt GROUP_CHAT_ID=${info.chatId} (hoặc GROUP_CHAT_ID_TEST) trong .env của bot recap rồi pm2 restart bot_recap.`,
  ].join("\n");
}

/** Lý do cho bot cookies của worker: chat riêng chỉ admin; nhóm chỉ RECAP_WORKER_BOT_CHAT_ID. */
export function workerBotDenyReason(workerId: string, adminsCount: number) {
  return (info: DeniedInfo): string => {
    if (info.chatType === "private") {
      return [
        `⛔ Bạn chưa có quyền dùng bot cookies của máy ${workerId}.`,
        `Id Telegram của bạn: ${info.userId ?? "?"}.`,
        `${adminsCount ? "Thêm id này vào ADMINS" : "ADMINS của worker đang trống — đặt ADMINS"} (.env hoặc pm2.worker.config.js trên máy ${workerId}) rồi pm2 restart recap-worker --update-env.`,
      ].join("\n");
    }
    return [
      `⛔ Nhóm này chưa được cấu hình cho bot cookies của máy ${workerId} (id nhóm: ${info.chatId}).`,
      `Đặt RECAP_WORKER_BOT_CHAT_ID=${info.chatId} cho worker rồi pm2 restart recap-worker --update-env — hoặc nhắn riêng với bot (cần có trong ADMINS).`,
    ].join("\n");
  };
}
