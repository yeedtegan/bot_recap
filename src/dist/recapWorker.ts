/**
 * Recap-worker cho bot điều phối (tách riêng khỏi video-worker): nhận việc loại "recap" (provider "claude") → chạy skill recap
 * bằng Claude Code CLI trên MÁY NÀY (src/recap/runRecap.ts — cần claude CLI đăng nhập / mượn tài khoản kho chung, skill
 * recap-phim, yt-dlp, ffmpeg…) → nộp recap.mp4 cho bot điều phối (PUT /dist/result) → báo xong. Bot điều phối gửi link vào nhóm.
 *
 * - Mỗi instance làm 1 phim/lần; heartbeat mỗi heartbeatMs (giữ lease suốt lần recap dài 30–60 phút).
 * - Thư mục làm việc CỐ ĐỊNH theo việc (<workDir>/tasks/<taskId>). Xong / lỗi → xoá (chỉ video recap đi về bot điều phối).
 *   Worker bị dừng / khởi động lại giữa chừng → GIỮ thư mục: khởi động lại, bot điều phối giao lại chính việc đang dở
 *   (`resumed`) → làm tiếp trong thư mục cũ (lượt Claude tách tiến trình còn chạy thì đợi tiếp, đã xong thì đọc kết quả,
 *   đã có recap.mp4 thì nộp luôn) — không nhận việc mới khi còn việc dở.
 * - Mọi tài khoản Claude hết lượt → báo "account_limit" (bot điều phối trả việc về hàng đợi, không tính lần thử) + tạm dừng
 *   nhận việc limitPauseMs (mặc định 30 phút).
 * - Thiếu claude CLI / skill / yt-dlp / ffmpeg → không nhận việc (ghi trạng thái provider trong heartbeat).
 * - Luôn chạy thử trước (skill tải bằng cookie trước, cookie thất bại mới thử không cookie — video công khai vẫn tải được), kể cả khi
 *   file cookies đã hết hạn. Cookies Facebook / YouTube CỦA MÁY NÀY hết phiên (yt-dlp vẫn báo cần đăng nhập) → KHÔNG báo lỗi: giữ việc (heartbeat giữ lease), báo 1 lần qua onCookiesNeeded (nếu có),
 *   đợi tới khi file cookies được thay (chép tay) rồi chạy lại recap từ đầu (lượt Claude mới). Bot điều phối có máy tải thì rút
 *   việc đang đợi cookies sang máy tải (heartbeat báo phase waiting_cookies).
 *   Worker bị dừng trong lúc đợi → trả việc về hàng đợi (không tính lần thử) cho máy khác làm.
 * - Video gốc đã bị xoá / riêng tư / kênh bị khoá (videoUnavailableReason) → báo "unavailable" ngay: không đợi cookies,
 *   bot điều phối đánh failed luôn (không giao máy khác thử lại) và báo lỗi vào nhóm.
 * - Cookies đã biết là hết phiên (lần trước bị đòi đăng nhập, file cookies chưa được thay — ghi trong <workDir>/cookies-dead/<workerId>.json,
 *   nhớ qua khởi động lại) → việc mới cùng site ĐỢI cookies luôn, không mở lượt Claude chỉ để thất bại; admin chỉ được báo 1 lần
 *   cho mỗi lần hết phiên.
 * - Việc có `source` (bot điều phối đã nhờ máy tải — src/fetch/fetchServer.ts — tải sẵn video gốc): kéo file về
 *   <workDir>/source/<taskId>.mp4 (tải tiếp khi đứt mạng) trước khi mở Claude; skill nhận RECAP_SOURCE_FILE / RECAP_SOURCE_INFO,
 *   download.sh dùng luôn file đó (không gọi yt-dlp → không cần cookies YouTube). Kéo không được → skill tự tải từ link như cũ.
 * - Mỗi tiến trình gửi `instance` (mã ngẫu nhiên) + tên máy khi lease / heartbeat: bot điều phối thấy 2 tiến trình cùng workerId
 *   → tiến trình đến sau bị từ chối (409 duplicate_worker) và in cảnh báo — không còn 2 bên giành nhau 1 việc.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Dispatcher } from "undici";
import type { FailKind } from "./taskStore";
import type { WorkerInfo } from "./workers";
import { RECAP_KIND, RECAP_PROVIDER, SOURCE_MISSING, type RecapTaskPayload } from "./recapCoordinator";
import { SHORT_KIND, SHORT_OUTLINE_KIND, type ShortTaskPayload } from "./shortCoordinator";
import { RecapNoOutputError, mp4Complete, recapSkillDir, runRecap, type RecapLang, type RecapRunResult } from "../recap/runRecap";
import { recapShortSkillDir, runShortClip, runShortOutline } from "../recap/runShort";
import { cookieFailureSite, videoUnavailableReason, cookieFilesEnv, cookiesRenewedSince, siteOfLink, type CookieFiles, type CookieSite } from "../cookies/siteCookies";

const execFileAsync = promisify(execFile);

export interface RecapWorkerOptions {
  baseUrl: string;
  token: string;
  workerId: string;
  /** Thư mục làm việc (mỗi việc 1 thư mục con, xoá khi xong). */
  workDir: string;
  dispatcher?: Dispatcher;
  heartbeatMs?: number;
  pollMs?: number;
  providerCheckMs?: number;
  limitPauseMs?: number;
  coordinatorRetryMs?: number;
  version?: string;
  log?: (message: string) => void;
  /** Thay lõi recap (test). */
  run?: (payload: RecapTaskPayload, opts: { jobId: string; workDir: string; turnPrefix?: string; env?: Record<string, string> }) => Promise<RecapRunResult>;
  /** Thay lõi chuỗi short (test): kind = recap-short-outline (→ outline.json) | recap-short (→ recap.mp4). */
  runShort?: (kind: string, payload: ShortTaskPayload, opts: { jobId: string; workDir: string; turnPrefix?: string; env?: Record<string, string> }) => Promise<RecapRunResult>;
  /** Thay bước cắt đoạn video gốc từ máy tải (test) — trả đường dẫn file đã cắt, null = máy tải không còn video. */
  clip?: (src: NonNullable<RecapTaskPayload["source"]>, range: { start: number; end: number }, dest: string) => Promise<string | null>;
  /**
   * Loại việc nhận. Mặc định theo RECAP_WORKER_KINDS (xem defaultWorkerKinds).
   */
  kinds?: string[];
  /** Kiểm máy: "ok" hoặc "missing:<thiếu gì>" (test). */
  checkReady?: () => Promise<string>;
  /** Cookies FB/YouTube của máy này (mặc định src/cookies/siteCookies.ts với cookieFiles; test thay được). */
  cookies?: RecapCookies;
  /**
   * File cookies RIÊNG của worker này (useWorkerCookieFiles) — lượt Claude nhận FB_/YT_COOKIES_FILE trỏ tới đây, đợi cookies
   * mới thì kiểm đúng file này. Bỏ trống = file mặc định của máy (~/.config).
   */
  cookieFiles?: CookieFiles;
  /** Cần cookies mới (tuỳ chọn — báo cho ai đó; recap-worker hiện không đặt). Lỗi bên trong chỉ ghi log. */
  onCookiesNeeded?: (e: CookiesNeededEvent) => void | Promise<void>;
  /** Chu kỳ kiểm file cookies đã được thay chưa khi đang đợi (mặc định 10s). */
  cookiePollMs?: number;
}

