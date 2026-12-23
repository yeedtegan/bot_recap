/**
 * Kho tài khoản Claude CLI RIÊNG của bot điều phối recap (không mượn kho của bot cũ generate_video).
 * Chuyển từ generate_video/src/claudeBroker/{broker,api}.ts + probeClaudeToken — CÙNG giao thức /dist/claude/* nên client
 * (src/claude/broker.ts) không đổi; đổi giao thức phải sửa cả 2 repo.
 *
 * - Token: CLAUDE_CLI_OAUTH_TOKENS trong .env của máy bot điều phối (tạo bằng `claude setup-token`), ĐỌC LẠI khi file .env
 *   đổi — thêm / bớt tài khoản không cần khởi động lại bot hay worker.
 * - Endpoint trên API của bot điều phối (cùng DIST_HOST:DIST_PORT, cùng DIST_TOKEN):
 *     POST /dist/claude/lease     {botId, lane, jobId}     → 200 LeaseGrant | 503 {error} (mọi tài khoản hết lượt) | 404 (kho trống)
 *     POST /dist/claude/renew     {leaseId}                → 200 {ok} | 404
 *     POST /dist/claude/release   {leaseId}                → 200 {ok}
 *     POST /dist/claude/exhausted {leaseId, reason, auth}  → 200 {ok}
 *     GET  /dist/claude/status                             → tài khoản + ai đang mượn (KHÔNG có token)
 * - Mỗi lượt Claude của worker / của chính bot MƯỢN 1 tài khoản (lease), báo "còn dùng" định kỳ (renew), xong thì trả (release);
 *   worker chết → lease hết hạn, tài khoản tự được thu hồi.
 * - Chọn tài khoản: ít lượt đang mượn nhất (các worker tự tách ra tài khoản khác nhau), rồi còn nhiều lượt nhất.
 * - Hạn mức dò MỘT lần cho mọi worker (header anthropic-ratelimit-unified-* của 1 lượt haiku 1 token); worker nào báo hết lượt /
 *   mất đăng nhập thì mọi worker cùng bỏ qua tài khoản đó tới giờ đặt lại.
 * - Tài khoản bị tổ chức TẮT quyền dùng Claude Code ("Your organization has disabled Claude subscription access for Claude Code")
 *   → LOẠI hẳn khỏi kho (không thử lại), ghi vào `disabledFile` (khởi động lại vẫn loại), báo nhóm Telegram xin tài khoản khác.
 *   Dùng lại token đó: xoá dòng của nó trong file rồi khởi động lại bot.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

export interface TokenUsage {
  /** HTTP status của lượt dò (0 = lỗi mạng). */
  status: number;
  /** Mức dùng cao nhất trong các giới hạn (0–1); null = không đọc được. */
  utilization: number | null;
  /** Bị chặn (hết lượt / mất đăng nhập). */
  blocked: boolean;
  /** Mất đăng nhập (401/403). */
  auth: boolean;
  /** Giờ đặt lại muộn nhất của các giới hạn đang chặn (ms), null = không rõ. */
  resetAt: number | null;
  /** Tổ chức đã tắt quyền dùng gói Claude cho Claude Code (đọc từ nội dung lỗi). */
  disabled?: boolean;
}

/** Lỗi "tổ chức đã tắt quyền dùng gói Claude (subscription) cho Claude Code" — tài khoản không dùng được nữa, cần tài khoản khác. */
export const SUBSCRIPTION_DISABLED_TEXT = /disabled Claude subscription access|subscription access (?:for Claude Code )?(?:has been |is )?disabled|tổ chức tắt quyền/i;

const LIMIT_KEYS = ["5h", "7d", "7d_opus", "7d_sonnet"] as const;

