/**
 * Server tải video (chạy ở máy có IP nhà — YouTube ít chặn, thường không cần cookie): bot điều phối gửi link, server tải bằng
 * yt-dlp rồi phát file cho worker kéo về (bot điều phối gọi qua src/fetch/fetchClient.ts, giao việc kèm link file khi tải xong).
 *
 * API (mọi đường trừ /health cần `Authorization: Bearer <FETCH_SERVER_TOKEN>`):
 *   GET  /health                → {ok, serveOnly}
 *   POST /fetch {url}           → việc tải (tạo mới / việc sẵn có cùng video). Việc lỗi gửi lại → tải lại.
 *                                 Chế độ chỉ phát file (serveOnly): video đã tải xong → trả việc đó (kèm link file), còn lại → 503
 *                                 {error: "serve_only"} (bot điều phối thử máy tải kế / để worker tự tải).
 *   GET  /fetch                 → hàng chờ: {concurrency, serveOnly, jobs: [việc + position (đang chờ) / downloaded (byte đã tải, đang tải)]}
 *   GET  /fetch/<id>            → {id, url, status: queued|downloading|done|failed, info, title, uploader, duration, size, error, file}
 *   GET  /files/<id>.mp4        → file (hỗ trợ Range — worker tải tiếp khi đứt mạng)
 *   DELETE /fetch/<id>          → xoá video (bot điều phối gọi khi đã nhận video recap); đang tải → huỷ lượt tải
 *
 * - Mã việc theo VIDEO (link YouTube: yt-<id video> — watch?v=, youtu.be, shorts… cùng 1 việc), link khác: băm link.
 * - Hàng đợi (vào trước tải trước), tải tối đa `concurrency` video song song (mặc định 2); mặc định chất lượng tốt nhất, tối đa 1080p
 *   (-S res:1080 — res = cạnh NHỎ của khung hình → phim ngang 1920×1080 và phim dọc 1080×1920 đều lấy bản 1080p); cùng độ phân giải ưu tiên H.264 + AAC (AV1 giải mã rất nặng
 *   → cắt cảnh / OCR / dựng chậm); 1080p chỉ có VP9 / AV1 thì vẫn lấy 1080p.
 * - File giữ `keepMs` kể từ lần worker hỏi / tải gần nhất rồi xoá; việc lỗi quên sau 1 giờ. Khởi động lại: nạp lại các file đã tải
 *   (<id>.mp4 + <id>.json), xoá file tải dở.
 * - Nhiều nguồn cookie (CookiePool): `cookiesBrowser` / `cookiesFile` nhận DANH SÁCH (phân tách "," ";" hoặc xuống dòng; cookiesFile có
 *   thể là THƯ MỤC → mọi *.txt trong đó, đọc lại mỗi lượt tải — thả file mới vào là dùng). Dùng 1 nguồn tới khi lỗi (YouTube chặn
 *   "not a bot", không đọc được cookie, 429) → đánh dấu lỗi `cookiesCooldownMs` (mặc định 60 phút) và tải lại NGAY bằng nguồn kế;
 *   file lỗi được thay (mtime mới hơn) → dùng lại ngay. Mọi nguồn đều lỗi → việc lỗi (bot điều phối nhờ tải lại sau).
 * - Cookie (1 nguồn — như cũ): `cookiesBrowser` (vd "chrome", "chrome:Profile 1") → yt-dlp --cookies-from-browser: mỗi lượt tải đọc cookie
 *   MỚI NHẤT của trình duyệt đang đăng nhập (không lo file cookie chết vì YouTube xoay phiên) — ưu tiên hơn `cookiesFile`.
 *   `cookiesFile`: yt-dlp dùng bản làm việc <dir>/cookies.work.txt (yt-dlp ghi đè file --cookies), file gốc mới hơn → chép lại.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createFileHandler } from "../files/fileServer";

/** Tham số cookie cho yt-dlp: trình duyệt (--cookies-from-browser) > file (chép sang <dir>/cookies.work.txt) > không có. */
export function ytdlpCookieArgs(o: { cookiesBrowser?: string; cookiesFile?: string }, dir: string, workName = "cookies.work.txt"): string[] {
  const browser = o.cookiesBrowser?.trim();
  if (browser) return ["--cookies-from-browser", browser];
  if (!o.cookiesFile) return [];
  try {
    const src = fs.statSync(o.cookiesFile);
    if (!src.size) return [];
    const work = path.join(dir, workName);
    const w = fs.existsSync(work) ? fs.statSync(work) : null;
    if (!w || !w.size || src.mtimeMs > w.mtimeMs) {
      fs.copyFileSync(o.cookiesFile, work);
      fs.chmodSync(work, 0o600);
    }
    return ["--cookies", work];
  } catch {
    return [];
  }
}

