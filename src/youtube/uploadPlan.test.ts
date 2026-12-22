import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRecapSheet } from "../recap/sheet";
import { buildPlan, emptyUploadState, filmKey, findPlaylist, findUploaded, markUploaded, nextJobs, planCsv, playlistTitle, videoTitle, type LedgerItem } from "./uploadPlan";

const A = "XUYÊN KHÔNG LÀM THIẾU GIA ĂN CHƠI khi kẻ ngốc cả gan đòi làm phò mã Đại Đường";
const CSV = [
  `"STT","Danh sách film recap","Link các phần/tập","Note"`,
  `"1","[Tập 1-16] ${A}","https://www.youtube.com/watch?v=aaaaaaaaaa1",""`,
  `"","[Tập 42-47] ${A}","https://www.youtube.com/watch?v=aaaaaaaaaa2",""`,
  `"2","PHIM B","https://www.youtube.com/watch?v=bbbbbbbbbb1",""`,
  `"","PHIM B","https://www.youtube.com/watch?v=bbbbbbbbbb2",""`,
  `"3","PHIM C","https://www.youtube.com/watch?v=cccccccccc1",""`,
].join("\n");
const parts = parseRecapSheet(CSV);
const done = (n: string): LedgerItem => ({ status: "done", url: `https://files.example/recap_${n}.mp4` });

test("buildPlan: upload các phần liền mạch đã recap xong theo thứ tự sheet, dừng ở phần đầu tiên chưa xong", () => {
  const ledger: Record<string, LedgerItem> = {
    "yt:aaaaaaaaaa1": done("a1"),
    "yt:aaaaaaaaaa2": done("a2"),
    "yt:bbbbbbbbbb1": done("b1"),
    "yt:bbbbbbbbbb2": { status: "queued" },
    "yt:cccccccccc1": { status: "failed", error: "unavailable: video bị xoá" },
  };
  const { rows, films } = buildPlan(parts, ledger, emptyUploadState());
  assert.deepEqual(
    rows.map((r) => [r.film === A ? "A" : r.film, r.part, r.partCount, r.status]),
    [
      ["A", 1, 2, "đã recap"],
      ["A", 2, 2, "đã recap"],
      ["PHIM B", 1, 2, "đã recap"],
      ["PHIM B", 2, 2, "đang recap"],
      ["PHIM C", 1, 1, "lỗi recap"],
    ],
  );
  // PHIM B: phần 1 xong, phần 2 đang recap → upload phần 1, chờ phần 2. PHIM C: phần 1 lỗi → chờ.
  assert.deepEqual(
    films.map((f) => [f.complete, f.toUpload.map((r) => r.part), f.blockedAt?.part ?? null]),
    [[true, [1, 2], null], [false, [1], 2], [false, [], 1]],
  );
  assert.equal(rows[0].recapUrl, "https://files.example/recap_a1.mp4");
  assert.equal(rows[4].error, "unavailable: video bị xoá");
});

test("buildPlan: đã upload thì không upload lại; đã upload mà chưa vào danh sách phát thì thêm lại; sheet thêm phần mới → chỉ upload phần mới", () => {
  const ledger: Record<string, LedgerItem> = { "yt:aaaaaaaaaa1": done("a1"), "yt:aaaaaaaaaa2": done("a2") };
  const state = emptyUploadState();
  state.videos["yt:aaaaaaaaaa1"] = { videoId: "V1", title: "t", uploadedAt: "x", inPlaylist: true };
  state.videos["yt:aaaaaaaaaa2"] = { videoId: "V2", title: "t", uploadedAt: "x" };
  state.playlists[filmKey(A)] = { playlistId: "PL1", title: A, createdAt: "x" };
  let { films } = buildPlan(parts, ledger, state);
  assert.deepEqual(films[0].toUpload, []);
  assert.deepEqual(films[0].toAddToPlaylist.map((r) => r.part), [2]);

  const more = parseRecapSheet(CSV.replace(`"2","PHIM B"`, `"","${A}","https://www.youtube.com/watch?v=aaaaaaaaaa3",""\n"2","PHIM B"`));
  state.videos["yt:aaaaaaaaaa2"].inPlaylist = true;
  ({ films } = buildPlan(more, { ...ledger, "yt:aaaaaaaaaa3": done("a3") }, state));
  assert.deepEqual(films[0].toUpload.map((r) => [r.part, r.partCount]), [[3, 3]]);
  const csv = planCsv(buildPlan(more, ledger, state).rows, state);
  assert.match(csv.split("\n")[1], /,https:\/\/youtu\.be\/V1,https:\/\/www\.youtube\.com\/playlist\?list=PL1,/);
});

test("videoTitle / playlistTitle: '<Tên phim> | Phần k', phim 1 phần chỉ tên; cắt ≤ 100 / 150 ký tự, bỏ < >", () => {
  assert.equal(videoTitle({ film: "PHIM B", part: 2, partCount: 3 }), "PHIM B | Phần 2");
  assert.equal(videoTitle({ film: "PHIM <C>", part: 1, partCount: 1 }), "PHIM C");
  const long = videoTitle({ film: A + " " + A, part: 12, partCount: 20 });
  assert.equal(long.length, 100);
  assert.match(long, /… \| Phần 12$/);
  assert.ok(playlistTitle(A.repeat(3)).length <= 150);
  assert.equal(filmKey(`[Tập 1-16] ${A}`), filmKey(`[Tập 42-47]  ${A.toLowerCase()}`));
});

