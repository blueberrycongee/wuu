import { app, dialog, Menu, type MenuItemConstructorOptions } from "electron";
import updater from "electron-updater";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { unescape as decodeUserinfo } from "node:querystring";
import { createUpdateController, type UpdateState } from "./desktopUpdates";
import { DesktopMacUpdater } from "./desktopMacUpdater";
import { desktopUpdateLog } from "./desktopUpdateLog";
import { applyElectronSessionProxy } from "./systemProxy";
import { normalizeProxyURL, type DesktopPreferences } from "../shared/protocol";
import { mainTranslate as t } from "./i18n";
import { productionApplicationMenuTemplate } from "./appShellGuards";

export function installDesktopUpdates(
  shutdown: () => Promise<void>,
  changed: (state: UpdateState) => void,
  preferences: () => Pick<DesktopPreferences, "proxy_mode" | "proxy_url" | "auto_check_updates">,
  logDir: string,
  recoveryItem?: MenuItemConstructorOptions,
) {
  // Development/ad-hoc builds never carry the release update configuration.
  const supportedPackage = process.platform === "darwin" ||
    (process.platform === "linux" && process.arch === "x64" && Boolean(process.env.APPIMAGE) &&
      Boolean(process.env.APPDIR) && process.execPath === join(process.env.APPDIR!, "wuu"));
  if (!app.isPackaged || !supportedPackage || !existsSync(join(process.resourcesPath, "app-update.yml"))) return;
  // Debian packages update through the package manager, never a privileged updater.
  const log = desktopUpdateLog(logDir);
  function proxyLogin(info: Electron.AuthInfo, callback: (username?: string, password?: string) => void) {
    const { proxy_mode, proxy_url } = preferences();
    const normalized = proxy_mode === "manual" && normalizeProxyURL(proxy_url);
    const url = normalized ? new URL(normalized) : undefined;
    const port = url && Number(url.port || (url.protocol === "https:" ? 443 : url.protocol === "socks5:" ? 1080 : 80));
    if (url?.username && info.isProxy && info.host === url.hostname && info.port === port) {
      callback(decodeUserinfo(url.username), decodeUserinfo(url.password));
    } else callback();
  }
  const autoUpdater: updater.AppUpdater = process.platform === "linux" ? new updater.AppImageUpdater() : new DesktopMacUpdater(
    percent => controller.progress(percent), proxyLogin,
  );
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = log;
  // electron-updater forwards the native callback unchanged. Drop the cast when
  // LoginHandler types Electron's zero-argument cancellation overload.
  autoUpdater.on("login", proxyLogin as updater.LoginHandler);
  let proxyReady = Promise.resolve();
  const updateProxy = () => {
    const prefs = preferences();
    proxyReady = proxyReady.catch(() => {}).then(() => applyElectronSessionProxy(autoUpdater.netSession, prefs));
    return proxyReady;
  };
  void updateProxy().catch(error => log.error(error));
  const refresh = () => {
    const item = Menu.getApplicationMenu()?.getMenuItemById("check-for-updates");
    const state = controller.state;
    changed(state);
    if (!item) return;
    item.enabled = state.kind === "idle" || state.kind === "ready" || state.kind === "available" || state.kind === "error";
    item.label = state.kind === "ready" ? t("updateRestart")
      : state.kind === "downloading" ? t("updateProgress", { percent: state.percent })
      : state.kind === "checking" ? t("updateChecking") : t("updateCheck");
  };
  const controller = createUpdateController({
    updater: {
      async checkForUpdates() {
        await proxyReady.catch(() => updateProxy());
        const started = Date.now();
        try { return await autoUpdater.checkForUpdates(); }
        finally { log.info(`Update check took ${Date.now() - started} ms`); }
      },
      downloadUpdate: token => autoUpdater.downloadUpdate(token),
    },
    prompt: (options) => dialog.showMessageBox(options),
    install: async () => { await shutdown(); autoUpdater.quitAndInstall(); },
    changed: refresh,
    reportError: log.error,
  });
  autoUpdater.on("error", () => {
    if (controller.state.kind === "installing") {
      void dialog.showMessageBox({
        type: "error", title: "Wuu", message: t("updateFailed"), detail: t("updateInstallRecovery"),
        buttons: [t("updateReopen"), t("updateLater")], cancelId: 1,
      }).then(({ response }) => { if (response === 0) { app.relaunch(); app.quit(); } });
    }
  });
  autoUpdater.on("download-progress", ({ percent }) => controller.progress(percent));
  Menu.setApplicationMenu(Menu.buildFromTemplate(productionApplicationMenuTemplate(process.platform, {
    id: "check-for-updates", label: t("updateCheck"), click: () => { void controller.check(true); },
  }, recoveryItem)));
  const backgroundCheck = () => { if (preferences().auto_check_updates) void controller.check(false); };
  const initial = setTimeout(backgroundCheck, 30_000);
  const periodic = setInterval(backgroundCheck, 30 * 60_000);
  initial.unref();
  periodic.unref();
  return {
    get state() { return controller.state; },
    check: () => controller.check(true),
    download: controller.download,
    restart: controller.restart,
    backgroundCheck, updateProxy,
    refresh,
    stop() { clearTimeout(initial); clearInterval(periodic); controller.stop(); },
  };
}
