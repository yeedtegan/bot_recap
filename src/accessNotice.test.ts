import assert from "node:assert/strict";
import { test } from "node:test";
import type { Context } from "telegraf";
import { accessGuard, recapBotDenyReason, workerBotDenyReason } from "./accessNotice";

/** Context giả tối thiểu: chat, from, message.text, reply ghi lại. */
function fakeCtx(chat: { id: number; type: string }, userId: number, text: string, replies: string[]): Context {
  return { chat, from: { id: userId }, message: { text }, reply: async (t: string) => replies.push(t) } as unknown as Context;
}

test("accessGuard: chỗ có quyền → chạy tiếp; chat riêng không quyền → trả lời lý do kèm id, tối đa 1 lần/phút", async () => {
  let t = 0;
  const replies: string[] = [];
  let passed = 0;
  const guard = accessGuard((ctx) => ctx.chat?.id === -100, workerBotDenyReason("VPS2-recap", 0), () => t);
  const next = async () => {
    passed++;
  };
  await guard(fakeCtx({ id: -100, type: "supergroup" }, 1, "hi", replies), next);
  assert.equal(passed, 1);
  assert.equal(replies.length, 0);

  await guard(fakeCtx({ id: 42, type: "private" }, 42, "/start", replies), next);
  assert.equal(passed, 1, "không có quyền → không chạy handler");
  assert.match(replies[0], /chưa có quyền dùng bot cookies của máy VPS2-recap/);
  assert.match(replies[0], /Id Telegram của bạn: 42/);
  assert.match(replies[0], /ADMINS của worker đang trống/);

  // Lệnh luôn được trả lời; tin thường trong 1 phút thì im.
  await guard(fakeCtx({ id: 42, type: "private" }, 42, "/test", replies), next);
  assert.equal(replies.length, 2);
  await guard(fakeCtx({ id: 42, type: "private" }, 42, "xin chào", replies), next);
  assert.equal(replies.length, 2);
  t += 60_000;
  await guard(fakeCtx({ id: 42, type: "private" }, 42, "xin chào", replies), next);
  assert.equal(replies.length, 3);
});

test("accessGuard: nhóm chưa cấu hình chỉ trả lời khi có lệnh, kèm id nhóm", async () => {
  const replies: string[] = [];
  const guard = accessGuard(() => false, recapBotDenyReason);
  await guard(fakeCtx({ id: -555, type: "group" }, 7, "nói chuyện thường", replies), async () => {});
  assert.equal(replies.length, 0);
  await guard(fakeCtx({ id: -555, type: "group" }, 7, "/start", replies), async () => {});
  assert.match(replies[0], /GROUP_CHAT_ID=-555/);
  await guard(fakeCtx({ id: 7, type: "private" }, 7, "/start", replies), async () => {});
  assert.match(replies[1], /không nhận chat riêng/);
  assert.match(replies[1], /Id Telegram của bạn: 7/);
});

test("accessGuard: update không phải tin nhắn → cho qua", async () => {
  let passed = false;
  const guard = accessGuard(() => false, recapBotDenyReason);
  await guard({ chat: { id: 1, type: "private" } } as unknown as Context, async () => {
    passed = true;
  });
  assert.ok(passed);
});
