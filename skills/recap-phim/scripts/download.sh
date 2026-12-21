#!/bin/bash
# Download a Facebook reel / YouTube (video, Shorts) / TikTok… (any yt-dlp supported link) and print its info.
# download.sh <link> [outdir=~/Downloads]   → prints the saved file path on the last line
#
# - Link có &list=… chỉ tải đúng video đó (--no-playlist).
# - Cookie (video riêng tư / YouTube bắt "confirm you're not a bot" trên VPS) — file Netscape cookies.txt, ưu tiên:
#     $YTDLP_COOKIES → ~/.config/yt-cookies.txt (link YouTube) | ~/.config/fb-cookies.txt (link Facebook)
#     → ~/.config/ytdlp-cookies.txt (mọi link)
#   hoặc YTDLP_BROWSER=chrome để đọc cookie thẳng từ trình duyệt (chỉ máy có trình duyệt).
#   Không in nội dung cookie ra log.
# - YouTube cần JS runtime: dùng deno nếu có, không thì node (--js-runtimes node).
set -euo pipefail
LINK="$1"; OUT_DIR="${2:-$HOME/Downloads}"
if [ "$(uname)" = Darwin ]; then
	command -v yt-dlp >/dev/null || brew install yt-dlp
	command -v ffmpeg >/dev/null || brew install ffmpeg
else
	command -v yt-dlp >/dev/null || { echo "Thiếu yt-dlp (chạy lại setup VPS)" >&2; exit 1; }
	command -v ffmpeg >/dev/null || { echo "Thiếu ffmpeg (chạy lại setup VPS)" >&2; exit 1; }
fi
mkdir -p "$OUT_DIR"

OPTS=(--no-playlist)
COOKIES="${YTDLP_COOKIES:-}"
if [ -z "$COOKIES" ]; then
	case "$LINK" in
		*youtube.com*|*youtu.be*) SITE="$HOME/.config/yt-cookies.txt" ;;
		*facebook.com*|*fb.watch*|*fb.com*) SITE="$HOME/.config/fb-cookies.txt" ;;
		*) SITE="" ;;
	esac
	for c in "$SITE" "$HOME/.config/ytdlp-cookies.txt"; do
		[ -n "$c" ] && [ -s "$c" ] && { COOKIES="$c"; break; }
	done
fi
if [ -n "$COOKIES" ]; then
	[ -s "$COOKIES" ] || { echo "Không đọc được file cookie: $COOKIES" >&2; exit 1; }
	OPTS+=(--cookies "$COOKIES")
	echo "COOKIES $COOKIES" >&2
elif [ -n "${YTDLP_BROWSER:-}" ]; then
	OPTS+=(--cookies-from-browser "$YTDLP_BROWSER")
fi
if ! command -v deno >/dev/null && command -v node >/dev/null; then
	OPTS+=(--js-runtimes node)
fi

yt-dlp "${OPTS[@]}" --skip-download --print "INFO %(title).120s | %(uploader)s | %(duration_string)s" "$LINK" || true
# reel-<id>.mp4; best mp4 video + audio, merged
FILE=$(yt-dlp "${OPTS[@]}" -f "bv*+ba/b" --merge-output-format mp4 -o "$OUT_DIR/reel-%(id)s.%(ext)s" \
	--print after_move:filepath --no-simulate "$LINK" | tail -1) || true
[ -s "$FILE" ] || { echo "Tải thất bại: $LINK (video riêng tư / YouTube chặn IP → cần file cookie, xem đầu script)" >&2; exit 1; }
ffprobe -v error -select_streams v:0 -show_entries stream=width,height -show_entries format=duration -of csv=p=0 "$FILE" | tr '\n' ' '
echo
echo "$FILE"
