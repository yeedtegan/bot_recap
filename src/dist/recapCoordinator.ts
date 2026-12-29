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
 * Mỗi lần đọc sheet: cập nhật số dòng / tên phim / nhãn tập / số phần của MỌI link đã có trong sổ theo sheet hiện tại (người dùng
 * chèn / xoá / đổi chỗ dòng → sổ khớp lại). Hàng đợi còn việc nên chưa đọc lô mới → vẫn đọc sheet mỗi `syncMs` (30 phút) chỉ để
 * đồng bộ.
 * Bot điều phối khởi động (start) → bỏ các link LỖI khỏi sổ để đọc sheet lại là recap lại (RECAP_RETRY_FAILED: mặc định trừ link
 * video gốc không còn — "unavailable"; all = cả link đó; off = giữ nguyên lỗi).
 *
 * Máy tải (FETCH_SERVER_URL — src/fetch/fetchServer.ts, máy IP nhà): link YouTube KHÔNG giao worker ngay — bot điều phối nhờ máy tải
 * tải video gốc trước, xong mới giao việc kèm link file (payload.source; worker kéo file về, skill không gọi yt-dlp). Luôn tải
 * trước số video = số luồng recap đang online (video đang tải + video đã có mà chưa worker nào nhận). Máy tải báo video không
 * còn → báo lỗi luôn; lỗi khác → FETCH_SERVER_RETRY_MIN phút sau nhờ tải lại (mãi tới khi được — KHÔNG giao worker tự tải);
 * đang tải lâu cũng cứ đợi (máy tải tự huỷ lượt tải quá 2 giờ → báo lỗi → nhờ lại). Worker không kéo được file từ máy tải → bot
 * rút việc, nhờ máy tải tải lại (worker không tự tải). Nhận video recap (hoặc việc lỗi hẳn)
 * → báo máy tải xoá video gốc. Có máy tải thì đọc lô sheet kế khi mọi link đã gửi máy tải và còn thiếu video chờ sẵn.
 * Việc đã giao worker TỰ TẢI (giao trước khi bật máy tải) mà chưa ai nhận, hoặc worker đang đứng đợi cookies → rút lại, đưa
 * qua máy tải (worker đang đợi nhận lệnh huỷ ở heartbeat kế). Việc đang recap bình thường không đụng tới.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CoordinatorHooks, ResultMeta } from "./api";
import type { DistTask, FailKind, TaskStore } from "./taskStore";
import { fetchRecapSheet, linkKey, partLabel, recapHints, type SheetPart } from "../recap/sheet";
import type { RecapLang } from "../recap/runRecap";
import { fetchErrorBotCheck, fetchErrorRateLimited, fetchErrorUnavailable, sourceFetcherFromEnv, type FetchJobView, type RecapSource, type SourceFetcher } from "../fetch/fetchClient";

export const RECAP_KIND = "recap";
export const RECAP_PROVIDER = "claude";
export const RECAP_GROUP = "recap-sheet";
/** Đầu câu lỗi worker báo khi không kéo được video gốc từ máy tải (src/dist/recapWorker.ts) → bot nhờ máy tải tải lại. */
export const SOURCE_MISSING = "SOURCE_MISSING:";

/** Dữ liệu gửi worker. */
export interface RecapTaskPayload {
  link: string;
  lang: RecapLang;
  extra: string;
  hints: string;
  /** Video gốc máy tải đã tải sẵn — worker kéo về dùng luôn (không có → worker tự tải từ link). */
  source?: RecapSource;
}

/**
 * Video gốc nhờ máy tải: idle = chưa gửi máy tải, waiting = máy tải đang tải, ready = có file (đã / sẽ giao worker kèm source),
 * skipped = (bản cũ) máy tải bỏ, worker tự tải — giờ không dùng nữa: việc như vậy chưa ai nhận → rút lại đưa qua máy tải.
 */
