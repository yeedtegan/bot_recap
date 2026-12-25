/**
 * Gọi Claude Code CLI không giao diện (`claude -p`) — bản rút gọn từ generate_video/src/automation/claudeCli.ts, chỉ phần recap cần:
 *
 * - runClaude: 1 lượt chạy TÁCH khỏi bot (detached, vào/ra qua file trong <cwd>/.turns/) → restart bot không giết lượt đang chạy;
 *   chạy lại cùng turnId: lượt đã xong → đọc lại kết quả; còn chạy → đợi tiếp; chết dở → chạy lại.
 * - withClaudeCliAccount: chọn tài khoản cho 1 lần gọi —
 *     1. kho tài khoản của bot điều phối recap (claude/broker.ts): chính bot điều phối dùng kho trong process
 *        (claude/brokerServer.ts); worker mượn qua HTTP (CLAUDE_BROKER_URL — scripts/recap-worker.ts đặt = DIST_COORDINATOR_URL):
 *        mượn, báo "còn dùng" định kỳ, xong thì trả; hết lượt / mất đăng nhập → báo kho, mượn tài khoản khác, làm lại từ đầu;
 *     2. kho không với tới được → token trong .env (CLAUDE_CLI_OAUTH_TOKENS="tok1,tok2"), lần lượt từng token;
 *     3. không có token → tài khoản `claude` đăng nhập sẵn trên máy.
 * ANTHROPIC_API_KEY bị gỡ khỏi môi trường tiến trình con để luôn dùng gói claude.ai.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config";
import { findCliBin } from "./cliBin";
import { SUBSCRIPTION_DISABLED_TEXT } from "./brokerServer";
import { BrokerNoAccountError, BrokerUnavailableError, brokerConfig, getLocalClaudeBroker, localBrokerClient, remoteBrokerClient, type BrokerClient } from "./broker";

export class ClaudeCliError extends Error {}
/** Hết lượt dùng (5 giờ / tuần…) — hoặc mọi tài khoản trong kho đều hết. */
export class ClaudeCliLimitError extends ClaudeCliError {}
/** Mất đăng nhập / token hết hạn (xử lý như hết lượt: đổi tài khoản). */
export class ClaudeCliAuthError extends ClaudeCliLimitError {}
/** Tổ chức tắt quyền dùng gói Claude cho Claude Code — tài khoản không dùng được nữa (kho loại hẳn, đổi tài khoản khác). */
export class ClaudeCliDisabledError extends ClaudeCliAuthError {}

export interface CliResult {
  sessionId: string;
  text: string;
  costUsd?: number;
  durationMs?: number;
}

/** Tài khoản cho 1 lượt: token + nhãn log. undefined → tài khoản `claude` đăng nhập sẵn trên máy. */
export interface CliAccount {
  token: string;
  label: string;
}

/** Bộ công cụ của 1 lượt: `tools` = công cụ có mặt, `allowed` = được chạy không cần hỏi. */
export interface CliTools {
  tools: string;
  allowed: string;
}

// "You've hit your 5-hour limit · resets 11pm (UTC)", "hit your weekly limit", "Claude usage limit reached|<epoch>"...
const LIMIT_TEXT =
  /usage limit|rate limit|hit your (?:[\w-]+ )*limit|(?:\d+-hour|5h|daily|weekly|opus|session) limit|limit reached|limit will reset|resets? (?:at|in|on|\d)|out of (?:extra )?usage/i;
const AUTH_TEXT = /not logged in|please run \/login|invalid api key|oauth token (?:has )?(?:expired|revoked)|authentication[_ ](?:error|failed)|\b401\b/i;
// Chạy lại lượt chết dở: lượt đầu có thể đã tạo hội thoại ("already in use") hoặc chưa kịp tạo ("No conversation found").
const SESSION_MODE_ERROR = /already in use|no conversation found/i;

const label = (account: CliAccount | undefined) => account?.label ?? "tài khoản đăng nhập sẵn";

function turnPaths(cwd: string, turnId: string) {
  const dir = path.join(cwd, ".turns");
  const f = (ext: string) => path.join(dir, `${turnId}.${ext}`);
  return { dir, in: f("in"), out: f("out"), err: f("err"), code: f("code"), pid: f("pid") };
}
type TurnPaths = ReturnType<typeof turnPaths>;

/** Tiến trình còn sống (EPERM = còn sống nhưng không phải của mình). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Lượt Claude còn đang chạy trong `cwd` (file .turns/<lượt>.pid còn sống, chưa có .code) — vd lượt tách tiến trình chạy tiếp sau khi
 * restart worker. Trả danh sách mã lượt.
 */