export interface RecapCookies {
  siteOf: (link: string) => CookieSite | null;
  renewedSince: (site: CookieSite, sinceMs: number) => boolean;
  failureSite: (link: string, text: string) => CookieSite | null;
}

export interface CookiesNeededEvent {
  workerId: string;
  taskId: string;
  site: CookieSite;
  link: string;
  reason: string;
}

const defaultCookies = (files?: CookieFiles): RecapCookies => ({
  siteOf: siteOfLink,
  renewedSince: (site, sinceMs) => cookiesRenewedSince(site, sinceMs, Date.now(), files),
  failureSite: cookieFailureSite,
});

interface LeasedTask {
  taskId: string;
  kind: string;
  payload: unknown;
  leaseToken: string;
  /** Việc máy này đang làm dở trước khi khởi động lại. */
  resumed?: boolean;
}

class CancelledError extends Error {}
/** Worker dừng khi đang đợi cookies → trả việc về hàng đợi (không tính lần thử). */
class CookieWaitAbortedError extends Error {}
/** Video gốc đã bị xoá / riêng tư — báo lỗi "unavailable" (không thử lại, không đợi cookies). */
class VideoUnavailableError extends Error {}

/**
 * File mới nhất trong thư mục việc (sâu tối đa 3 cấp, bỏ .turns / node_modules / venv / thư mục ẩn) → tên tương đối + lúc ghi.
 * Heartbeat báo lên để xem lượt Claude đang tới bước nào (video gốc → phụ đề → kịch bản → giọng đọc → recap.mp4).
 */
export async function latestFileIn(dir: string): Promise<{ latestFile?: string; latestAt?: number }> {
  let best: { file: string; at: number } | null = null;
  let seen = 0;
  const walk = async (d: string, depth: number): Promise<void> => {
    const entries = await fs.promises.readdir(d, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (++seen > 5000) return;
      if (e.name.startsWith(".") || e.name === "node_modules" || /^(venv|\.?venv|__pycache__)$/.test(e.name)) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (depth < 3) await walk(full, depth + 1);
      } else if (e.isFile()) {
        const st = await fs.promises.stat(full).catch(() => null);
        if (st && (!best || st.mtimeMs > best.at)) best = { file: path.relative(dir, full), at: st.mtimeMs };
      }
    }
  };
  await walk(dir, 1);
  const b = best as { file: string; at: number } | null;
  return b ? { latestFile: b.file.slice(0, 120), latestAt: Math.round(b.at) } : {};
}

