/**
 * Cookies đăng nhập Facebook / YouTube cho yt-dlp (skill recap: scripts/download.sh đọc ~/.config/fb-cookies.txt và
 * ~/.config/yt-cookies.txt — đổi bằng FB_COOKIES_FILE / YT_COOKIES_FILE).
 * Recap-worker: MỖI worker (RECAP_WORKER_ID, cả từng luồng -2, -3… trong 1 tiến trình) 1 bộ file cookies riêng —
 * useWorkerCookieFiles; các hàm dưới nhận `files` (CookieFiles) của worker đó, bỏ trống = file mặc định (bot chính).
 *
 * - Nút "🍪 Cookies FB/YouTube": admin gửi file cookies (Netscape cookies.txt hoặc JSON của Cookie-Editor) → nhận diện
 *   site theo domain, kiểm cookie đăng nhập (FB: c_user + xs; YouTube: SID / __Secure-1PSID / __Secure-3PSID / LOGIN_INFO),
 *   ghi file Netscape quyền 600. File có cả 2 site → ghi cả 2.
 * - Hạn dùng tính theo ngày hết hạn ghi trong file (cookie đăng nhập hết hạn sớm nhất) — không đăng nhập thử.
 * - Theo dõi: lúc khởi động + mỗi 6 giờ, báo nhóm khi còn ≤ COOKIES_WARN_DAYS ngày (mặc định 3) và khi đã hết hạn;
 *   mỗi mức báo 1 lần cho mỗi bản file (storage/site-cookies-alerts.json).
 * - Không bao giờ in giá trị cookie ra log / tin nhắn.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Telegram } from "telegraf";

export type CookieSite = "facebook" | "youtube";
export const COOKIE_SITES: CookieSite[] = ["facebook", "youtube"];
export const SITE_LABEL: Record<CookieSite, string> = { facebook: "Facebook", youtube: "YouTube" };

export interface Cookie {
  domain: string;
  includeSubdomains: boolean;
  path: string;
  secure: boolean;
  /** Giây Unix; 0 = cookie phiên (không có hạn trong file). */
  expires: number;
  name: string;
  value: string;
  httpOnly: boolean;
}

const SITE_DOMAINS: Record<CookieSite, RegExp> = {
  facebook: /(^|\.)(facebook\.com|fb\.com|fb\.watch|messenger\.com)$/i,
  youtube: /(^|\.)(youtube\.com|youtu\.be|google\.com)$/i,
};
/** Cookie đăng nhập: FB cần ĐỦ cả nhóm; YouTube cần ÍT NHẤT 1. */
const LOGIN_COOKIES: Record<CookieSite, { names: string[]; all: boolean }> = {
  facebook: { names: ["c_user", "xs"], all: true },
  youtube: { names: ["SID", "__Secure-1PSID", "__Secure-3PSID", "LOGIN_INFO"], all: false },
};
const ENV_PATH: Record<CookieSite, { env: string; file: string }> = {
  facebook: { env: "FB_COOKIES_FILE", file: "fb-cookies.txt" },
  youtube: { env: "YT_COOKIES_FILE", file: "yt-cookies.txt" },
};
const alertsFile = () => path.resolve(process.env.COOKIES_ALERTS_FILE || "./storage/site-cookies-alerts.json");
const DAY_MS = 86_400_000;
export const COOKIES_WARN_DAYS = Math.max(0, Number(process.env.COOKIES_WARN_DAYS ?? 3) || 3);
const CHECK_INTERVAL_MS = 6 * 3600_000;

/** Bộ file cookies của 1 worker (site → đường dẫn). Thiếu site → file mặc định (env / ~/.config). */
export type CookieFiles = Partial<Record<CookieSite, string>>;

export function cookiesPath(site: CookieSite, files?: CookieFiles): string {
  if (files?.[site]) return path.resolve(files[site]!);
  const e = ENV_PATH[site];
  return path.resolve(process.env[e.env] || path.join(os.homedir(), ".config", e.file));
}

