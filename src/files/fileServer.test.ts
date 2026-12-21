import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs/promises";
import http from "node:http";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { createFileHandler } from "./fileServer";

test("file server: phát file trong thư mục, hỗ trợ Range, chặn file ngoài thư mục", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "recap-serve-"));
  const dir = path.join(root, "serve");
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, "recap_vi_abc.mp4"), "0123456789");
  await fs.writeFile(path.join(root, "secret.txt"), "secret");
  const server = http.createServer(createFileHandler(dir));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const full = await fetch(`${base}/recap_vi_abc.mp4`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "video/mp4");
    assert.equal(await full.text(), "0123456789");
    const part = await fetch(`${base}/recap_vi_abc.mp4`, { headers: { Range: "bytes=2-5" } });
    assert.equal(part.status, 206);
    assert.equal(await part.text(), "2345");
    assert.equal((await fetch(`${base}/..%2Fsecret.txt`)).status, 404);
    assert.equal((await fetch(`${base}/khong-co.mp4`)).status, 404);
  } finally {
    server.close();
  }
});
