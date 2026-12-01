// Real Go threads and browser tools, production desktop reverse RPC/host, and
// Chromium pages. A local model supplies deterministic tool calls. The takeover
// case holds the result of an actual CDP geometry read to exercise its async
// boundary without replacing the browser or fabricating a command response.
import { requireForeground } from "./e2e-quiet.cjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, nativeImage, webContents, session, type WebContentsView, type WebContentsViewConstructorOptions } from "electron";
import { WebWorkspaceHost } from "../src/main/webWorkspaceHost";
import { WebWorkspaceDownloads } from "../src/main/webWorkspaceDownloads";
import { createBrowserView } from "../src/main/browserView";
import { AppServerClientPool } from "../src/main/appServerClients";
import {
  BrowserHostCoordinator, defaultBrowserHostDeps, installBrowserSessionHandlers, BROWSER_PARTITION,
  type BrowserHostWindowHandle, type BrowserViewHandle,
} from "../src/main/browserHostWindows";
import type { WindowRegistry } from "../src/main/windowRegistry";
import {
  APP_SERVER_PROTOCOL_VERSION, BROWSER_REVERSE_RPC_METHODS,
  type ActivitySession, type RuntimeContext, type ServerEvent, type Thread,
} from "../src/shared/protocol";

requireForeground("native focus across browser views");

const desktop = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const output = process.env.WUU_BROWSER_OWNERSHIP_OUTPUT ?? join(desktop, "out", "browser-task-ownership");
const fixture = process.env.WUU_BROWSER_OWNERSHIP_FIXTURE;
assert(fixture, "Run the fixture through browser-task-ownership-e2e.cjs");
const home = join(fixture, "home");
const workdir = join(fixture, "project");
const actualWorkdir = join(fixture, "project-real");
for (const directory of [output, home, actualWorkdir]) mkdirSync(directory, { recursive: true });
// Exercise the real macOS /var ↔ /private/var identity failure on every OS.
// The activity's canonical execution root must retain the desktop route key.
symlinkSync(actualWorkdir, workdir, process.platform === "win32" ? "junction" : "dir");
app.setPath("userData", join(fixture, "profile"));
process.env.WUU_HOME = home;
process.env.WUU_DESKTOP_CORE = resolve(process.env.WUU_BROWSER_OWNERSHIP_CORE ?? join(desktop, "build", "bin", "wuu-core"));
process.env.WUU_SAFE_MODE = "0";
process.env.WUU_ENABLE_BROWSER = "1";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(yes => { resolve = yes; });
  return { promise, resolve };
}
async function bounded<T>(label: string, promise: Promise<T>, timeout = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), timeout);
    })]);
  } finally { clearTimeout(timer); }
}

const SHELL_STARTUP_TIMEOUT_MS = 30_000;
async function initializeFixtureShell(window: BrowserWindow, url: string, timeout = SHELL_STARTUP_TIMEOUT_MS): Promise<void> {
  let onReady!: () => void;
  let onClosed!: () => void;
  const firstPaint = new Promise<void>((resolve, reject) => {
    onReady = resolve;
    onClosed = () => reject(new Error("Fixture shell closed before first paint"));
    window.once("ready-to-show", onReady);
    window.once("closed", onClosed);
  });
  try {
    await bounded("fixture shell first paint", Promise.all([window.loadURL(url), firstPaint]), timeout);
  } catch (error) {
    if (!window.isDestroyed()) window.destroy();
    throw error;
  } finally {
    window.removeListener("ready-to-show", onReady);
    window.removeListener("closed", onClosed);
  }
}

const events: unknown[] = [];
const calls: { id: string; method: string; params: Record<string, unknown> }[] = [];
const providerRequests: unknown[] = [];
const replies: { id: string; result?: unknown; error?: string }[] = [];
const clickRequests: string[] = [];
const nativeInputCommands: { webContentsID: number; method: string; params: unknown }[] = [];
const failures: string[] = [];
const checks: { name: string; passed: boolean; detail?: string }[] = [];
// Temporary CI-only evidence for cold hidden-host frame readiness. Remove once
// the first-frame stall is explained; this observes only the synthetic fixture.
const diagnosticsEnabled = process.env.WUU_BROWSER_OWNERSHIP_DIAGNOSTICS === "1";
const captureDiagnostics: Record<string, unknown>[] = [];
function recordCaptureDiagnostic(stage: string, detail: Record<string, unknown> = {}) {
  if (diagnosticsEnabled) captureDiagnostics.push({ stage, at: Date.now(), uptimeMs: Math.round(process.uptime() * 1000), ...detail });
}
function writeCaptureDiagnostics() {
  if (diagnosticsEnabled) writeFileSync(join(output, "hidden-capture-diagnostics.json"), JSON.stringify(captureDiagnostics, null, 2));
}
if (diagnosticsEnabled) {
  recordCaptureDiagnostic("fixture-start", { electron: process.versions.electron, chrome: process.versions.chrome, platform: process.platform });
  app.on("gpu-info-update", () => recordCaptureDiagnostic("gpu-info-update", { features: app.getGPUFeatureStatus() }));
  app.on("child-process-gone", (_event, details) => {
    if (details.type === "GPU") recordCaptureDiagnostic("gpu-process-gone", { reason: details.reason, exitCode: details.exitCode });
  });
}
function check(name: string, condition: unknown, detail?: string) {
  checks.push({ name, passed: Boolean(condition), ...(detail ? { detail } : {}) });
  console.log(`${condition ? "PASS" : "FAIL"} ${checks.length}: ${name}`);
  if (!condition) failures.push(`${name}${detail ? `: ${detail}` : ""}`);
}
const completed = new Map<string, ReturnType<typeof deferred>>();
const terminalEvents = new Map<string, { method: string; status?: string; error?: string }>();
const activityByThread = new Map<string, ActivitySession>();
const revocations = new Map<string, ReturnType<typeof deferred>>();
const turns = new Map<string, number>();
const activeTurnIDs = new Map<string, string>();
const activeExecutionIDs = new Map<string, string>();
const controlledResponses = new Map<string, ServerResponse>();
const controlledWaiters = new Map<string, ReturnType<typeof deferred>>();
const controlledMarkers = new Set(["OWNERSHIP_WORKSPACE_CHILD", "OWNERSHIP_WORKSPACE", "OWNERSHIP_HIDDEN", "OWNERSHIP_CAPTURE_CANCEL", "OWNERSHIP_C", "OWNERSHIP_C_CONTINUE", "OWNERSHIP_LIFECYCLE", "OWNERSHIP_KEEP", "OWNERSHIP_DISPOSE", "OWNERSHIP_SIBLING", "OWNERSHIP_FOREIGN", "OWNERSHIP_RETAINED_AGAIN"]);
function controlledWaiter(marker: string) {
  let waiter = controlledWaiters.get(marker);
  if (!waiter) { waiter = deferred(); controlledWaiters.set(marker, waiter); }
  return waiter;
}
function lastToolText(input: { messages?: { role: string; content?: unknown }[] }): string {
  const last = [...(input.messages ?? [])].reverse().find(message => message.role === "tool");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
}
const providerTabs = new Map<string, string>();
const cancellations = new Map<string, ReturnType<typeof deferred>>();
const hostCompletions = new Map<string, ReturnType<typeof deferred>>();
let heldControlThread: string | undefined;
const heldControls: { activity: ActivitySession; method: string }[] = [];
const aWaiting = deferred();
let heldA: ServerResponse | undefined;
const dWaiting = deferred();
let heldD: ServerResponse | undefined;
let popupWaiting = deferred();
let heldPopup: ServerResponse | undefined;
const popupRequests: { method: string; url: string; body: string }[] = [];
const popupAdoptions: { openerTabID: string; tabID: string; url: string }[] = [];
const popupLoads = new Map<string, ReturnType<typeof deferred>>();
const slowPopupStarted = deferred();
let slowPopupResponse: ServerResponse | undefined;
const popupNonce = "fixture-popup-nonce";
const selfCloseErrors: string[] = [];
const selfCloseNotifications: { workdir: string; tabID: string }[] = [];
let baseURL = "";
let serial = 0;

function respond(res: ServerResponse, tool?: Record<string, unknown>) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: `fixture-${++serial}`, type: "function", function: { name: "wuu_browser", arguments: JSON.stringify(tool) } }] }
    : { role: "assistant", content: "Browser fixture complete." };
  res.write(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  res.end(`data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`);
}
const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
  if (pathname === "/clicked") {
    clickRequests.push(new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("source") ?? "");
    res.writeHead(204).end();
    return;
  }
  if (pathname === "/popup-opener") {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end(`<!doctype html><title>Popup opener</title>
      <style>button{position:absolute;left:40px;width:240px;height:45px}</style>
      <button style="top:40px" id="blank">Script-written blank popup</button>
      <button style="top:100px" id="message">Opener message popup</button>
      <form method="POST" action="/popup-form" target="_blank">
        <input type="hidden" name="nonce" value="${popupNonce}">
        <input type="hidden" name="payload" value="two words & a plus +">
        <button style="top:160px" id="post">Submit POST to new tab</button>
      </form>
      <button style="top:220px" id="named">Open named popup</button>
      <button style="top:280px" id="reuse">Reuse named popup</button>
      <button style="top:340px" id="slow">Open loading popup</button>
      <a href="/popup-native-shift" style="position:absolute;left:40px;top:400px;width:240px;height:40px;display:block">Shift-click native window</a>
      <a href="/popup-native-foreground" style="position:absolute;left:40px;top:460px;width:240px;height:40px;display:block">Modified-click foreground tab</a>
      <button style="top:520px" id="self-close">Open self-closing popup</button>
      <script>
        window.popupState={messages:[]};
        addEventListener('message', event => {
          if(event.origin===location.origin && event.data.nonce==='${popupNonce}') {
            popupState.messages.push({...event.data, sourceMatches:event.source===window.messageChild});
          }
        });
        document.querySelector('#blank').onclick=()=>{
          const child=window.open('about:blank','blank-proof');
          popupState.blankReturned=!!child;
          if(child){
            child.document.write('<!doctype html><title>Script-written popup</title><body data-nonce="${popupNonce}">Blank popup content</body>');
            child.document.close();
            popupState.blankHasOpener=child.opener===window;
          }
        };
        document.querySelector('#message').onclick=()=>{
          window.messageChild=window.open('/popup-message','message-proof');
          popupState.messageReturned=!!window.messageChild;
        };
        document.querySelector('#named').onclick=()=>{window.namedChild=window.open('/popup-named?step=1','reuse-proof');};
        document.querySelector('#reuse').onclick=()=>{
          const child=window.open('/popup-named?step=2','reuse-proof');
          popupState.namedReused=!!child && child===window.namedChild;
        };
        document.querySelector('#slow').onclick=()=>{window.slowChild=window.open('/popup-slow','slow-proof');};
        document.querySelector('#self-close').onclick=()=>{window.selfCloseChild=window.open('/popup-self-close','self-close-proof');};
      </script>`);
    return;
  }
  if (pathname === "/popup-slow") {
    popupRequests.push({ method: req.method ?? "", url: req.url ?? "", body: "" });
    slowPopupResponse = res;
    slowPopupStarted.resolve();
    return;
  }
  if (["/popup-message", "/popup-form", "/popup-named", "/popup-native-shift", "/popup-native-foreground", "/popup-self-close"].includes(pathname)) {
    let body = "";
    req.on("data", data => { body += data; });
    req.on("end", () => {
      popupRequests.push({ method: req.method ?? "", url: req.url ?? "", body });
      const proof = { kind: pathname.slice(1), nonce: popupNonce, method: req.method, body };
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end(`<!doctype html><title>${pathname}${new URL(req.url ?? "/", "http://127.0.0.1").search}</title>
        <body><h1>Popup child</h1><button id="target" style="position:absolute;left:100px;top:100px;width:100px;height:50px">Target</button>
        <script>window.clicks=0;document.querySelector('#target').onclick=()=>window.clicks++;
        window.popupProof=${JSON.stringify(proof)};window.popupProof.hasOpener=!!window.opener;
        if(window.opener)window.opener.postMessage(window.popupProof,location.origin);
        if(location.pathname==='/popup-self-close')addEventListener('message',event=>{
          if(event.source===window.opener && event.origin===location.origin && event.data==='${popupNonce}')window.close();
        });
        fetch('/popup-ready?source='+encodeURIComponent(location.pathname+location.search));</script>`);
    });
    return;
  }
  if (pathname === "/popup-ready") {
    popupLoads.get(new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("source") ?? "")?.resolve();
    res.writeHead(204).end();
    return;
  }
  if (pathname === "/workspace-download") {
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": 'attachment; filename="workspace-proof.txt"' });
    res.end("Local workspace download proof");
    return;
  }
  if (req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html" });
    const workspaceControls = pathname === "/workspace-ribbon" ? `<a href="/workspace-child" target="_blank" rel="opener" style="position:absolute;left:100px;top:280px">Open child</a><button style="position:absolute;left:100px;top:330px" onclick="window.child.postMessage('download',location.origin)">Download child</button><script>addEventListener('message',event=>{if(event.origin===location.origin&&event.data==='child-ready')window.child=event.source;});</script>` : pathname === "/workspace-child" ? `<script>addEventListener('message',event=>{if(event.origin===location.origin&&event.source===opener&&event.data==='download')location.href='/workspace-download';});opener.postMessage('child-ready',location.origin);fetch('/popup-ready?source=/workspace-child');</script>` : "";
    res.end(`<!doctype html><title>${req.url}</title><body><h1>${req.url}</h1><button id="target" style="position:absolute;left:100px;top:100px;width:100px;height:50px">Target</button><input id="field" style="position:absolute;left:100px;top:200px">${workspaceControls}<script>window.clicks=0;document.querySelector('#target').onclick=()=>{window.clicks++;fetch('/clicked?source='+encodeURIComponent(location.pathname));};</script>`);
    return;
  }
  let body = "";
  req.on("data", data => { body += data; });
  req.on("end", () => {
    const input = JSON.parse(body);
    providerRequests.push(input);
    if (!input.tools?.length) {
      if (input.stream) respond(res);
      else { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Browser fixture" }, finish_reason: "stop" }] })); }
      return;
    }
    const prompt = JSON.stringify(input.messages?.filter((message: { role: string }) => message.role === "user") ?? []);
    const marker = [...prompt.matchAll(/OWNERSHIP_[A-Z_]+/g)].at(-1)?.[0];
    if (!marker) { respond(res); return; }
    const step = turns.get(marker) ?? 0;
    turns.set(marker, step + 1);
    if (step === 0) {
      respond(res, ["OWNERSHIP_C_CONTINUE", "OWNERSHIP_WORKSPACE", "OWNERSHIP_WORKSPACE_CHILD"].includes(marker) ? { action: "tabs" }
        : { action: "navigate", url: `${baseURL}/${["OWNERSHIP_POPUP", "OWNERSHIP_LIFECYCLE", "OWNERSHIP_KEEP"].includes(marker) ? "popup-opener" : marker}` });
      return;
    }
    if (marker === "OWNERSHIP_POPUP") { heldPopup = res; popupWaiting.resolve(); return; }
    if (controlledMarkers.has(marker)) { controlledResponses.set(marker, res); controlledWaiter(marker).resolve(); return; }
    if (marker === "OWNERSHIP_B" && step === 1) {
      const tabID = /"tab_id":"([^"]+)"/.exec(lastToolText(input))?.[1];
      if (!tabID) { res.writeHead(500).end("B navigate did not return its tab identity"); return; }
      respond(res, { action: "finalize", tab_id: tabID });
      return;
    }
    if (marker === "OWNERSHIP_A" && step === 1) { heldA = res; aWaiting.resolve(); return; }
    if (marker === "OWNERSHIP_A" && step === 2) { respond(res, { action: "finalize", keep: [] }); return; }
    if (marker === "OWNERSHIP_D") {
      const last = [...input.messages].reverse().find((message: { role: string }) => message.role === "tool");
      const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((part: { text?: string }) => part.text ?? "").join("\n");
      if (step === 1) {
        const tabID = /"tab_id":"([^"]+)"/.exec(text)?.[1];
        if (!tabID) { res.writeHead(500).end(`Missing navigate tab: ${text}`); return; }
        providerTabs.set(marker, tabID);
        heldD = res;
        dWaiting.resolve();
        return;
      }
      if (step === 2) {
        const nodeID = /\[(\d+)\][^\n]*Target/.exec(text)?.[1];
        if (!nodeID) { res.writeHead(500).end(`Missing observed target: ${text}`); return; }
        respond(res, { action: "click", tab_id: providerTabs.get(marker), node_id: Number(nodeID) }); return;
      }
    }
    respond(res);
  });
});

