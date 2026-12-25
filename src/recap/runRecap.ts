/**
 * Lõi 1 lần recap: Claude Code CLI làm theo skill recap (recap-phim / recap-reel-en) trong 1 thư mục làm việc → <workDir>/recap.mp4.
 * Dùng chung cho nút "🎬 Recap phim (vi|en)" (recapQueue.ts, chạy trên máy bot) và recap-worker (dist/recapWorker.ts, máy phụ
 * nhận việc từ bot — danh sách phim trong Google Sheet).
 * Skill nằm trong repo (skills/<skill>/) — đặt RECAP_VI_SKILL_DIR / RECAP_EN_SKILL_DIR để dùng chỗ khác.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { liveTurns, runClaude, withClaudeCliAccount, type CliTools } from "../claude/cli";

export const RECAP_OUTPUT_NAME = "recap.mp4";

/**
 * File mp4 đọc được trọn (ffprobe ra thời lượng > 0). File đang ghi dở / bị cắt (thiếu "moov atom") → false.
 * Máy không có ffprobe → coi là được (không chặn).
 */
export function mp4Complete(file: string): boolean {
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], {
      encoding: "utf-8",
      timeout: 60_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return Number(out.trim()) > 0;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}
export type RecapLang = "vi" | "en";
export const RECAP_LANG_INFO: Record<RecapLang, { skill: string; env: string; label: string; language: string; voice: string }> = {
  vi: { skill: "recap-phim", env: "RECAP_VI_SKILL_DIR", label: "Recap phim (vi)", language: "TIẾNG VIỆT", voice: "Ngọc Huyền" },
  en: { skill: "recap-reel-en", env: "RECAP_EN_SKILL_DIR", label: "Recap phim (en)", language: "TIẾNG ANH (English)", voice: "Christopher" },
};

/** Thư mục skills/ của repo (chạy bằng tsx từ src/recap, hoặc bản build dist/src/recap). */
function repoSkillsDir(): string | null {
  for (let dir = __dirname, i = 0; i < 5; i++, dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "skills")) && fs.existsSync(path.join(dir, "package.json"))) return path.join(dir, "skills");
  }
  return null;
}

/** Thư mục skill recap của ngôn ngữ: env → skills/<skill> trong repo → ~/.claude/skills/<skill>. */
export function recapSkillDir(lang: RecapLang): string {
  const info = RECAP_LANG_INFO[lang];
  const fromEnv = process.env[info.env]?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const repo = repoSkillsDir();
  if (repo && fs.existsSync(path.join(repo, info.skill, "SKILL.md"))) return path.join(repo, info.skill);
  return path.join(os.homedir(), ".claude/skills", info.skill);
}

/**
 * Giới hạn thời gian 1 lượt recap (tải + lời thoại + kịch bản + TTS + dựng). Mặc định 0 = KHÔNG giới hạn (phim dài 1–2 giờ có thể
 * chạy quá 3 giờ — cắt giữa chừng thì mất trắng). Đặt RECAP_TIMEOUT_MS > 0 để giới hạn (tối thiểu 10 phút).
 */
export const RECAP_TIMEOUT_MS = (() => {
  const v = Number(process.env.RECAP_TIMEOUT_MS ?? 0);
  return Number.isFinite(v) && v > 0 ? Math.max(10 * 60_000, v) : 0;
})();
/** Skill cần chạy lệnh tuỳ ý (yt-dlp, ffmpeg, node build.cjs, curl TTS, python). */
const RECAP_TOOLS: CliTools = { tools: "Bash,Read,Write,Edit,Glob,Grep", allowed: "Bash,Read,Write,Edit,Glob,Grep" };

export interface RecapRequest {
  link: string;
  /** Yêu cầu thêm của người dùng (dòng 2+ khi bấm nút). */
  extra: string;
  lang: RecapLang;
  /** Thông tin phim từ danh sách của kênh (Google Sheet): tên phim, phần k/n, ghi chú — giúp chọn câu mở/kết FilmFever. */
  hints?: string;
}

