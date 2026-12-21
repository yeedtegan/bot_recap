/**
 * Nút "🎬 Recap phim (vi)" / "🎬 Recap phim (en)": người dùng gửi link phim (Facebook reel, YouTube, TikTok…; dòng 2+ = yêu cầu
 * thêm, tuỳ chọn) → Claude Code CLI làm theo skill:
 *   - vi: recap-phim (~/.claude/skills/recap-phim — RECAP_VI_SKILL_DIR): kịch bản tiếng Việt, giọng Ngọc Huyền.
 *   - en: recap-reel-en (~/.claude/skills/recap-reel-en — RECAP_EN_SKILL_DIR): kịch bản tiếng Anh, giọng Christopher (edge-tts).
 * Tải video, lấy lời thoại, viết kịch bản, đọc lời, nhạc nền, dựng video dọc 9:16 → bot gửi link video + chi phí quy đổi.
 *
 * - Gọi Claude qua withClaudeCliAccount + runClaude (claude/cli.ts): xoay tài khoản như các bước khác; hết lượt → tài khoản khác,
 *   làm lại từ đầu (lượt mới, hội thoại mới — không dùng lại kết quả lỗi của lượt trước).
 * - Thư mục làm việc storage/recap/<job>/; video thành phẩm storage/recap/<job>/recap.mp4 → chép vào thư mục phát link, gửi
 *   link xong thì XOÁ cả thư mục làm việc (chỉ còn video recap). Lỗi → giữ nguyên thư mục để tra.
 * - HÀNG ĐỢI TUẦN TỰ chung cho 2 ngôn ngữ (1 phim / lúc), lưu storage/recap-queue.json — bot restart thì chạy tiếp; job đã có recap.mp4 thì chỉ gửi link.
 * - Cookies Facebook / YouTube (src/cookies/siteCookies.ts) hết phiên — file cookies hết hạn theo ngày trong file, hoặc yt-dlp
 *   báo cần đăng nhập — thì KHÔNG báo lỗi + bỏ job: job giữ trong hàng đợi ở trạng thái chờ cookies (waitingCookies), báo 1 lần,
 *   các link khác chạy tiếp; admin gửi file cookies mới (nút "🍪 Cookies FB/YouTube") → resumeRecapAfterCookies chạy lại từ đầu.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Telegram } from "telegraf";
import { publishFileTemporarily } from "../files/fileServer";
import { SITE_LABEL, cookieFailureSite, cookiesExpired, cookiesRenewedSince, siteOfLink, type CookieSite } from "../cookies/siteCookies";
import { RECAP_LANG_INFO as LANG_INFO, RECAP_OUTPUT_NAME, RecapNoOutputError, recapSkillDir, runRecap, type RecapLang } from "./runRecap";

export { buildRecapPrompt, RECAP_OUTPUT_NAME, recapSkillDir, type RecapLang } from "./runRecap";
export const RECAP_QUEUE_FILE = path.resolve("./storage/recap-queue.json");
export const RECAP_WORK_ROOT = path.resolve("./storage/recap");

export interface RecapJob {
  id: string;
  link: string;
  extra: string;
  lang: RecapLang;
  chatId: number;
  replyTo?: number;
  createdAt: string;
  /** Đang chờ cookies mới của site này (không chạy tới khi file cookies được thay). */
  waitingCookies?: CookieSite;
  /** Mốc bắt đầu chờ (ISO) — file cookies sửa sau mốc này và còn hạn thì chạy lại. */
  waitingSince?: string;
  /** Số lần đã chạy lại sau khi chờ cookies (đặt turnId mới — không dùng lại lượt Claude cũ). */
  round?: number;
}

const LINK_RE = /^https?:\/\/\S+$/i;

/** Dòng 1 = link (http/https), các dòng sau = yêu cầu thêm. Sai → ném lỗi (nơi gọi báo người dùng). */
export function parseRecapInput(text: string): { link: string; extra: string } {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const link = lines[0] ?? "";
  if (!LINK_RE.test(link)) throw new Error(`Dòng 1 phải là link video (http/https), vd https://www.youtube.com/watch?v=… hoặc https://www.facebook.com/reel/…`);
  return { link, extra: lines.slice(1).join(" ").slice(0, 500) };
}

let telegram: Telegram | null = null;
const queue: RecapJob[] = [];
let running = false;

export function initRecapQueue(tg: Telegram): void {
  telegram = tg;
  if (!queue.length) {
    queue.push(...loadQueue());
    if (queue.length) {
      console.log(`[recap] khôi phục ${queue.length} việc recap: ${queue.map((j) => `${j.link}${j.waitingCookies ? ` (chờ cookies ${j.waitingCookies})` : ""}`).join(", ")}`);
      releaseRenewed();
      void processQueue();
    }
  }
}

