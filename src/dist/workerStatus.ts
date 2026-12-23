/**
 * Báo cáo tiến độ recap trên bot điều phối (npm run worker-status): ghép
 *   - worker đang báo gì (API /dist/workers — trong bộ nhớ bot: sống / bận, bước, lúc bắt đầu việc, file mới nhất trong thư mục việc),
 *   - hàng đợi việc (storage/dist/tasks.json: việc đang giữ / chờ worker, số lần thử),
 *   - sổ sheet (storage/recap-sheet/state.json: dòng, tên phim, phần, máy tải).
 * Cảnh báo: worker mất liên lạc, việc đang giữ mà worker không báo, lâu không có file mới (lượt Claude có thể treo).
 */
import type { DistTask } from "./taskStore";
import type { WorkerRecord } from "./workers";
import type { RecapItem } from "./recapCoordinator";

export interface StatusInput {
  /** null = không gọi được API của bot (bot tắt / sai token) — chỉ báo theo file. */
  workers: WorkerRecord[] | null;
  tasks: DistTask[];
  items: Record<string, RecapItem>;
  now: number;
  /** Lượt Claude không ghi file mới quá lâu → cảnh báo (mặc định 30 phút). */
  quietMs?: number;
}

export const PHASE: Record<string, string> = {
  starting: "bắt đầu",
  downloading_source: "kéo video gốc",
  recapping: "recap (Claude)",
  waiting_cookies: "đợi cookies",
  uploading_result: "nộp video",
};

/** 42p / 1h05p / <1p. */
export function ago(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  if (m < 1) return "<1p";
  return m < 60 ? `${m}p` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}p`;
}

function film(it: RecapItem | undefined): string {
  if (!it) return "(không có trong sổ)";
  const part = it.partCount > 1 ? ` phần ${it.partIndex}/${it.partCount}` : "";
  return `dòng ${it.row} · ${(it.title || it.videoTitle || "(chưa có tên)").slice(0, 50)}${part}`;
}

export function buildWorkerStatus(input: StatusInput): string {
  const { now } = input;
  const quietMs = input.quietMs ?? 30 * 60_000;
  const recap = input.tasks.filter((t) => t.kind === "recap");
  const byTask = new Map(Object.values(input.items).map((it) => [it.taskId, it]));
  const lines: string[] = [`📊 Tiến độ recap — ${new Date(now).toLocaleString("vi-VN", { hour12: false })}`, ""];
  const warn: string[] = [];

  // ── Worker ──
  const reported = new Set<string>();
  if (input.workers === null) {
    lines.push("🖥 Worker: không gọi được API bot điều phối (bot tắt / sai DIST_TOKEN / DIST_HOST) — chỉ báo theo file.");
  } else {
    const ws = [...input.workers].sort((a, b) => a.workerId.localeCompare(b.workerId));
    const count = (h: string) => ws.filter((w) => w.health === h).length;
    lines.push(`🖥 Worker: ${ws.length} (online ${count("online")}, mất tín hiệu ${count("stale")}, offline ${count("offline")}) — bận ${ws.filter((w) => w.task?.taskId).length}`);
    for (const w of ws) {
      const health = w.health === "online" ? "" : ` ⚠️ ${w.health}, báo cách đây ${ago(now - w.lastSeen)}`;
      const t = w.task;
      if (!t?.taskId) {
        lines.push(`  • ${w.workerId}: ${w.state ?? "?"}${health}${w.version ? ` · code ${w.version}` : ""}`);
        continue;
      }
      reported.add(t.taskId);
      const task = recap.find((x) => x.taskId === t.taskId);
      const step = `${PHASE[t.phase ?? ""] ?? t.phase ?? "?"}${t.progressAt ? ` (${ago(now - t.progressAt)})` : ""}`;
      const latest = t.latestFile ? ` · file mới: ${t.latestFile} (${ago(now - (t.latestAt ?? now))} trước)` : "";
      lines.push(`  • ${w.workerId}: ${w.state ?? "?"}${health}${w.version ? ` · code ${w.version}` : ""}`);
      lines.push(`      ${film(byTask.get(t.taskId))}${task ? ` · lần ${task.attempts}/${task.maxAttempts}` : ""}`);
      lines.push(`      ${t.startedAt ? `đã chạy ${ago(now - t.startedAt)} · ` : ""}bước: ${step}${latest}`);
      if (w.health !== "online") warn.push(`${w.workerId} mất tín hiệu ${ago(now - w.lastSeen)} khi đang làm ${film(byTask.get(t.taskId))}`);
      if (t.phase === "recapping" && t.latestAt && now - t.latestAt > quietMs) {
        warn.push(`${w.workerId}: ${ago(now - t.latestAt)} không có file mới (${film(byTask.get(t.taskId))}) — lượt Claude có thể treo, xem log worker`);
      }
      if (t.phase === "waiting_cookies") warn.push(`${w.workerId} đang đợi cookies — ${film(byTask.get(t.taskId))}`);
    }
  }

  // ── Hàng đợi ──
  const leased = recap.filter((t) => t.status === "leased");
  const pending = recap.filter((t) => t.status === "pending");
  const queuedItems = Object.values(input.items).filter((it) => it.status === "queued");
  const fetching = queuedItems.filter((it) => it.fetch?.status === "waiting");
  const notSent = queuedItems.filter((it) => it.fetch?.status === "idle");
  lines.push("", `📋 Việc: đang làm ${leased.length} · chờ worker nhận ${pending.length} · máy tải đang tải ${fetching.length} · chưa gửi máy tải ${notSent.length}`);
  if (input.workers !== null) {
    for (const t of leased.filter((x) => !reported.has(x.taskId))) {
      warn.push(`việc ${t.taskId} (${film(byTask.get(t.taskId))}) đang giao ${t.workerId ?? "?"} nhưng worker không báo đang làm — hết lease sẽ được giao lại`);
    }
  }
  const show = (title: string, list: string[]) => {
    if (!list.length) return;
    lines.push(`  ${title}`);
    for (const l of list.slice(0, 10)) lines.push(`    ${l}`);
    if (list.length > 10) lines.push(`    … và ${list.length - 10} việc nữa`);
  };
  show(
    "⏳ chờ worker nhận:",
    pending
      .sort((a, b) => (byTask.get(a.taskId)?.row ?? 0) - (byTask.get(b.taskId)?.row ?? 0))
      .map((t) => `${film(byTask.get(t.taskId))} · ${(t.payload as { source?: unknown } | null)?.source ? "📦 có video tải sẵn" : "worker tự tải"}${t.attempts ? ` · đã thử ${t.attempts}` : ""}`),
  );
  show("📦 máy tải đang tải:", fetching.sort((a, b) => a.row - b.row).map((it) => `${film(it)} · ${it.fetch?.server ?? "?"} · ${ago(now - (it.fetch?.requestedAt ?? now))}`));
  show("📨 chưa gửi máy tải:", notSent.sort((a, b) => a.row - b.row).map((it) => film(it)));

  // ── Sổ ──
  const all = Object.values(input.items);
  const n = (s: string) => all.filter((it) => it.status === s).length;
  lines.push("", `📄 Sổ sheet: ${all.length} link — xong ${n("done")}, đang làm/chờ ${n("queued")}, lỗi ${n("failed")}`);

  if (warn.length) lines.push("", "⚠️ Cần xem:", ...warn.map((w) => `  • ${w}`));
  return lines.join("\n");
}
