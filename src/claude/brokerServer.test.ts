import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BrokerExhaustedError, ClaudeTokenBroker, liveClaudeTokens, type TokenUsage } from "./brokerServer";
import { BrokerNoAccountError, BrokerUnavailableError, brokerExhausted, brokerLease, brokerRelease, brokerRenew, brokerStatus } from "./broker";
import { startCoordinatorServer } from "../dist/api";
import { TaskStore } from "../dist/taskStore";

const u = (utilization: number | null, extra: Partial<TokenUsage> = {}): TokenUsage => ({ status: 200, utilization, blocked: false, auth: false, resetAt: null, ...extra });

function make(usage: Record<string, TokenUsage>, tokens = Object.keys(usage)) {
  const clock = { t: 1_000_000 };
  const state = { tokens };
  const broker = new ClaudeTokenBroker({
    tokens: () => state.tokens,
    probe: async (tok) => usage[tok],
    now: () => clock.t,
    usageTtlMs: 60_000,
    recheckMs: 30 * 60_000,
    leaseTtlMs: 120_000,
    log: () => {},
  });
  return { broker, clock, state };
}

test("chia tài khoản: worker khác nhau lấy tài khoản rảnh, còn nhiều lượt nhất; hết rảnh thì dùng chung", async () => {
  const { broker } = make({ t1: u(0.1), t2: u(0.5), t3: u(0.3) });
  const a = await broker.lease("vps2-recap", "main", "j1");
  assert.equal(a.token, "t1");
  assert.equal(a.label, "tài khoản 1/3");
  assert.equal((await broker.lease("vps3-recap", "main", "j2")).token, "t3");
  assert.equal((await broker.lease("vps4-recap", "main", "j3")).token, "t2");
  assert.equal((await broker.lease("vps5-recap", "main", "j4")).token, "t1"); // hết rảnh → ít người nhất, còn nhiều lượt nhất
  broker.release(a.leaseId);
  const st = broker.status();
  assert.equal(st.accounts[0].leases.length, 1);
  assert.ok(!JSON.stringify(st).includes('"t1"'), "status không lộ token");
});

test("hết lượt báo từ 1 worker → mọi worker bỏ qua tới giờ đặt lại; hết sạch → BrokerExhaustedError; lease quá hạn bị thu hồi", async () => {
  const usage = { t1: u(0.1), t2: u(0.2) };
  const { broker, clock } = make(usage);
  const a = await broker.lease("w1", "main", "j");
  usage.t1 = u(1, { blocked: true, resetAt: clock.t + 3_600_000 });
  await broker.exhausted(a.leaseId, "hit your limit", false);
  broker.release(a.leaseId);
  const b = await broker.lease("w2", "main", "j");
  assert.equal(b.token, "t2");
  await broker.exhausted(b.leaseId, "Not logged in", true);
  await assert.rejects(broker.lease("w3", "main", "j"), BrokerExhaustedError);
  // Tới giờ đặt lại → dùng lại t1.
  clock.t += 3_600_001;
  usage.t1 = u(0);
  assert.equal((await broker.lease("w3", "main", "j")).token, "t1");
  // Lease của w2 (không renew suốt 1 giờ) đã bị thu hồi khi w3 mượn; lease của w3 không renew → thu hồi.
  assert.equal(broker.status().accounts.flatMap((a) => a.leases).length, 1);
  clock.t += 120_001;
  assert.equal(broker.expire().length, 1);
});

test("thêm / bớt token trong .env có hiệu lực ngay; liveClaudeTokens đọc lại file khi đổi", async () => {
  const { broker, state } = make({ t1: u(0.1), t2: u(0.1) }, ["t1"]);
  assert.equal(broker.accountCount(), 1);
  state.tokens = ["t1", "t2"];
  assert.equal(broker.accountCount(), 2);
  state.tokens = ["t2"];
  assert.equal(broker.accountCount(), 1);
  assert.equal((await broker.lease("w", "main", "j")).token, "t2");

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "broker-env-"));
  const env = path.join(dir, ".env");
  const saved = process.env.CLAUDE_CLI_OAUTH_TOKENS;
  delete process.env.CLAUDE_CLI_OAUTH_TOKENS;
  try {
    await fs.writeFile(env, "CLAUDE_CLI_OAUTH_TOKENS=a1,b2\n");
    assert.deepEqual(liveClaudeTokens(env), ["a1", "b2"]);
    await fs.writeFile(env, "CLAUDE_CLI_OAUTH_TOKENS=a1, b2 ,c33\n");
    assert.deepEqual(liveClaudeTokens(env), ["a1", "b2", "c33"]);
  } finally {
    if (saved !== undefined) process.env.CLAUDE_CLI_OAUTH_TOKENS = saved;
  }
});

