import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { desktopUpdateLog } from "./desktopUpdateLog";

it("rotates the updater log without retaining credentials, signed URLs or HTTP headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "wuu-log-"));
  try {
    const file = join(dir, "updater.log");
    writeFileSync(file, Buffer.alloc(2 * 1024 * 1024));
    const logger = desktopUpdateLog(dir);
    logger.warn("Retry at https://user:secret@cdn.test/path?token=secret\nHeaders: authorization: Bearer secret");
    logger.error("Proxy-Authorization: Basic secret");
    expect(readFileSync(file, "utf8")).toContain("Retry");
    expect(readFileSync(file, "utf8")).not.toContain("secret");
    expect(readFileSync(file + ".old")).toHaveLength(2 * 1024 * 1024);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
