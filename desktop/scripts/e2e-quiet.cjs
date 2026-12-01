const { installQuietWindows } = require("../src/main/e2eQuietWindows.cjs");

const visible = ["1", "true"].includes(process.env.WUU_E2E_VISIBLE);
const localMac = process.platform === "darwin"
  && process.env.CI !== "true" && process.env.GITHUB_ACTIONS !== "true";
const quiet = !visible && (localMac || process.env.WUU_E2E_QUIET === "1");

function requireForeground(reason) {
  if (localMac && process.env.WUU_E2E_FOREGROUND !== "1") {
    console.error(`This E2E takes over the macOS desktop for ${reason}. Run again with WUU_E2E_FOREGROUND=1.`);
    process.exit(1);
  }
  delete process.env.WUU_E2E_QUIET;
}

function testElectron(electron = require("electron")) {
  if (!quiet) {
    delete process.env.WUU_E2E_QUIET;
    return electron;
  }
  process.env.WUU_E2E_QUIET = "1";
  installQuietWindows(electron.app);
  // Native construction with show:true activates macOS before JS can hide it.
  // Keep originally hidden windows hidden and paint visible fixtures inactive.
  const BrowserWindow = new Proxy(electron.BrowserWindow, {
    construct(Target, [options = {}]) {
      const window = new Target({ ...options, show: false });
      if (options.show !== false) window.showInactive();
      return window;
    },
  });
  return Object.create(electron, { BrowserWindow: { value: BrowserWindow } });
}

module.exports = { quiet, visible, requireForeground, testElectron };
