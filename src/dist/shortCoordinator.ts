/**
 * Bot điều phối CHUỖI SHORT 90 giây theo 1 trang Google Sheet riêng (RECAP_SHORT_TAB, cùng bố cục trang "film recap") — 2 bước:
 *   1. Mỗi link (video dài) → 1 việc "recap-short-outline": worker đọc lời thoại cả video, nộp outline.json (dàn ý: chia video
 *      thành N short theo mạch truyện — src/recap/shortOutline.ts).
 *   2. Bot đọc dàn ý → N việc "recap-short": mỗi việc 1 đoạn [start, end] của video gốc + bối cảnh chung của phim; worker cắt đúng
 *      đoạn đó từ máy tải (không kéo cả video) rồi làm 1 short → nộp video → bot gửi nhóm "🎬 Short <phim> k/N: <link>".
 * Dùng chung với recap dài (RecapSheetDispatcher): đọc sheet theo lô, máy tải tải trước video gốc, sổ riêng
 * (storage/recap-short/state.json). Video gốc giữ ở máy tải tới khi MỌI short của video xong / lỗi hẳn.
 * Skill riêng (skills/recap-short) — recap dài (skill recap-phim, loại việc "recap") không đổi.
 * Lỗi: dàn ý lỗi hết lượt thử → cả link lỗi; 1 short lỗi hết lượt thử → báo short đó, các short khác vẫn làm; khởi động lại bot
 * → làm lại các short lỗi (giữ short đã xong), link lỗi ở bước dàn ý thì lập dàn ý lại.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ResultMeta } from "./api";
import type { DistTask, FailKind } from "./taskStore";
import { RECAP_PROVIDER, RecapSheetDispatcher, SOURCE_MISSING, type RecapItem, type RecapSheetOptions, type RecapTaskPayload } from "./recapCoordinator";
import { fetchRecapSheet, partLabel, recapHints, type SheetPart } from "../recap/sheet";
import { formatSeconds, parseShortOutline, shortContext, type ShortOutline } from "../recap/shortOutline";
import { sourceFetcherFromEnv } from "../fetch/fetchClient";

export const SHORT_OUTLINE_KIND = "recap-short-outline";
export const SHORT_KIND = "recap-short";
export const SHORT_GROUP = "recap-short";

/** Payload việc short gửi worker (thêm `short` vào payload recap). */
export interface ShortTaskPayload extends RecapTaskPayload {
  short?: { index: number; count: number; start: number; end: number; context: string };
}

export interface ShortEntry {
  index: number;
  start: number;
  end: number;
  title: string;
  taskId: string;
  status: "queued" | "done" | "failed";
  url?: string;
  error?: string;
  notified?: boolean;
  costUsd?: number;
  minutes?: number;
  updatedAt: number;
}

/** Mục sổ chuỗi short: link video dài + dàn ý + từng short. `taskId` = việc lập dàn ý. */
export interface ShortItem extends RecapItem {
  outline?: ShortOutline;
  shorts?: ShortEntry[];
}

export function shortOutlineTaskId(key: string): string {
  return `short_${createHash("sha1").update(key).digest("hex").slice(0, 16)}`;
}

export function shortTaskId(outlineTaskId: string, index: number): string {
  return `${outlineTaskId}_${String(index).padStart(2, "0")}`;
}

/** "🎬 Short <phim> [nhãn] k/N: <link>". */
export function shortDoneMessage(it: Pick<RecapItem, "title" | "episode" | "partIndex" | "partCount" | "videoTitle">, e: Pick<ShortEntry, "index" | "url">, count: number): string {
  const label = partLabel(it);
  return `🎬 Short ${it.title || it.videoTitle || "(chưa có tên)"}${label ? ` ${label}` : ""} ${e.index}/${count}: ${e.url}`;
}

export class ShortSheetDispatcher extends RecapSheetDispatcher {
  /**
   * Chuỗi short lấy phim TỪ CUỐI danh sách lên (phim dưới cùng trước); trong 1 phim vẫn làm phần 1 → phần cuối để chuỗi short
   * ra đúng thứ tự truyện. Phim = các dòng liền nhau, bắt đầu ở dòng có partIndex 1.
   */
  protected sheetOrder(parts: SheetPart[]): SheetPart[] {
    const films: SheetPart[][] = [];
    for (const p of parts) {
      if (p.partIndex === 1 || !films.length) films.push([]);
      films[films.length - 1].push(p);
    }
    return films.reverse().flat();
  }

