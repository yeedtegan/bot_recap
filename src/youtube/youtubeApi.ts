/**
 * YouTube Data API v3 tối thiểu (không thêm thư viện): OAuth2 refresh token → access token, upload video (resumable),
 * tạo danh sách phát, thêm video vào danh sách phát, lấy refresh token lần đầu (loopback).
 *
 * Cấu hình (.env): YT_CLIENT_ID, YT_CLIENT_SECRET (OAuth client loại "Desktop app" trong Google Cloud, bật YouTube Data API v3),
 * YT_REFRESH_TOKEN (lấy bằng `npm run youtube-upload -- --auth`).
 * Hạn mức mặc định 10.000 đơn vị/ngày: upload 1 video = 1.600, tạo danh sách phát / thêm vào danh sách phát = 50,
 * đọc danh sách (video / danh sách phát của kênh, chống trùng) = 1 mỗi trang 50 mục
 * → khoảng 6 video/ngày. Hết hạn mức → QuotaExceededError (chạy lại hôm sau, đặt lại 0h giờ Thái Bình Dương).
 */
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { randomBytes } from "node:crypto";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://www.googleapis.com/youtube/v3";
const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";
/** Cần quyền "youtube" (không chỉ youtube.upload) để tạo / sửa danh sách phát. */
export const YT_SCOPE = "https://www.googleapis.com/auth/youtube";

export type Privacy = "public" | "unlisted" | "private";

export class QuotaExceededError extends Error {}

export interface YoutubeCreds {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export function credsFromEnv(env = process.env): YoutubeCreds | null {
  const clientId = env.YT_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.YT_CLIENT_SECRET?.trim() ?? "";
  const refreshToken = env.YT_REFRESH_TOKEN?.trim() ?? "";
  return clientId && clientSecret && refreshToken ? { clientId, clientSecret, refreshToken } : null;
}

/** Lỗi API → ném QuotaExceededError khi hết hạn mức / giới hạn upload của kênh, còn lại Error kèm thông báo của Google. */
async function apiError(res: Response, what: string): Promise<never> {
  const text = await res.text().catch(() => "");
  let reason = "";
  let message = text.slice(0, 500);
  try {
    const j = JSON.parse(text) as { error?: { message?: string; errors?: { reason?: string }[] } | string; error_description?: string };
    if (typeof j.error === "object") {
      reason = j.error.errors?.[0]?.reason ?? "";
      message = j.error.message ?? message;
    } else if (j.error) message = `${j.error}${j.error_description ? `: ${j.error_description}` : ""}`;
  } catch {
    /* không phải JSON */
  }
  if (/quotaExceeded|uploadLimitExceeded|dailyLimitExceeded|rateLimitExceeded/.test(reason)) {
    throw new QuotaExceededError(`${what}: hết hạn mức YouTube (${reason}) — chạy lại sau khi hạn mức đặt lại (0h giờ Thái Bình Dương).`);
  }
  throw new Error(`${what}: HTTP ${res.status}${reason ? ` ${reason}` : ""} — ${message}`);
}

export class YoutubeClient {
  private token = "";
  private tokenUntil = 0;

