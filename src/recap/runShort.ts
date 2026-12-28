/**
 * Lượt Claude cho chuỗi short 90 giây (skill recap-short — skills/recap-short/SKILL.md), 2 bước:
 *   - "outline": đọc lời thoại CẢ video gốc → <workDir>/outline.json (dàn ý: chia video thành các short theo mạch truyện).
 *   - "short":   làm 1 short từ 1 đoạn video gốc (worker cắt sẵn — RECAP_SOURCE_FILE) + bối cảnh từ dàn ý → <workDir>/recap.mp4.
 * Tách khỏi runRecap.ts (recap dài, skill recap-phim) — không đổi gì của recap dài. Skill: RECAP_SHORT_SKILL_DIR → skills/recap-short
 * trong repo → ~/.claude/skills/recap-short.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { liveTurns, runClaude, withClaudeCliAccount, type CliTools } from "../claude/cli";
import { RECAP_OUTPUT_NAME, RECAP_TIMEOUT_MS, RecapNoOutputError, mp4Complete, type RecapRequest, type RecapRunResult } from "./runRecap";
import { parseShortOutline } from "./shortOutline";

export const SHORT_SKILL = "recap-short";
export const OUTLINE_OUTPUT_NAME = "outline.json";

const TOOLS: CliTools = { tools: "Bash,Read,Write,Edit,Glob,Grep", allowed: "Bash,Read,Write,Edit,Glob,Grep" };

/** Thư mục skill recap-short: env → skills/recap-short trong repo → ~/.claude/skills/recap-short. */
export function recapShortSkillDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env.RECAP_SHORT_SKILL_DIR?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  for (let dir = __dirname, i = 0; i < 5; i++, dir = path.dirname(dir)) {
    const skill = path.join(dir, "skills", SHORT_SKILL);
    if (fs.existsSync(path.join(skill, "SKILL.md")) && fs.existsSync(path.join(dir, "package.json"))) return skill;
  }
  return path.join(os.homedir(), ".claude/skills", SHORT_SKILL);
}

/** Việc short: thêm vị trí + đoạn phim + bối cảnh (bước "short"). */
export interface ShortRequest extends RecapRequest {
  short?: { index: number; count: number; start: number; end: number; context: string };
}

const common = (workDir: string): string[] => [
  "",
  "Chạy không tương tác (bot Telegram gọi):",
  "- KHÔNG hỏi lại người dùng: chỗ cần chọn thì tự chọn theo mặc định của skill, ghi rõ trong câu trả lời cuối.",
  `- Thư mục làm việc (<workdir>): ${workDir}. Video và mọi file trung gian để trong thư mục này (KHÔNG để ~/Downloads).`,
  "- Không `open` file, không cần trình duyệt. Lệnh chạy lâu (OCR, TTS, dựng) thì chạy trực tiếp và đợi xong — không để lệnh chạy nền rồi kết thúc.",
  "- Bước tải video thất bại vì cần đăng nhập / cookie hết hạn / YouTube bắt \"Sign in to confirm you're not a bot\": DỪNG NGAY, câu trả lời cuối có dòng đầu `COOKIES_EXPIRED: youtube` (hoặc `facebook`) rồi dán nguyên câu lỗi của yt-dlp.",
  "- Video gốc không còn (removed / private / không tồn tại): DỪNG NGAY, câu trả lời cuối có dòng đầu `VIDEO_UNAVAILABLE: <lý do ngắn>` rồi dán nguyên câu lỗi của yt-dlp.",
];

/** Bước 1: lập dàn ý cả video → outline.json. */
export function buildOutlinePrompt(job: ShortRequest, workDir: string, skillDir: string): string {
  return [
    `Lập dàn ý chuỗi short 90 giây (tiếng Việt) cho video: ${job.link}`,
    ...(job.extra ? [`Yêu cầu thêm: ${job.extra}`] : []),
    ...(job.hints ? [`Thông tin phim từ danh sách của kênh (ưu tiên hơn tiêu đề video khi xác định tên phim; tên có thể gõ sai — sửa chính tả): ${job.hints}`] : []),
    "",
    `Đọc kỹ ${path.join(skillDir, "SKILL.md")} rồi làm ĐÚNG mục "A. Lập dàn ý" (SK = ${skillDir}). KHÔNG viết kịch bản, KHÔNG đọc giọng, KHÔNG dựng video.`,
    `Kết quả: ghi ĐÚNG file ${path.join(workDir, OUTLINE_OUTPUT_NAME)} và kiểm bằng scripts/check-outline.cjs của skill (phải báo OK).`,
    ...common(workDir),
    "",
    "Câu trả lời cuối (tiếng Việt, ngắn): tên phim, độ dài video gốc, số short, ngôi kể đã chọn, 1 dòng mỗi short (mốc thời gian + tên mạch).",
  ].join("\n");
}

