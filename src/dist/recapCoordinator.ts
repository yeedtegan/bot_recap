/**
 * Bot điều phối: recap phim theo danh sách Google Sheet (trang "film recap" — src/recap/sheet.ts) → giao cho recap-worker
 * (scripts/recap-worker.ts, loại việc "recap", provider "claude") → nhận video → gửi link vào nhóm:
 *   "🎬 Phim <tên> <tập/phần>: <link>"
 *
 * Đọc sheet theo LÔ (RECAP_SHEET_BATCH, mặc định 10 link): chỉ đọc lô kế khi mọi việc recap đã được worker nhận hết (không còn
 * việc "pending"); đọc mà không có link mới → chờ RECAP_SHEET_IDLE_MIN (mặc định 10 phút) mới đọc lại.
 * Sổ storage/recap-sheet/state.json ghi MỌI link đã đưa vào (khoá theo video — linkKey): đã xếp / xong (kèm link video) / lỗi →
 * không đọc lại, không recap lại (kể cả link lỗi — muốn làm lại thì xoá mục đó trong sổ). Chỉ ĐỌC sheet, không ghi.
 * Bật khi bot là coordinator và có RECAP_SHEET_URL.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CoordinatorHooks, ResultMeta } from "./api";
import type { DistTask, FailKind, TaskStore } from "./taskStore";
import { fetchRecapSheet, linkKey, partLabel, recapHints, type SheetPart } from "../recap/sheet";
import type { RecapLang } from "../recap/runRecap";

export const RECAP_KIND = "recap";
export const RECAP_PROVIDER = "claude";
export const RECAP_GROUP = "recap-sheet";

/** Dữ liệu gửi worker. */
export interface RecapTaskPayload {
  link: string;
  lang: RecapLang;
  extra: string;
  hints: string;
}

export interface RecapItem {
  key: string;
  link: string;
  title: string;
  /** Nhãn [Tập …] đầu ô tên trên sheet (xem SheetPart.episode). */
  episode?: string;
  partIndex: number;
  partCount: number;
  note: string;
  row: number;
  taskId: string;
  status: "queued" | "done" | "failed";
  url?: string;
  videoTitle?: string;
  costUsd?: number;
  minutes?: number;
  error?: string;
  notified?: boolean;
  queuedAt: number;
  updatedAt: number;
}

interface StateFile {
  version: 1;
  items: Record<string, RecapItem>;
  lastReadAt: number;
  /** Lần đọc gần nhất có link mới không (không → chờ idleMs mới đọc lại). */
  lastReadNew: boolean;
}

export interface RecapSheetOptions {
  store: TaskStore;
  sheetUrl: string;
  tab?: string;
  lang?: RecapLang;
  batch?: number;
  idleMs?: number;
  statePath?: string;
  /** Mặc định fetchRecapSheet(sheetUrl, tab). */
  readSheet?: () => Promise<SheetPart[]>;
  /** Đưa video vào thư mục phát link → URL (mặc định publishFileTemporarily). */
  publish?: (file: string, name: string) => Promise<string>;
  /** Gửi tin vào nhóm (index.ts gắn telegram). Chưa gắn → chỉ log. */
  notify?: (text: string) => Promise<unknown>;
  now?: () => number;
  log?: (m: string) => void;
}

/** Tin nhắn kết quả: "🎬 Phim <tên> phần <k>: <link>" (phim 1 link: "🎬 Phim <tên>: <link>"). */
export function recapDoneMessage(item: Pick<RecapItem, "title" | "episode" | "partIndex" | "partCount" | "url" | "videoTitle">): string {
  const label = partLabel(item);
  return `🎬 Phim ${item.title || item.videoTitle || "(chưa có tên)"}${label ? ` ${label}` : ""}: ${item.url}`;
}

