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
 * - Luôn chạy thử trước (skill tải KHÔNG cookie trước, bị chặn mới dùng cookie — video công khai không cần cookie), kể cả khi
 *   file cookies đã hết hạn. Cookies Facebook / YouTube CỦA MÁY NÀY hết phiên (yt-dlp vẫn báo cần đăng nhập) → KHÔNG báo lỗi: giữ việc (heartbeat giữ lease), báo admin 1 lần (onCookiesNeeded — bot cookies của worker),
 *   đợi tới khi file cookies được thay (gửi qua bot cookies / chép tay) rồi chạy lại recap từ đầu (lượt Claude mới).
 *   Worker bị dừng trong lúc đợi → trả việc về hàng đợi (không tính lần thử) cho máy khác làm.
 * - Video gốc đã bị xoá / riêng tư / kênh bị khoá (videoUnavailableReason) → báo "unavailable" ngay: không đợi cookies,
 *   bot điều phối đánh failed luôn (không giao máy khác thử lại) và báo lỗi vào nhóm.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Dispatcher } from "undici";
import type { FailKind } from "./taskStore";
import type { WorkerInfo } from "./workers";
import { RECAP_KIND, RECAP_PROVIDER, type RecapTaskPayload } from "./recapCoordinator";
import { RecapNoOutputError, recapSkillDir, runRecap, type RecapLang, type RecapRunResult } from "../recap/runRecap";
import { cookieFailureSite, videoUnavailableReason, cookieFilesEnv, cookiesPath, cookiesRenewedSince, siteOfLink, type CookieFiles, type CookieSite } from "../cookies/siteCookies";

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
  /** Kiểm máy: "ok" hoặc "missing:<thiếu gì>" (test). */
  checkReady?: () => Promise<string>;
  /** Tiêu đề video (yt-dlp) — để bot điều phối ghi "tập 1-20" (test). */
  videoTitle?: (link: string, files?: CookieFiles) => Promise<string | undefined>;
  /** Cookies FB/YouTube của máy này (mặc định src/cookies/siteCookies.ts với cookieFiles; test thay được). */
  cookies?: RecapCookies;
  /**
   * File cookies RIÊNG của worker này (useWorkerCookieFiles) — lượt Claude nhận FB_/YT_COOKIES_FILE trỏ tới đây, đợi cookies
   * mới thì kiểm đúng file này. Bỏ trống = file mặc định của máy (~/.config).
   */
  cookieFiles?: CookieFiles;
  /** Cần cookies mới (báo admin — bot cookies của worker). Lỗi bên trong chỉ ghi log. */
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