export interface RecapFetchState {
  status: "idle" | "waiting" | "ready" | "skipped";
  id?: string;
  /** Máy tải giữ video (nhiều máy tải — FETCH_SERVERS_FILE). */
  server?: string;
  requestedAt?: number;
  /** Lần đầu nhờ máy tải (giới hạn tổng thời gian thử — maxWaitMs). */
  firstAt?: number;
  /** Máy tải lỗi → chưa nhờ tải lại trước mốc này. */
  retryAt?: number;
  /** Số lần máy tải lỗi (không tính video hỏng). */
  failures?: number;
  info?: string;
  size?: number;
  error?: string;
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
  fetch?: RecapFetchState;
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
  /** Máy tải video gốc (tuỳ chọn — sourceFetcherFromEnv). */
  fetcher?: SourceFetcher | null;
  /** Số luồng recap đang online (= số video tải trước). Mặc định 1. */
  lanes?: () => number;
  /** Đọc sheet chỉ để đồng bộ số dòng trong sổ, khi lâu chưa đọc (mặc định 30 phút). */
  syncMs?: number;
  /** Lúc start: bỏ link lỗi khỏi sổ để recap lại — "default" (trừ video gốc không còn), "all", "off". Mặc định "default". */
  retryFailedOnStart?: "default" | "all" | "off";
  /** Mã việc mà worker đang giữ nhưng đứng đợi cookies (worker báo qua heartbeat) — có máy tải thì rút lại. */
  waitingCookies?: () => Iterable<string>;
  /**
   * Bộ điều phối khác (recap dài ↔ chuỗi short) còn cần video gốc của link này (khoá `key`)? Máy tải gộp cùng 1 link thành 1 file
   * → bên xong trước KHÔNG xoá, để bên còn lại xoá khi xong.
   */
  sourceInUse?: (key: string) => boolean;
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
  /** Trạng thái tải video gốc ở máy tải (khi dùng máy tải). */
  fetch?: RecapFetchState["status"];
  /** Máy tải lỗi → giờ nhờ tải lại (ISO) + số lần lỗi + lỗi gần nhất. */
  fetchRetryAt?: string;
  fetchFailures?: number;
  fetchError?: string;
  updatedAt?: string;
}

/** Tra link trong sổ (items) — dùng chung cho bot (lookup) và script đọc file sổ. `taskStatus`: trạng thái việc trong hàng đợi. */
export function ledgerLookup(items: Record<string, RecapItem>, link: string, taskStatus: (taskId: string) => string | undefined): RecapLookup {
  const key = linkKey(link);
  const it = items[key];
  if (!it) return { found: false, link, key };
  return {
    found: true,
    link: it.link,
    key,
    status: it.status,
    ...(it.status === "queued" ? { task: taskStatus(it.taskId) ?? "missing" } : {}),
    ...(it.url && it.status === "done" ? { recapUrl: it.url } : {}),
    title: it.title,
    ...(it.episode ? { episode: it.episode } : {}),
    partIndex: it.partIndex,
    partCount: it.partCount,
    row: it.row,
    ...(it.videoTitle ? { videoTitle: it.videoTitle } : {}),
    ...(it.error ? { error: it.error } : {}),
    ...(it.fetch ? { fetch: it.fetch.status } : {}),
    ...(it.status === "queued" && it.fetch?.status === "idle" && it.fetch.retryAt ? { fetchRetryAt: new Date(it.fetch.retryAt).toISOString() } : {}),
    ...(it.status === "queued" && it.fetch?.failures ? { fetchFailures: it.fetch.failures, ...(it.fetch.error ? { fetchError: it.fetch.error.split("\n")[0].slice(0, 300) } : {}) } : {}),
    updatedAt: new Date(it.updatedAt).toISOString(),
  };
}

export function recapTaskId(key: string): string {
  return `recap_${createHash("sha1").update(key).digest("hex").slice(0, 16)}`;
}

let notifier: ((text: string) => Promise<unknown>) | null = null;
/** index.ts gắn hàm gửi tin vào nhóm (tránh import bot vào module điều phối). */
export function setRecapSheetNotifier(fn: ((text: string) => Promise<unknown>) | null): void {
  notifier = fn;
}
/** Gửi tin vào nhóm qua hàm index.ts đã gắn (chưa gắn → bỏ qua) — vd kho tài khoản Claude báo loại tài khoản. */
export function notifyGroup(text: string): Promise<unknown> {
  return notifier ? notifier(text.slice(0, 4000)) : Promise.resolve();
}