function loadQueue(file = RECAP_QUEUE_FILE): RecapJob[] {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    return Array.isArray(v)
      ? v.filter((j): j is RecapJob => !!j && typeof j === "object" && typeof (j as RecapJob).id === "string" && typeof (j as RecapJob).link === "string" && typeof (j as RecapJob).chatId === "number" && ((j as RecapJob).lang === "vi" || (j as RecapJob).lang === "en"))
      : [];
  } catch {
    return [];
  }
}

function persistQueue(file = RECAP_QUEUE_FILE): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(queue, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  } catch (err) {
    console.warn("[recap] không ghi được hàng đợi:", err instanceof Error ? err.message : err);
  }
}

/** Xếp hàng 1 link. Thiếu skill / link sai / link đang chờ → ném lỗi. Trả về vị trí (0 = chạy ngay). */
export function enqueueRecap(input: { text: string; lang: RecapLang; chatId: number; replyTo?: number }): { position: number; job: RecapJob } {
  const { link, extra } = parseRecapInput(input.text);
  const info = LANG_INFO[input.lang];
  const skill = recapSkillDir(input.lang);
  if (!fs.existsSync(path.join(skill, "SKILL.md"))) {
    throw new Error(`Máy chạy bot chưa có skill ${info.skill} (${skill}/SKILL.md) — chép skill lên (deploy/setup-vps.sh) hoặc đặt ${info.env}.`);
  }
  const at = queue.findIndex((j) => j.link === link && j.lang === input.lang);
  if (at >= 0 && queue[at].waitingCookies) throw new Error(`Link này đang chờ cookies ${SITE_LABEL[queue[at].waitingCookies!]} mới — gửi file qua nút "🍪 Cookies FB/YouTube".`);
  if (at >= 0) throw new Error(at === 0 && running ? `Link này đang được recap — đợi bot gửi video.` : `Link này đã có trong hàng đợi recap (vị trí ${at + (running ? 0 : 1)}).`);
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "").replace("T", "-");
  const job: RecapJob = { id: `recap_${input.lang}_${stamp}_${randomUUID().slice(0, 6)}`, link, extra, lang: input.lang, chatId: input.chatId, replyTo: input.replyTo, createdAt: new Date().toISOString() };
  const position = queue.length;
  queue.push(job);
  persistQueue();
  void processQueue();
  return { position, job };
}

const replyOpts = (job: RecapJob) => (job.replyTo ? { reply_parameters: { message_id: job.replyTo } } : {});

/** Site đang có job chờ cookies (job khác cùng site cũng phải chờ — chạy chỉ tốn lượt Claude rồi lỗi lại). */
function blockedSites(): Set<CookieSite> {
  return new Set(queue.flatMap((j) => (j.waitingCookies ? [j.waitingCookies] : [])));
}

/** Đưa job vào trạng thái chờ cookies + báo người dùng (1 lần / job). */
async function parkForCookies(job: RecapJob, site: CookieSite, reason: string): Promise<void> {
  job.waitingCookies = site;
  job.waitingSince = new Date().toISOString();
  persistQueue();
  console.warn(`[recap] ${job.id}: chờ cookies ${site} — ${reason}`);
  await telegram
    ?.sendMessage(
      job.chatId,
      `⏸ ${LANG_INFO[job.lang].label}: cookies ${SITE_LABEL[site]} hết phiên (${reason}). Link vẫn giữ trong hàng đợi — gửi file cookies ${SITE_LABEL[site]} mới qua nút "🍪 Cookies FB/YouTube", bot tự chạy tiếp.\n${job.link}`.slice(0, 3900),
      replyOpts(job),
    )
    .catch(() => {});
}

/** Job kế tiếp chạy được (bỏ qua job chờ cookies); job cùng site đang chờ / file cookies đã hết hạn → chuyển sang chờ. */
async function nextRunnable(): Promise<RecapJob | undefined> {
  for (const job of queue) {
    if (job.waitingCookies) continue;
    const site = siteOfLink(job.link);
    if (site && blockedSites().has(site)) await parkForCookies(job, site, "đang có link khác chờ cookies mới");
    else if (site && cookiesExpired(site)) await parkForCookies(job, site, "file cookies đã hết hạn theo ngày ghi trong file");
    else return job;
  }
  return undefined;
}

function removeJob(job: RecapJob): void {
  const at = queue.indexOf(job);
  if (at >= 0) queue.splice(at, 1);
  persistQueue();
}

