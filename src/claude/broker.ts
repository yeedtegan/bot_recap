/**
 * Mượn tài khoản Claude từ một KHO (endpoint /dist/claude/*): kho RIÊNG của bot điều phối recap (src/claude/brokerServer.ts —
 * recap-worker mặc định dùng kho này) hoặc kho chung của bot cũ generate_video. Cùng giao thức:
 *   POST /dist/claude/lease     {botId, lane, jobId}     → 200 {leaseId, label, token, ttlMs, accounts} | 503 mọi tài khoản hết lượt
 *   POST /dist/claude/renew     {leaseId}                → 200 | 404
 *   POST /dist/claude/release   {leaseId}
 *   POST /dist/claude/exhausted {leaseId, reason, auth}  — báo tài khoản hết lượt / mất đăng nhập (mọi bot cùng bỏ qua)
 *   GET  /dist/claude/status
 * Bật bằng CLAUDE_BROKER_URL + CLAUDE_BROKER_TOKEN (URL + DIST_TOKEN của bot điều phối có kho).
 * Chính bot điều phối recap: dùng kho trong process (setLocalClaudeBroker), không qua HTTP.
 * URL phải HTTPS, hoặc HTTP trong mạng riêng / Tailscale (token Claude đi trong phản hồi).
 */
import os from "node:os";
import path from "node:path";
import { BrokerExhaustedError, type ClaudeTokenBroker } from "./brokerServer";

export interface BrokerConfig {
  url: string;
  token: string;
  botId: string;
}

export interface LeaseGrant {
  leaseId: string;
  accountId: string;
  label: string;
  token: string;
  ttlMs: number;
  /** Số tài khoản trong kho — dùng làm số lần thử tối đa (×2). */
  accounts: number;
}

/** Kho không với tới được / trả lỗi lạ → dùng tạm token trong .env (CLAUDE_CLI_OAUTH_TOKENS) hoặc tài khoản đăng nhập sẵn. */
export class BrokerUnavailableError extends Error {}
/** Kho báo mọi tài khoản đều hết lượt (HTTP 503). */
export class BrokerNoAccountError extends Error {}

export function isPrivateHost(host: string): boolean {
  if (["localhost", "127.0.0.1", "[::1]"].includes(host) || host.endsWith(".ts.net")) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

const warned = new Set<string>();
const warnOnce = (msg: string) => {
  if (!warned.has(msg)) {
    warned.add(msg);
    console.warn(msg);
  }
};

/** Cấu hình kho (null = không dùng kho). Đọc env mỗi lần gọi. */
export function brokerConfig(env: NodeJS.ProcessEnv = process.env): BrokerConfig | null {
  const raw = (env.CLAUDE_BROKER_URL ?? "").trim().replace(/\/+$/, "");
  if (!raw) return null;
  const token = (env.CLAUDE_BROKER_TOKEN ?? "").trim();
  if (token.length < 16) {
    warnOnce("[claude-broker] Có CLAUDE_BROKER_URL nhưng thiếu CLAUDE_BROKER_TOKEN (≥16 ký tự) — dùng tài khoản trên máy.");
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    warnOnce("[claude-broker] CLAUDE_BROKER_URL không hợp lệ — dùng tài khoản trên máy.");
    return null;
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isPrivateHost(url.hostname))) {
    warnOnce("[claude-broker] CLAUDE_BROKER_URL phải HTTPS hoặc HTTP trong mạng riêng/Tailscale — dùng tài khoản trên máy.");
    return null;
  }
  const botId = (env.CLAUDE_BROKER_BOT_ID?.trim() || `${os.hostname()}-${path.basename(process.cwd())}`)
    .replace(/[^A-Za-z0-9_.:@-]/g, "-")
    .slice(0, 120);
  return { url: raw, token, botId };
}