export class RecapSheetDispatcher {
  readonly hooks: CoordinatorHooks;
  protected readonly store: TaskStore;
  private readonly statePath: string;
  private readonly batch: number;
  private readonly idleMs: number;
  protected readonly lang: RecapLang;
  protected readonly now: () => number;
  protected readonly log: (m: string) => void;
  protected state: StateFile;
  private ticking = false;
  /** Lần đồng bộ sổ với sheet gần nhất (trong bộ nhớ — khởi động lại thì đồng bộ ngay ở lần đọc đầu). */
  private syncedAt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(protected readonly opts: RecapSheetOptions) {
    this.store = opts.store;
    this.statePath = opts.statePath ?? path.resolve("./storage/recap-sheet/state.json");
    this.batch = Math.max(1, opts.batch ?? 10);
    this.idleMs = Math.max(60_000, opts.idleMs ?? 10 * 60_000);
    this.lang = opts.lang ?? "vi";
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? ((m) => console.log(`[${this.logName()}] ${m}`));
    this.state = this.load();
    this.hooks = {
      acceptResult: (task, _entryId, tmp, meta) => this.acceptResult(task, tmp, meta),
      onComplete: (task) => this.onComplete(task),
      onFail: (task, kind, error) => this.onFail(task, kind, error),
    };
  }

  /** Việc recap luôn "còn sống" (không bị sweepOrphanTasks xoá — không có job nào trong bot theo dõi). */
  isTaskLive(taskId: string): boolean {
    const kind = this.store.get(taskId)?.kind;
    return kind !== undefined && this.ownsKind(kind);
  }

  /** Loại việc của bộ điều phối này (lớp con — vd chuỗi short — có loại riêng). */
  /** Còn cần video gốc của link `key` (link đang trong hàng, chưa xong / lỗi hẳn) — cho `sourceInUse` của bộ điều phối kia. */
  needsSource(key: string): boolean {
    return this.state.items[key]?.status === "queued";
  }

  /** Thứ tự lấy link mới từ sheet (mặc định từ trên xuống). */
  protected sheetOrder(parts: SheetPart[]): SheetPart[] {
    return parts;
  }

  protected kinds(): readonly string[] {
    return [RECAP_KIND];
  }

  ownsKind(kind: string): boolean {
    return this.kinds().includes(kind);
  }

  /** Mã việc của 1 link (lớp con dùng tiền tố riêng — không trùng việc recap dài của cùng link). */
  protected itemTaskId(key: string): string {
    return recapTaskId(key);
  }

  /** Tên trong log. */
  protected logName(): string {
    return "recap-sheet";
  }

  /** Mục "đã xếp" mà mất việc trong hàng đợi (bot điều phối khởi động lại / xoá việc) → xếp lại. */
  protected lostTask(it: RecapItem): boolean {
    return !this.liveTask(it.taskId);
  }

  /** Số việc của bộ điều phối này đang chờ worker nhận. */
  protected pendingCount(): number {
    return this.store.list({ status: "pending" }).filter((t) => this.ownsKind(t.kind)).length;
  }

  items(): RecapItem[] {
    return Object.values(this.state.items);
  }

  /** Tra link video gốc (mọi dạng link của cùng video — linkKey) → trạng thái + link video recap trong sổ. */
  lookup(link: string): RecapLookup {
    return ledgerLookup(this.state.items, link, (id) => this.store.get(id)?.status);
  }

  /**
   * Bỏ các link LỖI khỏi sổ → lần đọc sheet kế coi là link mới, recap lại (đọc sheet ngay, không đợi idleMs). `includeUnavailable`:
   * cả link video gốc không còn (mặc định giữ — chạy lại vẫn lỗi, lại báo ❌ vào nhóm). Link bị đánh "unavailable" nhầm vì YouTube
   * giới hạn tốc độ máy tải (lỗi tạm — fetchErrorRateLimited) thì luôn bỏ để recap lại. Trả về số link.
   */
  retryFailed(includeUnavailable = false): number {
    const drop = this.items().filter(
      (it) => it.status === "failed" && (includeUnavailable || !/^unavailable\b/.test(it.error ?? "") || fetchErrorRateLimited(it.error)),
    );
    if (!drop.length) return 0;
    for (const it of drop) delete this.state.items[it.key];
    this.state.lastReadNew = true;
    this.save();
    this.log(`khởi động: bỏ ${drop.length} link lỗi khỏi sổ để recap lại (${drop.map((it) => `dòng ${it.row}`).join(", ")}).`);
    return drop.length;
  }

