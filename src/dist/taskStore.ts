import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Hàng đợi việc cho bot điều phối (chia việc cho worker — thiết kế "hướng C").
 *
 * - Việc có `dependsOn` (taskId phải xong trước), `provider` (worker chỉ nhận việc đúng provider nó có),
 *   `priority` (so từng phần tử, nhỏ trước — vd [tập, thứ tự clip]).
 * - Worker `lease` 1 việc: nhận `leaseToken`, phải `heartbeat` trước `leaseUntil`; quá hạn → `expireLeases` trả về
 *   pending (+1 attempts). Worker xin việc mà VẪN đang giữ việc (lease còn hạn, cùng workerId — vd vừa khởi động lại khi
 *   đang làm dở) → giao lại CHÍNH việc đó (token mới, `resumed`), không giao việc mới.
 * - Kết quả (`complete`) nhận cả khi token cũ (lease đã hết/đã giao worker khác) miễn việc chưa xong — không phí lượt gen.
 *   Báo lỗi (`fail`) thì phải đúng token đang giữ.
 * - Lưu JSON (ghi file tạm rồi rename, tuần tự) sau mỗi thay đổi → bot khởi động lại đọc lại được.
 *
 * Module độc lập: không import config/bot; đồng hồ + sinh token truyền vào được (test).
 */

export type TaskStatus = "pending" | "leased" | "done" | "failed" | "blocked" | "cancelled";

/**
 * Lý do worker báo lỗi:
 * - transient / stuck / bad_output: tính 1 lần thử (quá maxAttempts → failed).
 * - account_limit: tài khoản worker hết lượt — trả lại hàng đợi, KHÔNG tính lần thử.
 * - content_violation: cần bot điều phối sửa prompt → blocked (gọi requeue sau khi sửa).
 * - unavailable: đầu vào không còn (video gốc bị xoá / riêng tư) — thử lại vô ích → failed ngay.
 */
export type FailKind = "transient" | "stuck" | "bad_output" | "account_limit" | "content_violation" | "unavailable";

