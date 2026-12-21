/**
 * Bot điều phối recap: mở API cho recap-worker (DIST_HOST:DIST_PORT, DIST_TOKEN) + đọc Google Sheet giao việc (RECAP_SHEET_URL).
 * Hàng đợi việc lưu storage/dist/tasks.json — bot khởi động lại thì việc đang chờ / đang làm giữ nguyên (worker đang recap dở
 * heartbeat lại là nộp kết quả tiếp được).
 */
import path from "node:path";
import { config } from "../config";
import { startCoordinatorServer } from "./api";
import { RecapSheetDispatcher, recapSheetOptionsFromEnv } from "./recapCoordinator";
import { TaskStore } from "./taskStore";
import type { WorkerRegistry } from "./workers";

export interface CoordinatorState {
  store: TaskStore;
  workers: WorkerRegistry;
  recap: RecapSheetDispatcher | null;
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
  const recap = opts ? new RecapSheetDispatcher(opts) : null;
  const hooks = recap?.hooks ?? {
    acceptResult: async () => {
      throw new Error("bot chưa bật recap theo Google Sheet (RECAP_SHEET_URL)");
    },
  };
  const server = await startCoordinatorServer({ store, hooks, token: config.distToken, uploadDir: path.resolve("./storage/dist/upload"), host: config.distHost, port: config.distPort });
  console.log(`[dist] API cho recap-worker: http://${config.distHost}:${server.port}`);
  if (recap) {
    recap.start();
    console.log(`[dist] recap theo Google Sheet: bật (${opts!.tab ?? "film recap"}, lô ${opts!.batch ?? 10}, hết link mới đọc lại sau ${Math.round((opts!.idleMs ?? 600_000) / 60_000)} phút).`);
  } else {
    console.log("[dist] Chưa đặt RECAP_SHEET_URL — không đọc Google Sheet.");
  }
  return {
    store,
    workers: server.workers,
    recap,
    port: server.port,
    close: async () => {
      recap?.stop();
      await server.close();
      await store.flush();
    },
  };
}