/** payload từ bot điều phối → RecapTaskPayload (sai → ném lỗi). */
export function parseRecapPayload(v: unknown): RecapTaskPayload {
  const p = v as Partial<RecapTaskPayload> | null;
  if (!p || typeof p.link !== "string" || !/^https?:\/\//i.test(p.link)) throw new Error("payload recap thiếu link");
  const lang: RecapLang = p.lang === "en" ? "en" : "vi";
  const s = p.source;
  const source =
    s && typeof s === "object" && typeof s.url === "string" && /^https?:\/\//i.test(s.url) && typeof s.token === "string"
      ? { url: s.url, token: s.token, ...(typeof s.info === "string" ? { info: s.info.slice(0, 500) } : {}), ...(typeof s.size === "number" ? { size: s.size } : {}) }
      : undefined;
  const sh = (v as ShortTaskPayload | null)?.short;
  const short =
    sh && typeof sh === "object" && Number.isInteger(sh.index) && Number.isInteger(sh.count) && Number.isFinite(sh.start) && Number.isFinite(sh.end) && sh.end > sh.start
      ? { index: sh.index, count: sh.count, start: sh.start, end: sh.end, context: typeof sh.context === "string" ? sh.context.slice(0, 8000) : "" }
      : undefined;
  return {
    link: p.link, lang, extra: typeof p.extra === "string" ? p.extra : "", hints: typeof p.hints === "string" ? p.hints : "",
    ...(source ? { source } : {}),
    ...(short ? { short } : {}),
  } as ShortTaskPayload;
}

/**
 * Loại việc worker nhận, theo RECAP_WORKER_KINDS:
 * - "recap": chỉ recap phim dài (skill recap-phim);
 * - "short": chỉ chuỗi short 90 giây (lập dàn ý + từng short, skill recap-short) — máy thiếu skill recap-short → lỗi;
 * - "all" (mặc định, để trống): cả hai; máy chưa có skill recap-short thì chỉ recap.
 * Giá trị khác → lỗi (để worker dừng ngay lúc khởi động, không lặng lẽ nhận sai loại việc).
 */
export function defaultWorkerKinds(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.RECAP_WORKER_KINDS?.trim() ?? "";
  const mode = raw.toLowerCase() || "all";
  const skillDir = recapShortSkillDir(env);
  const hasShort = fs.existsSync(path.join(skillDir, "SKILL.md"));
  const short = [SHORT_OUTLINE_KIND, SHORT_KIND];
  if (mode === "recap") return [RECAP_KIND];
  if (mode === "short") {
    if (!hasShort) throw new Error(`RECAP_WORKER_KINDS=short nhưng không thấy skill recap-short (${skillDir}) — git pull rồi chạy lại`);
    return short;
  }
  if (mode === "all") return hasShort ? [RECAP_KIND, ...short] : [RECAP_KIND];
  throw new Error(`RECAP_WORKER_KINDS="${raw}" không hợp lệ — dùng all | recap | short`);
}

/**
 * Cắt đoạn [start, end] (giây) của video gốc trên máy tải → `dest` bằng ffmpeg đọc thẳng qua HTTP (Range — chỉ kéo phần cần,
 * không kéo cả video), không mã hoá lại. Máy tải không còn video (404) → null. Lỗi khác → ném lỗi.
 */
export async function clipFromSource(src: NonNullable<RecapTaskPayload["source"]>, range: { start: number; end: number }, dest: string): Promise<string | null> {
  const part = `${dest}.part.mp4`;
  await fs.promises.mkdir(path.dirname(dest), { recursive: true });
  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-v", "error", "-y", "-headers", `Authorization: Bearer ${src.token}\r\n`,
        "-ss", String(Math.max(0, range.start)), "-i", src.url, "-t", String(range.end - Math.max(0, range.start)),
        "-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", part,
      ],
      { timeout: 60 * 60_000, maxBuffer: 4 * 1024 * 1024 },
    );
  } catch (err) {
    await fs.promises.rm(part, { force: true });
    const text = `${(err as { stderr?: string }).stderr ?? ""} ${err instanceof Error ? err.message : err}`;
    if (/\b404\b|Not Found/i.test(text)) return null;
    throw new Error(`cắt đoạn video gốc lỗi: ${text.trim().split("\n").slice(-3).join(" ").slice(0, 400)}`);
  }
  if (!mp4Complete(part)) {
    await fs.promises.rm(part, { force: true });
    throw new Error("cắt đoạn video gốc lỗi: file ra không đọc được");
  }
  await fs.promises.rename(part, dest);
  return dest;
}

