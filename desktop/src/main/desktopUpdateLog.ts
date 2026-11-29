import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

export function desktopUpdateLog(directory: string) {
  const file = join(directory, "updater.log");
  function write(level: string, value: unknown) {
    // Upstream HTTP errors append raw headers and response bodies after the first line.
    const message = String(value).split(/[\r\n]/, 1)[0]
      .replace(/(?:https?|socks5):\/\/[^\s"')]+/gi, "[url]")
      .replace(/\?[^\s)]+/g, "?[redacted]")
      .replace(/["']?(?:authorization|proxy-authorization|cookie|set-cookie|headers|x-api-key)["']?\s*[:=].*/i, "[headers redacted]")
      .slice(0, 2000);
    try {
      mkdirSync(directory, { recursive: true });
      if ((statSync(file, { throwIfNoEntry: false })?.size ?? 0) >= 2 * 1024 * 1024) renameSync(file, file + ".old");
      appendFileSync(file, `${new Date().toISOString()} ${level} ${message}\n`, { mode: 0o600 });
    } catch (error) { console.warn("Could not write updater log", (error as NodeJS.ErrnoException).code); }
  }
  return {
    info: (message: unknown) => write("INFO", message),
    warn: (message: unknown) => write("WARN", message),
    error: (message: unknown) => write("ERROR", message),
  };
}
