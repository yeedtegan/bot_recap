import assert from "node:assert/strict";
import test from "node:test";
import { linkKey, parseCsv, parseRecapSheet, partLabel, recapHints, sameFilmTitle, sheetCsvUrl } from "./sheet";

// Trích nguyên văn CSV trang "film recap" (gviz) — 2026-12-21.
const CSV = `"STT ","Danh sách film recap","Link các phần/tập","Note","link recap (vi)",""
"1","THANH NIÊN XUYÊN KHÔNGVỀ ĐÔNG HÁN LOẠN THẾ làm đệ nhất võ tuớbg quét sạch tam quốc","https://www.youtube.com/watch?v=Ok4ZcDbZIbI","","",""
"","","https://www.youtube.com/watch?v=_-vY-dyBUo0","","",""
"","","https://www.youtube.com/watch?v=C8si3W6BCWo","","",""
"2","THANH NIÊN XUYÊN KHÔNG VỀ SÙNG TRINH làm tổng binh giúp Đại Minh hồi sinh","https://www.youtube.com/watch?v=pamtMkrZ2No","phần 1","",""
"","","https://www.youtube.com/watch?v=r59ORJDI8Ec","phần 2 )tập 1-10)","",""
"","XUYÊN KHÔNG LÀM HOÀNG ĐẾ PHẾ VẬT đại phá 13.000 quân Thanh, chấn hưng Đại Minh","https://www.youtube.com/watch?v=BtGPbRDeYCY","","",""
"","","https://www.youtube.com/watch?v=5bx4UA5O4-U","","",""
"","THANH NIÊN XUYÊN KHÔNG LÀM THIẾU GIA HẦU PHỦ mang tư duy vượt thời đại cho quân đội Đại Minh","","","",""
`;

test("parseRecapSheet: nhóm phần theo phim, ô tên trống = phần tiếp, phim chưa có link bị bỏ", () => {
  const parts = parseRecapSheet(CSV);
  assert.equal(parts.length, 7);
  assert.deepEqual(
    parts.map((p) => [p.key, p.title.split(" ").slice(0, 4).join(" "), p.partIndex, p.partCount, p.row]),
    [
      ["yt:Ok4ZcDbZIbI", "THANH NIÊN XUYÊN KHÔNGVỀ", 1, 3, 2],
      ["yt:_-vY-dyBUo0", "THANH NIÊN XUYÊN KHÔNGVỀ", 2, 3, 3],
      ["yt:C8si3W6BCWo", "THANH NIÊN XUYÊN KHÔNGVỀ", 3, 3, 4],
      ["yt:pamtMkrZ2No", "THANH NIÊN XUYÊN KHÔNG", 1, 2, 5],
      ["yt:r59ORJDI8Ec", "THANH NIÊN XUYÊN KHÔNG", 2, 2, 6],
      ["yt:BtGPbRDeYCY", "XUYÊN KHÔNG LÀM HOÀNG", 1, 2, 7],
      ["yt:5bx4UA5O4-U", "XUYÊN KHÔNG LÀM HOÀNG", 2, 2, 8],
    ],
  );
  assert.equal(parts[4].note, "phần 2 )tập 1-10)");
});

test("parseRecapSheet: dòng liền nhau ghi lặp cùng tên (khác hoa/thường, khoảng trắng) = các phần của 1 phim; tên khác = phim mới", () => {
  const T = "XUYÊN KHÔNG LÀM HOÀNG ĐẾ PHẾ VẬT đại phá 13.000 quân Thanh, chấn hưng Đại Minh";
  const csv = [
    `"STT","Danh sách film recap","Link các phần/tập","Note"`,
    `"1","${T}","https://www.youtube.com/watch?v=aaaaaaaaaa1",""`,
    `"","${T}","https://www.youtube.com/watch?v=aaaaaaaaaa2",""`,
    `"","","https://www.youtube.com/watch?v=aaaaaaaaaa3",""`,
    `"","  ${T.toLowerCase().replace(/ /g, "  ")} ","https://www.youtube.com/watch?v=aaaaaaaaaa4",""`,
    `"2","PHIM KHÁC","https://www.youtube.com/watch?v=bbbbbbbbbb1",""`,
    `"","${T}","https://www.youtube.com/watch?v=cccccccccc1",""`,
  ].join("\n");
  const parts = parseRecapSheet(csv);
  assert.deepEqual(
    parts.map((p) => [p.key.slice(3), p.partIndex, p.partCount, p.title === T ? "T" : p.title]),
    [
      ["aaaaaaaaaa1", 1, 4, "T"],
      ["aaaaaaaaaa2", 2, 4, "T"],
      ["aaaaaaaaaa3", 3, 4, "T"],
      ["aaaaaaaaaa4", 4, 4, "T"],
      ["bbbbbbbbbb1", 1, 1, "PHIM KHÁC"],
      // Cùng tên nhưng KHÔNG liền nhau (có phim khác ở giữa) → phim riêng.
      ["cccccccccc1", 1, 1, "T"],
    ],
  );
  assert.equal(sameFilmTitle("Đại  Minh ", "đại minh"), true);
  assert.equal(sameFilmTitle("Đại Minh", "Đại Minh 2"), false);
  // gõ thiếu dấu cách giữa các dòng cùng phim → vẫn là 1 phim
  assert.equal(sameFilmTitle("la hét 1 câu khiên Chu Nguyên Chương sợ", "la hét 1câu khiên Chu Nguyên Chương sợ"), true);
});