async function hasCommand(cmd: string, args: string[] = ["--version"]): Promise<boolean> {
  try {
    await execFileAsync(cmd, args, { timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
}

/** Máy đủ điều kiện recap: claude CLI, skill của ngôn ngữ, yt-dlp, ffmpeg, node. */
export async function defaultCheckReady(lang: RecapLang = "vi"): Promise<string> {
  const missing: string[] = [];
  const { findCliBin } = await import("../claude/cliBin");
  const { config } = await import("../config");
  if (!(config.claudeCliBin || findCliBin("claude"))) missing.push("claude CLI");
  if (!fs.existsSync(path.join(recapSkillDir(lang), "SKILL.md"))) missing.push(`skill ${path.basename(recapSkillDir(lang))}`);
  if (!(await hasCommand("yt-dlp"))) missing.push("yt-dlp");
  if (!(await hasCommand("ffmpeg", ["-version"]))) missing.push("ffmpeg");
  return missing.length ? `missing:${missing.join(", ")}` : "ok";
}

/** Tiêu đề video từ file INFO mà skills/.../download.sh ghi ("INFO <tên> | <trang> | <độ dài>"); không có → undefined. */
export function readVideoTitle(infoFile: string): string | undefined {
  try {
    const line = fs.readFileSync(infoFile, "utf-8").split("\n").find((l) => l.startsWith("INFO "));
    if (!line) return undefined;
    // Tên có thể chứa " | " → bỏ 2 trường cuối (trang, độ dài).
    const fields = line.slice(5).split(" | ");
    const title = (fields.length > 2 ? fields.slice(0, -2) : fields.slice(0, 1)).join(" | ").trim();
    return title && title !== "NA" ? title : undefined;
  } catch {
    return undefined;
  }
}

/** ms → "m:ss" (≥ 1 giờ: "h:mm:ss"). */
export function elapsed(ms: number): string {
  const t = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

export class RecapWorker {
  private readonly heartbeatMs: number;
  private readonly pollMs: number;
  private readonly providerCheckMs: number;
  private readonly limitPauseMs: number;
  private readonly log: (m: string) => void;
  private readonly startedAt = Date.now();
  private ready = "unknown";
  private readyCheckedAt = 0;
  private pausedUntil = 0;
  private current: {
    taskId: string;
    leaseToken: string;
    phase: string;
    progressAt: number;
    detail?: string;
    cancelled: boolean;
    /** Lúc bắt đầu việc + thư mục việc (heartbeat báo file mới nhất trong đó). */
    startedAt: number;
    dir?: string;
  } | null = null;
  private stopMode: "drain" | "now" | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private wake: (() => void) | null = null;
  /** Mã của tiến trình này (bot điều phối phân biệt 2 tiến trình cùng workerId). */
  private readonly instance = randomUUID().replace(/-/g, "");
  private dupWarnedAt = 0;
  /** Đang thoát êm → heartbeat cuối báo `bye` (bản khởi động lại nhận việc ngay). */
  private leaving = false;

  constructor(private readonly opts: RecapWorkerOptions) {
    this.heartbeatMs = opts.heartbeatMs ?? 30_000;
    this.pollMs = opts.pollMs ?? 30_000;
    this.providerCheckMs = opts.providerCheckMs ?? 10 * 60_000;
    this.limitPauseMs = opts.limitPauseMs ?? 30 * 60_000;
    this.log = opts.log ?? ((m) => console.log(`[recap-worker ${opts.workerId}] ${m}`));
  }

  isBusy(): boolean {
    return this.current !== null;
  }

  async start(): Promise<void> {
    this.heartbeatTimer = setInterval(() => void this.sendHeartbeat().catch((e) => this.log(`heartbeat lỗi: ${e instanceof Error ? e.message : e}`)), this.heartbeatMs);
    void this.sendHeartbeat().catch(() => {});
    try {
      while (!this.stopMode) {
        const r = await this.runOnce().catch((err) => {
          this.log(`lỗi vòng lặp: ${err instanceof Error ? err.message : String(err)}`);
          return "idle" as const;
        });
        if (r !== "done" && !this.stopMode) await this.idleWait();
      }
    } finally {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      await this.goodbye().catch(() => {});
    }
  }

  /** drain: làm nốt phim đang recap rồi thoát; now: thoát ngay (bot điều phối tự thu hồi lease, giao lại việc). */
  stop(mode: "drain" | "now" = "drain"): void {
    this.stopMode = mode === "now" || this.stopMode === "now" ? "now" : "drain";
    if (mode === "now" && this.current) this.current.cancelled = true;
    this.wake?.();
  }

  /** 1 lượt: kiểm máy → xin việc recap → làm. */
  async runOnce(): Promise<"idle" | "done" | "failed" | "skipped" | "cancelled"> {
    if (Date.now() < this.pausedUntil) return "skipped";
    if (this.ready !== "ok" || Date.now() - this.readyCheckedAt >= this.providerCheckMs) {
      const before = this.ready;
      this.ready = await (this.opts.checkReady ?? defaultCheckReady)();
      this.readyCheckedAt = Date.now();
      if (this.ready !== "ok" && before !== this.ready) this.log(`máy chưa sẵn sàng recap (${this.ready}) — chưa nhận việc.`);
    }
    if (this.ready !== "ok") return "skipped";
    const res = await this.request("POST", "/dist/lease", { workerId: this.opts.workerId, ...this.identity(), providers: [RECAP_PROVIDER], kinds: this.opts.kinds ?? defaultWorkerKinds() });
    if (res.status === 409) {
      const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
      if (body.error === "duplicate_worker") this.warnDuplicate(body.message);
      return "idle";
    }
    if (res.status === 204) return "idle";
    if (!res.ok) throw new Error(`lease lỗi HTTP ${res.status}: ${await res.text()}`);
    return this.process((await res.json()) as LeasedTask);
  }

  /** Thoát êm: heartbeat cuối kèm `bye` — bot điều phối quên tiến trình này, bản khởi động lại nhận (lại) việc ngay. */
  async goodbye(): Promise<void> {
    this.leaving = true;
    await this.sendHeartbeat();
  }

  /** Mã tiến trình + tên máy gửi kèm lease / heartbeat. */
  private identity(): { instance: string; host: string; bye?: true } {
    return { instance: this.instance, host: os.hostname(), ...(this.leaving ? { bye: true as const } : {}) };
  }

  private warnDuplicate(message?: string): void {
    if (Date.now() - this.dupWarnedAt < 10 * 60_000) return;
    this.dupWarnedAt = Date.now();
    this.log(`⚠️ ${message ?? "trùng RECAP_WORKER_ID với 1 tiến trình khác"} — không nhận việc tới khi tiến trình kia dừng.`);
  }

  /**
   * <workDir>/cookies-dead/<workerId>.json: site → lúc phát hiện cookies hết phiên + đã báo admin chưa.
   * RIÊNG từng worker (luồng) — các luồng 1 máy dùng chung workDir nhưng mỗi luồng 1 bộ cookies.
   */
  private deadFile(): string {
    return path.join(this.opts.workDir, "cookies-dead", `${this.opts.workerId.replace(/[^A-Za-z0-9_.-]/g, "-")}.json`);
  }

  private readDead(): Partial<Record<CookieSite, { at: number; notified: boolean }>> {
    try {
      return JSON.parse(fs.readFileSync(this.deadFile(), "utf-8")) as Partial<Record<CookieSite, { at: number; notified: boolean }>>;
    } catch {
      return {};
    }
  }

  private writeDead(site: CookieSite, v: { at: number; notified: boolean } | null): void {
    const all = this.readDead();
    if (v) all[site] = v;
    else delete all[site];
    try {
      fs.mkdirSync(path.dirname(this.deadFile()), { recursive: true });
      fs.writeFileSync(this.deadFile(), JSON.stringify(all));
    } catch (err) {
      this.log(`không ghi được trạng thái cookies: ${err instanceof Error ? err.message : err}`);
    }
  }

  private async process(task: LeasedTask): Promise<"done" | "failed" | "cancelled"> {
    const taskDir = path.join(this.opts.workDir, "tasks", task.taskId.replace(/[^A-Za-z0-9_.-]/g, "_"));
    this.current = { taskId: task.taskId, leaseToken: task.leaseToken, phase: "starting", progressAt: Date.now(), cancelled: false, startedAt: Date.now(), dir: taskDir };
    /** Worker bị dừng giữa chừng → giữ thư mục để khởi động lại làm tiếp. */
    let keepDir = false;
    /** download.sh ghi dòng INFO vào đây (ngoài thư mục việc — skill dọn thư mục việc trước khi xong). */
    const infoFile = path.join(this.opts.workDir, "info", `${task.taskId.replace(/[^A-Za-z0-9_.-]/g, "_")}.txt`);
    /** Video gốc kéo từ máy tải (payload.source) — ngoài thư mục việc, xoá khi xong. */
    const sourceFile = path.join(this.opts.workDir, "source", `reel-${task.taskId.replace(/[^A-Za-z0-9_.-]/g, "_")}.mp4`);
    const startedAt = Date.now();
    /** Log tiến trình 1 việc: "[taskId +m:ss] bước". */
    const step = (msg: string) => this.log(`[${task.taskId} +${elapsed(Date.now() - startedAt)}] ${msg}`);
    try {
      const payload: ShortTaskPayload = parseRecapPayload(task.payload);
      const isOutline = task.kind === SHORT_OUTLINE_KIND;
      const clip = task.kind === SHORT_KIND ? payload.short : undefined;
      const what = isOutline ? "lập dàn ý chuỗi short" : task.kind === SHORT_KIND ? `short ${payload.short?.index ?? "?"}/${payload.short?.count ?? "?"}` : `recap (${payload.lang})`;
      step(
        task.resumed
          ? `🔁 làm tiếp việc dở (worker vừa khởi động lại): ${payload.link}${fs.existsSync(taskDir) ? " — dùng lại thư mục làm việc cũ" : " — không còn thư mục cũ, làm lại từ đầu"}`
          : `▶️ nhận việc ${what}: ${payload.link}${payload.hints ? ` — ${payload.hints}` : ""}`,
      );
      // Short: chỉ cắt đúng đoạn của short từ máy tải (không kéo cả video); recap / dàn ý: kéo cả video gốc.
      const source = !payload.source ? null : clip ? await this.clipSource(payload.source, clip, sourceFile, infoFile, step) : await this.fetchSource(payload.source, sourceFile, infoFile, step);
      // Việc có video tải sẵn mà không kéo được → KHÔNG tự tải (YouTube chặn máy worker): báo lỗi, bot điều phối nhờ máy tải tải lại.
      if (payload.source && !source) throw new Error(`${SOURCE_MISSING} không kéo được video gốc từ máy tải (${payload.source.url})`);
      const runner =
        task.kind === SHORT_OUTLINE_KIND || task.kind === SHORT_KIND
          ? (p: RecapTaskPayload, o: { jobId: string; workDir: string; turnPrefix?: string; env?: Record<string, string> }) =>
              this.opts.runShort ? this.opts.runShort(task.kind, p as ShortTaskPayload, o) : isOutline ? runShortOutline(p as ShortTaskPayload, o) : runShortClip(p as ShortTaskPayload, o)
          : undefined;
      const r = await this.runWithCookies(task.taskId, payload, taskDir, infoFile, step, source, runner);
      if (this.current?.cancelled) throw new CancelledError("bị dừng");
      // Tiêu đề video: download.sh ghi dòng INFO lúc tải (không gọi yt-dlp riêng — bớt 1 lượt gọi YouTube / việc).
      const videoTitle = readVideoTitle(infoFile);
      step(`tiêu đề video: ${videoTitle ?? "(không lấy được)"}`);
      const bytes = (await fs.promises.stat(r.video).catch(() => null))?.size ?? 0;
      step(`${isOutline ? "📝 lập xong dàn ý" : "🎬 dựng xong video"} ${(bytes / 1e6).toFixed(isOutline ? 3 : 1)} MB${r.costUsd !== undefined ? ` (≈ $${r.costUsd.toFixed(2)} quy đổi, Claude ${r.minutes} phút)` : ""} — nộp cho bot điều phối...`);
      this.progress("uploading_result");
      const upAt = Date.now();
      await this.uploadResult(task, r.video, { videoTitle, costUsd: r.costUsd, minutes: r.minutes, answer: r.answer.slice(0, 3000) }, isOutline ? "outline" : "recap");
      step(`đã nộp video (${elapsed(Date.now() - upAt)})`);
      const done = await this.requestRetrying("POST", "/dist/complete", { workerId: this.opts.workerId, taskId: task.taskId }, {}, `báo xong ${task.taskId}`);
      const body = (await done.json().catch(() => ({}))) as { result?: string };
      step(`✅ xong việc (${body.result ?? done.status}) — tổng ${elapsed(Date.now() - startedAt)}`);
      return "done";
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof CancelledError) {
        // Worker dừng (không phải bot điều phối huỷ) → giữ thư mục, khởi động lại làm tiếp.
        keepDir = this.stopMode !== null;
        step(`⏹ dừng việc: ${message}${keepDir ? " — giữ thư mục, khởi động lại sẽ làm tiếp" : ""}`);
        return "cancelled";
      }
      if (err instanceof CookieWaitAbortedError) {
        // account_limit: bot điều phối trả việc về hàng đợi, không tính lần thử — máy khác (có cookies) làm.
        step(`↩️ trả việc về hàng đợi: ${message}`);
        await this.request("POST", "/dist/fail", { workerId: this.opts.workerId, taskId: task.taskId, leaseToken: task.leaseToken, kind: "account_limit", error: message }).catch(
          (e) => this.log(`không trả được việc: ${e instanceof Error ? e.message : e}`),
        );
        return "failed";
      }
      const { ClaudeCliLimitError } = await import("../claude/cli").catch(() => ({ ClaudeCliLimitError: null }));
      const limit = ClaudeCliLimitError !== null && err instanceof ClaudeCliLimitError;
      const kind: FailKind = limit ? "account_limit" : err instanceof VideoUnavailableError ? "unavailable" : "transient";
      if (limit) {
        this.pausedUntil = Date.now() + this.limitPauseMs;
        this.log(`Claude hết lượt — trả việc về hàng đợi, tạm dừng nhận việc tới ${new Date(this.pausedUntil).toLocaleTimeString()}.`);
      }
      step(`❌ lỗi [${kind}]: ${message}`);
      await this.request("POST", "/dist/fail", { workerId: this.opts.workerId, taskId: task.taskId, leaseToken: task.leaseToken, kind, error: message.slice(0, 2000) }).catch(
        (e) => this.log(`không báo được lỗi: ${e instanceof Error ? e.message : e}`),
      );
      return "failed";
    } finally {
      this.current = null;
      if (!keepDir) {
        await fs.promises.rm(taskDir, { recursive: true, force: true }).catch(() => {});
        await fs.promises.rm(infoFile, { force: true }).catch(() => {});
        await fs.promises.rm(sourceFile, { force: true }).catch(() => {});
        await fs.promises.rm(`${sourceFile}.part`, { force: true }).catch(() => {});
      }
    }
  }

  /**
   * Chạy recap (file cookies hết hạn cũng cứ chạy — skill thử thêm không cookie); yt-dlp vẫn đòi đăng nhập → đợi cookies mới rồi chạy
   * lại từ đầu với lượt Claude mới (turnPrefix r<k>).
   */
  private async runWithCookies(
    taskId: string,
    payload: RecapTaskPayload,
    taskDir: string,
    infoFile: string,
    step: (msg: string) => void = (m) => this.log(`[${taskId}] ${m}`),
    /** Video gốc đã kéo từ máy tải → skill dùng luôn, không cần cookies. */
    source: string | null = null,
    /** Lõi chạy (chuỗi short); không có → recap dài (opts.run / runRecap). */
    runner?: (payload: RecapTaskPayload, o: { jobId: string; workDir: string; turnPrefix?: string; env?: Record<string, string> }) => Promise<RecapRunResult>,
  ): Promise<RecapRunResult> {
    const cookies = this.opts.cookies ?? defaultCookies(this.opts.cookieFiles);
    const site = source ? null : cookies.siteOf(payload.link);
    // Số lần chạy lại (sau khi thay cookies) lưu trong thư mục việc → khởi động lại không dùng lại lượt Claude đã hỏng.
    const roundFile = path.join(taskDir, ".round");
    const savedRound = Number(await fs.promises.readFile(roundFile, "utf-8").catch(() => "0")) || 0;
    // Cookies của site đã biết là hết phiên (lần trước bị đòi đăng nhập) mà chưa được thay → đợi luôn, không mở lượt Claude
    // chỉ để thất bại sau ~30 giây.
    if (site) {
      const dead = this.readDead()[site];
      if (dead && cookies.renewedSince(site, dead.at)) this.writeDead(site, null);
      else if (dead) {
        await this.waitForCookies(taskId, site, payload.link, `đã hết phiên từ ${new Date(dead.at).toLocaleString("vi-VN", { hour12: false })}, chưa mở Claude`, step, dead);
      }
    }
    for (let round = savedRound; ; round++) {
      if (round > savedRound) {
        await fs.promises.mkdir(taskDir, { recursive: true });
        await fs.promises.writeFile(roundFile, String(round));
      }
      this.progress("recapping", payload.link);
      step(round ? `chạy lại recap (lần ${round + 1}, lượt Claude mới) sau khi có cookies mới...` : "bắt đầu recap: tải video, lấy lời thoại, viết kịch bản, đọc lời, dựng video (Claude)...");
      try {
        const env: Record<string, string> = { ...(this.opts.cookieFiles ? cookieFilesEnv(this.opts.cookieFiles) : {}), RECAP_VIDEO_INFO_FILE: infoFile };
        if (source) {
          env.RECAP_SOURCE_FILE = source;
          if (payload.source?.info) env.RECAP_SOURCE_INFO = payload.source.info;
        }
        return await (runner ?? this.opts.run ?? ((p, o) => runRecap(p, o)))(payload, { jobId: taskId, workDir: taskDir, ...(round ? { turnPrefix: `r${round}` } : {}), env });
      } catch (err) {
        if (this.current?.cancelled) throw new CancelledError("bị dừng");
        const gone = err instanceof RecapNoOutputError ? videoUnavailableReason(err.answer) : null;
        if (gone) throw new VideoUnavailableError(`video gốc không còn tải được: ${gone}`);
        const failSite = err instanceof RecapNoOutputError ? cookies.failureSite(payload.link, err.answer) : null;
        if (!failSite) throw err;
        // Ghi lại: việc sau cùng site đợi cookies luôn (kể cả sau khi worker khởi động lại).
        const dead = { at: Date.now(), notified: false };
        this.writeDead(failSite, dead);
        await this.waitForCookies(taskId, failSite, payload.link, "tải video bị đòi đăng nhập", step, dead);
      }
    }
  }

  /**
   * Kéo video gốc từ máy tải về `dest` (tải tiếp phần còn thiếu khi đứt mạng, thử 5 lần) + ghi dòng INFO vào infoFile (tiêu đề video).
   * Không được → null (việc báo lỗi SOURCE_MISSING — bot điều phối nhờ máy tải tải lại, worker không tự tải).
   */
  private async fetchSource(
    src: NonNullable<RecapTaskPayload["source"]>,
    dest: string,
    infoFile: string,
    step: (msg: string) => void,
  ): Promise<string | null> {
    const size = async (f: string) => (await fs.promises.stat(f).catch(() => null))?.size ?? 0;
    if (src.info) {
      await fs.promises.mkdir(path.dirname(infoFile), { recursive: true });
      await fs.promises.writeFile(infoFile, `${src.info}\n`);
    }
    if (src.size && (await size(dest)) === src.size) return dest;
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    const part = `${dest}.part`;
    this.progress("downloading_source", src.url);
    const t0 = Date.now();
    step(`⬇️ kéo video gốc từ máy tải${src.size ? ` (${(src.size / 1e6).toFixed(0)} MB)` : ""}...`);
    for (let attempt = 1; attempt <= 5; attempt++) {
      if (this.current?.cancelled) throw new CancelledError("bị dừng");
      try {
        const have = await size(part);
        if (src.size && have === src.size) {
          await fs.promises.rename(part, dest);
          return dest;
        }
        const res = await fetch(src.url, {
          headers: { Authorization: `Bearer ${src.token}`, ...(have ? { Range: `bytes=${have}-` } : {}) },
          signal: AbortSignal.timeout(2 * 3600_000),
        });
        if (res.status === 404) {
          step("máy tải không còn video gốc → báo bot điều phối nhờ tải lại");
          return null;
        }
        if ((res.status !== 200 && res.status !== 206) || !res.body) throw new Error(`HTTP ${res.status}`);
        await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), fs.createWriteStream(part, { flags: res.status === 206 ? "a" : "w" }));
        const got = await size(part);
        if (src.size && got !== src.size) throw new Error(`thiếu dữ liệu (${got}/${src.size} byte)`);
        await fs.promises.rename(part, dest);
        step(`đã kéo video gốc (${(got / 1e6).toFixed(0)} MB, ${elapsed(Date.now() - t0)})`);
        return dest;
      } catch (err) {
        if (err instanceof CancelledError) throw err;
        step(`kéo video gốc lỗi (lần ${attempt}/5): ${err instanceof Error ? err.message : err}`);
        if (attempt < 5) await new Promise((r) => setTimeout(r, Math.min(30_000, 3000 * attempt)));
      }
    }
    step("không kéo được video gốc → báo bot điều phối nhờ tải lại");
    return null;
  }

  /**
   * Cắt đoạn của short từ video gốc trên máy tải về `dest` (thử 3 lần) + ghi dòng INFO. Đã có file trọn vẹn (worker khởi động lại)
   * → dùng luôn. Máy tải không còn video → null (việc báo SOURCE_MISSING — bot điều phối nhờ máy tải tải lại).
   */
  private async clipSource(
    src: NonNullable<RecapTaskPayload["source"]>,
    range: { start: number; end: number },
    dest: string,
    infoFile: string,
    step: (msg: string) => void,
  ): Promise<string | null> {
    if (src.info) {
      await fs.promises.mkdir(path.dirname(infoFile), { recursive: true });
      await fs.promises.writeFile(infoFile, `${src.info}\n`);
    }
    if (fs.existsSync(dest) && mp4Complete(dest)) return dest;
    this.progress("downloading_source", src.url);
    const t0 = Date.now();
    const span = `${elapsed(range.start * 1000)}–${elapsed(range.end * 1000)}`;
    step(`✂️ cắt đoạn ${span} của video gốc từ máy tải...`);
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (this.current?.cancelled) throw new CancelledError("bị dừng");
      try {
        const got = await (this.opts.clip ?? clipFromSource)(src, range, dest);
        if (!got) {
          step("máy tải không còn video gốc → báo bot điều phối nhờ tải lại");
          return null;
        }
        step(`đã cắt đoạn ${span} (${(((await fs.promises.stat(got).catch(() => null))?.size ?? 0) / 1e6).toFixed(0)} MB, ${elapsed(Date.now() - t0)})`);
        return got;
      } catch (err) {
        step(`cắt đoạn lỗi (lần ${attempt}/3): ${err instanceof Error ? err.message : err}`);
        if (attempt < 3) await new Promise((r) => setTimeout(r, 5000 * attempt));
      }
    }
    step("không cắt được đoạn video gốc → báo bot điều phối nhờ tải lại");
    return null;
  }

  /**
   * Báo admin (1 lần cho mỗi lần hết phiên — `dead.notified`) rồi đợi tới khi file cookies của `site` được thay (mới hơn lúc
   * phát hiện hết phiên) và còn hạn.
   */
  private async waitForCookies(
    taskId: string,
    site: CookieSite,
    link: string,
    reason: string,
    step: (msg: string) => void = (m) => this.log(`[${taskId}] ${m}`),
    dead?: { at: number; notified: boolean },
  ): Promise<void> {
    const cookies = this.opts.cookies ?? defaultCookies(this.opts.cookieFiles);
    const started = Date.now();
    const since = dead?.at ?? started;
    this.progress("waiting_cookies", `${site}: ${link}`);
    step(`⏸ cookies ${site} hết phiên (${reason}) — đợi cookies mới...`);
    if (!dead?.notified) {
      try {
        await this.opts.onCookiesNeeded?.({ workerId: this.opts.workerId, taskId, site, link, reason });
        if (dead) this.writeDead(site, { ...dead, notified: true });
      } catch (err) {
        this.log(`không báo được cần cookies: ${err instanceof Error ? err.message : err}`);
      }
    }
    const pollMs = this.opts.cookiePollMs ?? 10_000;
    for (;;) {
      // Dừng worker (cả "now") → trả việc ngay; bot điều phối huỷ việc → bỏ.
      if (this.stopMode) throw new CookieWaitAbortedError(`worker dừng khi đang đợi cookies ${site} mới`);
      if (this.current?.cancelled) throw new CancelledError("bị dừng khi đang đợi cookies");
      if (cookies.renewedSince(site, since)) {
        this.writeDead(site, null);
        break;
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, pollMs);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = null;
    }
    step(`▶️ đã có cookies ${site} mới sau ${elapsed(Date.now() - started)} đợi — chạy recap.`);
  }

  /** Đánh thức ngay vòng đợi (vd vừa nhận file cookies mới qua bot). */
  poke(): void {
    this.wake?.();
  }

  private progress(phase: string, detail?: string): void {
    if (!this.current) return;
    this.current.phase = phase;
    this.current.detail = detail?.slice(0, 200);
    this.current.progressAt = Date.now();
  }

  async sendHeartbeat(): Promise<void> {
    const cur = this.current;
    const paused = Date.now() < this.pausedUntil;
    const info: WorkerInfo = {
      state: this.stopMode ? "paused" : cur ? "busy" : "idle",
      version: this.opts.version,
      startedAt: this.startedAt,
      task: cur
        ? { taskId: cur.taskId, phase: cur.phase, progressAt: cur.progressAt, detail: cur.detail, startedAt: cur.startedAt, ...(cur.dir ? await latestFileIn(cur.dir) : {}) }
        : undefined,
      providers: { [RECAP_PROVIDER]: paused ? `limited:${new Date(this.pausedUntil).toLocaleTimeString()}` : this.ready },
    };
    const res = await this.request("POST", "/dist/heartbeat", { workerId: this.opts.workerId, ...this.identity(), info, ...(cur ? { taskId: cur.taskId, leaseToken: cur.leaseToken } : {}) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { cancel?: boolean; duplicate?: { message?: string } };
    if (body.duplicate) this.warnDuplicate(body.duplicate.message);
    if (cur && body.cancel && this.current === cur && !cur.cancelled) {
      cur.cancelled = true;
      this.log(`bot điều phối yêu cầu dừng việc ${cur.taskId} (recap đang chạy sẽ bỏ kết quả).`);
    }
  }

  private async uploadResult(task: LeasedTask, file: string, info: unknown, entry = "recap"): Promise<void> {
    const data = await fs.promises.readFile(file);
    const infoJson = Buffer.from(JSON.stringify(info ?? null), "utf-8");
    const res = await this.requestRetrying(
      "PUT",
      `/dist/result/${encodeURIComponent(task.taskId)}/${entry}`,
      Buffer.concat([infoJson, data]),
      {
        "X-Worker-Id": this.opts.workerId,
        "X-Sha256": createHash("sha256").update(data).digest("hex"),
        "X-File-Ext": path.extname(file).slice(1) || "mp4",
        "X-Result-Info-Bytes": String(infoJson.length),
      },
      `nộp video ${task.taskId}`,
    );
    if (res.status === 409 || res.status === 404) throw new CancelledError("bot điều phối không nhận kết quả (việc đã xong/huỷ/không còn)");
    if (!res.ok) throw new Error(`nộp video lỗi HTTP ${res.status}: ${await res.text()}`);
  }

  private async idleWait(): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, this.pollMs);
      this.wake = () => {
        clearTimeout(t);
        resolve();
      };
    });
    this.wake = null;
  }

  private async requestRetrying(method: string, p: string, body: unknown, headers: Record<string, string>, what: string): Promise<Response> {
    const deadline = Date.now() + (this.opts.coordinatorRetryMs ?? 30 * 60_000);
    let delay = 2000;
    for (;;) {
      let res: Response | null = null;
      let error: unknown = null;
      try {
        res = await this.request(method, p, body, headers);
      } catch (err) {
        error = err;
      }
      if (res && ![502, 503, 504].includes(res.status)) return res;
      if (Date.now() + delay > deadline) {
        if (res) return res;
        throw error instanceof Error ? error : new Error(String(error));
      }
      this.log(`${what}: chưa với tới bot điều phối (${res ? `HTTP ${res.status}` : error instanceof Error ? error.message : error}) — thử lại...`);
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }

  private request(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    const isBuffer = body instanceof Buffer;
    const init: RequestInit & { dispatcher?: Dispatcher } = {
      method,
      dispatcher: this.opts.dispatcher,
      headers: { Authorization: `Bearer ${this.opts.token}`, ...(body !== undefined && !isBuffer ? { "Content-Type": "application/json" } : {}), ...headers },
      body: body === undefined ? undefined : isBuffer ? (body as Buffer as unknown as Uint8Array<ArrayBuffer>) : JSON.stringify(body),
      signal: AbortSignal.timeout(isBuffer ? 30 * 60_000 : 60_000),
    };
    return fetch(`${this.opts.baseUrl.replace(/\/$/, "")}${p}`, init);
  }
}
