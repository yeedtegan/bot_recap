/**
 * Server phát link video recap (chỉ module http của Node): phục vụ ĐÚNG các file trong SERVE_DIR (chặn path traversal), hỗ trợ
 * Range (trình phát video tua / tải từng đoạn). Không xác thực — tên file chứa id khó đoán.
 * Link = PUBLIC_BASE_URL/<tên file> — PUBLIC_BASE_URL trỏ tới máy chạy bot (vd http://<ip-vps>:8788).
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { config } from "../config";

const CONTENT_TYPE: Record<string, string> = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska" };

let ready: Promise<http.Server> | null = null;

function inside(dir: string, file: string): boolean {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Handler (tách ra để test). */
export function createFileHandler(dir: string): http.RequestListener {
  return (req, res) => {
    let name = "";
    try {
      name = path.basename(decodeURIComponent((req.url ?? "").split("?")[0] ?? ""));
    } catch {
      res.writeHead(400).end();
      return;
    }
    const file = path.join(dir, name);
    if (!inside(dir, file)) {
      res.writeHead(403).end();
      return;
    }
    fs.stat(file, (err, stat) => {
      if (err || !stat.isFile()) {
        res.writeHead(404).end();
        return;
      }
      const type = CONTENT_TYPE[path.extname(file).toLowerCase()] ?? "application/octet-stream";
      const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? "").trim());
      let start = 0;
      let end = stat.size - 1;
      if (range && (range[1] !== "" || range[2] !== "")) {
        if (range[1] === "") start = Math.max(0, stat.size - Number(range[2]));
        else {
          start = Number(range[1]);
          if (range[2] !== "") end = Math.min(end, Number(range[2]));
        }
        if (start > end || start >= stat.size) {
          res.writeHead(416, { "Content-Range": `bytes */${stat.size}` }).end();
          return;
        }
        res.writeHead(206, { "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Accept-Ranges": "bytes" });
      } else {
        res.writeHead(200, { "Content-Type": type, "Content-Length": stat.size, "Accept-Ranges": "bytes" });
      }
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(file, { start, end }).pipe(res);
    });
  };
}

function ensureServer(): Promise<http.Server> {
  if (ready) return ready;
  ready = new Promise((resolve, reject) => {
    fs.mkdirSync(config.serveDir, { recursive: true });
    const server = http.createServer(createFileHandler(config.serveDir));
    server.on("error", (err) => {
      ready = null;
      reject(err);
    });
    server.listen(config.fileServerPort, () => {
      console.log(`[file-server] cổng ${config.fileServerPort}, phục vụ ${config.serveDir}`);
      resolve(server);
    });
  });
  return ready;
}

/** Mở server ngay lúc bot khởi động (link đã gửi trước khi restart vẫn xem được). Lỗi chỉ log. */
export function startFileServer(): void {
  if (!config.publicBaseUrl) {
    console.warn("[file-server] Thiếu PUBLIC_BASE_URL — chưa phát được link video recap.");
    return;
  }
  ensureServer().catch((err) => console.error(`[file-server] không mở được cổng ${config.fileServerPort}:`, err));
}

/** Chép file vào SERVE_DIR dưới tên `publicName` → URL công khai (+ cleanup để xoá). */
export async function publishFileTemporarily(localPath: string, publicName: string): Promise<{ url: string; cleanup: () => Promise<void> }> {
  if (!config.publicBaseUrl) throw new Error('Thiếu PUBLIC_BASE_URL trong .env — URL công khai trỏ tới máy chạy bot (vd "http://<ip-vps>:8788").');
  await ensureServer();
  await fs.promises.mkdir(config.serveDir, { recursive: true });
  const dest = path.join(config.serveDir, path.basename(publicName));
  if (path.resolve(localPath) !== path.resolve(dest)) await fs.promises.copyFile(localPath, dest);
  return {
    url: `${config.publicBaseUrl.replace(/\/+$/, "")}/${encodeURIComponent(path.basename(publicName))}`,
    cleanup: async () => {
      await fs.promises.unlink(dest).catch(() => {});
    },
  };
}