export interface DistTask {
  taskId: string;
  /** Loại việc ("video", "image", "transcribe"...). */
  kind: string;
  /** Nhóm việc (vd tên bản remake) — để huỷ/đếm theo nhóm. */
  group: string;
  provider: string;
  /** Dữ liệu cho worker (file, entryIds...) — store không đọc. */
  payload: unknown;
  /** Dữ liệu RIÊNG của bot điều phối (đường dẫn file, id entry...) — lưu lại qua khởi động lại, KHÔNG gửi worker. */
  meta: unknown;
  dependsOn: string[];
  priority: number[];
  status: TaskStatus;
  attempts: number;
  maxAttempts: number;
  workerId: string | null;
  leaseToken: string | null;
  leaseUntil: number;
  /** Worker nào đã xong việc (kể cả nộp bằng token cũ). */
  doneBy: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface NewTask {
  taskId: string;
  kind: string;
  group: string;
  provider: string;
  payload?: unknown;
  meta?: unknown;
  dependsOn?: string[];
  priority?: number[];
  maxAttempts?: number;
}

export interface Lease {
  task: DistTask;
  leaseToken: string;
  leaseUntil: number;
  /** Việc worker này đang giữ dở (khởi động lại) — làm tiếp, không phải việc mới. */
  resumed?: boolean;
}

export type CompleteResult = "accepted" | "duplicate" | "unknown" | "cancelled";

export interface GroupProgress {
  total: number;
  byStatus: Record<TaskStatus, number>;
  /** Việc pending/blocked không bao giờ chạy được vì 1 việc phụ thuộc (trực tiếp/gián tiếp) đã failed/cancelled. */
  unreachable: string[];
  /** Không còn việc nào đang/sẽ chạy (mọi việc done/failed/cancelled/blocked hoặc unreachable). */
  settled: boolean;
}

export interface TaskStoreOptions {
  /** Mặc định 10 phút. */
  leaseMs?: number;
  /** Mặc định 3. */
  maxAttempts?: number;
  now?: () => number;
  newToken?: () => string;
}

interface StoreFile {
  version: 1;
  tasks: DistTask[];
}

const STATUSES: TaskStatus[] = ["pending", "leased", "done", "failed", "blocked", "cancelled"];

function comparePriority(a: DistTask, b: DistTask): number {
  const n = Math.max(a.priority.length, b.priority.length);
  for (let i = 0; i < n; i++) {
    const d = (a.priority[i] ?? 0) - (b.priority[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.createdAt - b.createdAt || (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0);
}

export class TaskStore {
  private readonly tasks = new Map<string, DistTask>();
  private writeTail: Promise<void> = Promise.resolve();
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly now: () => number;
  private readonly newToken: () => string;

  private constructor(private readonly filePath: string, opts: TaskStoreOptions) {
    this.leaseMs = opts.leaseMs ?? 10 * 60_000;
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.now = opts.now ?? Date.now;
    this.newToken = opts.newToken ?? randomUUID;
  }

  /** Mở store từ file (chưa có file → rỗng). File hỏng → ném lỗi, KHÔNG ghi đè (dữ liệu người dùng). */
  static async open(filePath: string, opts: TaskStoreOptions = {}): Promise<TaskStore> {
    const store = new TaskStore(filePath, opts);
    let raw: string | null = null;
    try {
      raw = await fs.promises.readFile(filePath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (raw !== null) {
      const data = JSON.parse(raw) as StoreFile;
      if (!data || !Array.isArray(data.tasks)) throw new Error(`File hàng đợi việc không hợp lệ: ${filePath}`);
      for (const t of data.tasks) store.tasks.set(t.taskId, t);
    }
    return store;
  }

  get(taskId: string): DistTask | undefined {
    const t = this.tasks.get(taskId);
    return t ? structuredClone(t) : undefined;
  }

  list(filter: { group?: string; status?: TaskStatus } = {}): DistTask[] {
    return [...this.tasks.values()]
      .filter((t) => (filter.group === undefined || t.group === filter.group) && (filter.status === undefined || t.status === filter.status))
      .sort(comparePriority)
      .map((t) => structuredClone(t));
  }

  /**
   * Thêm việc. taskId đã có → giữ nguyên việc cũ (không reset trạng thái) — gọi lại khi resume không làm mất tiến độ.
   * Trả về id các việc mới thêm. dependsOn trỏ tới id chưa có → lỗi (tránh việc treo mãi).
   */
  async addTasks(items: NewTask[]): Promise<string[]> {
    const known = new Set([...this.tasks.keys(), ...items.map((i) => i.taskId)]);
    for (const item of items) {
      for (const dep of item.dependsOn ?? []) {
        if (!known.has(dep)) throw new Error(`Việc ${item.taskId} phụ thuộc việc không tồn tại: ${dep}`);
        if (dep === item.taskId) throw new Error(`Việc ${item.taskId} phụ thuộc chính nó`);
      }
    }
    const now = this.now();
    const added: string[] = [];
    for (const item of items) {
      if (this.tasks.has(item.taskId)) continue;
      this.tasks.set(item.taskId, {
        taskId: item.taskId,
        kind: item.kind,
        group: item.group,
        provider: item.provider,
        payload: item.payload ?? null,
        meta: item.meta ?? null,
        dependsOn: [...new Set(item.dependsOn ?? [])],
        priority: item.priority ?? [],
        status: "pending",
        attempts: 0,
        maxAttempts: item.maxAttempts ?? this.maxAttempts,
        workerId: null,
        leaseToken: null,
        leaseUntil: 0,
        doneBy: null,
        error: null,
        createdAt: now,
        updatedAt: now,
      });
      added.push(item.taskId);
    }
    if (this.hasCycle()) {
      for (const id of added) this.tasks.delete(id);
      throw new Error("Phụ thuộc giữa các việc bị vòng lặp");
    }
    if (added.length) await this.save();
    return added;
  }

  /** Giao 1 việc sẵn sàng (pending + mọi dependsOn đã done + đúng provider) có priority nhỏ nhất. Không có → null. */
  async lease(workerId: string, providers: string[], kinds?: string[]): Promise<Lease | null> {
    const expired = this.expireInMemory();
    const fits = (t: DistTask) => providers.includes(t.provider) && (kinds === undefined || kinds.includes(t.kind));
    // Worker khởi động lại khi đang làm dở: lease cũ còn hạn, cùng workerId → giao lại chính việc đó để làm tiếp.
    const own = [...this.tasks.values()].filter((t) => t.status === "leased" && t.workerId === workerId && fits(t)).sort(comparePriority)[0];
    if (own) {
      const now = this.now();
      own.leaseToken = this.newToken();
      own.leaseUntil = now + this.leaseMs;
      own.updatedAt = now;
      await this.save();
      return { task: structuredClone(own), leaseToken: own.leaseToken, leaseUntil: own.leaseUntil, resumed: true };
    }
    const ready = [...this.tasks.values()]
      .filter(
        (t) =>
          t.status === "pending" &&
          providers.includes(t.provider) &&
          (kinds === undefined || kinds.includes(t.kind)) &&
          t.dependsOn.every((d) => this.tasks.get(d)?.status === "done"),
      )
      .sort(comparePriority);
    const task = ready[0];
    if (!task) {
      if (expired.length) await this.save();
      return null;
    }
    const now = this.now();
    task.status = "leased";
    task.workerId = workerId;
    task.leaseToken = this.newToken();
    task.leaseUntil = now + this.leaseMs;
    task.updatedAt = now;
    await this.save();
    return { task: structuredClone(task), leaseToken: task.leaseToken, leaseUntil: task.leaseUntil };
  }

  /** Gia hạn lease. ok=false → worker không còn giữ việc này (hết hạn/đã giao người khác/bị huỷ) — worker phải dừng. */
  async heartbeat(taskId: string, leaseToken: string): Promise<{ ok: boolean; cancel: boolean; leaseUntil?: number }> {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== "leased" || task.leaseToken !== leaseToken || task.leaseUntil < this.now()) {
      return { ok: false, cancel: true };
    }
    const now = this.now();
    task.leaseUntil = now + this.leaseMs;
    task.updatedAt = now;
    // KHÔNG ghi file: chỉ gia hạn lease (mỗi 30s/worker) — ghi cả file mỗi lần thì file càng to càng tốn. Lần ghi kế tiếp
    // (giao/xong/lỗi việc nào đó) tự mang theo; bot khởi động lại thì việc dở bị huỷ hết nên lease trên đĩa không cần.
    return { ok: true, cancel: false, leaseUntil: task.leaseUntil };
  }

  /**
   * Nộp kết quả. Không đòi token: nhận cả khi lease đã hết/đã giao worker khác nếu việc chưa done (vd lease vừa hết hạn, worker vẫn gen xong) — chỉ trả "duplicate"
   * khi đã có kết quả. Việc đã huỷ → "cancelled" (không nhận).
   */
  async complete(taskId: string, workerId: string): Promise<CompleteResult> {
    const task = this.tasks.get(taskId);
    if (!task) return "unknown";
    if (task.status === "done") return "duplicate";
    if (task.status === "cancelled") return "cancelled";
    const now = this.now();
    task.status = "done";
    task.doneBy = workerId;
    task.leaseToken = null;
    task.leaseUntil = 0;
    task.error = null;
    task.updatedAt = now;
    await this.save();
    return "accepted";
  }

  /** Worker báo lỗi — chỉ nhận khi đúng token đang giữ (báo muộn của lease cũ bị bỏ qua → false). */
  async fail(taskId: string, leaseToken: string, kind: FailKind, error: string): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== "leased" || task.leaseToken !== leaseToken) return false;
    task.error = `${kind}: ${error}`;
    if (kind === "content_violation") task.status = "blocked";
    else if (kind === "account_limit") task.status = "pending";
    else if (kind === "unavailable") task.status = "failed";
    else {
      task.attempts++;
      task.status = task.attempts >= task.maxAttempts ? "failed" : "pending";
    }
    this.releaseLease(task);
    await this.save();
    return true;
  }

  /** Thu hồi lease quá hạn (worker chết/treo) → pending, +1 lần thử (quá maxAttempts → failed). Trả về id đã thu hồi. */
  async expireLeases(): Promise<string[]> {
    const expired = this.expireInMemory();
    if (expired.length) await this.save();
    return expired;
  }

  /**
   * Đưa việc failed/blocked/cancelled về pending (vd sau khi sửa prompt, hoặc user bấm "continue").
   * resetAttempts mặc định true. payload truyền vào → thay payload cũ (prompt đã sửa).
   */
  async requeue(taskId: string, opts: { resetAttempts?: boolean; payload?: unknown } = {}): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task || (task.status !== "failed" && task.status !== "blocked" && task.status !== "cancelled")) return false;
    task.status = "pending";
    if (opts.resetAttempts ?? true) task.attempts = 0;
    if (opts.payload !== undefined) task.payload = opts.payload;
    task.error = null;
    task.updatedAt = this.now();
    await this.save();
    return true;
  }

  /** Huỷ 1 việc chưa xong (pending/leased/blocked). Trả false nếu không có / đã kết thúc. */
  async cancelTask(taskId: string): Promise<boolean> {
    const t = this.tasks.get(taskId);
    if (!t || (t.status !== "pending" && t.status !== "leased" && t.status !== "blocked")) return false;
    t.status = "cancelled";
    this.releaseLease(t);
    await this.save();
    return true;
  }

  /** Huỷ MỌI việc chưa xong của mọi nhóm (nút "Huỷ hết job"). Việc đang leased → heartbeat sau đó trả cancel. */
  async cancelAll(): Promise<string[]> {
    const ids: string[] = [];
    for (const t of this.tasks.values()) {
      if (t.status !== "pending" && t.status !== "leased" && t.status !== "blocked") continue;
      t.status = "cancelled";
      this.releaseLease(t);
      ids.push(t.taskId);
    }
    if (ids.length) await this.save();
    return ids;
  }

  /** Huỷ mọi việc chưa xong của nhóm (user bấm Stop). Việc đang leased → cancelled; heartbeat sau đó trả cancel. */
  async cancelGroup(group: string): Promise<string[]> {
    const ids: string[] = [];
    for (const t of this.tasks.values()) {
      if (t.group !== group || (t.status !== "pending" && t.status !== "leased" && t.status !== "blocked")) continue;
      t.status = "cancelled";
      this.releaseLease(t);
      ids.push(t.taskId);
    }
    if (ids.length) await this.save();
    return ids;
  }

  /**
   * Sửa việc CHƯA giao (pending/blocked): thay payload và/hoặc dependsOn (vd bỏ phụ thuộc vào clip trước đã lỗi để clip
   * này vẫn gen, giống gen tại chỗ). Trả false nếu việc không tồn tại / đang giao / đã xong.
   */
  async updateTask(taskId: string, patch: { payload?: unknown; dependsOn?: string[]; priority?: number[] }): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task || (task.status !== "pending" && task.status !== "blocked")) return false;
    if (patch.dependsOn) {
      for (const dep of patch.dependsOn) if (!this.tasks.has(dep) || dep === taskId) throw new Error(`Phụ thuộc không hợp lệ: ${dep}`);
      const old = task.dependsOn;
      task.dependsOn = [...new Set(patch.dependsOn)];
      if (this.hasCycle()) {
        task.dependsOn = old;
        throw new Error("Phụ thuộc giữa các việc bị vòng lặp");
      }
    }
    if (patch.payload !== undefined) task.payload = patch.payload;
    if (patch.priority) task.priority = [...patch.priority];
    task.updatedAt = this.now();
    await this.save();
    return true;
  }

  /**
   * Xoá hẳn các việc theo id (dọn khi 1 lượt kết thúc). Việc khác còn trỏ dependsOn tới chúng được coi như phụ thuộc
   * đã chết (progress/deadDependency) — không chặn. Trả về id đã xoá.
   */
  async removeTasks(taskIds: Iterable<string>): Promise<string[]> {
    const removed: string[] = [];
    for (const id of taskIds) if (this.tasks.delete(id)) removed.push(id);
    if (removed.length) await this.save();
    return removed;
  }

  /** Thay meta của 1 việc (mọi trạng thái). */
  async setMeta(taskId: string, meta: unknown): Promise<boolean> {
    const t = this.tasks.get(taskId);
    if (!t) return false;
    t.meta = meta;
    t.updatedAt = this.now();
    await this.save();
    return true;
  }

  /**
   * Xoá các việc thoả điều kiện. Trả về id đã xoá. `pred` nhận CHÍNH việc trong store (chỉ đọc — không sửa): trước đây clone
   * từng việc để kiểm → mỗi lần mở lượt file clone TOÀN BỘ store (log thật bot điều phối: 1206 việc × hàng trăm file khôi
   * phục cùng lúc → hết heap 2GB lúc khởi động).
   */
  async removeWhere(pred: (task: Readonly<DistTask>) => boolean): Promise<string[]> {
    const ids = [...this.tasks.values()].filter((t) => pred(t)).map((t) => t.taskId);
    return this.removeTasks(ids);
  }

  /**
   * Sau khi bot điều phối khởi động lại: GIỮ việc đang chờ/đang gen để dùng lại kết quả worker đang gen dở — việc đang
   * gen được gia hạn lease thêm 1 lượt (worker kịp heartbeat lại). Việc đã kết thúc bị xoá, trừ việc `keepDone` muốn giữ
   * (vd đã có kết quả nhưng chưa báo Telegram). Trả về số việc giữ / xoá.
   */
  async recoverAfterRestart(
    /** Nhận chính việc trong store (chỉ đọc — không clone). */
    keepDone: (task: Readonly<DistTask>) => boolean = () => false,
    /** Worker chết cùng process bot (worker nội bộ) — việc nó đang giữ trả về hàng chờ NGAY, không chờ hết lease. */
    deadWorker: (workerId: string) => boolean = () => false,
  ): Promise<{ kept: number; removed: number; requeued: number }> {
    const now = this.now();
    let removed = 0;
    let requeued = 0;
    for (const t of [...this.tasks.values()]) {
      if (t.status === "leased" && t.workerId && deadWorker(t.workerId)) {
        t.error = `stuck: worker ${t.workerId} dừng khi bot khởi động lại`;
        t.status = "pending"; // không tính lần thử: lỗi do khởi động lại, không do việc
        this.releaseLease(t);
        t.updatedAt = now;
        requeued++;
      } else if (t.status === "leased") t.leaseUntil = Math.max(t.leaseUntil, now + this.leaseMs);
      else if (t.status === "pending") continue;
      else if (!(t.status === "done" && keepDone(t))) {
        this.tasks.delete(t.taskId);
        removed++;
      }
    }
    await this.save();
    return { kept: this.tasks.size, removed, requeued };
  }

  /** Xoá hẳn mọi việc. */
  async clear(): Promise<number> {
    const n = this.tasks.size;
    this.tasks.clear();
    if (n) await this.save();
    return n;
  }

  /** Xoá hẳn mọi việc của nhóm (dọn trước khi chạy lại 1 file). Việc ngoài nhóm phụ thuộc vào chúng → lỗi, không xoá. */
  async removeGroup(group: string): Promise<string[]> {
    const ids = [...this.tasks.values()].filter((t) => t.group === group).map((t) => t.taskId);
    const removing = new Set(ids);
    for (const t of this.tasks.values()) {
      if (!removing.has(t.taskId) && t.dependsOn.some((d) => removing.has(d))) throw new Error(`Việc ${t.taskId} (ngoài nhóm) phụ thuộc nhóm ${group}`);
    }
    for (const id of ids) this.tasks.delete(id);
    if (ids.length) await this.save();
    return ids;
  }

  progress(group: string): GroupProgress {
    const tasks = [...this.tasks.values()].filter((t) => t.group === group);
    const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<TaskStatus, number>;
    for (const t of tasks) byStatus[t.status]++;
    const unreachable = tasks.filter((t) => (t.status === "pending" || t.status === "blocked") && this.deadDependency(t)).map((t) => t.taskId);
    const dead = new Set(unreachable);
    const running = tasks.some((t) => t.status === "leased" || (t.status === "pending" && !dead.has(t.taskId)));
    return { total: tasks.length, byStatus, unreachable, settled: !running };
  }

  /** Chờ mọi lần ghi file xong (dùng khi tắt bot / trong test). */
  flush(): Promise<void> {
    return this.writeTail;
  }

  private releaseLease(task: DistTask): void {
    task.workerId = null;
    task.leaseToken = null;
    task.leaseUntil = 0;
    task.updatedAt = this.now();
  }

  private expireInMemory(): string[] {
    const now = this.now();
    const expired: string[] = [];
    for (const t of this.tasks.values()) {
      if (t.status !== "leased" || t.leaseUntil >= now) continue;
      t.attempts++;
      t.error = `stuck: lease hết hạn (worker ${t.workerId ?? "?"})`;
      t.status = t.attempts >= t.maxAttempts ? "failed" : "pending";
      this.releaseLease(t);
      expired.push(t.taskId);
    }
    return expired;
  }

  /** Có việc phụ thuộc (trực tiếp/gián tiếp) đã failed/cancelled → việc này không bao giờ chạy được. */
  private deadDependency(task: DistTask, seen = new Set<string>()): boolean {
    for (const id of task.dependsOn) {
      if (seen.has(id)) continue;
      seen.add(id);
      const dep = this.tasks.get(id);
      if (!dep || dep.status === "failed" || dep.status === "cancelled") return true;
      if (dep.status !== "done" && this.deadDependency(dep, seen)) return true;
    }
    return false;
  }

  private hasCycle(): boolean {
    const state = new Map<string, 1 | 2>();
    const visit = (id: string): boolean => {
      const s = state.get(id);
      if (s === 1) return true;
      if (s === 2) return false;
      state.set(id, 1);
      for (const dep of this.tasks.get(id)?.dependsOn ?? []) if (visit(dep)) return true;
      state.set(id, 2);
      return false;
    };
    return [...this.tasks.keys()].some(visit);
  }

  /** Ghi file tạm rồi rename, tuần tự theo thứ tự gọi (snapshot tại lúc gọi). */
  private save(): Promise<void> {
    const json = JSON.stringify({ version: 1, tasks: [...this.tasks.values()] } satisfies StoreFile, null, 2);
    const run = async (): Promise<void> => {
      await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, json, "utf-8");
      await fs.promises.rename(tmp, this.filePath);
    };
    const result = this.writeTail.then(run, run);
    this.writeTail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
}