/** Dò hạn mức: POST /v1/messages tối thiểu (haiku, 1 token — gần như không tốn lượt), đọc header hạn mức. */
export async function probeClaudeToken(token: string): Promise<TokenUsage> {
  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 1,
        system: "You are Claude Code, Anthropic's official CLI for Claude.",
        messages: [{ role: "user", content: "hi" }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.text().catch(() => "");
    const h = res.headers;
    let utilization: number | null = null;
    let blocked = h.get("anthropic-ratelimit-unified-status") === "rejected" || res.status === 429;
    let resetAt: number | null = null;
    for (const key of LIMIT_KEYS) {
      const raw = h.get(`anthropic-ratelimit-unified-${key}-utilization`);
      const u = Number(raw);
      if (raw !== null && Number.isFinite(u)) utilization = Math.max(utilization ?? 0, u);
      const reset = Number(h.get(`anthropic-ratelimit-unified-${key}-reset`)) * 1000;
      if (h.get(`anthropic-ratelimit-unified-${key}-status`) === "rejected" || (raw !== null && Number.isFinite(u) && u >= 1)) {
        blocked = true;
        if (Number.isFinite(reset) && reset > 0) resetAt = Math.max(resetAt ?? 0, reset);
      }
    }
    if (blocked && resetAt === null) {
      const reset = Number(h.get("anthropic-ratelimit-unified-reset")) * 1000;
      if (Number.isFinite(reset) && reset > 0) resetAt = reset;
    }
    const auth = res.status === 401 || res.status === 403;
    const disabled = !res.ok && SUBSCRIPTION_DISABLED_TEXT.test(body);
    return { status: res.status, utilization, blocked: blocked || auth || disabled, auth, resetAt, ...(disabled ? { disabled } : {}) };
  } catch {
    return { status: 0, utilization: null, blocked: false, auth: false, resetAt: null };
  }
}

/** CLAUDE_CLI_OAUTH_TOKENS đọc lại từ .env khi file đổi (mtime/size); biến đặt từ ngoài (pm2 env / shell) được ưu tiên. */
let envCache: { mtimeMs: number; size: number; values: Record<string, string> } | null = null;
const bootValue = process.env.CLAUDE_CLI_OAUTH_TOKENS;
export function liveClaudeTokens(envFile = path.resolve(".env")): string[] {
  let raw = process.env.CLAUDE_CLI_OAUTH_TOKENS;
  try {
    const st = fs.statSync(envFile);
    if (!envCache || envCache.mtimeMs !== st.mtimeMs || envCache.size !== st.size) {
      envCache = { mtimeMs: st.mtimeMs, size: st.size, values: dotenv.parse(fs.readFileSync(envFile)) };
    }
    // Giá trị lúc khởi động trùng .env (dotenv nạp) → lấy bản mới trong file; khác → đặt từ ngoài, giữ nguyên.
    if (raw === undefined || raw === bootValue) raw = envCache.values.CLAUDE_CLI_OAUTH_TOKENS ?? raw;
  } catch {
    /* không có .env → dùng process.env */
  }
  return (raw ?? "").split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
}

export interface BrokerOptions {
  /** Danh sách token hiện tại (gọi lại mỗi lần cấp — thêm/bớt token có hiệu lực ngay). */
  tokens: () => string[];
  probe?: (token: string) => Promise<TokenUsage>;
  now?: () => number;
  /** Kết quả dò hạn mức dùng lại trong bao lâu (mặc định 5 phút). */
  usageTtlMs?: number;
  /** Hết lượt / mất đăng nhập không rõ giờ đặt lại → thử lại sau (mặc định 30 phút). */
  recheckMs?: number;
  /** Lease không renew quá thời gian này → thu hồi (mặc định 3 phút). */
  leaseTtlMs?: number;
  /** File ghi tài khoản bị loại (tổ chức tắt quyền Claude Code) — khởi động lại vẫn loại. Không đặt = chỉ trong bộ nhớ. */
  disabledFile?: string;
  /** Báo nhóm (Telegram) khi loại 1 tài khoản — xin tài khoản khác. */
  notify?: (text: string) => unknown;
  log?: (msg: string) => void;
}

interface DisabledEntry {
  reason: string;
  at: string;
}

interface Account {
  id: string;
  token: string;
  removed: boolean;
  usage?: TokenUsage;
  usageAt?: number;
  exhaustedUntil?: number;
  reason?: string;
  /** Bị loại vĩnh viễn (tổ chức tắt quyền Claude Code) — lý do. */
  disabled?: string;
}

interface Lease {
  id: string;
  account: Account;
  botId: string;
  lane: string;
  jobId: string;
  expiresAt: number;
}

export interface LeaseGrant {
  leaseId: string;
  accountId: string;
  label: string;
  token: string;
  ttlMs: number;
  /** Số tài khoản đang khai — client dùng làm số lần thử tối đa (×2). */
  accounts: number;
}

/** Mọi tài khoản đều hết lượt / mất đăng nhập (HTTP 503). */
export class BrokerExhaustedError extends Error {}

/** Id ổn định của token (không lộ token): 10 ký tự đầu sha256. */
export const accountIdOf = (token: string) => createHash("sha256").update(token).digest("hex").slice(0, 10);

