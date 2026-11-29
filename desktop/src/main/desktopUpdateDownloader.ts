import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, mkdir, open, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import type { BlockMap } from "builder-util-runtime/out/blockMapApi";
import { computeOperations, OperationKind } from "electron-updater/out/differentialDownloader/downloadPlanBuilder.js";

const chunkSize = 4 * 1024 * 1024;
const maxMapSize = 8 * 1024 * 1024;
type Chunk = { start: number; length: number; source?: number; done: boolean };
type State = { version: string; sha512: string; fileName: string; totalSize: number; mode: "full" | "delta"; chunks: Chunk[] };

export type ArchiveFetch = (url: string, init: { signal: AbortSignal; headers: Record<string, string> }) =>
  Promise<Pick<Response, "status" | "headers" | "url"> & { body: ReadableStream<Uint8Array> | null }>;

type Download = {
  url: URL; fileName: string; version: string; size: number; sha512: string;
  cacheDir: string; destination: string; oldArchive: string; blockmaps: URL[];
  fetch: ArchiveFetch; progress(percent: number): void; log(message: string): void;
  signal: AbortSignal; retryDelay?(ms: number, signal: AbortSignal): Promise<void>;
};

// A server that ignores Range can still serve a valid update with the upstream downloader.
export class RangeUnsupported extends Error {}
class StaleCopySource extends Error {}

async function request(options: Download, url: URL, limit: number, range?: Chunk) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, options.signal]);
  const timer = setTimeout(() => controller.abort(new Error("Update request timed out")), 30_000);
  try {
    const end = range && range.start + range.length - 1;
    const response = await options.fetch(url.href, {
      signal, headers: range ? { Range: `bytes=${range.start}-${end}` } : {},
    });
    if (range && response.status === 200) throw new RangeUnsupported("Server ignored Range");
    if (response.status < 200 || response.status >= 300 || !response.body) throw Object.assign(new Error("Update HTTP " + response.status), { status: response.status });
    if (range && (response.status !== 206 || response.headers.get("content-range") !== `bytes ${range.start}-${end}/${options.size}`)) {
      throw new Error("Invalid update Content-Range");
    }
    const reader = response.body.getReader();
    const parts: Buffer[] = [];
    let length = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      timer.refresh();
      length += value.length;
      if (length > limit) throw new Error("Update response exceeds requested size");
      parts.push(Buffer.from(value));
    }
    if (range && length !== range.length) throw new Error("Incomplete update range");
    return { data: Buffer.concat(parts, length), url: new URL(response.url) };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function parseMap(data: Buffer, size: number): BlockMap {
  const map: BlockMap = JSON.parse(gunzipSync(data, { maxOutputLength: maxMapSize }).toString());
  const file = map.files?.[0];
  if (map.version !== "2" || map.files.length !== 1 || !file || file.offset !== 0 ||
      !Array.isArray(file.sizes) || !Array.isArray(file.checksums) || file.sizes.length !== file.checksums.length ||
      !file.sizes.every(n => Number.isSafeInteger(n) && n > 0) ||
      file.sizes.reduce((sum, n) => sum + n, 0) !== size) throw new Error("Unsupported update blockmap");
  return map;
}

function makeChunks(runs: Omit<Chunk, "done">[]) {
  const chunks: Chunk[] = [];
  for (const run of runs) {
    for (let offset = 0; offset < run.length; offset += chunkSize) {
      chunks.push({ start: run.start + offset, length: Math.min(chunkSize, run.length - offset),
        source: run.source === undefined ? undefined : run.source + offset, done: false });
    }
  }
  return chunks;
}

async function plan(options: Download, resume: string): Promise<State> {
  const { size, sha512, fileName, version, log } = options;
  const state: State = { totalSize: size, fileName, version, sha512, mode: "full", chunks: makeChunks([{ start: 0, length: size }]) };
  try {
    const { data } = await request(options, options.blockmaps[1], maxMapSize);
    const next = parseMap(data, size);
    await writeFile(join(resume, "target.blockmap"), data);
    const oldSize = (await stat(options.oldArchive)).size;
    const cached = join(dirname(options.oldArchive), "current.blockmap");
    let old: BlockMap;
    try { old = parseMap(await readFile(cached), oldSize); }
    catch {
      const { data } = await request(options, options.blockmaps[0], maxMapSize);
      old = parseMap(data, oldSize);
      // A legacy cache may still belong to another installed version.
      if (dirname(options.oldArchive) === options.cacheDir) await writeFile(cached, data);
    }
    const ops = computeOperations(old, next, { info: log, warn: log, error: log });
    const runs: Omit<Chunk, "done">[] = [];
    let start = 0, lastDownload = -1, downloads = 0;
    for (const op of ops) {
      const length = op.end - op.start;
      if (op.kind === OperationKind.DOWNLOAD) {
        downloads++;
        const previous = runs[lastDownload];
        // Merge nearby requests without downloading large spans already on disk.
        if (previous && start - previous.start - previous.length <= 64 * 1024) {
          runs.length = lastDownload + 1;
          previous.length = start + length - previous.start;
        } else {
          lastDownload = runs.length;
          runs.push({ start, length });
        }
      } else {
        runs.push({ start, length, source: op.start });
      }
      start += length;
    }
    state.chunks = makeChunks(runs);
    state.mode = "delta";
    log(`Planned ${downloads} download ranges as ${state.chunks.filter(chunk => chunk.source === undefined).length} requests`);
  } catch (error) {
    options.signal.throwIfAborted();
    log(`Using full download: ${error instanceof Error ? error.message : error}`);
  }
  return state;
}