async function processQueue(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (let job = await nextRunnable(); job; job = await nextRunnable()) {
      try {
        await runJob(job);
        removeJob(job);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const site = err instanceof RecapNoOutputError ? cookieFailureSite(job.link, err.answer) : null;
        if (site) {
          await parkForCookies(job, site, "tải video bị đòi đăng nhập");
          continue;
        }
        console.error(`[recap] ${job.id} lỗi:`, err);
        await telegram
          ?.sendMessage(job.chatId, `❌ ${LANG_INFO[job.lang].label} lỗi: ${msg.split("\n")[0]}\n${job.link}`.slice(0, 3900), replyOpts(job))
          .catch(() => {});
        removeJob(job);
      }
    }
  } finally {
    running = false;
  }
}

/** Gỡ trạng thái chờ của các job chờ cookies `sites` (file đã được thay) rồi chạy hàng đợi. Trả về số job chạy lại. */
export function resumeRecapAfterCookies(sites: CookieSite[]): number {
  let n = 0;
  for (const job of queue) {
    if (job.waitingCookies && sites.includes(job.waitingCookies)) {
      delete job.waitingCookies;
      delete job.waitingSince;
      job.round = (job.round ?? 0) + 1;
      n++;
    }
  }
  if (n) {
    persistQueue();
    console.log(`[recap] cookies ${sites.join(", ")} mới — chạy lại ${n} việc recap đang chờ.`);
  }
  void processQueue();
  return n;
}

/** Bot restart: job chờ cookies mà file cookies đã được thay (sau mốc chờ) và còn hạn → chạy lại. */
function releaseRenewed(): void {
  const renewed = [...blockedSites()].filter((site) =>
    queue.some((j) => j.waitingCookies === site && cookiesRenewedSince(site, Date.parse(j.waitingSince ?? "") || 0)),
  );
  if (renewed.length) resumeRecapAfterCookies(renewed);
}

/** Số job đang chờ cookies theo site (hiển thị khi upload). */
export function recapWaitingCookies(): Partial<Record<CookieSite, number>> {
  const out: Partial<Record<CookieSite, number>> = {};
  for (const j of queue) if (j.waitingCookies) out[j.waitingCookies] = (out[j.waitingCookies] ?? 0) + 1;
  return out;
}

async function runJob(job: RecapJob): Promise<void> {
  const tg = telegram;
  const workDir = path.join(RECAP_WORK_ROOT, job.id);
  const out = path.join(workDir, RECAP_OUTPUT_NAME);
  const status = await tg?.sendMessage(job.chatId, `⏳ ${LANG_INFO[job.lang].label}: đang tải video, lấy lời thoại, viết kịch bản và dựng (thường 15–40 phút)…\n${job.link}`, replyOpts(job)).catch(() => undefined);

  // Restart bot sau khi đã dựng xong → runRecap thấy recap.mp4 → chỉ gửi link, không chạy lại Claude.
  const { answer, costUsd, minutes } = await runRecap(job, { jobId: job.id, workDir, turnPrefix: job.round ? `r${job.round}` : "" });
  const { url } = await publishFileTemporarily(out, `${job.id}.mp4`);
  if (tg && status) await tg.deleteMessage(job.chatId, status.message_id).catch(() => {});
  if (tg) await tg.sendMessage(job.chatId, formatRecapMessage({ label: LANG_INFO[job.lang].label, url, answer, costUsd, minutes }), replyOpts(job));
  // Đã gửi link → chỉ để lại video recap (bản trong thư mục phát link): xoá cả thư mục làm việc — phim gốc, âm thanh, kịch bản,
  // lời thoại, khung hình, build/, lượt Claude (.turns). Lỗi trước bước này → thư mục còn nguyên để tra.
  await fs.promises.rm(workDir, { recursive: true, force: true }).catch((err) => console.warn(`[recap] ${job.id}: không dọn được ${workDir}:`, err));
}

/** Tin gửi người dùng: link video + trả lời của Claude + chi phí quy đổi (gói claude.ai không tính tiền theo lần). */
export function formatRecapMessage(r: { label: string; url: string; answer: string; costUsd?: number; minutes: number }): string {
  const meta = [r.minutes ? `${r.minutes} phút` : "", r.costUsd !== undefined ? `≈ $${r.costUsd.toFixed(2)} quy đổi API` : ""].filter(Boolean).join(" · ");
  const head = `✅ ${r.label} xong${meta ? ` (${meta})` : ""}\n🔗 ${r.url}`;
  return (r.answer ? `${head}\n\n${r.answer}` : head).slice(0, 4000);
}

/** Hàng đợi nút recap (cho nút trạng thái): job đang chạy đứng đầu khi `running`. */
export function recapQueueSnapshot(): { running: boolean; jobs: Pick<RecapJob, "id" | "link" | "lang" | "waitingCookies" | "createdAt">[] } {
  return { running, jobs: queue.map(({ id, link, lang, waitingCookies, createdAt }) => ({ id, link, lang, waitingCookies, createdAt })) };
}