  constructor(private readonly creds: YoutubeCreds) {}

  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.tokenUntil - 60_000) return this.token;
    const res = await fetch(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.creds.clientId,
        client_secret: this.creds.clientSecret,
        refresh_token: this.creds.refreshToken,
        grant_type: "refresh_token",
      }),
    });
    if (!res.ok) await apiError(res, "lấy access token (YT_REFRESH_TOKEN hết hạn / bị thu hồi → chạy lại --auth)");
    const j = (await res.json()) as { access_token: string; expires_in: number };
    this.token = j.access_token;
    this.tokenUntil = Date.now() + j.expires_in * 1000;
    return this.token;
  }

  private async json<T>(method: string, url: string, body: unknown, what: string): Promise<T> {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${await this.accessToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) await apiError(res, what);
    return (await res.json()) as T;
  }

  /** Đọc hết các trang (50 mục / trang, 1 đơn vị hạn mức / trang). */
  private async allPages<T>(url: string, what: string): Promise<T[]> {
    const out: T[] = [];
    let page = "";
    for (let i = 0; i < 200; i++) {
      const res = await fetch(`${url}&maxResults=50${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`, {
        headers: { Authorization: `Bearer ${await this.accessToken()}` },
      });
      if (!res.ok) await apiError(res, what);
      const j = (await res.json()) as { items?: T[]; nextPageToken?: string };
      out.push(...(j.items ?? []));
      if (!j.nextPageToken) break;
      page = j.nextPageToken;
    }
    return out;
  }

  /** Mọi danh sách phát của kênh — để dùng lại, không tạo trùng tên. */
  async listMyPlaylists(): Promise<{ id: string; title: string }[]> {
    const items = await this.allPages<{ id: string; snippet: { title: string } }>(`${API}/playlists?part=snippet&mine=true`, "đọc danh sách phát của kênh");
    return items.map((it) => ({ id: it.id, title: it.snippet.title }));
  }

  /** ID các video trong một danh sách phát — để không thêm 1 video vào danh sách 2 lần. */
  async listPlaylistVideoIds(playlistId: string): Promise<Set<string>> {
    const items = await this.allPages<{ snippet: { resourceId?: { videoId?: string } } }>(
      `${API}/playlistItems?part=snippet&playlistId=${encodeURIComponent(playlistId)}`,
      "đọc video trong danh sách phát",
    );
    return new Set(items.map((it) => it.snippet.resourceId?.videoId ?? "").filter(Boolean));
  }

  /** Mọi video đã upload của kênh (kể cả riêng tư / chưa công khai) — để không upload trùng tiêu đề. */
  async listMyUploads(): Promise<{ id: string; title: string }[]> {
    const res = await fetch(`${API}/channels?part=contentDetails&mine=true`, { headers: { Authorization: `Bearer ${await this.accessToken()}` } });
    if (!res.ok) await apiError(res, "đọc kênh");
    const j = (await res.json()) as { items?: { contentDetails?: { relatedPlaylists?: { uploads?: string } } }[] };
    const uploads = j.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!uploads) return [];
    const items = await this.allPages<{ snippet: { title: string; resourceId?: { videoId?: string } } }>(
      `${API}/playlistItems?part=snippet&playlistId=${encodeURIComponent(uploads)}`,
      "đọc video đã upload của kênh",
    );
    return items.flatMap((it) => (it.snippet.resourceId?.videoId ? [{ id: it.snippet.resourceId.videoId, title: it.snippet.title }] : []));
  }

  /** Kênh của tài khoản đã cấp quyền (để in ra cho chắc đúng kênh). */
  async channel(): Promise<{ id: string; title: string }> {
    const res = await fetch(`${API}/channels?part=snippet&mine=true`, { headers: { Authorization: `Bearer ${await this.accessToken()}` } });
    if (!res.ok) await apiError(res, "đọc kênh");
    const j = (await res.json()) as { items?: { id: string; snippet: { title: string } }[] };
    const c = j.items?.[0];
    if (!c) throw new Error("tài khoản đã cấp quyền chưa có kênh YouTube");
    return { id: c.id, title: c.snippet.title };
  }

  async createPlaylist(title: string, description: string, privacy: Privacy): Promise<string> {
    const j = await this.json<{ id: string }>(
      "POST",
      `${API}/playlists?part=snippet,status`,
      { snippet: { title, description }, status: { privacyStatus: privacy } },
      `tạo danh sách phát "${title}"`,
    );
    return j.id;
  }

  async addToPlaylist(playlistId: string, videoId: string): Promise<void> {
    await this.json(
      "POST",
      `${API}/playlistItems?part=snippet`,
      { snippet: { playlistId, resourceId: { kind: "youtube#video", videoId } } },
      `thêm video ${videoId} vào danh sách phát`,
    );
  }

  /**
   * Upload 1 file video (resumable, gửi 1 lần cả file). Trả về { id, privacyStatus } YouTube ghi nhận — dự án Google Cloud
   * chưa qua kiểm duyệt (audit) thì YouTube tự khoá video ở chế độ riêng tư dù gửi "public".
   */
  async uploadVideo(
    file: string,
    meta: { title: string; description: string; privacy: Privacy; tags?: string[] },
    onProgress?: (sent: number, total: number) => void,
  ): Promise<{ id: string; privacyStatus: string }> {
    const size = fs.statSync(file).size;
    const init = await fetch(UPLOAD_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await this.accessToken()}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Length": String(size),
        "X-Upload-Content-Type": "video/mp4",
      },
      body: JSON.stringify({
        snippet: { title: meta.title, description: meta.description, ...(meta.tags?.length ? { tags: meta.tags } : {}), categoryId: "1" },
        status: { privacyStatus: meta.privacy, selfDeclaredMadeForKids: false },
      }),
    });
    if (!init.ok) await apiError(init, `bắt đầu upload "${meta.title}"`);
    const location = init.headers.get("location");
    if (!location) throw new Error("YouTube không trả địa chỉ upload (Location)");
    const token = await this.accessToken();
    const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = https.request(location, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "video/mp4", "Content-Length": size },
      });
      req.on("response", (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf-8") }));
        res.on("error", reject);
      });
      req.on("error", reject);
      let sent = 0;
      const stream = fs.createReadStream(file);
      stream.on("data", (c) => {
        sent += c.length;
        onProgress?.(sent, size);
      });
      stream.on("error", reject);
      stream.pipe(req);
    });
    if (status < 200 || status >= 300) await apiError(new Response(body, { status }), `upload "${meta.title}"`);
    const j = JSON.parse(body) as { id: string; status?: { privacyStatus?: string } };
    return { id: j.id, privacyStatus: j.status?.privacyStatus ?? meta.privacy };
  }
}

