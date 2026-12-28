/**
 * API HTTP cho recap-worker — rút gọn từ generate_video/src/distributed/coordinatorApi.ts (cùng giao thức, chỉ phần recap cần).
 * Mọi request cần `Authorization: Bearer <DIST_TOKEN>`.
 *
 *   POST /dist/lease      {workerId, providers[], kinds?[]}                → 200 {task...} | 204 hết việc
 *   POST /dist/heartbeat  {workerId, info?, taskId?, leaseToken?}          → {ok, cancel, leaseUntil?}
 *   PUT  /dist/result/<taskId>/<entryId>  body = [JSON thông tin, X-Result-Info-Bytes byte] + file;
 *                                         header X-Worker-Id, X-Sha256 (của file), X-File-Ext, X-Result-Info-Bytes
 *   POST /dist/complete   {workerId, taskId}                               → {result}
 *   POST /dist/fail       {workerId, taskId, leaseToken, kind, error}
 *   GET  /dist/workers    → danh sách worker;  GET /dist/progress/<group> → tiến độ nhóm
 *   GET  /dist/recap?link=<link video gốc>  → link video recap tương ứng (200 | 404 chưa có trong sổ). Nhận cả DIST_TOKEN lẫn
 *                                         token chỉ-đọc RECAP_API_TOKEN (token này chỉ gọi được 2 endpoint tra link).
 *   POST /dist/recap/lookup {links: [link…]} (tối đa 500) → 200 {results: [{found, link, status, recapUrl…}…]} cùng thứ tự
 *   /dist/claude/{lease,renew,release,exhausted,status} → kho tài khoản Claude riêng (src/claude/brokerServer.ts)
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { once } from "node:events";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { DistTask, FailKind, TaskStore } from "./taskStore";
import { WorkerRegistry, type WorkerInfo } from "./workers";
import { BrokerApiError, handleClaudeBrokerRoute, type ClaudeTokenBroker } from "../claude/brokerServer";

export interface ResultMeta {
  workerId: string;
  sha256: string;
  bytes: number;
  ext: string;
  /** JSON tuỳ ý worker gửi kèm (tiêu đề video, chi phí…). */
  info: unknown;
}

export interface CoordinatorHooks {
  /** Nhận 1 file kết quả (đã kiểm sha256) — `tmpPath` là file tạm, API xoá sau đó. Ném lỗi → 422. */
  acceptResult(task: DistTask, entryId: string, tmpPath: string, meta: ResultMeta): Promise<void>;
  onComplete?(task: DistTask, workerId: string): void | Promise<void>;
  onFail?(task: DistTask, kind: FailKind, error: string): void | Promise<void>;
}

export interface CoordinatorApiOptions {
  store: TaskStore;
  hooks: CoordinatorHooks;
  /** Bí mật dùng chung với worker (≥ 16 ký tự). */
  token: string;
  /** Thư mục file tạm khi nhận kết quả. */
  uploadDir: string;
  workers?: WorkerRegistry;
  /** Mặc định 1 GB. */
  maxUploadBytes?: number;
  /** Kho tài khoản Claude riêng — không có → /dist/claude/* trả 404 (worker dùng tài khoản trên máy nó). */
  claudeBroker?: ClaudeTokenBroker;
  /** Tra link video gốc → video recap (GET /dist/recap). Không có → 404 (bot chưa bật recap theo sheet). */
  lookupRecap?: (link: string) => { found: boolean };
  /** Token CHỈ-ĐỌC (≥ 16 ký tự) cho hệ thống ngoài: chỉ gọi được GET /dist/recap. */
  readToken?: string;
}

const FAIL_KINDS: FailKind[] = ["transient", "stuck", "bad_output", "account_limit", "content_violation", "unavailable"];
/** json = dàn ý chuỗi short (outline.json — src/dist/shortCoordinator.ts). */
const RESULT_EXTS = new Set(["mp4", "webm", "mov", "mkv", "json"]);
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/;
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_RESULT_INFO_BYTES = 1024 * 1024;
const MAX_LOOKUP_LINKS = 500;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const safeId = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !SAFE_ID.test(value) || value.includes("..")) throw new HttpError(400, `${what} không hợp lệ`);
  return value;
};

function tokenMatches(header: string | undefined, expected: Buffer): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  return !!m && timingSafeEqual(createHash("sha256").update(m[1]).digest(), expected);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) throw new HttpError(413, "JSON quá lớn");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf-8") || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "JSON không hợp lệ");
  }
}

