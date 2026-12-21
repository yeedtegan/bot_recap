/**
 * Bot Telegram nhỏ trên MÁY RECAP-WORKER — chỉ để admin gửi file cookies Facebook / YouTube riêng cho máy này
 * (yt-dlp trong skill recap đọc ~/.config/fb-cookies.txt, ~/.config/yt-cookies.txt của máy worker — xem siteCookies.ts).
 *
 * - Bật khi có RECAP_WORKER_BOT_TOKEN (scripts/recap-worker.ts). Mỗi worker 1 bot RIÊNG (tạo qua @BotFather): Telegram
 *   không cho 2 tiến trình cùng nhận tin bằng 1 token, và token của bot điều phối đang được bot điều phối dùng.
 * - Nhận lệnh: chat riêng với admin (ADMINS), hoặc nhóm RECAP_WORKER_BOT_CHAT_ID nếu đặt. Nút mang tên worker
 *   ("🍪 Cookies <workerId>") để không lẫn với nút "🍪 Cookies FB/YouTube" của bot điều phối khi chung 1 nhóm.
 * - Báo hạn cookies (lúc khởi động + mỗi 6 giờ) vào RECAP_WORKER_BOT_CHAT_ID, không đặt thì nhắn riêng từng admin
 *   (admin phải /start bot trước thì bot mới nhắn được).
 * - Recap đang đợi cookies (RecapWorker.onCookiesNeeded → notifyCookiesNeeded): báo 1 lần / site cho tới khi file được thay;
 *   nhận file mới → onCookiesSaved (worker kiểm lại ngay, chạy tiếp recap đang đợi).
 * - Không bao giờ in giá trị cookie ra log / tin nhắn; xoá tin chứa file ngay khi nhận.
 */
import { Markup, Telegraf, type Context } from "telegraf";
import { COOKIE_SITES, SITE_LABEL, cookieStatus, describeExpiry, saveUploadedCookies, startCookieExpiryMonitor, type CookieSite } from "./siteCookies";

export interface WorkerCookieBotOptions {
  token: string;
  workerId: string;
  /** Id Telegram admin (chuỗi số). */
  admins: string[];
  /** Nhóm nhận lệnh + báo hạn (0 / undefined = chỉ chat riêng với admin). */
  chatId?: number;
  log?: (message: string) => void;
  /** Vừa lưu cookies mới của `sites` (worker kiểm lại ngay). */
  onCookiesSaved?: (sites: CookieSite[]) => void;
}

export interface WorkerCookieBot {
  stop: () => void;
  /** Recap trên máy này đang đợi cookies mới của `site` — báo admin (1 lần / site tới khi file được thay). */
  notifyCookiesNeeded: (e: { site: CookieSite; link: string; reason: string }) => Promise<void>;
}

const MAX_COOKIE_FILE = 2_000_000;

/** Nội dung trạng thái cookies của máy này. */
export function workerCookieStatusText(workerId: string): string {
  return [
    `🖥 Máy ${workerId}:`,
    ...COOKIE_SITES.map((site) => {
      const s = cookieStatus(site);
      return `• ${SITE_LABEL[site]}: ${!s.exists ? "chưa có file" : !s.loggedIn ? "file không còn cookie đăng nhập" : describeExpiry(s.expiresAt)}`;
    }),
  ].join("\n");
}