/** 1 nguồn cookie cho yt-dlp: trình duyệt (--cookies-from-browser) hoặc file Netscape (--cookies). */
export type CookieSource = { kind: "browser"; browser: string } | { kind: "file"; file: string };

/** Trạng thái 1 nguồn cookie (GET /fetch → cookies). */
export interface CookieSourceView {
  source: string;
  current: boolean;
  ok: boolean;
  badUntil?: number;
  error?: string;
  fails: number;
}

const splitList = (v?: string) => (v ?? "").split(/[;,\r\n]+/).map((s) => s.trim()).filter(Boolean);

/** Thư mục profile Firefox thường gặp theo hệ điều hành (có → máy này đã cài / dùng Firefox). */
export function firefoxProfileDirs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  if (platform === "win32") return [path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Mozilla", "Firefox", "Profiles")];
  if (platform === "darwin") return [path.join(home, "Library", "Application Support", "Firefox", "Profiles")];
  return [path.join(home, ".mozilla", "firefox"), path.join(home, "snap", "firefox", "common", ".mozilla", "firefox")];
}

/** Thư mục gốc Firefox (chứa profiles.ini) theo hệ điều hành. */
export function firefoxRootDirs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  if (platform === "win32") return [path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "Mozilla", "Firefox")];
  if (platform === "darwin") return [path.join(home, "Library", "Application Support", "Firefox")];
  return [path.join(home, ".mozilla", "firefox"), path.join(home, "snap", "firefox", "common", ".mozilla", "firefox")];
}

/** 1 profile Firefox: tên hiển thị (firefox.exe -P) + đường dẫn tuyệt đối thư mục profile. */
export interface FirefoxProfile {
  name: string;
  path: string;
}

/**
 * Đọc profiles.ini (nội dung `ini`, thư mục gốc `root`) → danh sách profile, profile MẶC ĐỊNH đứng đầu (mục [Install…] Default=,
 * hoặc Default=1), rồi các profile khác theo thứ tự trong file.
 */
export function parseFirefoxProfiles(ini: string, root: string): FirefoxProfile[] {
  const sections: Record<string, string>[] = [];
  let cur: Record<string, string> | null = null;
  for (const raw of ini.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      cur = { __name: sec[1] };
      sections.push(cur);
      continue;
    }
    const kv = /^([^=;#]+)=(.*)$/.exec(line);
    if (cur && kv) cur[kv[1].trim()] = kv[2].trim();
  }
  const installDefault = sections.find((s) => /^Install/i.test(s.__name) && s.Default)?.Default;
  const profiles = sections
    .filter((s) => /^Profile\d+$/i.test(s.__name) && s.Path)
    .map((s) => ({
      name: s.Name || s.Path,
      rel: s.Path,
      path: s.IsRelative === "0" ? s.Path : path.join(root, ...s.Path.split(/[\\/]/)),
      isDefault: s.Default === "1",
    }));
  const rank = (p: (typeof profiles)[number]) => (installDefault ? (p.rel === installDefault ? 0 : 1) : p.isDefault ? 0 : 1);
  return profiles
    .map((p, i) => ({ p, i }))
    .sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i)
    .map(({ p }) => ({ name: p.name, path: p.path }));
}

/** Các profile Firefox trên máy này có cookie (cookies.sqlite), profile mặc định đứng đầu. */
export function firefoxProfiles(roots: string[] = firefoxRootDirs()): FirefoxProfile[] {
  for (const root of roots) {
    let ini: string;
    try {
      ini = fs.readFileSync(path.join(root, "profiles.ini"), "utf-8");
    } catch {
      continue;
    }
    const list = parseFirefoxProfiles(ini, root).filter((p) => fs.existsSync(path.join(p.path, "cookies.sqlite")));
    if (list.length) return list;
  }
  return [];
}