  protected kinds(): readonly string[] {
    return [SHORT_OUTLINE_KIND, SHORT_KIND];
  }

  protected logName(): string {
    return "recap-short";
  }

  protected itemTaskId(key: string): string {
    return shortOutlineTaskId(key);
  }

  shortItems(): ShortItem[] {
    return this.items() as ShortItem[];
  }

  /** Chưa có dàn ý → việc dàn ý mất; có dàn ý → còn short chưa xong mà mất việc. */
  protected lostTask(it: RecapItem): boolean {
    const s = (it as ShortItem).shorts;
    if (!s) return !this.liveTask(it.taskId);
    return s.some((e) => e.status === "queued" && !this.liveTask(e.taskId));
  }

  /**
   * Khởi động lại: link lỗi ở bước dàn ý → bỏ khỏi sổ (đọc sheet lại là lập dàn ý lại); link đã có dàn ý → chỉ làm lại các short lỗi
   * (short đã xong giữ nguyên). Video gốc không còn ("unavailable") giữ nguyên lỗi trừ khi `includeUnavailable`.
   */
  retryFailed(includeUnavailable = false): number {
    let dropped = 0;
    let reopened = 0;
    for (const it of this.shortItems()) {
      if (it.status !== "failed" || (!includeUnavailable && /^unavailable\b/.test(it.error ?? ""))) continue;
      if (!it.shorts) {
        delete this.state.items[it.key];
        dropped++;
        continue;
      }
      for (const e of it.shorts.filter((x) => x.status === "failed")) {
        e.status = "queued";
        delete e.error;
        delete e.notified;
      }
      it.status = "queued";
      delete it.error;
      delete it.fetch; // video gốc đã xoá ở máy tải → nhờ tải lại
      reopened++;
    }
    if (!dropped && !reopened) return 0;
    this.state.lastReadNew = true;
    this.save();
    this.log(`khởi động: làm lại ${dropped} link lỗi ở bước dàn ý, ${reopened} link có short lỗi.`);
    return dropped + reopened;
  }

  /** Chưa có dàn ý → việc lập dàn ý; có rồi → các short chưa xong (chưa có việc). Kèm video gốc nếu máy tải đã có. */
  protected async dispatch(items: RecapItem[]): Promise<void> {
    if (!items.length) return;
    const tasks = [];
    for (const it of items as ShortItem[]) {
      const base: RecapTaskPayload = { link: it.link, lang: this.lang, extra: "", hints: recapHints(it) };
      if (it.fetch?.status === "ready" && it.fetch.id && this.opts.fetcher) {
        base.source = this.opts.fetcher.source({ id: it.fetch.id, server: it.fetch.server, status: "done", info: it.fetch.info, size: it.fetch.size });
      }
      if (!it.shorts) {
        tasks.push({
          taskId: it.taskId, kind: SHORT_OUTLINE_KIND, group: SHORT_GROUP, provider: RECAP_PROVIDER, payload: base,
          meta: { key: it.key }, priority: [it.queuedAt, it.row, 0], maxAttempts: 2,
        });
        continue;
      }
      const count = it.shorts.length;
      for (const e of it.shorts) {
        if (e.status !== "queued" || this.liveTask(e.taskId)) continue;
        const payload: ShortTaskPayload = {
          ...base,
          short: {
            index: e.index, count, start: e.start, end: e.end,
            context: shortContext(it.outline!, { index: e.index, count, partIndex: it.partIndex, partCount: it.partCount }),
          },
        };
        tasks.push({
          taskId: e.taskId, kind: SHORT_KIND, group: SHORT_GROUP, provider: RECAP_PROVIDER, payload,
          meta: { key: it.key, index: e.index }, priority: [it.queuedAt, it.row, e.index], maxAttempts: 2,
        });
      }
    }
    if (!tasks.length) return;
    await this.store.removeTasks(tasks.map((t) => t.taskId).filter((id) => !this.liveTask(id)));
    await this.store.addTasks(tasks);
    this.save();
  }

