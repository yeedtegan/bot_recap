/**
 * Bot Telegram nhỏ trên MÁY RECAP-WORKER — chỉ để admin gửi file cookies Facebook / YouTube riêng cho máy này
 * MỖI worker 1 bộ file riêng (~/.config/recap-cookies/<workerId>/{fb,yt}-cookies.txt — useWorkerCookieFiles trong siteCookies.ts;
 * lượt Claude của worker nhận FB_COOKIES_FILE / YT_COOKIES_FILE trỏ tới đó). 1 tiến trình nhiều luồng (RECAP_WORKER_LANES) →
 * 1 bot, mỗi worker 1 nút "🍪 Cookies <workerId>": bấm nút của worker nào thì file gửi lên lưu cho worker đó.
 *
 * - Bật khi có RECAP_WORKER_BOT_TOKEN (scripts/recap-worker.ts). Mỗi worker 1 bot RIÊNG (tạo qua @BotFather): Telegram
 *   không cho 2 tiến trình cùng nhận tin bằng 1 token, và token của bot điều phối đang được bot điều phối dùng.
 * - Nhận lệnh: chat riêng với admin (ADMINS), hoặc nhóm RECAP_WORKER_BOT_CHAT_ID nếu đặt. Nút mang tên worker
 *   ("🍪 Cookies <workerId>", mỗi worker 1 nút) để không lẫn với nút "🍪 Cookies FB/YouTube" của bot điều phối khi chung 1 nhóm.
 * - Báo hạn cookies (lúc khởi động + mỗi 6 giờ) vào RECAP_WORKER_BOT_CHAT_ID, không đặt thì nhắn riêng từng admin
 *   (admin phải /start bot trước thì bot mới nhắn được).
 * - Recap đang đợi cookies (RecapWorker.onCookiesNeeded → notifyCookiesNeeded): báo 1 lần / site cho tới khi file được thay;
 *   nhận file mới → onCookiesSaved (worker kiểm lại ngay, chạy tiếp recap đang đợi).
 * - Khởi động → nhắn "vừa khởi động" + trạng thái cookies tới mọi nơi nhận báo (log ghi nơi nào gửi không được).
 * - /test (admin): gửi tin thử tới mọi nơi bot báo (nhóm hoặc từng admin) rồi trả kết quả từng nơi — kiểm trước khi cần báo thật.
 * - Không bao giờ in giá trị cookie ra log / tin nhắn; xoá tin chứa file ngay khi nhận.
 */
import { Markup, Telegraf, type Context } from "telegraf";
import { COOKIE_SITES, SITE_LABEL, cookieStatus, describeExpiry, saveUploadedCookies, startCookieExpiryMonitor, type CookieFiles, type CookieSite } from "./siteCookies";

/** 1 worker (luồng) dùng bot này: id + bộ file cookies riêng. */
export interface CookieBotWorker {
  id: string;
  /** Bỏ trống = file mặc định của máy (~/.config). */
  files?: CookieFiles;
  /** Trạng thái báo hạn riêng (bỏ trống = mặc định). */
  alertsFile?: string;
}

export interface WorkerCookieBotOptions {
  token: string;
  /** Tên tiến trình worker (tên bot trong tin nhắn). */
  workerId: string;
  /** Các worker dùng bot này, mỗi worker 1 bộ cookies (mặc định: 1 worker = workerId, file mặc định). */
  workers?: CookieBotWorker[];
  /** Id Telegram admin (chuỗi số). */
  admins: string[];
  /** Nhóm nhận lệnh + báo hạn (0 / undefined = chỉ chat riêng với admin). */
  chatId?: number;
  log?: (message: string) => void;
  /** Vừa lưu cookies mới của `sites` cho worker `workerId` (worker đó kiểm lại ngay). */
  onCookiesSaved?: (workerId: string, sites: CookieSite[]) => void;
}

export interface WorkerCookieBot {
  stop: () => void;
  /** Recap của worker `workerId` đang đợi cookies mới của `site` — báo admin (1 lần / worker + site tới khi file được thay). */
  notifyCookiesNeeded: (e: { workerId?: string; site: CookieSite; link: string; reason: string }) => Promise<void>;
  /** Gửi tin thử tới mọi nơi nhận báo; trả 1 dòng kết quả / nơi. */
  sendTest: (by?: string) => Promise<string[]>;
}

/** Lỗi Telegram khi nhắn → gợi ý cách sửa. */
export function explainSendError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/can't initiate conversation|chat not found|bot was blocked/i.test(msg)) return `${msg} — admin cần mở chat riêng với bot và bấm /start (không chặn bot).`;
  if (/not a member|kicked|have no rights/i.test(msg)) return `${msg} — thêm bot vào nhóm và cho quyền gửi tin.`;
  return msg;
}

