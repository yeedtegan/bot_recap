import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { ClaudeCliAuthError, ClaudeCliDisabledError, ClaudeCliError, ClaudeCliLimitError, parseTurnOutput, runClaude, withClaudeCliAccount, type CliAccount } from "./cli";
import { config } from "../config";

/** Test claude/cli.ts: bin `claude` giả (shell script), kho tài khoản giả (HTTP thật), mọi file trong thư mục tạm của os. */

test("parseTurnOutput: kết quả, hết lượt, mất đăng nhập, lỗi khác", () => {
  const ok = parseTurnOutput('warn\n{"result":"xong","session_id":"s1","total_cost_usd":1.5,"duration_ms":120000}\n', "", 0, "s0");
  assert.deepEqual(ok, { sessionId: "s1", text: "xong", costUsd: 1.5, durationMs: 120000 });
  assert.throws(() => parseTurnOutput('{"is_error":true,"result":"You\'ve hit your 5-hour limit · resets 11pm"}', "", 1, "s"), ClaudeCliLimitError);
  assert.throws(() => parseTurnOutput("", "Invalid API key · Please run /login", 1, "s"), ClaudeCliAuthError);
  // Tổ chức tắt quyền Claude Code → lỗi riêng (vẫn là lỗi đổi tài khoản), lời báo giữ nguyên văn để kho nhận ra.
  assert.throws(
    () => parseTurnOutput('{"is_error":true,"result":"Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access"}', "", 1, "s"),
    (e: unknown) => e instanceof ClaudeCliDisabledError && e instanceof ClaudeCliLimitError && /disabled Claude subscription access/.test((e as Error).message),
  );
  assert.throws(
    () => parseTurnOutput("", "boom", 2, "s"),
    (e: unknown) => e instanceof ClaudeCliError && !(e instanceof ClaudeCliLimitError),
  );
});

test("runClaude: chạy bin giả tách tiến trình, truyền token, gỡ bí mật khỏi env; chạy lại cùng turnId thì dùng lại kết quả", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "recap-cli-"));
  const bin = path.join(root, "claude");
  const calls = path.join(root, "calls.txt");
  // In token + biến bí mật còn sót (không được có) + tin nhắn nhận qua stdin.
  await fs.writeFile(
    bin,
    `#!/bin/sh\nmsg=$(cat)\necho call >> "${calls}"\nprintf '{"result":"tok=%s secret=%s msg=%s","session_id":"sid","total_cost_usd":0.5,"duration_ms":60000}\\n' "$CLAUDE_CODE_OAUTH_TOKEN" "$CLAUDE_BROKER_TOKEN$DIST_TOKEN$BOT_TOKEN" "$msg"\n`,
    { mode: 0o755 },
  );
  const prevBin = config.claudeCliBin;
  const prevEnv = { CLAUDE_BROKER_TOKEN: process.env.CLAUDE_BROKER_TOKEN, DIST_TOKEN: process.env.DIST_TOKEN };
  (config as { claudeCliBin: string }).claudeCliBin = bin;
  process.env.CLAUDE_BROKER_TOKEN = "broker-secret-1234567890";
  process.env.DIST_TOKEN = "dist-secret-1234567890";
  try {
    const opts = { cwd: root, turnId: "a1", message: "xin chao", sessionId: "s-1", resume: false, jobId: "job", account: { token: "TOK", label: "t" }, timeoutMs: 60_000, tools: { tools: "Bash", allowed: "Bash" } };
    const r = await runClaude(opts);
    assert.equal(r.text, "tok=TOK secret= msg=xin chao");
    assert.equal(r.costUsd, 0.5);
    const again = await runClaude(opts);
    assert.equal(again.text, r.text);
    assert.equal((await fs.readFile(calls, "utf-8")).trim().split("\n").length, 1, "lượt đã xong không gọi lại Claude");
  } finally {
    (config as { claudeCliBin: string }).claudeCliBin = prevBin;
    for (const [k, v] of Object.entries(prevEnv)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
});

