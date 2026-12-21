#!/bin/bash
# Burned-in subtitles → timestamped text, one line per change.
# subs.sh <video> <workdir> [every_seconds=2] [crop=iw*0.8:ih*0.16:iw*0.1:ih*0.82] [lang=vi-VT]
# Writes <workdir>/subs.txt ("mm:ss text"). Check one frame first if subtitles sit elsewhere.
set -euo pipefail
VIDEO="$1"; W="$2"; EVERY="${3:-2}"; CROP="${4:-iw*0.8:ih*0.16:iw*0.1:ih*0.82}"; LANG_CODE="${5:-vi-VT}"
HERE="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$W/strips"
rm -f "$W"/strips/*.jpg
ffmpeg -v error -i "$VIDEO" -vf "fps=1/$EVERY,crop=$CROP,scale=1200:-1" -q:v 3 "$W/strips/%05d.jpg"
if [ "$(uname)" = Darwin ]; then
	# macOS: Vision (ocr.swift)
	[ -x "$HERE/ocr" ] || swiftc -O "$HERE/ocr.swift" -o "$HERE/ocr"
	"$HERE/ocr" "$W/strips" "$LANG_CODE" > "$W/ocr.tsv"
else
	# Linux (VPS): tesseract — vi-* → vie, zh-Hans → chi_sim, zh-Hant → chi_tra, en-* → eng
	case "$LANG_CODE" in
		vi*) TL=vie ;; zh-Hant*) TL=chi_tra ;; zh*) TL=chi_sim ;; en*) TL=eng ;; ja*) TL=jpn ;; ko*) TL=kor ;; *) TL=eng ;;
	esac
	command -v tesseract >/dev/null || { echo "Thiếu tesseract: apt-get install -y tesseract-ocr tesseract-ocr-$TL" >&2; exit 1; }
	# Tiền xử lý: phóng 1.5x, xám, giữ chữ SÁNG (phụ đề trắng/vàng) thành chữ đen trên nền trắng — bỏ được phần lớn dòng rác do nền.
	# Phụ đề tối trên nền sáng: OCR_THRESHOLD=off để đọc ảnh gốc.
	rm -rf "$W/strips_bin" "$W/ocr_txt"; mkdir -p "$W/strips_bin" "$W/ocr_txt"
	if [ "${OCR_THRESHOLD:-200}" = off ]; then
		cp "$W"/strips/*.jpg "$W/strips_bin/"
	else
		ffmpeg -v error -i "$W/strips/%05d.jpg" -vf "scale=iw*1.5:-1,format=gray,lutyuv=y=if(gt(val\,${OCR_THRESHOLD:-200})\,0\,255)" "$W/strips_bin/%05d.png"
	fi
	export TL W
	ls "$W/strips_bin" | xargs -P "$(nproc 2>/dev/null || echo 2)" -I{} sh -c \
		'OMP_THREAD_LIMIT=1 tesseract "$W/strips_bin/{}" - -l "$TL" --psm 6 2>/dev/null | tr "\n" " " | tr -s " " | sed "s/^ //; s/ \$//" > "$W/ocr_txt/{}.txt"'
	: > "$W/ocr.tsv"
	for f in "$W"/strips/*.jpg; do
		n=$(basename "$f" .jpg)
		o="$W/ocr_txt/$n.png.txt"; [ -f "$o" ] || o="$W/ocr_txt/$n.jpg.txt"
		t=""; [ -f "$o" ] && t=$(head -c 2000 "$o")
		printf '%s\t%s\n' "$(basename "$f")" "$t" >> "$W/ocr.tsv"
	done
fi
python3 -I - "$W" "$EVERY" <<'EOF'
import sys
w, every = sys.argv[1], float(sys.argv[2])
out, prev = [], ''
for line in open(f'{w}/ocr.tsv', encoding='utf-8'):
    f, _, t = line.rstrip('\n').partition('\t')
    t = t.strip()
    if not t or t == prev:
        prev = t
        continue
    s = int((int(f[:5]) - 1) * every)
    out.append(f'{s // 60:02d}:{s % 60:02d} {t}')
    prev = t
open(f'{w}/subs.txt', 'w', encoding='utf-8').write('\n'.join(out) + '\n')
print(f'{len(out)} lines -> {w}/subs.txt')
EOF
