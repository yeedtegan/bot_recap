/**
 * Báo cáo hàng chờ tải của các máy tải (scripts/fetch-status.ts): mỗi máy — đang tải (đã tải bao nhiêu, bao lâu), đang chờ (thứ
 * tự), đã tải chờ worker kéo, lỗi; kèm phần sổ bot điều phối (storage/recap-sheet/state.json) nếu chạy trên máy bot.
 */
import type { FetchQueueView, FetchJobListItem } from "./fetchServer";
import type { FetchServerConfig } from "./fetchClient";
import type { RecapItem } from "../dist/recapCoordinator";
import type { DistTask } from "../dist/taskStore";

/** Kết quả hỏi 1 máy tải: view (GET /fetch) hoặc lỗi; oldCode = máy chạy code cũ chưa có GET /fetch. */
export interface FetchServerProbe {
  name: string;
  url: string;
  view?: FetchQueueView;
  error?: string;
  oldCode?: boolean;
}

const gb = (n = 0) => (n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : `${Math.round(n / 1e6)} MB`);

export function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m} phút`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} giờ ${m % 60} phút` : `${Math.floor(h / 24)} ngày`;
}

const hhmm = (t: number) => new Date(t).toLocaleTimeString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh", hour: "2-digit", minute: "2-digit" });

const label = (j: FetchJobListItem) => (j.title ? j.title.slice(0, 70) : j.url);

export interface FetchStatusOptions {
  /** Liệt kê hết việc đã tải / lỗi (mặc định: tối đa `limit`). */
  all?: boolean;
  limit?: number;
}

export function formatFetchServer(p: FetchServerProbe, now: number, opt: FetchStatusOptions = {}): string {
  const head = `🖥 ${p.name} (${p.url})`;
  if (p.oldCode) return `${head}\n   ⚠️ máy tải chạy code cũ (chưa có GET /fetch) — git pull rồi khởi động lại máy tải`;
  if (!p.view) return `${head}\n   ❌ không hỏi được: ${p.error ?? "?"}`;
  const v = p.view;
  const by = (s: FetchJobListItem["status"]) => v.jobs.filter((j) => j.status === s);
  const [dl, q, done, failed] = [by("downloading"), by("queued"), by("done"), by("failed")];
  const doneSize = done.reduce((n, j) => n + (j.size ?? 0), 0);
  const lines = [
    `${head} — tải ${v.concurrency} luồng${v.serveOnly ? " · CHỈ PHÁT FILE" : ""}`,
    `   ⬇️ đang tải ${dl.length} · ⏳ chờ tải ${q.length} · ✅ đã tải ${done.length} (${gb(doneSize)}) · ❌ lỗi ${failed.length}`,
  ];
  // Nguồn cookie (nhiều file / trình duyệt — lỗi thì máy tải tự chuyển nguồn kế).
  for (const c of v.cookies ?? []) {
    lines.push(
      `   🍪 ${c.current ? "▶ " : ""}${c.source}: ${c.ok ? "dùng được" : `lỗi, nghỉ tới ${c.badUntil ? hhmm(c.badUntil) : "?"} — ${(c.error ?? "").split("\n")[0].slice(0, 120)}`}${c.fails ? ` (lỗi ${c.fails} lần)` : ""}`,
    );
  }
  const limit = opt.all ? Infinity : opt.limit ?? 5;
  const more = (list: unknown[], shown: number) => (list.length > shown ? [`      … còn ${list.length - shown} việc (--all để xem hết)`] : []);
  for (const j of dl) lines.push(`   ⬇️ ${j.id}  ${gb(j.downloaded)}  đã ${ago(now - (j.startedAt ?? now))} — ${label(j)}`);
  // Hàng chờ luôn in hết: đây là thứ cần xem.
  for (const j of q) lines.push(`   ⏳ #${j.position ?? "?"} ${j.id}  chờ ${ago(now - j.queuedAt)} — ${label(j)}`);
  const d = done.slice(0, limit);
  for (const j of d) lines.push(`   ✅ ${j.id}  ${gb(j.size)}  xong ${ago(now - (j.finishedAt ?? now))} trước, worker hỏi lần cuối ${ago(now - j.lastAccess)} trước — ${label(j)}`);
  lines.push(...more(done, d.length));
  const f = failed.slice(0, limit);
  for (const j of f) lines.push(`   ❌ ${j.id}  ${ago(now - (j.finishedAt ?? now))} trước — ${(j.error ?? "?").split("\n").pop()!.slice(0, 160)}`);
  lines.push(...more(failed, f.length));
  return lines.join("\n");
}