  private entryOf(task: DistTask): { item: ShortItem; entry?: ShortEntry } | undefined {
    const item = this.itemOf(task) as ShortItem | undefined;
    if (!item) return undefined;
    if (task.kind !== SHORT_KIND) return { item };
    const index = (task.meta as { index?: unknown } | null)?.index;
    return { item, entry: item.shorts?.find((e) => e.index === index) };
  }

  protected async acceptResult(task: DistTask, tmp: string, meta: ResultMeta): Promise<void> {
    const found = this.entryOf(task);
    if (!found) throw new Error(`việc ${task.taskId} không có trong sổ short`);
    const { item, entry } = found;
    const info = (meta.info ?? {}) as { videoTitle?: unknown; costUsd?: unknown; minutes?: unknown };
    if (typeof info.videoTitle === "string") item.videoTitle = info.videoTitle.slice(0, 300);
    if (task.kind === SHORT_OUTLINE_KIND) {
      if (meta.bytes > 1024 * 1024) throw new Error("outline.json quá lớn");
      const outline = parseShortOutline(await fs.promises.readFile(tmp, "utf-8"));
      // Nộp lại dàn ý (worker nộp 2 lần) khi đã có short xong → giữ dàn ý cũ (không đổi số short giữa chừng).
      if (item.shorts?.some((e) => e.status !== "queued")) return;
      item.outline = outline;
      item.shorts = outline.shorts.map((s, i) => ({
        index: i + 1, start: s.start, end: s.end, title: s.title, taskId: shortTaskId(item.taskId, i + 1), status: "queued" as const, updatedAt: this.now(),
      }));
      if (typeof info.costUsd === "number") item.costUsd = info.costUsd;
      item.updatedAt = this.now();
      this.save();
      return;
    }
    if (!entry) throw new Error(`việc ${task.taskId} không khớp short nào trong dàn ý`);
    if (meta.bytes < 100_000) throw new Error(`video short quá nhỏ (${meta.bytes} byte)`);
    const publish = this.opts.publish ?? (async (file: string, n: string) => (await import("../files/fileServer")).publishFileTemporarily(file, n).then((r) => r.url));
    entry.url = await publish(tmp, `${task.taskId}.${meta.ext || "mp4"}`);
    if (typeof info.costUsd === "number") entry.costUsd = info.costUsd;
    if (typeof info.minutes === "number") entry.minutes = info.minutes;
    entry.updatedAt = this.now();
    this.save();
  }

  protected async onComplete(task: DistTask): Promise<void> {
    const found = this.entryOf(task);
    if (!found) return;
    const { item, entry } = found;
    if (task.kind === SHORT_OUTLINE_KIND) {
      if (!item.shorts || !item.outline) return;
      const o = item.outline;
      await this.send(
        `📝 Dàn ý ${item.title || o.film}${partLabel(item) ? ` ${partLabel(item)}` : ""}: ${item.shorts.length} short (ngôi ${o.narration === "first" ? "thứ nhất" : "thứ ba"}) — ` +
          item.shorts.map((e) => `${e.index}. ${formatSeconds(e.start)}–${formatSeconds(e.end)}${e.title ? ` ${e.title}` : ""}`).join("; "),
      );
      await this.dispatch([item]);
      return;
    }
    if (!entry || !entry.url || entry.status === "done") return;
    entry.status = "done";
    entry.updatedAt = this.now();
    this.save();
    if (!entry.notified) {
      await this.send(shortDoneMessage(item, entry, item.shorts!.length));
      entry.notified = true;
      this.save();
    }
    await this.finishIfDone(item);
  }

