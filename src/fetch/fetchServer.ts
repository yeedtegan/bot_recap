/**
 * Server tải video (chạy ở máy có IP nhà — YouTube ít chặn, thường không cần cookie): bot điều phối gửi link, server tải bằng
 * yt-dlp rồi phát file cho worker kéo về (bot điều phối gọi qua src/fetch/fetchClient.ts, giao việc kèm link file khi tải xong).
 *
 * API (mọi đường trừ /health cần `Authorization: Bearer <FETCH_SERVER_TOKEN>`):
 *   GET  /health                → {ok}
 *   POST /fetch {url}           → việc tải (tạo mới / việc sẵn có cùng video). Việc lỗi gửi lại → tải lại.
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
 * - Cookie (tuỳ chọn): `cookiesBrowser` (vd "chrome", "chrome:Profile 1") → yt-dlp --cookies-from-browser: mỗi lượt tải đọc cookie
 *   MỚI NHẤT của trình duyệt đang đăng nhập (không lo file cookie chết vì YouTube xoay phiên) — ưu tiên hơn `cookiesFile`.
 *   `cookiesFile`: yt-dlp dùng bản làm việc <dir>/cookies.work.txt (yt-dlp ghi đè file --cookies), file gốc mới hơn → chép lại.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createFileHandler } from "../files/fileServer";

/** Tham số cookie cho yt-dlp: trình duyệt (--cookies-from-browser) > file (chép sang <dir>/cookies.work.txt) > không có. */
export function ytdlpCookieArgs(o: { cookiesBrowser?: string; cookiesFile?: string }, dir: string): string[] {
  const browser = o.cookiesBrowser?.trim();
  if (browser) return ["--cookies-from-browser", browser];
  if (!o.cookiesFile) return [];
  try {
    const src = fs.statSync(o.cookiesFile);
    if (!src.size) return [];
    const work = path.join(dir, "cookies.work.txt");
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
  /** Đọc cookie thẳng từ trình duyệt (yt-dlp --cookies-from-browser, vd "chrome", "chrome:Profile 1", "firefox") — ưu tiên hơn cookiesFile. */
  cookiesBrowser?: string;
  /** Tham số yt-dlp thêm (vd --js-runtimes node). */
  extraArgs?: string[];
  log?: (msg: string) => void;
}

export interface FetchService {
  handler: http.RequestListener;
  enqueue(url: string): FetchJob;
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

  const cookieArgs = (): string[] => ytdlpCookieArgs(o, dir);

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

  const start = (job: FetchJob) => {
    job.status = "downloading";
    job.startedAt = Date.now();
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
      ...cookieArgs(),
      ...(o.extraArgs ?? []),
      job.url,
    ];
    log(`⬇️ ${job.id} bắt đầu tải: ${job.url}`);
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
    if (url.pathname === "/health") return send(res, 200, { ok: true });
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
        send(res, 200, publicJob(enqueue(link)));
      });
      return;
    }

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