/**
 * Lấy refresh token lần đầu (OAuth loopback): in link cấp quyền, đợi Google chuyển về http://127.0.0.1:<port>.
 * Chạy trên VPS: mở đường hầm từ máy có trình duyệt `ssh -L <port>:127.0.0.1:<port> <vps>` rồi mở link.
 */
export async function authorizeInteractive(clientId: string, clientSecret: string, port = 8765, log = console.log): Promise<string> {
  const redirect = `http://127.0.0.1:${port}`;
  const state = randomBytes(12).toString("hex");
  const url =
    "https://accounts.google.com/o/oauth2/v2/auth?" +
    new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: "code", scope: YT_SCOPE, access_type: "offline", prompt: "consent", state });
  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const q = new URL(req.url ?? "/", redirect).searchParams;
      if (!q.get("code") && !q.get("error")) {
        res.writeHead(404).end();
        return;
      }
      const ok = q.get("state") === state && q.get("code");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" }).end(ok ? "Đã cấp quyền — quay lại terminal." : `Lỗi: ${q.get("error") ?? "sai state"}`);
      server.close();
      if (ok) resolve(q.get("code")!);
      else reject(new Error(`cấp quyền lỗi: ${q.get("error") ?? "sai state"}`));
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => {
      log(`Mở link này trong trình duyệt, đăng nhập tài khoản sở hữu kênh YouTube rồi bấm Cho phép:\n\n${url}\n`);
      log(`(Đang đợi Google chuyển về ${redirect} — chạy trên VPS thì mở đường hầm: ssh -L ${port}:127.0.0.1:${port} <vps>)`);
    });
  });
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: "authorization_code" }),
  });
  if (!res.ok) await apiError(res, "đổi mã lấy token");
  const j = (await res.json()) as { refresh_token?: string };
  if (!j.refresh_token) throw new Error("Google không trả refresh_token — thu hồi quyền cũ của ứng dụng trong tài khoản Google rồi chạy lại --auth.");
  return j.refresh_token;
}
