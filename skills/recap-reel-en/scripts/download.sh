#!/bin/bash
# Download a Facebook reel / YouTube (video, Shorts) / TikTok… (any yt-dlp supported link) and print its info.
# download.sh <link> [outdir=~/Downloads]   → prints the saved file path on the last line
#
# - Link có &list=… chỉ tải đúng video đó (--no-playlist).
# - Tải KHÔNG cookie trước (video công khai không cần đăng nhập). Thất bại (video riêng tư / YouTube bắt "confirm you're not
#   a bot" trên VPS) mà máy có cookie → tải lại BẰNG cookie. Cookie: file Netscape cookies.txt, ưu tiên:
#     $YTDLP_COOKIES → link YouTube: $YT_COOKIES_FILE (recap-worker đặt = file riêng của worker) hoặc ~/.config/yt-cookies.txt
#     | link Facebook: $FB_COOKIES_FILE hoặc ~/.config/fb-cookies.txt → ~/.config/ytdlp-cookies.txt (mọi link; bỏ qua khi
#     đã đặt file riêng của site — nhiều worker 1 máy không dùng chung cookies)
#   hoặc YTDLP_BROWSER=chrome để đọc cookie thẳng từ trình duyệt (chỉ máy có trình duyệt).
#   Không in nội dung cookie ra log.
# - File cookie gốc (bản admin gửi) KHÔNG đưa thẳng cho yt-dlp — yt-dlp ghi đè file --cookies sau mỗi lần chạy (YouTube xoay
#   cookie / trả cookie đã đăng xuất → hỏng file gốc). yt-dlp dùng bản làm việc <file>.work (giữ cookie xoay vòng giữa các lần);
#   file gốc mới hơn (vừa gửi cookies mới) → chép lại bản làm việc. Bản làm việc bị đòi đăng nhập mà khác file gốc → khôi phục
#   từ file gốc, thử lại 1 lần. File gốc chỉ đổi khi admin gửi → worker không tưởng nhầm "đã có cookies mới".
# - YouTube cần JS runtime: dùng deno nếu có, không thì node (--js-runtimes node).
# - Giảm bị YouTube coi là bot: 1 lần gọi yt-dlp / lần thử (in INFO + tải chung), nghỉ giữa các request (--sleep-requests);
#   PO Token tự dùng nếu máy cài plugin bgutil-ytdlp-pot-provider (deploy/setup-vps.sh).
# - YTDLP_YT_COOKIES_FIRST=1 (máy có IP bị YouTube chặn hẳn khi không đăng nhập, vd VPS): link YouTube tải BẰNG cookie
#   ngay, không thử không cookie (lượt thử chắc chắn bị chặn chỉ làm IP / tài khoản bị đánh dấu nặng hơn). Link khác giữ nguyên.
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

OPTS=(--no-playlist --sleep-requests 1)
COOKIE_OPTS=()
WORK=""
# Bản làm việc = bản sao file cookie gốc (quyền 600).
reset_work() { (umask 077; cp "$COOKIES" "$WORK.tmp") && chmod 600 "$WORK.tmp" && mv -f "$WORK.tmp" "$WORK"; }
COOKIES="${YTDLP_COOKIES:-}"
if [ -z "$COOKIES" ]; then
	case "$LINK" in
		*youtube.com*|*youtu.be*) SITE="${YT_COOKIES_FILE:-$HOME/.config/yt-cookies.txt}"; OWN="${YT_COOKIES_FILE:-}" ;;
		*facebook.com*|*fb.watch*|*fb.com*) SITE="${FB_COOKIES_FILE:-$HOME/.config/fb-cookies.txt}"; OWN="${FB_COOKIES_FILE:-}" ;;
		*) SITE=""; OWN="" ;;
	esac
	if [ -n "$OWN" ]; then
		[ -s "$OWN" ] && COOKIES="$OWN"
	else
		for c in "$SITE" "$HOME/.config/ytdlp-cookies.txt"; do
			[ -n "$c" ] && [ -s "$c" ] && { COOKIES="$c"; break; }
		done
	fi
fi
if [ -n "$COOKIES" ]; then
	[ -s "$COOKIES" ] || { echo "Không đọc được file cookie: $COOKIES" >&2; exit 1; }
	WORK="$COOKIES.work"
	{ [ -s "$WORK" ] && [ ! "$COOKIES" -nt "$WORK" ]; } || reset_work
	COOKIE_OPTS=(--cookies "$WORK")
elif [ -n "${YTDLP_BROWSER:-}" ]; then
	COOKIE_OPTS=(--cookies-from-browser "$YTDLP_BROWSER")
fi
if ! command -v deno >/dev/null && command -v node >/dev/null; then
	OPTS+=(--js-runtimes node)
fi

# reel-<id>.mp4; best mp4 video + audio, merged. $@ = tuỳ chọn cookie (trống = không cookie).
fetch() {
	local out
	out=$(yt-dlp "${OPTS[@]}" "$@" -f "bv*+ba/b" --merge-output-format mp4 -o "$OUT_DIR/reel-%(id)s.%(ext)s" \
		--print "video:INFO %(title).120s | %(uploader)s | %(duration_string)s" \
		--print after_move:filepath --no-simulate "$LINK") || true
	grep '^INFO ' <<<"$out" | head -1 || true
	FILE=$(grep -v '^INFO ' <<<"$out" | tail -1) || true
}
# Tải bằng cookie; bản làm việc hỏng (khác file gốc) → khôi phục từ file gốc, thử lại 1 lần.
fetch_cookie() {
	fetch "${COOKIE_OPTS[@]}"
	if [ ! -s "$FILE" ] && [ -n "$WORK" ] && ! cmp -s "$COOKIES" "$WORK"; then
		echo "Bản cookie làm việc bị đòi đăng nhập → khôi phục từ file gốc, thử lại" >&2
		reset_work
		fetch "${COOKIE_OPTS[@]}"
	fi
}
FILE=""
IS_YT=0
case "$LINK" in *youtube.com*|*youtu.be*) IS_YT=1 ;; esac
if [ "${YTDLP_YT_COOKIES_FIRST:-0}" = 1 ] && [ "$IS_YT" = 1 ] && [ ${#COOKIE_OPTS[@]} -gt 0 ]; then
	echo "TẢI YouTube bằng cookie luôn (YTDLP_YT_COOKIES_FIRST=1): ${COOKIES:-trình duyệt $YTDLP_BROWSER}" >&2
	fetch_cookie
else
	echo "TẢI không cookie..." >&2
	fetch
fi
if [ ! -s "$FILE" ] && [ ${#COOKIE_OPTS[@]} -gt 0 ] && ! { [ "${YTDLP_YT_COOKIES_FIRST:-0}" = 1 ] && [ "$IS_YT" = 1 ]; }; then
	echo "Không cookie thất bại → tải lại bằng cookie ${COOKIES:-trình duyệt $YTDLP_BROWSER}" >&2
	fetch_cookie
fi
[ -s "$FILE" ] || { echo "Tải thất bại: $LINK (video riêng tư / YouTube chặn IP → cần file cookie còn hạn, xem đầu script)" >&2; exit 1; }
ffprobe -v error -select_streams v:0 -show_entries stream=width,height -show_entries format=duration -of csv=p=0 "$FILE" | tr '\n' ' '
echo
echo "$FILE"
