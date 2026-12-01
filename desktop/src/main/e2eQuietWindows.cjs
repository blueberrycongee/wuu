// Shared by standalone Electron fixtures and the built application. The latter
// can also be loaded into a process that already installed the fixture policy.
const installed = Symbol.for("wuu.e2e.quietWindows");

function installQuietWindows(app) {
  if (app[installed]) return;
  app[installed] = true;
  app.dock?.hide();
  if (process.platform === "darwin") app.setActivationPolicy("prohibited");
  app.focus = () => {};
  app.on("browser-window-created", (_event, window) => {
    window.setOpacity(0);
    window.setIgnoreMouseEvents(true);
    window.setFocusable(false);
    // PiP transitions can change opacity and mouse passthrough after creation.
    window.setOpacity = window.setIgnoreMouseEvents = () => {};
    // macOS treats a transparent window as occluded. Keep its visible-frame
    // cadence while shown, and restore Chromium's throttling when it hides.
    window.on("show", () => {
      const contents = window.webContents;
      if (!contents.getBackgroundThrottling()) return;
      contents.setBackgroundThrottling(false);
      window.once("hide", () => {
        if (!contents.isDestroyed()) contents.setBackgroundThrottling(true);
      });
    });
    const showInactive = window.showInactive.bind(window);
    window.show = window.focus = window.moveTop = showInactive;
  });
}

module.exports = { installQuietWindows, quietWindowsInstalled: app => Boolean(app[installed]) };
