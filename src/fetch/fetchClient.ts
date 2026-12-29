/**
 * Bot điều phối gọi các máy tải video (src/fetch/fetchServer.ts — máy IP nhà): gửi link → hỏi trạng thái → khi xong giao việc
 * recap cho worker kèm link file của ĐÚNG máy đã tải (payload.source). Worker kéo file về, skill không gọi yt-dlp trên VPS.
 *
 * Nhiều máy tải: FETCH_SERVERS_FILE trong .env = đường dẫn file JSON (tương đối tính từ thư mục chạy bot; mẫu
 * fetch-servers.example.json — file thật chứa token, không commit):
 *   [{"name":"nha1","url":"http://100.64.0.5:8795","token":"…","sites":["youtube"]},
 *    {"name":"nha2","url":"http://100.64.0.6:8795","token":"…","sites":["youtube","facebook"],"publicUrl":"http://…"}]
 *   - sites: youtube | facebook | tiktok | all | tên miền (vd "vimeo.com") — máy chỉ nhận link thuộc các nguồn này
 *     (mặc định ["youtube"]).
 *   - Chia việc: máy nhận được link, ít việc đang giữ nhất (đang tải + đã tải chưa xoá) đi trước; máy không với tới → thử máy kế.
 *   - Trạng thái / xoá / link file đi về đúng máy đã nhận (FetchJobView.server — lưu trong sổ recap-sheet).
 * 1 máy: FETCH_SERVER_URL + FETCH_SERVER_TOKEN (+ FETCH_SERVER_SITES, FETCH_SERVER_PUBLIC_URL) như cũ.
 */
import fs from "node:fs";
import path from "node:path";
import { youtubeId } from "./fetchServer";

export interface FetchJobView {
  id: string;
  status: "queued" | "downloading" | "done" | "failed";
  /** Tên máy tải giữ việc này. */
  server?: string;
  info?: string;
  size?: number;
  error?: string;
}

/** Video gốc tải sẵn — gửi kèm việc recap cho worker. */
export interface RecapSource {
  /** Link file trên máy tải (worker gửi kèm Authorization: Bearer token). */
  url: string;
  token: string;
  /** Dòng INFO (tên | trang | độ dài) như download.sh in. */
  info?: string;
  size?: number;
}

export interface SourceFetcher {
  /** Có máy tải nào nhận link này không. */
  wants(link: string): boolean;
  request(link: string): Promise<FetchJobView>;
  /** Máy tải không biết mã này (khởi động lại / đã xoá) → null. */
  status(id: string, server?: string): Promise<FetchJobView | null>;
  source(job: FetchJobView): RecapSource;
  /** Xoá video gốc trên máy tải (đã có video recap / việc lỗi hẳn). */
  remove(id: string, server?: string): Promise<void>;
  /** Máy tải lỗi (không phải video hỏng — vd YouTube chặn "not a bot") → đợi bao lâu rồi nhờ tải lại (mặc định 10 phút). */
  retryMs?: number;
}

/** YouTube giới hạn tốc độ máy tải ("rate-limited… try again later") — lỗi TẠM, đợi rồi tải lại (dù câu lỗi có chữ "Video unavailable"). */
export function fetchErrorRateLimited(error: string | undefined): boolean {
  return /rate.limit|try again later|HTTP Error 429|too many requests/i.test(error ?? "");
}

/** YouTube chặn máy tải vì nghi bot / bắt đăng nhập / giới hạn tốc độ — cần cookie cho máy tải (FETCH_SERVER_COOKIES_BROWSER / FETCH_SERVER_COOKIES) hoặc đợi. */
export function fetchErrorBotCheck(error: string | undefined): boolean {
  return fetchErrorRateLimited(error) || /confirm you.re not a bot|sign in to confirm|cookies-from-browser or --cookies|could not find .* cookies database|failed to decrypt/i.test(error ?? "");
}

/** Lỗi yt-dlp cho biết video gốc không còn (xoá / riêng tư / khoá) — thử lại vô ích. Bị giới hạn tốc độ thì KHÔNG tính (lỗi tạm). */
export function fetchErrorUnavailable(error: string | undefined): boolean {
  if (fetchErrorRateLimited(error)) return false;
  return /video unavailable|removed by the uploader|has been removed|account (?:has been |associated .* has been )?terminated|does not exist|private video|no longer available|copyright/i.test(error ?? "");
}

