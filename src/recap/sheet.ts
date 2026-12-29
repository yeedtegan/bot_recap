/**
 * Danh sách phim cần recap trong Google Sheet (trang "film recap") — bot điều phối đọc định kỳ (dist/recapCoordinator.ts).
 *
 * Bố cục trang (theo sheet thật):
 *   STT | Danh sách film recap | Link các phần/tập | Note | link recap (vi)
 *   1   | <TÊN PHIM 1>         | <link phần 1>     |      |
 *       |                      | <link phần 2>     |      |        ← ô tên trống = phần tiếp của phim ở trên
 *       | <TÊN PHIM 1>         | <link phần 3>     |      |        ← trùng tên dòng phim ngay trên = vẫn là phần tiếp
 *       | [Tập 9-12] <TÊN PHIM 1> | <link phần 4>  |      |        ← nhãn [..] đầu tên bị bỏ khi so tên = vẫn là phần tiếp
 *       | <TÊN PHIM 2>         | <link phần 1>     | phần 1 |      ← ô tên KHÁC = phim mới (STT có thể trống)
 *       | <TÊN PHIM 3>         |                   |      |        ← chưa có link → bỏ qua
 * Đọc bằng CSV công khai của Google (gviz, chỉ 1 trang theo tên) — file phải để "ai có link đều xem được". Chỉ ĐỌC, không ghi.
 */

export interface SheetPart {
  /** Khoá cố định của link (YouTube → "yt:<id>", link khác → URL bỏ tham số theo dõi) — để không recap lại. */
  key: string;
  link: string;
  /** Tên phim đã bỏ nhãn [Tập …] / [Phần …] / [Mùa …] ở đầu (nhãn nằm trong `episode`). */
  title: string;
  /** Nhãn đầu ô tên của dòng này, vd "Tập 42-47", "Phần 5", "Mùa 2" ("" / không có = không ghi). */
  episode?: string;
  /** Thứ tự phần trong phim (1-based) và số phần đã biết của phim lúc đọc. */
  partIndex: number;
  partCount: number;
  note: string;
  /** Số dòng trong CSV (1-based, gồm dòng tiêu đề) — để báo người dùng. */
  row: number;
}

/** URL CSV của 1 trang theo tên, từ link Google Sheet (…/spreadsheets/d/<id>/…). File .xlsx trên Drive mở bằng Sheets cũng được. */
export function sheetCsvUrl(sheetUrl: string, tab: string): string {
  const m = /\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/.exec(sheetUrl) ?? /[?&]id=([A-Za-z0-9_-]{20,})/.exec(sheetUrl);
  if (!m) throw new Error(`RECAP_SHEET_URL không phải link Google Sheet: ${sheetUrl}`);
  return `https://docs.google.com/spreadsheets/d/${m[1]}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(tab)}`;
}

/** CSV (RFC 4180: ngoặc kép, "" trong ô, xuống dòng trong ô) → mảng dòng. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** Khoá cố định của link: YouTube (watch?v=, youtu.be/, shorts/, live/) → "yt:<id>"; link khác → bỏ hash + tham số theo dõi. */
export function linkKey(link: string): string {
  try {
    const u = new URL(link.trim());
    const host = u.hostname.replace(/^www\.|^m\./, "");
    if (host === "youtu.be") return `yt:${u.pathname.slice(1).split("/")[0]}`;
    if (host.endsWith("youtube.com")) {
      const v = u.searchParams.get("v") ?? /^\/(?:shorts|live|embed)\/([^/?]+)/.exec(u.pathname)?.[1];
      if (v) return `yt:${v}`;
    }
    for (const p of [...u.searchParams.keys()]) if (/^(utm_|si$|fbclid$|mibextid$|rdid$|share_url$|feature$)/i.test(p)) u.searchParams.delete(p);
    u.hash = "";
    return `${host}${u.pathname.replace(/\/$/, "")}${u.search}`;
  } catch {
    return link.trim();
  }
}

const isLink = (s: string) => /^https?:\/\/\S+$/i.test(s.trim());

/** Cột theo dòng tiêu đề (tên gần đúng), không thấy → B/C/D như sheet hiện tại. */
function columns(header: string[]): { title: number; link: number; note: number } {
  const find = (re: RegExp, skip?: RegExp) => header.findIndex((h) => re.test(h) && !(skip && skip.test(h)));
  const title = find(/danh s[aá]ch|t[eê]n phim|t[eê]n film|film recap/i);
  const link = find(/link/i, /recap/i);
  const note = find(/note|ghi ch[uú]/i);
  return { title: title >= 0 ? title : 1, link: link >= 0 ? link : 2, note: note >= 0 ? note : 3 };
}

/** CSV trang "film recap" → các phần có link, theo thứ tự dòng (ô tên trống = phần tiếp của phim ở trên). */
/** Nhãn trong ngoặc vuông ở ĐẦU ô tên: "[Tập 1-20]", "【Phần 5】", "[Mùa 2][Full]"… (có thể nhiều cặp liền nhau). */
const LEADING_TAGS_RE = /^\s*((?:[[【][^\]】]{0,60}[\]】]\s*)+)/;

/**
 * Tách nhãn tập/phần ở đầu ô tên: "[Tập 29-37]XUYÊN KHÔNG…" → { title: "XUYÊN KHÔNG…", episode: "Tập 29-37" }.
 * Bỏ nhãn mà không còn chữ (ô tên chỉ có nhãn) → giữ nguyên tên.
 */
export function splitFilmTitle(raw: string): { title: string; episode: string } {
  const s = raw.normalize("NFC").trim();
  const m = LEADING_TAGS_RE.exec(s);
  const rest = m ? s.slice(m[0].length).trim() : s;
  if (!m || !rest) return { title: s, episode: "" };
  const episode = [...m[1].matchAll(/[[【]([^\]】]*)[\]】]/g)].map((x) => x[1].trim()).filter(Boolean).join(" ");
  return { title: rest, episode };
}