function validState(state: State, options: Download) {
  if (!state || state.sha512 !== options.sha512 || state.totalSize !== options.size ||
      !["full", "delta"].includes(state.mode) || !Array.isArray(state.chunks)) return false;
  let position = 0;
  for (const c of state.chunks) {
    if (!c || c.start !== position || !Number.isSafeInteger(c.length) || c.length <= 0 || c.length > chunkSize ||
        typeof c.done !== "boolean" || (c.source !== undefined && (!Number.isSafeInteger(c.source) || c.source < 0))) return false;
    position += c.length;
  }
  return position === options.size;
}

async function fill(options: Download, state: State, resume: string, partial: string, resumed: boolean) {
  const file = await open(partial, resumed ? "r+" : "w+", 0o600);
  let old;
  let persist = Promise.resolve();
  const statePath = join(resume, "state.json");
  const save = async () => {
    await writeFile(statePath + ".tmp", JSON.stringify(state), { mode: 0o600 });
    await rename(statePath + ".tmp", statePath);
  };
  try {
    const disk = await statfs(resume);
    const allocated = (await file.stat()).blocks * 512;
    // MacUpdater retains a second copy (update.zip) after promoting the ZIP.
    if (disk.bavail * disk.bsize < options.size * 2 - allocated) throw new Error("Insufficient disk space for desktop update");
    if (!resumed) { await file.truncate(options.size); await save(); }
    if (state.chunks.some(c => !c.done && c.source !== undefined)) {
      try { old = await open(options.oldArchive, "r"); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new StaleCopySource("Cached ZIP was removed");
        throw error;
      }
    }
    const source = old;
    let completed = state.chunks.reduce((n, c) => n + (c.done ? c.length : 0), 0);
    options.log(`${state.mode} download, resuming ${completed}/${options.size} bytes`);
    options.progress(Math.min(99, 100 * completed / options.size));
    let cdn = options.url;
    async function readRange(c: Chunk) {
      for (let attempt = 0; ; attempt++) {
        options.signal.throwIfAborted();
        const from = cdn;
        try {
          const response = await request(options, from, c.length, c);
          cdn = response.url;
          return response.data;
        } catch (error) {
          options.signal.throwIfAborted();
          if (error instanceof RangeUnsupported || attempt >= 5) throw error;
          if ([403, 404, 410].includes((error as { status: number }).status) && cdn === from) cdn = options.url;
          options.log(`Retry ${attempt + 1} at offset ${c.start}: ${error instanceof Error ? error.message : error}`);
          const ms = 1000 * 2 ** attempt + Math.random() * 250;
          if (options.retryDelay) await options.retryDelay(ms, options.signal);
          else await delay(ms, undefined, { signal: options.signal });
        }
      }
    }
    let failure: unknown;
    const remaining = state.chunks.filter(c => !c.done).values();
    async function worker() {
      try {
        for (const c of remaining) {
          if (failure) break;
          options.signal.throwIfAborted();
          let data: Buffer;
          if (c.source === undefined) data = await readRange(c);
          else {
            data = Buffer.allocUnsafe(c.length);
            for (let offset = 0; offset < c.length;) {
              const { bytesRead } = await source!.read(data, offset, c.length - offset, c.source + offset);
              if (!bytesRead) throw new StaleCopySource("Cached ZIP was truncated");
              offset += bytesRead;
            }
          }
          for (let offset = 0; offset < data.length; ) {
            const { bytesWritten } = await file.write(data, offset, data.length - offset, c.start + offset);
            if (!bytesWritten) throw new Error("Incomplete update write");
            offset += bytesWritten;
          }
          await file.datasync();
          c.done = true;
          persist = persist.then(save);
          await persist;
          completed += c.length;
          options.progress(Math.min(99, 100 * completed / options.size));
        }
      } catch (error) { failure ??= error; }
    }
    await Promise.all([worker(), worker(), worker()]);
    if (failure) throw failure;
  } finally {
    await old?.close();
    await file.close();
  }
}

export async function downloadUpdateArchive(options: Download) {
  const resume = join(options.cacheDir, "resume");
  const partial = join(resume, "partial.bin");
  const statePath = join(resume, "state.json");
  let state: State | undefined;
  try {
    const saved = JSON.parse(await readFile(statePath, "utf8"));
    if (validState(saved, options) && (await stat(partial)).size === options.size &&
        Date.now() - (await stat(statePath)).mtimeMs < 7 * 86400_000) state = saved;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  let resumed = !!state;
  if (!state) {
    await rm(resume, { recursive: true, force: true });
    await mkdir(resume, { recursive: true, mode: 0o700 });
    state = await plan(options, resume);
  }
  for (;;) {
    try {
      await fill(options, state, resume, partial, resumed);
      const hash = createHash("sha512");
      for await (const part of createReadStream(partial)) hash.update(part);
      if (hash.digest("base64") === options.sha512) break;
      options.log("Update SHA-512 mismatch (" + state.mode + ")");
    } catch (error) {
      if (!(error instanceof StaleCopySource)) throw error;
      options.log(error.message);
    }
    if (state.mode === "full") {
      await rm(resume, { recursive: true, force: true });
      throw new Error("Desktop update SHA-512 mismatch");
    }
    state = { ...state, mode: "full", chunks: makeChunks([{ start: 0, length: options.size }]) };
    resumed = false;
  }
  options.signal.throwIfAborted();
  // electron-updater owns pending metadata, final rename, permissions and native handoff.
  try { await copyFile(join(resume, "target.blockmap"), join(dirname(options.destination), "current.blockmap")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // Keep the verified inode recoverable until electron-updater commits update-info.json.
  try {
    await link(partial, options.destination);
  } catch (error) {
    // Some external home volumes cannot hard-link files.
    if (!["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    await copyFile(partial, options.destination);
  }
  options.progress(100);
}
