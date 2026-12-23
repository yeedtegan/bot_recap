import assert from "node:assert/strict";
import { test } from "node:test";
import { filmStatusAt, formatFilmStatus, parseRows } from "./filmStatus";
import type { SheetPart } from "./sheet";

const p = (row: number, title: string, partIndex: number, episode?: string): SheetPart => ({
  key: `yt:v${row}`,
  link: `https://youtu.be/v${row}`,
  title,
  ...(episode ? { episode } : {}),
  partIndex,
  partCount: 0,
  note: "",
  row,
});

test("filmStatusAt: cả phim chứa dòng (dòng liền nhau cùng tên), trạng thái từng phần, hoàn thành khi mọi phần xong", () => {
  const parts = [p(2, "Phim A", 1, "Tập 1-5"), p(3, "phim  a", 2), p(4, "Phim A", 3), p(5, "Phim B", 1), p(7, "Phim A", 1)];
  const items = {
    "yt:v2": { status: "done", url: "http://x/a1.mp4" },
    "yt:v3": { status: "failed", error: "transient: EAI_AGAIN" },
    "yt:v4": { status: "queued" },
    "yt:v5": { status: "done", url: "http://x/b.mp4" },
  };
  const a = filmStatusAt(parts, items, 3)!;
  assert.deepEqual(a.parts.map((x) => [x.row, x.state]), [[2, "done"], [3, "failed"], [4, "queued"]]);
  assert.equal(a.done, 1);
  assert.equal(a.complete, false);
  const text = formatFilmStatus(a);
  assert.match(text, /Phim A — 1\/3 phần xong/);
  assert.match(text, /👉 dòng 3 phần 2: ❌ transient: EAI_AGAIN/);
  assert.match(text, /dòng 2 phần 1 \[Tập 1-5\]: ✅ http:\/\/x\/a1\.mp4/);

  const b = filmStatusAt(parts, items, 5)!;
  assert.equal(b.parts.length, 1);
  assert.ok(b.complete);
  assert.match(formatFilmStatus(b), /HOÀN THÀNH/);
  // Cùng tên nhưng không liền nhau → phim khác; chưa có trong sổ → chưa đọc tới.
  assert.deepEqual(filmStatusAt(parts, items, 7)!.parts.map((x) => x.state), ["unread"]);
  assert.equal(filmStatusAt(parts, items, 6), null);
});

test("parseRows: danh sách, khoảng, bỏ trùng; sai → lỗi", () => {
  assert.deepEqual(parseRows(["3,9"]), [3, 9]);
  assert.deepEqual(parseRows(["12-14", "3", "13"]), [12, 13, 14, 3]);
  assert.throws(() => parseRows(["abc"]), /không hợp lệ/);
  assert.throws(() => parseRows(["9-3"]), /không hợp lệ/);
});