/** So tên phim: bỏ nhãn [Tập …] ở đầu, khác biệt hoa/thường, dạng Unicode (NFC) và mọi khoảng trắng (gõ thiếu/thừa dấu cách: "1 câu" = "1câu"). */
export function sameFilmTitle(a: string, b: string): boolean {
  const norm = (s: string) => splitFilmTitle(s).title.toLocaleLowerCase("vi").replace(/\s+/g, "");
  return norm(a) === norm(b);
}

export function parseRecapSheet(csv: string): SheetPart[] {
  const rows = parseCsv(csv);
  const headerAt = rows.findIndex((r) => r.some((c) => /link/i.test(c)));
  const col = columns(headerAt >= 0 ? rows[headerAt] : []);
  const films: { title: string; parts: Omit<SheetPart, "partIndex" | "partCount" | "title">[] }[] = [];
  let episode = "";
  let film: (typeof films)[number] | null = null;
  rows.forEach((r, i) => {
    if (i <= headerAt) return;
    const title = (r[col.title] ?? "").trim();
    const link = (r[col.link] ?? "").trim();
    // Ô tên trống, hoặc trùng tên phim ngay trên (ghi lặp tên mỗi dòng, kể cả khác nhãn [Tập …] đầu tên) → phần tiếp;
    // tên khác → phim mới. Ô tên trống thì không có nhãn tập riêng.
    const split = splitFilmTitle(title);
    episode = title ? split.episode : "";
    if (title && !(film && sameFilmTitle(title, film.title))) {
      film = { title: split.title, parts: [] };
      films.push(film);
    }
    if (!isLink(link)) return;
    if (!film) {
      film = { title: "", parts: [] };
      films.push(film);
    }
    film.parts.push({ key: linkKey(link), link, ...(episode ? { episode } : {}), note: (r[col.note] ?? "").trim(), row: i + 1 });
  });
  return films.flatMap((f) => f.parts.map((p, k) => ({ ...p, title: f.title, partIndex: k + 1, partCount: f.parts.length })));
}

/**
 * Thứ tự làm / upload chuỗi short: phim TỪ CUỐI danh sách lên (phim dưới cùng trước); trong 1 phim vẫn phần 1 → phần cuối để
 * chuỗi short ra đúng thứ tự truyện. Phim = các dòng liền nhau, bắt đầu ở dòng có partIndex 1.
 */
export function filmsBottomUp(parts: SheetPart[]): SheetPart[][] {
  const films: SheetPart[][] = [];
  for (const p of parts) {
    if (p.partIndex === 1 || !films.length) films.push([]);
    films[films.length - 1].push(p);
  }
  return films.reverse();
}

/** Nhãn cho tin nhắn: dòng có nhãn [Tập …] → nhãn đó; phim nhiều link → "phần k" (theo thứ tự link trên sheet); 1 link → "". */
export function partLabel(part: Pick<SheetPart, "partIndex" | "partCount" | "episode">): string {
  if (part.episode) return part.episode;
  return part.partCount > 1 ? `phần ${part.partIndex}` : "";
}

/** Gợi ý cho Claude (tên phim + vị trí phần) — chọn câu mở/kết FilmFever. */
export function recapHints(part: SheetPart): string {
  const pos =
    part.partCount > 1
      ? `phần ${part.partIndex}/${part.partCount} đã biết của phim (${part.partIndex < part.partCount ? "còn phần sau trong danh sách" : "phần cuối đã có trong danh sách — chỉ coi là hết phim nếu diễn biến khép lại"})`
      : "phim chỉ có 1 link trong danh sách";
  const ep = part.episode ? `; nhãn trên sheet: "${part.episode}"` : "";
  return `tên phim "${part.title || "(chưa ghi)"}"; ${pos}${ep}${part.note ? `; ghi chú: ${part.note}` : ""}.`;
}

/** Tải CSV 1 trang (gviz). */
async function fetchSheetCsv(sheetUrl: string, tab: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(sheetCsvUrl(sheetUrl, tab), { signal: AbortSignal.timeout(60_000), redirect: "follow" });
  if (!res.ok) throw new Error(`đọc sheet lỗi HTTP ${res.status} (file phải để "ai có link đều xem được")`);
  const text = await res.text();
  if (/^\s*<(!doctype|html)/i.test(text)) throw new Error("sheet trả về trang HTML (chưa chia sẻ công khai / sai tên trang)");
  return text;
}

/**
 * Tải + đọc trang danh sách phim.
 * `requireTab`: Google (gviz) gặp tên trang SAI không báo lỗi mà lặng lẽ trả TRANG ĐẦU TIÊN → đọc thêm 1 tên chắc chắn không có;
 * 2 bản giống nhau = không có trang `tab` → ném lỗi (không đọc nhầm trang khác). Vì vậy trang đó không được là trang đầu tiên.
 */
export async function fetchRecapSheet(sheetUrl: string, tab: string, fetchImpl: typeof fetch = fetch, opts: { requireTab?: boolean } = {}): Promise<SheetPart[]> {
  const text = await fetchSheetCsv(sheetUrl, tab, fetchImpl);
  if (opts.requireTab) {
    const first = await fetchSheetCsv(sheetUrl, `__khong_co_trang_${Date.now()}__`, fetchImpl);
    if (first === text) {
      throw new Error(`không thấy trang "${tab}" trong sheet (Google trả trang đầu tiên khi sai tên) — kiểm lại tên trang (đúng từng chữ, dấu cách, hoa thường); trang này không được là trang đầu tiên của file`);
    }
  }
  return parseRecapSheet(text);
}