test("withClaudeCliAccount: mượn kho chung, hết lượt → báo kho + mượn tài khoản khác; luôn trả lease", async () => {
  const log: string[] = [];
  let n = 0;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    assert.equal(req.headers.authorization, "Bearer broker-token-1234567890");
    const route = req.url!.replace("/dist/claude/", "");
    const json = body ? JSON.parse(body) : {};
    log.push(`${route}${json.leaseId ? `:${json.leaseId}` : ""}${route === "exhausted" ? `:${json.auth}` : ""}`);
    if (route === "lease") {
      n++;
      assert.equal(json.lane, "main");
      assert.equal(json.botId, "bot_recap-test");
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ leaseId: `L${n}`, accountId: `a${n}`, label: `tài khoản ${n}/2`, token: `T${n}`, ttlMs: 60_000, accounts: 2 }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const prev = { url: process.env.CLAUDE_BROKER_URL, token: process.env.CLAUDE_BROKER_TOKEN, id: process.env.CLAUDE_BROKER_BOT_ID };
  process.env.CLAUDE_BROKER_URL = `http://127.0.0.1:${port}`;
  process.env.CLAUDE_BROKER_TOKEN = "broker-token-1234567890";
  process.env.CLAUDE_BROKER_BOT_ID = "bot_recap-test";
  try {
    const used: (CliAccount | undefined)[] = [];
    const out = await withClaudeCliAccount("job-1", async (acc) => {
      used.push(acc);
      if (acc?.token === "T1") throw new ClaudeCliLimitError("hết lượt 5 giờ");
      return "ok";
    });
    assert.equal(out, "ok");
    assert.deepEqual(used.map((a) => a?.token), ["T1", "T2"]);
    assert.deepEqual(log, ["lease", "exhausted:L1:false", "release:L1", "lease", "release:L2"]);
  } finally {
    server.close();
    process.env.CLAUDE_BROKER_URL = prev.url ?? "";
    if (prev.token === undefined) delete process.env.CLAUDE_BROKER_TOKEN;
    else process.env.CLAUDE_BROKER_TOKEN = prev.token;
    if (prev.id === undefined) delete process.env.CLAUDE_BROKER_BOT_ID;
    else process.env.CLAUDE_BROKER_BOT_ID = prev.id;
  }
});

test("withClaudeCliAccount: kho không với tới → token .env lần lượt; không có token → tài khoản đăng nhập sẵn", async () => {
  const prev = { url: process.env.CLAUDE_BROKER_URL, token: process.env.CLAUDE_BROKER_TOKEN, tokens: process.env.CLAUDE_CLI_OAUTH_TOKENS };
  process.env.CLAUDE_BROKER_URL = "http://127.0.0.1:1"; // cổng đóng
  process.env.CLAUDE_BROKER_TOKEN = "broker-token-1234567890";
  process.env.CLAUDE_CLI_OAUTH_TOKENS = "E1,E2";
  try {
    const used: (string | undefined)[] = [];
    const out = await withClaudeCliAccount("job-2", async (acc) => {
      used.push(acc?.token);
      if (acc?.token === "E1") throw new ClaudeCliLimitError("hết lượt");
      return 7;
    });
    assert.equal(out, 7);
    assert.deepEqual(used, ["E1", "E2"]);
    process.env.CLAUDE_BROKER_URL = "";
    delete process.env.CLAUDE_CLI_OAUTH_TOKENS;
    assert.equal(await withClaudeCliAccount("job-3", async (acc) => (acc === undefined ? "local" : "x")), "local");
  } finally {
    process.env.CLAUDE_BROKER_URL = prev.url ?? "";
    for (const [k, v] of [["CLAUDE_BROKER_TOKEN", prev.token], ["CLAUDE_CLI_OAUTH_TOKENS", prev.tokens]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
