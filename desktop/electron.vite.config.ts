import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";
import { bundledDependencyLicenses } from "./scripts/bundled-dependency-licenses";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Pull the desktop's own version into every build at compile time so the
// renderer, preload, and main process can render an About row without a
// runtime fs read or a separate IPC call. The build date is fixed at
// config-eval time; the commit SHA is intentionally omitted because the
// desktop is shipped as a bundle and the build identity that matters is
// the version + date pair, not the source commit.
const desktopPackage = JSON.parse(
  readFileSync(resolve(__dirname, "package.json"), "utf8"),
) as { version: string };
const desktopDefine = {
  __WUU_ACCOUNT_SERVER__: JSON.stringify(process.env.WUU_ACCOUNT_SERVER || ''),
  __DESKTOP_VERSION__: JSON.stringify(desktopPackage.version),
  __DESKTOP_BUILD_DATE__: JSON.stringify(new Date().toISOString()),
};

export default defineConfig({
  main: {
    define: desktopDefine,
    build: {
      rollupOptions: {
        external: ["node-pty"],
        // Dynamic product/recovery entries retain main-relative resource paths.
        output: { chunkFileNames: "[name]-[hash].js" },
        input: {
          index: resolve(__dirname, "src/main/desktopEntry.ts"),
        },
      },
    },
  },
  preload: {
    define: desktopDefine,
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/main/preload.ts"),
          recovery: resolve(__dirname, "src/main/recoveryPreload.ts"),
          browserPage: resolve(__dirname, "src/main/browserPagePreload.ts"),
          nativePreview: resolve(__dirname, "src/main/nativePreviewPreload.ts"),
          chromeOverlay: resolve(__dirname, "src/main/chromeOverlayPreload.ts"),
          linuxPreview: resolve(__dirname, "src/main/linuxPreviewPreload.ts"),

          permissionGuide: resolve(__dirname, "src/main/permissionGuidePreload.ts"),
        },
        output: {
          format: "cjs",
        },
      },
    },
  },
  renderer: {
    root: ".",
    // Fixtures and other Vite servers must not replace a running desktop
    // renderer's optimized modules, including the lazily loaded editors.
    cacheDir: resolve(__dirname, "node_modules/.vite/desktop-renderer"),
    optimizeDeps: { entries: ["index.html"], include: ["monaco-editor"] },
    define: desktopDefine,
    plugins: [
      react(), bundledDependencyLicenses(__dirname),
      {
        name: "katex-chromium-fonts",
        enforce: "pre",
        transform(css, id) {
          if (!id.endsWith("/katex/dist/katex.min.css")) return;
          // Drop legacy sources before Vite resolves and emits font assets.
          return css.replace(/,url\(fonts\/KaTeX_[^)]+\.(?:woff|ttf)\) format\("[^"]+"\)/g, "");
        },
      },
    ],
    // Cordis uses plugin/callback names; shrink code without changing those identities.
    esbuild: { keepNames: true },
    resolve: {
      dedupe: ["react", "react-dom"],
    },
    server: {
      watch: { ignored: ["**/out/**", "**/build/**"] },
      fs: {
        // Protocol types are imported from packages/protocol at the repo
        // root, outside the renderer root — allow the dev server to serve it.
        allow: [resolve(__dirname, "..")],
      },
    },
    build: {
      minify: "esbuild",
      // Local font files satisfy the renderer's self-only font policy; Vite's
      // small-asset data URLs would be blocked by the production CSP.
      assetsInlineLimit: (filePath) => /\.(?:woff2?|ttf|otf)$/i.test(filePath) ? false : undefined,
      rollupOptions: {
        // Packaged HTML and JS are replaced together. Stable module URLs keep a
        // small entry edit from changing import strings throughout the chunk graph.
        output: {
          entryFileNames: "assets/[name]-entry.js",
          minifyInternalExports: false,
          // Keep editor and PDF libraries in lazy chunks independent of their React views.
          manualChunks: {
            // The desktop entry uses this Vite helper too; keep it out of the lazy editor.
            "preload-helper": ["\0vite/preload-helper.js"],
            monaco: ["monaco-editor"],
            pdfjs: ["pdfjs-dist", "pdfjs-dist/web/pdf_viewer.mjs"],
          },
        },
        input: {
          index: resolve(__dirname, "index.html"),
          chromeOverlay: resolve(__dirname, "chrome-overlay.html"),
          linuxPreview: resolve(__dirname, "linux-cua-preview.html"),

          permissionGuide: resolve(__dirname, "permission-guide.html"),
        },
      },
    },
  },
});