/** Phần sổ bot điều phối: việc recap chưa xong đang ở bước máy tải, theo máy. */
export function formatFetchLedger(items: RecapItem[], now: number): string {
  const open = items.filter((i) => i.status === "queued" && i.fetch);
  const per = new Map<string, { waiting: number; ready: number }>();
  const retry: number[] = [];
  let skipped = 0;
  for (const i of open) {
    const f = i.fetch!;
    if (f.status === "waiting" || f.status === "ready") {
      const k = f.server ?? "(máy tải)";
      const c = per.get(k) ?? { waiting: 0, ready: 0 };
      c[f.status]++;
      per.set(k, c);
    } else if (f.status === "idle" && f.retryAt) retry.push(f.retryAt);
    else if (f.status === "skipped") skipped++;
  }
  const lines = ["📒 Sổ bot điều phối (việc recap chưa xong):"];
  if (!per.size && !retry.length && !skipped) lines.push("   không có việc nào đang ở máy tải");
  for (const [k, c] of [...per].sort()) lines.push(`   🖥 ${k}: nhờ tải chưa xong ${c.waiting} · đã tải, giao worker ${c.ready}`);
  if (retry.length) {
    const next = Math.min(...retry);
    lines.push(`   ⏸ máy tải lỗi, chờ nhờ tải lại: ${retry.length} (sớm nhất ${next <= now ? "ngay lượt tới" : hhmm(next)})`);
  }
  if (skipped) lines.push(`   ↪️ máy tải bỏ cuộc, worker tự tải: ${skipped}`);
  return lines.join("\n");
}