/** Nhận body vào file; `prefixBytes` byte đầu là JSON thông tin (không ghi vào file, không tính sha256). */
async function receiveFile(req: http.IncomingMessage, dest: string, maxBytes: number, prefixBytes: number): Promise<{ bytes: number; sha256: string; prefix: Buffer }> {
  const hash = createHash("sha256");
  const out = fs.createWriteStream(dest);
  let bytes = 0;
  const head: Buffer[] = [];
  let headLen = 0;
  try {
    for await (const raw of req as AsyncIterable<Buffer>) {
      let chunk = raw;
      if (headLen < prefixBytes) {
        const take = Math.min(prefixBytes - headLen, chunk.length);
        head.push(chunk.subarray(0, take));
        headLen += take;
        chunk = chunk.subarray(take);
        if (chunk.length === 0) continue;
      }
      bytes += chunk.length;
      if (bytes > maxBytes) throw new HttpError(413, `File vượt ${maxBytes} byte`);
      hash.update(chunk);
      if (!out.write(chunk)) await once(out, "drain");
    }
    if (headLen < prefixBytes) throw new HttpError(400, "Body ngắn hơn X-Result-Info-Bytes");
    await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
    return { bytes, sha256: hash.digest("hex"), prefix: Buffer.concat(head) };
  } catch (err) {
    if (!out.closed) {
      const closed = once(out, "close").catch(() => {});
      out.destroy();
      await closed;
    }
    await fs.promises.rm(dest, { force: true });
    throw err;
  }
}

function send(res: http.ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
}

const taskForWorker = (t: DistTask) => ({ taskId: t.taskId, kind: t.kind, group: t.group, provider: t.provider, payload: t.payload, attempts: t.attempts });

