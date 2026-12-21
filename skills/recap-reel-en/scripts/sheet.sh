#!/bin/bash
# Contact sheet: the middle frame of every built segment, to check scenes match the narration.
# sheet.sh <workdir>   → <workdir>/sheet.jpg (8 per row)
set -euo pipefail
W="$1"
rm -f "$W"/m-*.jpg
n=0
for p in "$W"/part-*.mp4; do
	d=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$p")
	ffmpeg -v error -y -ss "$(echo "$d/2" | bc -l)" -i "$p" -frames:v 1 -vf "crop=1080:1300:0:280,scale=240:-1" "$W/m-$(printf %02d $n).jpg"
	n=$((n + 1))
done
rows=$(( (n + 7) / 8 ))
ffmpeg -v error -y -i "$W/m-%02d.jpg" -vf "tile=8x$rows" "$W/sheet.jpg"
echo "$W/sheet.jpg ($n segments)"
