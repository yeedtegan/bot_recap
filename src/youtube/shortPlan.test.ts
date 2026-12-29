import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRecapSheet } from "../recap/sheet";
import { buildShortPlan, markShortUploaded, nextShortJobs, shortDescription, shortPlanCsv, shortPlaylistTitle, shortVideoTitle, type ShortLedgerItem } from "./shortPlan";
import { emptyUploadState, playlistTitle, videoTitle } from "./uploadPlan";

const parts = parseRecapSheet(
  [
    `"STT","Danh sách film recap","Link các phần/tập","Note"`,
    `"1","PHIM A","https://youtu.be/aaaaaaaaaa1",""`,
    `"2","PHIM B","https://youtu.be/bbbbbbbbbb1",""`,
    `"","","https://youtu.be/bbbbbbbbbb2",""`,
    `"3","PHIM C","https://youtu.be/cccccccccc1",""`,
  ].join("\n"),
);
/** d = xong, q = đang làm, f = lỗi. */
const item = (id: string, st: string): ShortLedgerItem => ({
  status: "queued",
  shorts: [...st].map((c, i) => ({
    index: i + 1, title: `đoạn ${i + 1}`, status: c === "d" ? "done" : c === "f" ? "failed" : "queued", ...(c === "d" ? { url: `https://f/${id}_${i + 1}.mp4` } : {}),
  })),
});
const ledger: Record<string, ShortLedgerItem> = {
  "yt:aaaaaaaaaa1": item("a", "dd"),
  "yt:bbbbbbbbbb1": item("b1", "dd"),
  "yt:bbbbbbbbbb2": item("b2", "dqd"),
  "yt:cccccccccc1": item("c", "dfd"),
};
const keys = (jobs: ReturnType<typeof nextShortJobs>) => jobs.flatMap((j) => j.upload.map((u) => u.key));

test("short: phim từ dưới lên, trong phim phần 1 → cuối, dừng ở short đầu tiên chưa xong", () => {
  const state = emptyUploadState();
  const films = buildShortPlan(parts, ledger, state);
  assert.deepEqual(films.map((f) => f.film), ["PHIM C", "PHIM B", "PHIM A"]);
  const all = ["yt:cccccccccc1#1", "yt:bbbbbbbbbb1#1", "yt:bbbbbbbbbb1#2", "yt:bbbbbbbbbb2#1", "yt:aaaaaaaaaa1#1", "yt:aaaaaaaaaa1#2"];
  assert.deepEqual(keys(nextShortJobs(films, state, "public")), all);
  assert.deepEqual(keys(nextShortJobs(films, state, "public", 3)), all.slice(0, 3));
  assert.equal(films[0].blockedAt?.status, "lỗi");
});

test("short: xong 1,2,3,6,7 → chỉ upload 1,2,3; 4,5 xong mới upload 4,5,6,7", () => {
  const state = emptyUploadState();
  const upload = (st: string) => keys(nextShortJobs(buildShortPlan(parts, { "yt:cccccccccc1": item("c", st) }, state), state, "public")).map((k) => Number(k.split("#")[1]));
  assert.deepEqual(upload("dddqqdd"), [1, 2, 3]);
  for (const n of [1, 2, 3]) state.videos[`yt:cccccccccc1#${n}`] = { videoId: `V${n}`, title: "t", uploadedAt: "x", inPlaylist: true };
  assert.deepEqual(upload("dddqqdd"), [], "4, 5 chưa xong → chưa upload 6, 7");
  assert.deepEqual(upload("ddddqdd"), [4], "4 xong, 5 chưa → chỉ upload 4");
  assert.deepEqual(upload("dddfddd"), [], "4 lỗi → 5, 6, 7 chờ");
  assert.deepEqual(upload("ddddddd"), [4, 5, 6, 7]);
});