/**
 * Mở rộng danh sách trình duyệt cho yt-dlp theo profile Firefox (`profiles` — profile mặc định đầu tiên):
 * - "firefox:*" (hoặc "firefox:all") → MỌI profile ("firefox:<đường dẫn>"), mặc định trước — profile phụ đăng nhập tài khoản YouTube
 *   khác: tài khoản chính bị chặn / giới hạn tốc độ thì máy tải chuyển sang profile kế;
 * - "firefox:<tên profile>" (tên trong firefox.exe -P, vd "phu") → "firefox:<đường dẫn profile đó>" (yt-dlp chỉ hiểu đường dẫn /
 *   tên thư mục, không hiểu tên hiển thị);
 * - còn lại giữ nguyên. Không đọc được profile nào → "firefox:*" thành "firefox".
 */
export function expandFirefoxProfiles(browsers: string | undefined, profiles: FirefoxProfile[]): string | undefined {
  if (!browsers) return browsers;
  const out: string[] = [];
  for (const b of splitList(browsers)) {
    const m = /^firefox\s*:\s*(.+)$/i.exec(b);
    if (!m) out.push(b);
    else if (/^(\*|all)$/i.test(m[1])) out.push(...(profiles.length ? profiles.map((p) => `firefox:${p.path}`) : ["firefox"]));
    else out.push(`firefox:${profiles.find((p) => p.name.toLowerCase() === m[1].toLowerCase())?.path ?? m[1]}`);
  }
  return [...new Set(out)].join(",");
}

/**
 * Trình duyệt lấy cookie (FETCH_SERVER_COOKIES_BROWSER) khi chạy máy tải:
 * - có đặt → dùng đúng giá trị đó ("none" / "off" → không đọc trình duyệt);
 * - không đặt VÀ không có FETCH_SERVER_COOKIES → mặc định "firefox:*" (MỌI profile Firefox, profile mặc định trước — xem
 *   expandFirefoxProfiles) nếu máy có profile Firefox (Chrome / Edge trên Windows mã hoá
 *   cookie kiểu App-Bound, yt-dlp không đọc được — Firefox thì đọc được kể cả khi đang mở); không có Firefox → không dùng cookie.
 */
export function resolveCookiesBrowser(browser: string | undefined, files: string | undefined, firefoxInstalled: () => boolean): string | undefined {
  const b = browser?.trim();
  if (b) return /^(none|off|false|0)$/i.test(b) ? undefined : b;
  if (files?.trim()) return undefined;
  return firefoxInstalled() ? "firefox:*" : undefined;
}

/** Danh sách nguồn cookie: trình duyệt trước, rồi file (thư mục → mọi *.txt, theo tên). */
export function parseCookieSources(browsers?: string, files?: string): CookieSource[] {
  const out: CookieSource[] = splitList(browsers).map((browser) => ({ kind: "browser" as const, browser }));
  for (const p of splitList(files)) {
    let isDir = false;
    try {
      isDir = fs.statSync(p).isDirectory();
    } catch {
      /* chưa có file → vẫn giữ trong danh sách (bỏ qua khi chọn) */
    }
    if (!isDir) {
      out.push({ kind: "file", file: path.resolve(p) });
      continue;
    }
    for (const f of fs.readdirSync(p).filter((x) => /\.txt$/i.test(x) && !x.startsWith("cookies.work")).sort()) out.push({ kind: "file", file: path.resolve(p, f) });
  }
  return out;
}

/**
 * Lỗi do cookie / YouTube chặn phiên này → đổi sang nguồn cookie khác có thể được. Gồm cả "Your account has been rate-limited…
 * try again later" (YouTube giới hạn TÀI KHOẢN đang dùng ~1 giờ — vd Firefox lỗi thì chuyển sang Chrome / file cookie kế).
 */
export function cookieErrorText(stderr: string): boolean {
  return /confirm you.re not a bot|sign in to confirm|cookies-from-browser or --cookies|could not (find|copy) .*cookie|failed to decrypt|cookies are no longer valid|HTTP Error 429|rate.limited|try again later/i.test(stderr);
}

const cookieKey = (s: CookieSource) => (s.kind === "browser" ? `browser:${s.browser}` : `file:${s.file}`);
const cookieLabel = (s: CookieSource) => (s.kind === "browser" ? `trình duyệt ${s.browser}` : `file ${path.basename(s.file)}`);

/**
 * Xoay vòng nhiều nguồn cookie: dùng nguồn hiện tại tới khi lỗi, lỗi → nghỉ `cooldownMs`, chuyển nguồn kế. Danh sách đọc lại mỗi
 * lần chọn (thư mục có file mới → dùng được ngay). File lỗi mà được thay (mtime mới hơn lúc đánh dấu) → dùng lại ngay.
 */
