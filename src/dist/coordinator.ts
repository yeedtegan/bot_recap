/**
 * Bot điều phối recap: mở API cho recap-worker (DIST_HOST:DIST_PORT, DIST_TOKEN) + đọc Google Sheet giao việc (RECAP_SHEET_URL).
 * Hàng đợi việc lưu storage/dist/tasks.json — bot khởi động lại thì việc đang chờ / đang làm giữ nguyên (worker đang recap dở
 * heartbeat lại là nộp kết quả tiếp được).
 * Kho tài khoản Claude RIÊNG (/dist/claude/* — src/claude/brokerServer.ts): token = CLAUDE_CLI_OAUTH_TOKENS trong .env máy này
 * (đọc lại khi file đổi); recap-worker mượn tài khoản ở đây, chính bot cũng mượn (setLocalClaudeBroker). Chưa có token → kho trả
 * 404, worker / bot dùng CLAUDE_BROKER_URL (nếu đặt) hoặc tài khoản trên máy.
 */
import path from "node:path";
import { config } from "../config";
import { setLocalClaudeBroker } from "../claude/broker";
import { ClaudeTokenBroker, liveClaudeTokens } from "../claude/brokerServer";
import { startCoordinatorServer } from "./api";
import { RecapSheetDispatcher, notifyGroup, recapSheetOptionsFromEnv } from "./recapCoordinator";
import { TaskStore } from "./taskStore";
import type { WorkerRegistry } from "./workers";

export interface CoordinatorState {
  store: TaskStore;
  workers: WorkerRegistry;
  recap: RecapSheetDispatcher | null;
  claudeBroker: ClaudeTokenBroker;
  port: number;
  close: () => Promise<void>;
}

/** DIST_TOKEN chưa đặt → không mở API (chỉ chạy nút recap trên máy bot), trả null. */
export async function startCoordinator(): Promise<CoordinatorState | null> {
  if (config.distToken.length < 16) {
    console.log("[dist] Chưa đặt DIST_TOKEN (≥16 ký tự) — không mở API cho recap-worker, không đọc Google Sheet.");
    return null;
  }
  // Lease 15 phút: worker heartbeat mỗi 30 giây gia hạn suốt lần recap dài; worker chết → 15 phút sau giao lại.
  const store = await TaskStore.open(path.resolve("./storage/dist/tasks.json"), { leaseMs: 15 * 60_000 });
  const recovered = await store.recoverAfterRestart();
  if (recovered.kept) console.log(`[dist] giữ ${recovered.kept} việc từ lần chạy trước (xoá ${recovered.removed} việc đã kết thúc).`);
  const opts = recapSheetOptionsFromEnv(store);
  // Số luồng recap đang online (mỗi luồng 1 workerId) = số video máy tải tải trước. Registry có sau khi mở API.
  let registry: WorkerRegistry | null = null;
  const recap = opts
    ? new RecapSheetDispatcher({
        ...opts,
        lanes: () => registry?.list().filter((w) => w.health === "online").length ?? 1,
        // Worker báo đang đứng đợi cookies → có máy tải thì bot rút việc lại, tải qua máy tải.
        waitingCookies: () => (registry?.list() ?? []).filter((w) => w.task?.phase === "waiting_cookies" && w.task.taskId).map((w) => w.task!.taskId!),
      })
    : null;
  const hooks = recap?.hooks ?? {
    acceptResult: async () => {
      throw new Error("bot chưa bật recap theo Google Sheet (RECAP_SHEET_URL)");
    },
  };
  const claudeBroker = new ClaudeTokenBroker({
    tokens: () => liveClaudeTokens(),
    leaseTtlMs: Number(process.env.CLAUDE_BROKER_LEASE_TTL_MS ?? 180_000) || 180_000,
    // Tài khoản bị tổ chức tắt quyền Claude Code → loại hẳn (ghi file, khởi động lại vẫn loại) + báo nhóm xin tài khoản khác.
    disabledFile: path.resolve("./storage/claude-disabled.json"),
    notify: (text) => notifyGroup(text).catch((err) => console.warn(`[claude-broker] gửi Telegram lỗi: ${err instanceof Error ? err.message : err}`)),
  });
  setLocalClaudeBroker(claudeBroker);
  const readToken = (process.env.RECAP_API_TOKEN ?? "").trim();
  const server = await startCoordinatorServer({
    store, hooks, claudeBroker, token: config.distToken, uploadDir: path.resolve("./storage/dist/upload"), host: config.distHost, port: config.distPort,
    ...(recap ? { lookupRecap: (link: string) => recap.lookup(link) } : {}),
    ...(readToken ? { readToken } : {}),
  });
  registry = server.workers;
  console.log(`[dist] API cho recap-worker: http://${config.distHost}:${server.port}`);
  const accounts = claudeBroker.accountCount();
  console.log(
    accounts
      ? `[dist] kho tài khoản Claude riêng: ${accounts} tài khoản (CLAUDE_CLI_OAUTH_TOKENS) — worker mượn qua /dist/claude/*.`
      : "[dist] kho tài khoản Claude riêng: chưa có token (CLAUDE_CLI_OAUTH_TOKENS trong .env) — worker dùng tài khoản trên máy nó.",
  );
  if (recap) {
    recap.start();
    if (opts!.fetcher) console.log("[dist] máy tải video gốc (FETCH_SERVER_URL): bật — link YouTube tải trước ở máy tải, xong mới giao worker.");
    console.log(`[dist] recap theo Google Sheet: bật (${opts!.tab ?? "film recap"}, lô ${opts!.batch ?? 10}, hết link mới đọc lại sau ${Math.round((opts!.idleMs ?? 600_000) / 60_000)} phút).`);
  } else {
    console.log("[dist] Chưa đặt RECAP_SHEET_URL — không đọc Google Sheet.");
  }
  return {
    store,
    workers: server.workers,
    recap,
    claudeBroker,
    port: server.port,
    close: async () => {
      recap?.stop();
      setLocalClaudeBroker(null);
      await server.close();
      await store.flush();
    },
  };
}
