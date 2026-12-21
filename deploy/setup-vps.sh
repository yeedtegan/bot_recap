#!/usr/bin/env bash
# Cài môi trường cho bot recap / recap-worker trên máy chạy (Ubuntu/Debian; macOS bỏ qua bước apt). Chạy trong repo:
#   bash deploy/setup-vps.sh
# deploy.sh tự chạy sau khi đồng bộ repo lên VPS.
#
# Cài: ffmpeg, bc, python3, tesseract (+ vie, chi_sim, chi_tra, eng), font Liberation, pipx → edge-tts + yt-dlp[default]
# (+ yt-dlp-ejs giải mã YouTube bằng Node) vào ~/.local/bin, Node.js (nếu chưa có), thư viện của bot (npm ci) và sharp trong
# từng skill (skills/<skill>/node_modules). Skill chạy thẳng từ repo; nếu ~/.claude/skills/<skill> chưa có thì tạo symlink tới
# repo (cho lệnh tay deploy/run-recap.sh). Cuối cùng kiểm claude CLI, edge-tts, TTS Ngọc Huyền.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SKILLS=(recap-phim recap-reel-en)
export PATH="$HOME/.local/bin:$PATH"
if [ "$(id -u)" -eq 0 ]; then SUDO=""; else SUDO="sudo"; fi

if [ "$(uname)" = Linux ] && command -v apt-get >/dev/null 2>&1; then
	echo "==> apt: ffmpeg, tesseract, font, pipx"
	export DEBIAN_FRONTEND=noninteractive
	$SUDO apt-get update -y
	$SUDO apt-get install -y --no-install-recommends \
		ffmpeg bc curl ca-certificates python3 python3-venv pipx rsync \
		tesseract-ocr tesseract-ocr-vie tesseract-ocr-chi-sim tesseract-ocr-chi-tra tesseract-ocr-eng \
		fonts-liberation fontconfig
	fc-cache -f >/dev/null 2>&1 || true
else
	echo "==> Bỏ qua apt (không phải Ubuntu/Debian) — tự cài ffmpeg, pipx (macOS: brew install ffmpeg pipx)."
fi

echo "==> pipx: edge-tts, yt-dlp"
if command -v pipx >/dev/null 2>&1; then
	pipx ensurepath >/dev/null 2>&1 || true
	pipx install edge-tts >/dev/null 2>&1 || pipx upgrade edge-tts || true
	pipx install "yt-dlp[default]" >/dev/null 2>&1 || pipx upgrade yt-dlp || true
	pipx inject yt-dlp yt-dlp-ejs >/dev/null 2>&1 || true
else
	echo "[WARN] Chưa có pipx — bỏ qua edge-tts / yt-dlp."
fi
command -v yt-dlp >/dev/null || { echo "yt-dlp chưa cài được" >&2; exit 1; }
command -v edge-tts >/dev/null || echo "[WARN] Chưa có edge-tts (giọng tiếng Anh / giọng dự phòng)."

echo "==> Node.js"
if ! command -v node >/dev/null 2>&1; then
	if [ "$(uname)" = Linux ]; then
		curl -fsSL https://deb.nodesource.com/setup_22.x | $SUDO bash -
		$SUDO apt-get install -y nodejs
	else
		echo "Chưa có Node.js — cài Node 20+ rồi chạy lại." >&2; exit 1
	fi
fi
node --version

echo "==> Thư viện bot"
(cd "$ROOT" && { npm ci --no-audit --no-fund 2>/dev/null || npm install --no-audit --no-fund; })

echo "==> Skill (sharp) + symlink ~/.claude/skills"
mkdir -p "$HOME/.claude/skills"
for s in "${SKILLS[@]}"; do
	SK="$ROOT/skills/$s"
	[ -f "$SK/SKILL.md" ] || { echo "Thiếu $SK/SKILL.md" >&2; exit 1; }
	(cd "$SK" && npm install --omit=dev --no-audit --no-fund >/dev/null)
	node -e "require('$SK/node_modules/sharp'); console.log('$s: sharp OK')"
	LINK="$HOME/.claude/skills/$s"
	if [ -L "$LINK" ] || [ ! -e "$LINK" ]; then
		ln -sfn "$SK" "$LINK"
	elif [ "$(cd "$LINK" && pwd -P)" != "$(cd "$SK" && pwd -P)" ]; then
		echo "    (giữ nguyên $LINK có sẵn — bot dùng $SK; muốn dùng thư mục khác thì đặt RECAP_VI_SKILL_DIR / RECAP_EN_SKILL_DIR)"
	fi
done

echo "==> Kiểm tra"
command -v ffmpeg yt-dlp || true
echo "yt-dlp $(yt-dlp --version)"
command -v tesseract >/dev/null && { tesseract --list-langs 2>/dev/null | grep -E '^(vie|chi_sim|eng)$' | tr '\n' ' '; echo; }
for c in yt-cookies.txt fb-cookies.txt ytdlp-cookies.txt; do
	[ -s "$HOME/.config/$c" ] && echo "cookie: ~/.config/$c ($(stat -c %a "$HOME/.config/$c" 2>/dev/null || stat -f %Lp "$HOME/.config/$c" 2>/dev/null || echo '?'))"
done
TMP="$(mktemp -d)"
if command -v edge-tts >/dev/null && edge-tts --voice en-US-ChristopherNeural --text "Test." --write-media "$TMP/t.mp3" >/dev/null 2>&1 && [ -s "$TMP/t.mp3" ]; then
	echo "edge-tts Christopher: OK"
else
	echo "[WARN] edge-tts chưa gọi được (cần mạng ra ngoài) — recap tiếng Anh sẽ lỗi ở bước đọc lời."
fi
rm -rf "$TMP"
# Giọng Ngọc Huyền: máy chủ TTS riêng (TTS_URL, mặc định trong build.cjs). Không gọi được → build dùng TTS_URL=linh (Linux: edge-tts HoaiMy).
TTS="${TTS_URL:-http://207.148.72.198:8000}"
code=$(curl -s -m 30 -o /dev/null -w "%{http_code}" -X POST "$TTS/tts" -H "Content-Type: application/json" -d '{"text":"Thử.","voice":"Ngọc Huyền"}' || true)
if [ "$code" = 200 ]; then echo "TTS Ngọc Huyền ($TTS): OK"; else echo "[WARN] TTS Ngọc Huyền ($TTS) trả về ${code:-lỗi} — kiểm tra máy chủ / tường lửa cổng 8000."; fi
if command -v claude >/dev/null 2>&1; then
	echo "claude CLI: $(claude --version 2>/dev/null | head -1)"
else
	echo "[WARN] Chưa có claude CLI: npm install -g @anthropic-ai/claude-code (tài khoản: CLAUDE_BROKER_URL/TOKEN trong .env, hoặc đăng nhập claude)."
fi
[ -f "$ROOT/.env" ] || echo "[WARN] Chưa có $ROOT/.env — cp .env.example .env rồi điền."
echo "✅ Môi trường bot recap sẵn sàng ($ROOT)."