/** Tin nhắn gửi Claude: đọc SKILL.md rồi làm đủ các bước, không hỏi lại; video ghi đúng <workDir>/recap.mp4. */
export function buildRecapPrompt(job: RecapRequest, workDir: string, skillDir: string): string {
  return [
    `Làm video recap phim ${RECAP_LANG_INFO[job.lang].language} cho link: ${job.link}`,
    ...(job.extra ? [`Yêu cầu thêm của người dùng: ${job.extra}`] : []),
    ...(job.hints
      ? [
          `Thông tin phim từ danh sách của kênh (ưu tiên hơn tiêu đề video khi xác định tên phim và phần/tập; tên có thể gõ sai — sửa chính tả, bỏ câu mô tả phía sau): ${job.hints}`,
        ]
      : []),
    "",
    `Đọc kỹ ${path.join(skillDir, "SKILL.md")} rồi làm ĐÚNG và ĐỦ các bước trong đó (SK = ${skillDir}; các file references/ và scripts/ trong thư mục đó).`,
    "",
    "Chạy không tương tác (bot Telegram gọi):",
    "- KHÔNG hỏi lại người dùng: chỗ cần chọn thì tự chọn theo mặc định của skill, ghi rõ trong câu trả lời cuối.",
    `- Thư mục làm việc (scratchpad, <workdir>): ${workDir}. Video tải về và mọi file trung gian để trong thư mục này (KHÔNG để ~/Downloads).`,
    `- Video thành phẩm ghi ĐÚNG đường dẫn: ${path.join(workDir, RECAP_OUTPUT_NAME)} (thay cho ~/Downloads/recap-<ten>.mp4 trong skill).`,
    "- Không `open` file, không cần trình duyệt. Lệnh chạy lâu (TTS, dựng) thì chạy trực tiếp và đợi xong — không để lệnh chạy nền rồi kết thúc.",
    "- Không có phụ đề in sẵn trên hình mà phim có lời thoại/thuyết minh: được chép lời từ âm thanh (Whisper/faster-whisper nếu máy có; cài vào venv trong thư mục làm việc, không cài vào Python hệ thống).",
    "",
    "- Bước tải video thất bại vì cần đăng nhập / cookie hết hạn / YouTube bắt \"Sign in to confirm you're not a bot\" / video chỉ cho người đã đăng nhập: DỪNG NGAY (không tìm cách tải khác), câu trả lời cuối có dòng đầu `COOKIES_EXPIRED: facebook` hoặc `COOKIES_EXPIRED: youtube` rồi dán nguyên câu lỗi của yt-dlp (không in nội dung cookie).",
    "- Video gốc không còn (yt-dlp báo removed by the uploader / account terminated / video does not exist / private video / no longer available — kể cả khi lần tải không cookie bị \"Sign in to confirm\"): DỪNG NGAY, không tìm bản khác, câu trả lời cuối có dòng đầu `VIDEO_UNAVAILABLE: <lý do ngắn>` rồi dán nguyên câu lỗi của yt-dlp. KHÔNG ghi COOKIES_EXPIRED.",
    "",
    "Câu trả lời cuối (tiếng Việt, ngắn — bot gửi nguyên văn cho người dùng): tên phim, độ dài video recap, ngôi kể (thứ nhất / thứ ba + lý do ngắn), giọng, tốc độ, nhạc đã chọn (kèm dòng ghi nguồn nhạc nếu cần), tóm tắt 2–3 câu, các lưu ý. Không dán đường dẫn nội bộ ngoài video thành phẩm.",
  ].join("\n");
}

/** Claude chạy xong mà không ra video — giữ câu trả lời để nhận lỗi cookies (không xét lỗi của chính Claude CLI / tài khoản). */
export class RecapNoOutputError extends Error {
  constructor(
    readonly answer: string,
    message: string,
  ) {
    super(message);
  }
}

export interface RecapRunResult {
  video: string;
  answer: string;
  costUsd?: number;
  minutes: number;
}

/**
 * Chạy 1 lần recap trong `workDir` (tạo nếu chưa có). Đã có <workDir>/recap.mp4 TRỌN VẸN và không còn lượt Claude nào đang chạy
 * (chạy lại sau khi restart) → trả luôn, không gọi Claude. Còn lượt đang chạy (vd đang dựng, recap.mp4 ghi dở) → đợi lượt đó xong. Không ra video → RecapNoOutputError. Lỗi Claude CLI (hết lượt mọi tài khoản…) ném nguyên lỗi của claudeCli.
 * `turnPrefix`: đổi khi chạy lại cùng thư mục (vd sau khi thay cookies) để không dùng lại lượt Claude cũ.
 */
export async function runRecap(
  req: RecapRequest,
  opts: { jobId: string; workDir: string; turnPrefix?: string; timeoutMs?: number; env?: Record<string, string> },
): Promise<RecapRunResult> {
  const out = path.join(opts.workDir, RECAP_OUTPUT_NAME);
  await fs.promises.mkdir(opts.workDir, { recursive: true });
  const hasVideo = () => fs.existsSync(out) && fs.statSync(out).size > 0 && mp4Complete(out);
  // Restart worker khi lượt Claude (tách tiến trình) đang dựng video: recap.mp4 có thể đang ghi dở → không nộp, đợi lượt chạy xong.
  if (liveTurns(opts.workDir).length === 0) {
    if (hasVideo()) return { video: out, answer: "", minutes: 0 };
    // File hỏng / ghi dở mà không còn ai ghi tiếp → bỏ, để kiểm tra lại sau lượt Claude.
    if (fs.existsSync(out)) await fs.promises.rm(out, { force: true });
  }
  const skill = recapSkillDir(req.lang);
  if (!fs.existsSync(path.join(skill, "SKILL.md"))) {
    const info = RECAP_LANG_INFO[req.lang];
    throw new Error(`Máy này chưa có skill ${info.skill} (${skill}/SKILL.md) — cài bằng deploy/setup-vps.sh hoặc đặt ${info.env}.`);
  }
  const message = buildRecapPrompt(req, opts.workDir, skill);
  let attempt = 0;
  const res = await withClaudeCliAccount(opts.jobId, (account) => {
    attempt++;
    // Mỗi lần thử (đổi tài khoản) = lượt mới + hội thoại mới: lượt hết lượt trước đó đã có file .code → không dùng lại.
    return runClaude({
      cwd: opts.workDir,
      turnId: `${opts.turnPrefix ?? ""}a${attempt}`,
      message,
      sessionId: randomUUID(),
      resume: false,
      jobId: opts.jobId,
      account,
      timeoutMs: opts.timeoutMs ?? RECAP_TIMEOUT_MS,
      tools: RECAP_TOOLS,
      env: opts.env,
    });
  });
  const answer = res.text.trim();
  const minutes = Math.round((res.durationMs ?? 0) / 60_000);
  await fs.promises.writeFile(path.join(opts.workDir, "answer.txt"), `${answer}\n\ncost_usd=${res.costUsd ?? "?"} duration_min=${minutes}\n`).catch(() => {});
  if (!hasVideo()) {
    throw new RecapNoOutputError(answer, `Claude chạy xong nhưng không có ${RECAP_OUTPUT_NAME} (xem ${opts.workDir}). Trả lời: ${answer.replace(/\s+/g, " ").slice(0, 600)}`);
  }
  return { video: out, answer, costUsd: res.costUsd, minutes };
}
