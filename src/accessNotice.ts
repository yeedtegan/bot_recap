/**
 * Báo lý do khi bot recap (src/bot.ts) bị nhắn từ chỗ không có quyền (thay vì im lặng). Kèm id Telegram để người dùng biết cần
 * thêm gì vào cấu hình.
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

/** Lý do cho bot recap chính: dùng trong chat riêng với người có trong ADMINS / BOT_USERS (nhóm chỉ khi đặt GROUP_CHAT_ID). */
export function recapBotDenyReason(info: DeniedInfo): string {
  if (info.chatType === "private") {
    return [
      "⛔ Bạn chưa có quyền dùng bot recap.",
      `Id Telegram của bạn: ${info.userId ?? "?"} — nhờ admin thêm vào BOT_USERS (hoặc ADMINS nếu cần gửi cookies) trong .env của bot recap rồi pm2 restart bot_recap.`,
    ].join("\n");
  }
  return [
    "⛔ Bot recap dùng trong chat riêng, không nhận lệnh trong nhóm — nhắn riêng cho bot rồi gõ /start.",
    `(Id nhóm: ${info.chatId} — muốn dùng nhóm thì đặt GROUP_CHAT_ID=${info.chatId} trong .env của bot recap.)`,
  ].join("\n");
}