  protected async onFail(task: DistTask, kind: FailKind, error: string): Promise<void> {
    const found = this.entryOf(task);
    if (!found) return;
    const { item, entry } = found;
    const st = this.store.get(task.taskId)?.status;
    // Không kéo / cắt được video gốc từ máy tải → rút mọi việc chưa ai nhận của link này, nhờ máy tải tải lại; có video lại thì giao lại.
    if (error.startsWith(SOURCE_MISSING) && this.opts.fetcher && item.status === "queued") {
      const ids = [item.taskId, ...(item.shorts ?? []).map((e) => e.taskId)];
      for (const id of ids) {
        const s = this.store.get(id)?.status;
        if (s === "pending" || s === "blocked") await this.store.cancelTask(id);
      }
      if (item.fetch?.status !== "idle" && item.fetch?.status !== "waiting") {
        const retryMs = this.opts.fetcher.retryMs ?? 10 * 60_000;
        item.fetch = { status: "idle", retryAt: this.now() + retryMs, ...(item.fetch?.firstAt ? { firstAt: item.fetch.firstAt } : {}), error: error.slice(0, 500) };
        this.log(`worker không lấy được video gốc dòng ${item.row} → ${Math.round(retryMs / 60_000)} phút sau nhờ máy tải tải lại: ${error.split("\n")[0].slice(0, 200)}`);
      }
      item.updatedAt = this.now();
      this.save();
      return;
    }
    if (st !== "failed" && st !== "blocked") return;
    if (st === "blocked") await this.store.cancelTask(task.taskId);
    const why = `${kind}: ${error.split("\n")[0].slice(0, 500)}`;
    if (task.kind === SHORT_OUTLINE_KIND || !entry) {
      await this.removeSource(item);
      await this.failItem(item, why);
      return;
    }
    entry.status = "failed";
    entry.error = why;
    entry.updatedAt = this.now();
    this.save();
    const label = partLabel(item);
    await this.send(`❌ Short lỗi — phim ${item.title || "(chưa có tên)"}${label ? ` ${label}` : ""} short ${entry.index}/${item.shorts!.length} (dòng ${item.row}): ${why}\n${item.link}`);
    await this.finishIfDone(item);
  }

  /** Mọi short đã xong / lỗi hẳn → chốt link (done nếu không short nào lỗi), báo tổng kết, xoá video gốc ở máy tải. */
  private async finishIfDone(item: ShortItem): Promise<void> {
    const s = item.shorts ?? [];
    if (!s.length || s.some((e) => e.status === "queued") || item.status !== "queued") return;
    const failed = s.filter((e) => e.status === "failed");
    item.status = failed.length ? "failed" : "done";
    item.url = s.find((e) => e.url)?.url;
    if (failed.length) item.error = `${failed.length}/${s.length} short lỗi: ${failed.map((e) => e.index).join(", ")}`;
    item.updatedAt = this.now();
    item.notified = true;
    this.save();
    await this.removeSource(item);
    const label = partLabel(item);
    await this.send(
      `✅ Xong chuỗi short ${item.title || "(chưa có tên)"}${label ? ` ${label}` : ""}: ${s.length - failed.length}/${s.length} short` +
        (failed.length ? ` (lỗi: ${failed.map((e) => e.index).join(", ")} — khởi động lại bot điều phối sẽ làm lại)` : ""),
    );
  }
}

/**
 * Cấu hình từ .env: null khi chưa đặt RECAP_SHORT_TAB (tên trang sheet chuỗi short) hoặc chưa có link sheet.
 * RECAP_SHORT_TAB được trùng trang recap dài ("film recap"): sổ riêng → mọi link của trang được làm chuỗi short (thứ tự: sheetOrder),
 * độc lập với recap dài.
 */
export function shortSheetOptionsFromEnv(store: RecapSheetOptions["store"], fetcher = sourceFetcherFromEnv()): RecapSheetOptions | null {
  const tab = process.env.RECAP_SHORT_TAB?.trim();
  const sheetUrl = (process.env.RECAP_SHORT_SHEET_URL || process.env.RECAP_SHEET_URL)?.trim();
  if (!tab || !sheetUrl) return null;
  return {
    store,
    sheetUrl,
    tab,
    // Sai tên trang → báo lỗi, không đọc nhầm trang đầu tiên (Google tự trả trang đầu khi sai tên).
    readSheet: () => fetchRecapSheet(sheetUrl, tab, fetch, { requireTab: true }),
    lang: "vi",
    // 1 video dài = nhiều short → mỗi lần chỉ lấy ít link.
    batch: Number(process.env.RECAP_SHORT_BATCH ?? 1) || 1,
    idleMs: (Number(process.env.RECAP_SHEET_IDLE_MIN ?? 10) || 10) * 60_000,
    statePath: path.resolve("./storage/recap-short/state.json"),
    fetcher,
    retryFailedOnStart: (["all", "off"] as const).find((m) => m === process.env.RECAP_RETRY_FAILED?.trim()) ?? "default",
  };
}