  /** Kiểm mỗi `everyMs` (mặc định 1 phút); lần đầu sau 15 giây. */
  start(everyMs = 60_000): void {
    if (this.timer) return;
    const mode = this.opts.retryFailedOnStart ?? "default";
    if (mode !== "off") this.retryFailed(mode === "all");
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
      // Lâu chưa đọc sheet (hàng đợi bận nên chưa đọc lô mới) → đọc chỉ để đồng bộ số dòng; lần đọc lô bên dưới dùng lại.
      let synced: SheetPart[] | null = null;
      if (this.now() - this.syncedAt >= (this.opts.syncMs ?? 30 * 60_000)) {
        synced = await this.readSheet().catch((err) => {
          this.log(`đọc sheet để đồng bộ số dòng lỗi: ${err instanceof Error ? err.message : err}`);
          return null;
        });
        if (synced) this.syncRows(synced);
      }
      const pending = this.pendingCount();
      if (this.opts.fetcher) {
        await this.reroute();
        await this.pumpFetches();
        // Còn link chưa gửi máy tải / đã đủ video chờ sẵn cho các luồng → chưa đọc lô mới.
        const queued = this.items().filter((it) => it.status === "queued");
        if (queued.some((it) => it.fetch?.status === "idle")) return 0;
        if (this.pendingCount() + queued.filter((it) => it.fetch?.status === "waiting").length >= this.lanes()) return 0;
      } else if (pending > 0) return 0;
      const lost = this.items().filter((it) => it.status === "queued" && this.lostTask(it) && it.fetch?.status !== "idle" && it.fetch?.status !== "waiting");
      if (lost.length) {
        for (const it of lost) delete it.fetch; // máy tải hỏi lại (còn file thì xong ngay)
        await this.enqueue(lost.slice(0, this.batch));
        this.log(`xếp lại ${Math.min(lost.length, this.batch)} link đã xếp mà mất việc (bot điều phối khởi động lại / xoá việc).`);
        return Math.min(lost.length, this.batch);
      }
      const t = this.now();
      if (!this.state.lastReadNew && t - this.state.lastReadAt < this.idleMs) return 0;
      let parts: SheetPart[];
      try {
        parts = synced ?? (await this.readSheet());
        if (!synced) this.syncRows(parts);
      } catch (err) {
        this.state.lastReadAt = t;
        this.state.lastReadNew = false;
        this.save();
        this.log(`đọc sheet lỗi (thử lại sau ${Math.round(this.idleMs / 60_000)} phút): ${err instanceof Error ? err.message : err}`);
        return 0;
      }
      const fresh = this.sheetOrder(parts).filter((p) => !this.state.items[p.key]);
      const take = fresh.slice(0, this.batch);
      this.state.lastReadAt = t;
      this.state.lastReadNew = take.length > 0;
      if (take.length) {
        await this.enqueue(
          take.map((p) => ({ ...p, taskId: this.itemTaskId(p.key), status: "queued" as const, queuedAt: t, updatedAt: t })),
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

  /** Đọc sheet (không đổi sổ) — để nút "🔎 Tìm link recap" biết link có trên sheet / ở dòng nào. */
  readSheet(): Promise<SheetPart[]> {
    return (this.opts.readSheet ?? (() => fetchRecapSheet(this.opts.sheetUrl, this.opts.tab ?? "film recap")))();
  }

  /** Cập nhật số dòng / tên / nhãn tập / số phần / ghi chú của link đã có trong sổ theo sheet vừa đọc. Trả về số link đổi. */
  syncRows(parts: SheetPart[]): number {
    this.syncedAt = this.now();
    const moved: string[] = [];
    let changed = 0;
    for (const p of parts) {
      const it = this.state.items[p.key];
      if (!it) continue;
      const next = { row: p.row, title: p.title, episode: p.episode, partIndex: p.partIndex, partCount: p.partCount, note: p.note };
      if ((Object.keys(next) as (keyof typeof next)[]).every((k) => it[k] === next[k])) continue;
      if (it.row !== p.row) moved.push(`${it.row}→${p.row}`);
      Object.assign(it, next);
      if (!p.episode) delete it.episode;
      changed++;
    }
    if (changed) {
      this.save();
      this.log(`đồng bộ sổ với sheet: ${changed} link cập nhật${moved.length ? ` (đổi dòng ${moved.slice(0, 15).join(", ")}${moved.length > 15 ? ", …" : ""})` : ""}.`);
    }
    return changed;
  }

  protected liveTask(taskId: string): boolean {
    const st = this.store.get(taskId)?.status;
    return st === "pending" || st === "leased" || st === "done";
  }

  private lanes(): number {
    return Math.max(1, Math.floor(this.opts.lanes?.() ?? 1));
  }

  /**
   * Đưa vào sổ + giao việc. Có máy tải mà link cần tải trước → chưa giao: đánh dấu idle, pumpFetches gửi máy tải theo số luồng,
   * có video mới giao (dispatch).
   */
  private async enqueue(items: RecapItem[], parts?: SheetPart[]): Promise<void> {
    const byKey = new Map(parts?.map((p) => [p.key, p]));
    const direct: RecapItem[] = [];
    for (const it of items) {
      // Số phần đã biết của phim có thể tăng khi đọc lại sheet → gợi ý theo lần đọc mới nhất.
      const p = byKey.get(it.key);
      if (p) Object.assign(it, { title: p.title, episode: p.episode, partIndex: p.partIndex, partCount: p.partCount, note: p.note, row: p.row });
      this.state.items[it.key] = it;
      if (this.opts.fetcher?.wants(it.link)) it.fetch = { status: "idle" };
      else direct.push(it);
    }
    await this.dispatch(direct);
    if (this.opts.fetcher) await this.pumpFetches();
  }

  /**
   * Việc giao worker tự tải trước khi bật máy tải (mục chưa có `fetch`): chưa ai nhận, hoặc worker đang đợi cookies → huỷ việc,
   * đánh dấu idle để pumpFetches đưa qua máy tải. Trả về số việc rút lại.
   */
  async reroute(): Promise<number> {
    const f = this.opts.fetcher;
    if (!f) return 0;
    const stuck = new Set(this.opts.waitingCookies?.() ?? []);
    const moved: RecapItem[] = [];
    for (const it of this.items()) {
      if (it.status !== "queued" || !f.wants(it.link)) continue;
      // Chưa qua máy tải, hoặc bản cũ đã bỏ máy tải (skipped) → worker tự tải: chưa ai nhận / worker đứng đợi cookies → rút lại.
      if (it.fetch && it.fetch.status !== "skipped") continue;
      const t = this.store.get(it.taskId);
      if (!t || (t.payload as RecapTaskPayload | null)?.source) continue;
      const waiting = t.status === "leased" && stuck.has(t.taskId);
      if (t.status !== "pending" && !waiting) continue;
      await this.store.cancelTask(t.taskId);
      it.fetch = { status: "idle" };
      moved.push(it);
    }
    if (moved.length) {
      this.save();
      this.log(`rút ${moved.length} việc (chưa ai nhận / worker đang đợi cookies) → đưa qua máy tải: ${moved.map((it) => `dòng ${it.row}`).join(", ")}.`);
    }
    return moved.length;
  }

  /**
   * Máy tải: hỏi trạng thái video đang tải (xong → giao việc; video không còn → báo lỗi; lỗi khác / quá lâu → giao worker tự tải),
   * rồi gửi thêm link cho đủ số video chờ sẵn = số luồng (đang tải + đã có mà việc chưa ai nhận).
   */
  private async pumpFetches(): Promise<void> {
    const f = this.opts.fetcher;
    if (!f) return;
    const queued = () => this.items().filter((it) => it.status === "queued" && it.fetch);
    for (const it of queued().filter((x) => x.fetch!.status === "waiting")) {
      let job: FetchJobView | null = null;
      try {
        job = it.fetch!.id ? await f.status(it.fetch!.id, it.fetch!.server) : null;
        if (!job) job = await f.request(it.link); // máy tải khởi động lại / mất việc → gửi lại
      } catch (err) {
        it.fetch!.error = err instanceof Error ? err.message : String(err);
      }
      await this.onFetchState(it, job);
    }
    // Chờ sẵn = video máy tải đang tải + việc recap đã giao mà chưa worker nào nhận.
    let buffered = queued().filter((it) => it.fetch!.status === "waiting").length + this.pendingCount();
    const idle = queued()
      .filter((it) => it.fetch!.status === "idle" && (it.fetch!.retryAt ?? 0) <= this.now())
      .sort((a, b) => a.queuedAt - b.queuedAt || a.row - b.row);
    for (const it of idle) {
      if (buffered >= this.lanes()) break;
      const prev = it.fetch!;
      it.fetch = { status: "waiting", requestedAt: this.now(), firstAt: prev.firstAt ?? this.now(), ...(prev.failures ? { failures: prev.failures } : {}) };
      buffered++;
      let job: FetchJobView | null = null;
      try {
        job = await f.request(it.link);
        this.log(`nhờ máy tải ${job.server ?? ""} tải video gốc dòng ${it.row} (${job.id}): ${it.link}`);
      } catch (err) {
        it.fetch.error = err instanceof Error ? err.message : String(err);
        this.log(`gửi máy tải lỗi (thử lại lượt sau): ${it.fetch.error}`);
      }
      await this.onFetchState(it, job);
    }
    this.save();
  }

  private async onFetchState(it: RecapItem, job: FetchJobView | null): Promise<void> {
    const st = it.fetch!;
    if (job) {
      st.id = job.id;
      if (job.server) st.server = job.server;
      if (job.status === "done") {
        Object.assign(st, { status: "ready", info: job.info, size: job.size, error: undefined });
        this.log(`máy tải xong video gốc dòng ${it.row} (${((job.size ?? 0) / 1e6).toFixed(0)} MB) → giao việc recap.`);
        await this.dispatch([it]);
        return;
      }
      if (job.status === "failed") {
        if (fetchErrorUnavailable(job.error)) {
          st.status = "skipped";
          await this.removeSource(it);
          await this.failItem(it, `unavailable: video gốc không còn tải được (máy tải): ${(job.error ?? "").split("\n")[0]}`);
          return;
        }
        const err = (job.error ?? "").split("\n")[0];
        st.error = job.error;
        st.failures = (st.failures ?? 0) + 1;
        if (fetchErrorBotCheck(job.error)) await this.warnBotCheck(st.server, err);
        // Máy tải lỗi (vd YouTube chặn "not a bot"): KHÔNG giao worker tự tải — đợi rồi nhờ máy tải tải lại, tới khi được.
        const retryMs = this.opts.fetcher?.retryMs ?? 10 * 60_000;
        Object.assign(st, { status: "idle", retryAt: this.now() + retryMs });
        this.log(`máy tải lỗi dòng ${it.row} (lần ${st.failures}) → ${Math.round(retryMs / 60_000)} phút sau nhờ tải lại: ${err}`);
        return;
      }
    }
    // Đang tải / xếp hàng ở máy tải lâu cũng cứ đợi (máy tải tự huỷ lượt tải quá 2 giờ → báo lỗi → nhờ lại) — không giao worker tự tải.
  }

  /** Máy tải → lúc báo nhóm gần nhất "bị YouTube chặn" (mỗi máy tối đa 1 lần / 2 giờ). */
  private readonly botCheckWarned = new Map<string, number>();

  private async warnBotCheck(server: string | undefined, err: string): Promise<void> {
    const name = server ?? "máy tải";
    const last = this.botCheckWarned.get(name);
    if (last !== undefined && this.now() - last < 2 * 3600_000) return;
    this.botCheckWarned.set(name, this.now());
    const every = Math.round((this.opts.fetcher?.retryMs ?? 600_000) / 60_000);
    if (fetchErrorRateLimited(err)) {
      await this.send(`⚠️ Máy tải ${name} bị YouTube giới hạn tốc độ (thường tới ~1 giờ): ${err.slice(0, 160)} — không cần làm gì, bot tự nhờ tải lại mỗi ${every} phút.`);
      return;
    }
    await this.send(
      `⚠️ Máy tải ${name} bị YouTube chặn (${err.slice(0, 160)}) — cần cookie cho máy tải: đặt FETCH_SERVER_COOKIES_BROWSER (trình duyệt đăng nhập tài khoản YouTube phụ) hoặc FETCH_SERVER_COOKIES trong .env máy tải rồi khởi động lại fetch-server. Bot tự nhờ tải lại mỗi ${Math.round((this.opts.fetcher?.retryMs ?? 600_000) / 60_000)} phút.`,
    );
  }

  /** Báo máy tải xoá video gốc (đã có video recap / việc lỗi hẳn). Lỗi chỉ log. */
  protected async removeSource(it: RecapItem): Promise<void> {
    if (!this.opts.fetcher || !it.fetch?.id) return;
    if (this.opts.sourceInUse?.(it.key)) {
      this.log(`giữ video gốc ${it.fetch.id} ở máy tải (bên recap khác còn dùng link dòng ${it.row})`);
      return;
    }
    await this.opts.fetcher.remove(it.fetch.id, it.fetch.server).catch((err) => this.log(`không báo được máy tải xoá ${it.fetch!.id}: ${err instanceof Error ? err.message : err}`));
  }

  /** Thêm việc recap vào hàng đợi worker (kèm video gốc nếu máy tải đã có). */
  protected async dispatch(items: RecapItem[]): Promise<void> {
    if (!items.length) return;
    const tasks = items.map((it) => {
      const payload: RecapTaskPayload = { link: it.link, lang: this.lang, extra: "", hints: recapHints(it) };
      if (it.fetch?.status === "ready" && it.fetch.id && this.opts.fetcher) {
        payload.source = this.opts.fetcher.source({ id: it.fetch.id, server: it.fetch.server, status: "done", info: it.fetch.info, size: it.fetch.size });
      }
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

  protected itemOf(task: DistTask): RecapItem | undefined {
    const key = (task.meta as { key?: unknown } | null)?.key;
    return typeof key === "string" ? this.state.items[key] : undefined;
  }

  protected async acceptResult(task: DistTask, tmp: string, meta: ResultMeta): Promise<void> {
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

  protected async onComplete(task: DistTask): Promise<void> {
    const item = this.itemOf(task);
    if (!item || !item.url) return;
    item.status = "done";
    item.updatedAt = this.now();
    this.save();
    await this.removeSource(item);
    if (!item.notified) {
      await this.send(recapDoneMessage(item));
      item.notified = true;
      this.save();
    }
  }

  protected async onFail(task: DistTask, kind: FailKind, error: string): Promise<void> {
    const item = this.itemOf(task);
    if (!item) return;
    const st = this.store.get(task.taskId)?.status;
    // Worker không kéo được video gốc từ máy tải (máy tải mất file / không với tới) → rút việc, nhờ máy tải tải lại (worker không tự tải).
    if (error.startsWith(SOURCE_MISSING) && this.opts.fetcher && item.status === "queued") {
      if (st === "pending" || st === "blocked") await this.store.cancelTask(task.taskId);
      const retryMs = this.opts.fetcher.retryMs ?? 10 * 60_000;
      item.fetch = { status: "idle", retryAt: this.now() + retryMs, ...(item.fetch?.firstAt ? { firstAt: item.fetch.firstAt } : {}), error: error.slice(0, 500) };
      item.updatedAt = this.now();
      this.save();
      this.log(`worker không kéo được video gốc dòng ${item.row} → ${Math.round(retryMs / 60_000)} phút sau nhờ máy tải tải lại: ${error.split("\n")[0].slice(0, 200)}`);
      return;
    }
    // Còn lượt thử (pending lại) / tài khoản hết lượt (trả lại hàng đợi) → chưa báo.
    if (st !== "failed" && st !== "blocked") return;
    if (st === "blocked") await this.store.cancelTask(task.taskId);
    await this.removeSource(item);
    await this.failItem(item, `${kind}: ${error.split("\n")[0].slice(0, 500)}`);
  }

  protected async failItem(item: RecapItem, error: string): Promise<void> {
    item.status = "failed";
    item.error = error;
    item.updatedAt = this.now();
    this.save();
    const label = partLabel(item);
    await this.send(`❌ Recap lỗi — phim ${item.title || "(chưa có tên)"}${label ? ` ${label}` : ""} (dòng ${item.row}): ${item.error}\n${item.link}`);
  }

  protected async send(text: string): Promise<void> {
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

  protected save(): void {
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
    fetcher: sourceFetcherFromEnv(),
    retryFailedOnStart: (["all", "off"] as const).find((m) => m === process.env.RECAP_RETRY_FAILED?.trim()) ?? "default",
  };
}
