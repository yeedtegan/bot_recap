#!/usr/bin/env bash
# Đồng bộ repo bot_recap từ máy này lên VPS rồi cài môi trường (bot recap hoặc recap-worker đều dùng chung).
#
#   bash deploy/deploy.sh <user@host> [--dir bot_recap] [--no-setup] [--yt-cookies f] [--fb-cookies f] [--cookies f]
#   SSH_PORT=2222 bash deploy/deploy.sh root@1.2.3.4
#
# - rsync repo → VPS ~/<dir>/ (mặc định ~/bot_recap; bỏ node_modules, dist, storage, .env, binary OCR macOS) — .env trên VPS
#   giữ nguyên (tạo tay lần đầu: cp .env.example .env).
# - Cookie (file Netscape cookies.txt) → VPS ~/.config/ (chmod 600, không in nội dung):
#   --yt-cookies f → yt-cookies.txt | --fb-cookies f → fb-cookies.txt | --cookies f → ytdlp-cookies.txt (mọi link).
#   Cookie = mật khẩu: dùng tài khoản phụ, không commit / gửi qua chat (gửi qua nút "🍪 Cookies FB/YouTube" cũng được).
# - Chạy deploy/setup-vps.sh trên VPS (apt + pipx + npm) — bỏ qua bằng --no-setup (chỉ cập nhật code).
# Xong: khởi động lại bot / worker trên VPS (vd pm2 restart bot_recap) để nhận code mới.
set -euo pipefail

HOST="${1:-}"
[ -n "$HOST" ] || { echo "Cách dùng: $0 <user@host> [--dir bot_recap] [--no-setup] [--yt-cookies f] [--fb-cookies f]" >&2; exit 2; }
shift
DIR="bot_recap"
SETUP=1
COOKIE_SRC=(); COOKIE_DST=()
while [ $# -gt 0 ]; do
	case "$1" in
		--no-setup) SETUP=0 ;;
		--dir) DIR="${2:?--dir cần tên thư mục}"; shift ;;
		--cookies|--yt-cookies|--fb-cookies)
			[ -n "${2:-}" ] && [ -s "$2" ] || { echo "$1: không thấy file cookie '${2:-}'" >&2; exit 1; }
			case "$1" in --cookies) d=ytdlp-cookies.txt ;; --yt-cookies) d=yt-cookies.txt ;; *) d=fb-cookies.txt ;; esac
			COOKIE_SRC+=("$2"); COOKIE_DST+=("$d"); shift ;;
		*) echo "Tham số lạ: $1" >&2; exit 2 ;;
	esac
	shift
done
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SSH=(ssh -p "${SSH_PORT:-22}" -o ServerAliveInterval=30)
RSH="ssh -p ${SSH_PORT:-22}"

echo "==> Đồng bộ repo → $HOST:~/$DIR/"
"${SSH[@]}" "$HOST" "mkdir -p ~/$DIR"
rsync -az --delete -e "$RSH" \
	--exclude node_modules --exclude dist --exclude storage --exclude .env --exclude .git --exclude .DS_Store \
	--exclude 'skills/*/scripts/ocr' \
	"$ROOT/" "$HOST:$DIR/"

if [ ${#COOKIE_SRC[@]} -gt 0 ]; then
	echo "==> Chép cookie → ~/.config/ (chmod 600)"
	"${SSH[@]}" "$HOST" "mkdir -p ~/.config && chmod 700 ~/.config"
	for i in "${!COOKIE_SRC[@]}"; do
		rsync -q -e "$RSH" --chmod=F600 "${COOKIE_SRC[$i]}" "$HOST:.config/${COOKIE_DST[$i]}"
		echo "    ~/.config/${COOKIE_DST[$i]}"
	done
fi

if [ "$SETUP" = 1 ]; then
	echo "==> Cài môi trường trên VPS (lần đầu mất vài phút)"
	"${SSH[@]}" "$HOST" "cd ~/$DIR && bash deploy/setup-vps.sh"
fi

cat <<EOF

✅ Xong. Trên VPS (~/$DIR):
  cp .env.example .env   # lần đầu, rồi điền
  npm run dev            # bot recap      | npm run recap-worker   # máy chỉ làm recap-worker
EOF
