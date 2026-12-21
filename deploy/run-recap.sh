#!/usr/bin/env bash
# Gọi skill recap bằng claude CLI (không tương tác), chạy tay ngoài bot — sau deploy/setup-vps.sh (skill symlink ~/.claude/skills).
#   bash deploy/run-recap.sh <link> [yêu cầu]   (hoặc chép vào ~/.local/bin/recap-reel-en)
#
#   recap-reel-en '<link reel>' ['yêu cầu thêm']        # vd: 'nhạc Hitman, nhạc to hơn chút' | 'dưới 3 phút' | 'không nhạc, giọng Andrew'
#   SKILL=recap-phim recap-reel-en '<link>'              # dùng skill khác (vd bản tiếng Việt)
#   CLAUDE_MODEL=opus recap-reel-en '<link>'             # chọn model (mặc định theo cấu hình claude)
#   KEEP_WORK=1 recap-reel-en '<link>'                   # giữ phim gốc + file trung gian (mặc định recap xong chỉ còn video)
#
# - Chạy trong thư mục làm việc riêng ~/recap-runs/<thời điểm>/ (scratchpad của skill), video ra ~/Downloads/.
# - Log đầy đủ: ~/recap-runs/<thời điểm>/claude.log (dạng đọc được) + claude.jsonl (stream-json thô).
# - Recap xong: chỉ còn video recap (phim gốc + thư mục làm việc bị xoá); lỗi thì giữ nguyên để tra.
# - Chi phí: ~/recap-runs/<thời điểm>/cost.json (token, số lượt, thời gian, total_cost_usd = giá API quy đổi —
#   chạy bằng gói Claude thì không bị trừ tiền, chỉ dùng để so sánh) và 1 dòng/lần chạy ở ~/recap-runs/costs.jsonl.
#   Tổng hợp: python3 -c 'import json;r=[json.loads(l) for l in open("'"$HOME"'/recap-runs/costs.jsonl")];print(len(r),"lần, TB $%.2f"%(sum(x["total_cost_usd"] or 0 for x in r)/len(r)))'
# - Đăng nhập claude: chạy `claude` một lần để login, hoặc đặt CLAUDE_CODE_OAUTH_TOKEN (claude setup-token).
# - Quyền: chỉ cho Bash / Read / Write / Edit / Glob / Grep / Skill (không cần bấm duyệt). Không dùng
#   --dangerously-skip-permissions (bị chặn khi chạy root).
set -euo pipefail

LINK="${1:-}"
[ -n "$LINK" ] || { echo "Cách dùng: $0 '<link reel>' ['yêu cầu thêm']" >&2; exit 2; }
EXTRA="${2:-}"
SKILL="${SKILL:-recap-reel-en}"
export PATH="$HOME/.local/bin:$PATH"
command -v claude >/dev/null || { echo "Chưa có claude CLI (npm install -g @anthropic-ai/claude-code)." >&2; exit 1; }
[ -f "$HOME/.claude/skills/$SKILL/SKILL.md" ] || { echo "Chưa có skill $SKILL trên máy này (chạy deploy/setup-vps.sh)." >&2; exit 1; }

RUN="$HOME/recap-runs/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RUN" "$HOME/Downloads"
cd "$RUN"
touch "$RUN/.start"

PROMPT="/$SKILL $LINK${EXTRA:+ $EXTRA}

Chạy không tương tác: không hỏi lại người dùng — gặp chỗ cần chọn thì tự chọn theo mặc định của skill và ghi rõ trong câu trả lời.
Thư mục làm việc (scratchpad, W=...): $RUN. Video thành phẩm để trong $HOME/Downloads.
Kết thúc bằng: đường dẫn file video, độ dài, giọng, tốc độ, nhạc đã chọn, các lưu ý."

ARGS=(-p "$PROMPT" --output-format stream-json --verbose --allowedTools "Bash Read Write Edit Glob Grep Skill" --add-dir "$HOME/Downloads" --add-dir "$HOME/.claude/skills/$SKILL")
[ -n "${CLAUDE_MODEL:-}" ] && ARGS+=(--model "$CLAUDE_MODEL")

echo "▶ $SKILL: $LINK${EXTRA:+ ($EXTRA)}"
echo "  thư mục: $RUN — log: $RUN/claude.log"
# Lọc stream-json: in lời Claude + tên tool đang chạy ra màn hình/claude.log (chi phí tính sau từ claude.jsonl).
FILTER='
import json, sys
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        ev = json.loads(line)
    except ValueError:
        print(line, flush=True)
        continue
    t = ev.get("type")
    if t == "assistant":
        for b in ev.get("message", {}).get("content", []):
            if b.get("type") == "text" and b.get("text", "").strip():
                print(b["text"], flush=True)
            elif b.get("type") == "tool_use":
                inp = b.get("input", {})
                hint = inp.get("description") or inp.get("command") or inp.get("file_path") or inp.get("skill") or ""
                print("  · %s: %s" % (b.get("name"), str(hint).splitlines()[0][:120] if hint else ""), flush=True)
    elif t == "result":
        if ev.get("is_error"):
            print("✖ %s" % (ev.get("result") or ev.get("subtype")), flush=True)