let pool: AppServerClientPool | undefined;
let host: BrowserHostCoordinator | undefined;
const views: WebContentsView[] = [];
let geometryGate: { entered: ReturnType<typeof deferred>; resume: ReturnType<typeof deferred> } | undefined;
const injected = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
function notify(event: ServerEvent) {
  events.push(event);
  host?.handleServerEvent?.(event);
  if (event.kind === "server-request") {
    if (event.message.method.startsWith("browser/")) {
      const id = String(event.message.id);
      hostCompletions.set(id, deferred());
      calls.push({ id, method: event.message.method, params: event.message.params as Record<string, unknown> });
      void host!.handleServerRequest(event);
    } else pool!.rejectServerRequest(String(event.message.id), `Unexpected fixture request ${event.message.method}`);
  }
  if (event.kind !== "notification") return;
  if (event.message.method === "browser/turn_started") {
    const params = event.message.params as unknown as { thread_id: string; turn_id: string; execution_id: string };
    activeTurnIDs.set(params.thread_id, params.turn_id);
    activeExecutionIDs.set(params.thread_id, params.execution_id);
  }
  if (event.message.method.startsWith("activity/")) {
    const activity = event.message.params as unknown as ActivitySession;
    activityByThread.set(activity.thread_id, activity);
    if (heldControlThread === activity.thread_id) heldControls.push({ activity, method: event.message.method });
    else host!.updateActivity(activity, event.message.method);
    if (activity.controller !== "agent" || activity.state === "stopped") revocations.get(activity.thread_id)?.resolve();
  }
  if (event.message.method === "browser/request_cancelled") {
    const params = event.message.params as unknown as { thread_id: string };
    cancellations.get(params.thread_id)?.resolve();
  }
  if (event.message.method === "turn/completed" || event.message.method === "turn/error") {
    const params = event.message.params as unknown as { thread_id: string; turn?: { status?: string }; error?: string };
    terminalEvents.set(params.thread_id, { method: event.message.method, status: params.turn?.status, error: params.error });
    completed.get(params.thread_id)?.resolve();
  }
}
async function request(threadID: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const id = `fixture-direct-${++serial}`;
  return bounded(method, new Promise((resolve, reject) => {
    injected.set(id, { resolve, reject });
    void host!.handleServerRequest({ workdir, kind: "server-request", message: {
      id, method, params: { workdir, thread_id: threadID, turn_id: activeTurnIDs.get(threadID), execution_id: activeExecutionIDs.get(threadID), ...params },
    } } as Extract<ServerEvent, { kind: "server-request" }>);
  }));
}
function controlParams(threadID: string) {
  const current = activityByThread.get(threadID)! as ActivitySession & { execution_id?: string };
  return { thread_id: threadID, activity_id: current.id, execution_id: current.execution_id };
}
async function readTab(tabID: string): Promise<WebContentsView | undefined> {
  const meta = host!.tabSurfaceMeta(workdir, tabID);
  return views.find(view => view.webContents && !view.webContents.isDestroyed() && view.webContents.getURL() === meta?.url);
}

async function waitForPopupDocument(openerTabID: string, path: string, existingTabID?: string): Promise<string> {
  await bounded(`popup document ${path}`, popupLoads.get(path)!.promise);
  const url = `${baseURL}${path}`;
  const adoption = popupAdoptions.find(item => item.openerTabID === openerTabID &&
    (existingTabID ? item.tabID === existingTabID : item.url === url));
  assert(adoption, `The popup document ${path} belongs to an adopted child`);
  // The page's ready fetch can precede Chromium publishing its committed URL
  // to the main process. Follow the adopted identity across that boundary,
  // including a named window's second navigation without another adoption.
  const navigation = deferred();
  const removeNavigation = host!.addNavigateListener((cwd, tabID, committedURL) => {
    if (cwd === workdir && tabID === adoption.tabID && committedURL === url) navigation.resolve();
  });
  try {
    if (host!.tabSurfaceMeta(workdir, adoption.tabID)?.url === url) navigation.resolve();
    await bounded(`popup native navigation commits ${path}`, navigation.promise);
  } finally { removeNavigation(); }
  assert.equal(host!.tabSurfaceMeta(workdir, adoption.tabID)?.url, url, "The adopted popup publishes its committed URL");
  return adoption.tabID;
}

