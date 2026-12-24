/**
 * Bot Telegram recap — dùng trong CHAT RIÊNG với người có trong ADMINS / BOT_USERS (nhóm GROUP_CHAT_ID chỉ khi có cấu hình — cách cũ).
 * Người lạ nhắn riêng → bot trả lời id Telegram của họ để admin thêm vào BOT_USERS (src/accessNotice.ts).
 *   🎬 Recap phim (vi) / (en) → gửi link (dòng 1) + yêu cầu thêm (dòng 2+) → hàng đợi recap trên máy bot (recap/recapQueue.ts).
 *   🍪 Cookies FB/YouTube      → admin gửi FILE cookies cho yt-dlp (cookies/siteCookies.ts); recap đang chờ cookies chạy tiếp.
 *   📋 Trạng thái recap        → hàng đợi nút recap, danh sách theo Google Sheet, recap-worker, kho tài khoản Claude.
 *   🔎 Tìm link recap          → gửi link video gốc (1 hoặc nhiều) → link video recap / trạng thái (sổ recap theo Google Sheet).
 */
import { Markup, Telegraf, type Context } from "telegraf";
import { isAdmin, isAllowedChat } from "./config";
import { accessGuard, recapBotDenyReason } from "./accessNotice";
import { COOKIE_SITES, SITE_LABEL, cookieStatus, describeExpiry, saveUploadedCookies } from "./cookies/siteCookies";
import { enqueueRecap, recapQueueSnapshot, recapWaitingCookies, resumeRecapAfterCookies, type RecapLang } from "./recap/recapQueue";
import { brokerConfig, brokerStatus, getLocalClaudeBroker } from "./claude/broker";
import type { CoordinatorState } from "./dist/coordinator";
import { lookupReply } from "./recap/lookupReply";

export const RECAP_VI_BUTTON = "🎬 Recap phim (vi)";
export const RECAP_EN_BUTTON = "🎬 Recap phim (en)";
export const COOKIES_BUTTON = "🍪 Cookies FB/YouTube";
export const STATUS_BUTTON = "📋 Trạng thái recap";
export const LOOKUP_BUTTON = "🔎 Tìm link recap";
const BUTTONS = [RECAP_VI_BUTTON, RECAP_EN_BUTTON, COOKIES_BUTTON, STATUS_BUTTON, LOOKUP_BUTTON];

export const mainMenu = Markup.keyboard([[RECAP_VI_BUTTON, RECAP_EN_BUTTON], [COOKIES_BUTTON, STATUS_BUTTON], [LOOKUP_BUTTON]]).resize();

type Mode = { kind: "recap"; lang: RecapLang } | { kind: "cookies" } | { kind: "lookup" };
const waiting = new Map<number, Mode>();