export class CookiePool {
  private readonly state = new Map<string, { badUntil: number; markedAt: number; error: string; fails: number }>();
  private current = "";

  constructor(
    private readonly spec: { browsers?: string; files?: string },
    private readonly dir: string,
    private readonly cooldownMs = 60 * 60_000,
    private readonly log: (m: string) => void = () => {},
  ) {}

  sources(): CookieSource[] {
    return parseCookieSources(this.spec.browsers, this.spec.files);
  }

  /** Có cấu hình cookie không. */
  enabled(): boolean {
    return splitList(this.spec.browsers).length + splitList(this.spec.files).length > 0;
  }

  private usable(s: CookieSource, now: number): boolean {
    let mtime = 0;
    if (s.kind === "file") {
      try {
        const st = fs.statSync(s.file);
        if (!st.size) return false;
        mtime = st.mtimeMs;
      } catch {
        return false;
      }
    }
    const st = this.state.get(cookieKey(s));
    if (!st) return true;
    if (s.kind === "file" && mtime > st.markedAt) {
      this.state.delete(cookieKey(s));
      this.log(`🍪 ${cookieLabel(s)} đã được thay → dùng lại`);
      return true;
    }
    return now >= st.badUntil;
  }

  /** Nguồn dùng cho lượt tải (bỏ các nguồn đã thử trong việc này): ưu tiên nguồn hiện tại, rồi lần lượt các nguồn sau. null = hết nguồn dùng được. */
  pick(tried: Set<string> = new Set(), now = Date.now()): CookieSource | null {
    const list = this.sources();
    const at = Math.max(0, list.findIndex((s) => cookieKey(s) === this.current));
    for (let i = 0; i < list.length; i++) {
      const s = list[(at + i) % list.length];
      if (tried.has(cookieKey(s)) || !this.usable(s, now)) continue;
      if (this.current && cookieKey(s) !== this.current) this.log(`🍪 chuyển sang ${cookieLabel(s)}`);
      this.current = cookieKey(s);
      return s;
    }
    return null;
  }

  /** Tham số yt-dlp cho nguồn này (file → bản làm việc riêng mỗi file, yt-dlp ghi đè file --cookies). */
  args(s: CookieSource): string[] {
    if (s.kind === "browser") return ["--cookies-from-browser", s.browser];
    const name = `cookies.work.${createHash("sha1").update(s.file).digest("hex").slice(0, 10)}.txt`;
    return ytdlpCookieArgs({ cookiesFile: s.file }, this.dir, name);
  }

  markBad(s: CookieSource, error: string, now = Date.now()): void {
    const k = cookieKey(s);
    const fails = (this.state.get(k)?.fails ?? 0) + 1;
    this.state.set(k, { badUntil: now + this.cooldownMs, markedAt: now, error: error.slice(0, 300), fails });
    this.log(`🍪❌ ${cookieLabel(s)} lỗi (lần ${fails}) — nghỉ ${Math.round(this.cooldownMs / 60_000)} phút: ${error.split("\n")[0].slice(0, 160)}`);
  }

  /** Lỗi gần nhất của các nguồn (để báo khi mọi nguồn đều lỗi). */
  lastError(): string {
    return [...this.state.values()].sort((a, b) => b.markedAt - a.markedAt)[0]?.error ?? "";
  }

  view(now = Date.now()): CookieSourceView[] {
    return this.sources().map((s) => {
      const st = this.state.get(cookieKey(s));
      const ok = this.usable(s, now);
      return { source: cookieLabel(s), current: cookieKey(s) === this.current, ok, fails: st?.fails ?? 0, ...(st && !ok ? { badUntil: st.badUntil, error: st.error } : {}) };
    });
  }
}

export type FetchStatus = "queued" | "downloading" | "done" | "failed";

export interface FetchJob {
  id: string;
  url: string;
  status: FetchStatus;
  title?: string;
  uploader?: string;
  duration?: string;
  size?: number;
  error?: string;
  queuedAt: number;
  startedAt?: number;
  finishedAt?: number;
  /** Lần cuối worker hỏi / tải file — tính hạn xoá. */
  lastAccess: number;
}

