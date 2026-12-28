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
import { ShortSheetDispatcher, shortSheetOptionsFromEnv } from "./shortCoordinator";
import type { CoordinatorHooks } from "./api";
import { sourceFetcherFromEnv } from "../fetch/fetchClient";
import { TaskStore } from "./taskStore";
import type { WorkerRegistry } from "./workers";

export interface CoordinatorState {
  store: TaskStore;
  workers: WorkerRegistry;
  recap: RecapSheetDispatcher | null;
  /** Chuỗi short 90 giây theo trang sheet riêng (RECAP_SHORT_TAB) — null khi chưa bật. */
  short: ShortSheetDispatcher | null;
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
  // 1 máy tải dùng chung cho recap dài và chuỗi short.
  const fetcher = sourceFetcherFromEnv();
  const opts = recapSheetOptionsFromEnv(store);
  if (opts) opts.fetcher = fetcher;
  const shortOpts = shortSheetOptionsFromEnv(store, fetcher);
  // Số luồng recap đang online (mỗi luồng 1 workerId) = số video máy tải tải trước. Registry có sau khi mở API.
  let registry: WorkerRegistry | null = null;
  const live = {
    lanes: () => registry?.list().filter((w) => w.health === "online").length ?? 1,
    // Worker báo đang đứng đợi cookies → có máy tải thì bot rút việc lại, tải qua máy tải.
    waitingCookies: () => (registry?.list() ?? []).filter((w) => w.task?.phase === "waiting_cookies" && w.task.taskId).map((w) => w.task!.taskId!),
  };
  // Cùng 1 link ở cả hai bên → máy tải chỉ có 1 file: bên xong trước để bên kia xoá.
  let recap: RecapSheetDispatcher | null = null;
  let short: ShortSheetDispatcher | null = null;
  recap = opts ? new RecapSheetDispatcher({ ...opts, ...live, sourceInUse: (key) => short?.needsSource(key) ?? false }) : null;
  short = shortOpts ? new ShortSheetDispatcher({ ...shortOpts, ...live, sourceInUse: (key) => recap?.needsSource(key) ?? false }) : null;
  // Kết quả / xong / lỗi → đúng bộ điều phối theo loại việc.
  const pick = (kind: string) => (short?.ownsKind(kind) ? short : recap);
  const hooks: CoordinatorHooks = {
    acceptResult: async (task, entryId, tmp, meta) => {
      const d = pick(task.kind);
      if (!d) throw new Error("bot chưa bật recap theo Google Sheet (RECAP_SHEET_URL / RECAP_SHORT_TAB)");
      return d.hooks.acceptResult(task, entryId, tmp, meta);
    },
    onComplete: (task, workerId) => pick(task.kind)?.hooks.onComplete?.(task, workerId),
    onFail: (task, kind, error) => pick(task.kind)?.hooks.onFail?.(task, kind, error),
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
  if (short) {
    short.start();
    console.log(`[dist] chuỗi short 90 giây theo Google Sheet: bật (trang "${shortOpts!.tab}", lô ${shortOpts!.batch ?? 1}) — skill recap-short, 2 bước: dàn ý → từng short.`);
  }
  return {
    store,
    workers: server.workers,
    recap,
    short,
    claudeBroker,
    port: server.port,
    close: async () => {
      recap?.stop();
      short?.stop();
      setLocalClaudeBroker(null);
      await server.close();
      await store.flush();
    },
  };
}