async function handleCookiesUpload(ctx: Context, userId: number, fileId: string, fileSize: number | undefined, messageId: number): Promise<void> {
  // Xoá tin chứa file khỏi chat trước (cookies = mật khẩu).
  if (ctx.chat) await ctx.telegram.deleteMessage(ctx.chat.id, messageId).catch(() => {});
  if (!isAdmin(userId)) {
    await ctx.reply("Chỉ admin được cập nhật cookies.");
    return;
  }
  if (fileSize && fileSize > 2_000_000) {
    await ctx.reply("❌ File cookies quá lớn (> 2MB) — chỉ xuất cookies của facebook.com / youtube.com.");
    return;
  }
  try {
    const response = await fetch(await ctx.telegram.getFileLink(fileId));
    if (!response.ok) throw new Error(`Tải file từ Telegram thất bại: HTTP ${response.status}`);
    const saved = saveUploadedCookies(await response.text());
    const pending = recapWaitingCookies();
    resumeRecapAfterCookies(saved.map((s) => s.site));
    await ctx.reply(
      [
        ...saved.map((s) => `✅ Cookies ${SITE_LABEL[s.site]}: ${s.count} cookie, ${describeExpiry(s.expiresAt)}.${pending[s.site] ? ` Chạy lại ${pending[s.site]} recap đang chờ.` : ""}`),
        "(Đã xoá tin chứa file khỏi chat.)",
      ].join("\n"),
    );
  } catch (err) {
    await ctx.reply(`❌ Không lưu được cookies:\n${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Nội dung nút trạng thái. */
export async function statusText(dist: CoordinatorState | null): Promise<string> {
  const lines: string[] = [];
  const q = recapQueueSnapshot();
  lines.push(`🎬 Nút recap (máy bot): ${q.jobs.length ? `${q.jobs.length} việc` : "trống"}`);
  q.jobs.slice(0, 10).forEach((j, i) => lines.push(`  ${i === 0 && q.running ? "▶️" : "•"} [${j.lang}] ${j.link}${j.waitingCookies ? ` (chờ cookies ${SITE_LABEL[j.waitingCookies]})` : ""}`));
  if (dist?.recap) {
    const items = dist.recap.items();
    const count = (s: string) => items.filter((i) => i.status === s).length;
    lines.push("", `📄 Google Sheet: ${items.length} link — đang làm/chờ ${count("queued")}, xong ${count("done")}, lỗi ${count("failed")}`);
    for (const it of items.filter((i) => i.status === "failed").slice(-5)) lines.push(`  ❌ dòng ${it.row} ${it.title}: ${(it.error ?? "").slice(0, 120)}`);
  } else {
    lines.push("", "📄 Google Sheet: chưa bật (RECAP_SHEET_URL / DIST_TOKEN)");
  }
  if (dist) {
    const ws = dist.workers.list();
    lines.push("", `🖥 Recap-worker: ${ws.length ? "" : "chưa có máy nào kết nối"}`);
    for (const w of ws) {
      const task = w.task?.taskId ? ` — ${w.task.phase ?? ""} ${w.task.detail ?? w.task.taskId}`.trimEnd() : "";
      lines.push(`  • ${w.workerId}: ${w.health}, ${w.state ?? "?"}${task}${w.providers?.claude && w.providers.claude !== "ok" ? ` (claude: ${w.providers.claude})` : ""}`);
    }
  }
  const local = getLocalClaudeBroker();
  const broker = brokerConfig();
  if (local) {
    const all = local.status().accounts.filter((a) => !a.removed);
    const accs = all.filter((a) => !a.disabled);
    const off = all.filter((a) => a.disabled);
    const free = accs.filter((a) => !a.exhaustedUntil).length;
    const busy = accs.reduce((n, a) => n + a.leases.length, 0);
    lines.push(
      "",
      accs.length
        ? `🔑 Kho tài khoản Claude (bot điều phối chia cho worker): ${accs.length} tài khoản, ${free} còn lượt, ${busy} lượt đang mượn`
        : "🔑 Kho tài khoản Claude: CHƯA có token — thêm CLAUDE_CLI_OAUTH_TOKENS vào .env máy bot (worker đang dùng tài khoản trên máy nó)",
    );
    for (const a of accs) {
      const used = a.usedPct === null ? "" : ` đã dùng ${a.usedPct}%`;
      const state = a.exhaustedUntil ? ` ⛔ tới ${a.exhaustedUntil.slice(11, 16)} UTC` : "";
      lines.push(`  • ${a.label}${used}${state}${a.leases.length ? ` — ${a.leases.map((l) => l.bot).join(", ")}` : ""}`);
    }
    if (off.length) lines.push(`  ⛔ Bị loại (tổ chức tắt quyền Claude Code) — cần tài khoản khác: ${off.map((a) => `${a.label} (${a.id})`).join(", ")}`);
  } else if (broker) {
    try {
      const st = (await brokerStatus(broker)) as { accounts?: { removed?: boolean; disabled?: string | null; exhaustedUntil?: string | null; leases?: unknown[] }[] };
      const accs = (st.accounts ?? []).filter((a) => !a.removed && !a.disabled);
      const free = accs.filter((a) => !a.exhaustedUntil).length;
      const busy = accs.reduce((n, a) => n + (a.leases?.length ?? 0), 0);
      lines.push("", `🔑 Kho tài khoản Claude (${broker.url}): ${accs.length} tài khoản, ${free} còn lượt, ${busy} lượt đang mượn`);
    } catch (err) {
      lines.push("", `🔑 Kho tài khoản Claude: không kết nối được (${err instanceof Error ? err.message : err})`);
    }
  } else {
    lines.push("", "🔑 Claude: tài khoản trên máy — kho riêng chưa có token (CLAUDE_CLI_OAUTH_TOKENS trong .env), chưa đặt CLAUDE_BROKER_URL");
  }
  return lines.join("\n").slice(0, 4000);
}

export function registerHandlers(bot: Telegraf, getDist: () => CoordinatorState | null): void {
  // Người / nhóm không có quyền → trả lời lý do kèm id (chat riêng luôn trả lời, nhóm lạ chỉ khi gõ lệnh).
  bot.use(accessGuard((ctx) => isAllowedChat(ctx.chat, ctx.from?.id), recapBotDenyReason));

  bot.start(async (ctx) => {
    if (!ctx.chat || !isAllowedChat(ctx.chat, ctx.from?.id)) return;
    await ctx.reply("Bot recap phim FilmFever — chọn chức năng:", mainMenu);
  });

  for (const [label, lang, desc] of [
    [RECAP_VI_BUTTON, "vi", "tiếng Việt, đọc giọng Ngọc Huyền"],
    [RECAP_EN_BUTTON, "en", "tiếng Anh, đọc giọng Christopher"],
  ] as const) {
    bot.hears(label, async (ctx) => {
      if (!ctx.from || !ctx.chat || !isAllowedChat(ctx.chat, ctx.from?.id)) return;
      waiting.set(ctx.from.id, { kind: "recap", lang });
      await ctx.reply(
        `${ctx.from.first_name ?? "Bạn"}, gửi LINK phim (Facebook reel, YouTube, TikTok…) ở dòng 1; dòng 2 (tuỳ chọn) là yêu cầu thêm, vd "dưới 3 phút", "nhạc giục giã hơn". Bot tải video, lấy lời thoại, viết kịch bản ${desc}, ghép nhạc nền, dựng video dọc 9:16 rồi gửi link (thường 15–40 phút).`,
        mainMenu,
      );
    });
  }

  bot.hears(COOKIES_BUTTON, async (ctx) => {
    if (!ctx.from || !ctx.chat || !isAllowedChat(ctx.chat, ctx.from?.id)) return;
    if (!isAdmin(ctx.from.id)) {
      await ctx.reply("Chỉ admin được cập nhật cookies.", mainMenu);
      return;
    }
    waiting.set(ctx.from.id, { kind: "cookies" });
    await ctx.reply(
      [
        ...COOKIE_SITES.map((site) => {
          const s = cookieStatus(site);
          return `• ${SITE_LABEL[site]}: ${!s.exists ? "chưa có file" : !s.loggedIn ? "file không còn cookie đăng nhập" : describeExpiry(s.expiresAt)}`;
        }),
        "",
        `${ctx.from.first_name ?? "Bạn"}, gửi FILE cookies (📎) xuất khi ĐANG đăng nhập facebook.com / youtube.com — cookies.txt (Netscape, extension "Get cookies.txt LOCALLY") hoặc JSON (Cookie-Editor → Export → JSON). Bot tự nhận site, kiểm cookie đăng nhập + hạn, lưu cho recap dùng và xoá tin chứa file. Recap đang chờ cookies sẽ chạy tiếp.`,
      ].join("\n"),
      mainMenu,
    );
  });

  bot.hears(STATUS_BUTTON, async (ctx) => {
    if (!ctx.chat || !isAllowedChat(ctx.chat, ctx.from?.id)) return;
    await ctx.reply(await statusText(getDist()), mainMenu);
  });

  bot.hears(LOOKUP_BUTTON, async (ctx) => {
    if (!ctx.from || !ctx.chat || !isAllowedChat(ctx.chat, ctx.from?.id)) return;
    if (!getDist()?.recap) {
      await ctx.reply("Bot chưa bật recap theo Google Sheet (RECAP_SHEET_URL / DIST_TOKEN) — không có sổ để tra.", mainMenu);
      return;
    }
    waiting.set(ctx.from.id, { kind: "lookup" });
    await ctx.reply(
      `${ctx.from.first_name ?? "Bạn"}, gửi LINK video gốc (YouTube, Facebook…) — 1 hoặc nhiều link trong 1 tin — bot trả link video recap (hoặc trạng thái nếu chưa xong). Gửi tiếp link khác thoải mái; bấm nút khác để thoát.`,
      mainMenu,
    );
  });

  bot.on("document", async (ctx) => {
    if (!ctx.from || !ctx.chat || !isAllowedChat(ctx.chat, ctx.from?.id)) return;
    if (waiting.get(ctx.from.id)?.kind !== "cookies") return;
    await handleCookiesUpload(ctx, ctx.from.id, ctx.message.document.file_id, ctx.message.document.file_size, ctx.message.message_id);
  });

  bot.on("text", async (ctx) => {
    if (!ctx.chat || !isAllowedChat(ctx.chat, ctx.from?.id)) return;
    const text = ctx.message.text;
    if (BUTTONS.includes(text) || text.startsWith("/")) return;
    const mode = waiting.get(ctx.from.id);
    if (!mode) return;
    const replyOpts = { reply_parameters: { message_id: ctx.message.message_id } };
    if (mode.kind === "cookies") {
      // Không nhận cookies dán dạng text (lộ trong lịch sử chat) — xoá tin, nhắc gửi file.
      await ctx.deleteMessage(ctx.message.message_id).catch(() => {});
      await ctx.reply(`"${COOKIES_BUTTON}": gửi FILE cookies (📎), không dán text. Bấm nút khác để thoát.`);
      return;
    }
    if (mode.kind === "lookup") {
      const recap = getDist()?.recap;
      await ctx.reply(recap ? await lookupReply(text, (l) => recap.lookup(l), () => recap.readSheet()) : "Bot chưa bật recap theo Google Sheet — không có sổ để tra.", {
        ...replyOpts,
        link_preview_options: { is_disabled: true },
      });
      return;
    }
    try {
      const { position } = enqueueRecap({ text, lang: mode.lang, chatId: ctx.chat.id, replyTo: ctx.message.message_id });
      await ctx.reply(`✅ Đã xếp hàng recap phim (${mode.lang}).${position > 0 ? ` Đứng sau ${position} việc.` : ""} Xong bot gửi link video.`, replyOpts);
    } catch (err) {
      await ctx.reply(`❌ ${err instanceof Error ? err.message : String(err)}`, replyOpts);
    }
  });
}