test("HTTP /dist/claude/*: worker mượn / renew / báo hết lượt / trả qua client; kho trống → 404 (worker dùng tài khoản trên máy)", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "broker-http-"));
  const store = await TaskStore.open(path.join(root, "tasks.json"));
  const usage = { tokA: u(0.2), tokB: u(0.4) };
  const { broker, state } = make(usage);
  const TOKEN = "broker-http-token-123456";
  const server = await startCoordinatorServer({
    store, hooks: { acceptResult: async () => {} }, token: TOKEN, claudeBroker: broker,
    uploadDir: path.join(root, "up"), port: 0, host: "127.0.0.1",
  });
  const cfg = { url: `http://127.0.0.1:${server.port}`, token: TOKEN, botId: "vps2-recap" };
  try {
    const a = await brokerLease(cfg, "recap_1");
    assert.equal(a.token, "tokA");
    assert.equal(a.accounts, 2);
    assert.equal(await brokerRenew(cfg, a.leaseId), true);
    const b = await brokerLease({ ...cfg, botId: "vps3-recap" }, "recap_2");
    assert.equal(b.token, "tokB", "worker thứ 2 nhận tài khoản khác");
    const st = (await brokerStatus(cfg)) as { accounts: { leases: { bot: string }[] }[] };
    assert.deepEqual(st.accounts.map((x) => x.leases.map((l) => l.bot)), [["vps2-recap"], ["vps3-recap"]]);

    usage.tokA = u(1, { blocked: true, resetAt: Date.now() + 3_600_000 });
    usage.tokB = u(1, { blocked: true, resetAt: Date.now() + 3_600_000 });
    await brokerExhausted(cfg, a.leaseId, "limit", false);
    await brokerExhausted(cfg, b.leaseId, "limit", false);
    await brokerRelease(cfg, a.leaseId);
    await assert.rejects(brokerLease(cfg, "recap_3"), BrokerNoAccountError);

    state.tokens = [];
    await assert.rejects(brokerLease(cfg, "recap_4"), BrokerUnavailableError);
    await assert.rejects(brokerLease({ ...cfg, token: "sai-token-sai-token-123" }, "x"), BrokerUnavailableError);
  } finally {
    await server.close();
  }
});

test("tổ chức tắt quyền Claude Code → loại hẳn tài khoản, ghi file (khởi động lại vẫn loại), báo nhóm xin tài khoản khác", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "broker-disabled-"));
  const disabledFile = path.join(dir, "claude-disabled.json");
  const sent: string[] = [];
  const usage: Record<string, TokenUsage> = { t1: u(0.1), t2: u(0.5) };
  const mk = () =>
    new ClaudeTokenBroker({ tokens: () => ["t1", "t2"], probe: async (t) => usage[t], usageTtlMs: 60_000, disabledFile, notify: (t) => sent.push(t), log: () => {} });
  const broker = mk();
  const a = await broker.lease("w1", "main", "j");
  assert.equal(a.token, "t1");
  const msg = "Claude (tài khoản 1/2 (kho)) bị tổ chức tắt quyền dùng Claude Code (disabled Claude subscription access) — cần tài khoản khác: Your organization has disabled Claude subscription access for Claude Code";
  await broker.exhausted(a.leaseId, msg, true);
  broker.release(a.leaseId);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /tài khoản 1\/2 .*TẮT quyền.*còn 1 tài khoản/s);
  assert.match(sent[0], /claude setup-token/);
  // Loại hẳn: không cấp lại dù đã qua giờ dò lại; số lần thử theo tài khoản còn dùng được.
  const b = await broker.lease("w2", "main", "j");
  assert.equal(b.token, "t2");
  assert.equal(b.accounts, 1);
  assert.equal(broker.status().accounts[0].disabled !== null, true);
  // Khởi động lại: đọc file → vẫn loại, không báo lại.
  const again = mk();
  assert.equal((await again.lease("w3", "main", "j")).token, "t2");
  assert.equal((await again.lease("w4", "main", "j")).token, "t2");
  assert.equal(sent.length, 1);
  // Hết sạch → lỗi nói rõ cần tài khoản khác (vẫn coi là kho có token — worker không lặng lẽ dùng tài khoản trên máy nó).
  usage.t2 = { ...u(null), status: 403, blocked: true, disabled: true };
  const fresh = new ClaudeTokenBroker({ tokens: () => ["t1", "t2"], probe: async (t) => usage[t], disabledFile, notify: (t) => sent.push(t), log: () => {} });
  await assert.rejects(fresh.lease("w5", "main", "j"), /bị loại vì tổ chức tắt quyền Claude Code — cần thêm tài khoản khác/);
  assert.equal(fresh.accountCount(), 2);
  assert.equal(sent.length, 2);
  assert.deepEqual(Object.keys(JSON.parse(await fs.readFile(disabledFile, "utf-8"))).length, 2);
});