/** Thư mục gốc chứa cookies riêng của từng recap-worker: <gốc>/<workerId>/. */
export function workerCookiesBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.RECAP_WORKER_COOKIES_DIR?.trim() || path.join(os.homedir(), ".config", "recap-cookies"));
}

export interface WorkerCookieFiles {
  dir: string;
  files: Record<CookieSite, string>;
  /** Trạng thái báo hạn cookies của worker này. */
  alertsFile: string;
  /** Site vừa chép từ file dùng chung cũ (~/.config/…) sang thư mục riêng (lần đầu nâng cấp). */
  copiedFromShared: CookieSite[];
}

/** Biến env của lượt Claude để skills/.../download.sh (yt-dlp) đọc đúng file cookies của worker. */
export function cookieFilesEnv(files: CookieFiles): Record<string, string> {
  const env: Record<string, string> = {};
  for (const site of COOKIE_SITES) if (files[site]) env[ENV_PATH[site].env] = path.resolve(files[site]!);
  return env;
}

/**
 * Bộ file cookies RIÊNG của recap-worker `workerId`: <gốc>/<workerId>/{fb,yt}-cookies.txt (+ alerts-state.json). Bot cookies
 * của worker ghi vào đó, lượt Claude của worker nhận FB_COOKIES_FILE / YT_COOKIES_FILE trỏ tới đó (cookieFilesEnv) — FB_/YT_COOKIES_FILE
 * trong .env bị bỏ qua (dùng chung sẽ lẫn tài khoản giữa các worker).
 * `copyShared`: thư mục riêng chưa có file mà có file dùng chung cũ ~/.config/<file> → chép sang (quyền 600) để không mất cookies
 * đang chạy khi nâng cấp — chỉ bật cho 1 worker / máy (các worker khác cần cookies tài khoản KHÁC, chép tay vào thư mục của nó).
 */
export function useWorkerCookieFiles(workerId: string, opts: { copyShared?: boolean; env?: NodeJS.ProcessEnv } = {}): WorkerCookieFiles {
  const dir = path.join(workerCookiesBaseDir(opts.env ?? process.env), workerId.replace(/[^A-Za-z0-9_.-]/g, "-"));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = {} as Record<CookieSite, string>;
  const copiedFromShared: CookieSite[] = [];
  for (const site of COOKIE_SITES) {
    const e = ENV_PATH[site];
    const own = path.join(dir, e.file);
    const shared = path.join(os.homedir(), ".config", e.file);
    if (opts.copyShared && !fs.existsSync(own) && fs.existsSync(shared) && fs.statSync(shared).size > 0) {
      fs.copyFileSync(shared, own);
      fs.chmodSync(own, 0o600);
      copiedFromShared.push(site);
    }
    files[site] = own;
  }
  return { dir, files, alertsFile: path.join(dir, "alerts-state.json"), copiedFromShared };
}

/** Site của 1 link (yt-dlp) — chỉ Facebook / YouTube dùng cookies của bot. */
export function siteOfLink(link: string): CookieSite | null {
  let host = "";
  try {
    host = new URL(link).hostname;
  } catch {
    return null;
  }
  if (SITE_DOMAINS.facebook.test(host)) return "facebook";
  if (/(^|\.)(youtube\.com|youtu\.be)$/i.test(host)) return "youtube";
  return null;
}

export function siteOfDomain(domain: string): CookieSite | null {
  const d = domain.replace(/^\./, "");
  for (const s of COOKIE_SITES) if (SITE_DOMAINS[s].test(d)) return s;
  return null;
}

