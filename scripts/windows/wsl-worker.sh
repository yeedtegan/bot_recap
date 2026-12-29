#!/usr/bin/env bash
# Phần chạy BÊN TRONG Ubuntu (WSL2) của scripts/windows/recap-worker-wsl.ps1 — recap-worker chạy bằng pm2 như trên VPS Ubuntu.
# Không gọi tay; recap-worker-wsl.ps1 gọi (bỏ \r phòng repo Windows checkout CRLF):
#   tr -d '\r' < /mnt/f/bot_recap/scripts/windows/wsl-worker.sh > /tmp/wsl-worker.sh && bash /tmp/wsl-worker.sh <lệnh> <repo Windows trong WSL, vd /mnt/f/bot_recap>
# Lệnh:
#   setup      cài Node 22, pm2, claude CLI, clone repo vào ~/bot_recap (từ repo Windows — không cần đăng nhập GitHub trong WSL),
#              chạy deploy/setup-vps.sh, ghi .env, chạy worker bằng pm2 (tên recap-worker-win).
#   update     kéo code mới từ repo Windows (Windows đã git pull), npm ci, restart worker.
#   keepalive  (tác vụ Windows gọi lúc đăng nhập / bật máy) pm2 resurrect rồi ngủ mãi — giữ máy ảo WSL không tự tắt.
#   status     pm2 ls + log cuối + kiểm tra bot điều phối, TTS.
#   stop       dừng worker (làm nốt phim đang làm — pm2 đợi tới kill_timeout).
# Biến (Windows truyền qua WSLENV, chỉ cần cho setup): RW_COORD, DIST_TOKEN, RW_ID, RW_LANES, RW_KINDS, RW_TTS.
set -euo pipefail

CMD="${1:-status}"
WINREPO="${2:-}"
DIR="$HOME/bot_recap"
APP="recap-worker-win"
PM2CFG="$HOME/recap-worker-win.config.js"
export PATH="$HOME/.local/bin:/usr/local/bin:$PATH"
export DEBIAN_FRONTEND=noninteractive
say() { echo "[wsl-worker] $*"; }

# KEY=VALUE vào ~/bot_recap/.env (thay dòng cũ, giữ các dòng khác).
set_env() {
	local key="$1" val="$2" f="$DIR/.env"
	touch "$f"
	chmod 600 "$f"
	grep -v -E "^[#[:space:]]*${key}=" "$f" > "$f.tmp" || true
	printf '%s=%s\n' "$key" "$val" >> "$f.tmp"
	mv "$f.tmp" "$f"
}

write_pm2_config() {
	cat > "$PM2CFG" <<EOF
// Sinh bởi scripts/windows/wsl-worker.sh — env lấy từ $DIR/.env (dotenv trong scripts/recap-worker.ts).
module.exports = {
  apps: [{
    name: "$APP",
    script: "scripts/recap-worker.ts",
    cwd: "$DIR",
    interpreter: "node",
    interpreter_args: "--import tsx",
    watch: false,
    autorestart: true,
    treekill: false,       // lượt claude -p chạy tách tiến trình — restart không giết theo
    restart_delay: 5000,
    max_restarts: 50,
    kill_timeout: 30000,
    time: true,
    merge_logs: true,
    env: { NODE_ENV: "production" },
  }],
};
EOF
}

pull_code() {
	[ -n "$WINREPO" ] && [ -d "$WINREPO/.git" ] || { echo "Không thấy repo Windows '$WINREPO'" >&2; exit 1; }
	# Repo Windows thuộc chủ khác (ổ /mnt/*) → git báo "dubious ownership" nếu không khai safe.directory.
	git config --global --get-all safe.directory | grep -qxF "$WINREPO" || git config --global --add safe.directory "$WINREPO"
	if [ ! -d "$DIR/.git" ]; then
		say "clone $WINREPO → $DIR"
		git clone -q "$WINREPO" "$DIR"
	else
		say "kéo code mới từ $WINREPO"
		git -C "$DIR" remote set-url origin "$WINREPO"
		git -C "$DIR" pull -q --ff-only origin "$(git -C "$WINREPO" rev-parse --abbrev-ref HEAD)"
	fi
	say "code: $(git -C "$DIR" log --oneline -1)"
}

