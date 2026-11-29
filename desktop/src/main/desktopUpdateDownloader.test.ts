import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { downloadUpdateArchive } from "./desktopUpdateDownloader";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const hash = (bytes: Buffer) => createHash("sha512").update(bytes).digest("base64");
const chunk = 4 * 1024 * 1024;

async function fixture(bytes: Buffer, old?: Buffer, blockSize = 1024) {
  const dir = await mkdtemp(join(tmpdir(), "wuu-download-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const blockmap = (data: Buffer) => {
    const sizes: number[] = [], checksums: string[] = [];
    for (let i = 0; i < data.length; i += blockSize) {
      const part = data.subarray(i, i + blockSize);
      sizes.push(part.length);
      checksums.push(hash(part));
    }
    return gzipSync(JSON.stringify({ version: "2", files: [{ name: "file", offset: 0, sizes, checksums }] }));
  };
  const ranges: number[] = [];
  const progress: number[] = [];
  const fault = { status: 0, disconnect: false, expired: false, corrupt: false };
  let ticket = 0;
  const server = createServer((req, res) => {
    if (req.url?.endsWith(".blockmap")) {
      if (!old) { res.writeHead(404).end(); return; }
      res.end(blockmap(req.url === "/old.blockmap" ? old : bytes)); return;
    }
    if (req.url === "/update.zip") {
      res.writeHead(302, { Location: "/cdn/" + ++ticket }).end(); return;
    }
    const [, low, high] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range!)!;
    const start = Number(low), end = Number(high);
    ranges.push(start);
    if (fault.expired && req.url === "/cdn/1") { res.writeHead(403).end(); return; }
    if (fault.status && start >= chunk) { res.writeHead(fault.status).end(); return; }
    res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${bytes.length}` });
    if (fault.disconnect) { fault.disconnect = false; res.write(bytes.subarray(start, start + 1)); res.socket?.destroy(); return; }
    res.end(fault.corrupt ? Buffer.alloc(end - start + 1) : bytes.subarray(start, end + 1));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address() as { port: number };
  const url = new URL(`http://127.0.0.1:${address.port}/update.zip`);
  const destination = join(dir, "download.zip");
  if (old) await writeFile(join(dir, "update.zip"), old);
  const run = () => downloadUpdateArchive({
    url, fileName: "update.zip", version: "2.0.0", size: bytes.length, sha512: hash(bytes),
    cacheDir: dir, destination, oldArchive: join(dir, "update.zip"),
    blockmaps: [new URL("/old.blockmap", url), new URL("/new.blockmap", url)],
    fetch, progress: percent => progress.push(percent), log: () => {}, signal: new AbortController().signal,
    retryDelay: () => Promise.resolve(),
  });
  return { run, destination, dir, ranges, fault, progress };
}

it("merges 150 alternating download ranges and reuses matching old blocks", async () => {
  const old = Buffer.alloc(400 * 1024, 1), bytes = Buffer.from(old);
  for (let i = 1; i < 300; i += 2) bytes.fill(2, i * 1024, (i + 1) * 1024);
  const { run, destination, ranges } = await fixture(bytes, old);
  await run();
  expect(ranges.length).toBeLessThan(25);
  expect(ranges[0]).toBe(1024);
  expect(hash(await readFile(destination))).toBe(hash(bytes));
});

it("retains completed chunks after 503 failures and retries an interrupted range on resume", async () => {
  const bytes = Buffer.alloc(chunk * 2 + 9, 3);
  const { run, destination, ranges, fault, progress } = await fixture(bytes);
  fault.status = 503;
  await expect(run()).rejects.toThrow();
  expect(ranges.filter(start => start === 0)).toHaveLength(1);
  fault.status = 0;
  fault.disconnect = true;
  const prior = ranges.length;
  await run();
  expect(ranges.slice(prior)).not.toContain(0);
  expect(hash(await readFile(destination))).toBe(hash(bytes));
  expect(progress.at(-1)).toBe(100);
});

it("refreshes expired signed links and verifies bytes before handoff", async () => {
  const bytes = Buffer.alloc(6500, 8);
  const { run, fault, destination, ranges } = await fixture(bytes);
  fault.expired = true;
  await run();
  expect(ranges.length).toBe(2);
  expect(hash(await readFile(destination))).toBe(hash(bytes));
});

it("switches a resumed delta to full ranges when the cached ZIP has been truncated", async () => {
  const bytes = Buffer.alloc(8192, 7);
  const { run, dir, destination, ranges } = await fixture(bytes, bytes);
  const resume = join(dir, "resume");
  await mkdir(resume);
  await writeFile(join(resume, "partial.bin"), Buffer.alloc(bytes.length));
  await writeFile(join(resume, "state.json"), JSON.stringify({
    version: "2.0.0", fileName: "update.zip", sha512: hash(bytes), totalSize: bytes.length, mode: "delta",
    chunks: [{ start: 0, source: 0, length: bytes.length, done: false }],
  }));
  await writeFile(join(dir, "update.zip"), Buffer.alloc(1));
  await run();
  expect(ranges).toEqual([0]);
  expect(hash(await readFile(destination))).toBe(hash(bytes));
});

it("recovers from a stale old archive and rejects a corrupt full download", async () => {
  const old = Buffer.alloc(8192, 1), bytes = Buffer.from(old);
  bytes.fill(7, 7168);
  const { run, dir, ranges, destination, fault } = await fixture(bytes, old);
  await writeFile(join(dir, "update.zip"), Buffer.alloc(old.length));
  await run();
  expect(ranges).toEqual([7168, 0]);
  expect(hash(await readFile(destination))).toBe(hash(bytes));
  // The upstream cache has committed the first result.
  await rm(join(dir, "resume"), { recursive: true, force: true });
  await rm(destination);
  fault.corrupt = true;
  await expect(run()).rejects.toThrow(/SHA-512/);
  await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
});