const SITE_HOSTS: Record<string, string[]> = {
  youtube: ["youtube.com", "youtu.be", "youtube-nocookie.com"],
  facebook: ["facebook.com", "fb.watch", "fb.com"],
  tiktok: ["tiktok.com"],
};

/** Link thuộc 1 trong các nguồn `sites` (youtube | facebook | tiktok | all | tên miền). */
export function linkMatchesSites(link: string, sites: string[]): boolean {
  let host: string;
  try {
    host = new URL(link).hostname.toLowerCase();
  } catch {
    return false;
  }
  return sites.some((raw) => {
    const s = raw.trim().toLowerCase();
    if (s === "all") return true;
    if (s === "youtube" && youtubeId(link) === null) return false;
    return (SITE_HOSTS[s] ?? [s]).some((d) => host === d || host.endsWith(`.${d}`));
  });
}

export interface FetchServerConfig {
  name: string;
  /** URL bot điều phối gọi máy tải. */
  url: string;
  token: string;
  /** URL worker dùng để kéo file (mặc định = url). */
  publicUrl?: string;
  /** Mặc định ["youtube"]. */
  sites?: string[];
}

export interface MultiSourceFetcherOptions {
  servers: FetchServerConfig[];
  retryMs?: number;
  timeoutMs?: number;
}

export class MultiSourceFetcher implements SourceFetcher {
  readonly retryMs: number;
  /** Máy → mã việc đang giữ (đang tải / đã tải chưa xoá) — để chia việc. Chỉ trong bộ nhớ. */
  private readonly held = new Map<string, Set<string>>();

  constructor(private readonly o: MultiSourceFetcherOptions) {
    if (!o.servers.length) throw new Error("Cần ít nhất 1 máy tải");
    const names = new Set(o.servers.map((s) => s.name));
    if (names.size !== o.servers.length) throw new Error("Tên máy tải bị trùng");
    this.retryMs = o.retryMs ?? 10 * 60_000;
    for (const s of o.servers) this.held.set(s.name, new Set());
  }

  private serversFor(link: string) {
    return this.o.servers.filter((s) => linkMatchesSites(link, s.sites?.length ? s.sites : ["youtube"]));
  }

  private server(name?: string): FetchServerConfig {
    const s = name ? this.o.servers.find((x) => x.name === name) : this.o.servers[0];
    if (!s) throw new Error(`không có máy tải "${name}" trong cấu hình`);
    return s;
  }

  wants(link: string): boolean {
    return this.serversFor(link).length > 0;
  }