export class ClaudeTokenBroker {
  private readonly accounts: Account[] = [];
  private readonly leases = new Map<string, Lease>();
  private readonly now: () => number;
  private readonly probe: (token: string) => Promise<TokenUsage>;
  private readonly ttl: number;
  private readonly recheck: number;
  readonly leaseTtlMs: number;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: BrokerOptions) {
    this.now = opts.now ?? Date.now;
    this.probe = opts.probe ?? probeClaudeToken;
    this.ttl = opts.usageTtlMs ?? 5 * 60_000;
    this.recheck = opts.recheckMs ?? 30 * 60_000;
    this.leaseTtlMs = opts.leaseTtlMs ?? 3 * 60_000;
    this.log = opts.log ?? ((m) => console.log(m));
    this.disabledIds = this.loadDisabled();
    this.sync();
  }

  /** id tài khoản → lý do bị loại (đọc từ disabledFile). */
  private readonly disabledIds: Record<string, DisabledEntry>;

  private loadDisabled(): Record<string, DisabledEntry> {
    if (!this.opts.disabledFile) return {};
    try {
      const v = JSON.parse(fs.readFileSync(this.opts.disabledFile, "utf-8")) as Record<string, DisabledEntry>;
      return v && typeof v === "object" ? v : {};
    } catch {
      return {};
    }
  }

  private saveDisabled(): void {
    const file = this.opts.disabledFile;
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(this.disabledIds, null, 2));
    } catch (err) {
      this.log(`[claude-broker] không ghi được ${file}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Loại tài khoản khỏi kho (tổ chức tắt quyền Claude Code) + báo nhóm xin tài khoản khác. */
  private disable(a: Account, reason: string): void {
    if (a.disabled) return;
    const label = this.label(a);
    a.disabled = reason.slice(0, 300);
    this.disabledIds[a.id] = { reason: a.disabled, at: new Date(this.now()).toISOString() };
    this.saveDisabled();
    const left = this.active().length;
    this.log(`[claude-broker] LOẠI ${label} (${a.id}) — tổ chức đã tắt quyền dùng Claude Code: ${a.disabled}. Còn ${left} tài khoản.`);
    try {
      void Promise.resolve(
        this.opts.notify?.(
          `⚠️ Tài khoản Claude ${label} (id ${a.id}) bị tổ chức TẮT quyền dùng Claude Code (Your organization has disabled Claude subscription access) — đã loại khỏi kho, còn ${left} tài khoản dùng được.\n` +
            "👉 Cần tài khoản Claude khác: trên máy có tài khoản mới chạy `claude setup-token`, thêm token vào CLAUDE_CLI_OAUTH_TOKENS trong .env máy bot điều phối (không cần khởi động lại), và xoá token cũ khỏi danh sách.",
        ),
      ).catch(() => {});
    } catch {
      /* báo lỗi không chặn kho */
    }
  }

  private label(a: Account): string {
    return `tài khoản ${this.accounts.indexOf(a) + 1}/${this.accounts.length}`;
  }

  /** Tài khoản đang khai trong .env và KHÔNG bị loại. */
  private active(): Account[] {
    return this.accounts.filter((a) => !a.removed && !a.disabled);
  }

  /** Token mới THÊM vào cuối, token bỏ khỏi .env đánh dấu removed, khai lại thì dùng lại (giữ trạng thái hết lượt). */
  sync(): void {
    const next = this.opts.tokens();
    const want = new Set(next);
    for (const t of next) {
      if (this.accounts.some((a) => a.token === t)) continue;
      const a: Account = { id: accountIdOf(t), token: t, removed: false };
      const off = this.disabledIds[a.id];
      if (off) a.disabled = off.reason;
      this.accounts.push(a);
      this.log(
        off
          ? `[claude-broker] ${this.label(a)} (${a.id}) đã bị loại từ ${off.at} (tổ chức tắt quyền Claude Code) — bỏ qua; dùng lại: xoá dòng "${a.id}" trong ${this.opts.disabledFile}, khởi động lại bot.`
          : `[claude-broker] thêm ${this.label(a)} (${a.id}).`,
      );
    }
    for (const a of this.accounts) {
      if (!want.has(a.token) && !a.removed) {
        a.removed = true;
        this.log(`[claude-broker] bỏ ${this.label(a)} (${a.id}) — token không còn trong .env.`);
      } else if (want.has(a.token) && a.removed) {
        a.removed = false;
        this.log(`[claude-broker] dùng lại ${this.label(a)} (${a.id}).`);
      }
    }
  }

  /** Thu hồi lease quá hạn (worker chết / mất mạng không trả). */
  expire(): string[] {
    const gone: string[] = [];
    for (const [id, l] of this.leases) {
      if (this.now() < l.expiresAt) continue;
      this.leases.delete(id);
      gone.push(id);
      this.log(`[claude-broker] thu hồi ${this.label(l.account)} của ${l.botId} (${l.jobId}) — quá hạn không báo.`);
    }
    return gone;
  }

  private usable(a: Account): boolean {
    return !a.removed && !a.disabled && (a.exhaustedUntil === undefined || this.now() >= a.exhaustedUntil);
  }

  private remaining(a: Account): number {
    const u = a.usage?.utilization;
    return u === null || u === undefined ? 0.5 : Math.max(0, 1 - u);
  }

  private mark(a: Account, until: number, reason: string): void {
    a.exhaustedUntil = until;
    a.reason = reason;
    this.log(`[claude-broker] ${this.label(a)}: ${reason} — bỏ qua tới ${new Date(until).toISOString()}.`);
  }

  private apply(a: Account, u: TokenUsage): void {
    a.usage = u;
    a.usageAt = this.now();
    if (u.disabled) return this.disable(a, `dò hạn mức HTTP ${u.status}`);
    if (u.blocked) this.mark(a, u.auth ? this.now() + this.recheck : (u.resetAt ?? this.now() + this.recheck), u.auth ? `mất đăng nhập (HTTP ${u.status})` : "hết lượt");
  }

  private holders(a: Account): number {
    let n = 0;
    for (const l of this.leases.values()) if (l.account === a) n++;
    return n;
  }

  async lease(botId: string, lane: string, jobId: string): Promise<LeaseGrant> {
    this.sync();
    this.expire();
    const stale = this.active().filter((a) => this.usable(a) && (a.usageAt === undefined || this.now() - a.usageAt >= this.ttl));
    await Promise.all(stale.map(async (a) => this.apply(a, await this.probe(a.token))));
    // Chọn đồng bộ sau khi dò xong → nhiều worker hỏi cùng lúc vẫn thấy lựa chọn của nhau.
    const candidates = this.active().filter((a) => this.usable(a));
    if (!candidates.length) {
      const all = this.active();
      const soonest = Math.min(...all.map((a) => a.exhaustedUntil ?? Infinity));
      const when = Number.isFinite(soonest) ? ` — sớm nhất dùng lại lúc ${new Date(soonest).toISOString()}` : "";
      const detail = all.map((a) => `${this.label(a)}: ${a.reason ?? "?"}`).join("; ");
      const off = this.accounts.filter((a) => !a.removed && a.disabled).length;
      const offText = off ? ` (${off} tài khoản bị loại vì tổ chức tắt quyền Claude Code — cần thêm tài khoản khác vào CLAUDE_CLI_OAUTH_TOKENS)` : "";
      throw new BrokerExhaustedError(
        all.length
          ? `Tất cả tài khoản Claude (${all.length} tài khoản, kho bot điều phối recap) đều đã hết hạn mức${when}${offText} — chi tiết: ${detail}.`
          : off
            ? `Mọi tài khoản Claude trong kho (${off}) đều bị loại vì tổ chức tắt quyền Claude Code — cần thêm tài khoản khác vào CLAUDE_CLI_OAUTH_TOKENS (.env máy bot điều phối).`
            : "Kho tài khoản Claude chưa có token nào (CLAUDE_CLI_OAUTH_TOKENS trong .env của máy bot điều phối).",
      );
    }
    const best = [...candidates].sort((x, y) => this.holders(x) - this.holders(y) || this.remaining(y) - this.remaining(x))[0];
    const lease: Lease = { id: randomUUID(), account: best, botId, lane, jobId, expiresAt: this.now() + this.leaseTtlMs };
    const shared = this.holders(best);
    this.leases.set(lease.id, lease);
    const pct = best.usage?.utilization;
    this.log(
      `[claude-broker] ${botId} (${jobId}) ← ${this.label(best)}${pct === null || pct === undefined ? "" : ` (đã dùng ${Math.round(pct * 100)}%)`}${shared ? `, dùng chung với ${shared} lượt khác` : ""}.`,
    );
    return { leaseId: lease.id, accountId: best.id, label: this.label(best), token: best.token, ttlMs: this.leaseTtlMs, accounts: this.active().length };
  }

  /** Số tài khoản đang khai (đọc lại .env, KỂ CẢ tài khoản bị loại — để worker nhận lỗi "cần tài khoản khác" thay vì lặng lẽ dùng
   *  tài khoản trên máy nó). 0 = kho chưa cấu hình. */
  accountCount(): number {
    this.sync();
    return this.accounts.filter((a) => !a.removed).length;
  }

  renew(leaseId: string): boolean {
    const l = this.leases.get(leaseId);
    if (!l) return false;
    l.expiresAt = this.now() + this.leaseTtlMs;
    return true;
  }

  release(leaseId: string): boolean {
    return this.leases.delete(leaseId);
  }

  /** Worker báo tài khoản của lease hết lượt / mất đăng nhập khi đang chạy → dò lại lấy giờ đặt lại, mọi worker cùng bỏ qua. */
  async exhausted(leaseId: string, reason: string, auth: boolean): Promise<boolean> {
    const l = this.leases.get(leaseId);
    if (!l) return false;
    const a = l.account;
    if (SUBSCRIPTION_DISABLED_TEXT.test(reason)) this.disable(a, `báo từ ${l.botId}: ${reason.slice(0, 200)}`);
    else if (auth) this.mark(a, this.now() + this.recheck, `mất đăng nhập (báo từ ${l.botId}): ${reason.slice(0, 200)}`);
    else {
      const u = await this.probe(a.token);
      a.usage = u;
      a.usageAt = this.now();
      this.mark(a, u.resetAt ?? this.now() + this.recheck, `hết lượt (báo từ ${l.botId}): ${reason.slice(0, 200)}`);
    }
    return true;
  }

  /** Trạng thái để theo dõi — KHÔNG có token. */
  status() {
    this.sync();
    this.expire();
    return {
      accounts: this.accounts.map((a) => ({
        label: this.label(a),
        id: a.id,
        removed: a.removed,
        disabled: a.disabled ?? null,
        usedPct: a.usage?.utilization === null || a.usage?.utilization === undefined ? null : Math.round(a.usage.utilization * 100),
        exhaustedUntil: a.exhaustedUntil && this.now() < a.exhaustedUntil ? new Date(a.exhaustedUntil).toISOString() : null,
        reason: a.exhaustedUntil && this.now() < a.exhaustedUntil ? (a.reason ?? null) : null,
        leases: [...this.leases.values()].filter((l) => l.account === a).map((l) => ({ bot: l.botId, lane: l.lane, job: l.jobId })),
      })),
    };
  }
}

export class BrokerApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const SAFE = /^[A-Za-z0-9_.:@-]{1,160}$/;
const field = (body: Record<string, unknown>, name: string): string => {
  const v = body[name];
  if (typeof v !== "string" || !SAFE.test(v)) throw new BrokerApiError(400, `${name} không hợp lệ`);
  return v;
};

/** Xử lý `<method> /dist/claude/<sub>` (đã qua xác thực DIST_TOKEN). */
export async function handleClaudeBrokerRoute(
  broker: ClaudeTokenBroker,
  method: string,
  sub: string,
  readBody: () => Promise<Record<string, unknown>>,
): Promise<{ status: number; body: unknown }> {
  if (method === "GET" && sub === "status") return { status: 200, body: broker.status() };
  if (method !== "POST") throw new BrokerApiError(404, "Không có endpoint này");
  const body = await readBody();
  switch (sub) {
    case "lease": {
      // Kho chưa có token → 404: client coi như kho không dùng được, dùng tài khoản trên máy nó (không dừng việc).
      if (broker.accountCount() === 0) throw new BrokerApiError(404, "kho tài khoản Claude của bot điều phối recap chưa có token (CLAUDE_CLI_OAUTH_TOKENS)");
      const lane = typeof body.lane === "string" && SAFE.test(body.lane) ? body.lane : "main";
      const jobId = typeof body.jobId === "string" ? body.jobId.slice(0, 160) : "?";
      try {
        return { status: 200, body: await broker.lease(field(body, "botId"), lane, jobId) };
      } catch (err) {
        if (err instanceof BrokerExhaustedError) return { status: 503, body: { error: err.message } };
        throw err;
      }
    }
    case "renew":
      return broker.renew(field(body, "leaseId")) ? { status: 200, body: { ok: true } } : { status: 404, body: { error: "lease không còn (đã hết hạn)" } };
    case "release":
      broker.release(field(body, "leaseId"));
      return { status: 200, body: { ok: true } };
    case "exhausted":
      await broker.exhausted(field(body, "leaseId"), typeof body.reason === "string" ? body.reason : "", body.auth === true);
      return { status: 200, body: { ok: true } };
    default:
      throw new BrokerApiError(404, "Không có endpoint này");
  }
}