export function createCoordinatorHandler(opts: CoordinatorApiOptions): {
  handle: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  workers: WorkerRegistry;
} {
  if (typeof opts.token !== "string" || opts.token.length < 16) throw new Error("DIST_TOKEN phải dài ít nhất 16 ký tự");
  const expected = createHash("sha256").update(opts.token).digest();
  if (opts.readToken !== undefined && opts.readToken.length < 16) throw new Error("RECAP_API_TOKEN phải dài ít nhất 16 ký tự");
  const expectedRead = opts.readToken ? createHash("sha256").update(opts.readToken).digest() : null;
  const { store, hooks } = opts;
  const workers = opts.workers ?? new WorkerRegistry();
  const maxUpload = opts.maxUploadBytes ?? 1024 * 1024 * 1024;

  /** Lần cảnh báo trùng workerId gần nhất (mỗi workerId tối đa 1 lần / 10 phút trong log). */
  const dupWarnedAt = new Map<string, number>();
  /**
   * Tiến trình gửi `instance` → ghi nhận; là bản TRÙNG workerId (tiến trình khác cùng tên còn sống, đến trước) → trả nội dung lỗi
   * 409 (`error: "duplicate_worker"`), không thì null. Không gửi instance (worker cũ) → null.
   */
  const claim = (workerId: string, body: Record<string, unknown>): { error: string; message: string; holderHost?: string } | null => {
    if (typeof body.instance !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(body.instance)) return null;
    const host = typeof body.host === "string" ? body.host : undefined;
    const c = workers.claimInstance(workerId, body.instance, host, body.bye === true);
    if (c.ok) return null;
    const message = `workerId "${workerId}" đang được 1 tiến trình khác dùng (máy ${c.holder?.host ?? "?"}) — tiến trình này (máy ${host ?? "?"}) không nhận việc. Đổi RECAP_WORKER_ID cho 1 trong 2.`;
    const last = dupWarnedAt.get(workerId) ?? 0;
    if (Date.now() - last > 10 * 60_000) {
      dupWarnedAt.set(workerId, Date.now());
      console.warn(`[dist] ⚠️ ${message}`);
    }
    return { error: "duplicate_worker", message, ...(c.holder?.host ? { holderHost: c.holder.host } : {}) };
  };

  const routes = async (req: http.IncomingMessage, res: http.ServerResponse, parts: string[], query: URLSearchParams): Promise<void> => {
    const route = `${req.method} ${parts[0] ?? ""}`;

    if (route === "GET recap" && parts.length === 1) {
      if (!opts.lookupRecap) throw new HttpError(404, "Bot chưa bật recap theo Google Sheet");
      const link = (query.get("link") ?? "").trim();
      if (!/^https?:\/\/\S+$/i.test(link) || link.length > 2000) throw new HttpError(400, "Thiếu hoặc sai tham số link (link video gốc, http/https)");
      const r = opts.lookupRecap(link);
      return send(res, r.found ? 200 : 404, r);
    }

    if (route === "POST recap" && parts.length === 2 && parts[1] === "lookup") {
      if (!opts.lookupRecap) throw new HttpError(404, "Bot chưa bật recap theo Google Sheet");
      const links = (await readJson(req)).links;
      if (!Array.isArray(links) || links.length === 0) throw new HttpError(400, "Thiếu links (mảng link video gốc)");
      if (links.length > MAX_LOOKUP_LINKS) throw new HttpError(400, `Tối đa ${MAX_LOOKUP_LINKS} link mỗi lần`);
      const results = links.map((l) => {
        const link = typeof l === "string" ? l.trim() : "";
        // Link sai không làm hỏng cả lô: trả mục lỗi riêng.
        if (!/^https?:\/\/\S+$/i.test(link) || link.length > 2000) return { found: false, link: typeof l === "string" ? l : String(l), error: "link không hợp lệ" };
        return opts.lookupRecap!(link);
      });
      return send(res, 200, { results });
    }

    if (route === "POST lease") {
      const body = await readJson(req);
      const workerId = safeId(body.workerId, "workerId");
      const providers = Array.isArray(body.providers) ? body.providers.filter((p): p is string => typeof p === "string") : [];
      const kinds = Array.isArray(body.kinds) ? body.kinds.filter((k): k is string => typeof k === "string") : undefined;
      if (!providers.length) throw new HttpError(400, "Thiếu providers");
      if (!workers.canLease(workerId)) throw new HttpError(409, "Worker đang stale/offline — gửi heartbeat trước");
      const dup = claim(workerId, body);
      if (dup) return send(res, 409, dup);
      workers.beat(workerId, workers.get(workerId) ?? {});
      const lease = await store.lease(workerId, providers, kinds);
      if (!lease) return send(res, 204);
      console.log(
        `[dist] worker ${workerId} ${lease.resumed ? "làm tiếp việc dở" : "nhận"} ${lease.task.kind} ${lease.task.taskId} (lần ${lease.task.attempts + 1}/${lease.task.maxAttempts})`,
      );
      return send(res, 200, { ...taskForWorker(lease.task), leaseToken: lease.leaseToken, leaseUntil: lease.leaseUntil, ...(lease.resumed ? { resumed: true } : {}) });
    }

    if (route === "POST heartbeat") {
      const body = await readJson(req);
      const workerId = safeId(body.workerId, "workerId");
      const dup = claim(workerId, body);
      // Bản trùng workerId: không ghi đè thông tin của tiến trình đang giữ tên (trạng thái hiển thị khỏi nhảy qua lại).
      if (!dup) workers.beat(workerId, (body.info && typeof body.info === "object" ? body.info : {}) as WorkerInfo);
      if (body.taskId === undefined) return send(res, 200, { ok: true, cancel: false, ...(dup ? { duplicate: dup } : {}) });
      const taskId = safeId(body.taskId, "taskId");
      return send(res, 200, await store.heartbeat(taskId, typeof body.leaseToken === "string" ? body.leaseToken : ""));
    }

    if (route === "PUT result" && parts.length === 3) {
      const taskId = safeId(parts[1], "taskId");
      const entryId = safeId(parts[2], "entryId");
      const workerId = safeId(req.headers["x-worker-id"], "X-Worker-Id");
      const ext = String(req.headers["x-file-ext"] ?? "").toLowerCase().replace(/^\./, "");
      if (!RESULT_EXTS.has(ext)) throw new HttpError(400, "X-File-Ext không hợp lệ");
      const claimed = String(req.headers["x-sha256"] ?? "").toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(claimed)) throw new HttpError(400, "Thiếu X-Sha256");
      const infoBytesHeader = req.headers["x-result-info-bytes"];
      const infoBytes = infoBytesHeader === undefined ? 0 : Number(infoBytesHeader);
      if (!Number.isInteger(infoBytes) || infoBytes < 0 || infoBytes > MAX_RESULT_INFO_BYTES) {
        throw new HttpError(400, `X-Result-Info-Bytes không hợp lệ (0–${MAX_RESULT_INFO_BYTES})`);
      }
      // Nhận cả kết quả muộn (lease cũ) — chỉ từ chối khi việc đã xong / đã huỷ.
      const task = store.get(taskId);
      if (!task) throw new HttpError(404, "Không có việc này");
      if (task.status === "done" || task.status === "cancelled") throw new HttpError(409, `Việc đã ${task.status}`);
      await fs.promises.mkdir(opts.uploadDir, { recursive: true });
      const tmp = path.join(opts.uploadDir, `${taskId}__${entryId}__${randomUUID()}.${ext}`);
      try {
        const got = await receiveFile(req, tmp, maxUpload, infoBytes);
        if (got.sha256 !== claimed) throw new HttpError(400, "sha256 không khớp (file hỏng khi gửi)");
        let info: unknown = null;
        if (infoBytes > 0) {
          try {
            info = JSON.parse(got.prefix.toString("utf-8"));
          } catch {
            throw new HttpError(400, "Thông tin kết quả (X-Result-Info-Bytes) không phải JSON");
          }
        }
        try {
          await hooks.acceptResult(task, entryId, tmp, { workerId, sha256: got.sha256, bytes: got.bytes, ext, info });
        } catch (err) {
          throw new HttpError(422, `Kết quả không đạt: ${err instanceof Error ? err.message : String(err)}`);
        }
        return send(res, 200, { ok: true, bytes: got.bytes });
      } finally {
        await fs.promises.rm(tmp, { force: true });
      }
    }

    if (route === "POST complete") {
      const body = await readJson(req);
      const workerId = safeId(body.workerId, "workerId");
      const taskId = safeId(body.taskId, "taskId");
      const result = await store.complete(taskId, workerId);
      if (result === "accepted") {
        const task = store.get(taskId)!;
        console.log(`[dist] worker ${workerId} xong ${task.kind} ${taskId}`);
        await hooks.onComplete?.(task, workerId);
      }
      return send(res, result === "unknown" ? 404 : 200, { result });
    }

    if (route === "POST fail") {
      const body = await readJson(req);
      const workerId = safeId(body.workerId, "workerId");
      const taskId = safeId(body.taskId, "taskId");
      const kind = body.kind as FailKind;
      if (!FAIL_KINDS.includes(kind)) throw new HttpError(400, "kind không hợp lệ");
      const error = typeof body.error === "string" ? body.error.slice(0, 2000) : "";
      const accepted = await store.fail(taskId, typeof body.leaseToken === "string" ? body.leaseToken : "", kind, error);
      if (accepted) {
        const task = store.get(taskId)!;
        console.warn(`[dist] worker ${workerId} lỗi ${task.kind} ${taskId} (${kind}): ${error.split("\n")[0].slice(0, 300)}`);
        await hooks.onFail?.(task, kind, error);
      }
      return send(res, 200, { accepted });
    }

    if (parts[0] === "claude" && parts.length === 2) {
      if (!opts.claudeBroker) throw new HttpError(404, "Bot điều phối chưa bật kho tài khoản Claude");
      try {
        const out = await handleClaudeBrokerRoute(opts.claudeBroker, req.method ?? "", parts[1], () => readJson(req));
        return send(res, out.status, out.body);
      } catch (err) {
        if (err instanceof BrokerApiError) throw new HttpError(err.status, err.message);
        throw err;
      }
    }

    if (route === "GET workers") return send(res, 200, { workers: workers.list() });
    if (route === "GET progress" && parts.length === 2) return send(res, 200, store.progress(parts[1]));
    throw new HttpError(404, "Không có endpoint này");
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (parts[0] !== "dist") throw new HttpError(404, "Không có endpoint này");
      if (!tokenMatches(req.headers.authorization, expected)) {
        // Token chỉ-đọc: chỉ tra link recap.
        const readOnly =
          expectedRead &&
          parts[1] === "recap" &&
          ((req.method === "GET" && parts.length === 2) || (req.method === "POST" && parts.length === 3 && parts[2] === "lookup"));
        if (!readOnly || !tokenMatches(req.headers.authorization, expectedRead)) throw new HttpError(401, "Sai hoặc thiếu token");
      }
      await routes(req, res, parts.slice(1), url.searchParams);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error("[dist] lỗi API:", err);
      if (!res.headersSent) {
        if (!req.readableEnded) res.setHeader("Connection", "close");
        send(res, status, { error: err instanceof Error ? err.message : String(err) });
      } else res.destroy();
    }
  };

  return { handle, workers };
}

/** Mở server API + thu hồi lease quá hạn định kỳ. */
export async function startCoordinatorServer(
  opts: CoordinatorApiOptions & { port: number; host: string; expireEveryMs?: number },
): Promise<{ server: http.Server; workers: WorkerRegistry; port: number; close: () => Promise<void> }> {
  const { handle, workers } = createCoordinatorHandler(opts);
  const server = http.createServer((req, res) => void handle(req, res));
  server.requestTimeout = 0; // upload video qua mạng chậm
  const timer = setInterval(() => {
    opts.store.expireLeases().catch((err) => console.error("[dist] thu hồi lease lỗi:", err));
  }, opts.expireEveryMs ?? 30_000);
  timer.unref();
  server.listen(opts.port, opts.host);
  await once(server, "listening");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : opts.port;
  return {
    server,
    workers,
    port,
    close: async () => {
      clearInterval(timer);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