setup() {
	: "${RW_COORD:?thiếu RW_COORD (DIST_COORDINATOR_URL)}"
	: "${DIST_TOKEN:?thiếu DIST_TOKEN}"
	say "apt: git, curl"
	apt-get update -y -qq
	apt-get install -y -qq --no-install-recommends git curl ca-certificates >/dev/null
	if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
		say "cài Node.js 22 (nodesource)"
		curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
		apt-get install -y -qq nodejs >/dev/null
	fi
	say "node $(node --version)"
	say "npm -g: pm2, claude CLI"
	npm install -g --no-audit --no-fund pm2 @anthropic-ai/claude-code >/dev/null
	pull_code
	say "deploy/setup-vps.sh (ffmpeg, tesseract, yt-dlp, edge-tts, sharp…)"
	(cd "$DIR" && TTS_URL="${RW_TTS%%,*}" bash deploy/setup-vps.sh)
	set_env DIST_COORDINATOR_URL "$RW_COORD"
	set_env DIST_TOKEN "$DIST_TOKEN"
	set_env RECAP_WORKER_ID "${RW_ID:-$(hostname)-recap}"
	set_env RECAP_WORKER_LANES "${RW_LANES:-2}"
	set_env RECAP_WORKER_KINDS "${RW_KINDS:-recap}"
	[ -n "${RW_TTS:-}" ] && set_env TTS_URLS "$RW_TTS"
	write_pm2_config
	pm2 delete "$APP" >/dev/null 2>&1 || true
	pm2 start "$PM2CFG" >/dev/null
	pm2 save >/dev/null
	say "đã chạy $APP — id ${RW_ID:-$(hostname)-recap}, ${RW_LANES:-2} luồng, loại việc ${RW_KINDS:-recap}"
	sleep 8
	status
}

update() {
	pull_code
	(cd "$DIR" && { npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund >/dev/null; })
	for s in recap-phim recap-reel-en; do (cd "$DIR/skills/$s" && npm install --omit=dev --no-audit --no-fund >/dev/null); done
	[ -f "$PM2CFG" ] || write_pm2_config
	pm2 restart "$APP" >/dev/null 2>&1 || pm2 start "$PM2CFG" >/dev/null
	pm2 save >/dev/null
	say "đã khởi động lại $APP"
	sleep 5
	status
}

keepalive() {
	# pm2 chưa chạy (máy ảo WSL vừa bật) → resurrect danh sách đã save (worker + bgutil-pot).
	if ! pm2 pid "$APP" 2>/dev/null | grep -q '[0-9]'; then pm2 resurrect >/dev/null 2>&1 || pm2 start "$PM2CFG" >/dev/null; fi
	say "pm2 đã chạy ($(date '+%F %T')) — giữ WSL sống"
	exec sleep infinity
}

status() {
	pm2 ls 2>/dev/null | grep -E "name|$APP|bgutil" || say "pm2 chưa chạy"
	[ -f "$DIR/.env" ] || { say "chưa có $DIR/.env (chạy setup)"; return 0; }
	local coord tts tok
	envv() { grep -E "^$1=" "$DIR/.env" | tail -1 | cut -d= -f2- | sed 's/[[:space:]]*#.*//'; }
	coord="$(envv DIST_COORDINATOR_URL)"; tts="$(envv TTS_URLS)"; tok="$(envv DIST_TOKEN)"
	say "bot điều phối $coord: HTTP $(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tok" "$coord/dist/workers" || echo lỗi) (200 = với tới, đúng token)"
	local u
	for u in ${tts//,/ }; do say "TTS $u: $(curl -s -m 5 "$u/health" || echo 'không trả lời')"; done
	pm2 logs "$APP" --lines 12 --nostream 2>/dev/null | tail -12 || true
}

case "$CMD" in
	setup) setup ;;
	update) update ;;
	keepalive) keepalive ;;
	status) status ;;
	stop) pm2 stop "$APP" ;;
	*) echo "lệnh lạ: $CMD" >&2; exit 2 ;;
esac