/** Đọc Netscape cookies.txt hoặc JSON (Cookie-Editor / EditThisCookie: mảng hoặc { cookies: [...] }). Sai định dạng → lỗi. */
export function parseCookies(text: string): Cookie[] {
  const t = text.replace(/^\uFEFF/, "").trim();
  if (!t) throw new Error("File cookies rỗng.");
  if (t.startsWith("[") || t.startsWith("{")) {
    let v: unknown;
    try {
      v = JSON.parse(t);
    } catch {
      throw new Error("File cookies JSON không đọc được (JSON sai).");
    }
    const arr = Array.isArray(v) ? v : Array.isArray((v as { cookies?: unknown })?.cookies) ? (v as { cookies: unknown[] }).cookies : null;
    if (!arr) throw new Error("File cookies JSON phải là mảng cookie (xuất bằng Cookie-Editor → Export → JSON).");
    const out: Cookie[] = [];
    for (const c of arr as Record<string, unknown>[]) {
      if (!c || typeof c.name !== "string" || typeof c.domain !== "string") continue;
      const hostOnly = c.hostOnly === true;
      const exp = Number(c.expirationDate ?? c.expires ?? 0);
      out.push({
        domain: hostOnly ? String(c.domain).replace(/^\./, "") : String(c.domain).startsWith(".") ? String(c.domain) : `.${c.domain}`,
        includeSubdomains: !hostOnly,
        path: typeof c.path === "string" && c.path ? c.path : "/",
        secure: c.secure === true,
        expires: c.session === true || !Number.isFinite(exp) || exp <= 0 ? 0 : Math.floor(exp),
        name: c.name,
        value: String(c.value ?? ""),
        httpOnly: c.httpOnly === true,
      });
    }
    return out;
  }
  const out: Cookie[] = [];
  for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const trimmed = raw.replace(/\r$/, "").trimStart();
    const httpOnly = trimmed.startsWith("#HttpOnly_");
    if (!trimmed.trim() || (trimmed.startsWith("#") && !httpOnly)) continue;
    const f = (httpOnly ? trimmed.slice("#HttpOnly_".length) : trimmed).split("\t");
    if (f.length < 7) continue;
    const exp = Number(f[4]);
    out.push({
      domain: f[0].trim(),
      includeSubdomains: f[1].trim().toUpperCase() === "TRUE",
      path: f[2] || "/",
      secure: f[3].trim().toUpperCase() === "TRUE",
      expires: Number.isFinite(exp) && exp > 0 ? Math.floor(exp) : 0,
      name: f[5],
      value: f.slice(6).join("\t"),
      httpOnly,
    });
  }
  if (!out.length) throw new Error("Không thấy cookie nào — gửi file cookies.txt (Netscape) hoặc JSON của Cookie-Editor.");
  return out;
}

export function toNetscape(cookies: Cookie[]): string {
  const lines = ["# Netscape HTTP Cookie File", "# Ghi bởi bot (nút 🍪 Cookies) — không sửa tay.", ""];
  for (const c of cookies) {
    const domain = c.includeSubdomains && !c.domain.startsWith(".") ? `.${c.domain}` : c.domain;
    lines.push([`${c.httpOnly ? "#HttpOnly_" : ""}${domain}`, c.includeSubdomains ? "TRUE" : "FALSE", c.path, c.secure ? "TRUE" : "FALSE", String(c.expires), c.name, c.value].join("\t"));
  }
  return `${lines.join("\n")}\n`;
}

export interface SiteCookieInfo {
  site: CookieSite;
  /** Cookie đăng nhập còn thiếu (rỗng = đủ). */
  missing: string[];
  /** Hạn (ms) = cookie đăng nhập hết hạn sớm nhất; null = chỉ có cookie phiên / không rõ hạn. */
  expiresAt: number | null;
  count: number;
}

/** Kiểm cookie đăng nhập + hạn của 1 site (cookie đã hết hạn coi như không có). */
export function inspectSite(cookies: Cookie[], site: CookieSite): SiteCookieInfo {
  const mine = cookies.filter((c) => siteOfDomain(c.domain) === site);
  const spec = LOGIN_COOKIES[site];
  // YouTube: yt-dlp gửi cookie của youtube.com — cookie google.com không đủ.
  const loginPool = site === "youtube" ? mine.filter((c) => /youtube\.com$/i.test(c.domain.replace(/^\./, ""))) : mine;
  const present = spec.names.filter((n) => loginPool.some((c) => c.name === n));
  const missing = spec.all ? spec.names.filter((n) => !present.includes(n)) : present.length ? [] : [spec.names.join(" / ")];
  const exps = loginPool.filter((c) => present.includes(c.name) && c.expires > 0).map((c) => c.expires * 1000);
  // FB cần đủ cả nhóm → hạn = cookie sớm nhất; YouTube chỉ cần 1 → hạn = cookie muộn nhất còn lại.
  const expiresAt = exps.length ? (spec.all ? Math.min(...exps) : Math.max(...exps)) : null;
  return { site, missing, expiresAt, count: mine.length };
}

