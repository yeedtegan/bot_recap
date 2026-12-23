/**
 * Tiến độ recap theo link video gốc (npm run link-status): cùng thông báo như nút "🔎 Tìm link recap" (formatLookup), thêm chi
 * tiết việc trong hàng đợi — worker nào đang làm, lần thử, đã chạy bao lâu, bước, file mới nhất; máy tải nào đang tải, bao lâu.
 * Ghép: sổ sheet (storage/recap-sheet/state.json), hàng đợi (storage/dist/tasks.json), worker (API /dist/workers), sheet (dòng).
 */
import { ledgerLookup, type RecapItem, type RecapLookup } from "../dist/recapCoordinator";
import type { DistTask } from "../dist/taskStore";
import { ago, PHASE } from "../dist/workerStatus";
import type { WorkerRecord } from "../dist/workers";
import { formatLookup } from "./lookupReply";

export interface LinkProgressInput {
  links: string[];
  items: Record<string, RecapItem>;
  tasks: DistTask[];
  /** null = không gọi được API bot điều phối. */
  workers: WorkerRecord[] | null;
  /** Khoá link → dòng trên sheet (chỉ cần cho link chưa có trong sổ); undefined = không đọc sheet. */
  sheetRows?: Map<string, number>;
  now: number;
}

export interface LinkProgress {
  lookup: RecapLookup;
  /** Dòng trên sheet khi link chưa có trong sổ (null = không có trên sheet). */
  sheetRow?: number | null;
  task?: Pick<DistTask, "taskId" | "status" | "attempts" | "maxAttempts" | "workerId">;
  worker?: { workerId: string; health: string; phase?: string; startedAt?: number; progressAt?: number; latestFile?: string; latestAt?: number };
  fetch?: { server?: string; requestedAt?: number; error?: string };
}

export function linkProgress(input: LinkProgressInput): LinkProgress[] {
  const tasks = new Map(input.tasks.map((t) => [t.taskId, t]));
  return input.links.map((link) => {
    const lookup = ledgerLookup(input.items, link, (id) => tasks.get(id)?.status);
    if (!lookup.found) return { lookup, ...(input.sheetRows ? { sheetRow: input.sheetRows.get(lookup.key) ?? null } : {}) };
    const it = input.items[lookup.key];
    const out: LinkProgress = { lookup };
    const t = tasks.get(it.taskId);
    if (t) out.task = { taskId: t.taskId, status: t.status, attempts: t.attempts, maxAttempts: t.maxAttempts, workerId: t.workerId };
    const w = input.workers?.find((x) => x.task?.taskId === it.taskId);
    if (w) {
      const wt = w.task ?? {};
      out.worker = { workerId: w.workerId, health: w.health, phase: wt.phase, startedAt: wt.startedAt, progressAt: wt.progressAt, latestFile: wt.latestFile, latestAt: wt.latestAt };
    }
    if (it.status === "queued" && it.fetch && it.fetch.status !== "idle") {
      out.fetch = { server: it.fetch.server, requestedAt: it.fetch.requestedAt, ...(it.fetch.error ? { error: it.fetch.error } : {}) };
    }
    return out;
  });
}

/** 1 link → thông báo như bot + các dòng chi tiết tiến độ. */
export function formatLinkProgress(p: LinkProgress, now: number, workersKnown = true): string {
  const lines = [formatLookup(p.lookup, p.sheetRow)];
  const l = p.lookup;
  if (!l.found || l.status !== "queued") return lines[0];
  const t = p.task;
  if (p.fetch && l.fetch === "waiting") {
    lines.push(`   📦 máy tải ${p.fetch.server ?? "?"} · đang tải ${ago(now - (p.fetch.requestedAt ?? now))}`);
  }
  if (p.fetch?.error && l.fetch === "skipped") lines.push(`   📦 máy tải bỏ (${p.fetch.error.split("\n")[0].slice(0, 120)}) — worker tự tải`);
  if (!t) {
    if (l.task === "missing" && l.fetch !== "idle" && l.fetch !== "waiting") lines.push("   ⚠️ không thấy việc trong hàng đợi (storage/dist/tasks.json)");
    return lines.join("\n");
  }
  const tries = `lần ${t.attempts}/${t.maxAttempts}`;
  if (t.status === "pending") {
    if (t.attempts) lines.push(`   đã thử ${t.attempts}/${t.maxAttempts} lần (lần trước lỗi / mất worker — chờ chạy lại)`);
    return lines.join("\n");
  }
  if (t.status !== "leased") {
    lines.push(`   việc ${t.taskId} · ${t.status} · ${tries}`);
    return lines.join("\n");
  }
  const w = p.worker;
  if (!w) {
    lines.push(`   👷 giao ${t.workerId ?? "?"} · ${tries}`);
    if (workersKnown) lines.push("   ⚠️ worker không báo đang làm việc này — hết lease sẽ được giao lại");
    return lines.join("\n");
  }
  const health = w.health === "online" ? "" : ` ⚠️ ${w.health}`;
  lines.push(`   👷 ${w.workerId}${health} · ${tries}${w.startedAt ? ` · đã chạy ${ago(now - w.startedAt)}` : ""}`);
  const step = `${PHASE[w.phase ?? ""] ?? w.phase ?? "?"}${w.progressAt ? ` (${ago(now - w.progressAt)})` : ""}`;
  lines.push(`   bước: ${step}${w.latestFile ? ` · file mới: ${w.latestFile} (${ago(now - (w.latestAt ?? now))} trước)` : ""}`);
  return lines.join("\n");
}
