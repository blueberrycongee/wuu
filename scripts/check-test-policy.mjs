#!/usr/bin/env node
/**
 * Merge-gate test policy: product tests must not read stylesheet source
 * to pin declarations. Fixture names, tool-call paths, and CSS module
 * mocks are not this check. Electron E2E entries also declare whether they
 * can render quietly or require the native foreground.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const scanRoots = [
  "cmd",
  "internal",
  "plugins",
  "prompts",
  "packages",
  "clients",
  "desktop/src",
  "scripts",
];
const cssSourceRead =
  /\b(?:readFileSync|readFile)\s*\(\s*(?:[^)]|\([^)]*\))*?\.css|\bread\s*\(\s*['"][^'"]+\.css['"]/;
const skipDirs = new Set(["node_modules", "vendor", "dist", "out"]);

// These fixtures run under a Linux-only launcher or assert the platform before
// opening a window. Their X11 input and screen captures need a real display.
const x11Fixtures = new Set([
  "linux-cua-e2e-app.mjs", "linux-cua-e2e-entry.ts", "web-workspace-resize-e2e.cjs",
  "replaceable-architecture-shells-e2e.cjs", "workbench-acceptance-e2e.cjs",
]);

if (process.argv.includes("--self-test")) {
  selfTest();
} else {
  const violations = [];
  for (const root of scanRoots) {
    const abs = resolve(repoRoot, root);
    try {
      statSync(abs);
    } catch {
      continue;
    }
    walk(abs, violations);
  }
  if (violations.length > 0) {
    console.error("CSS-source tests are not allowed in the merge gate:");
    for (const path of violations) console.error(`  ${path}`);
    console.error(
      "Assert observable behavior instead.",
    );
    process.exit(1);
  }
  const desktopScripts = readdirSync(resolve(repoRoot, "desktop/scripts"))
    .filter(name => /\.(?:cjs|mjs|ts)$/.test(name))
    .map(name => `desktop/scripts/${name}`);
  for (const path of [...desktopScripts, "packages/plugin-sdk/test/author-ui.cjs"]) {
    const name = path.split("/").at(-1);
    const violation = electronPolicy(name, readFileSync(resolve(repoRoot, path), "utf8"));
    if (violation) violations.push(`${path}: ${violation}`);
  }
  if (violations.length) {
    console.error(violations.join("\n"));
    process.exit(1);
  }
  console.log("test policy: stylesheet and Electron window policies passed");
}

function electronPolicy(name, source) {
  if (/\bWUU_E2E_HIDDEN\b/.test(source)) return "obsolete visibility flag";
  if (!/-e2e|^(?:author-ui|.*-smoke|conversation-presentation-transition-main|stream-ingestion-perf)\./.test(name)) return;
  const helper = /(?:require\(\s*|from\s+)["'][^"']*\/e2e-quiet\.cjs["']/.test(source);
  const foreground = helper && /\brequireForeground\s*\(/.test(source);
  if (!foreground && /\bapp\s*\.\s*focus\s*\(\s*\{[^}]*\bsteal\s*:\s*true\b/.test(source)) return "foreground permission required";
  if (x11Fixtures.has(name)) return;
  // Node-only launchers and renderer preloads use the same filename pattern.
  // A launcher that directly runs the product passes the flag into its child.
  const mainProcess = /\bapp\.(?:whenReady|setPath|on)\s*\(|\b(?:new\s+(?:\w+\.)?BrowserWindow\s*\(|BrowserWindow\.getAllWindows\s*\()/.test(source);
  const loadsProduct = /(?:import|require)\s*\([^;\n]*out\/main\/index\.js/.test(source);
  const productLauncher = ["packaged-runtime-smoke.cjs", "twin-message-order-e2e.cjs", "recovery-center-e2e.cjs"].includes(name);
  if (productLauncher) {
    if (!helper || !/\bWUU_E2E_QUIET\b/.test(source)) return "missing child window policy";
  } else if ((mainProcess || loadsProduct) && !foreground && !(helper && /\btestElectron\s*\(/.test(source))) {
    return "missing window policy";
  }
}

function walk(dir, violations) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      walk(resolve(dir, entry.name), violations);
      continue;
    }
    if (!isTestFile(entry.name)) continue;
    const path = resolve(dir, entry.name);
    const rel = relative(repoRoot, path).split("\\").join("/");
    const source = readFileSync(path, "utf8");
    if (cssSourceRead.test(source)) violations.push(rel);
  }
}

function isTestFile(name) {
  return (
    /\.(test|spec)\.(ts|tsx|js|mjs|cjs)$/.test(name) || /_test\.go$/.test(name)
  );
}

function selfTest() {
  if (
    !cssSourceRead.test(
      'readFileSync(resolve(__dirname, "styles/sidebar.css"), "utf-8")',
    )
  ) {
    fail("should flag a CSS path read");
  }
  if (!cssSourceRead.test('read("src/renderer/styles/sidebar.css")')) {
    fail("should flag a CSS helper read");
  }
  if (cssSourceRead.test('name: "fixture.css"')) {
    fail("should not flag CSS fixture names");
  }
  if (cssSourceRead.test('makeReadFileTool("src/turns.css")')) {
    fail("should not flag tool-call path fixtures");
  }
  if (cssSourceRead.test('vi.mock("./styles/workspace-pdf-preview.css?inline"')) {
    fail("should not flag CSS module mocks");
  }
  const quietBinding = 'const { app, BrowserWindow } = require("./e2e-quiet.cjs").testElectron();';
  const foreground = 'require("./e2e-quiet.cjs").requireForeground("native focus");';
  const window = 'app.whenReady().then(() => new BrowserWindow());';
  const steal = 'app.focus({ steal: true });';
  for (const [source, expected] of [
    [window, "missing window policy"],
    ['new electron.BrowserWindow({ show: true });', "missing window policy"],
    ['await import("../out/main/index.js");', "missing window policy"],
    [quietBinding + window, undefined],
    [quietBinding + steal, "foreground permission required"],
    [foreground + window + steal, undefined],
    ['process.env.WUU_E2E_HIDDEN', "obsolete visibility flag"],
    ['spawn(require("electron"), [entry]);', undefined],
    ['const { ipcRenderer } = require("electron");', undefined],
    ['const { visible } = require("./e2e-quiet.cjs");' + window, "missing window policy"],
  ]) {
    if (electronPolicy("fixture-e2e.cjs", source) !== expected) fail(`unexpected window policy for ${source}`);
  }
  console.log("test policy self-test ok");
}

function fail(message) {
  console.error(message);
  process.exit(1);
}