/** Hỏi hàng chờ 1 máy tải (GET /fetch). 404 → máy chạy code cũ. */
export async function probeFetchServer(s: FetchServerConfig): Promise<FetchServerProbe> {
  const base = s.url.replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/fetch`, { headers: { Authorization: `Bearer ${s.token}` }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return { name: s.name, url: base, oldCode: true };
    if (res.status === 401) return { name: s.name, url: base, error: "sai token (401)" };
    if (!res.ok) return { name: s.name, url: base, error: `HTTP ${res.status}` };
    return { name: s.name, url: base, view: (await res.json()) as FetchQueueView };
  } catch (err) {
    return { name: s.name, url: base, error: err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err) };
  }
}

/**
 * Video đã tải xong ở máy tải nhưng CHƯA giao worker (sổ: fetch ready, việc còn pending — chưa worker nào nhận), theo máy tải;
 * kèm: worker đang giữ bao nhiêu, video thừa ở máy tải (sổ không cần nữa — recap xong / lỗi mà chưa xoá), máy tải đã xong nhưng bot
 * chưa biết. `probes`: kết quả hỏi máy tải (máy code cũ / không hỏi được → bỏ phần đối chiếu máy đó).
 */
export function buildFetchBacklog(o: { items: RecapItem[]; tasks: DistTask[]; probes?: FetchServerProbe[]; now: number }): string {
  const { now } = o;
  const task = new Map(o.tasks.map((t) => [t.taskId, t]));
  const serverJob = new Map<string, FetchJobListItem>();
  for (const p of o.probes ?? []) for (const j of p.view?.jobs ?? []) serverJob.set(`${p.name}\u0000${j.id}`, j);
  const jobOf = (it: RecapItem) => (it.fetch?.id ? serverJob.get(`${it.fetch.server ?? ""}\u0000${it.fetch.id}`) : undefined);
  const sizeOf = (it: RecapItem) => it.fetch?.size ?? jobOf(it)?.size ?? 0;
  const name = (it: RecapItem) => `dòng ${it.row} · ${(it.title || it.link).slice(0, 60)}${it.partCount > 1 ? ` (phần ${it.partIndex}/${it.partCount})` : ""}`;

  const open = o.items.filter((i) => i.status === "queued");
  const ready = open.filter((i) => i.fetch?.status === "ready");
  const waitingWorker = ready.filter((i) => task.get(i.taskId)?.status === "pending");
  const held = ready.filter((i) => task.get(i.taskId)?.status === "leased");
  const noTask = ready.filter((i) => !["pending", "leased"].includes(task.get(i.taskId)?.status ?? ""));

  const time = new Date(now).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
  const total = waitingWorker.reduce((n, i) => n + sizeOf(i), 0);
  const lines = [
    `📦 Video đã tải ở máy tải, CHƯA giao worker — ${time}`,
    `Tổng: ${waitingWorker.length} video (${gb(total)}) · worker đang giữ (đang kéo / đang recap): ${held.length}`,
  ];
  const byServer = new Map<string, RecapItem[]>();
  for (const i of waitingWorker) byServer.set(i.fetch!.server ?? "(máy tải)", [...(byServer.get(i.fetch!.server ?? "(máy tải)") ?? []), i]);
  for (const [srv, list] of [...byServer].sort(([a], [b]) => a.localeCompare(b))) {
    lines.push("", `🖥 ${srv}: ${list.length} video (${gb(list.reduce((n, i) => n + sizeOf(i), 0))})`);
    for (const i of list.sort((a, b) => a.queuedAt - b.queuedAt || a.row - b.row)) {
      const t = task.get(i.taskId)!;
      const j = jobOf(i);
      const since = j?.finishedAt ? ` · tải xong ${ago(now - j.finishedAt)} trước` : "";
      const again = t.attempts > 0 ? ` · worker trả lại, chờ giao lại (đã thử ${t.attempts}/${t.maxAttempts})` : "";
      lines.push(`   • ${name(i)} · ${gb(sizeOf(i))}${since}${again}`);
    }
  }
  if (noTask.length) {
    lines.push("", `⚠️ Đã tải nhưng không có việc worker (lỗi / bị huỷ — khởi động lại bot để giao lại): ${noTask.length}`);
    for (const i of noTask) lines.push(`   • ${name(i)} · việc ${task.get(i.taskId)?.status ?? "không có"}`);
  }

  // Đối chiếu với máy tải (máy chạy code mới).
  const need = new Set(open.filter((i) => i.fetch?.id).map((i) => `${i.fetch!.server ?? ""}\u0000${i.fetch!.id}`));
  const known = new Set(open.filter((i) => i.fetch?.id && i.fetch.status === "waiting").map((i) => `${i.fetch!.server ?? ""}\u0000${i.fetch!.id}`));
  for (const p of o.probes ?? []) {
    if (!p.view) {
      lines.push("", `🖥 ${p.name}: ${p.oldCode ? "máy tải chạy code cũ — không đối chiếu được (git pull + khởi động lại máy tải)" : `không hỏi được (${p.error})`}`);
      continue;
    }
    const done = p.view.jobs.filter((j) => j.status === "done");
    const orphan = done.filter((j) => !need.has(`${p.name}\u0000${j.id}`));
    const unseen = done.filter((j) => known.has(`${p.name}\u0000${j.id}`));
    if (unseen.length) lines.push("", `⏳ ${p.name}: đã tải xong ${unseen.length} video, bot chưa nhận tin (bot hỏi lại máy tải định kỳ, sẽ giao ngay sau đó)`);
    if (orphan.length) {
      lines.push("", `🗑 ${p.name}: ${orphan.length} video thừa (${gb(orphan.reduce((n, j) => n + (j.size ?? 0), 0))}) — sổ không còn cần, máy tải tự xoá sau hạn giữ file`);
      for (const j of orphan) lines.push(`   • ${j.id} · ${gb(j.size)} · ${label(j)}`);
    }
  }
  return lines.join("\n");
}