export interface SavedSite {
  site: CookieSite;
  path: string;
  expiresAt: number | null;
  count: number;
}

function writeSecure(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

/**
 * Nhận nội dung file cookies upload → ghi file từng site hợp lệ. Không site nào hợp lệ → lỗi (nêu cookie thiếu / đã hết hạn).
 * Ghi xong xoá trạng thái đã báo của site đó (bản file mới báo lại từ đầu).
 */
export function saveUploadedCookies(text: string, now = Date.now(), files?: CookieFiles, alertsPath = alertsFile()): SavedSite[] {
  const cookies = parseCookies(text);
  const saved: SavedSite[] = [];
  const problems: string[] = [];
  for (const site of COOKIE_SITES) {
    const info = inspectSite(cookies, site);
    if (!info.count) continue;
    if (info.missing.length) {
      problems.push(`${SITE_LABEL[site]}: thiếu cookie đăng nhập ${info.missing.join(", ")} (xuất cookies khi ĐANG đăng nhập)`);
      continue;
    }
    if (info.expiresAt !== null && info.expiresAt <= now) {
      problems.push(`${SITE_LABEL[site]}: cookie đăng nhập đã hết hạn từ ${formatDate(info.expiresAt)} — đăng nhập lại rồi xuất file mới`);
      continue;
    }
    const keep = cookies.filter((c) => siteOfDomain(c.domain) === site && (c.expires === 0 || c.expires * 1000 > now));
    const file = cookiesPath(site, files);
    writeSecure(file, toNetscape(keep));
    saved.push({ site, path: file, expiresAt: info.expiresAt, count: keep.length });
  }
  if (!saved.length) {
    throw new Error(problems.length ? problems.join("\n") : "File không có cookie của facebook.com hay youtube.com.");
  }
  const alerts = readAlerts(alertsPath);
  for (const s of saved) delete alerts[s.site];
  writeAlerts(alerts, alertsPath);
  return saved;
}

export interface CookieStatus {
  site: CookieSite;
  path: string;
  exists: boolean;
  /** File có cookie đăng nhập (đủ). */
  loggedIn: boolean;
  expiresAt: number | null;
  mtimeMs: number;
}

/** Trạng thái file cookies đang dùng trên đĩa (đọc lại mỗi lần — file có thể sửa tay). */
export function cookieStatus(site: CookieSite, files?: CookieFiles): CookieStatus {
  const file = cookiesPath(site, files);
  try {
    const st = fs.statSync(file);
    const info = inspectSite(parseCookies(fs.readFileSync(file, "utf-8")), site);
    return { site, path: file, exists: true, loggedIn: !info.missing.length, expiresAt: info.expiresAt, mtimeMs: st.mtimeMs };
  } catch {
    return { site, path: file, exists: fs.existsSync(file), loggedIn: false, expiresAt: null, mtimeMs: 0 };
  }
}

/** File cookies của site đã hết hạn theo ngày trong file (có file mà hết hạn / thiếu cookie đăng nhập). Không có file → false. */
export function cookiesExpired(site: CookieSite, now = Date.now(), files?: CookieFiles): boolean {
  const s = cookieStatus(site, files);
  if (!s.exists) return false;
  return !s.loggedIn || (s.expiresAt !== null && s.expiresAt <= now);
}

/** Cookies của site đã được thay (file mới hơn mốc `sinceMs`) và còn dùng được. */
export function cookiesRenewedSince(site: CookieSite, sinceMs: number, now = Date.now(), files?: CookieFiles): boolean {
  const s = cookieStatus(site, files);
  return s.exists && s.mtimeMs > sinceMs && !cookiesExpired(site, now, files);
}

const COOKIE_ERROR_RE =
  /COOKIES_EXPIRED|sign in to confirm|not a bot|cookies? (are|is) no longer valid|cookies?[^\n]{0,40}(expired|hết hạn|hết phiên|invalid|không hợp lệ)|login required|log ?in required|requires? (login|authentication)|only available for registered users|use --cookies|cần đăng nhập|phải đăng nhập/i;

/**
 * Video gốc không còn tải được với BẤT KỲ cookies nào: người đăng xoá, kênh bị khoá, video riêng tư, không tồn tại.
 * Dòng "VIDEO_UNAVAILABLE: <lý do>" (prompt yêu cầu Claude ghi) hoặc câu lỗi yt-dlp tương ứng.
 * Không gồm "content isn't available" (YouTube chặn tạm theo phiên / Facebook cần đăng nhập) — cái đó vẫn là lỗi cookies.
 */
const VIDEO_GONE_RE =
  /VIDEO_UNAVAILABLE|removed by the (uploader|user)|video has been removed|account associated with this video has been terminated|this video (does not|doesn't) exist|video is no longer available|this video is private|^\s*(ERROR: .*)?private video\b/im;

/** Câu lỗi cho thấy video gốc đã bị xoá / không còn → trả về dòng lý do (để báo người dùng); không thì null. */
export function videoUnavailableReason(text: string): string | null {
  const m = VIDEO_GONE_RE.exec(text);
  if (!m) return null;
  const line = text.slice(text.lastIndexOf("\n", m.index) + 1).split("\n")[0];
  return line.replace(/^\W*VIDEO_UNAVAILABLE:\s*/, "").trim().slice(0, 300) || m[0];
}

/**
 * Lỗi recap (thông báo lỗi + câu trả lời Claude) do cookies hết phiên của site nào? Chỉ Facebook / YouTube.
 * Dòng "COOKIES_EXPIRED: <site>" (prompt yêu cầu Claude ghi) ưu tiên; không thì nhận theo câu lỗi yt-dlp.
 * Video đã bị xoá / không còn → KHÔNG phải lỗi cookies (cookies mới cũng không tải được), kể cả khi lần thử không cookie
 * trước đó bị "Sign in to confirm".
 */
export function cookieFailureSite(link: string, text: string): CookieSite | null {
  const site = siteOfLink(link);
  if (!site || videoUnavailableReason(text)) return null;
  return COOKIE_ERROR_RE.test(text) ? site : null;
}

export function formatDate(ms: number): string {
  return new Date(ms).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour12: false });
}