export function liveTurns(cwd: string): string[] {
  const dir = path.join(cwd, ".turns");
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".pid"));
  } catch {
    return [];
  }
  return files
    .map((f) => f.slice(0, -4))
    .filter((id) => {
      const p = turnPaths(cwd, id);
      if (fs.existsSync(p.code)) return false;
      const ids = readPids(p.pid);
      return ids !== null && pidAlive(ids.pid);
    });
}

/** File .pid: "<pid subshell chạy claude> <nhóm tiến trình>". */
function readPids(file: string): { pid: number; pgid: number } | null {
  try {
    const [pid, pgid] = fs.readFileSync(file, "utf-8").trim().split(/\s+/).map(Number);
    return Number.isInteger(pid) && pid > 0 ? { pid, pgid: Number.isInteger(pgid) && pgid > 0 ? pgid : pid } : null;
  } catch {
    return null;
  }
}

/** Giết cả nhóm tiến trình của lượt (sh + claude): SIGTERM, 10 giây sau SIGKILL. */
function killTurn(file: string): void {
  const ids = readPids(file);
  if (!ids) return;
  const fire = (sig: NodeJS.Signals) => {
    try {
      process.kill(-ids.pgid, sig);
    } catch {
      try {
        process.kill(ids.pid, sig);
      } catch {
        /* đã chết */
      }
    }
  };
  fire("SIGTERM");
  setTimeout(() => fire("SIGKILL"), 10_000).unref();
}