/** Kết quả tra link video gốc → video recap (API GET /dist/recap). */
export interface RecapLookup {
  found: boolean;
  link: string;
  key: string;
  /** queued = đã xếp, chưa xong (xem `task`: pending = chờ worker, leased = đang recap); done = có video; failed = lỗi. */
  status?: RecapItem["status"];
  task?: string;
  /** Link video recap (khi done). */
  recapUrl?: string;
  title?: string;
  episode?: string;
  partIndex?: number;
  partCount?: number;
  row?: number;
  videoTitle?: string;
  error?: string;
  updatedAt?: string;
}

export function recapTaskId(key: string): string {
  return `recap_${createHash("sha1").update(key).digest("hex").slice(0, 16)}`;
}

let notifier: ((text: string) => Promise<unknown>) | null = null;
/** index.ts gắn hàm gửi tin vào nhóm (tránh import bot vào module điều phối). */
export function setRecapSheetNotifier(fn: ((text: string) => Promise<unknown>) | null): void {
  notifier = fn;
}

export class RecapSheetDispatcher {
  readonly hooks: CoordinatorHooks;
  private readonly store: TaskStore;
  private readonly statePath: string;
  private readonly batch: number;
  private readonly idleMs: number;
  private readonly lang: RecapLang;
  private readonly now: () => number;
  private readonly log: (m: string) => void;
  private state: StateFile;
  private ticking = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: RecapSheetOptions) {
    this.store = opts.store;
    this.statePath = opts.statePath ?? path.resolve("./storage/recap-sheet/state.json");
    this.batch = Math.max(1, opts.batch ?? 10);
    this.idleMs = Math.max(60_000, opts.idleMs ?? 10 * 60_000);
    this.lang = opts.lang ?? "vi";
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.log(`[recap-sheet] ${m}`));
    this.state = this.load();
    this.hooks = {
      acceptResult: (task, _entryId, tmp, meta) => this.acceptResult(task, tmp, meta),
      onComplete: (task) => this.onComplete(task),
      onFail: (task, kind, error) => this.onFail(task, kind, error),
    };
  }

  /** Việc recap luôn "còn sống" (không bị sweepOrphanTasks xoá — không có job nào trong bot theo dõi). */
  isTaskLive(taskId: string): boolean {
    return this.store.get(taskId)?.kind === RECAP_KIND;
  }

  items(): RecapItem[] {
    return Object.values(this.state.items);
  }

  /** Tra link video gốc (mọi dạng link của cùng video — linkKey) → trạng thái + link video recap trong sổ. */
  lookup(link: string): RecapLookup {
    const key = linkKey(link);
    const it = this.state.items[key];
    if (!it) return { found: false, link, key };
    return {
      found: true,
      link: it.link,
      key,
      status: it.status,
      ...(it.status === "queued" ? { task: this.store.get(it.taskId)?.status ?? "missing" } : {}),
      ...(it.url && it.status === "done" ? { recapUrl: it.url } : {}),
      title: it.title,
      ...(it.episode ? { episode: it.episode } : {}),
      partIndex: it.partIndex,
      partCount: it.partCount,
      row: it.row,
      ...(it.videoTitle ? { videoTitle: it.videoTitle } : {}),
      ...(it.error ? { error: it.error } : {}),
      updatedAt: new Date(it.updatedAt).toISOString(),
    };
  }

  /** Kiểm mỗi `everyMs` (mặc định 1 phút); lần đầu sau 15 giây. */
  start(everyMs = 60_000): void {
    if (this.timer) return;
    const run = () => void this.tick().catch((err) => this.log(`lỗi: ${err instanceof Error ? err.message : err}`));
    setTimeout(run, 15_000).unref();
    this.timer = setInterval(run, everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * 1 lượt: còn việc recap chờ worker nhận → thôi; mục "đã xếp" mà mất việc (store bị xoá) → xếp lại trước; rồi đọc sheet lấy
   * tối đa `batch` link mới (lần trước không có link mới → chỉ đọc lại sau idleMs). Trả về số việc mới.
   */
  async tick(): Promise<number> {
    if (this.ticking) return 0;
    this.ticking = true;
    try {
      const pending = this.store.list({ status: "pending" }).filter((t) => t.kind === RECAP_KIND).length;
      if (pending > 0) return 0;
      const lost = this.items().filter((it) => it.status === "queued" && !this.liveTask(it.taskId));
      if (lost.length) {
        await this.enqueue(lost.slice(0, this.batch));
        this.log(`xếp lại ${Math.min(lost.length, this.batch)} link đã xếp mà mất việc (bot điều phối khởi động lại / xoá việc).`);
        return Math.min(lost.length, this.batch);
      }
      const t = this.now();
      if (!this.state.lastReadNew && t - this.state.lastReadAt < this.idleMs) return 0;
      let parts: SheetPart[];
      try {
        parts = await (this.opts.readSheet ?? (() => fetchRecapSheet(this.opts.sheetUrl, this.opts.tab ?? "film recap")))();
      } catch (err) {
        this.state.lastReadAt = t;
        this.state.lastReadNew = false;
        this.save();
        this.log(`đọc sheet lỗi (thử lại sau ${Math.round(this.idleMs / 60_000)} phút): ${err instanceof Error ? err.message : err}`);
        return 0;
      }
      const fresh = parts.filter((p) => !this.state.items[p.key]);
      const take = fresh.slice(0, this.batch);
      this.state.lastReadAt = t;
      this.state.lastReadNew = take.length > 0;
      if (take.length) {
        await this.enqueue(
          take.map((p) => ({ ...p, taskId: recapTaskId(p.key), status: "queued" as const, queuedAt: t, updatedAt: t })),
          parts,
        );
        this.log(`đọc sheet: ${parts.length} link, ${fresh.length} link mới → xếp ${take.length} việc recap (${take.map((p) => `dòng ${p.row}`).join(", ")}).`);
      } else {
        this.save();
      }
      return take.length;
    } finally {
      this.ticking = false;
    }
  }

  private liveTask(taskId: string): boolean {
    const st = this.store.get(taskId)?.status;
    return st === "pending" || st === "leased" || st === "done";
  }

  private async enqueue(items: RecapItem[], parts?: SheetPart[]): Promise<void> {
    const byKey = new Map(parts?.map((p) => [p.key, p]));
    const tasks = items.map((it) => {
      // Số phần đã biết của phim có thể tăng khi đọc lại sheet → gợi ý theo lần đọc mới nhất.
      const p = byKey.get(it.key);
      if (p) Object.assign(it, { title: p.title, episode: p.episode, partIndex: p.partIndex, partCount: p.partCount, note: p.note, row: p.row });
      this.state.items[it.key] = it;
      const payload: RecapTaskPayload = { link: it.link, lang: this.lang, extra: "", hints: recapHints(it) };
      return {
        taskId: it.taskId,
        kind: RECAP_KIND,
        group: RECAP_GROUP,
        provider: RECAP_PROVIDER,
        payload,
        meta: { key: it.key },
        priority: [it.queuedAt, it.row],
        // Recap tốn nhiều lượt Claude: thử tối đa 2 lần (lỗi tài khoản hết lượt không tính lần thử).
        maxAttempts: 2,
      };
    });
    // Việc cũ cùng taskId (đã lỗi / huỷ) → xoá trước khi thêm lại.
    await this.store.removeTasks(tasks.map((t) => t.taskId).filter((id) => !this.liveTask(id)));
    await this.store.addTasks(tasks);
    this.save();
  }

  private itemOf(task: DistTask): RecapItem | undefined {
    const key = (task.meta as { key?: unknown } | null)?.key;
    return typeof key === "string" ? this.state.items[key] : undefined;
  }

  private async acceptResult(task: DistTask, tmp: string, meta: ResultMeta): Promise<void> {
    const item = this.itemOf(task);
    if (!item) throw new Error(`việc recap ${task.taskId} không có trong sổ`);
    if (meta.bytes < 100_000) throw new Error(`video recap quá nhỏ (${meta.bytes} byte)`);
    const info = (meta.info ?? {}) as { videoTitle?: unknown; costUsd?: unknown; minutes?: unknown };
    const name = `recap_${this.lang}_${task.taskId.replace(/^recap_/, "")}.${meta.ext || "mp4"}`;
    const publish = this.opts.publish ?? (async (file: string, n: string) => (await import("../files/fileServer")).publishFileTemporarily(file, n).then((r) => r.url));
    item.url = await publish(tmp, name);
    if (typeof info.videoTitle === "string") item.videoTitle = info.videoTitle.slice(0, 300);
    if (typeof info.costUsd === "number") item.costUsd = info.costUsd;
    if (typeof info.minutes === "number") item.minutes = info.minutes;
    item.updatedAt = this.now();
    this.save();
  }

  private async onComplete(task: DistTask): Promise<void> {
    const item = this.itemOf(task);
    if (!item || !item.url) return;
    item.status = "done";
    item.updatedAt = this.now();
    this.save();
    if (!item.notified) {
      await this.send(recapDoneMessage(item));
      item.notified = true;
      this.save();
    }
  }

  private async onFail(task: DistTask, kind: FailKind, error: string): Promise<void> {
    const item = this.itemOf(task);
    if (!item) return;
    const st = this.store.get(task.taskId)?.status;
    // Còn lượt thử (pending lại) / tài khoản hết lượt (trả lại hàng đợi) → chưa báo.
    if (st !== "failed" && st !== "blocked") return;
    if (st === "blocked") await this.store.cancelTask(task.taskId);
    item.status = "failed";
    item.error = `${kind}: ${error.split("\n")[0].slice(0, 500)}`;
    item.updatedAt = this.now();
    this.save();
    const label = partLabel(item);
    await this.send(`❌ Recap lỗi — phim ${item.title || "(chưa có tên)"}${label ? ` ${label}` : ""} (dòng ${item.row}): ${item.error}\n${item.link}`);
  }

  private async send(text: string): Promise<void> {
    const fn = this.opts.notify ?? notifier;
    this.log(text.split("\n")[0]);
    if (fn) await fn(text.slice(0, 4000)).catch((err) => this.log(`gửi Telegram lỗi: ${err instanceof Error ? err.message : err}`));
  }

  private load(): StateFile {
    try {
      const v = JSON.parse(fs.readFileSync(this.statePath, "utf-8")) as StateFile;
      if (v && v.version === 1 && v.items && typeof v.items === "object") return { version: 1, items: v.items, lastReadAt: Number(v.lastReadAt) || 0, lastReadNew: Boolean(v.lastReadNew) };
    } catch {
      /* chưa có sổ */
    }
    return { version: 1, items: {}, lastReadAt: 0, lastReadNew: true };
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
    fs.writeFileSync(`${this.statePath}.tmp`, JSON.stringify(this.state, null, 2));
    fs.renameSync(`${this.statePath}.tmp`, this.statePath);
  }
}

/** Cấu hình từ .env: null khi chưa đặt RECAP_SHEET_URL. */
export function recapSheetOptionsFromEnv(store: TaskStore): RecapSheetOptions | null {
  const sheetUrl = process.env.RECAP_SHEET_URL?.trim();
  if (!sheetUrl) return null;
  const lang = process.env.RECAP_SHEET_LANG === "en" ? "en" : "vi";
  return {
    store,
    sheetUrl,
    tab: process.env.RECAP_SHEET_TAB?.trim() || "film recap",
    lang,
    batch: Number(process.env.RECAP_SHEET_BATCH ?? 10) || 10,
    idleMs: (Number(process.env.RECAP_SHEET_IDLE_MIN ?? 10) || 10) * 60_000,
  };
}
