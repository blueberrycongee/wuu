const withDefaultShell = require("./default-shell-e2e.cjs");
const { contextBridge, ipcRenderer } = require("electron");

// Only the transport is synthetic. The shipped React renderer, Selection/Range,
// composer state and argument serialization run unchanged in Chromium.
const cwd = process.env.WUU_SELECTION_E2E_CWD || process.cwd();
const now = new Date().toISOString();
const project = { id: "response-selection-workspace", name: "Response selection workspace", path: cwd, created_at: now, updated_at: now };
const answer = "Native drag selection starts here.\n\nRepeated 😀 café 中文 target. Middle separator. Repeated 😀 café 中文 target.\n\nLast paragraph stays visible.";
function thread(id) {
  const live = id === "selection-main" && process.env.WUU_SELECTION_E2E_STREAMING === "true";
  return {
    id, preview: id === "selection-main" ? "Selection main fixture" : "Selection other fixture",
    cwd, workspace_id: project.id, workspace_kind: "project", model_provider: "e2e", model: "mock-selection", status: live ? "in_progress" : "idle", created_at: now, updated_at: now,
    turns: [{ id: `${id}-turn`, terminal: !live, status: live ? "in_progress" : "completed", items_view: "full", started_at: now, ...(!live ? { completed_at: now } : {}),
      items: [
        { id: `${id}-user`, type: "user_message", status: "completed", text: "Select part of the answer.", ...(id === "selection-main" ? { related_session_id: "selection-other", input_text: "Related selection fixture" } : {}) },
        { id: `${id}-answer`, type: "agent_message", status: live ? "in_progress" : "completed", text: answer },
      ] }],
  };
}
const threads = [thread("selection-main"), thread("selection-other")];
let settings = { git_attribution_enabled: false, ptc: { enabled: false } };
const listeners = new Set();
ipcRenderer.on("selection:server-event", (_event, event) => {
  for (const listener of listeners) listener(event);
});
const dictationListeners = new Set();
function emitDictation(event) {
  for (const listener of dictationListeners) listener(event);
}
const projectList = () => ({ projects: [project], active_context: { kind: "project", project_id: project.id, cwd } });
function record(method, args) {
  ipcRenderer.send("selection:bridge-call", { method, args });
}
function acceptUserMessage(threadID, turn, sourceID, text, contentParts) {
  const item = { id: `submitted-user-${sourceID}`, source_id: sourceID, type: "user_message", status: "completed", text, content_parts: contentParts };
  turn.items.push(item);
  for (const listener of listeners) listener({ kind: "notification", workdir: cwd,
    message: { method: "item/completed", params: { thread_id: threadID, turn_id: turn.id, item } } });
}
contextBridge.exposeInMainWorld("wuu", withDefaultShell({
  dictation: {
    start: async sessionId => emitDictation({ sessionId, type: "state", state: "listening" }),
    stop: async sessionId => emitDictation({ sessionId, type: "result", text: "Dictated comment", is_final: true }),
    cancel: async sessionId => emitDictation({ sessionId, type: "cancelled" }),
    onEvent: listener => { dictationListeners.add(listener); return () => dictationListeners.delete(listener); },
  },
  initialize: async () => ({ protocol_version: "e2e", general_settings: settings, provider: "e2e", model: "mock-selection", workspace_root: cwd, providers: [{ name: "e2e", type: "mock", model: "mock-selection", connection_locked: true, api_key_configured: true }] }),
  listProjects: async () => projectList(), selectProject: async () => projectList(),
  updateGeneralSettings: async value => ({ general_settings: settings = { ...settings, ...value } }),
  getSessionOrganization: async () => ({ organization: { folders: [] } }),
  getBuildInfo: async () => ({ desktop: { version: "selection-e2e", date: now } }),
  listThreads: async () => ({ threads }), listAllThreads: async () => ({ threads }), listArchivedThreads: async () => ({ threads: [] }),
  startThread: async () => ({ thread: threads[0] }),
  resumeThread: async id => ({ thread: threads.find(value => value.id === id) || threads[0] }),
  listEngines: async () => ({ engines: [] }),
  loadCodexModels: async provider => ({ provider, models: [{ id: "mock-selection", name: "mock-selection" }] }),
  gitStatus: async () => ({ is_repo: false, branches: [], dirty_count: 0 }),
  listGitChanges: async () => ({ is_repo: false, root: cwd, files: [] }),
  listWorkspaceFiles: async () => ({ root: cwd, paths: [], truncated: false }),
  listWorkspaceDirectory: async () => ({ root: cwd, path: "", entries: [], truncated: false }),
  listMCPServers: async () => ({ servers: [] }),
  startTurn: async (...args) => {
    record("startTurn", args);
    return { turn: { id: `submitted-${args[8]}`, terminal: true, status: "completed", items_view: "full", started_at: now, completed_at: now,
      items: [{ id: `submitted-user-${args[8]}`, source_id: args[8], type: "user_message", status: "completed", text: args[1], content_parts: args[6] }] } };
  },
  queueTurn: async (...args) => {
    record("queueTurn", args);
    const turn = { id: `submitted-${args[3]}`, status: "in_progress", items_view: "full", items: [] };
    threads.find(value => value.id === args[0]).turns.push(turn);
    for (const listener of listeners) listener({ kind: "notification", workdir: cwd,
      message: { method: "turn/started", params: { thread_id: args[0], turn } } });
    acceptUserMessage(args[0], turn, args[3], args[1], args[7]);
    return { queued: { id: args[3], thread_id: args[0] } };
  },
  steerTurn: async (...args) => {
    record("steerTurn", args);
    const turn = threads.find(value => value.id === args[0]).turns.find(value => value.id === args[1]);
    // Mirror the server's steering settlement: accepting new input completes
    // the in-flight agent message as a visible steered fragment before the
    // steering user message lands after it.
    const active = [...turn.items].reverse().find(item => item.type === "agent_message" && item.status === "in_progress");
    if (active) {
      active.status = "completed";
      active.cause = "steered_stream_fragment";
      for (const listener of listeners) listener({ kind: "notification", workdir: cwd,
        message: { method: "item/completed", params: { thread_id: args[0], turn_id: turn.id, item: { ...active } } } });
    }
    acceptUserMessage(args[0], turn, args[4], args[2], args[7]);
    return { steer: { id: args[4], thread_id: args[0] } };
  },
  interruptTurn: async () => ({ ok: true }),
  onServerEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  onWindowResizeState: () => () => undefined,
}));