/** Bước 2: làm 1 short từ đoạn phim đã cắt sẵn → recap.mp4. */
export function buildShortPrompt(job: ShortRequest, workDir: string, skillDir: string): string {
  const s = job.short;
  return [
    `Làm 1 short 90 giây (tiếng Việt, giọng Ngọc Huyền) trong chuỗi short của video: ${job.link}`,
    ...(job.extra ? [`Yêu cầu thêm: ${job.extra}`] : []),
    ...(job.hints ? [`Thông tin phim từ danh sách của kênh: ${job.hints}`] : []),
    ...(s ? ["", "Bối cảnh từ dàn ý của cả chuỗi (bot điều phối gửi kèm):", s.context] : []),
    "",
    `Đọc kỹ ${path.join(skillDir, "SKILL.md")} rồi làm ĐÚNG mục "B. Làm 1 short" (SK = ${skillDir}).`,
    "Video: download.sh trả về file đã được cắt sẵn ĐÚNG đoạn phim của short này (RECAP_SOURCE_FILE) — mốc thời gian trong file tính từ 0; chỉ dùng cảnh trong file đó. Không có file cắt sẵn thì tải cả video rồi tự cắt đúng đoạn ở trên (mục B của skill).",
    `- Video thành phẩm ghi ĐÚNG đường dẫn: ${path.join(workDir, RECAP_OUTPUT_NAME)}.`,
    ...common(workDir),
    "",
    "Câu trả lời cuối (tiếng Việt, ngắn — bot gửi nguyên văn cho người dùng): tên phim, short số mấy, độ dài video, ngôi kể, tóm tắt 1–2 câu, các lưu ý.",
  ].join("\n");
}

async function runTurns(
  message: string,
  opts: { jobId: string; workDir: string; turnPrefix?: string; timeoutMs?: number; env?: Record<string, string> },
): Promise<{ answer: string; costUsd?: number; minutes: number }> {
  let attempt = 0;
  const res = await withClaudeCliAccount(opts.jobId, (account) => {
    attempt++;
    return runClaude({
      cwd: opts.workDir,
      turnId: `${opts.turnPrefix ?? ""}a${attempt}`,
      message,
      sessionId: randomUUID(),
      resume: false,
      jobId: opts.jobId,
      account,
      timeoutMs: opts.timeoutMs ?? RECAP_TIMEOUT_MS,
      tools: TOOLS,
      env: opts.env,
    });
  });
  const answer = res.text.trim();
  const minutes = Math.round((res.durationMs ?? 0) / 60_000);
  await fs.promises.writeFile(path.join(opts.workDir, "answer.txt"), `${answer}\n\ncost_usd=${res.costUsd ?? "?"} duration_min=${minutes}\n`).catch(() => {});
  return { answer, costUsd: res.costUsd, minutes };
}

function requireSkill(): string {
  const skill = recapShortSkillDir();
  if (!fs.existsSync(path.join(skill, "SKILL.md"))) {
    throw new Error(`Máy này chưa có skill ${SHORT_SKILL} (${skill}/SKILL.md) — git pull hoặc đặt RECAP_SHORT_SKILL_DIR.`);
  }
  return skill;
}

type RunOpts = { jobId: string; workDir: string; turnPrefix?: string; timeoutMs?: number; env?: Record<string, string> };

/**
 * Bước "outline". Đã có outline.json hợp lệ và không còn lượt Claude nào chạy (chạy lại sau khi restart) → trả luôn.
 * Kết quả: `video` = đường dẫn outline.json (đã kiểm). Không có / sai → RecapNoOutputError.
 */
export async function runShortOutline(req: ShortRequest, opts: RunOpts): Promise<RecapRunResult> {
  const out = path.join(opts.workDir, OUTLINE_OUTPUT_NAME);
  await fs.promises.mkdir(opts.workDir, { recursive: true });
  const valid = (): string | null => {
    try {
      parseShortOutline(fs.readFileSync(out, "utf-8"));
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  if (liveTurns(opts.workDir).length === 0 && fs.existsSync(out) && valid() === null) return { video: out, answer: "", minutes: 0 };
  const r = await runTurns(buildOutlinePrompt(req, opts.workDir, requireSkill()), opts);
  const bad = fs.existsSync(out) ? valid() : `không có ${OUTLINE_OUTPUT_NAME}`;
  if (bad) throw new RecapNoOutputError(r.answer, `Claude chạy xong nhưng dàn ý không dùng được (${bad}). Trả lời: ${r.answer.replace(/\s+/g, " ").slice(0, 600)}`);
  return { video: out, ...r };
}

/** Bước "short" → recap.mp4 (giống runRecap: đã có video trọn vẹn và không còn lượt chạy → trả luôn). */
export async function runShortClip(req: ShortRequest, opts: RunOpts): Promise<RecapRunResult> {
  const out = path.join(opts.workDir, RECAP_OUTPUT_NAME);
  await fs.promises.mkdir(opts.workDir, { recursive: true });
  const hasVideo = () => fs.existsSync(out) && fs.statSync(out).size > 0 && mp4Complete(out);
  if (liveTurns(opts.workDir).length === 0) {
    if (hasVideo()) return { video: out, answer: "", minutes: 0 };
    if (fs.existsSync(out)) await fs.promises.rm(out, { force: true });
  }
  const r = await runTurns(buildShortPrompt(req, opts.workDir, requireSkill()), opts);
  if (!hasVideo()) throw new RecapNoOutputError(r.answer, `Claude chạy xong nhưng không có ${RECAP_OUTPUT_NAME} (xem ${opts.workDir}). Trả lời: ${r.answer.replace(/\s+/g, " ").slice(0, 600)}`);
  return { video: out, ...r };
}