async function waitTurn(p: TurnPaths, pid: number, deadline: number): Promise<"done" | "dead" | "timeout"> {
  for (;;) {
    if (fs.existsSync(p.code)) return "done";
    if (!pidAlive(pid)) return fs.existsSync(p.code) ? "done" : "dead";
    if (Date.now() > deadline) {
      killTurn(p.pid);
      return "timeout";
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Đọc kết quả 1 lượt đã xong: dòng JSON cuối của stdout (--output-format json) + stderr + mã thoát. */
export function parseTurnOutput(stdout: string, stderr: string, code: number, sessionId: string, account?: CliAccount): CliResult {
  let json: Record<string, unknown> | null = null;
  try {
    const line = stdout.trim().split("\n").reverse().find((l) => l.trim().startsWith("{"));
    json = line ? (JSON.parse(line) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  const text = typeof json?.result === "string" ? json.result : "";
  const errorText = `${text}\n${stderr}`.trim();
  if (!json || json.is_error === true || code !== 0) {
    const msg = (errorText || stdout).replace(/\s+/g, " ").slice(0, 500);
    if (SUBSCRIPTION_DISABLED_TEXT.test(errorText)) {
      throw new ClaudeCliDisabledError(`Claude (${label(account)}) bị tổ chức tắt quyền dùng Claude Code (disabled Claude subscription access) — cần tài khoản khác: ${msg}`);
    }
    if (LIMIT_TEXT.test(errorText)) throw new ClaudeCliLimitError(`Claude (${label(account)}) hết lượt: ${msg}`);
    if (AUTH_TEXT.test(errorText)) throw new ClaudeCliAuthError(`Claude (${label(account)}) mất đăng nhập — tạo token mới bằng \`claude setup-token\`: ${msg}`);
    throw new ClaudeCliError(`claude -p lỗi (mã ${code}): ${msg || "không có thông báo"}`);
  }
  return {
    sessionId: typeof json.session_id === "string" ? json.session_id : sessionId,
    text,
    costUsd: typeof json.total_cost_usd === "number" ? json.total_cost_usd : undefined,
    durationMs: typeof json.duration_ms === "number" ? json.duration_ms : undefined,
  };
}

function parseTurn(p: TurnPaths, sessionId: string, account?: CliAccount): CliResult {
  const read = (f: string) => {
    try {
      return fs.readFileSync(f, "utf-8");
    } catch {
      return "";
    }
  };
  return parseTurnOutput(read(p.out), read(p.err), Number(read(p.code).trim() || "1"), sessionId, account);
}

export interface RunClaudeOptions {
  cwd: string;
  /** Cố định theo vị trí lượt ("a1", "r1a2"…) — chạy lại cùng turnId thì dùng lại / đợi tiếp lượt cũ. */
  turnId: string;
  message: string;
  sessionId: string;
  resume: boolean;
  jobId: string;
  account?: CliAccount;
  /** 0 = không giới hạn. */
  timeoutMs: number;
  tools: CliTools;
  effort?: string;
  /** Biến env thêm cho lượt này (vd FB_/YT_COOKIES_FILE riêng của recap-worker). */
  env?: Record<string, string>;
}

/** Chạy 1 lượt `claude -p` (tin nhắn qua file → stdin). */
export async function runClaude(opts: RunClaudeOptions): Promise<CliResult> {
  const p = turnPaths(opts.cwd, opts.turnId);
  await fs.promises.mkdir(p.dir, { recursive: true });
  const finish = (state: "done" | "dead" | "timeout") => {
    if (state === "timeout") throw new ClaudeCliError(`claude -p quá ${Math.round(opts.timeoutMs / 60_000)} phút không xong (${opts.jobId}).`);
    return parseTurn(p, opts.sessionId, opts.account);
  };
  if (fs.existsSync(p.code)) {
    console.log(`[claude-cli] ${opts.jobId}: lượt ${opts.turnId} đã xong từ trước khi restart — dùng lại kết quả.`);
    return finish("done");
  }
  const old = readPids(p.pid);
  if (old && pidAlive(old.pid)) {
    const started = fs.statSync(p.pid).mtimeMs;
    console.log(`[claude-cli] ${opts.jobId}: lượt ${opts.turnId} vẫn đang chạy từ trước khi restart (pid ${old.pid}) — đợi tiếp.`);
    return finish(await waitTurn(p, old.pid, opts.timeoutMs > 0 ? started + opts.timeoutMs : Number.POSITIVE_INFINITY));
  }
  let resume = opts.resume || old !== null;
  if (old) console.warn(`[claude-cli] ${opts.jobId}: lượt ${opts.turnId} bị ngắt giữa chừng (pid ${old.pid} không còn) — gửi lại trong cùng hội thoại.`);
  for (let tries = 0; ; tries++) {
    try {
      return finish(await startTurn(p, { ...opts, resume }));
    } catch (err) {
      if (tries === 0 && err instanceof ClaudeCliError && !(err instanceof ClaudeCliLimitError) && SESSION_MODE_ERROR.test(err.message)) {
        resume = !resume;
        for (const f of [p.out, p.err, p.code, p.pid]) await fs.promises.rm(f, { force: true });
        continue;
      }
      throw err;
    }
  }
}

async function startTurn(p: TurnPaths, opts: RunClaudeOptions): Promise<"done" | "dead" | "timeout"> {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--model",
    config.claudeCliModel,
    "--effort",
    opts.effort ?? config.claudeCliEffort,
    opts.resume ? "--resume" : "--session-id",
    opts.sessionId,
    "--tools",
    opts.tools.tools,
    "--allowedTools",
    opts.tools.allowed,
    "--permission-mode",
    "acceptEdits",
    "--setting-sources",
    "project",
    "--strict-mcp-config",
  ];
  const bin = config.claudeCliBin || findCliBin("claude") || "claude";
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...opts.env,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(config.claudeCliMaxOutputTokens),
    CLAUDE_TURN_BIN: bin,
    CLAUDE_TURN_IN: p.in,
    CLAUDE_TURN_OUT: p.out,
    CLAUDE_TURN_ERR: p.err,
    CLAUDE_TURN_CODE: p.code,
    CLAUDE_TURN_PID: p.pid,
  };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  // Không để lộ token kho / token .env cho Claude (skill chạy Bash tuỳ ý).
  delete env.CLAUDE_BROKER_TOKEN;
  delete env.CLAUDE_CLI_OAUTH_TOKENS;
  delete env.DIST_TOKEN;
  delete env.BOT_TOKEN;
  if (opts.account?.token) env.CLAUDE_CODE_OAUTH_TOKEN = opts.account.token;
  for (const f of [p.out, p.err, p.code, p.pid]) await fs.promises.rm(f, { force: true });
  await fs.promises.writeFile(p.in, opts.message, "utf-8");
  // claude chạy trong subshell NỀN, sh ngoài thoát ngay → subshell mồ côi: pm2 restart / tsx watch không giết lượt đang chạy.
  // Mã thoát ghi qua file tạm rồi đổi tên → có file .code là lượt đã xong trọn.
  const script =
    '( "$CLAUDE_TURN_BIN" "$@" < "$CLAUDE_TURN_IN" > "$CLAUDE_TURN_OUT" 2> "$CLAUDE_TURN_ERR"; echo $? > "$CLAUDE_TURN_CODE.tmp"; mv "$CLAUDE_TURN_CODE.tmp" "$CLAUDE_TURN_CODE" ) </dev/null >/dev/null 2>&1 & echo "$! $$" > "$CLAUDE_TURN_PID"';
  const child = spawn("/bin/sh", ["-c", script, "claude-turn", ...args], { cwd: opts.cwd, env, stdio: "ignore", detached: true });
  await new Promise<void>((resolve, reject) => {
    child.once("exit", () => resolve());
    child.once("error", (err) => reject(new ClaudeCliError(`Không chạy được "${bin}" (cài: npm i -g @anthropic-ai/claude-code, hoặc đặt CLAUDE_CLI_BIN): ${err.message}`)));
  });
  const ids = readPids(p.pid);
  if (!ids) throw new ClaudeCliError(`Không khởi động được lượt claude -p (${opts.jobId}): thiếu file pid.`);
  return waitTurn(p, ids.pid, opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : Number.POSITIVE_INFINITY);
}

/** Token trong .env (CLAUDE_CLI_OAUTH_TOKENS, phân tách bằng dấu phẩy / xuống dòng). */
export function localTokens(env: NodeJS.ProcessEnv = process.env): string[] {
  return (env.CLAUDE_CLI_OAUTH_TOKENS ?? "").split(/[,\s]+/).map((t) => t.trim()).filter(Boolean);
}

/** Token .env hết lượt → bỏ qua tới mốc này (trong bộ nhớ). */
const localExhaustedUntil = new Map<string, number>();
const LOCAL_COOLDOWN_MS = 60 * 60_000;

/**
 * Chạy `run` với 1 tài khoản Claude (kho → token .env → đăng nhập sẵn). `run` ném ClaudeCliLimitError (hết lượt /
 * mất đăng nhập) → đổi tài khoản, gọi lại `run` từ đầu. Hết tài khoản → ClaudeCliLimitError.
 */
export async function withClaudeCliAccount<T>(jobId: string, run: (account: CliAccount | undefined) => Promise<T>): Promise<T> {
  // Bot điều phối recap: chỉ kho riêng trong process (không mượn kho bot cũ). Worker: kho qua HTTP (CLAUDE_BROKER_URL = bot điều
  // phối recap). Rồi token .env → đăng nhập sẵn.
  const cfg = brokerConfig();
  const broker = getLocalClaudeBroker() ? localBrokerClient() : cfg ? remoteBrokerClient(cfg) : null;
  if (broker) {
    try {
      return await runViaBroker(broker, jobId, run);
    } catch (err) {
      if (!(err instanceof BrokerUnavailableError)) throw err;
      console.warn(`[claude-cli] ${jobId}: ${err.message} — dùng tạm tài khoản trên máy.`);
    }
  }
  const tokens = localTokens();
  if (!tokens.length) return run(undefined);
  let lastErr: unknown = null;
  for (let i = 0; i < tokens.length; i++) {
    if ((localExhaustedUntil.get(tokens[i]) ?? 0) > Date.now()) continue;
    try {
      return await run({ token: tokens[i], label: `tài khoản ${i + 1}/${tokens.length} (.env)` });
    } catch (err) {
      if (!(err instanceof ClaudeCliLimitError)) throw err;
      lastErr = err;
      // Tổ chức tắt quyền → bỏ hẳn token này tới khi khởi động lại.
      localExhaustedUntil.set(tokens[i], err instanceof ClaudeCliDisabledError ? Number.POSITIVE_INFINITY : Date.now() + LOCAL_COOLDOWN_MS);
      console.warn(`[claude-cli] ${jobId}: ${err.message} — thử tài khoản kế.`);
    }
  }
  throw lastErr instanceof ClaudeCliLimitError ? lastErr : new ClaudeCliLimitError("Mọi tài khoản Claude trong CLAUDE_CLI_OAUTH_TOKENS đều đang hết lượt.");
}

async function runViaBroker<T>(broker: BrokerClient, jobId: string, run: (account: CliAccount) => Promise<T>): Promise<T> {
  let maxAttempts = 2;
  for (let attempt = 1; ; attempt++) {
    let lease;
    try {
      lease = await broker.lease(jobId);
    } catch (err) {
      if (err instanceof BrokerNoAccountError) throw new ClaudeCliLimitError(err.message);
      // Kho rớt sau khi đã thử ≥ 1 tài khoản → báo như hết lượt, không quay về token cục bộ giữa chừng.
      if (attempt > 1) throw new ClaudeCliLimitError(err instanceof Error ? err.message : String(err));
      throw err;
    }
    maxAttempts = Math.max(2, lease.accounts * 2);
    console.log(`[claude-cli] ${jobId}: kho tài khoản (${broker.botId}) cho mượn ${lease.label}.`);
    const heartbeat = setInterval(() => {
      broker
        .renew(lease.leaseId)
        .then((ok) => !ok && console.warn(`[claude-cli] ${jobId}: kho báo lease ${lease.label} đã hết hạn — vẫn chạy nốt lượt này.`))
        .catch(() => {});
    }, Math.max(10_000, Math.floor(lease.ttlMs / 3)));
    heartbeat.unref();
    try {
      return await run({ token: lease.token, label: `${lease.label} (kho)` });
    } catch (err) {
      if (!(err instanceof ClaudeCliLimitError) || attempt >= maxAttempts) throw err;
      await broker.exhausted(lease.leaseId, err.message, err instanceof ClaudeCliAuthError).catch(() => {});
      console.warn(`[claude-cli] ${jobId}: ${err.message} — đã báo kho, mượn tài khoản khác, làm lại từ đầu.`);
    } finally {
      clearInterval(heartbeat);
      await broker.release(lease.leaseId).catch(() => {});
    }
  }
}