  private async call(s: FetchServerConfig, method: string, p: string, body?: unknown): Promise<Response> {
    return fetch(`${s.url.replace(/\/+$/, "")}${p}`, {
      method,
      headers: { Authorization: `Bearer ${s.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.o.timeoutMs ?? 20_000),
    });
  }

  async request(link: string): Promise<FetchJobView> {
    const candidates = this.serversFor(link).sort((a, b) => this.held.get(a.name)!.size - this.held.get(b.name)!.size);
    const errors: string[] = [];
    for (const s of candidates) {
      try {
        const res = await this.call(s, "POST", "/fetch", { url: link });
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
        const job = { ...((await res.json()) as FetchJobView), server: s.name };
        this.track(job);
        return job;
      } catch (err) {
        errors.push(`${s.name}: ${err instanceof Error ? err.message : err}`);
      }
    }
    throw new Error(`không máy tải nào nhận link (${errors.join("; ") || "không có máy cho nguồn này"})`);
  }

  async status(id: string, server?: string): Promise<FetchJobView | null> {
    const s = this.server(server);
    const res = await this.call(s, "GET", `/fetch/${encodeURIComponent(id)}`);
    if (res.status === 404) {
      this.held.get(s.name)!.delete(id);
      return null;
    }
    if (!res.ok) throw new Error(`máy tải ${s.name} trả HTTP ${res.status}`);
    const job = { ...((await res.json()) as FetchJobView), server: s.name };
    this.track(job);
    return job;
  }

  async remove(id: string, server?: string): Promise<void> {
    const s = this.server(server);
    this.held.get(s.name)!.delete(id);
    const res = await this.call(s, "DELETE", `/fetch/${encodeURIComponent(id)}`);
    if (!res.ok && res.status !== 404) throw new Error(`máy tải ${s.name} trả HTTP ${res.status}`);
  }

  source(job: FetchJobView): RecapSource {
    const s = this.server(job.server);
    const base = (s.publicUrl || s.url).replace(/\/+$/, "");
    return { url: `${base}/files/${encodeURIComponent(job.id)}.mp4`, token: s.token, ...(job.info ? { info: job.info } : {}), ...(job.size ? { size: job.size } : {}) };
  }

  private track(job: FetchJobView): void {
    const set = this.held.get(job.server!);
    if (!set) return;
    if (job.status === "failed") set.delete(job.id);
    else set.add(job.id);
  }
}

/**
 * Cấu hình từ .env của bot điều phối: FETCH_SERVERS_FILE (file JSON, nhiều máy) hoặc FETCH_SERVER_URL + FETCH_SERVER_TOKEN (1 máy).
 * Chưa đặt → null (worker tự tải như cũ). File không đọc được / JSON sai → ném lỗi rõ ràng. Sửa file → khởi động lại bot.
 */
export function sourceFetcherFromEnv(env: NodeJS.ProcessEnv = process.env): SourceFetcher | null {
  const retryMs = (Number(env.FETCH_SERVER_RETRY_MIN ?? 10) || 10) * 60_000;
  const servers = fetchServersFromEnv(env);
  return servers ? new MultiSourceFetcher({ servers, retryMs }) : null;
}

/** Danh sách máy tải khai trong .env bot điều phối (FETCH_SERVERS_FILE / FETCH_SERVER_URL + TOKEN); chưa khai → null. */
export function fetchServersFromEnv(env: NodeJS.ProcessEnv = process.env): FetchServerConfig[] | null {
  const file = env.FETCH_SERVERS_FILE?.trim();
  if (file) {
    const full = path.resolve(file);
    let text: string;
    try {
      text = fs.readFileSync(full, "utf-8");
    } catch (err) {
      throw new Error(`FETCH_SERVERS_FILE: không đọc được ${full}: ${err instanceof Error ? err.message : err}`);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new Error(`FETCH_SERVERS_FILE ${full} không phải JSON hợp lệ: ${err instanceof Error ? err.message : err}`);
    }
    // Cho phép {"servers":[…]} hoặc thẳng mảng […].
    if (raw && !Array.isArray(raw) && Array.isArray((raw as { servers?: unknown }).servers)) raw = (raw as { servers: unknown[] }).servers;
    if (!Array.isArray(raw)) throw new Error(`FETCH_SERVERS_FILE ${full} phải là mảng JSON [{name,url,token,sites?,publicUrl?}]`);
    const servers = raw.map((v, i) => {
      const s = v as Partial<FetchServerConfig>;
      if (typeof s?.url !== "string" || typeof s.token !== "string" || !s.url || !s.token) throw new Error(`FETCH_SERVERS_FILE ${full}: máy thứ ${i + 1} thiếu url / token`);
      const sites = Array.isArray(s.sites) ? s.sites.filter((x): x is string => typeof x === "string") : typeof s.sites === "string" ? [s.sites] : undefined;
      return { name: typeof s.name === "string" && s.name ? s.name : `may-${i + 1}`, url: s.url, token: s.token, publicUrl: typeof s.publicUrl === "string" ? s.publicUrl : undefined, sites };
    });
    return servers;
  }
  const url = env.FETCH_SERVER_URL?.trim();
  const token = env.FETCH_SERVER_TOKEN?.trim();
  if (!url || !token) return null;
  const sites = (env.FETCH_SERVER_SITES?.trim() || "youtube").split(",").map((s) => s.trim()).filter(Boolean);
  return [{ name: "may-tai", url, token, publicUrl: env.FETCH_SERVER_PUBLIC_URL?.trim() || undefined, sites }];
}