export function describeExpiry(expiresAt: number | null, now = Date.now()): string {
  if (expiresAt === null) return "không ghi hạn (cookie phiên) — bot không báo trước được";
  const days = (expiresAt - now) / DAY_MS;
  if (days <= 0) return `ĐÃ HẾT HẠN từ ${formatDate(expiresAt)}`;
  return `hết hạn ${formatDate(expiresAt)} (còn ${days >= 1 ? `${Math.floor(days)} ngày` : `${Math.max(1, Math.round(days * 24))} giờ`})`;
}

// --- Theo dõi hạn ---------------------------------------------------------------------------------------------------------

type AlertLevel = "soon" | "expired";
type Alerts = Partial<Record<CookieSite, { mtimeMs: number; levels: AlertLevel[] }>>;

function readAlerts(file = alertsFile()): Alerts {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    return v && typeof v === "object" ? (v as Alerts) : {};
  } catch {
    return {};
  }
}

function writeAlerts(a: Alerts, file = alertsFile()): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(a, null, 2));
  } catch (err) {
    console.warn("[cookies] không ghi được trạng thái báo hạn:", err instanceof Error ? err.message : err);
  }
}

/** Mức cần báo của 1 file cookies lúc `now` (null = chưa cần báo). */
export function alertLevel(s: Pick<CookieStatus, "exists" | "loggedIn" | "expiresAt">, now = Date.now(), warnDays = COOKIES_WARN_DAYS): AlertLevel | null {
  if (!s.exists) return null;
  if (!s.loggedIn || (s.expiresAt !== null && s.expiresAt <= now)) return "expired";
  if (s.expiresAt !== null && s.expiresAt - now <= warnDays * DAY_MS) return "soon";
  return null;
}