async function call(cfg: BrokerConfig, method: string, route: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(`${cfg.url}/dist/claude/${route}`, {
      method,
      headers: { Authorization: `Bearer ${cfg.token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    throw new BrokerUnavailableError(`không kết nối được kho tài khoản ${cfg.url}: ${err instanceof Error ? err.message : err}`);
  }
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, json };
}

export async function brokerLease(cfg: BrokerConfig, jobId: string): Promise<LeaseGrant> {
  // Làn "main" (như remake/ChatAI của bot cũ) — làn "analyze" để dành cho phân tích phim gốc.
  const { status, json } = await call(cfg, "POST", "lease", { botId: cfg.botId, lane: "main", jobId: jobId.slice(0, 160) });
  if (status === 503) throw new BrokerNoAccountError(String(json.error ?? "kho báo mọi tài khoản đều hết lượt"));
  if (status !== 200 || typeof json.token !== "string" || typeof json.leaseId !== "string") {
    throw new BrokerUnavailableError(`kho tài khoản trả HTTP ${status}: ${String(json.error ?? "phản hồi lạ")}`);
  }
  return json as unknown as LeaseGrant;
}

export async function brokerRenew(cfg: BrokerConfig, leaseId: string): Promise<boolean> {
  return (await call(cfg, "POST", "renew", { leaseId })).status === 200;
}

export async function brokerRelease(cfg: BrokerConfig, leaseId: string): Promise<void> {
  await call(cfg, "POST", "release", { leaseId });
}

export async function brokerExhausted(cfg: BrokerConfig, leaseId: string, reason: string, auth: boolean): Promise<void> {
  await call(cfg, "POST", "exhausted", { leaseId, reason: reason.slice(0, 500), auth });
}

/** Trạng thái kho (không có token) — cho nút trạng thái. */
export async function brokerStatus(cfg: BrokerConfig): Promise<unknown> {
  const { status, json } = await call(cfg, "GET", "status");
  if (status !== 200) throw new BrokerUnavailableError(`kho tài khoản trả HTTP ${status}: ${String(json.error ?? "")}`);
  return json;
}

/** Cách mượn / trả tài khoản (qua HTTP hoặc kho trong process) — cli.ts chỉ dùng giao diện này. */
export interface BrokerClient {
  botId: string;
  lease: (jobId: string) => Promise<LeaseGrant>;
  renew: (leaseId: string) => Promise<boolean>;
  release: (leaseId: string) => Promise<void>;
  exhausted: (leaseId: string, reason: string, auth: boolean) => Promise<void>;
}

export function remoteBrokerClient(cfg: BrokerConfig): BrokerClient {
  return {
    botId: cfg.botId,
    lease: (jobId) => brokerLease(cfg, jobId),
    renew: (id) => brokerRenew(cfg, id),
    release: (id) => brokerRelease(cfg, id),
    exhausted: (id, reason, auth) => brokerExhausted(cfg, id, reason, auth),
  };
}

let localBroker: ClaudeTokenBroker | null = null;
/** Bot điều phối đăng ký kho riêng của nó → các lượt Claude của chính bot mượn trực tiếp. */
export function setLocalClaudeBroker(broker: ClaudeTokenBroker | null): void {
  localBroker = broker;
}
export function getLocalClaudeBroker(): ClaudeTokenBroker | null {
  return localBroker;
}

/** Kho trong process (null = chưa có, hoặc kho chưa có token → dùng CLAUDE_BROKER_URL / tài khoản trên máy). */
export function localBrokerClient(): BrokerClient | null {
  const b = localBroker;
  if (!b || b.accountCount() === 0) return null;
  const botId = `${os.hostname()}-bot_recap`;
  return {
    botId,
    lease: async (jobId) => {
      try {
        return await b.lease(botId, "main", jobId.slice(0, 160));
      } catch (err) {
        if (err instanceof BrokerExhaustedError) throw new BrokerNoAccountError(err.message);
        throw err;
      }
    },
    renew: async (id) => b.renew(id),
    release: async (id) => {
      b.release(id);
    },
    exhausted: async (id, reason, auth) => {
      await b.exhausted(id, reason, auth);
    },
  };
}