app.whenReady().then(async () => {
  recordCaptureDiagnostic("app-ready");
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  baseURL = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  writeFileSync(join(home, "config.json"), JSON.stringify({
    default_provider: "fixture",
    ptc: { enabled: false },
    agent: { tool_loading: "flat", max_steps: 20 },
    providers: { fixture: { type: "openai-compatible", base_url: `${baseURL}/v1`, api_key: "fixture-only", model: "fixture", models: { fixture: { tool_call: true, modalities: { input: ["text"], output: ["text"] }, limit: { context: 200000, output: 8000 } } } } },
    engines: Object.fromEntries(["codex", "claude", "cursor", "devin", "dsh", "grok", "hermes", "pi", "opencode", "antigravity"].map(id => [id, { enabled: false }])),
  }));
  const nativePresentations: { windowID: number; event: string }[] = [];
  const hostWindows: BrowserWindow[] = [];
  const windowIDs = new WeakMap<BrowserWindow, number>();
  function nativeWindowState(window: BrowserWindow) {
    return { windowID: windowIDs.get(window), destroyed: window.isDestroyed(), ...(!window.isDestroyed() ? {
      visible: window.isVisible(), focused: window.isFocused(), minimized: window.isMinimized(),
    } : {}) };
  }
  function watchPresentation(window: BrowserWindow) {
    windowIDs.set(window, window.id);
    window.on("show", () => nativePresentations.push({ windowID: window.id, event: "show" }));
    window.on("focus", () => nativePresentations.push({ windowID: window.id, event: "focus" }));
    if (diagnosticsEnabled) {
      recordCaptureDiagnostic("window-created", nativeWindowState(window));
      for (const event of ["ready-to-show", "show", "focus", "hide", "blur", "closed"] as const) {
        window.on(event, () => recordCaptureDiagnostic(`window-${event}`, nativeWindowState(window)));
      }
    }
    return window;
  }
  const main = watchPresentation(new BrowserWindow({ show: false, width: 900, height: 650,
    ...(process.platform === "linux" ? { frame: false, autoHideMenuBar: true } : {}),
  }));
  // A user starts Browser Use from a painted shell. Unlike the shipping
  // shell, this main-process fixture used to issue turns without loading any
  // shell document, charging cold Chromium/GL startup to the page's 5s frame
  // budget. Establish native first paint independently; never show this window
  // or navigate/capture an agent page before the hidden-capture assertions.
  const shellStartedAt = Date.now();
  let shellReady = false;
  recordCaptureDiagnostic("shell-startup-start");
  try {
    await initializeFixtureShell(main, "data:text/html,<!doctype html><title>Browser ownership fixture shell</title><main>Browser ownership fixture</main>");
    shellReady = true;
  } finally {
    const elapsedMs = Date.now() - shellStartedAt;
    writeFileSync(join(output, "shell-startup.json"), JSON.stringify({ ready: shellReady, startedAt: shellStartedAt,
      elapsedMs, timeoutMs: SHELL_STARTUP_TIMEOUT_MS, visible: !main.isDestroyed() && main.isVisible(),
      browserPages: views.length, browserRequests: calls.length }, null, 2));
    recordCaptureDiagnostic("shell-startup-settled", { ready: shellReady, elapsedMs });
    console.log(`STARTUP: fixture shell first paint ${shellReady ? "ready" : "failed"} after ${elapsedMs}ms (budget ${SHELL_STARTUP_TIMEOUT_MS}ms)`);
  }
  check("fixture shell paints before browser pages or requests without presentation", views.length === 0 && calls.length === 0
    && nativePresentations.length === 0 && !main.isVisible());
  const context: RuntimeContext = { kind: "no_project", cwd: workdir };
  pool = new AppServerClientPool(() => context, () => workdir, notify, undefined, () => ({
    protocol_version: APP_SERVER_PROTOCOL_VERSION,
    client: { name: "browser-ownership-e2e", version: "fixture" },
    capabilities: { reverse_rpc: { methods: [...new Set([...BROWSER_REVERSE_RPC_METHODS, "browser/finalize", "browser/turn_ended"])] } },
  }));
  host = new BrowserHostCoordinator({ mainWindow: () => main } as unknown as WindowRegistry, {
    respond(id, result) {
      replies.push({ id, result });
      hostCompletions.get(id)?.resolve();
      const direct = injected.get(id);
      if (direct) { injected.delete(id); direct.resolve(result); }
      else pool!.respondToServerRequest(id, result);
    },
    reject(id, message) {
      replies.push({ id, error: message });
      hostCompletions.get(id)?.resolve();
      const direct = injected.get(id);
      if (direct) { injected.delete(id); direct.reject(new Error(message)); }
      else pool!.rejectServerRequest(id, message);
    },
  }, defaultBrowserHostDeps(
    () => {
      const window = watchPresentation(new BrowserWindow({ show: false, skipTaskbar: true, frame: false, webPreferences: { sandbox: true } }));
      hostWindows.push(window);
      return window as unknown as BrowserHostWindowHandle;
    },
    (options?: WebContentsViewConstructorOptions) => {
      const view = createBrowserView(options);
      if (diagnosticsEnabled) {
        const contents = view.webContents;
        const contentsID = contents.id;
        let frameWaitSerial = 0;
        const state = () => contents.isDestroyed() ? { contentsID, destroyed: true } : ({ contentsID,
          bounds: view.getBounds(), visible: view.getVisible(), throttled: contents.getBackgroundThrottling(),
          loading: contents.isLoading(), loadingMainFrame: contents.isLoadingMainFrame(),
          windows: hostWindows.map(nativeWindowState) });
        recordCaptureDiagnostic("view-created", state());
        for (const event of ["dom-ready", "did-finish-load", "did-stop-loading"] as const) {
          contents.on(event, () => recordCaptureDiagnostic(`view-${event}`, state()));
        }
        const setVisible = view.setVisible.bind(view);
        view.setVisible = visible => { setVisible(visible); recordCaptureDiagnostic("view-visibility", state()); };
        const setBackgroundThrottling = contents.setBackgroundThrottling.bind(contents);
        contents.setBackgroundThrottling = allowed => { setBackgroundThrottling(allowed); recordCaptureDiagnostic("view-throttling", state()); };
        const prefix = "wuu-hidden-frame-diagnostic:";
        contents.on("console-message", details => {
          if (details.message.startsWith(prefix)) recordCaptureDiagnostic("renderer-frame", { contentsID, ...JSON.parse(details.message.slice(prefix.length)) });
        });
        const execute = contents.executeJavaScript.bind(contents);
        contents.executeJavaScript = async (code, userGesture) => {
          if (code !== "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))") return execute(code, userGesture);
          const frameWaitID = ++frameWaitSerial;
          recordCaptureDiagnostic("frame-wait-start", { ...state(), frameWaitID,
            gpuProcesses: app.getAppMetrics().filter(metric => metric.type === "GPU").map(metric => ({ pid: metric.pid, creationTime: metric.creationTime })) });
          // Keep the same two callbacks, including the second RAF timestamp
          // passed to resolve. Never add a frame, timer, capture or visibility change.
          return execute(`new Promise(resolve => {
            const note = stage => console.info(${JSON.stringify(prefix)} + JSON.stringify({
              frameStage: stage, frameWaitID: ${frameWaitID}, rendererAt: Date.now(), pageMs: performance.now(),
              visibility: document.visibilityState, readyState: document.readyState
            }));
            note("requested");
            requestAnimationFrame(() => { note("raf-1"); requestAnimationFrame(time => { note("raf-2"); resolve(time); }); });
          })`, userGesture).finally(() => recordCaptureDiagnostic("frame-wait-settled", { contentsID, frameWaitID }));
        };
        const capture = contents.capturePage.bind(contents);
        contents.capturePage = async (rect, opts) => {
          recordCaptureDiagnostic("capture-page-start", state());
          try {
            const image = await capture(rect, opts);
            recordCaptureDiagnostic("capture-page-result", { contentsID, size: image.getSize(), empty: image.isEmpty() });
            return image;
          } finally { recordCaptureDiagnostic("capture-page-settled", { contentsID }); }
        };
      }
      const send = view.webContents.debugger.sendCommand.bind(view.webContents.debugger);
      view.webContents.debugger.sendCommand = async (method, params, session) => {
        if (method.startsWith("Input.")) nativeInputCommands.push({ webContentsID: view.webContents.id, method, params });
        const result = await send(method, params, session);
        if (method === "DOM.getBoxModel" && geometryGate) {
          const gate = geometryGate;
          geometryGate = undefined;
          gate.entered.resolve();
          await gate.resume.promise;
        }
        return result;
      };
      views.push(view);
      return view as unknown as BrowserViewHandle;
    },
  ), () => undefined);
  host.setRendererSink({
    surface() {}, userInput() {}, presented() {},
    adopted(payload) { popupAdoptions.push(payload); },
  });
  pool.setClientTorndownHandler(cwd => host!.onClientTorndown(cwd));
  async function start(marker: string, existingThread?: string, clientID?: string) {
    const threadID = existingThread ?? (await pool!.request<{ thread: Thread }>("thread/start", { engine: "wuu", provider: "fixture", model: "fixture", permission_mode: "unconfined" })).thread.id;
    completed.set(threadID, deferred());
    terminalEvents.delete(threadID);
    turns.set(marker, 0);
    if (controlledMarkers.has(marker)) controlledWaiters.set(marker, deferred());
    await pool!.request("turn/start", { thread_id: threadID, prompt: marker, ...(clientID ? { client_id: clientID } : {}) });
    return threadID;
  }
  async function controlledTool(marker: string, tool: Record<string, unknown>) {
    const response = controlledResponses.get(marker);
    assert(response, `${marker} provider is waiting for its next action`);
    controlledResponses.delete(marker);
    controlledWaiters.set(marker, deferred());
    respond(response, tool);
    await bounded(`${marker} action ${tool.action}`, controlledWaiter(marker).promise);
  }
  function checkSuccessfulTurn(threadID: string, label: string) {
    const terminal = terminalEvents.get(threadID);
    check(`${label} completes successfully`, terminal?.method === "turn/completed" && terminal.status === "completed", JSON.stringify(terminal));
  }
  async function finishControlled(marker: string, threadID: string) {
    const response = controlledResponses.get(marker);
    assert(response, `${marker} provider is waiting to finish`);
    controlledResponses.delete(marker);
    respond(response);
    await bounded(`${marker} authoritative turn completion`, completed.get(threadID)!.promise);
    checkSuccessfulTurn(threadID, marker);
  }
  function openedForThread(threadID: string) {
    return calls.filter(call => call.method === "browser/open_tab" && call.params.thread_id === threadID).map(call => String(call.params.tab_id));
  }
  function inspectHiddenCapture(reply: typeof replies[number] | undefined, label: string, filename: string) {
    const result = reply?.result as { path?: string; width?: number; height?: number } | undefined;
    check(`real Go ${label} screenshot completes`, Boolean(result?.path && !reply?.error), JSON.stringify(reply));
    const image = result?.path ? nativeImage.createFromPath(result.path) : nativeImage.createEmpty();
    const size = image.getSize();
    const bitmap = image.toBitmap();
    let paintedPixels = 0;
    for (let offset = 0; offset < bitmap.length; offset += 4) {
      if (bitmap[offset + 3] > 0 && (bitmap[offset] < 240 || bitmap[offset + 1] < 240 || bitmap[offset + 2] < 240)) paintedPixels++;
    }
    check(`${label} preview contains rendered page pixels`, !image.isEmpty() && size.width === result?.width && size.height === result?.height && paintedPixels > 100 && paintedPixels < bitmap.length / 8, JSON.stringify({ size, paintedPixels }));
    if (result?.path) writeFileSync(join(output, filename), readFileSync(result.path));
    return result;
  }
  // A first preview must work before either native window has ever been shown.
  // Use the real Go screenshot tool and inspect its saved image, not a second
  // capture after presenting the page (which would mask hidden-host readiness).
  const hidden = await start("OWNERSHIP_HIDDEN");
  await bounded("hidden page navigation", controlledWaiter("OWNERSHIP_HIDDEN").promise);
  const hiddenTab = openedForThread(hidden)[0];
  check("first preview starts in an unshown native host", BrowserWindow.getAllWindows().every(window => !window.isVisible()) && !host.isInPanel(workdir, hiddenTab));
  await controlledTool("OWNERSHIP_HIDDEN", { action: "screenshot", tab_id: hiddenTab });
  const hiddenCapture = calls.find(call => call.method === "browser/screenshot" && call.params.thread_id === hidden);
  const hiddenReply = replies.find(reply => reply.id === hiddenCapture?.id);
  const hiddenResult = inspectHiddenCapture(hiddenReply, "first hidden", "first-hidden-preview.png");
  check("first screenshot does not present the browser panel", BrowserWindow.getAllWindows().every(window => !window.isVisible()) && !host.isInPanel(workdir, hiddenTab));
  const hiddenView = await readTab(hiddenTab);
  assert(hiddenView);
  const savedPreview = hiddenResult?.path ? readFileSync(hiddenResult.path) : undefined;
  await hiddenView.webContents.executeJavaScript("window.savedRAF = requestAnimationFrame; window.requestAnimationFrame = () => 0; undefined");
  await controlledTool("OWNERSHIP_HIDDEN", { action: "screenshot", tab_id: hiddenTab });
  const stalledCapture = calls.filter(call => call.method === "browser/screenshot" && call.params.thread_id === hidden).at(-1);
  const stalledReply = replies.find(reply => reply.id === stalledCapture?.id);
  check("stalled hidden frame wait has a bounded failure", stalledReply?.error === "Timed out waiting for browser capture frame", JSON.stringify(stalledReply));
  check("failed capture preserves the previous history preview", Boolean(hiddenResult?.path && savedPreview?.equals(readFileSync(hiddenResult.path))));
  await hiddenView.webContents.executeJavaScript("window.requestAnimationFrame = window.savedRAF; delete window.savedRAF");
  await finishControlled("OWNERSHIP_HIDDEN", hidden);
  check("hidden screenshot task cleans its temporary page", host.tabSurfaceMeta(workdir, hiddenTab) === undefined);

  // Alternate a freshly created hidden native host with another new tab in
  // that same host. Each turn performs its own first Go screenshot; no retries
  // or presentation may warm the compositor before the pixel assertion.
  for (let round = 0; round < 8; round++) {
    const freshHost = round % 2 === 0;
    if (freshHost) host.destroyAll();
    const previousHosts = hostWindows.length;
    const threadID = await start("OWNERSHIP_HIDDEN");
    await bounded(`cold hidden navigation ${round}`, controlledWaiter("OWNERSHIP_HIDDEN").promise);
    const tabID = openedForThread(threadID)[0];
    const label = `cold hidden ${round + 1}`;
    check(`${label} uses the intended fresh host or tab`, hostWindows.length === previousHosts + Number(freshHost));
    check(`${label} begins without native presentation`, nativePresentations.length === 0 && BrowserWindow.getAllWindows().every(window => !window.isVisible()) && !host.isInPanel(workdir, tabID));
    await controlledTool("OWNERSHIP_HIDDEN", { action: "screenshot", tab_id: tabID });
    const capture = calls.find(call => call.method === "browser/screenshot" && call.params.thread_id === threadID);
    inspectHiddenCapture(replies.find(reply => reply.id === capture?.id), label, `cold-hidden-preview-${round + 1}.png`);
    await finishControlled("OWNERSHIP_HIDDEN", threadID);
    check(`${label} cleans its temporary page`, host.tabSurfaceMeta(workdir, tabID) === undefined);
    check(`${label} never shows or focuses a native window`, nativePresentations.length === 0 && BrowserWindow.getAllWindows().every(window => !window.isVisible()), JSON.stringify(nativePresentations));
  }

  // Startup failure coverage comes after the cold captures, so these extra
  // native windows cannot prepare the compositor for the first hidden page.
  const stalledShell = watchPresentation(new BrowserWindow({ show: false, paintWhenInitiallyHidden: false }));
  const stalledShellReadyListeners = stalledShell.listenerCount("ready-to-show");
  const stalledShellClosedListeners = stalledShell.listenerCount("closed");
  const stalledShellResult = await initializeFixtureShell(stalledShell, "data:text/html,<title>Loaded but not painted</title>", 100)
    .then(() => "ready", error => String(error));
  check("shell startup has a bounded first-paint failure", stalledShellResult.includes("Timed out: fixture shell first paint"), stalledShellResult);
  check("shell startup timeout destroys its window and removes readiness listeners", stalledShell.isDestroyed()
    && stalledShell.listenerCount("ready-to-show") === stalledShellReadyListeners
    && stalledShell.listenerCount("closed") === stalledShellClosedListeners);

  const failedShell = watchPresentation(new BrowserWindow({ show: false }));
  const failedShellReadyListeners = failedShell.listenerCount("ready-to-show");
  const failedShellClosedListeners = failedShell.listenerCount("closed");
  const failedShellResult = await initializeFixtureShell(failedShell, "not a valid URL")
    .then(() => "ready", error => String(error));
  check("shell startup reports navigation failure instead of waiting for paint", failedShellResult.includes("ERR_INVALID_URL"), failedShellResult);
  check("shell navigation failure destroys its window and removes readiness listeners", failedShell.isDestroyed()
    && failedShell.listenerCount("ready-to-show") === failedShellReadyListeners
    && failedShell.listenerCount("closed") === failedShellClosedListeners);
  check("shell readiness failures never present native windows", nativePresentations.length === 0, JSON.stringify(nativePresentations));

  const captureCancelled = await start("OWNERSHIP_CAPTURE_CANCEL");
  cancellations.set(captureCancelled, deferred());
  await bounded("capture cancellation page", controlledWaiter("OWNERSHIP_CAPTURE_CANCEL").promise);
  const cancelledCaptureTab = openedForThread(captureCancelled)[0];
  const cancelledCaptureView = await readTab(cancelledCaptureTab);
  assert(cancelledCaptureView);
  const cancelledContents = cancelledCaptureView.webContents;
  const captureGate = { entered: deferred(), resume: deferred() };
  const executeJavaScript = cancelledContents.executeJavaScript.bind(cancelledContents);
  cancelledContents.executeJavaScript = async (code, userGesture) => {
    const result = await executeJavaScript(code, userGesture);
    if (code.includes("requestAnimationFrame(() => requestAnimationFrame(resolve))")) {
      captureGate.entered.resolve();
      await captureGate.resume.promise;
    }
    return result;
  };
  const captureResponse = controlledResponses.get("OWNERSHIP_CAPTURE_CANCEL");
  assert(captureResponse);
  controlledResponses.delete("OWNERSHIP_CAPTURE_CANCEL");
  respond(captureResponse, { action: "screenshot", tab_id: cancelledCaptureTab });
  await bounded("real capture finishes renderer frame readiness", captureGate.entered.promise);
  const cancelledCaptureCall = calls.find(call => call.method === "browser/screenshot" && call.params.thread_id === captureCancelled);
  assert(cancelledCaptureCall?.params.dest_path && cancelledCaptureCall.params.request_id);
  const cancelledPreview = String(cancelledCaptureCall.params.dest_path);
  mkdirSync(dirname(cancelledPreview), { recursive: true });
  writeFileSync(cancelledPreview, "previous-history-preview");
  await pool.request("turn/interrupt", { thread_id: captureCancelled });
  await bounded("Go cancels its pending capture", cancellations.get(captureCancelled)!.promise);
  captureGate.resume.resolve();
  await bounded("cancelled capture host request settles", hostCompletions.get(cancelledCaptureCall.id)!.promise);
  await bounded("capture interruption cleanup", completed.get(captureCancelled)!.promise);
  check("interruption rejects capture after awaited frame readiness", Boolean(replies.find(reply => reply.id === cancelledCaptureCall.id)?.error));
  check("cancelled capture never overwrites its history artifact", readFileSync(cancelledPreview, "utf8") === "previous-history-preview");
  check("capture interruption closes its temporary page", cancelledContents.isDestroyed() && host.tabSurfaceMeta(workdir, cancelledCaptureTab) === undefined && terminalEvents.get(captureCancelled)?.status === "interrupted");
  check("capture readiness never presents a native window", BrowserWindow.getAllWindows().every(window => !window.isVisible()));

  // The fixture browser is real Chromium. The local provider drives every
  // opener click through the Go tool, reverse RPC, and native page input.
  const popup = await start("OWNERSHIP_POPUP");
  await bounded("popup opener is ready", popupWaiting.promise);
  const popupTab = String(calls.find(call => call.method === "browser/open_tab" && call.params.thread_id === popup)?.params.tab_id ?? "");
  const popupView = await readTab(popupTab);
  assert(popupView, "The real Go turn opens the popup fixture page");
  host.reportBounds(workdir, popupTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  main.showInactive();
  await popupView.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  async function popupTool(tool: Record<string, unknown>) {
    const response = heldPopup;
    assert(response, "The provider is waiting for its next popup action");
    heldPopup = undefined;
    popupWaiting = deferred();
    respond(response, tool);
    await bounded(`popup action ${tool.action}`, popupWaiting.promise);
  }
  type ListedTabs = { tab_ids: string[]; tabs: { tab_id: string; url: string; title: string }[] };
  async function popupTabs() { return await request(popup, "browser/list_tabs") as ListedTabs; }
  async function clickPopup(y: number, path?: string, existingTabID?: string) {
    if (path) popupLoads.set(path, deferred());
    await popupTool({ action: "click", tab_id: popupTab, x: 120, y });
    if (path) return await waitForPopupDocument(popupTab, path, existingTabID);
  }
  await clickPopup(60);
  const blankState = await popupView.webContents.executeJavaScript("window.popupState");
  check("about:blank returns a live WindowProxy", blankState.blankReturned === true);
  check("script-written blank popup keeps its opener", blankState.blankHasOpener === true);
  const blank = (await popupTabs()).tabs.find(tab => tab.title === "Script-written popup");
  check("script-written about:blank is adopted into the owning task", Boolean(blank), JSON.stringify(await popupTabs()));
  if (blank) {
    const blankView = await readTab(blank.tab_id);
    check("adopted blank popup retains synchronously written content", await blankView?.webContents.executeJavaScript("document.body.dataset.nonce") === popupNonce);
  }
  const messageID = await clickPopup(120, "/popup-message");
  const message = (await popupTabs()).tabs.find(tab => tab.tab_id === messageID);
  check("navigated popup is adopted into the owning task", message?.url === `${baseURL}/popup-message`);
  const messageView = message ? await readTab(message.tab_id) : undefined;
  check("child sees the original opener", await messageView?.webContents.executeJavaScript("window.popupProof.hasOpener") === true);
  const messageProof = await popupView.webContents.executeJavaScript(`new Promise(resolve => {
    const proof = () => window.popupState.messages.find(message => message.kind === 'popup-message');
    if(proof()) return resolve(proof());
    const timer = setTimeout(() => { removeEventListener('message', receive); resolve(null); }, 2000);
    function receive() { if(proof()) { clearTimeout(timer); removeEventListener('message', receive); resolve(proof()); } }
    addEventListener('message', receive);
  })`);
  check("child postMessage reaches opener with original window identity", messageProof?.nonce === popupNonce && messageProof?.sourceMatches === true, JSON.stringify(messageProof));
  await clickPopup(180, "/popup-form");
  const submitted = popupRequests.filter(item => item.url === "/popup-form");
  const formBody = new URLSearchParams(submitted[0]?.body);
  check("target=_blank form preserves POST and encoded body", submitted.length === 1 && submitted[0]?.method === "POST" && formBody.get("nonce") === popupNonce && formBody.get("payload") === "two words & a plus +", JSON.stringify(submitted));
  const namedID = await clickPopup(240, "/popup-named?step=1");
  const namedBefore = (await popupTabs()).tabs.filter(tab => tab.url.includes("/popup-named"));
  await clickPopup(300, "/popup-named?step=2", namedID);
  const namedAfter = (await popupTabs()).tabs.filter(tab => tab.url.includes("/popup-named"));
  check("named popup reuses its WindowProxy", await popupView.webContents.executeJavaScript("window.popupState.namedReused") === true);
  check("named popup reuses one owned tab", namedBefore.length === 1 && namedAfter.length === 1 && namedBefore[0].tab_id === namedAfter[0].tab_id && namedAfter[0].url.endsWith("?step=2"), JSON.stringify({ namedBefore, namedAfter }));
  await popupTool({ action: "tabs" });
  const sibling = await start("OWNERSHIP_SIBLING");
  await bounded("a real sibling turn owns its separate tab", controlledWaiter("OWNERSHIP_SIBLING").promise);
  const foreign = await request(sibling, "browser/list_tabs") as ListedTabs;
  const popupIDs = new Set((await popupTabs()).tab_ids);
  check("a foreign thread cannot discover adopted popups", foreign.tab_ids.length === 1 && foreign.tab_ids.every(tabID => !popupIDs.has(tabID)), JSON.stringify(foreign));
  if (message && messageView) {
    const rejectedClick = await request(sibling, "browser/cdp", { tab_id: message.tab_id, method: "click", params: { x: 140, y: 120 } }).then(() => "delivered", error => String(error));
    check("a foreign thread cannot click an adopted popup", rejectedClick !== "delivered" && await messageView.webContents.executeJavaScript("window.clicks") === 0, rejectedClick);
    const rejectedClose = await request(sibling, "browser/close_tab", { tab_id: message.tab_id }).then(() => "closed", error => String(error));
    check("a foreign thread cannot close an adopted popup", rejectedClose !== "closed" && host.tabSurfaceMeta(workdir, message.tab_id) !== undefined, rejectedClose);
  }
  // A page closes its native child directly. Observe the real destruction
  // before the host's listener, since the regression throws inside that listener.
  // Record that exception only for this bounded scenario and fail explicitly.
  const selfCloseTabID = await clickPopup(540, "/popup-self-close");
  assert(selfCloseTabID, "The self-closing popup is adopted before it closes itself");
  const selfCloseTab = (await popupTabs()).tabs.find(tab => tab.tab_id === selfCloseTabID);
  assert.equal(selfCloseTab?.url, `${baseURL}/popup-self-close`, "The adopted self-closing popup publishes its committed URL");
  assert(selfCloseTab);
  const selfCloseView = await readTab(selfCloseTab.tab_id);
  const siblingTab = openedForThread(sibling)[0];
  const siblingView = await readTab(siblingTab);
  assert(selfCloseView && siblingView);
  const selfCloseContents = selfCloseView.webContents;
  const selfCloseContentsID = selfCloseContents.id;
  const openerContents = popupView.webContents;
  const siblingContents = siblingView.webContents;
  const nativeDestroyed = deferred();
  selfCloseContents.prependOnceListener("destroyed", nativeDestroyed.resolve);
  const removeCloseListener = host.addTabClosedListener((cwd, tabID) => {
    if (cwd === workdir && tabID === selfCloseTab.tab_id) selfCloseNotifications.push({ workdir: cwd, tabID });
  });
  const recordSelfCloseError = (error: Error) => { selfCloseErrors.push(error.stack ?? String(error)); };
  process.on("uncaughtException", recordSelfCloseError);
  try {
    await openerContents.executeJavaScript(`window.selfCloseChild.postMessage('${popupNonce}', location.origin)`);
    await bounded("the page executes window.close and destroys its native contents", nativeDestroyed.promise);
    await new Promise<void>(resolve => setImmediate(resolve));
  } finally {
    process.removeListener("uncaughtException", recordSelfCloseError);
    removeCloseListener();
  }
  check("native popup self-close raises no uncaught main exception", selfCloseErrors.length === 0, JSON.stringify(selfCloseErrors));
  check("native popup self-close removes its registry entry", host.tabSurfaceMeta(workdir, selfCloseTab.tab_id) === undefined && !(await popupTabs()).tab_ids.includes(selfCloseTab.tab_id));
  check("native popup self-close destroys the original contents", selfCloseContents.isDestroyed());
  check("native popup self-close emits exactly one close notification", selfCloseNotifications.length === 1, JSON.stringify(selfCloseNotifications));
  check("native popup self-close removes permission ownership", !host.ownsWebContents(selfCloseContentsID));
  check("native popup self-close preserves opener and foreign sibling", !openerContents.isDestroyed() && !siblingContents.isDestroyed() && host.tabSurfaceMeta(workdir, popupTab)?.url === `${baseURL}/popup-opener` && host.tabSurfaceMeta(workdir, siblingTab)?.url === `${baseURL}/OWNERSHIP_SIBLING`);

  await finishControlled("OWNERSHIP_SIBLING", sibling);
  const beforeSlow = new Set((await popupTabs()).tab_ids);
  await clickPopup(360);
  await bounded("slow popup starts its actual HTTP navigation", slowPopupStarted.promise);
  const slow = (await popupTabs()).tabs.find(tab => !beforeSlow.has(tab.tab_id));
  check("a loading popup is owned before its response finishes", Boolean(slow));
  if (slow) {
    const adoptionCountBeforeClose = popupAdoptions.length;
    await request(popup, "browser/close_tab", { tab_id: slow.tab_id });
    slowPopupResponse!.end("<!doctype html><title>Closed popup response</title>");
    await popupTool({ action: "tabs" });
    check("closing a loading popup cannot resurrect it", !(await popupTabs()).tab_ids.includes(slow.tab_id) && host.tabSurfaceMeta(workdir, slow.tab_id) === undefined);
    check("closed loading popup produces no stale adoption", !popupAdoptions.slice(adoptionCountBeforeClose).some(item => item.tabID === slow.tab_id));
  } else slowPopupResponse!.end("<!doctype html><title>Unowned popup response</title>");
  await request(popup, "browser/close_tab", { tab_id: popupTab });
  check("owned popup outlives its explicitly closed opener", Boolean(message && host.tabSurfaceMeta(workdir, message.tab_id) && messageView && !messageView.webContents.isDestroyed()));
  if (messageView && !messageView.webContents.isDestroyed()) {
    check("surviving popup remains usable after opener close", await messageView.webContents.executeJavaScript("document.querySelector('#target').click(); window.clicks") === 1);
  }
  await popupTool({ action: "finalize", keep: [] });
  check("owning task finalize closes all of its adopted popups", (await popupTabs()).tab_ids.length === 0);
  respond(heldPopup!);
  await bounded("popup task completes", completed.get(popup)!.promise);
  checkSuccessfulTurn(popup, "popup task");

  // Natural completion is authoritative even if the model never finalizes.
  // Public persisted recovery reuses the same client_id and logical turn_id.
  // Its new execution must reject a delayed real cleanup from the old run.
  const lifecycleClientID = "ownership-lifecycle-recovery";
  const lifecycle = await start("OWNERSHIP_LIFECYCLE", undefined, lifecycleClientID);
  await bounded("lifecycle turn opens an opener", controlledWaiter("OWNERSHIP_LIFECYCLE").promise);
  const lifecycleTab = openedForThread(lifecycle)[0];
  const lifecycleView = await readTab(lifecycleTab);
  assert(lifecycleView);
  host.reportBounds(workdir, lifecycleTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  await lifecycleView.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await controlledTool("OWNERSHIP_LIFECYCLE", { action: "click", tab_id: lifecycleTab, x: 120, y: 60 });
  const lifecycleTabs = await request(lifecycle, "browser/list_tabs") as ListedTabs;
  check("temporary lifecycle fixture includes a real page-opened child", lifecycleTabs.tab_ids.length === 2, JSON.stringify(lifecycleTabs));
  const oldTurnID = activeTurnIDs.get(lifecycle);
  const oldExecutionID = activeExecutionIDs.get(lifecycle);
  await finishControlled("OWNERSHIP_LIFECYCLE", lifecycle);
  check("normal turn completion closes temporary opener and popup without finalize", lifecycleTabs.tab_ids.length === 2 && lifecycleTabs.tab_ids.every(tabID => host!.tabSurfaceMeta(workdir, tabID) === undefined));
  const oldEnd = calls.find(call => call.method === "browser/turn_ended" && call.params.thread_id === lifecycle && call.params.turn_id === oldTurnID && call.params.execution_id === oldExecutionID);
  check("core requests cleanup with the actual immutable turn execution", Boolean(oldEnd && oldTurnID && oldExecutionID));
  await start("OWNERSHIP_LIFECYCLE", lifecycle, lifecycleClientID);
  await bounded("persisted recovery opens a fresh owned tab", controlledWaiter("OWNERSHIP_LIFECYCLE").promise);
  const freshTab = openedForThread(lifecycle).at(-1)!;
  check("resumed logical turn receives a fresh browser execution", Boolean(oldTurnID) && activeTurnIDs.get(lifecycle) === oldTurnID && Boolean(activeExecutionIDs.get(lifecycle)) && activeExecutionIDs.get(lifecycle) !== oldExecutionID);
  if (oldEnd) {
    const staleEnd = await request(lifecycle, "browser/turn_ended", oldEnd.params) as { stale?: boolean };
    check("delayed old completion is rejected as stale", staleEnd.stale === true, JSON.stringify(staleEnd));
    check("delayed old completion cannot close a fresh owned tab", host.tabSurfaceMeta(workdir, freshTab)?.url === `${baseURL}/popup-opener`);
    const staleClose = await request(lifecycle, "browser/close_tab", { turn_id: oldTurnID, execution_id: oldExecutionID, tab_id: freshTab }).then(() => "closed", error => String(error));
    check("an old turn cannot mutate the fresh turn's tab", staleClose !== "closed" && host.tabSurfaceMeta(workdir, freshTab) !== undefined, staleClose);
  }
  await finishControlled("OWNERSHIP_LIFECYCLE", lifecycle);
  check("fresh completion still closes its own temporary tab", host.tabSurfaceMeta(workdir, freshTab) === undefined);

  const retained = await start("OWNERSHIP_KEEP");
  await bounded("retention turn opens a tab", controlledWaiter("OWNERSHIP_KEEP").promise);
  const retainedOpenerTab = openedForThread(retained)[0];
  const retainedOpenerView = await readTab(retainedOpenerTab);
  assert(retainedOpenerView);
  host.reportBounds(workdir, retainedOpenerTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  await retainedOpenerView.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  popupLoads.set("/popup-message", deferred());
  await controlledTool("OWNERSHIP_KEEP", { action: "click", tab_id: retainedOpenerTab, x: 120, y: 120 });
  const handoffTab = await waitForPopupDocument(retainedOpenerTab, "/popup-message");
  const retainedTabs = await request(retained, "browser/list_tabs") as ListedTabs;
  assert.equal(retainedTabs.tabs.find(tab => tab.tab_id === handoffTab)?.url, `${baseURL}/popup-message`, "Handoff target is a genuine page-created child");
  await controlledTool("OWNERSHIP_KEEP", { action: "navigate", url: `${baseURL}/deliverable` });
  const deliverableTab = openedForThread(retained).at(-1)!;
  const persistentTab = "manually-opened-persistent-tab";
  await host.runCommand(workdir, persistentTab, "navigate", `${baseURL}/persistent`, retained);
  const handoffView = await readTab(handoffTab);
  const deliverableView = await readTab(deliverableTab);
  const persistentView = await readTab(persistentTab);
  assert(handoffView && deliverableView && persistentView);
  await controlledTool("OWNERSHIP_KEEP", { action: "tabs" });
  await controlledTool("OWNERSHIP_KEEP", { action: "finalize", keep: [
    { tab_id: handoffTab, status: "handoff" }, { tab_id: deliverableTab, status: "deliverable" },
  ] });
  check("atomic finalize preserves a kept popup's omitted opener", host.tabSurfaceMeta(workdir, retainedOpenerTab) !== undefined && !retainedOpenerView.webContents.isDestroyed());
  check("finalize preserves a user-opened persistent tab omitted from model keep", host.tabSurfaceMeta(workdir, persistentTab)?.url === `${baseURL}/persistent`);
  await controlledTool("OWNERSHIP_KEEP", { action: "navigate", url: `${baseURL}/temporary-after-finalize` });
  const finalTemporaryTab = openedForThread(retained).at(-1)!;
  await finishControlled("OWNERSHIP_KEEP", retained);
  check("completion closes later temporary tabs after an earlier finalize", host.tabSurfaceMeta(workdir, finalTemporaryTab) === undefined);
  check("completion preserves handoff, deliverable, persistent pages, and popup ancestry", [handoffTab, deliverableTab, persistentTab, retainedOpenerTab].every(tabID => host!.tabSurfaceMeta(workdir, tabID) !== undefined));
  check("retained pages release automation debugger attachment at turn end", [handoffView, deliverableView, persistentView, retainedOpenerView].every(view => !view.webContents.isDestroyed() && !view.webContents.debugger.isAttached()));
  const retainedEnd = calls.find(call => call.method === "browser/turn_ended" && call.params.thread_id === retained);
  const retentionKeep = retainedEnd?.params.keep as { tab_id: string; status: string }[] | undefined;
  check("core cleanup carries durable handoff and deliverable decisions", retentionKeep?.some(tab => tab.tab_id === handoffTab && tab.status === "handoff") && retentionKeep?.some(tab => tab.tab_id === deliverableTab && tab.status === "deliverable"), JSON.stringify(retentionKeep));
  await handoffView.webContents.executeJavaScript(`window.opener?.postMessage({kind:'popup-message',nonce:'${popupNonce}',probe:'after-end'}, location.origin)`);
  const retainedMessage = await retainedOpenerView.webContents.executeJavaScript(`new Promise(resolve => {
    const proof=()=>window.popupState.messages.find(message=>message.probe==='after-end');
    if(proof()) return resolve(proof());
    const timer=setTimeout(()=>{removeEventListener('message',receive);resolve(null)},2000);
    function receive(){if(proof()){clearTimeout(timer);removeEventListener('message',receive);resolve(proof())}}
    addEventListener('message',receive);
  })`);
  check("retained child keeps its original opener message channel after completion", retainedMessage?.sourceMatches === true && retainedMessage?.nonce === popupNonce, JSON.stringify(retainedMessage));

  await start("OWNERSHIP_RETAINED_AGAIN", retained);
  await bounded("next authorized execution starts", controlledWaiter("OWNERSHIP_RETAINED_AGAIN").promise);
  const retainedAgainTemporary = openedForThread(retained).at(-1)!;
  host.reportBounds(workdir, handoffTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  await handoffView.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await controlledTool("OWNERSHIP_RETAINED_AGAIN", { action: "observe", tab_id: handoffTab });
  check("a fresh authorized execution reattaches the retained popup debugger", handoffView.webContents.debugger.isAttached());
  await controlledTool("OWNERSHIP_RETAINED_AGAIN", { action: "click", tab_id: handoffTab, x: 140, y: 120 });
  check("a fresh authorized execution can use the retained popup", await handoffView.webContents.executeJavaScript("window.clicks") === 1);
  await finishControlled("OWNERSHIP_RETAINED_AGAIN", retained);
  check("later cleanup still preserves kept popup ancestry", host.tabSurfaceMeta(workdir, handoffTab) !== undefined && host.tabSurfaceMeta(workdir, retainedOpenerTab) !== undefined && host.tabSurfaceMeta(workdir, retainedAgainTemporary) === undefined);

  // Native modified link clicks use Chromium's OpenURLFromTab path, which can
  // create a child without supplying guest WebContents to Electron's handler.
  // Run these after the task hands over the retained page to its user.
  host.reportBounds(workdir, retainedOpenerTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  await retainedOpenerView.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const nativePopupCases: { path: string; y: number; modifiers: ("shift" | "control" | "meta")[]; label: string }[] = [
    { path: "/popup-native-shift", y: 420, modifiers: ["shift"], label: "Shift-click new window" },
    { path: "/popup-native-foreground", y: 480, modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"], label: "modified-click foreground tab" },
  ];
  for (const scenario of nativePopupCases) {
    popupLoads.set(scenario.path, deferred());
    retainedOpenerView.webContents.sendInputEvent({ type: "mouseDown", x: 120, y: scenario.y, button: "left", clickCount: 1, modifiers: scenario.modifiers });
    retainedOpenerView.webContents.sendInputEvent({ type: "mouseUp", x: 120, y: scenario.y, button: "left", clickCount: 1, modifiers: scenario.modifiers });
    await waitForPopupDocument(retainedOpenerTab, scenario.path);
    const adopted = popupAdoptions.find(item => item.openerTabID === retainedOpenerTab && item.url === `${baseURL}${scenario.path}`);
    check(`${scenario.label} adopts and navigates its child`, Boolean(adopted && host.tabSurfaceMeta(workdir, adopted.tabID)?.url === `${baseURL}${scenario.path}`));
    check(`${scenario.label} leaves its retained opener in place`, host.tabSurfaceMeta(workdir, retainedOpenerTab)?.url === `${baseURL}/popup-opener`);
  }

  const a = await start("OWNERSHIP_A");
  await bounded("A waits with its tab", aWaiting.promise);
  const b = await start("OWNERSHIP_B");
  await bounded("B completes beside running A", completed.get(b)!.promise);
  checkSuccessfulTurn(b, "retained sibling B");
  const opened = (marker: string) => calls.find(call => call.method === "browser/open_tab" && String(call.params.initial_url).endsWith(`/${marker}`))?.params;
  const aTab = String(opened("OWNERSHIP_A")?.tab_id ?? "");
  const bTab = String(opened("OWNERSHIP_B")?.tab_id ?? "");
  assert(aTab && bTab && aTab !== bTab, "Both real threads must navigate their own tab");
  check("Go injects the creating thread into reverse RPC", opened("OWNERSHIP_A")?.thread_id === a && opened("OWNERSHIP_B")?.thread_id === b);
  const siblings = await request(a, "browser/list_tabs") as { tab_ids: string[] };
  check("A cannot list B's tab", siblings.tab_ids.includes(aTab) && !siblings.tab_ids.includes(bTab), JSON.stringify(siblings));
  respond(heldA!, { action: "tabs" });
  await bounded("A finalizes", completed.get(a)!.promise);
  checkSuccessfulTurn(a, "finalizing task A");
  check("A finalize preserves B's live page", host.tabSurfaceMeta(workdir, bTab)?.url === `${baseURL}/OWNERSHIP_B`);
  check("A finalize closes A's own tab", host.tabSurfaceMeta(workdir, aTab) === undefined);

  const c = await start("OWNERSHIP_C");
  await bounded("C holds its real turn on a live input page", controlledWaiter("OWNERSHIP_C").promise);
  const cTab = String(opened("OWNERSHIP_C")?.tab_id ?? "");
  const cView = await readTab(cTab);
  assert(cView, "C page remains alive for input cancellation checks");
  const cContentsID = cView.webContents.id;
  let cMarker = "OWNERSHIP_C";
  async function awaitCTakeover(label: string) {
    await bounded(`${label} interrupts the actual core execution`, completed.get(c)!.promise);
    check(`${label} terminates its execution as interrupted`, terminalEvents.get(c)?.status === "interrupted", JSON.stringify(terminalEvents.get(c)));
    // The core has already cancelled this HTTP request. Close the local fixture
    // response without supplying a fabricated successful model completion.
    controlledResponses.get(cMarker)?.end();
    controlledResponses.delete(cMarker);
  }
  async function resumeC() {
    const previousExecution = activeExecutionIDs.get(c);
    cMarker = "OWNERSHIP_C_CONTINUE";
    await start(cMarker, c);
    await bounded("a real new C execution reconciles its retained tabs", controlledWaiter(cMarker).promise);
    check("C resumes with a fresh core execution identity", Boolean(activeExecutionIDs.get(c)) && activeExecutionIDs.get(c) !== previousExecution);
    // Listing tabs does not acquire UI control. The first real Go observation
    // must establish this run's activity lease before direct CDP race probes.
    await controlledTool(cMarker, { action: "observe", tab_id: cTab });
  }
  const observation = await request(c, "browser/cdp", { tab_id: cTab, method: "observe", params: {} }) as { result: { nodes: { node_id: number; name: string }[] } };
  const target = observation.result.nodes.find(node => node.name === "Target");
  assert(target, "Actual Chromium DOM observation includes the target");
  host.reportBounds(workdir, cTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  const gate = { entered: deferred(), resume: deferred() };
  geometryGate = gate;
  const pending = request(c, "browser/cdp", { tab_id: cTab, method: "click", params: { node_id: target.node_id } }).then(() => "delivered", error => String(error));
  await bounded("real geometry response barrier", gate.entered.promise);
  revocations.set(c, deferred());
  const activity = activityByThread.get(c)!;
  await pool.request("activity/takeover", controlParams(c));
  await bounded("desktop receives takeover", revocations.get(c)!.promise);
  gate.resume.resolve();
  const interrupted = await pending;
  check("takeover cancels input awaiting geometry", interrupted !== "delivered", interrupted);
  check("revoked click never reaches the page", await cView.webContents.executeJavaScript("window.clicks") === 0);
  await awaitCTakeover("explicit takeover");
  host.reportBounds(workdir, cTab, main as unknown as BrowserHostWindowHandle, null, 1);
  await cView.webContents.executeJavaScript("document.querySelector('#field').focus()");
  const staleType = await request(c, "browser/cdp", { tab_id: cTab, method: "type", params: { text: "stale" } }).then(() => "delivered", error => String(error));
  check("hidden input remains revoked", staleType !== "delivered" && await cView.webContents.executeJavaScript("document.querySelector('#field').value") === "", staleType);
  await pool.request("activity/release", controlParams(c));
  const oldReleasedInput = await request(c, "browser/cdp", { tab_id: cTab, method: "type", params: { text: "old-release" } }).then(() => "delivered", error => String(error));
  check("explicit release cannot revive an ended execution", oldReleasedInput !== "delivered" && await cView.webContents.executeJavaScript("document.querySelector('#field').value") === "", oldReleasedInput);
  await resumeC();
  await request(c, "browser/cdp", { tab_id: cTab, method: "type", params: { text: "resumed" } });
  check("explicit release and a fresh execution renew input authority", await cView.webContents.executeJavaScript("document.querySelector('#field').value") === "resumed");
  const foreignThread = await start("OWNERSHIP_FOREIGN");
  await bounded("a fresh foreign execution is active", controlledWaiter("OWNERSHIP_FOREIGN").promise);
  const cross = await request(foreignThread, "browser/cdp", { tab_id: cTab, method: "type", params: { text: "sibling" } }).then(() => "delivered", error => String(error));
  check("a sibling cannot address a known foreign tab ID", cross !== "delivered", cross);
  const collision = await request(foreignThread, "browser/open_tab", { tab_id: cTab, initial_url: `${baseURL}/foreign` }).then(() => "delivered", error => String(error));
  check("a sibling cannot reopen another thread's tab ID", collision !== "delivered" && cView.webContents.getURL() === `${baseURL}/OWNERSHIP_C`, collision);
  await finishControlled("OWNERSHIP_FOREIGN", foreignThread);
  // Delay a real older takeover/release pair, then generate fresh native page
  // input. Only the response to that input's own takeover can clear its latch.
  const localTab = "native-input-page";
  await host.runCommand(workdir, localTab, "navigate", `${baseURL}/local-input`, c);
  const localView = await readTab(localTab);
  assert(localView, "A second task-owned tab is available for native input");
  host.reportBounds(workdir, localTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  main.showInactive();
  const localInput = deferred();
  let localGeneration: number | undefined;
  host.setRendererSink({
    surface() {}, adopted() {}, presented() {},
    userInput(payload) {
      if (payload.threadID === c) { localGeneration = payload.inputGeneration; localInput.resolve(); }
    },
  });
  heldControlThread = c;
  await pool.request("activity/takeover", controlParams(c));
  await pool.request("activity/release", controlParams(c));
  await awaitCTakeover("queued older takeover");
  heldControlThread = undefined;
  const delayedControls = heldControls.splice(0);
  await resumeC();
  localView.webContents.sendInputEvent({ type: "mouseDown", x: 500, y: 400, button: "left", clickCount: 1 });
  localView.webContents.sendInputEvent({ type: "mouseUp", x: 500, y: 400, button: "left", clickCount: 1 });
  await bounded("native local input reaches browser host", localInput.promise);
  assert(localGeneration !== undefined, "Native input carries a takeover generation");
  for (const held of delayedControls) host.updateActivity(held.activity, held.method);
  const queuedGrant = await request(c, "browser/cdp", { tab_id: localTab, method: "type", params: { text: "old-grant" } }).then(() => "delivered", error => String(error));
  check("queued old takeover and grant cannot override newer native input", queuedGrant !== "delivered", queuedGrant);
  const acknowledged = await pool.request<{ activity: ActivitySession }>("activity/takeover", controlParams(c));
  host.acknowledgeLocalTakeover(acknowledged.activity, localGeneration);
  await pool.request("activity/release", controlParams(c));
  await awaitCTakeover("acknowledged native takeover");
  await resumeC();
  await localView.webContents.executeJavaScript("document.querySelector('#field').value='';document.querySelector('#field').focus()");
  await request(c, "browser/cdp", { tab_id: localTab, method: "type", params: { text: "local-resumed" } });
  check("matching local takeover acknowledgment permits a fresh execution grant", await localView.webContents.executeJavaScript("document.querySelector('#field').value") === "local-resumed");

  await request(c, "browser/close_tab", { tab_id: localTab });

  // Hold an actual model-generated Go browser call, interrupt its turn, and
  // wait for its matching cancellation notification before releasing geometry.
  const dGate = { entered: deferred(), resume: deferred() };
  geometryGate = dGate;
  const d = await start("OWNERSHIP_D");
  cancellations.set(d, deferred());
  await bounded("D navigates before its next model action", dWaiting.promise);
  const dTab = String(opened("OWNERSHIP_D")?.tab_id ?? "");
  const dView = await readTab(dTab);
  assert(dView, "D's live page exists");
  const dContents = dView.webContents;
  const dContentsID = dContents.id;
  // This case tests cancellation of a visible page's real Go command. Mount
  // the page before observe requests its preview, so Chromium has a surface.
  host.reportBounds(workdir, dTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  await dView.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  respond(heldD!, { action: "observe", tab_id: dTab });
  await bounded("D's real Go click waits on geometry", Promise.race([
    dGate.entered.promise,
    completed.get(d)!.promise.then(() => { throw new Error("D completed before click geometry; inspect its tool results and provider requests"); }),
  ]));
  const dCall = calls.find(call => call.method === "browser/cdp" && call.params.thread_id === d && call.params.method === "click");
  assert(dCall?.params.request_id, "Real Go click carries cancellation identity");
  await pool.request("turn/interrupt", { thread_id: d });
  await bounded("Go cancels its pending browser request", cancellations.get(d)!.promise);
  dGate.resume.resolve();
  await bounded("Cancelled host operation finishes", hostCompletions.get(dCall.id)!.promise);
  check("turn interruption cancels a real pending Go browser call", !nativeInputCommands.some(command => command.webContentsID === dContentsID) && !clickRequests.includes("/OWNERSHIP_D"));
  await bounded("D interruption reaches authoritative cleanup", completed.get(d)!.promise);
  check("D terminates specifically as interrupted", terminalEvents.get(d)?.status === "interrupted", JSON.stringify(terminalEvents.get(d)));
  check("interrupted turn closes its temporary page", host.tabSurfaceMeta(workdir, dTab) === undefined && dContents.isDestroyed());
  const cancellation = events.find(event => {
    const wire = event as ServerEvent;
    return wire.kind === "notification" && wire.message.method === "browser/request_cancelled" &&
      (wire.message.params as Record<string, unknown>).request_id === dCall.params.request_id;
  });
  check("cancellation targets the original request identity", Boolean(cancellation));

  // A main-frame navigation invalidates geometry even if it returns to the
  // same URL. This directly exercises the production host's reverse RPC path.
  const navObserve = await request(c, "browser/cdp", { tab_id: cTab, method: "observe", params: {} }) as { result: { nodes: { node_id: number; name: string }[] } };
  const navTarget = navObserve.result.nodes.find(node => node.name === "Target")!;
  const navGate = { entered: deferred(), resume: deferred() };
  geometryGate = navGate;
  const oldPageInput = request(c, "browser/cdp", { tab_id: cTab, method: "click", params: { node_id: navTarget.node_id } }).then(() => "delivered", error => String(error));
  await bounded("C geometry before same-URL navigation", navGate.entered.promise);
  await cView.webContents.loadURL(`${baseURL}/intermediate`);
  await cView.webContents.loadURL(`${baseURL}/OWNERSHIP_C`);
  navGate.resume.resolve();
  const navigationResult = await oldPageInput;
  check("same-URL return rejects old-page input", navigationResult !== "delivered" && await cView.webContents.executeJavaScript("window.clicks") === 0, navigationResult);

  host.reportBounds(workdir, cTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  main.showInactive();
  await cView.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  writeFileSync(join(output, "page.png"), (await cView.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
  const stoppedTurnID = activeTurnIDs.get(c);
  const stoppedExecutionID = activeExecutionIDs.get(c);
  const commandsBeforeStop = nativeInputCommands.length;
  const stopObserve = await request(c, "browser/cdp", { tab_id: cTab, method: "observe", params: {} }) as { result: { nodes: { node_id: number; name: string }[] } };
  const stopTarget = stopObserve.result.nodes.find(node => node.name === "Target")!;
  const stopGate = { entered: deferred(), resume: deferred() };
  geometryGate = stopGate;
  const stoppedInput = request(c, "browser/cdp", { tab_id: cTab, method: "click", params: { node_id: stopTarget.node_id } }).then(() => "delivered", error => String(error));
  await bounded("C geometry before stop", stopGate.entered.promise);
  await pool.request("activity/stop", controlParams(c));
  stopGate.resume.resolve();
  const stopResult = await stoppedInput;
  check("activity stop cancels pending input", stopResult !== "delivered" && !nativeInputCommands.slice(commandsBeforeStop).some(command => command.webContentsID === cContentsID), stopResult);

  await awaitCTakeover("activity stop");
  const stoppedRelease = await pool.request("activity/release", controlParams(c))
    .then(() => "released", error => String(error));
  check("release alone cannot revive a stopped activity", stoppedRelease !== "released", stoppedRelease);
  const staleStoppedInput = await request(c, "browser/cdp", {
    tab_id: cTab, method: "click", params: { x: 140, y: 120 },
    turn_id: stoppedTurnID, execution_id: stoppedExecutionID,
  }).then(() => "delivered", error => String(error));
  check("a stopped execution cannot issue later input", staleStoppedInput !== "delivered", staleStoppedInput);

  await resumeC();
  // These are real Go tool calls, not direct host requests. A fresh explicit
  // turn must cross the registry's stopped tombstone with new authority.
  await controlledTool(cMarker, { action: "observe", tab_id: cTab });
  const freshActivity = activityByThread.get(c)!;
  check("a new user run reacquires activity authority after stop", freshActivity.controller === "agent" && freshActivity.state !== "stopped", JSON.stringify(freshActivity));
  const staleControl = await pool.request("activity/stop", { ...controlParams(c), execution_id: stoppedExecutionID })
    .then(() => "stopped", error => String(error));
  check("a stale preview control cannot stop the new execution", staleControl !== "stopped" && activityByThread.get(c)?.controller === "agent", staleControl);
  await controlledTool(cMarker, { action: "click", tab_id: cTab, x: 140, y: 120 });
  check("a new user run performs real page input after stop", await cView.webContents.executeJavaScript("window.clicks") === 1);
  const oldEpochAfterResume = await request(c, "browser/cdp", {
    tab_id: cTab, method: "click", params: { x: 140, y: 120 },
    turn_id: stoppedTurnID, execution_id: stoppedExecutionID,
  }).then(() => "delivered", error => String(error));
  check("fresh authority never revives the old execution epoch", oldEpochAfterResume !== "delivered" && await cView.webContents.executeJavaScript("window.clicks") === 1, oldEpochAfterResume);
  await finishControlled(cMarker, c);
  const lateCompletedInput = await request(c, "browser/cdp", { tab_id: cTab, method: "click", params: { x: 140, y: 120 } })
    .then(() => "delivered", error => String(error));
  check("completion revokes the fresh execution too", lateCompletedInput !== "delivered", lateCompletedInput);
  // Borrow real ribbon/plugin native views through the same Go tool and
  // reverse-RPC route. No external accounts or duplicate navigation are used.
  const websiteReveals: string[] = [];
  const websiteDownloads = new WebWorkspaceDownloads(() => undefined);
  const websites = new WebWorkspaceHost(() => undefined, () => undefined, { downloads: websiteDownloads, onReveal: (_owner, id) => websiteReveals.push(id) });
  const browserSession = session.fromPartition(BROWSER_PARTITION);
  let downloadSerial = 0;
  const nextWorkspaceDownload = () => bounded("native workspace download settles", new Promise<string>(resolve => {
    browserSession.prependOnceListener("will-download", (event, item) => {
      // A policy regression must produce evidence, not hang a native save dialog.
      item.setSavePath(join(fixture!, `workspace-download-${++downloadSerial}.txt`));
      // preventDefault can synchronously emit done(cancelled) before the
      // session's remaining download handlers have returned.
      item.once("done", (_event, state) => setImmediate(() => resolve(event.defaultPrevented ? "blocked" : state)));
      setImmediate(() => { if (event.defaultPrevented) resolve("blocked"); });
    });
  }));
  const clickWorkspaceControl = async (name: string) => {
    await controlledTool("OWNERSHIP_WORKSPACE", { action: "observe", tab_id: ribbonTab.tab_id });
    const observation = lastToolText(providerRequests.at(-1) as { messages?: { role: string; content?: unknown }[] });
    const node = new RegExp(`\\[(\\d+)\\][^\\n]*${name}`).exec(observation)?.[1];
    assert(node, observation);
    await controlledTool("OWNERSHIP_WORKSPACE", { action: "click", tab_id: ribbonTab.tab_id, node_id: Number(node) });
  };
  const workspaceSource = websites.browserSource(() => main);
  host.setWorkspaceSource(workspaceSource);
  host.setRendererSink({
    surface() {}, presented() {}, adopted() {},
    userInput(payload) {
      if (!payload.workspace || !payload.activityID || payload.inputGeneration === undefined) return;
      void pool!.requestForWorkdir<{ activity: ActivitySession }>(payload.workdir, "activity/takeover", {
        thread_id: payload.threadID, activity_id: payload.activityID, execution_id: payload.executionID,
      }).then(result => host!.acknowledgeLocalTakeover(result.activity, payload.inputGeneration!));
    },
  });
  installBrowserSessionHandlers(session.fromPartition(BROWSER_PARTITION), host, websites);
  const ribbon = websites.open(main, { id: "acceptance-ribbon", url: `${baseURL}/workspace-ribbon`, tabs: true });
  websites.reportBounds(main, ribbon.id, { x: 0, y: 40, width: 800, height: 550 });
  const plugin = websites.open(main, { id: "plugin:feishu-workspace:page", url: `${baseURL}/workspace-plugin` });
  const otherWindow = new BrowserWindow({ show: false });
  websites.open(otherWindow, { id: "other-window", url: `${baseURL}/workspace-private` });
  const ribbonTab = workspaceSource.list().find(tab => tab.workspace_id === ribbon.id)!;
  const pluginTab = workspaceSource.list().find(tab => tab.workspace_id === plugin.id)!;
  assert(ribbonTab && pluginTab);
  const ribbonContents = (main.contentView.children.find(view => {
    const contents = (view as WebContentsView).webContents;
    return contents && websites.ownsWebContents(contents.id);
  }) as WebContentsView | undefined)?.webContents;
  assert(ribbonContents);
  if (ribbonContents.isLoading()) await bounded("ribbon website loads", new Promise<void>(resolve => ribbonContents.once("did-stop-loading", resolve)));
  const nativeRibbonID = ribbonContents.id;
  await ribbonContents.executeJavaScript("window.workspaceNonce='original-live-document'; document.cookie='workspace_fixture=retained'; undefined");
  websites.setZoom(main, ribbon.id, 1.25);
  const initialListeners = ribbonContents.listenerCount("before-input-event");
  const workspace = await start("OWNERSHIP_WORKSPACE");
  await bounded("workspace discovery through real Go tool", controlledWaiter("OWNERSHIP_WORKSPACE").promise);
  const discoveryText = lastToolText(providerRequests.at(-1) as { messages?: { role: string; content?: unknown }[] });
  check("tabs exposes live ribbon and plugin candidates without private windows", discoveryText.includes(ribbonTab.tab_id) && discoveryText.includes(pluginTab.tab_id) && !discoveryText.includes("workspace-private"), discoveryText);
  check("discovery does not attach debuggers or read page content", !ribbonContents.debugger.isAttached() && !discoveryText.includes("original-live-document"));
  const nativePresentationsBeforeAttach = nativePresentations.length;
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "attach", tab_id: ribbonTab.tab_id });
  check("explicit attach borrows the original ribbon contents", host.ownsWebContents(nativeRibbonID) && host.tabSurfaceMeta(workdir, ribbonTab.tab_id)?.url === `${baseURL}/workspace-ribbon` && ribbonContents.id === nativeRibbonID);
  check("attachment preserves URL, cookies, selection and document state", await ribbonContents.executeJavaScript("window.workspaceNonce==='original-live-document' && document.cookie.includes('workspace_fixture=retained')") === true && websites.open(main, { id: ribbon.id, url: `${baseURL}/workspace-ribbon`, tabs: true }).activeTabId === ribbon.activeTabId);
  check("attachment does not show or focus a native window", nativePresentations.length === nativePresentationsBeforeAttach && websiteReveals.length === 0);
  check("visible borrowed page remains in its website panel", host.isInPanel(workdir, ribbonTab.tab_id) && main.contentView.children.some(view => (view as WebContentsView).webContents?.id === nativeRibbonID));
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "observe", tab_id: ribbonTab.tab_id });
  const workspaceObservation = lastToolText(providerRequests.at(-1) as { messages?: { role: string; content?: unknown }[] });
  const workspaceNode = /\[(\d+)\][^\n]*Target/.exec(workspaceObservation)?.[1];
  assert(workspaceNode, workspaceObservation);
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "click", tab_id: ribbonTab.tab_id, node_id: Number(workspaceNode) });
  check("ordinary Browser Use input changes the same user page", await ribbonContents.executeJavaScript("window.clicks") === 1);
  const workspaceChildReady = deferred();
  popupLoads.set("/workspace-child", workspaceChildReady);
  await clickWorkspaceControl("Open child");
  await bounded("agent-created website child loads", workspaceChildReady.promise);
  const workspaceChildTab = workspaceSource.list().find(tab => tab.url === `${baseURL}/workspace-child`);
  const workspaceChild = webContents.getAllWebContents().find(contents => contents.getURL() === `${baseURL}/workspace-child`);
  assert(workspaceChildTab && workspaceChild);
  check("agent-created website tab remains unadopted and preserves its opener", !workspaceChild.debugger.isAttached() && !host.ownsWebContents(workspaceChild.id) && await workspaceChild.executeJavaScript("opener.workspaceNonce") === "original-live-document");
  const blockedChildDownload = nextWorkspaceDownload();
  await clickWorkspaceControl("Download child");
  const childDownloadState = await blockedChildDownload;
  check("unadopted agent-created child inherits the download restriction", childDownloadState === "cancelled" && websiteDownloads.list(main).length === 0, childDownloadState);
  const childTask = await start("OWNERSHIP_WORKSPACE_CHILD");
  await bounded("independent child activity starts", controlledWaiter("OWNERSHIP_WORKSPACE_CHILD").promise);
  await controlledTool("OWNERSHIP_WORKSPACE_CHILD", { action: "attach", tab_id: workspaceChildTab.tab_id });
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "detach", tab_id: ribbonTab.tab_id });
  const independentChildDownload = nextWorkspaceDownload();
  workspaceChild.downloadURL(`${baseURL}/workspace-download`);
  const independentState = await independentChildDownload;
  check("releasing opener never releases a child's independent lease", independentState === "blocked" && host.ownsWebContents(workspaceChild.id) && websiteDownloads.list(main).length === 0, JSON.stringify({ download: independentState, agentOwned: host.ownsWebContents(workspaceChild.id), downloads: websiteDownloads.list(main).length }));
  await finishControlled("OWNERSHIP_WORKSPACE_CHILD", childTask);
  const userChildDownload = nextWorkspaceDownload();
  workspaceChild.downloadURL(`${baseURL}/workspace-download`);
  const userDownloadState = await userChildDownload;
  check("released popup returns to ordinary user download policy", userDownloadState === "completed" && websiteDownloads.list(main).length === 1 && !workspaceChild.debugger.isAttached(), userDownloadState);
  const detachedRibbon = { destroyed: ribbonContents.isDestroyed(), debuggerAttached: ribbonContents.debugger.isAttached(), inputListeners: ribbonContents.listenerCount("before-input-event"), initialListeners, zoomFactor: ribbonContents.getZoomFactor(), agentOwned: host.ownsWebContents(nativeRibbonID) };
  check("detach keeps native page and zoom while removing debugger and listeners", !detachedRibbon.destroyed && !detachedRibbon.debuggerAttached && detachedRibbon.inputListeners === initialListeners && detachedRibbon.zoomFactor === 1.25 && !detachedRibbon.agentOwned, JSON.stringify(detachedRibbon));
  const viewsBeforeDetachedRead = webContents.getAllWebContents().length;
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "observe", tab_id: ribbonTab.tab_id });
  check("detached workspace read fails without recreating or adopting a page", webContents.getAllWebContents().length === viewsBeforeDetachedRead && !ribbonContents.debugger.isAttached());
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "attach", tab_id: ribbonTab.tab_id });
  const competitor = await pool.request<{ thread: Thread }>("thread/start", { engine: "wuu", provider: "fixture", model: "fixture", permission_mode: "unconfined" });
  host.handleServerEvent({ kind: "notification", workdir, message: { method: "browser/turn_started", params: { workdir, thread_id: competitor.thread.id, turn_id: "foreign", execution_id: "foreign" } } } as ServerEvent);
  const foreignAttach = await request(competitor.thread.id, "browser/open_tab", { tab_id: ribbonTab.tab_id, workspace_tab_id: ribbonTab.tab_id, turn_id: "foreign", execution_id: "foreign" }).then(() => "attached", error => String(error));
  check("another thread cannot attach the same borrowed page", foreignAttach !== "attached", foreignAttach);
  websites.reportBounds(main, ribbon.id, null);
  const previewWindow = new BrowserWindow({ show: false });
  const restoredBounds = host.mountTabOnWindow(workdir, ribbonTab.tab_id, previewWindow as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 400, height: 275 }, 0.5);
  check("PiP mounts the adopted live contents instead of a duplicate", Boolean(restoredBounds) && previewWindow.contentView.children.some(view => (view as WebContentsView).webContents?.id === nativeRibbonID));
  check("PiP Expand targets the original website destination", host.revealWorkspaceTab(workdir, ribbonTab.tab_id) && websiteReveals.at(-1) === ribbon.id);
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "detach", tab_id: ribbonTab.tab_id });
  check("releasing PiP restores native website ownership and geometry", main.contentView.children.some(view => (view as WebContentsView).webContents?.id === nativeRibbonID) && !ribbonContents.debugger.isAttached() && ribbonContents.getZoomFactor() === 1.25);
  previewWindow.destroy();
  websites.reportBounds(main, ribbon.id, null);
  websites.reportBounds(main, plugin.id, { x: 0, y: 40, width: 800, height: 550 });
  const pluginContents = webContents.getAllWebContents().find(contents => contents.getURL() === `${baseURL}/workspace-plugin`);
  assert(pluginContents);
  if (pluginContents.isLoading()) await bounded("plugin website loads", new Promise<void>(resolve => pluginContents.once("did-stop-loading", resolve)));
  const nativePluginID = pluginContents.id;
  await pluginContents.executeJavaScript("window.workspaceNonce='original-plugin-document'; undefined");
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "attach", tab_id: pluginTab.tab_id });
  check("plugin WebPage attaches through the same browser mechanism", host.tabSurfaceMeta(workdir, pluginTab.tab_id)?.url === `${baseURL}/workspace-plugin` && host.isInPanel(workdir, pluginTab.tab_id));
  // The renderer retention journey checks the Chat click itself. Its native
  // contract is a null bounds update, never page destruction or navigation.
  websites.reportBounds(main, plugin.id, null);
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "observe", tab_id: pluginTab.tab_id });
  const pluginObservation = lastToolText(providerRequests.at(-1) as { messages?: { role: string; content?: unknown }[] });
  const pluginNode = /\[(\d+)\][^\n]*Target/.exec(pluginObservation)?.[1];
  assert(pluginNode, pluginObservation);
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "click", tab_id: pluginTab.tab_id, node_id: Number(pluginNode) });
  check("Browser Use continues on the same hidden plugin document", !host.isInPanel(workdir, pluginTab.tab_id) && pluginContents.id === nativePluginID && await pluginContents.executeJavaScript("window.clicks===1 && window.workspaceNonce==='original-plugin-document'") === true);
  const pluginPreview = new BrowserWindow({ show: false });
  const pluginPreviewBounds = host.mountTabOnWindow(workdir, pluginTab.tab_id, pluginPreview as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 400, height: 275 }, 0.5);
  check("plugin PiP uses the original live page", Boolean(pluginPreviewBounds) && pluginPreview.contentView.children.some(view => (view as WebContentsView).webContents?.id === nativePluginID));
  check("plugin PiP Expand identifies its original retained view", host.revealWorkspaceTab(workdir, pluginTab.tab_id) && websiteReveals.at(-1) === plugin.id);
  websites.reportBounds(main, plugin.id, { x: 0, y: 40, width: 800, height: 550 });
  check("revealing the plugin restores its existing contents from PiP", host.isInPanel(workdir, pluginTab.tab_id) && main.contentView.children.some(view => (view as WebContentsView).webContents?.id === nativePluginID) && pluginContents.id === nativePluginID);
  writeFileSync(join(output, "adopted-plugin-page.png"), (await pluginContents.capturePage(undefined, { stayHidden: true })).toPNG());
  pluginPreview.destroy();
  await finishControlled("OWNERSHIP_WORKSPACE", workspace);
  check("turn completion releases plugin binding and preserves plugin page", !host.tabSurfaceMeta(workdir, pluginTab.tab_id) && workspaceSource.list().some(tab => tab.tab_id === pluginTab.tab_id));

  const takeoverWorkspace = await start("OWNERSHIP_WORKSPACE");
  await bounded("workspace takeover execution", controlledWaiter("OWNERSHIP_WORKSPACE").promise);
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "attach", tab_id: ribbonTab.tab_id });
  const readForTakeover = await request(takeoverWorkspace, "browser/cdp", { tab_id: ribbonTab.tab_id, method: "observe", params: {} }) as { result: { nodes: { node_id: number; name: string }[] } };
  const takeoverNode = readForTakeover.result.nodes.find(node => node.name === "Target")!;
  const workspaceGate = { entered: deferred(), resume: deferred() };
  const sendWorkspace = ribbonContents.debugger.sendCommand.bind(ribbonContents.debugger);
  ribbonContents.debugger.sendCommand = async (method, params, sessionID) => {
    const result = await sendWorkspace(method, params, sessionID);
    if (method === "DOM.getBoxModel") { workspaceGate.entered.resolve(); await workspaceGate.resume.promise; }
    return result;
  };
  const lateWorkspaceInput = request(takeoverWorkspace, "browser/cdp", { tab_id: ribbonTab.tab_id, method: "click", params: { node_id: takeoverNode.node_id } }).then(() => "delivered", error => String(error));
  await bounded("workspace input awaits geometry", workspaceGate.entered.promise);
  websites.command(main, ribbon.id, "takeOver");
  workspaceGate.resume.resolve();
  const workspaceInterrupted = await lateWorkspaceInput;
  ribbonContents.debugger.sendCommand = sendWorkspace;
  check("native website takeover fences pending browser input immediately", workspaceInterrupted !== "delivered" && await ribbonContents.executeJavaScript("window.clicks") === 1 && !ribbonContents.debugger.isAttached(), workspaceInterrupted);
  await bounded("native workspace takeover interrupts the owning turn", completed.get(takeoverWorkspace)!.promise);
  check("native takeover reaches the real core activity", terminalEvents.get(takeoverWorkspace)?.status === "interrupted");
  controlledResponses.get("OWNERSHIP_WORKSPACE")?.end();
  controlledResponses.delete("OWNERSHIP_WORKSPACE");

  const stoppedWorkspace = await start("OWNERSHIP_WORKSPACE");
  await bounded("workspace stop execution", controlledWaiter("OWNERSHIP_WORKSPACE").promise);
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "attach", tab_id: ribbonTab.tab_id });
  await pool.request("activity/stop", controlParams(stoppedWorkspace));
  await bounded("workspace stop reaches terminal", completed.get(stoppedWorkspace)!.promise);
  check("Stop returns the original live page and detaches automation", !ribbonContents.isDestroyed() && !ribbonContents.debugger.isAttached() && !host.tabSurfaceMeta(workdir, ribbonTab.tab_id));
  controlledResponses.get("OWNERSHIP_WORKSPACE")?.end();
  controlledResponses.delete("OWNERSHIP_WORKSPACE");

  const unloadedWorkspace = await start("OWNERSHIP_WORKSPACE");
  await bounded("workspace plugin unload execution", controlledWaiter("OWNERSHIP_WORKSPACE").promise);
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "attach", tab_id: pluginTab.tab_id });
  websites.close(main, plugin.id);
  check("plugin page unload invalidates the borrowed binding", !host.tabSurfaceMeta(workdir, pluginTab.tab_id) && !workspaceSource.list().some(tab => tab.tab_id === pluginTab.tab_id));
  await bounded("plugin unload interrupts its owning turn", completed.get(unloadedWorkspace)!.promise);
  controlledResponses.get("OWNERSHIP_WORKSPACE")?.end();
  controlledResponses.delete("OWNERSHIP_WORKSPACE");

  const teardownWorkspace = await start("OWNERSHIP_WORKSPACE");
  await bounded("workspace teardown execution", controlledWaiter("OWNERSHIP_WORKSPACE").promise);
  await controlledTool("OWNERSHIP_WORKSPACE", { action: "attach", tab_id: ribbonTab.tab_id });
  host.onClientTorndown(workdir);
  check("core teardown releases borrowed pages without closing user tabs", !ribbonContents.isDestroyed() && !ribbonContents.debugger.isAttached() && !host.ownsWebContents(nativeRibbonID));
  await finishControlled("OWNERSHIP_WORKSPACE", teardownWorkspace);
  websites.destroyAll();
  otherWindow.destroy();

  const disposal = await start("OWNERSHIP_DISPOSE");
  await bounded("disposal turn opens a live page", controlledWaiter("OWNERSHIP_DISPOSE").promise);
  const disposalTab = openedForThread(disposal)[0];
  const disposalView = await readTab(disposalTab);
  assert(disposalView);
  host.reportBounds(workdir, disposalTab, main as unknown as BrowserHostWindowHandle, { x: 0, y: 0, width: 800, height: 600 }, 1, true);
  await disposalView.webContents.executeJavaScript("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  const disposeObserve = await request(disposal, "browser/cdp", { tab_id: disposalTab, method: "observe", params: {} }) as { result: { nodes: { node_id: number; name: string }[] } };
  const disposeTarget = disposeObserve.result.nodes.find(node => node.name === "Target")!;
  const disposeGate = { entered: deferred(), resume: deferred() };
  geometryGate = disposeGate;
  const disposedInput = request(disposal, "browser/cdp", { tab_id: disposalTab, method: "click", params: { node_id: disposeTarget.node_id } }).then(() => "delivered", error => String(error));
  await bounded("disposal turn geometry before host shutdown", disposeGate.entered.promise);
  host.destroyAll();
  disposeGate.resume.resolve();
  const disposeResult = await disposedInput;
  check("disposal invalidates input before closing views", disposeResult !== "delivered" && host.tabSurfaceMeta(workdir, disposalTab) === undefined, disposeResult);
  await finishControlled("OWNERSHIP_DISPOSE", disposal);
  writeFileSync(join(output, "results.json"), JSON.stringify({ checks, threads: { hidden, captureCancelled, popup, sibling, lifecycle, retained, foreignThread, a, b, c, d, disposal }, tabs: { hiddenTab, cancelledCaptureTab, popupTab, lifecycleTab, freshTab, retainedOpenerTab, handoffTab, retainedAgainTemporary, deliverableTab, persistentTab, finalTemporaryTab, aTab, bTab, cTab, dTab, disposalTab }, calls, replies, providerRequests, popupRequests, popupAdoptions, selfCloseErrors, selfCloseNotifications, clickRequests, nativeInputCommands, events }, null, 2));
  writeCaptureDiagnostics();
  await pool.shutdown();
  host.destroyAll();
  main.destroy();
  server.close();
  assert.equal(failures.length, 0, failures.join("\n"));
  console.log(`PASS: browser task ownership and takeover; evidence ${output}`);
  app.exit(0);
}).catch(async error => {
  writeCaptureDiagnostics();
  writeFileSync(join(output, "failure.json"), JSON.stringify({ error: String(error), checks, calls, replies, providerRequests, popupRequests, popupAdoptions, selfCloseErrors, selfCloseNotifications, clickRequests, nativeInputCommands, events }, null, 2));
  console.error(error);
  await pool?.shutdown().catch(() => undefined);
  host?.destroyAll();
  server.close();
  app.exit(1);
});
