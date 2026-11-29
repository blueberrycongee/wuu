import { net } from "electron";
import updater from "electron-updater";
import type { DownloadExecutorTask } from "electron-updater/out/AppUpdater";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { downloadUpdateArchive, RangeUnsupported, type ArchiveFetch } from "./desktopUpdateDownloader";

export class DesktopMacUpdater extends updater.MacUpdater {
  constructor(private readonly progress: (percent: number) => void, private readonly proxyLogin: (info: Electron.AuthInfo, callback: (user?: string, password?: string) => void) => void) { super(); }

  private readonly fetchArchive: ArchiveFetch = (url, { signal, headers }) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const request = net.request({ url, session: this.netSession, redirect: "manual", headers, cache: "no-store" });
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fail = (error: Error) => {
      bodyController?.error(error);
      reject(error);
    };
    const abort = () => { fail(signal.reason); request.abort(); };
    signal.addEventListener("abort", abort, { once: true });
    request.on("error", fail);
    request.on("login", this.proxyLogin);
    let redirects = 0;
    request.on("redirect", (_status, _method, next) => {
      if (++redirects > 8 || !(next.startsWith("https://") || (url.startsWith("http://") && next.startsWith("http://")))) {
        reject(new Error("Invalid update redirect"));
        request.abort();
        return;
      }
      url = next;
      request.followRedirect();
    });
    request.once("response", response => {
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          bodyController = stream;
          response.once("aborted", () => stream.error(new Error("Interrupted update response")));
          response.on("error", error => stream.error(error));
          response.once("end", () => { if (stream.desiredSize !== null) stream.close(); });
          response.on("data", chunk => { if (stream.desiredSize !== null) stream.enqueue(chunk); });
        },
      });
      const responseHeaders = new Headers();
      const range = response.headers["content-range"];
      if (range) responseHeaders.set("content-range", String(range));
      resolve({ status: response.statusCode, url, body, headers: responseHeaders });
    });
    request.end();
  });

  protected override executeDownload(options: DownloadExecutorTask) {
    const { fileInfo, downloadUpdateOptions } = options;
    const { info, provider } = downloadUpdateOptions.updateInfoAndProvider;
    const { size, sha512 } = fileInfo.info;
    // Custom authentication belongs to the upstream executor and its login handler.
    if (!size || !Number.isSafeInteger(size) || size < 0 || !/^[A-Za-z0-9+/]{86}==$/.test(sha512) ||
        Object.keys(downloadUpdateOptions.requestHeaders).some(key => key.toLowerCase() !== "accept") ||
        downloadUpdateOptions.disableDifferentialDownload) return super.executeDownload(options);
    return super.executeDownload({ ...options, task: async (...args) => {
      const [destination] = args;
      const cacheDir = dirname(dirname(destination));
      let oldArchive = join(cacheDir, "update.zip");
      if (!existsSync(oldArchive)) oldArchive = join(this.app.baseCachePath, this.app.name, "update.zip");
      const controller = new AbortController();
      const cancel = () => controller.abort();
      const token = downloadUpdateOptions.cancellationToken;
      token.on("cancel", cancel);
      if (token.cancelled) cancel();
      try {
        await downloadUpdateArchive({
          url: fileInfo.url, size, sha512, fileName: basename(fileInfo.url.pathname), version: info.version,
          cacheDir, destination, oldArchive, signal: controller.signal, progress: this.progress,
          blockmaps: await provider.getBlockMapFiles(fileInfo.url, this.currentVersion.version, info.version, this.previousBlockmapBaseUrlOverride),
          fetch: this.fetchArchive,
          log: message => this._logger.info(message),
        });
      } catch (error) {
        if (!(error instanceof RangeUnsupported)) throw error;
        this._logger.info("Range unavailable, using upstream download");
        this.progress(0);
        await options.task(...args);
      } finally { token.off("cancel", cancel); }
    }, done: async event => {
      // The upstream cache now has durable metadata, including on a cache hit after restart.
      const resume = join(dirname(dirname(event.downloadedFile)), "resume");
      await rm(resume, { recursive: true, force: true }).catch(error => this._logger.warn(error));
      return options.done?.(event);
    } });
  }
}