'

set +e
claude "${ARGS[@]}" 2>&1 | tee "$RUN/claude.jsonl" | python3 -u -c "$FILTER" | tee "$RUN/claude.log"
CODE=${PIPESTATUS[0]}
set -e
NEW=$(find "$HOME/Downloads" -maxdepth 1 -name 'recap-*.mp4' -newer "$RUN/.start" 2>/dev/null | sort)
[ -n "$NEW" ] && { echo; echo "🎬 Video mới:"; echo "$NEW"; }

# cost.json + costs.jsonl (không chứa thông tin đăng nhập; chỉ token/chi phí/link/video).
python3 - "$RUN" "$LINK" "$SKILL" "$CODE" "$NEW" <<'PY' || echo "⚠️ Không ghi được cost.json" >&2
import json, os, sys
run, link, skill, code, videos = sys.argv[1:6]
# Có thể có nhiều sự kiện "result": Claude được gọi dậy thêm khi lệnh chạy nền kết thúc.
# total_cost_usd + modelUsage là số CỘNG DỒN (lấy sự kiện cuối); num_turns / duration_ms tính riêng từng lần (cộng lại).
results = []
for line in open(os.path.join(run, "claude.jsonl"), errors="replace"):
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if ev.get("type") == "result":
        results.append(ev)
r = results[-1] if results else {}
mu = r.get("modelUsage") or {}
pick = lambda k: sum((v.get(k) or 0) for v in mu.values())
u = {"input_tokens": pick("inputTokens"), "cache_creation_input_tokens": pick("cacheCreationInputTokens"),
     "cache_read_input_tokens": pick("cacheReadInputTokens"), "output_tokens": pick("outputTokens")}
cost = {
    "run": os.path.basename(run),
    "skill": skill,
    "link": link,
    "exit_code": int(code),
    "videos": [v for v in videos.splitlines() if v],
    "total_cost_usd": r.get("total_cost_usd"),
    "num_turns": sum(x.get("num_turns") or 0 for x in results) or None,
    "duration_min": round(sum(x.get("duration_ms") or 0 for x in results) / 60000, 1),
    "wakeups": max(len(results) - 1, 0),
    "tokens": {k: u.get(k, 0) for k in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")},
    "models": {m: {"cost_usd": v.get("costUSD"), "output_tokens": v.get("outputTokens")} for m, v in (r.get("modelUsage") or {}).items()},
}
# Độ dài video recap → chi phí / 1 phút video thành phẩm.
import subprocess
mins = 0.0
for v in cost["videos"]:
    try:
        mins += float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", v],
                                     capture_output=True, text=True).stdout.strip() or 0) / 60
    except (OSError, ValueError):
        pass
cost["video_min"] = round(mins, 2)
cost["usd_per_video_min"] = round(cost["total_cost_usd"] / mins, 3) if cost["total_cost_usd"] and mins else None
json.dump(cost, open(os.path.join(run, "cost.json"), "w"), indent=2, ensure_ascii=False)
with open(os.path.join(os.path.dirname(run), "costs.jsonl"), "a") as f:
    f.write(json.dumps(cost, ensure_ascii=False) + "\n")
c = cost["total_cost_usd"]
t = cost["tokens"]
print("💰 %s lượt, %s phút — output %s tok, đọc cache %s tok, ghi cache %s tok — quy đổi API: %s"
      % (cost["num_turns"], cost["duration_min"], t["output_tokens"], t["cache_read_input_tokens"],
         t["cache_creation_input_tokens"], "$%.2f" % c if c is not None else "?"))
if cost["usd_per_video_min"]:
    print("   video %.2f phút → $%.3f / 1 phút recap" % (mins, cost["usd_per_video_min"]))
print("   sổ chi phí: %s" % os.path.join(os.path.dirname(run), "costs.jsonl"))
PY

# Recap xong (có video mới) → chỉ để lại video recap: xoá phim gốc download.sh tải trong lần chạy này (~/Downloads/reel-*.mp4)
# và CẢ thư mục làm việc (kịch bản, lời thoại, khung hình, build/, log, cost.json — chi phí đã ghi vào ~/recap-runs/costs.jsonl).
# Lỗi / không có video → giữ nguyên để tra. KEEP_WORK=1 để giữ lại.
if [ -n "$NEW" ] && [ "${KEEP_WORK:-0}" != 1 ]; then
	find "$HOME/Downloads" -maxdepth 1 -name 'reel-*.mp4' -newer "$RUN/.start" -exec rm -f -- {} + 2>/dev/null || true
	cd "$HOME" && rm -rf -- "$RUN"
	echo "🗑 Đã dọn phim gốc + file trung gian — chỉ còn video recap (KEEP_WORK=1 để giữ)."
fi
exit "$CODE"