/** Khởi động bot cookies của worker. Lỗi kết nối Telegram chỉ ghi log — không làm chết worker. */
export function startWorkerCookieBot(opts: WorkerCookieBotOptions): WorkerCookieBot {
  const log = opts.log ?? ((m: string) => console.log(`[worker-cookie-bot ${opts.workerId}] ${m}`));
  const button = `🍪 Cookies ${opts.workerId}`;
  const menu = Markup.keyboard([[button]]).resize();
  const isAdmin = (userId: number | undefined) => userId !== undefined && opts.admins.includes(String(userId));
  const groupId = opts.chatId && Number.isFinite(opts.chatId) ? opts.chatId : 0;
  /** Chat được nhận lệnh: chat riêng với admin, hoặc nhóm đã cấu hình. */
  const allowed = (ctx: Context) => !!ctx.chat && !!ctx.from && ((ctx.chat.type === "private" && isAdmin(ctx.from.id)) || (groupId !== 0 && ctx.chat.id === groupId));
  /** Admin đã bấm nút, đang chờ gửi file (khoá chat:user). */
  const waiting = new Set<string>();
  const key = (ctx: Context) => `${ctx.chat?.id}:${ctx.from?.id}`;
  /** Site đang có recap đợi cookies: link đang đợi + mtime file cookies lúc báo (file đổi sau đó → báo lại được). */
  const pending = new Map<CookieSite, { links: Set<string>; mtimeMs: number }>();

  const bot = new Telegraf(opts.token, { handlerTimeout: 120_000 });
  bot.catch((err) => log(`lỗi xử lý tin nhắn: ${err instanceof Error ? err.message : err}`));

  bot.start(async (ctx) => {
    if (!allowed(ctx)) return;
    await ctx.reply(`Bot cookies của recap-worker ${opts.workerId}.\n\n${workerCookieStatusText(opts.workerId)}`, menu);
  });

  bot.hears(button, async (ctx) => {
    if (!allowed(ctx)) return;
    if (!isAdmin(ctx.from.id)) {
      await ctx.reply("Chỉ admin được cập nhật cookies.", menu);
      return;
    }
    waiting.add(key(ctx));
    await ctx.reply(
      [
        workerCookieStatusText(opts.workerId),
        "",
        `${ctx.from.first_name ?? "Bạn"}, gửi FILE cookies (📎) xuất khi ĐANG đăng nhập facebook.com / youtube.com — cookies.txt (Netscape, extension "Get cookies.txt LOCALLY") hoặc JSON (Cookie-Editor → Export → JSON). Bot lưu cho riêng máy ${opts.workerId} và xoá tin chứa file. Nên dùng tài khoản phụ riêng cho mỗi máy.`,
      ].join("\n"),
      menu,
    );
  });

  bot.on("document", async (ctx) => {
    if (!allowed(ctx) || !waiting.has(key(ctx))) return;
    // Xoá tin chứa file trước (cookies = mật khẩu).
    await ctx.deleteMessage(ctx.message.message_id).catch(() => {});
    if (!isAdmin(ctx.from.id)) {
      await ctx.reply("Chỉ admin được cập nhật cookies.");
      return;
    }
    const { file_id: fileId, file_size: fileSize } = ctx.message.document;
    if (fileSize && fileSize > MAX_COOKIE_FILE) {
      await ctx.reply("❌ File cookies quá lớn (> 2MB) — chỉ xuất cookies của facebook.com / youtube.com.");
      return;
    }
    try {
      const response = await fetch(await ctx.telegram.getFileLink(fileId));
      if (!response.ok) throw new Error(`Tải file từ Telegram thất bại: HTTP ${response.status}`);
      const saved = saveUploadedCookies(await response.text());
      waiting.delete(key(ctx));
      log(`đã lưu cookies ${saved.map((s) => s.site).join(", ")} (admin ${ctx.from.id})`);
      const resumed = new Map(saved.map((s) => [s.site, pending.get(s.site)?.links.size ?? 0]));
      for (const s of saved) pending.delete(s.site);
      opts.onCookiesSaved?.(saved.map((s) => s.site));
      await ctx.reply(
        [
          ...saved.map(
            (s) =>
              `✅ [${opts.workerId}] Cookies ${SITE_LABEL[s.site]}: ${s.count} cookie, ${describeExpiry(s.expiresAt)}.${resumed.get(s.site) ? ` Chạy tiếp ${resumed.get(s.site)} recap đang đợi.` : ""}`,
          ),
          "(Đã xoá tin chứa file.)",
        ].join("\n"),
        menu,
      );
    } catch (err) {
      await ctx.reply(`❌ [${opts.workerId}] Không lưu được cookies:\n${err instanceof Error ? err.message : String(err)}`, menu);
    }
  });

  bot.on("text", async (ctx) => {
    if (!allowed(ctx) || !waiting.has(key(ctx))) return;
    if (ctx.message.text === button || ctx.message.text.startsWith("/")) return;
    // Không nhận cookies dán dạng text (lộ trong lịch sử chat) — xoá tin, nhắc gửi file.
    await ctx.deleteMessage(ctx.message.message_id).catch(() => {});
    await ctx.reply(`"${button}": gửi FILE cookies (📎), không dán text.`, menu);
  });

  const alertTargets = groupId !== 0 ? [groupId] : opts.admins.map(Number).filter((n) => Number.isFinite(n) && n !== 0);
  const stopMonitor = alertTargets.length
    ? startCookieExpiryMonitor(bot.telegram, alertTargets, { button, prefix: `[${opts.workerId}]` })
    : () => {};

  const notifyCookiesNeeded: WorkerCookieBot["notifyCookiesNeeded"] = async ({ site, link, reason }) => {
    const mtimeMs = cookieStatus(site).mtimeMs;
    const cur = pending.get(site);
    if (cur && cur.mtimeMs === mtimeMs) {
      // Đã báo cho bản file này — chỉ ghi thêm link, không nhắn lại.
      cur.links.add(link);
      return;
    }
    pending.set(site, { links: new Set([link]), mtimeMs });
    const text = `⏸ [${opts.workerId}] Cookies ${SITE_LABEL[site]} hết phiên (${reason}). Recap đang đợi:\n${link}\n\nBấm "${button}" rồi gửi FILE cookies ${SITE_LABEL[site]} mới — máy tự chạy tiếp recap.`;
    for (const chatId of alertTargets) {
      await bot.telegram.sendMessage(chatId, text.slice(0, 4000), menu).catch((err) => log(`không gửi được báo cần cookies tới ${chatId}: ${err instanceof Error ? err.message : err}`));
    }
  };

  let stopped = false;
  bot
    .launch(() => log(`đang chạy — ${groupId !== 0 ? `nhóm ${groupId} + ` : ""}chat riêng với admin, nút "${button}".`))
    .catch((err) => {
      if (!stopped) log(`không chạy được bot Telegram (kiểm tra RECAP_WORKER_BOT_TOKEN, mỗi worker 1 bot riêng): ${err instanceof Error ? err.message : err}`);
    });

  const stop = () => {
    if (stopped) return;
    stopped = true;
    stopMonitor();
    try {
      bot.stop("worker stop");
    } catch {
      // bot chưa kịp chạy
    }
  };
  return { stop, notifyCookiesNeeded };
}
