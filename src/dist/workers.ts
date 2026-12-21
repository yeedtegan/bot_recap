/**
 * Danh sách worker theo heartbeat (bot điều phối). Trạng thái tính từ lần heartbeat gần nhất:
 * online (< staleMs) → stale (< offlineMs, không giao thêm việc) → offline.
 * Chỉ giữ trong bộ nhớ: bot khởi động lại thì worker tự hiện lại ở heartbeat kế tiếp (≤ 30s).
 */

export type WorkerHealth = "online" | "stale" | "offline";

export interface WorkerInfo {
  /** Worker tự báo: idle | busy | paused. */
  state?: string;
  version?: string;
  startedAt?: number;
  /** Việc đang làm + bước + lúc tiến triển gần nhất (do worker báo). */
  task?: { taskId?: string; phase?: string; progressAt?: number; detail?: string };
  /** Tình trạng từng provider: "ok" | "down" | "logged_out" | "limited:<giờ reset>"... */
  providers?: Record<string, string>;
  load?: Record<string, number>;
}

export interface WorkerRecord extends WorkerInfo {
  workerId: string;
  firstSeen: number;
  lastSeen: number;
  health: WorkerHealth;
}

export class WorkerRegistry {
  private readonly workers = new Map<string, { workerId: string; firstSeen: number; lastSeen: number; info: WorkerInfo }>();

  constructor(
    private readonly opts: { staleMs?: number; offlineMs?: number; now?: () => number } = {},
  ) {}

  private get now(): number {
    return (this.opts.now ?? Date.now)();
  }

  beat(workerId: string, info: WorkerInfo = {}): WorkerRecord {
    const now = this.now;
    const prev = this.workers.get(workerId);
    this.workers.set(workerId, { workerId, firstSeen: prev?.firstSeen ?? now, lastSeen: now, info: sanitizeInfo(info) });
    return this.get(workerId)!;
  }

  health(lastSeen: number): WorkerHealth {
    const age = this.now - lastSeen;
    if (age < (this.opts.staleMs ?? 90_000)) return "online";
    if (age < (this.opts.offlineMs ?? 5 * 60_000)) return "stale";
    return "offline";
  }

  get(workerId: string): WorkerRecord | undefined {
    const w = this.workers.get(workerId);
    return w ? { ...structuredClone(w.info), workerId, firstSeen: w.firstSeen, lastSeen: w.lastSeen, health: this.health(w.lastSeen) } : undefined;
  }

  /** Worker còn được giao việc (online). Chưa từng heartbeat → coi như online (lease cũng là 1 lần liên lạc). */
  canLease(workerId: string): boolean {
    const w = this.workers.get(workerId);
    return !w || this.health(w.lastSeen) === "online";
  }

  list(): WorkerRecord[] {
    return [...this.workers.keys()].sort().map((id) => this.get(id)!);
  }
}

/** Chỉ giữ đúng các trường đã biết, đúng kiểu — dữ liệu từ máy khác gửi lên. */
function sanitizeInfo(info: WorkerInfo): WorkerInfo {
  const str = (v: unknown, max = 200): string | undefined => (typeof v === "string" ? v.slice(0, max) : undefined);
  const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const out: WorkerInfo = {};
  if (str(info.state)) out.state = str(info.state, 20);
  if (str(info.version)) out.version = str(info.version, 64);
  if (num(info.startedAt) !== undefined) out.startedAt = num(info.startedAt);
  if (info.task && typeof info.task === "object") {
    out.task = { taskId: str(info.task.taskId), phase: str(info.task.phase, 40), progressAt: num(info.task.progressAt), detail: str(info.task.detail) };
  }
  if (info.providers && typeof info.providers === "object") {
    out.providers = {};
    for (const [k, v] of Object.entries(info.providers).slice(0, 20)) if (typeof v === "string") out.providers[k.slice(0, 40)] = v.slice(0, 80);
  }
  if (info.load && typeof info.load === "object") {
    out.load = {};
    for (const [k, v] of Object.entries(info.load).slice(0, 20)) if (typeof v === "number" && Number.isFinite(v)) out.load[k.slice(0, 40)] = v;
  }
  return out;
}