export interface FetchServiceOptions {
  dir: string;
  token: string;
  /** Lệnh yt-dlp (mặc định "yt-dlp"). */
  ytdlp?: string;
  /** Định dạng yt-dlp -f (mặc định video + tiếng tốt nhất). */
  format?: string;
  /** Độ phân giải tối đa (cạnh nhỏ của khung hình, mặc định 1080) → -S res:<n>. */
  maxRes?: number;
  concurrency?: number;
  /** Giữ file bao lâu sau lần truy cập cuối (mặc định 24 giờ). */
  keepMs?: number;
  /** Quá giờ → huỷ lượt tải (mặc định 2 giờ). */
  timeoutMs?: number;
  /** File cookies Netscape (tuỳ chọn). */
  cookiesFile?: string;
  /** Đọc cookie thẳng từ trình duyệt (yt-dlp --cookies-from-browser, vd "chrome", "chrome:Profile 1", "firefox") — ưu tiên hơn cookiesFile.
   *  Nhiều trình duyệt / profile: phân tách bằng "," ";" — lỗi thì chuyển nguồn kế (CookiePool). cookiesFile cũng vậy (file / thư mục). */
  cookiesBrowser?: string;
  /** Nguồn cookie lỗi → nghỉ bao lâu mới thử lại (mặc định 60 phút). */
  cookiesCooldownMs?: number;
  /** Tham số yt-dlp thêm (vd --js-runtimes node). */
  extraArgs?: string[];
  /** Chỉ phát file đã tải (link /files/…), không nhận tải video mới (FETCH_SERVER_SERVE_ONLY=true). */
  serveOnly?: boolean;
  log?: (msg: string) => void;
}

/** Một việc trong GET /fetch: thêm vị trí trong hàng (đang chờ) / số byte đã tải (đang tải). */
export type FetchJobListItem = FetchJob & { position?: number; downloaded?: number };

export interface FetchQueueView {
  concurrency: number;
  serveOnly: boolean;
  now: number;
  /** Các nguồn cookie (CookiePool) — không cấu hình cookie thì rỗng. */
  cookies?: CookieSourceView[];
  jobs: FetchJobListItem[];
}

export interface FetchService {
  handler: http.RequestListener;
  enqueue(url: string): FetchJob;
  /** Toàn bộ việc: đang tải, đang chờ (theo thứ tự hàng), đã tải, lỗi. */
  list(): FetchQueueView;
  get(id: string): FetchJob | undefined;
  /** Xoá 1 việc + file (đang tải → huỷ). false: không có việc này. */
  remove(id: string): boolean;
  /** Xoá file quá hạn, quên việc lỗi cũ. */
  sweep(now?: number): void;
  /** Đợi hết việc đang chạy / xếp hàng (dùng cho test). */
  idle(): Promise<void>;
  /** Dừng: huỷ lượt tải đang chạy, ngừng hẹn giờ dọn. */
  close(): void;
}

export const DEFAULT_FORMAT = "bv*+ba/b";
export const DEFAULT_MAX_RES = 1080;
const FAILED_KEEP_MS = 60 * 60_000;
const ID_RE = /^[A-Za-z0-9_-]{4,40}$/;