const MAX_COOKIE_FILE = 2_000_000;
/** sendTest(STARTUP): tin báo khởi động thay cho tin thử. */
const STARTUP = "startup";

/** Nút gửi cookies của 1 worker. */
export const cookieButton = (workerId: string) => `🍪 Cookies ${workerId}`;

/** Nội dung trạng thái cookies của 1 worker (file riêng của nó). */
export function workerCookieStatusText(workerId: string, files?: CookieFiles): string {
  return [
    `🖥 Worker ${workerId}:`,
    ...COOKIE_SITES.map((site) => {
      const s = cookieStatus(site, files);
      return `• ${SITE_LABEL[site]}: ${!s.exists ? "chưa có file" : !s.loggedIn ? "file không còn cookie đăng nhập" : describeExpiry(s.expiresAt)}`;
    }),
  ].join("\n");
}

/** Khởi động bot cookies của worker. Lỗi kết nối Telegram chỉ ghi log — không làm chết worker. */
export function startWorkerCookieBot(opts: WorkerCookieBotOptions): WorkerCookieBot {
  const log = opts.log ?? ((m: string) => console.log(`[worker-cookie-bot ${opts.workerId}] ${m}`));
  const workers: CookieBotWorker[] = opts.workers?.length ? opts.workers : [{ id: opts.workerId }];
  const byId = new Map(workers.map((w) => [w.id, w]));
  const byButton = new Map(workers.map((w) => [cookieButton(w.id), w]));
  const workerOf = (id: string | undefined) => (id && byId.get(id)) || workers[0];
  const menu = Markup.keyboard(workers.map((w) => [cookieButton(w.id)])).resize();
  const allStatus = () => workers.map((w) => workerCookieStatusText(w.id, w.files)).join("\n\n");
  const isAdmin = (userId: number | undefined) => userId !== undefined && opts.admins.includes(String(userId));
  const groupId = opts.chatId && Number.isFinite(opts.chatId) ? opts.chatId : 0;
  /** Chat được nhận lệnh: chat riêng với admin, hoặc nhóm đã cấu hình. */
  const allowed = (ctx: Context) => !!ctx.chat && !!ctx.from && ((ctx.chat.type === "private" && isAdmin(ctx.from.id)) || (groupId !== 0 && ctx.chat.id === groupId));
  /** Admin đã bấm nút của worker nào, đang chờ gửi file (khoá chat:user → workerId). */
  const waiting = new Map<string, string>();
  const key = (ctx: Context) => `${ctx.chat?.id}:${ctx.from?.id}`;
  /** Worker + site đang có recap đợi cookies (khoá "<workerId>:<site>"): link đang đợi + mtime file lúc báo (file đổi → báo lại được). */
  const pending = new Map<string, { links: Set<string>; mtimeMs: number }>();
  const pendingKey = (workerId: string, site: CookieSite) => `${workerId}:${site}`;

  const bot = new Telegraf(opts.token, { handlerTimeout: 120_000 });
  bot.catch((err) => log(`lỗi xử lý tin nhắn: ${err instanceof Error ? err.message : err}`));

  bot.start(async (ctx) => {
    if (!allowed(ctx)) return;
    await ctx.reply(`Bot cookies của recap-worker ${opts.workerId}.\n\n${allStatus()}`, menu);
  });

  // /test: gửi tin thử tới mọi nơi bot báo (nhóm RECAP_WORKER_BOT_CHAT_ID hoặc từng admin) — kiểm admin đã /start bot chưa,
  // bot có trong nhóm chưa, trước khi cần báo cookies thật.
  bot.command("test", async (ctx) => {
    if (!allowed(ctx)) return;
    if (!isAdmin(ctx.from.id)) {
      await ctx.reply("Chỉ admin được dùng /test.", menu);
      return;
    }
    if (!alertTargets.length) {
      await ctx.reply("Chưa có nơi nhận báo: đặt ADMINS (hoặc RECAP_WORKER_BOT_CHAT_ID) cho worker.", menu);
      return;
    }
    const results = await sendTest(`gửi bởi ${ctx.from.first_name ?? ctx.from.id}`);
    await ctx.reply([`🧪 Kết quả gửi thử từ máy ${opts.workerId}:`, ...results].join("\n"), menu);
  });

  bot.hears([...byButton.keys()], async (ctx) => {
    if (!allowed(ctx)) return;
    if (!isAdmin(ctx.from.id)) {
      await ctx.reply("Chỉ admin được cập nhật cookies.", menu);
      return;
    }
    const w = byButton.get(ctx.message.text)!;
    waiting.set(key(ctx), w.id);
    await ctx.reply(
      [
        workerCookieStatusText(w.id, w.files),
        "",
        `${ctx.from.first_name ?? "Bạn"}, gửi FILE cookies (📎) xuất khi ĐANG đăng nhập facebook.com / youtube.com — cookies.txt (Netscape, extension "Get cookies.txt LOCALLY") hoặc JSON (Cookie-Editor → Export → JSON). Bot lưu cho riêng worker ${w.id} và xoá tin chứa file. Mỗi worker nên dùng 1 tài khoản phụ riêng.`,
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
      const w = workerOf(waiting.get(key(ctx)));
      const saved = saveUploadedCookies(await response.text(), Date.now(), w.files, w.alertsFile);
      waiting.delete(key(ctx));
      log(`đã lưu cookies ${saved.map((s) => s.site).join(", ")} cho worker ${w.id} (admin ${ctx.from.id})`);
      const resumed = new Map(saved.map((s) => [s.site, pending.get(pendingKey(w.id, s.site))?.links.size ?? 0]));
      for (const s of saved) pending.delete(pendingKey(w.id, s.site));
      opts.onCookiesSaved?.(w.id, saved.map((s) => s.site));
      await ctx.reply(
        [
          ...saved.map(
            (s) =>
              `✅ [${w.id}] Cookies ${SITE_LABEL[s.site]}: ${s.count} cookie, ${describeExpiry(s.expiresAt)}.${resumed.get(s.site) ? ` Chạy tiếp ${resumed.get(s.site)} recap đang đợi.` : ""}`,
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
    if (byButton.has(ctx.message.text) || ctx.message.text.startsWith("/")) return;
    // Không nhận cookies dán dạng text (lộ trong lịch sử chat) — xoá tin, nhắc gửi file.
    await ctx.deleteMessage(ctx.message.message_id).catch(() => {});
    await ctx.reply(`"${cookieButton(workerOf(waiting.get(key(ctx))).id)}": gửi FILE cookies (📎), không dán text.`, menu);
  });

  const alertTargets = groupId !== 0 ? [groupId] : opts.admins.map(Number).filter((n) => Number.isFinite(n) && n !== 0);
  // Mỗi worker 1 bộ theo dõi hạn (file + trạng thái đã báo riêng).
  const stopMonitors = alertTargets.length
    ? workers.map((w) => startCookieExpiryMonitor(bot.telegram, alertTargets, { button: cookieButton(w.id), prefix: `[${w.id}]`, files: w.files, alertsFile: w.alertsFile }))
    : [];
  const stopMonitor = () => stopMonitors.forEach((f) => f());

  const notifyCookiesNeeded: WorkerCookieBot["notifyCookiesNeeded"] = async ({ workerId, site, link, reason }) => {
    const w = workerOf(workerId);
    const mtimeMs = cookieStatus(site, w.files).mtimeMs;
    const pk = pendingKey(w.id, site);
    const cur = pending.get(pk);
    if (cur && cur.mtimeMs === mtimeMs) {
      // Đã báo cho bản file này — chỉ ghi thêm link, không nhắn lại.
      cur.links.add(link);
      return;
    }
    pending.set(pk, { links: new Set([link]), mtimeMs });
    const text = `⏸ [${w.id}] Cookies ${SITE_LABEL[site]} hết phiên (${reason}). Recap đang đợi:\n${link}\n\nBấm "${cookieButton(w.id)}" rồi gửi FILE cookies ${SITE_LABEL[site]} mới (tài khoản riêng của worker này) — worker tự chạy tiếp recap.`;
    for (const chatId of alertTargets) {
      await bot.telegram.sendMessage(chatId, text.slice(0, 4000), menu).catch((err) => log(`không gửi được báo cần cookies tới ${chatId}: ${err instanceof Error ? err.message : err}`));
    }
  };

  const sendTest: WorkerCookieBot["sendTest"] = async (by) => {
    const head = by === STARTUP ? `🟢 [${opts.workerId}] Recap-worker vừa khởi động — bot cookies đang chạy.` : `🧪 [${opts.workerId}] Tin thử của bot cookies${by ? ` (${by})` : ""}.`;
    const text = [head, "", allStatus(), "", `Nhận được tin này = bot báo được cookies hết hạn tới đây. Gửi cookies mới: nút "🍪 Cookies <worker>" của worker cần thay.`].join("\n");
    const results: string[] = [];
    for (const chatId of alertTargets) {
      try {
        await bot.telegram.sendMessage(chatId, text, menu);
        results.push(`✅ ${chatId}`);
      } catch (err) {
        results.push(`❌ ${chatId}: ${explainSendError(err)}`);
      }
    }
    log(`gửi thử: ${results.join(" | ")}`);
    return results;
  };

  let stopped = false;
  bot
    .launch(() => {
      // Báo admin / nhóm mỗi lần khởi động (kèm trạng thái cookies) — cũng là cách thấy ngay admin nào chưa /start bot.
      if (alertTargets.length) void sendTest(STARTUP);
    })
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
  return { stop, notifyCookiesNeeded, sendTest };
}