test("parseCsv: ngoặc kép, dấu phẩy và xuống dòng trong ô", () => {
  assert.deepEqual(parseCsv('a,"b,c","d ""e""\nf"\r\n1,2,3'), [["a", "b,c", 'd "e"\nf'], ["1", "2", "3"]]);
});

test("linkKey: cùng video YouTube nhiều dạng link → cùng khoá", () => {
  for (const l of ["https://www.youtube.com/watch?v=Ok4ZcDbZIbI&t=30s", "https://youtu.be/Ok4ZcDbZIbI?si=abc", "https://m.youtube.com/shorts/Ok4ZcDbZIbI"]) {
    assert.equal(linkKey(l), "yt:Ok4ZcDbZIbI", l);
  }
  assert.equal(linkKey("https://www.facebook.com/reel/123/?mibextid=xyz#top"), "facebook.com/reel/123");
});

test("parseRecapSheet: nhãn [Tập …] / [Phần …] / [Mùa …] đầu tên bị bỏ khi gộp, giữ làm nhãn tập của dòng", () => {
  const A = "XUYÊN KHÔNG LÀM THIẾU GIA ĂN CHƠI khi kẻ ngốc cả gan đòi làm phò mã Đại Đường";
  const B = "XUYÊN KHÔNG LÀM HOÀNG TÔN ĐẠI MINH làm binh biến khiến Chu Nguyên Chương thán phục";
  const csv = [
    `"STT","Danh sách film recap","Link các phần/tập","Note"`,
    `"1","[Tập 1-16] ${A}","https://www.youtube.com/watch?v=aaaaaaaaaa1",""`,
    `"","[Tập 42-47]${A}","https://www.youtube.com/watch?v=aaaaaaaaaa2",""`,
    `"","","https://www.youtube.com/watch?v=aaaaaaaaaa3",""`,
    `"","【Tập 115~118】 ${A.toLowerCase()}","https://www.youtube.com/watch?v=aaaaaaaaaa4",""`,
    `"2","[Phần 5] ${B}","https://www.youtube.com/watch?v=bbbbbbbbbb1",""`,
    `"","[Phần 6][Full] ${B}","https://www.youtube.com/watch?v=bbbbbbbbbb2",""`,
    `"3","[Mùa 1] PHIM KHÁC","https://www.youtube.com/watch?v=cccccccccc1",""`,
    `"4","[Tập 1]","https://www.youtube.com/watch?v=dddddddddd1",""`,
  ].join("\n");
  const parts = parseRecapSheet(csv);
  assert.deepEqual(
    parts.map((p) => [p.key.slice(3), p.partIndex, p.partCount, p.title === A ? "A" : p.title === B ? "B" : p.title, p.episode ?? ""]),
    [
      ["aaaaaaaaaa1", 1, 4, "A", "Tập 1-16"],
      ["aaaaaaaaaa2", 2, 4, "A", "Tập 42-47"],
      ["aaaaaaaaaa3", 3, 4, "A", ""],
      ["aaaaaaaaaa4", 4, 4, "A", "Tập 115~118"],
      ["bbbbbbbbbb1", 1, 2, "B", "Phần 5"],
      ["bbbbbbbbbb2", 2, 2, "B", "Phần 6 Full"],
      ["cccccccccc1", 1, 1, "PHIM KHÁC", "Mùa 1"],
      // Ô tên chỉ có nhãn → giữ nguyên làm tên.
      ["dddddddddd1", 1, 1, "[Tập 1]", ""],
    ],
  );
  assert.equal(sameFilmTitle(`[Tập 1-20] ${A}`, `[Tập 29-37]${A}`), true);
  assert.equal(partLabel(parts[1]), "Tập 42-47");
  assert.equal(partLabel(parts[2]), "phần 3");
  assert.match(recapHints(parts[1]), /^tên phim "XUYÊN KHÔNG LÀM THIẾU GIA.*"; phần 2\/4 .*còn phần sau.*; nhãn trên sheet: "Tập 42-47"/);
});

test("partLabel: phim nhiều link → phần k (không ghi tập); 1 link → trống", () => {
  assert.equal(partLabel({ partIndex: 2, partCount: 2 }), "phần 2");
  assert.equal(partLabel({ partIndex: 1, partCount: 3 }), "phần 1");
  assert.equal(partLabel({ partIndex: 1, partCount: 1 }), "");
});

test("recapHints + sheetCsvUrl", () => {
  const [first] = parseRecapSheet(CSV);
  assert.match(recapHints(first), /phần 1\/3 .*còn phần sau/);
  assert.equal(
    sheetCsvUrl("https://docs.google.com/spreadsheets/d/1GsEvsFvSyNqQCXDEgPNiWJEzCyUpKh8M/edit?usp=sharing", "film recap"),
    "https://docs.google.com/spreadsheets/d/1GsEvsFvSyNqQCXDEgPNiWJEzCyUpKh8M/gviz/tq?tqx=out:csv&sheet=film%20recap",
  );
  assert.throws(() => sheetCsvUrl("https://example.com/x", "a"), /không phải link Google Sheet/);
});