/** payload từ bot điều phối → RecapTaskPayload (sai → ném lỗi). */
export function parseRecapPayload(v: unknown): RecapTaskPayload {
  const p = v as Partial<RecapTaskPayload> | null;
  if (!p || typeof p.link !== "string" || !/^https?:\/\//i.test(p.link)) throw new Error("payload recap thiếu link");
  const lang: RecapLang = p.lang === "en" ? "en" : "vi";
  return { link: p.link, lang, extra: typeof p.extra === "string" ? p.extra : "", hints: typeof p.hints === "string" ? p.hints : "" };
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

/**
 * Tiêu đề video (yt-dlp) — giống skills/.../download.sh: máy không có deno thì dùng node làm JS runtime (YouTube cần),
 * thử KHÔNG cookie trước, bị chặn ("Sign in to confirm you're not a bot"…) mà máy có file cookies của site → thử lại bằng cookie
 * (YTDLP_YT_COOKIES_FIRST=1: link YouTube dùng cookie luôn).
 */
async function defaultVideoTitle(link: string, files?: CookieFiles): Promise<string | undefined> {
  const base = ["--no-playlist", "--sleep-requests", "1", "--skip-download", "--print", "title"];
  if (!(await hasCommand("deno")) && (await hasCommand("node"))) base.push("--js-runtimes", "node");
  const site = siteOfLink(link);
  const cookieFile = site ? cookiesPath(site, files) : "";
  const attempts: string[][] = [[]];
  // yt-dlp ghi đè file --cookies → đưa BẢN SAO tạm (của bản làm việc <file>.work nếu mới hơn file gốc — như download.sh),
  // không đụng file gốc / bản làm việc.
  let tmpDir = "";
  if (cookieFile && fs.existsSync(cookieFile) && fs.statSync(cookieFile).size > 0) {
    const work = `${cookieFile}.work`;
    const src = fs.existsSync(work) && fs.statSync(work).mtimeMs >= fs.statSync(cookieFile).mtimeMs ? work : cookieFile;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "title-ck-"));
    const copy = path.join(tmpDir, "cookies.txt");
    fs.copyFileSync(src, copy);
    fs.chmodSync(copy, 0o600);
    // YTDLP_YT_COOKIES_FIRST=1 (IP bị YouTube chặn hẳn khi không đăng nhập): link YouTube dùng cookie luôn, không thử không cookie.
    if (site === "youtube" && process.env.YTDLP_YT_COOKIES_FIRST === "1") attempts.length = 0;
    attempts.push(["--cookies", copy]);
  }
  try {
    for (const extra of attempts) {
      try {
        const { stdout } = await execFileAsync("yt-dlp", [...base, ...extra, link], { timeout: 90_000 });
        const title = stdout.trim().split("\n").pop();
        if (title) return title;
      } catch {
        // thử cách tiếp theo
      }
    }
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  return undefined;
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
  private current: { taskId: string; leaseToken: string; phase: string; progressAt: number; detail?: string; cancelled: boolean } | null = null;
  private stopMode: "drain" | "now" | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private wake: (() => void) | null = null;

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
      await this.sendHeartbeat().catch(() => {});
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
    const res = await this.request("POST", "/dist/lease", { workerId: this.opts.workerId, providers: [RECAP_PROVIDER], kinds: [RECAP_KIND] });
    if (res.status === 204 || res.status === 409) return "idle";
    if (!res.ok) throw new Error(`lease lỗi HTTP ${res.status}: ${await res.text()}`);
    return this.process((await res.json()) as LeasedTask);
  }

  private async process(task: LeasedTask): Promise<"done" | "failed" | "cancelled"> {
    this.current = { taskId: task.taskId, leaseToken: task.leaseToken, phase: "starting", progressAt: Date.now(), cancelled: false };
    const taskDir = path.join(this.opts.workDir, "tasks", task.taskId.replace(/[^A-Za-z0-9_.-]/g, "_"));
    /** Worker bị dừng giữa chừng → giữ thư mục để khởi động lại làm tiếp. */
    let keepDir = false;
    const startedAt = Date.now();
    /** Log tiến trình 1 việc: "[taskId +m:ss] bước". */
    const step = (msg: string) => this.log(`[${task.taskId} +${elapsed(Date.now() - startedAt)}] ${msg}`);
    try {
      const payload = parseRecapPayload(task.payload);
      step(
        task.resumed
          ? `🔁 làm tiếp việc dở (worker vừa khởi động lại): ${payload.link}${fs.existsSync(taskDir) ? " — dùng lại thư mục làm việc cũ" : " — không còn thư mục cũ, làm lại từ đầu"}`
          : `▶️ nhận việc recap (${payload.lang}): ${payload.link}${payload.hints ? ` — ${payload.hints}` : ""}`,
      );
      this.progress("video_title", payload.link);
      const videoTitle = await (this.opts.videoTitle ?? defaultVideoTitle)(payload.link, this.opts.cookieFiles);
      step(`tiêu đề video: ${videoTitle ?? "(không lấy được)"}`);
      const r = await this.runWithCookies(task.taskId, payload, taskDir, videoTitle, step);
      if (this.current?.cancelled) throw new CancelledError("bị dừng");
      const bytes = (await fs.promises.stat(r.video).catch(() => null))?.size ?? 0;
      step(`🎬 dựng xong video ${(bytes / 1e6).toFixed(1)} MB${r.costUsd !== undefined ? ` (≈ $${r.costUsd.toFixed(2)} quy đổi, Claude ${r.minutes} phút)` : ""} — nộp cho bot điều phối...`);
      this.progress("uploading_result");
      const upAt = Date.now();
      await this.uploadResult(task, r.video, { videoTitle, costUsd: r.costUsd, minutes: r.minutes, answer: r.answer.slice(0, 3000) });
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
      if (!keepDir) await fs.promises.rm(taskDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Chạy recap (tải không cookie trước — file cookies hết hạn cũng cứ chạy); yt-dlp vẫn đòi đăng nhập → đợi cookies mới rồi chạy
   * lại từ đầu với lượt Claude mới (turnPrefix r<k>).
   */
  private async runWithCookies(
    taskId: string,
    payload: RecapTaskPayload,
    taskDir: string,
    videoTitle: string | undefined,
    step: (msg: string) => void = (m) => this.log(`[${taskId}] ${m}`),
  ): Promise<RecapRunResult> {
    const cookies = this.opts.cookies ?? defaultCookies(this.opts.cookieFiles);
    const site = cookies.siteOf(payload.link);
    // Số lần chạy lại (sau khi thay cookies) lưu trong thư mục việc → khởi động lại không dùng lại lượt Claude đã hỏng.
    const roundFile = path.join(taskDir, ".round");
    const savedRound = Number(await fs.promises.readFile(roundFile, "utf-8").catch(() => "0")) || 0;
    for (let round = savedRound; ; round++) {
      if (round > savedRound) {
        await fs.promises.mkdir(taskDir, { recursive: true });
        await fs.promises.writeFile(roundFile, String(round));
      }
      this.progress("recapping", videoTitle ?? payload.link);
      step(round ? `chạy lại recap (lần ${round + 1}, lượt Claude mới) sau khi có cookies mới...` : "bắt đầu recap: tải video, lấy lời thoại, viết kịch bản, đọc lời, dựng video (Claude)...");
      try {
        const env = this.opts.cookieFiles ? cookieFilesEnv(this.opts.cookieFiles) : undefined;
        return await (this.opts.run ?? ((p, o) => runRecap(p, o)))(payload, { jobId: taskId, workDir: taskDir, ...(round ? { turnPrefix: `r${round}` } : {}), ...(env ? { env } : {}) });
      } catch (err) {
        if (this.current?.cancelled) throw new CancelledError("bị dừng");
        const gone = err instanceof RecapNoOutputError ? videoUnavailableReason(err.answer) : null;
        if (gone) throw new VideoUnavailableError(`video gốc không còn tải được: ${gone}`);
        const failSite = err instanceof RecapNoOutputError ? cookies.failureSite(payload.link, err.answer) : null;
        if (!failSite) throw err;
        await this.waitForCookies(taskId, failSite, payload.link, "tải video bị đòi đăng nhập", step);
      }
    }
  }

  /** Báo admin 1 lần rồi đợi tới khi file cookies của `site` được thay (mới hơn lúc bắt đầu đợi) và còn hạn. */
  private async waitForCookies(
    taskId: string,
    site: CookieSite,
    link: string,
    reason: string,
    step: (msg: string) => void = (m) => this.log(`[${taskId}] ${m}`),
  ): Promise<void> {
    const cookies = this.opts.cookies ?? defaultCookies(this.opts.cookieFiles);
    const since = Date.now();
    this.progress("waiting_cookies", `${site}: ${link}`);
    step(`⏸ cookies ${site} hết phiên (${reason}) — đợi cookies mới...`);
    try {
      await this.opts.onCookiesNeeded?.({ workerId: this.opts.workerId, taskId, site, link, reason });
    } catch (err) {
      this.log(`không báo được cần cookies: ${err instanceof Error ? err.message : err}`);
    }
    const pollMs = this.opts.cookiePollMs ?? 10_000;
    for (;;) {
      // Dừng worker (cả "now") → trả việc ngay; bot điều phối huỷ việc → bỏ.
      if (this.stopMode) throw new CookieWaitAbortedError(`worker dừng khi đang đợi cookies ${site} mới`);
      if (this.current?.cancelled) throw new CancelledError("bị dừng khi đang đợi cookies");
      if (cookies.renewedSince(site, since)) break;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, pollMs);
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = null;
    }
    step(`▶️ đã có cookies ${site} mới sau ${elapsed(Date.now() - since)} đợi — chạy lại recap.`);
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
      task: cur ? { taskId: cur.taskId, phase: cur.phase, progressAt: cur.progressAt, detail: cur.detail } : undefined,
      providers: { [RECAP_PROVIDER]: paused ? `limited:${new Date(this.pausedUntil).toLocaleTimeString()}` : this.ready },
    };
    const res = await this.request("POST", "/dist/heartbeat", { workerId: this.opts.workerId, info, ...(cur ? { taskId: cur.taskId, leaseToken: cur.leaseToken } : {}) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as { cancel?: boolean };
    if (cur && body.cancel && this.current === cur && !cur.cancelled) {
      cur.cancelled = true;
      this.log(`bot điều phối yêu cầu dừng việc ${cur.taskId} (recap đang chạy sẽ bỏ kết quả).`);
    }
  }

  private async uploadResult(task: LeasedTask, file: string, info: unknown): Promise<void> {
    const data = await fs.promises.readFile(file);
    const infoJson = Buffer.from(JSON.stringify(info ?? null), "utf-8");
    const res = await this.requestRetrying(
      "PUT",
      `/dist/result/${encodeURIComponent(task.taskId)}/recap`,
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