test("short: link chưa có dàn ý chặn các phần sau của phim", () => {
  const b = buildShortPlan(parts, { "yt:bbbbbbbbbb2": ledger["yt:bbbbbbbbbb2"] }, emptyUploadState())[1];
  assert.deepEqual(b.toUpload, []);
  assert.equal(b.blockedAt?.status, "chưa có dàn ý");
});

test("short: tiêu đề / danh sách phát không trùng recap dài, ≤ 100 ký tự", () => {
  assert.equal(shortVideoTitle({ film: "PHIM A", part: 1, partCount: 1, short: 2 }), "PHIM A | Short 2");
  assert.equal(shortVideoTitle({ film: "PHIM B", part: 2, partCount: 2, short: 1 }), "PHIM B | Phần 2 – Short 1");
  assert.notEqual(shortVideoTitle({ film: "PHIM B", part: 1, partCount: 2, short: 1 }), videoTitle({ film: "PHIM B", part: 1, partCount: 2 }));
  assert.notEqual(shortPlaylistTitle("PHIM A"), playlistTitle("PHIM A"));
  const long = shortVideoTitle({ film: "X".repeat(200), part: 12, partCount: 20, short: 34 });
  assert.ok(long.length <= 100 && long.endsWith("| Phần 12 – Short 34"));
});

test("short: tên YouTube = tên rút gọn trong dàn ý (link đầu có dàn ý), tên trên sheet vào mô tả", () => {
  const named = { ...ledger, "yt:bbbbbbbbbb1": { ...ledger["yt:bbbbbbbbbb1"], outline: { film: "PHIM B", shortName: "Tên Việt" } }, "yt:bbbbbbbbbb2": { ...ledger["yt:bbbbbbbbbb2"], outline: { shortName: "Tên Khác" } } };
  const b = buildShortPlan(parts, named, emptyUploadState())[1];
  assert.equal(b.filmKey, "phim b");
  assert.deepEqual(b.toUpload.map(shortVideoTitle), ["Tên Việt | Phần 1 – Short 1", "Tên Việt | Phần 1 – Short 2", "Tên Việt | Phần 2 – Short 1"]);
  assert.equal(shortDescription(b.toUpload[0]), "đoạn 1\n\nRecap phim Tên Việt – Phần 1 – Short 1/2.\nTên gốc: PHIM B\n\n#Shorts");
});

test("short --mark: ghi sổ rồi không upload lại; chặn key sai, trùng video, thiếu danh sách phát", () => {
  const state = emptyUploadState();
  const films = buildShortPlan(parts, ledger, state);
  const mark = (key: string, v: string, pl?: string) => markShortUploaded(state, films, key, v, pl);
  assert.throws(() => mark("yt:bbbbbbbbbb1#1", "VVVVVVVVVV1"), /danh sách phát/);
  assert.match(mark("yt:bbbbbbbbbb1#1", "VVVVVVVVVV1", "PLxxxxxxxxxx"), /PHIM B \| Phần 1 – Short 1/);
  assert.match(mark("yt:bbbbbbbbbb1#2", "VVVVVVVVVV2"), /Short 2/); // danh sách phát đã có trong sổ
  assert.throws(() => mark("yt:bbbbbbbbbb2#1", "VVVVVVVVVV1"), /short khác/);
  assert.throws(() => mark("yt:bbbbbbbbbb2#2", "VVVVVVVVVV3"), /chưa làm xong/);
  assert.throws(() => mark("yt:khong-co#1", "VVVVVVVVVV3"), /không có short/);
  const after = buildShortPlan(parts, ledger, state);
  const jobs = nextShortJobs(after, state, "public");
  assert.deepEqual(jobs[1].upload.map((u) => u.key), ["yt:bbbbbbbbbb2#1"]);
  assert.equal(jobs[1].playlist.playlistId, "PLxxxxxxxxxx");
  assert.match(shortPlanCsv(after, state), /youtube\.com\/shorts\/VVVVVVVVVV1/);
});