test("nextJobs + markUploaded (upload qua YouTube Studio): theo thứ tự, --limit, ghi sổ rồi không đưa lại", () => {
  const ledger: Record<string, LedgerItem> = { "yt:aaaaaaaaaa1": done("a1"), "yt:aaaaaaaaaa2": done("a2"), "yt:cccccccccc1": done("c1") };
  const state = emptyUploadState();
  let jobs = nextJobs(buildPlan(parts, ledger, state).films, state, "public", 2, "Kênh FilmFever");
  assert.deepEqual(jobs.map((j) => [j.film === A ? "A" : j.film, j.playlist.playlistId, j.upload.map((u) => u.part)]), [["A", null, [1, 2]]]);
  assert.equal(jobs[0].upload[0].title, `${A} | Phần 1`);
  assert.equal(jobs[0].upload[0].description, `Recap phim ${A} – Phần 1/2.\n\nKênh FilmFever`);
  assert.equal(jobs[0].upload[0].recapUrl, "https://files.example/recap_a1.mp4");

  const films = buildPlan(parts, ledger, state).films;
  assert.match(markUploaded(state, films, "yt:aaaaaaaaaa1", "VIDEO000001", "PLplaylist0001"), /Phần 1 → https:\/\/youtu\.be\/VIDEO000001$/);
  assert.throws(() => markUploaded(state, films, "yt:khongco", "VIDEO000002"), /không có phần/);
  // Phim chưa có danh sách phát trong sổ → bắt buộc --playlist-id.
  assert.throws(() => markUploaded(state, films, "yt:cccccccccc1", "VIDEO000003"), /--playlist-id/);
  assert.throws(() => markUploaded(state, films, "yt:aaaaaaaaaa2", "x y"), /video-id không hợp lệ/);
  jobs = nextJobs(buildPlan(parts, ledger, state).films, state, "public");
  assert.deepEqual(jobs.map((j) => [j.film === A ? "A" : j.film, j.playlist.playlistId, j.upload.map((u) => u.key)]), [
    ["A", "PLplaylist0001", ["yt:aaaaaaaaaa2"]],
    ["PHIM C", null, ["yt:cccccccccc1"]],
  ]);
  // PHIM B chưa phần nào xong (phần 1 chưa xếp) → không có việc.
  assert.ok(!jobs.some((j) => j.film === "PHIM B"));
  assert.equal(state.videos["yt:aaaaaaaaaa1"].inPlaylist, true);
});

test("findPlaylist: dùng lại danh sách phát cùng tên đã có trên kênh (đúng tên hoặc cùng phim khác hoa thường / nhãn tập)", () => {
  const lists = [
    { id: "PL_other", title: "PHIM KHÁC" },
    { id: "PL_a_lower", title: `[Tập 1-16]  ${A.toLowerCase()}` },
    { id: "PL_a", title: A },
  ];
  assert.equal(findPlaylist(lists, A)?.id, "PL_a", "ưu tiên đúng tên script đặt");
  assert.equal(findPlaylist(lists.slice(0, 2), A)?.id, "PL_a_lower");
  assert.equal(findPlaylist(lists, "PHIM MỚI"), undefined);
});

test("findUploaded: video cùng tiêu đề đã có trên kênh (upload trước mà chưa ghi sổ / upload tay) → dùng lại, không upload trùng", () => {
  const uploads = [
    { id: "V_other", title: "PHIM B | Phần 1" },
    { id: "V_a2", title: `  ${A} | Phần 2 ` },
  ];
  assert.equal(findUploaded(uploads, `${A} | Phần 2`)?.id, "V_a2");
  assert.equal(findUploaded(uploads, `${A} | Phần 3`), undefined);
  assert.equal(findUploaded(uploads, "PHIM B | Phần 1")?.id, "V_other");
});

test("buildPlan: phần 1–3 xong, 4–6 chưa, 7–8 xong → upload 1–3; 4–6 xong thì upload tiếp 4–8", () => {
  const csv = [`"STT","Danh sách film recap","Link các phần/tập","Note"`]
    .concat([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `"","PHIM D","https://www.youtube.com/watch?v=dddddddddd${n}",""`))
    .join("\n");
  const d = parseRecapSheet(csv);
  const ledger: Record<string, LedgerItem> = {};
  for (const n of [1, 2, 3, 7, 8]) ledger[`yt:dddddddddd${n}`] = done(`d${n}`);
  ledger["yt:dddddddddd4"] = { status: "queued" };
  ledger["yt:dddddddddd5"] = { status: "failed", error: "lỗi" };
  const state = emptyUploadState();
  let [film] = buildPlan(d, ledger, state).films;
  assert.deepEqual(film.toUpload.map((r) => r.part), [1, 2, 3]);
  assert.equal(film.blockedAt?.part, 4);

  // Đã upload 1–3; 4–6 recap xong → upload tiếp 4–8 (theo thứ tự).
  for (const n of [1, 2, 3]) state.videos[`yt:dddddddddd${n}`] = { videoId: `V${n}`, title: "t", uploadedAt: "x", inPlaylist: true };
  for (const n of [4, 5, 6]) ledger[`yt:dddddddddd${n}`] = done(`d${n}`);
  [film] = buildPlan(d, ledger, state).films;
  assert.deepEqual(film.toUpload.map((r) => r.part), [4, 5, 6, 7, 8]);
  assert.equal(film.blockedAt, undefined);
});