/** Id video YouTube từ link (watch?v=, youtu.be/, shorts/, live/, embed/), không phải YouTube → null. */
export function youtubeId(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www|m|music)\./, "");
  let id: string | null = null;
  if (host === "youtu.be") id = u.pathname.split("/")[1] ?? null;
  else if (host === "youtube.com" || host === "youtube-nocookie.com") {
    id = u.searchParams.get("v");
    const m = /^\/(shorts|live|embed|v)\/([^/?#]+)/.exec(u.pathname);
    if (!id && m) id = m[2];
  }
  return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
}

/** Mã việc: yt-<id video> cho YouTube, còn lại băm link. */
export function jobIdFor(url: string): string {
  const yt = youtubeId(url);
  return yt ? `yt-${yt}` : `u-${createHash("sha1").update(url.trim()).digest("hex").slice(0, 16)}`;
}

/** Dòng INFO giống download.sh in ra (worker lấy tiêu đề video từ đây). */
export function infoLine(j: Pick<FetchJob, "title" | "uploader" | "duration">): string {
  return `INFO ${j.title ?? "NA"} | ${j.uploader ?? "NA"} | ${j.duration ?? "NA"}`;
}

function publicJob(j: FetchJob) {
  return {
    ...j,
    ...(j.status === "done" ? { info: infoLine(j), file: `/files/${j.id}.mp4` } : {}),
  };
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Dòng lỗi đáng đọc nhất trong stderr của yt-dlp (ERROR: …), không có → vài dòng cuối. */
export function ytdlpError(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errs = lines.filter((l) => /^ERROR\b/.test(l));
  return (errs.length ? errs.slice(-2) : lines.slice(-3)).join("\n").slice(0, 1500) || "yt-dlp thất bại (không có thông báo)";
}

export function createFetchService(o: FetchServiceOptions): FetchService {
  const dir = path.resolve(o.dir);
  const log = o.log ?? ((m: string) => console.log(`[fetch-server] ${m}`));
  const keepMs = o.keepMs ?? 24 * 3600_000;
  const timeoutMs = o.timeoutMs ?? 2 * 3600_000;
  const concurrency = Math.max(1, o.concurrency ?? 2);
  const jobs = new Map<string, FetchJob>();
  const queue: string[] = [];
  const running = new Map<string, ChildProcess>();
  let waiters: Array<() => void> = [];
  let closed = false;
  fs.mkdirSync(dir, { recursive: true });
  const serveFile = createFileHandler(dir);

  const mp4 = (id: string) => path.join(dir, `${id}.mp4`);
  const meta = (id: string) => path.join(dir, `${id}.json`);
  const removeTemp = (id?: string) => {
    for (const f of fs.readdirSync(dir)) {
      if ((id ? f.startsWith(`${id}.dl.`) : f.includes(".dl.")) || f === `${id}.mp4.tmp`) fs.rmSync(path.join(dir, f), { force: true });
    }
  };

  // Khởi động lại: nạp việc đã tải xong, xoá file tải dở.
  removeTemp();
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith(".json") || f === "cookies.work.txt") continue;
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")) as FetchJob;
      if (j.status === "done" && ID_RE.test(j.id) && fs.existsSync(mp4(j.id))) jobs.set(j.id, { ...j, lastAccess: j.lastAccess ?? j.finishedAt ?? Date.now() });
      else fs.rmSync(path.join(dir, f), { force: true });
    } catch {
      /* file hỏng → bỏ */
    }
  }

  const cookies = new CookiePool({ browsers: o.cookiesBrowser, files: o.cookiesFile }, dir, o.cookiesCooldownMs, log);

  const settle = () => {
    if (!queue.length && !running.size) {
      const w = waiters;
      waiters = [];
      for (const f of w) f();
    }
  };

  const pump = () => {
    while (!closed && running.size < concurrency && queue.length) {
      const id = queue.shift()!;
      const job = jobs.get(id);
      if (job?.status === "queued") start(job);
    }
    settle();
  };

  const finish = (job: FetchJob, patch: Partial<FetchJob>) => {
    Object.assign(job, patch, { finishedAt: Date.now() });
    running.delete(job.id);
    if (job.status === "done") {
      fs.writeFileSync(meta(job.id), JSON.stringify(job));
      log(`✅ ${job.id} xong (${((job.size ?? 0) / 1e6).toFixed(0)} MB, ${Math.round((job.finishedAt! - job.startedAt!) / 1000)}s): ${job.title ?? job.url}`);
    } else {
      removeTemp(job.id);
      log(`❌ ${job.id} lỗi: ${job.error?.split("\n")[0]}`);
    }
    pump();
  };

  /** tried: nguồn cookie đã thử (lỗi) trong việc này — lỗi cookie thì start lại với nguồn kế. */
  const start = (job: FetchJob, tried: Set<string> = new Set()) => {
    job.status = "downloading";
    job.startedAt ??= Date.now();
    let cookie: CookieSource | null = null;
    if (cookies.enabled()) {
      cookie = cookies.pick(tried);
      if (!cookie) {
        running.delete(job.id);
        const n = cookies.sources().length;
        finish(job, {
          status: "failed",
          error: `ERROR: cả ${n} nguồn cookies đều lỗi / đang nghỉ (Sign in to confirm you're not a bot?) — thêm hoặc thay file cookies. Lỗi gần nhất: ${cookies.lastError() || "?"}`,
        });
        return;
      }
    }
    const args = [
      "--no-playlist",
      "--sleep-requests", "1",
      "-f", o.format ?? DEFAULT_FORMAT,
      "-S", `res:${o.maxRes ?? DEFAULT_MAX_RES},vcodec:h264,acodec:m4a`,
      "--merge-output-format", "mp4",
      "-o", path.join(dir, `${job.id}.dl.%(ext)s`),
      "--print", "video:INFO\t%(title).120s\t%(uploader)s\t%(duration_string)s",
      "--print", "after_move:filepath",
      "--no-simulate",
      ...(cookie ? cookies.args(cookie) : []),
      ...(o.extraArgs ?? []),
      job.url,
    ];
    log(`⬇️ ${job.id} ${tried.size ? "tải lại" : "bắt đầu tải"}${cookie ? ` (${cookieLabel(cookie)})` : ""}: ${job.url}`);
    let child: ChildProcess;
    try {
      child = spawn(o.ytdlp ?? "yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      finish(job, { status: "failed", error: `không chạy được yt-dlp: ${err instanceof Error ? err.message : err}` });
      return;
    }
    running.set(job.id, child);
    let out = "";
    let errTail = "";
    child.stdout!.on("data", (d: Buffer) => (out += d.toString("utf-8")));
    child.stderr!.on("data", (d: Buffer) => (errTail = (errTail + d.toString("utf-8")).slice(-8000)));
    const timer = setTimeout(() => {
      errTail += `\nERROR: quá ${Math.round(timeoutMs / 60_000)} phút — huỷ lượt tải`;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref();
    let done = false;
    const end = (code: number | null, spawnErr?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (closed) {
        running.delete(job.id);
        return;
      }
      const lines = out.split(/\r?\n/).filter((l) => l.trim());
      const info = lines.find((l) => l.startsWith("INFO\t"));
      const [, title, uploader, duration] = info ? info.split("\t") : [];
      const file = lines.filter((l) => !l.startsWith("INFO\t")).pop()?.trim();
      if (code === 0 && file && fs.existsSync(file) && fs.statSync(file).size > 0) {
        try {
          fs.renameSync(file, mp4(job.id));
          removeTemp(job.id);
          finish(job, { status: "done", title, uploader, duration, size: fs.statSync(mp4(job.id)).size, error: undefined, lastAccess: Date.now() });
        } catch (err) {
          finish(job, { status: "failed", error: `không lưu được file: ${err instanceof Error ? err.message : err}` });
        }
        return;
      }
      // Lỗi do cookie (YouTube chặn phiên / không đọc được cookie) → đánh dấu nguồn này lỗi, tải lại ngay bằng nguồn kế.
      if (!spawnErr && cookie && cookieErrorText(errTail) && jobs.get(job.id) === job) {
        cookies.markBad(cookie, ytdlpError(errTail));
        tried.add(cookieKey(cookie));
        removeTemp(job.id);
        start(job, tried);
        return;
      }
      finish(job, { status: "failed", title, uploader, duration, error: spawnErr ? `không chạy được yt-dlp: ${spawnErr.message}` : ytdlpError(errTail) });
    };
    child.on("error", (err) => end(null, err));
    child.on("close", (code) => end(code));
  };

  const enqueue = (url: string): FetchJob => {
    const id = jobIdFor(url);
    const now = Date.now();
    const old = jobs.get(id);
    if (old && (old.status === "queued" || old.status === "downloading")) {
      old.lastAccess = now;
      return old;
    }
    if (old?.status === "done" && fs.existsSync(mp4(id))) {
      old.lastAccess = now;
      return old;
    }
    const job: FetchJob = { id, url: url.trim(), status: "queued", queuedAt: now, lastAccess: now };
    jobs.set(id, job);
    queue.push(id);
    log(`📥 ${id} xếp hàng (${queue.length} chờ, ${running.size} đang tải)`);
    pump();
    return job;
  };

  const remove = (id: string): boolean => {
    const j = jobs.get(id);
    if (!j) return false;
    jobs.delete(id);
    const qi = queue.indexOf(id);
    if (qi >= 0) queue.splice(qi, 1);
    const child = running.get(id);
    if (child) {
      running.delete(id);
      child.kill("SIGTERM");
    }
    fs.rmSync(mp4(id), { force: true });
    fs.rmSync(meta(id), { force: true });
    removeTemp(id);
    log(`🗑 ${id} xoá theo yêu cầu (${j.status})`);
    pump();
    return true;
  };

  // Số byte đã tải của việc đang tải: cộng các file tạm <id>.dl.* (video + tiếng tải riêng rồi ghép).
  const downloadedBytes = (id: string): number => {
    let n = 0;
    try {
      for (const f of fs.readdirSync(dir)) if (f.startsWith(`${id}.dl.`)) n += fs.statSync(path.join(dir, f)).size;
    } catch {
      /* thư mục / file vừa bị xoá — bỏ qua */
    }
    return n;
  };

  const ORDER: Record<FetchStatus, number> = { downloading: 0, queued: 1, done: 2, failed: 3 };
  const list = (): FetchQueueView => ({
    concurrency,
    serveOnly: !!o.serveOnly,
    now: Date.now(),
    cookies: cookies.view(),
    jobs: [...jobs.values()]
      .map((j): FetchJobListItem => ({
        ...j,
        ...(j.status === "queued" ? { position: queue.indexOf(j.id) + 1 } : {}),
        ...(j.status === "downloading" ? { downloaded: downloadedBytes(j.id) } : {}),
      }))
      .sort((a, b) => ORDER[a.status] - ORDER[b.status] || (a.position ?? 0) - (b.position ?? 0) || (a.startedAt ?? a.queuedAt) - (b.startedAt ?? b.queuedAt)),
  });

  const sweep = (now = Date.now()) => {
    for (const [id, j] of jobs) {
      if (j.status === "done" && now - j.lastAccess > keepMs) {
        fs.rmSync(mp4(id), { force: true });
        fs.rmSync(meta(id), { force: true });
        jobs.delete(id);
        log(`🗑 ${id} quá hạn — đã xoá file`);
      } else if (j.status === "failed" && now - (j.finishedAt ?? now) > FAILED_KEEP_MS) {
        jobs.delete(id);
      }
    }
  };
  const sweepTimer = setInterval(() => sweep(), 10 * 60_000);
  sweepTimer.unref();

  const send = (res: http.ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
  };

  const handler: http.RequestListener = (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/health") return send(res, 200, { ok: true, serveOnly: !!o.serveOnly });
    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("Bearer ") || !sameToken(auth.slice(7).trim(), o.token)) return send(res, 401, { error: "unauthorized" });

    if (req.method === "POST" && url.pathname === "/fetch") {
      let body = "";
      let tooBig = false;
      req.on("data", (d: Buffer) => {
        body += d.toString("utf-8");
        if (body.length > 64_000) {
          tooBig = true;
          req.destroy();
        }
      });
      req.on("end", () => {
        if (tooBig) return;
        let link = "";
        try {
          link = String((JSON.parse(body || "{}") as { url?: unknown }).url ?? "").trim();
        } catch {
          return send(res, 400, { error: "bad_json" });
        }
        if (!/^https?:\/\/\S+$/i.test(link) || link.length > 2000) return send(res, 400, { error: "bad_url", message: "cần url http(s)" });
        if (o.serveOnly) {
          // Chỉ phát file: video đã tải sẵn thì trả link, không tải mới.
          const j = jobs.get(jobIdFor(link));
          if (j?.status === "done" && fs.existsSync(mp4(j.id))) {
            j.lastAccess = Date.now();
            return send(res, 200, publicJob(j));
          }
          return send(res, 503, { error: "serve_only", message: "máy tải đang ở chế độ chỉ phát file — không nhận tải video mới" });
        }
        send(res, 200, publicJob(enqueue(link)));
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/fetch") return send(res, 200, list());

    const m = /^\/fetch\/([^/]+)$/.exec(url.pathname);
    if (req.method === "DELETE" && m) return send(res, remove(m[1]) ? 200 : 404, { ok: true });
    if (req.method === "GET" && m) {
      const j = jobs.get(m[1]);
      if (!j) return send(res, 404, { error: "not_found" });
      j.lastAccess = Date.now();
      return send(res, 200, { ...publicJob(j), ...(j.status === "queued" ? { position: queue.indexOf(j.id) + 1 } : {}) });
    }

    const f = /^\/files\/([A-Za-z0-9_-]+)\.mp4$/.exec(url.pathname);
    if ((req.method === "GET" || req.method === "HEAD") && f) {
      const j = jobs.get(f[1]);
      if (!j || j.status !== "done") return send(res, 404, { error: "not_found" });
      j.lastAccess = Date.now();
      req.url = `/${j.id}.mp4`;
      return serveFile(req, res);
    }
    send(res, 404, { error: "not_found" });
  };

  return {
    handler,
    enqueue,
    list,
    get: (id) => jobs.get(id),
    remove,
    sweep,
    idle: () => (queue.length || running.size ? new Promise<void>((r) => waiters.push(r)) : Promise.resolve()),
    close: () => {
      closed = true;
      clearInterval(sweepTimer);
      for (const c of running.values()) c.kill("SIGTERM");
      running.clear();
      removeTemp();
      settle();
    },
  };
}