/** Cách báo hạn: nút gửi cookies mới (bot chính: "🍪 Cookies FB/YouTube"; recap-worker: nút riêng) + tiền tố (vd tên máy worker). */
export interface CookieAlertOptions {
  button?: string;
  prefix?: string;
  /** File cookies của worker (mặc định: file của bot chính). */
  files?: CookieFiles;
  /** Trạng thái đã báo (mặc định COOKIES_ALERTS_FILE / storage/site-cookies-alerts.json). */
  alertsFile?: string;
}

/** Các tin cần gửi lần kiểm này; ghi lại mức đã báo (mỗi mức 1 lần / bản file). */
export function collectCookieAlerts(now = Date.now(), file = alertsFile(), opts: CookieAlertOptions = {}): string[] {
  const button = opts.button ?? "🍪 Cookies FB/YouTube";
  const prefix = opts.prefix ? `${opts.prefix} ` : "";
  const alerts = readAlerts(file);
  const msgs: string[] = [];
  let changed = false;
  for (const site of COOKIE_SITES) {
    const s = cookieStatus(site, opts.files);
    const level = alertLevel(s, now);
    if (!level) continue;
    let rec = alerts[site];
    if (!rec || rec.mtimeMs !== s.mtimeMs) rec = { mtimeMs: s.mtimeMs, levels: [] };
    if (rec.levels.includes(level)) continue;
    rec.levels.push(level);
    alerts[site] = rec;
    changed = true;
    msgs.push(
      level === "expired"
        ? `${prefix}🍪❌ Cookies ${SITE_LABEL[site]} ${s.loggedIn ? describeExpiry(s.expiresAt, now) : "không còn cookie đăng nhập"} — link ${SITE_LABEL[site]} công khai vẫn tải không cookie; link bị đòi đăng nhập sẽ đợi tới khi gửi file mới qua nút "${button}".`
        : `${prefix}🍪⚠️ Cookies ${SITE_LABEL[site]} sắp hết hạn: ${describeExpiry(s.expiresAt, now)}. Đăng nhập lại rồi gửi file mới qua nút "${button}".`,
    );
  }
  if (changed) writeAlerts(alerts, file);
  return msgs;
}

/** Bộ theo dõi đang chạy, theo file trạng thái (mỗi worker 1 bộ; gọi lại cùng file không tạo thêm). */
const monitors = new Map<string, NodeJS.Timeout>();

/** Kiểm hạn lúc khởi động + mỗi 6 giờ, báo vào các chat `chatIds` (1 số hoặc danh sách). Trả hàm dừng. */
export function startCookieExpiryMonitor(tg: Telegram, chatIds: number | number[], opts: CookieAlertOptions = {}): () => void {
  const key = path.resolve(opts.alertsFile ?? alertsFile());
  const stop = () => {
    const t = monitors.get(key);
    if (t) clearInterval(t);
    monitors.delete(key);
  };
  if (monitors.has(key)) return stop;
  const targets = Array.isArray(chatIds) ? chatIds : [chatIds];
  const run = async () => {
    for (const m of collectCookieAlerts(Date.now(), key, opts)) {
      for (const chatId of targets) {
        await tg.sendMessage(chatId, m).catch((err) => console.warn(`[cookies] không gửi được báo hạn tới ${chatId}:`, err instanceof Error ? err.message : err));
      }
    }
  };
  void run();
  const t = setInterval(() => void run(), CHECK_INTERVAL_MS);
  t.unref?.();
  monitors.set(key, t);
  return stop;
}
