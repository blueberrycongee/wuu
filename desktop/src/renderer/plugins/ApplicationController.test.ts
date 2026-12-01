import { readThreadReadState } from "../ThreadReadState";
import { PluginLifecycleCancellationError } from "../../shared/PluginLifecycle";
import { scopeApplicationOnboarding } from "../../../../packages/plugin-sdk/src/ui";
import { resetWorkspaceBrowserNavigationForTests } from "../WorkspaceBrowserNavigation";
import { describe, expect, it, vi } from "vitest";
import * as RuntimeLoader from "../RuntimeLoadState";
import { ApplicationController } from "./ApplicationController.test-support";
import { streamTextKey, streamTextStore } from "../StreamText";
import { initialState, createThreadSessionTab, type AppState } from "../AppState";
import type { CodexPetCommand, Thread, WuuDesktopApi } from "../../shared/protocol";

const submissionInitialized = { provider: "fixture", model: "fixture", providers: [{ name: "fixture", type: "openai", model: "fixture", api_key_configured: true }] } as AppState["initialized"];
async function settleSubmission(controller: ApplicationController, result: Awaited<ReturnType<ApplicationController["invoke"]>>) {
  const operationID = (result as { operationID?: string }).operationID;
  expect(operationID).toBeTruthy();
  await vi.waitFor(() => expect(controller.getSnapshot().submission.operations.find(operation => operation.operationID === operationID)?.phase).toMatch(/completed|failed|cancelled/));
  return controller.getSnapshot().submission.operations.find(operation => operation.operationID === operationID)!;
}

// Public failure cases: two shells observe one state, navigation completions
// cannot cross generation disposal, and failed submissions retain the draft.
describe("shared application state", () => {
  it("opens Settings on General and retains the last selected page", async () => {
    const controller = new ApplicationController();
    await controller.invoke("settings.open", {});
    expect(controller.getSnapshot().settings).toMatchObject({ open: true, activePageId: "general" });
    await controller.invoke("settings.open", { pageId: "providers" });
    await controller.invoke("settings.close", {});
    await controller.invoke("settings.open", {});
    expect(controller.getSnapshot().settings).toMatchObject({ open: true, activePageId: "providers" });
  });
  it.each(["conversations", "catalog"] as const)("leaves settings when navigating to %s without changing the draft", async section => {
    const controller = new ApplicationController();
    await controller.invoke("composer.set-draft", { text: "keep this draft" });
    await controller.invoke("settings.open", { pageId: "providers" });
    const snapshots: boolean[] = [];
    const off = controller.subscribe(() => snapshots.push(controller.getSnapshot().settings.open));
    try {
      await controller.invoke("navigation.show-section", { section });
      expect(controller.getSnapshot().navigation.section).toBe(section);
      expect(controller.getSnapshot().settings).toMatchObject({ open: false, activePageId: "providers" });
      expect(controller.getSnapshot().composer.draftText).toBe("keep this draft");
      expect(snapshots).toEqual([false]);
    } finally { off(); }
  });
  it("keeps side chats local to the preview and retains their first draft when fork fails", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const thread: Thread = { id: "main", cwd: context.cwd, preview: "", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle", turns: [] };
    const child: Thread = { ...thread, id: "child", parent_id: thread.id, placement: "side" };
    const forkThread = vi.fn().mockRejectedValueOnce(new Error("fork failed")).mockResolvedValue({ thread: child });
    const startTurn = vi.fn().mockResolvedValue({ turn: { id: "turn", items: [], status: "in_progress" } });
    window.wuu = { forkThread, startTurn, deleteThread: vi.fn().mockResolvedValue({}), resumeThread: vi.fn().mockResolvedValue({ thread: child }) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread, threads: [thread],
      initialized: submissionInitialized, activeSessionTabID: "thread:main", sessionTabs: [createThreadSessionTab(thread, context)] });
    const { tabId } = await controller.invoke("side.open", { parentThreadId: thread.id });
    expect(forkThread).not.toHaveBeenCalled();
    await controller.invoke("composer.set-draft", { ownerTabId: tabId, text: "side question" });
    expect((await settleSubmission(controller, await controller.invoke("composer.submit", { ownerTabId: tabId }))).phase).toBe("failed");
    expect(controller.getSnapshot().drafts.sideChats?.[tabId]?.text).toBe("side question");
    expect((await settleSubmission(controller, await controller.invoke("composer.submit", { ownerTabId: tabId }))).phase).toBe("completed");
    expect(forkThread).toHaveBeenLastCalledWith("main", undefined, undefined, undefined, undefined, { placement: "side", anchor: "latest_completed" });
    expect(startTurn).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().tabs.primaryThreadId).toBe("main");
    expect(controller.getSnapshot().previewWorkspace.tabs).toContainEqual(expect.objectContaining({ id: tabId, kind: "side-chat", threadID: "child" }));
    await controller.invoke("preview.close-tab", { tabId });
    expect(controller.getSnapshot().conversationWorkspace.threads.some(row => row.id === child.id)).toBe(false);
    await controller.invoke("side.open", { parentThreadId: thread.id, threadId: child.id });
    expect(forkThread).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().previewWorkspace.tabs).toContainEqual(expect.objectContaining({ threadID: "child" }));
    await controller.invoke("side.delete", { threadId: child.id });
    expect(controller.getSnapshot().conversationWorkspace.threads.some(row => row.id === child.id)).toBe(false);
    expect(controller.getSnapshot().drafts.sideChats?.["thread:child"]).toBeUndefined();
  });

  it("persists a side reply as viewed only when its active parent's selected tab becomes visible", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const thread: Thread = { id: "reads-parent", cwd: context.cwd, preview: "", model_provider: "fixture", model: "fixture",
      created_at: "", updated_at: "", status: "idle", turns: [], side_chats: [{
        id: "reads-side", title: "", status: "idle", updated_at: "", answer_ready: false, latest_completed_turn_id: "reply",
      }] };
    const child: Thread = { ...thread, id: "reads-side", placement: "side", parent_id: thread.id, latest_completed_turn_id: "reply" };
    window.wuu = { resumeThread: vi.fn().mockResolvedValue({ thread: child }) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread, threads: [thread],
      activeSessionTabID: "thread:reads-parent", sessionTabs: [createThreadSessionTab(thread, context)] });
    const tab = await controller.invoke("side.open", { parentThreadId: thread.id, threadId: child.id });
    await controller.invoke("preview.show-conversation", {});
    await controller.invoke("preview.set-visibility", { open: true });
    await controller.invoke("navigation.mark-viewed", { threadIds: [thread.id] });
    expect(controller.getState().lastViewedTurnByThreadID[child.id]).toBeUndefined();
    await controller.invoke("preview.new-tab", {});
    expect(controller.getState().lastViewedTurnByThreadID[child.id]).toBeUndefined();
    await controller.invoke("preview.focus-tab", tab);
    expect(controller.getState().lastViewedTurnByThreadID[child.id]).toBe("reply");
    expect(readThreadReadState()[child.id]).toBe("reply");
  });

  it("overlays an authoritative global refresh on a loaded parent's navigation row", async () => {
    const parent: Thread = { id: "catalog-parent", cwd: "/fixture", preview: "", model_provider: "", model: "",
      status: "idle", created_at: "", updated_at: "", turns: [], side_chats: [{
        id: "gone", title: "", status: "idle", updated_at: "", answer_ready: false,
      }] };
    window.wuu = { listAllThreads: async () => ({ threads: [{ ...parent, side_chats: [] }] }),
      getSessionOrganization: async () => ({ organization: {} }) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, thread: parent, threads: [parent] });
    await controller.invoke("navigation.refresh", {});
    expect(controller.getSnapshot().navigationWorkspace.threads[0].side_chats).toEqual([]);
    expect(controller.getState().thread?.side_chats).toEqual([]);
  });

  it("closes a bound side tab removed during disconnection while preserving an unsent side draft", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const parent: Thread = { id: "restore-parent", cwd: context.cwd, preview: "", model_provider: "fixture", model: "fixture",
      created_at: "", updated_at: "", status: "idle", turns: [], side_chats: [{
        id: "removed-side", title: "", status: "idle", updated_at: "", answer_ready: false,
      }] };
    const child: Thread = { ...parent, id: "removed-side", placement: "side", parent_id: parent.id };
    const freshParent = { ...parent, side_chats: [] };
    window.wuu = { listProjects: async () => ({ projects: [], active_context: context }), initialize: async () => submissionInitialized,
      listAllThreads: async () => ({ threads: [freshParent] }), listArchivedThreads: async () => ({ threads: [] }),
      resumeThread: async (id: string) => ({ thread: id === parent.id ? freshParent : child }) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread: parent, threads: [parent],
      activeSessionTabID: "thread:restore-parent", sessionTabs: [createThreadSessionTab(parent, context)] });
    const removed = await controller.invoke("side.open", { parentThreadId: parent.id, threadId: child.id });
    const draft = await controller.invoke("side.open", { parentThreadId: parent.id });
    await controller.invoke("runtime.refresh", {});
    expect(controller.getState().thread?.side_chats).toEqual([]);
    expect(controller.getSnapshot().previewWorkspace.tabs.some(tab => tab.id === removed.tabId)).toBe(false);
    expect(controller.getSnapshot().previewWorkspace.tabs.some(tab => tab.id === draft.tabId)).toBe(true);
  });

  it("collects selections in the current parent's open side draft until a new page is chosen", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const thread: Thread = { id: "quote-parent", cwd: context.cwd, preview: "", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle", turns: [] };
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread, threads: [thread],
      initialized: submissionInitialized, activeSessionTabID: "thread:quote-parent", sessionTabs: [createThreadSessionTab(thread, context)] });
    const quote = (text: string) => ({ id: text, text, source: { thread_id: thread.id, turn_id: "turn", item_id: "answer", start_offset: 0, end_offset: text.length } });
    const ask = (text: string) => controller.invoke("side.open", { parentThreadId: thread.id, selection: { type: "response", response: quote(text) } });

    const parentInput = { ownerTabId: "thread:quote-parent", selection: quote("parent quote") };
    await controller.invoke("composer.set-draft", { ownerTabId: parentInput.ownerTabId, text: "main draft" });
    await controller.invoke("composer.add-response-selection", parentInput);
    const first = await ask("first");
    await controller.invoke("composer.set-draft", { ownerTabId: first.tabId, text: "my question" });
    expect(await ask("second")).toEqual(first);
    await controller.invoke("preview.new-tab", {});
    const next = await ask("third");
    expect(next).not.toEqual(first);
    await controller.invoke("preview.focus-tab", first);
    await controller.invoke("preview.open-file", { context, path: "notes.md" });
    expect(await ask("fourth")).toEqual(first);
    const drafts = controller.getSnapshot().drafts;
    expect(drafts.sideChats?.[first.tabId]).toMatchObject({ text: "my question", selections: [quote("first"), quote("second"), quote("fourth")] });
    expect(drafts.sideChats?.[next.tabId]?.selections).toEqual([quote("third")]);
    expect(drafts.primary).toMatchObject({ text: "main draft", selections: [parentInput.selection] });
    await expect(controller.invoke("composer.add-response-selection", { ...parentInput, selection: {
      ...parentInput.selection, source: { ...parentInput.selection.source, thread_id: "another thread" },
    } })).rejects.toThrow();
  });

  it.each(["attached", "promoted", "deleted"] as const)("routes a captured side-chat notification when the chat is %s", async disposition => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const summary = { id: "side", title: "Review", status: "idle" as const, answer_ready: false, updated_at: "" };
    const parent: Thread = { id: "parent", cwd: context.cwd, preview: "", model_provider: "", model: "",
      created_at: "", updated_at: "", status: "idle", side_chats: disposition === "attached" ? [summary] : [],
      turns: [{ id: "done", status: "completed", items_view: "full", items: [] }] };
    const side: Thread = { ...parent, id: summary.id, placement: disposition === "attached" ? "side" : undefined,
      parent_id: disposition === "attached" ? parent.id : undefined, side_chats: undefined };
    const roots = disposition === "promoted" ? [parent, side] : [parent];
    let command!: (value: CodexPetCommand) => void;
    window.wuu = {
      onCodexPetCommand: (listener: typeof command) => { command = listener; return vi.fn(); },
      resolveCodexPetCommand: vi.fn(), updateCodexPetFeed: vi.fn().mockResolvedValue(undefined),
      listAllThreads: vi.fn().mockResolvedValue({ threads: roots }), listArchivedThreads: vi.fn().mockResolvedValue({ threads: [] }),
      listProjects: vi.fn().mockResolvedValue({ projects: [] }), resumeThread: vi.fn(async (id) => ({ thread: id === parent.id ? parent : side })),
    } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, initialized: submissionInitialized,
      threads: roots, thread: parent, activeSessionTabID: "thread:parent", sessionTabs: [createThreadSessionTab(parent, context)] });
    const stop = controller.start();
    try {
      await controller.invoke("settings.open", {});
      expect(controller.getSnapshot().settings.open).toBe(true);
      command({ kind: "jump", thread_id: side.id, parent_id: parent.id });
      await vi.waitFor(() => {
        expect(window.wuu.listAllThreads).toHaveBeenCalled();
        expect(controller.getSnapshot().settings.open).toBe(false);
        expect(controller.getState().thread?.id).toBe(disposition === "promoted" ? side.id : parent.id);
        if (disposition === "attached") expect(controller.getSnapshot().previewWorkspace.activeTabId).toBe("side:side");
      });
      if (disposition === "deleted") expect(window.wuu.resumeThread).not.toHaveBeenCalledWith(side.id);
    } finally { stop(); }
  });

  it("reveals the auxiliary panel when a PiP expand docks its browser page", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const thread = { id: "thread", cwd: "/fixture", preview: "", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle" as const,
      turns: [{ id: "turn", status: "completed" as const, items_view: "full" as const, items: [] }] };
    let dock!: (target: { thread_id: string; workdir: string; tabID: string }) => void;
    const off = () => () => {};
    window.wuu = { browserSurface: vi.fn(), browserCommand: vi.fn(), onBrowserSurface: off, onBrowserTabAdopted: off, onBrowserUserInput: off,
      onBrowserInvalidate: off, reportBrowserBounds: vi.fn(), suppressBrowserOverlay: vi.fn(),
      onBrowserDock: (listener: typeof dock) => { dock = listener; return () => {}; },
      resumeThread: vi.fn().mockResolvedValue({ thread }), listUserQuestions: vi.fn().mockResolvedValue({ questions: [] }),
      listActivities: vi.fn().mockResolvedValue({ activities: [] }), listAllThreads: vi.fn().mockResolvedValue({ threads: [] }),
      listProjects: vi.fn().mockResolvedValue({ projects: [] }), listArchivedThreads: vi.fn().mockResolvedValue({ threads: [] }),
      listEngines: vi.fn().mockResolvedValue({ engines: [], settings: {} }) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, thread, threads: [thread],
      activeSessionTabID: "thread:thread", sessionTabs: [{ id: "thread:thread", kind: "thread", threadID: "thread", context, title: "", prompt: "", images: [], files: [] }] });
    let lastRequestId = 0;
    const regionRequests: string[] = [];
    const offPublish = controller.subscribe(() => {
      const request = controller.getSnapshot().navigationWorkspace.regionVisibilityRequest;
      if (request && request.id !== lastRequestId) { lastRequestId = request.id; regionRequests.push(request.region); }
    });
    const stop = controller.start();
    try {
      dock({ thread_id: "thread", workdir: "/fixture", tabID: "tab-1" });
      await vi.waitFor(() => expect(controller.getSnapshot().navigationWorkspace.regionVisibilityRequest?.region).toBe("auxiliary"));
      // A "primary" request would reselect the conversation under globalized
      // layout and hide the freshly docked page again.
      expect(regionRequests).toEqual(["auxiliary"]);
      expect(controller.getSnapshot().previewWorkspace.activeTabId).toBe("browser");
      expect(controller.getSnapshot().previewWorkspace.browserDockTarget).toMatchObject({ thread_id: "thread", workdir: "/fixture", tabID: "tab-1" });
    } finally { offPublish(); stop(); }
  });

  it("retains the first draft and rejects repeated submissions while its conversation is being created", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    let finish!: (value: unknown) => void;
    const startTurn = vi.fn().mockResolvedValue({ turn: { id: "turn", status: "in_progress", items_view: "full", items: [] } });
    window.wuu = { startThread: vi.fn(() => new Promise(resolve => { finish = resolve; })), startTurn, queueTurn: vi.fn() } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, activeSessionTabID: "draft:pending",
      sessionTabs: [{ id: "draft:pending", kind: "draft", context, title: "", createdAt: 1, prompt: "first", images: [], files: [] }] });
    await controller.invoke("composer.submit", { ownerTabId: "draft:pending" });
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(controller.getSnapshot().tabs.canSubmit).toBe(true);
    await expect(controller.invoke("composer.submit", { ownerTabId: "draft:pending" })).resolves.toMatchObject({ accepted: false });
    expect(controller.getSnapshot().drafts.primary.text).toBe("first");
    expect(controller.getSnapshot().composerPending).toEqual([]);
    finish({ thread: { id: "created", cwd: context.cwd, preview: "", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle", turns: [] } });
    await vi.waitFor(() => expect(startTurn).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(controller.getSnapshot().submission.operations.every(operation => /completed|failed|cancelled/.test(operation.phase))).toBe(true));
    expect(startTurn).toHaveBeenCalledOnce(); expect(window.wuu.queueTurn).not.toHaveBeenCalled();
  });

  it("restores the selected draft while discarding recovery for relocated inactive projects", async () => {
    const context = { kind: "no_project" as const, cwd: "/scratch" };
    const project = { id: "moved", name: "Moved", path: "/new", created_at: "", updated_at: "" };
    const tab = (id: string, cwd = context.cwd): AppState["sessionTabs"][number] => ({ id, kind: "draft", context: { ...context, cwd }, title: "", createdAt: 1, prompt: id, images: [], files: [] });
    const tabs = [tab("draft:first"), tab("draft:recovery:selected"), { ...tab("draft:old"), context: { kind: "project" as const, project_id: "moved", cwd: "/old" } }];
    window.wuu = { listProjects: vi.fn().mockResolvedValue({ projects: [project], active_context: context }) } as unknown as WuuDesktopApi;
    const load = vi.spyOn(RuntimeLoader, "loadRuntime").mockResolvedValue({ initialized: submissionInitialized, activeContext: context, projects: [project], threads: [] });
    const controller = new ApplicationController({ ...initialState, sessionTabs: tabs });
    controller.recoveredDrafts.tabs = tabs; controller.recoveredDrafts.activeTabID = "draft:recovery:selected";
    try {
      await controller.initialize();
      expect(controller.getState().sessionTabs.map(tab => tab.id)).not.toContain("draft:old");
      expect(controller.getState().activeSessionTabID).toBe("draft:recovery:selected");
      expect(controller.getSnapshot().drafts.primary.text).toBe("draft:recovery:selected");
      expect(controller.getSnapshot().drafts.recoveryNotices).toEqual([{ ownerTabId: "draft:recovery:selected", reason: "interrupted" }]);
      expect(load).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ resumeLatestThread: false }));
    } finally { load.mockRestore(); }
  });

  it("keeps pet submission with the host and its captured workspace across UI retirement", async () => {
    const context = { kind: "no_project" as const, cwd: "/captured" };
    let command!: (value: CodexPetCommand) => void;
    let engines!: (value: unknown) => void;
    const off = vi.fn();
    const thread = { id: "pet-thread", cwd: context.cwd, preview: "", model_provider: "", model: "", created_at: "", updated_at: "", status: "idle" as const, turns: [] };
    const send = vi.fn().mockResolvedValue({ turn: { id: "pet-turn", status: "in_progress", items_view: "full", items: [] } });
    const resolve = vi.fn();
    const feed = vi.fn().mockResolvedValue(undefined);
    window.wuu = { hostKind: "desktop", onCodexPetCommand: (listener: (value: CodexPetCommand) => void) => { command = listener; return off; }, resolveCodexPetCommand: resolve, updateCodexPetFeed: feed,
      listEngines: vi.fn(() => new Promise(done => { engines = done; })), startThread: vi.fn().mockResolvedValue({ thread }), startTurn: send,
      listAllThreads: vi.fn().mockResolvedValue({ threads: [] }), listProjects: vi.fn().mockResolvedValue({ projects: [] }), listArchivedThreads: vi.fn().mockResolvedValue({ threads: [] }),
    } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context });
    const stop = controller.start();
    const ui = new AbortController(); controller.createDesktopScope(ui.signal);
    try {
      expect(command).toBeTypeOf("function");
      command({ kind: "submit", id: "pet-command", text: "hello", target: { workspace: context } });
      await vi.waitFor(() => expect(engines).toBeTypeOf("function"));
      ui.abort();
      controller.updateState(state => ({ ...state, activeContext: { kind: "no_project", cwd: "/next" } }));
      engines({ engines: [{ id: "native", enabled: true, binary_ok: true }], settings: { default_engine: "native" } });
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledExactlyOnceWith("pet-command", { ok: true }));
      expect(window.wuu.startThread).toHaveBeenCalledWith(expect.objectContaining({ engine: "native", model: "", effort: "", permission_mode: "unconfined" }), context);
      expect(send.mock.calls[0][7]).toEqual(context);
      expect(controller.getState().activeContext?.cwd).toBe("/next");
      expect(controller.getState().thread).toBeUndefined();
      expect(off).not.toHaveBeenCalled();
      expect(feed).toHaveBeenCalledWith(expect.objectContaining({ workspace: expect.objectContaining({ context }) }));
    } finally { stop(); }
    expect(off).toHaveBeenCalledOnce();
  });

  it("keeps history retries and recovery sends bound to the requested conversation", async () => {
    const context = { kind: "no_project" as const, cwd: "/foreground" };
    const thread = { id: "background", cwd: "/background", preview: "", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle" as const, turns: [{ id: "interrupted", status: "interrupted" as const, items_view: "full" as const, items: [] }], history_cursor: "page:one" };
    const history = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const send = vi.fn().mockResolvedValue({ turn: { id: "sent", items: [], items_view: "full", status: "in_progress" } });
    window.wuu = { loadEarlierThreadHistory: history, startTurn: send } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context,
      threads: [thread], activeSessionTabID: "draft:foreground", sessionTabs: [{ id: "draft:foreground", kind: "draft", context, title: "", createdAt: 1, prompt: "untouched", images: [], files: [] }] });
    await expect(controller.invoke("conversation.load-earlier", { threadId: thread.id, cursor: "stale" })).rejects.toThrow();
    expect(history).not.toHaveBeenCalled();
    await expect(controller.invoke("conversation.load-earlier", { threadId: thread.id, cursor: "page:one" })).rejects.toThrow("offline");
    await controller.invoke("conversation.load-earlier", { threadId: thread.id, cursor: "page:one" });
    expect(history).toHaveBeenCalledTimes(2);
    await expect(controller.invoke("conversation.continue", { threadId: "missing", text: "continue" })).resolves.toEqual({ accepted: false });
    expect(send).not.toHaveBeenCalled();
    await expect(controller.invoke("conversation.continue", { threadId: thread.id, text: "continue" })).resolves.toEqual({ accepted: true });
    expect(send.mock.calls[0][0]).toBe(thread.id);
    expect(send.mock.calls[0][7]).toEqual({ kind: "no_project", cwd: "/background" });
    expect(controller.getState().activeContext).toEqual(context);
    expect(controller.getState().activeSessionTabID).toBe("draft:foreground");
    expect(controller.getState().sessionTabs[0]).toMatchObject({ prompt: "untouched" });
  });

  it("hydrates only the captured remote item and rejects stale, mismatched, or cancelled reads", async () => {
    const remote = { id: "item", type: "agent_message" as const, remote_content_ref: "ref:one", text: "preview" };
    const thread = { id: "remote", cwd: "/fixture", preview: "", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle" as const,
      turns: [{ id: "turn", status: "completed" as const, items_view: "full" as const, items: [remote] }] };
    let finish!: (item: typeof remote) => void;
    const read = vi.fn(() => new Promise<typeof remote>(resolve => { finish = resolve; }));
    window.wuu = { readRemoteItem: read } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, thread, threads: [thread], activeSessionTabID: "thread:large-history",
      sessionTabs: [{ id: "thread:large-history", kind: "thread", threadID: thread.id, context: { kind: "no_project", cwd: thread.cwd }, title: "History", prompt: "", images: [], files: [] }] });
    const target = { threadId: "remote", turnId: "turn", itemId: "item" };
    await expect(controller.invoke("conversation.load-item", { ...target, threadId: "missing" })).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
    const stale = controller.invoke("conversation.load-item", target);
    controller.updateState(state => ({ ...state, thread: { ...thread, turns: [{ ...thread.turns[0], items: [{ ...remote, remote_content_ref: "ref:two" }] }] } }));
    finish({ ...remote, text: "old content" });
    await expect(stale).rejects.toThrow();
    expect(controller.getState().thread?.turns[0].items[0].text).toBe("preview");
    const cancelled = new AbortController();
    const pending = controller.invoke("conversation.load-item", target, { signal: cancelled.signal });
    cancelled.abort(); finish({ ...remote, remote_content_ref: "ref:two", text: "cancelled content" });
    await expect(pending).rejects.toThrow();
    expect(controller.getState().thread?.turns[0].items[0].text).toBe("preview");
    const mismatch = controller.invoke("conversation.load-item", target);
    finish({ ...remote, id: "other" }); await expect(mismatch).rejects.toThrow();
    const loading = controller.invoke("conversation.load-item", target);
    finish({ ...remote, remote_content_ref: "ref:two", text: "full content" });
    const loaded = await loading;
    expect(loaded.text).toBe("full content");
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(controller.getState().thread?.turns[0].items[0].text).toBe("full content");
    expect(controller.getState().threads[0].turns[0].items[0].text).toBe("full content");
    expect(read).toHaveBeenLastCalledWith("ref:two");
  });

  it("settles admitted onboarding imports after their initiating UI retires", async () => {
    let finish!: (value: unknown) => void;
    window.wuu = { importBrowserCookies: vi.fn(() => new Promise(resolve => { finish = resolve; })) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, onboardingComplete: false, onboarding: {
      step: "browser", selectedPluginIDs: new Set(), initializedPluginSelection: true, applyingPlugins: false, savingProvider: false,
      connected: true, savingRuntime: false, finishing: false, importingBrowser: "", browserImportError: "", browserImportResults: {}, browserImported: false,
      scanningWorkspaces: false, choosingWorkspace: false, selectedPaths: new Set(), scanAttempt: 0, scannedRevision: 0, error: null, selectedEngine: "wuu",
    } });
    const generation = new AbortController();
    const scoped = scopeApplicationOnboarding(() => controller.onboarding, generation.signal, () => generation.signal.throwIfAborted());
    const importing = scoped.run({ kind: "browser", profilePath: "/fixture/profile" });
    const rejected = expect(importing).rejects.toThrow();
    expect(controller.onboarding.getSnapshot().workflow?.importingBrowser).toBe("/fixture/profile");
    generation.abort(); await rejected;
    finish({ imported: 1, skipped: 0, failed: 0 });
    await vi.waitFor(() => expect(controller.onboarding.getSnapshot().workflow?.importingBrowser).toBe(""));
    expect(controller.onboarding.getSnapshot().workflow?.browserImported).toBe(true);
    expect(window.wuu.importBrowserCookies).toHaveBeenCalledExactlyOnceWith("/fixture/profile");
  });

  it("uses the active worktree for environment operations and publishes shared Git status", async () => {
    const context = { kind: "project" as const, project_id: "project", cwd: "/project" };
    const thread = { id: "worktree", cwd: "/worktree", preview: "", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle" as const, turns: [] };
    const status = { is_repo: true, branch: "next", dirty_count: 0 };
    window.wuu = { checkoutGitBranch: vi.fn().mockResolvedValue(status) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread });
    await controller.environment.checkoutBranch("next");
    expect(window.wuu.checkoutGitBranch).toHaveBeenCalledExactlyOnceWith("next", "/worktree");
    expect(controller.getState().gitStatus).toBe(status);
    expect(controller.environment.getSnapshot().root).toBe("/worktree");
    expect(controller.environment.getSnapshot().status?.branch).toBe("next");
  });

  it("marks authoritative draft resets without treating ordinary input as a reset", async () => {
    window.wuu = {} as WuuDesktopApi;
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:revision",
      sessionTabs: [{ id: "draft:revision", kind: "draft", context, title: "", createdAt: 1, prompt: "", images: [], files: [] }] });
    const initial = controller.getSnapshot().drafts.primary.revision;
    await controller.invoke("composer.set-draft", { ownerTabId: "draft:revision", text: "typing" });
    controller.updateState(state => ({ ...state, status: "unrelated" }));
    expect(controller.getSnapshot().drafts.primary.revision).toBe(initial);
    controller.setDraft("");
    const cleared = controller.getSnapshot().drafts.primary.revision;
    expect(cleared).toBeGreaterThan(initial);
    controller.setDraft("");
    expect(controller.getSnapshot().drafts.primary.revision).toBeGreaterThan(cleared);
    expect(controller.getSnapshot().drafts.primary.text).toBe("");
  });

  it("projects the active pane worktree and preserves focused preview tabs when opening URLs", async () => {
    const context = { kind: "project" as const, project_id: "project", cwd: "/project" };
    const thread = { id: "secondary", cwd: "/worktree", title: "Secondary", preview: "", created_at: "", updated_at: "version", model_provider: "fixture", model: "fixture", status: "idle" as const, turns: [] };
    window.wuu = { openExternal: vi.fn().mockResolvedValue(undefined) } as unknown as WuuDesktopApi;
    resetWorkspaceBrowserNavigationForTests();
    const controller = new ApplicationController({ ...initialState, activeContext: context, activePane: "secondary", secondaryThread: thread,
      activeSessionTabID: "thread:secondary", sessionTabs: [{ id: "thread:secondary", kind: "thread", threadID: "secondary", context, title: "Secondary", prompt: "", images: [], files: [] }] });
    await controller.invoke("preview.open-tool", { toolId: "terminal" });
    await controller.invoke("preview.set-visibility", { open: true });
    await controller.invoke("preview.open-url", { url: "https://example.test/page" });
    const view = controller.getSnapshot().previewWorkspace;
    expect(view).toMatchObject({ ownerTabId: "thread:secondary", threadId: "secondary", workspaceContext: { cwd: "/worktree" }, activeContext: { cwd: "/project" }, conversationTitle: "Secondary", activeTabId: "terminal", browserNavigation: { url: "https://example.test/page" } });
    expect(view.tabs.some(tab => tab.kind === "browser")).toBe(true);
    expect(Object.isFrozen(view.workspaceContext)).toBe(true);
    await controller.invoke("preview.open-url", { url: "https://example.test/external", modifiers: { metaKey: true } });
    expect(window.wuu.openExternal).toHaveBeenCalledExactlyOnceWith("https://example.test/external");
    resetWorkspaceBrowserNavigationForTests();
  });

  it("completes onboarding through canonical workspace navigation without resuming an old thread", async () => {
    const context = { kind: "project" as const, project_id: "imported", cwd: "/imported" };
    const workspace = { projects: [{ id: "imported", path: "/imported", name: "Imported", created_at: "", updated_at: "" }], active_context: context };
    window.wuu = { importWorkspaces: vi.fn().mockResolvedValue(workspace), selectProject: vi.fn().mockResolvedValue(workspace),
      completeOnboarding: vi.fn().mockResolvedValue(undefined) } as unknown as WuuDesktopApi;
    const load = vi.spyOn(RuntimeLoader, "loadRuntime").mockResolvedValue({ activeContext: context, projects: workspace.projects });
    try {
      const controller = new ApplicationController({ ...initialState, onboardingComplete: false });
      await controller.onboarding.complete({ paths: ["/imported"] });
      expect(load).toHaveBeenCalledExactlyOnceWith(workspace, { resumeLatestThread: false });
      expect(controller.getSnapshot().workspaces.activeRoot).toBe("/imported");
      expect(controller.getState().sessionTabs.find(tab => tab.id === controller.getSnapshot().tabs.activeTabId)?.kind).toBe("draft");
      expect(controller.onboarding.getSnapshot().completed).toBe(true);
      expect(window.wuu.completeOnboarding).toHaveBeenCalledOnce();
    } finally { load.mockRestore(); }
  });

  it("merges browser takeover into the canonical immutable activity view", async () => {
    const activity = { id: "activity", kind: "browser", workdir: "/fixture", thread_id: "thread", execution_id: "run", state: "user_controlled", controller: "user", created_at: "2026-10-24T00:00:00Z", updated_at: "2026-10-24T00:00:01Z" };
    const off = () => () => {};
    window.wuu = { browserSurface: vi.fn(), browserCommand: vi.fn(), onBrowserSurface: off, onBrowserTabAdopted: off, onBrowserUserInput: off,
      onBrowserDock: off, onBrowserInvalidate: off, reportBrowserBounds: vi.fn(), suppressBrowserOverlay: vi.fn(), takeoverActivity: vi.fn().mockResolvedValue({ activity }) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController(initialState);
    const lease = controller.browser.acquireSurface({ workdir: "/fixture", tabID: "tab", threadID: "thread" });
    await lease.takeOver({ id: "activity", thread_id: "thread", execution_id: "run" });
    const value = controller.getSnapshot().activities[0];
    expect(value).toMatchObject({ state: "user_controlled", execution_id: "run" });
    expect(Object.isFrozen(value)).toBe(true);
    activity.state = "stopped";
    expect(value.state).toBe("user_controlled");
    lease.dispose();
  });

  it("writes file comments into the canonical composer without consuming its attachments", () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    window.wuu = {} as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context,
      activeSessionTabID: "draft:file", sessionTabs: [{ id: "draft:file", kind: "draft", context, title: "", createdAt: 1, prompt: "Unsent", images: [],
        files: [{ id: "attachment", filename: "keep.txt", media_type: "text/plain", data: "QQ==" }] }] });
    const target = { ownerTabId: "draft:file" };
    const source = { workspace: "/fixture", path: "source.ts", start_line: 1, start_column: 1, end_line: 1, end_column: 4, quote: "text", revision: "revision" };
    expect(controller.fileSelection.comment({ target, source, comment: "Explain" })).toBe(true);
    const comment = controller.fileSelection.getSnapshot(target).comments[0];
    expect(controller.getSnapshot().drafts.primary.text).toContain("Unsent");
    expect(controller.getSnapshot().drafts.primary.fileIds).toEqual(["attachment"]);
    expect(controller.fileSelection.removeComment({ target, id: comment.id })).toBe(true);
    expect(controller.getSnapshot().drafts.primary.text).toBe("Unsent");
  });


  it("resolves search through the shared navigation and rejects a superseded target", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const thread = { id: "search", cwd: context.cwd, preview: "Found", title: "Found", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle", turns: [
      { id: "turn", status: "completed", items_view: "full", items: [{ id: "answer", seq: 7, type: "agent_message", text: "needle" }] },
    ] };
    window.wuu = { searchThreads: vi.fn().mockResolvedValue({ results: [{ thread, message_seq: 7, snippet: "needle" }] }), resumeThread: vi.fn().mockResolvedValue({ thread }) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context });
    await controller.invoke("search.run", { query: "needle" });
    const row = controller.getSnapshot().search.results[0];
    const result = await controller.invoke("search.locate", { resultId: row.resultId });
    expect(controller.getSnapshot().tabs.activeTabId).toBe("thread:search");
    expect(controller.getSnapshot().search.target).toMatchObject({ id: result.targetId, phase: "ready", itemId: "answer" });
    await controller.invoke("search.query", { query: "changed", composing: true });
    await expect(controller.invoke("search.locate", { resultId: row.resultId })).rejects.toThrow("no longer current");
  });

  it("retains imported history attachments until the shared edit is cancelled", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    const thread = { id: "history", cwd: context.cwd, preview: "", model_provider: "fixture", status: "idle", turns: [
      { id: "turn", status: "completed", items_view: "full", items: [{ id: "user", type: "user_message", text: "Original", images: [{ media_type: "image/png", data: "QQ==" }] }] },
    ] } as never;
    window.wuu = {} as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, thread,
      activeSessionTabID: "thread:history", sessionTabs: [{ id: "thread:history", kind: "thread", threadID: "history", context, title: "", prompt: "Unsent", images: [], files: [] }] });
    const target = { threadId: "history", turnId: "turn", itemId: "user" };
    await controller.invoke("history.begin-edit", target);
    const id = controller.getSnapshot().conversationActions.editing!.draft.imageIds[0];
    expect(controller.getSnapshot().drafts.attachments.find(item => item.id === id)?.data).toBe("QQ==");
    controller.updateState(state => ({ ...state, status: "updated" }));
    expect((await controller.invoke("composer.resolve-attachment", { attachmentId: id })).data).toBe("QQ==");
    await expect(controller.invoke("composer.release-attachments", { attachmentIds: [id] })).rejects.toThrow("owned by a draft");
    await controller.invoke("history.cancel-edit", {});
    expect(controller.getSnapshot().drafts.primary.text).toBe("Unsent");
    await expect(controller.invoke("composer.resolve-attachment", { attachmentId: id })).rejects.toThrow("Unknown composer attachment");
  });

  it("keeps cancellation connected after submission admission returns", async () => {
    const context = { kind: "no_project" as const, cwd: "/fixture" };
    let finish!: (value: unknown) => void;
    window.wuu = { startThread: vi.fn(() => new Promise(resolve => { finish = resolve; })),
      deleteThread: vi.fn().mockResolvedValue({}), startTurn: vi.fn() } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context,
      initialized: { provider: "fixture", model: "fixture", providers: [{ name: "fixture", type: "openai", model: "fixture", api_key_configured: true }] } as never,
      activeSessionTabID: "draft:a", sessionTabs: [{ id: "draft:a", kind: "draft", context, title: "", createdAt: 1, prompt: "hello", images: [], files: [] }] });
    const lifetime = new AbortController();
    const result = await controller.invoke("composer.submit", { ownerTabId: "draft:a" }, { signal: lifetime.signal });
    expect(result.accepted).toBe(true);
    lifetime.abort();
    finish({ thread: { id: "late", cwd: context.cwd, turns: [], status: "idle" } });
    await vi.waitFor(() => expect(window.wuu.deleteThread).toHaveBeenCalledWith("late"));
    expect(window.wuu.startTurn).not.toHaveBeenCalled();
    expect(controller.getSnapshot().drafts.primary.text).toBe("hello");
  });

  it("clears pending navigation when its generation aborts before a workspace response", async () => {
    const source = { kind: "project" as const, project_id: "a", cwd: "/a" };
    let finish!: (value: unknown) => void;
    window.wuu = { selectProject: vi.fn(id => id === "b" ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ projects: [], active_context: source })) } as unknown as WuuDesktopApi;
    const load = vi.spyOn(RuntimeLoader, "loadRuntime").mockResolvedValue({ activeContext: { kind: "project", project_id: "b", cwd: "/b" } });
    try {
      const controller = new ApplicationController({ ...initialState, activeContext: source });
      const lifetime = new AbortController();
      const navigation = controller.invoke("workspace.start-draft", { workspaceId: "b" }, { signal: lifetime.signal });
      lifetime.abort();
      expect(controller.getSnapshot().tabs.pending).toBeUndefined();
      finish({ projects: [] });
      await expect(navigation).rejects.toThrow();
      expect(controller.getSnapshot().workspaces.activeRoot).toBe("/a");
      expect(window.wuu.selectProject).toHaveBeenLastCalledWith("a");
    } finally { load.mockRestore(); }
  });

  it("cancels only the requested navigation and restores source transport after a late response", async () => {
    const source = { kind: "project" as const, project_id: "a", cwd: "/a" };
    let finish!: (value: unknown) => void;
    window.wuu = { selectProject: vi.fn(id => id === "b" ? new Promise(resolve => { finish = resolve; }) : Promise.resolve({ projects: [], active_context: source })) } as unknown as WuuDesktopApi;
    const load = vi.spyOn(RuntimeLoader, "loadRuntime").mockResolvedValue({ activeContext: { kind: "project", project_id: "b", cwd: "/b" } });
    try {
      const controller = new ApplicationController({ ...initialState, activeContext: source });
      const navigation = controller.invoke("workspace.start-draft", { workspaceId: "b" });
      const requestId = controller.getSnapshot().tabs.pending!.requestId!;
      await controller.invoke("navigation.cancel", { requestId: requestId - 1 });
      expect(controller.getSnapshot().tabs.pending?.requestId).toBe(requestId);
      await controller.invoke("navigation.cancel", { requestId });
      expect(controller.getSnapshot().tabs.pending).toBeUndefined();
      expect(controller.getSnapshot().tabs.navigationRevision).toBeGreaterThan(requestId);
      finish({ projects: [] });
      await expect(navigation).rejects.toThrow();
      expect(window.wuu.selectProject).toHaveBeenLastCalledWith("a");
    } finally { load.mockRestore(); }
  });

  it("opens a related split without losing drafts and rejects a stale split completion", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    let finish!: (value: unknown) => void;
    window.wuu = { resumeThread: vi.fn(() => new Promise(resolve => { finish = resolve; })) } as unknown as WuuDesktopApi;
    const primary = { id: "primary", cwd: context.cwd, status: "idle", turns: [] } as never;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread: primary, activeSessionTabID: "thread:primary", sessionTabs: [
      { id: "thread:primary", kind: "thread", threadID: "primary", context, title: "P", prompt: "keep", images: [], files: [] },
    ] });
    const opening = controller.invoke("conversation.open-split", { threadId: "child" });
    await controller.invoke("composer.set-draft", { text: "latest primary" });
    finish({ thread: { id: "child", cwd: context.cwd, status: "idle", turns: [] } });
    await opening;
    expect(controller.getSnapshot().tabs.secondaryThreadId).toBe("child");
    expect(controller.getSnapshot().drafts.primary.text).toBe("latest primary");
    const stale = controller.invoke("conversation.open-split", { threadId: "other" });
    await controller.invoke("navigation.cancel", {});
    finish({ thread: { id: "other", cwd: context.cwd, status: "idle", turns: [] } });
    await stale;
    expect(controller.getSnapshot().tabs.secondaryThreadId).toBe("child");
  });

  it("retains unchanged public history across draft updates and streaming revisions", async () => {
    // Real histories include large tool results and inline attachments. Copying
    // their payloads for every draft/stream revision exhausted the renderer heap.
    const thread: Thread = { id: "large-history", cwd: "/repo", preview: "", model: "test", model_provider: "test", status: "idle", created_at: "", updated_at: "",
      turns: [{ id: "history", status: "completed", items_view: "full", items: [{ id: "large-result", type: "tool_call", status: "completed", result: "x".repeat(8 * 1024 * 1024), result_detail: { content: [{ type: "image", data: "a".repeat(8 * 1024 * 1024) }] } }] },
        { id: "live", status: "in_progress", items_view: "full", items: [{ id: "answer", type: "agent_message", status: "in_progress", text: "first" }] }] };
    const controller = new ApplicationController({ ...initialState, thread, threads: [thread] });
    const first = controller.getSnapshot().conversationWorkspace.threads;
    await controller.invoke("composer.set-draft", { text: "draft update" });
    expect(controller.getSnapshot().conversationWorkspace.threads).toBe(first);
    const key = streamTextKey("live", "answer", "text");
    try {
      streamTextStore.set(key, "next");
      controller.setSettings(true);
      const next = controller.getSnapshot().conversationWorkspace.threads[0];
      expect(next.turns[0]).toBe(first[0].turns[0]);
      expect(next.turns[1].items[0].text).toBe("next");
      expect(first[0].turns[1].items[0].text).toBe("first");
      expect(next.turns[0]).not.toBe(thread.turns[0]);
      expect(Object.isFrozen(thread.turns[0])).toBe(false);
      expect(() => { (next as Thread).turns[0].items[0].result_detail!.content![0].data = "changed"; }).toThrow();
      expect(thread.turns[0].items[0].result_detail!.content![0].data).toHaveLength(8 * 1024 * 1024);
    } finally { streamTextStore.clearItem("live", "answer"); }
  });

  it("reuses public histories until their source or live fields change", () => {
    const thread: Thread = { id: "cached", cwd: "/repo", preview: "", model: "test", model_provider: "test", status: "idle", created_at: "", updated_at: "",
      turns: [{ id: "cached-turn", status: "completed", items_view: "full", items: [{ id: "cached-item", type: "agent_message", status: "completed", text: "persisted" }] }] };
    const controller = new ApplicationController({ ...initialState, thread, threads: [thread] });
    const first = controller.getSnapshot();
    const key = streamTextKey("cached-turn", "cached-item", "text");
    try {
      controller.setSettings(true);
      expect(controller.getSnapshot().conversation.turns).toBe(first.conversation.turns);
      expect(controller.getSnapshot().conversationWorkspace.threads).toBe(first.conversationWorkspace.threads);
      streamTextStore.append(key, "live");
      controller.setSettings(false);
      expect(controller.getSnapshot().conversation.turns[0].items[0].text).toBe("live");
      expect(controller.getSnapshot().conversationWorkspace.threads[0].turns[0].items[0].text).toBe("live");
      streamTextStore.clearItem("cached-turn", "cached-item");
      controller.setSettings(true);
      expect(controller.getSnapshot().conversation.turns[0].items[0].text).toBe("persisted");
      streamTextStore.seed(key, "reseeded");
      controller.setSettings(false);
      expect(controller.getSnapshot().conversation.turns[0].items[0].text).toBe("reseeded");
      expect(first.conversation.turns[0].items[0].text).toBe("persisted");
      streamTextStore.clearTurn("cached-turn");
      const updated = { ...thread, turns: [{ ...thread.turns[0], items: [{ ...thread.turns[0].items[0], text: "resumed" }] }] };
      controller.updateState(state => ({ ...state, thread: updated, threads: [updated] }));
      expect(controller.getSnapshot().conversation.turns[0].items[0].text).toBe("resumed");
    } finally { streamTextStore.clearTurn("cached-turn"); }
  });

  it.each(["tab.select", "thread.activate"] as const)("%s resumes in parallel with configuration and skips a settled reselect", async action => {
    const source = { kind: "project" as const, project_id: "source", cwd: "/source" };
    const target = { kind: "project" as const, project_id: "target", cwd: "/target" };
    const thread: Thread = { id: "parallel", cwd: target.cwd, preview: "", model: "test", model_provider: "test", status: "idle", created_at: "", updated_at: "", turns: [{ id: "parallel-turn", status: "completed", items_view: "full", items: [{ id: "parallel-answer", type: "agent_message", status: "completed", text: "ready" }] }] };
    const tab = createThreadSessionTab(thread, target);
    let finish!: (value: Partial<AppState>) => void;
    const select = vi.spyOn(RuntimeLoader, "selectRuntimeContext").mockResolvedValue({ projects: [], active_context: target });
    const configure = vi.spyOn(RuntimeLoader, "loadRuntimeConfiguration").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const catalog = vi.spyOn(RuntimeLoader, "loadRuntimeThreadList").mockResolvedValue([]);
    const resume = vi.fn().mockResolvedValue({ thread });
    window.wuu = { resumeThread: resume } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: source, threads: [thread], sessionTabs: [tab], projects: [
      { id: target.project_id, path: target.cwd, name: "Target", created_at: "", updated_at: "" },
    ] });
    try {
      const switching = action === "tab.select" ? controller.invoke(action, { tabId: tab.id }) : controller.invoke(action, { threadId: thread.id });
      await vi.waitFor(() => expect(configure).toHaveBeenCalledOnce());
      expect(resume).toHaveBeenCalledOnce();
      finish({ activeContext: target, activeProjectId: target.project_id });
      await switching;
      const pending = controller.getSnapshot().tabs.pending;
      if (pending?.requestId !== undefined) await controller.invoke("navigation.reveal-complete", { requestId: pending.requestId });
      expect(controller.getSnapshot().conversation.threadId).toBe(thread.id);
      if (action === "tab.select") await controller.invoke(action, { tabId: tab.id });
      else await controller.invoke(action, { threadId: thread.id });
      expect(resume).toHaveBeenCalledOnce();
    } finally { select.mockRestore(); configure.mockRestore(); catalog.mockRestore(); }
  });

  it("projects complete immutable conversation content and observes host-owned live fields", async () => {
    const item = { id: "tool", type: "tool_call", status: "in_progress", arguments: "{", result: "seed",
      result_detail: { content: [{ type: "image", uri: "wuu-artifact://owned", artifact: { sha256: "digest" } }] } };
    const thread = { id: "stream-thread", model_provider: "test", turns: [{ id: "stream-turn", status: "in_progress", items: [item],
      error: { message: "failure", recovery: { attempt_count: 2 } } }], child_agents: [{ id: "child", status: "running" }], history_cursor: "older" } as never;
    const controller = new ApplicationController({ ...initialState, thread, threads: [thread], turnStreamStatus: { "stream-turn": { text: "Reconnecting", liveProgress: true } } });
    expect(controller.getSnapshot().conversationWorkspace.turnStreamStatus["stream-turn"]).toEqual({ text: "Reconnecting", liveProgress: true });
    expect(Object.isFrozen(controller.getSnapshot().conversationWorkspace.turnStreamStatus["stream-turn"])).toBe(true);
    const view = controller.getSnapshot().conversationWorkspace.threads[0];
    expect(view.history_cursor).toBe("older");
    expect(view.child_agents?.[0].id).toBe("child");
    expect(view.turns[0].items[0].result_detail?.content?.[0].artifact?.sha256).toBe("digest");
    expect(Object.isFrozen(view.turns[0].items[0].result_detail?.content?.[0])).toBe(true);
    const target = { threadId: "stream-thread", turnId: "stream-turn", itemId: "tool", field: "result" as const };
    const key = streamTextKey(target.turnId, target.itemId, target.field);
    const listener = vi.fn();
    const stop = controller.conversationText.subscribe(target, listener);
    vi.useFakeTimers();
    try {
      streamTextStore.set(key, "streamed result");
      await vi.runAllTimersAsync();
      expect(listener).toHaveBeenCalled();
      expect(controller.conversationText.getSnapshot(target)).toBe("streamed result");
      expect(controller.conversationText.getSnapshot({ ...target, threadId: "unrelated" })).toBeUndefined();
      controller.setSettings(true);
      const updated = controller.getSnapshot().conversationWorkspace.threads[0];
      expect(updated.turns[0].items[0].result).toBe("streamed result");
      expect(view.turns[0].items[0].result).toBe("seed");
      listener.mockClear();
      streamTextStore.clearItem(target.turnId, target.itemId);
      controller.updateState(state => ({ ...state, thread: { ...state.thread!, turns: state.thread!.turns.map(turn => ({ ...turn,
        items: turn.items.map(item => ({ ...item, result: "settled result" })) })) } }));
      expect(controller.conversationText.getSnapshot(target)).toBe("settled result");
      expect(listener).toHaveBeenCalledTimes(1);
      listener.mockClear();
      streamTextStore.set(key, "resumed result");
      await vi.runAllTimersAsync();
      expect(listener).toHaveBeenCalledTimes(1);
      stop(); stop();
      listener.mockClear();
      streamTextStore.set(key, "later");
      await vi.runAllTimersAsync();
      expect(listener).not.toHaveBeenCalled();
    } finally { stop(); streamTextStore.clearItem(target.turnId, target.itemId); vi.useRealTimers(); }
  });

  it("starts catalog content atomically and never overwrites a superseding draft", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, nativeSection: "catalog", activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "original", images: [], files: [] },
    ] });
    controller.setSettings(true);
    const starting = controller.invoke("draft.start-with-content", { text: "skill prompt", sourceTabId: "draft:a", navigationRevision: 0 });
    await controller.invoke("navigation.cancel", {});
    expect(await starting).toEqual({ activated: false });
    expect(controller.getSnapshot().drafts.primary.text).toBe("original");
    const navigationRevision = controller.getSnapshot().tabs.navigationRevision;
    const accepted = await controller.invoke("draft.start-with-content", { text: "skill prompt", sourceTabId: "draft:a", navigationRevision });
    expect(accepted).toEqual({ activated: true, tabId: "draft:a" });
    expect(controller.getSnapshot().drafts.primary).toMatchObject({ text: "skill prompt", imageIds: [], fileIds: [], selections: [] });
    expect(controller.getSnapshot().settings.open).toBe(false);
    expect(controller.getSnapshot().navigation.section).toBe("conversations");
    expect(controller.getSnapshot().navigationWorkspace.composerFocusRequest?.tabId).toBe("draft:a");
    expect(await controller.invoke("draft.start-with-content", { text: "stale", sourceTabId: "draft:a", navigationRevision: 0 })).toEqual({ activated: false });
    expect(controller.getSnapshot().drafts.primary.text).toBe("skill prompt");
  });

  it("routes runtime choices through the same per-draft owner across navigation", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a",
      initialized: { protocol_version: "test", workspace_root: context.cwd, provider: "api", model: "a", permissions: { mode: "standard" },
        providers: [{ name: "api", type: "openai", model: "a", models: [{ id: "a" }, { id: "b" }] }] },
      sessionTabs: ["a", "b"].map(id => ({ id: `draft:${id}`, kind: "draft" as const, context, title: id, createdAt: 1, prompt: "", images: [], files: [] })),
    });
    await controller.invoke("composer.choose-runtime", { ownerTabId: "draft:a", selection: { kind: "provider-model", provider: "api", model: "b" } });
    expect(controller.getSnapshot().composerRuntime.owners.find(owner => owner.ownerTabId === "draft:a")?.selection.model).toBe("b");
    await controller.invoke("tab.select", { tabId: "draft:b" });
    expect(controller.getSnapshot().composerRuntime.owners.find(owner => owner.ownerTabId === "draft:b")?.selection.model).toBe("a");
    await controller.invoke("tab.select", { tabId: "draft:a" });
    expect(controller.getSnapshot().composerRuntime.owners.find(owner => owner.ownerTabId === "draft:a")?.selection.model).toBe("b");
    expect(controller.getState().initialized?.model).toBe("a");
  });

  it("admits files into their source draft before returning and releases closed draft resources", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "", images: [], files: [] },
      { id: "draft:b", kind: "draft", context, title: "B", createdAt: 2, prompt: "", images: [], files: [] },
    ] });
    const file = new File(["a"], "note.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: async () => new Uint8Array([65]).buffer });
    const adding = controller.invoke("composer.attach", { files: [file], ownerTabId: "draft:a" });
    await controller.invoke("tab.select", { tabId: "draft:b" });
    const { attachments } = await adding;
    await controller.invoke("tab.select", { tabId: "draft:a" });
    expect(controller.getSnapshot().drafts.primary.fileIds).toEqual([attachments[0].id]);
    await controller.invoke("tab.close", { tabId: "draft:a" });
    await expect(controller.invoke("composer.resolve-attachment", { attachmentId: attachments[0].id })).rejects.toThrow("Unknown composer attachment");
  });

  it("routes navigation through the shared cache and removes deleted sidebar rows", async () => {
    const project = { id: "workspace", name: "Workspace", path: "/workspace", created_at: "", updated_at: "" };
    const context = { kind: "project" as const, project_id: project.id, cwd: project.path };
    const thread = { id: "a", cwd: context.cwd, workspace_id: project.id, preview: "cached", status: "idle", model_provider: "", model: "", created_at: "", updated_at: "", turns: [] } as never;
    window.wuu = { listAllThreads: vi.fn().mockResolvedValue({ threads: [thread] }), getSessionOrganization: vi.fn().mockResolvedValue({ organization: { folders: [] } }),
      deleteThread: vi.fn().mockResolvedValue({}) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeProjectId: project.id, projects: [project] });
    await controller.invoke("navigation.refresh", {});
    expect(controller.getSnapshot().navigationWorkspace.threads.map(thread => thread.id)).toEqual(["a"]);
    await controller.invoke("settings.delete-archived", { threadId: "a" });
    expect(controller.getSnapshot().navigationWorkspace.threads).toEqual([]);
  });

  it("returns force-retry metadata from navigation archive without dropping the active thread", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread = { id: "a", cwd: context.cwd, preview: "running", status: "in_progress", model_provider: "", turns: [{ id: "turn", status: "in_progress", items: [] }] } as never;
    window.wuu = { archiveThread: vi.fn() } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread, threads: [thread], activeSessionTabID: "thread:a", sessionTabs: [
      { id: "thread:a", kind: "thread", threadID: "a", context, title: "A", prompt: "", images: [], files: [] },
    ] });
    await expect(controller.invoke("navigation.archive-thread", { threadId: "a" })).resolves.toMatchObject({ ok: false, forceRetryable: true });
    expect(window.wuu.archiveThread).not.toHaveBeenCalled();
    expect(controller.getSnapshot().tabs.activeTabId).toBe("thread:a");
  });

  it("submits independent split draft owners while blocking duplicate admission to one owner", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread = (id: string) => ({ id, cwd: context.cwd, preview: "", status: "idle", model_provider: "", turns: [] }) as never;
    const finish = new Map<string, (value: unknown) => void>();
    const send = vi.fn((id: string) => new Promise(resolve => { finish.set(id, resolve); }));
    window.wuu = { startTurn: send } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, thread: thread("a"), secondaryThread: thread("b"), activePane: "primary", activeSessionTabID: "thread:a", sessionTabs: ["a", "b"].map(id => ({
      id: `thread:${id}`, kind: "thread", threadID: id, context, title: id, prompt: `draft ${id}`, images: [], files: [],
    })) });
    const primary = controller.invoke("composer.submit", { ownerTabId: "thread:a" });
    await expect(controller.invoke("composer.submit", { ownerTabId: "thread:a" })).resolves.toMatchObject({ accepted: false });
    const secondary = controller.invoke("composer.submit", { ownerTabId: "thread:b" });
    await vi.waitFor(() => expect(send.mock.calls.map(args => args[0])).toEqual(["a", "b"]));
    finish.get("b")!({ turn: { id: "turn-b", status: "completed", items: [] } });
    await settleSubmission(controller, await secondary);
    expect(controller.getSnapshot().drafts.primary.text).toBe("draft a");
    expect(controller.getSnapshot().drafts.secondary.text).toBe("");
    finish.get("a")!({ turn: { id: "turn-a", status: "completed", items: [] } });
    await settleSubmission(controller, await primary);
    expect(controller.getSnapshot().drafts.primary.text).toBe("");
  });

  it.each([false, true])("hands a confirmed queue to the drawer while the current turn is active (newer draft=%s)", async newerDraft => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread = { id: "a", cwd: context.cwd, preview: "", status: "in_progress", model_provider: "", turns: [{ id: "running", status: "in_progress", items: [] }] } as never;
    let acknowledge!: (value: Awaited<ReturnType<WuuDesktopApi["queueTurn"]>>) => void;
    window.wuu = { queueTurn: vi.fn(() => new Promise(resolve => { acknowledge = resolve; })), startTurn: vi.fn(), steerTurn: vi.fn() } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, thread, activeSessionTabID: "thread:a", sessionTabs: [
      { id: "thread:a", kind: "thread", threadID: "a", context, title: "A", prompt: "queued image", images: [{ id: "image", media_type: "image/png", data: "QQ==", previewSrc: "blob:queue" }], files: [{ id: "file", filename: "note.txt", media_type: "text/plain", data: "Qg==" }] },
    ] });
    const submitted = await controller.invoke("composer.submit", { ownerTabId: "thread:a", mode: "queue" });
    await vi.waitFor(() => expect(window.wuu.queueTurn).toHaveBeenCalledOnce());
    const id = vi.mocked(window.wuu.queueTurn).mock.calls[0][3]!;
    expect(controller.getSnapshot().submission.operations[0]).toMatchObject({ draftPending: true, phase: "sending" });
    expect(controller.getSnapshot().drafts.primary).toMatchObject({ text: "queued image", imageIds: ["image"], fileIds: ["file"] });
    if (newerDraft) await controller.invoke("composer.set-draft", { text: "newer input" });
    acknowledge({ queued: { id, thread_id: "a" } });
    expect(await settleSubmission(controller, submitted)).toMatchObject({ phase: "completed", draftPending: false });
    expect(controller.getState().thread).toBe(thread);
    expect(controller.getSnapshot().drafts.primary.text).toBe(newerDraft ? "newer input" : "");
    expect(controller.getSnapshot().composerPending[0].queued).toMatchObject([{ id, text: "queued image", imageIds: ["image"], fileIds: ["file"] }]);
    expect(controller.getSnapshot().drafts.attachments.map(attachment => attachment.id)).toEqual(expect.arrayContaining(["image", "file"]));
    expect(window.wuu.queueTurn).toHaveBeenCalledOnce();
    expect(window.wuu.startTurn).not.toHaveBeenCalled();
    expect(window.wuu.steerTurn).not.toHaveBeenCalled();
  });

  it.each(["active_turn", "queued"] as const)("hands an acknowledged guide to pending ownership before tool completion (delivery=%s)", async delivery => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread = { id: "a", cwd: context.cwd, preview: "", status: "in_progress", model_provider: "", turns: [{ id: "running", status: "in_progress", items: [] }] } as never;
    let acknowledge!: (value: Awaited<ReturnType<WuuDesktopApi["steerTurn"]>>) => void;
    window.wuu = { steerTurn: vi.fn(() => new Promise(resolve => { acknowledge = resolve; })), startTurn: vi.fn(), queueTurn: vi.fn() } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, thread, activeSessionTabID: "thread:a", sessionTabs: [
      { id: "thread:a", kind: "thread", threadID: "a", context, title: "A", prompt: "guide image", images: [{ id: "image", media_type: "image/png", data: "QQ==", previewSrc: "blob:queue" }], files: [{ id: "file", filename: "note.txt", media_type: "text/plain", data: "Qg==" }] },
    ] });
    const submitted = await controller.invoke("composer.submit", { ownerTabId: "thread:a", mode: "steer" });
    await vi.waitFor(() => expect(window.wuu.steerTurn).toHaveBeenCalledOnce());
    const id = vi.mocked(window.wuu.steerTurn).mock.calls[0][4]!;
    expect(controller.getSnapshot().submission.operations[0]).toMatchObject({ draftPending: true, phase: "sending" });
    expect(controller.getSnapshot().drafts.primary).toMatchObject({ text: "guide image", imageIds: ["image"], fileIds: ["file"] });
    acknowledge({ turn_id: "running", delivery });
    expect(await settleSubmission(controller, submitted)).toMatchObject({ phase: "completed", draftPending: false });
    expect(controller.getState().thread).toBe(thread);
    expect(controller.getSnapshot().drafts.primary.text).toBe("");
    expect(controller.getSnapshot().composerPending[0].guides).toMatchObject([{ id, text: "guide image", imageIds: ["image"], fileIds: ["file"] }]);
    expect(controller.getSnapshot().drafts.attachments.map(attachment => attachment.id)).toEqual(expect.arrayContaining(["image", "file"]));
    expect(window.wuu.steerTurn).toHaveBeenCalledOnce();
    expect(window.wuu.startTurn).not.toHaveBeenCalled();
    expect(window.wuu.queueTurn).not.toHaveBeenCalled();
  });

  it("keeps the image preview alive while editing a queued message back into its draft", async () => {
    const originalRevoke = URL.revokeObjectURL;
    const revoke = vi.fn();
    URL.revokeObjectURL = revoke;
    try {
      const context = { kind: "no_project" as const, cwd: "/workspace" };
      const thread = { id: "a", cwd: context.cwd, preview: "", status: "in_progress", model_provider: "", turns: [{ id: "running", status: "in_progress", items: [] }] } as never;
      window.wuu = { queueTurn: vi.fn().mockResolvedValue({ queued: { id: "queued" } }), dequeueTurn: vi.fn().mockResolvedValue({ ok: true }) } as unknown as WuuDesktopApi;
      const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, thread, activeSessionTabID: "thread:a", sessionTabs: [
        { id: "thread:a", kind: "thread", threadID: "a", context, title: "A", prompt: "image", images: [{ id: "image", media_type: "image/png", data: "QQ==", previewSrc: "blob:owned" }], files: [] },
      ] });
      const submitted = await controller.invoke("composer.submit", { ownerTabId: "thread:a", mode: "queue" });
      await vi.waitFor(() => expect(controller.getSnapshot().composerPending[0]?.queued[0]?.id).toBe("queued"));
      await expect(controller.invoke("composer.release-attachments", { attachmentIds: ["image"] })).rejects.toThrow(/draft|pending message/);
      await controller.invoke("composer.release-attachments", { attachmentIds: ["image"], ifUnreferenced: true });
      expect(controller.getSnapshot().drafts.attachments[0].id).toBe("image");
      await controller.invoke("composer.checkpoint", { activeTabId: "thread:a", primary: { text: "", imageIds: [], fileIds: [], selections: [] } });
      await controller.invoke("composer.edit-pending", { ownerTabId: "thread:a", messageId: controller.getSnapshot().composerPending[0].queued[0].id, kind: "queue" });
      await settleSubmission(controller, submitted);
      expect(revoke).not.toHaveBeenCalled();
      expect(controller.getSnapshot().drafts.attachments[0].previewUrl).toBe("blob:owned");
      await controller.invoke("composer.checkpoint", { activeTabId: "thread:a", primary: { text: "", imageIds: [], fileIds: [], selections: [] } });
      expect(revoke).toHaveBeenCalledWith("blob:owned");
    } finally { URL.revokeObjectURL = originalRevoke; }
  });

  it("owns accepted queue input and restores edits through public commands", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread = { id: "a", cwd: context.cwd, preview: "", status: "in_progress", model_provider: "", turns: [{ id: "turn", status: "in_progress", items: [] }] } as never;
    window.wuu = { queueTurn: vi.fn().mockResolvedValue({ queued: { id: "queued" } }), dequeueTurn: vi.fn().mockResolvedValue({ ok: true }) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, thread, activeSessionTabID: "thread:a", sessionTabs: [
      { id: "thread:a", kind: "thread", threadID: "a", context, title: "A", prompt: "queued text", images: [], files: [] },
    ] });
    const submitted = await controller.invoke("composer.submit", { ownerTabId: "thread:a", mode: "queue" });
    await vi.waitFor(() => expect(controller.getSnapshot().composerPending[0]?.queued[0]?.id).toBe("queued"));
    const pending = controller.getSnapshot().composerPending[0];
    expect(pending).toMatchObject({ threadId: "a", queued: [{ text: "queued text" }], guides: [] });
    expect(Object.isFrozen(pending.queued[0])).toBe(true);
    const stale = { ownerTabId: "thread:retired", messageId: pending.queued[0].id, kind: "queue" as const };
    await expect(controller.invoke("composer.edit-pending", stale)).rejects.toThrow("owner");
    await expect(controller.invoke("composer.remove-pending", stale)).rejects.toThrow("owner");
    await expect(controller.invoke("composer.toggle-pending-mode", stale)).rejects.toThrow("owner");
    expect(window.wuu.dequeueTurn).not.toHaveBeenCalled();
    expect(controller.getSnapshot().drafts.primary.text).toBe("");
    await controller.invoke("composer.checkpoint", { activeTabId: "thread:a", primary: { text: "", imageIds: [], fileIds: [], selections: [] } });
    await controller.invoke("composer.edit-pending", { ownerTabId: "thread:a", messageId: pending.queued[0].id, kind: "queue" });
    await settleSubmission(controller, submitted);
    expect(controller.getSnapshot().composerPending).toEqual([]);
    expect(controller.getSnapshot().drafts.primary.text).toBe("queued text");
    expect(window.wuu.dequeueTurn).toHaveBeenCalledWith("a", pending.queued[0].id);
  });

  it("deletes an archived split owner while retaining the surviving draft", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread = (id: string) => ({ id, cwd: context.cwd, preview: "", status: "idle", model_provider: "", archived: id === "a", turns: [] }) as never;
    window.wuu = { deleteThread: vi.fn().mockResolvedValue({}) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread: thread("a"), secondaryThread: thread("b"),
      threads: [thread("a"), thread("b")], activePane: "primary", activeSessionTabID: "thread:a", sessionTabs: ["a", "b"].map(id => ({
        id: `thread:${id}`, kind: "thread", threadID: id, context, title: id, prompt: `draft ${id}`, images: [], files: [],
      })) });
    await controller.invoke("settings.delete-archived", { threadId: "a" });
    expect(window.wuu.deleteThread).toHaveBeenCalledWith("a", { onlyIfArchived: true });
    expect(controller.getSnapshot().drafts).toMatchObject({ split: false, activeTabId: "thread:b", primary: { text: "draft b", ownerTabId: "thread:b" } });
    expect(controller.getSnapshot().settings.archivedThreads).toEqual([]);
  });

  it("closes the archived conversation only after confirmation and keeps the populated fallback", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread: Thread = { id: "a", cwd: context.cwd, preview: "", status: "idle", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", turns: [] };
    let confirm!: (value: { thread: Thread }) => void;
    window.wuu = { archiveThread: vi.fn(() => new Promise<{ thread: Thread }>(resolve => { confirm = resolve; })) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread, threads: [thread], activeSessionTabID: "thread:a", sessionTabs: [
      { id: "thread:a", kind: "thread", threadID: "a", context, title: "A", prompt: "", images: [], files: [] },
      { id: "draft:b", kind: "draft", context, title: "B", createdAt: 1, prompt: "keep this", images: [], files: [] },
    ] });
    const archiving = controller.invoke("thread.archive", { threadId: "a", archived: true });
    expect(controller.getSnapshot().drafts.activeTabId).toBe("thread:a");
    confirm({ thread: { ...thread, archived: true } });
    await archiving;
    expect(controller.getSnapshot().drafts).toMatchObject({ activeTabId: "draft:b", primary: { text: "keep this" } });
    expect(controller.getSnapshot().settings.archivedThreads.map(thread => thread.id)).toEqual(["a"]);
  });

  it("reuses a populated context draft after archived thread deletion", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread = { id: "a", cwd: context.cwd, preview: "", status: "idle", model_provider: "", archived: true, turns: [] } as never;
    window.wuu = { deleteThread: vi.fn().mockResolvedValue({}) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread, threads: [thread], activeSessionTabID: "thread:a", sessionTabs: [
      { id: "thread:a", kind: "thread", threadID: "a", context, title: "A", prompt: "", images: [], files: [] },
      { id: "draft:b", kind: "draft", context, title: "B", createdAt: 1, prompt: "keep this", images: [], files: [] },
    ] });
    await controller.invoke("settings.delete-archived", { threadId: "a" });
    expect(controller.getSnapshot().drafts).toMatchObject({ activeTabId: "draft:b", primary: { text: "keep this" } });
    expect(controller.getSnapshot().tabs.items).toHaveLength(1);
  });

  it("addresses each split pane attachment owner independently of the selected tab", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const thread = (id: string) => ({ id, cwd: context.cwd, preview: "", status: "idle", model_provider: "", turns: [] }) as never;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread: thread("a"), secondaryThread: thread("b"), activePane: "secondary", activeSessionTabID: "thread:b", sessionTabs: ["a", "b"].map(id => ({
      id: `thread:${id}`, kind: "thread", threadID: id, context, title: id, prompt: "", images: [], files: [],
    })) });
    expect(controller.getSnapshot().drafts.primary.ownerTabId).toBe("thread:a");
    expect(controller.getSnapshot().drafts.secondary.ownerTabId).toBe("thread:b");
    await expect(controller.invoke("composer.checkpoint", { activeTabId: "thread:b",
      primary: { ...controller.getSnapshot().drafts.primary, ownerTabId: "stale-primary" },
      secondary: controller.getSnapshot().drafts.secondary })).rejects.toThrow("Composer pane ownership changed");
    await controller.invoke("composer.set-draft", { ownerTabId: controller.getSnapshot().drafts.primary.ownerTabId, text: "primary" });
    expect(controller.getSnapshot().drafts.primary.text).toBe("primary");
    expect(controller.getSnapshot().drafts.secondary.text).toBe("");
    await controller.invoke("conversation.activate-pane", { pane: "primary" });
    expect(controller.getSnapshot().tabs).toMatchObject({ activePane: "primary", primaryThreadId: "a", secondaryThreadId: "b" });
    await controller.invoke("conversation.close-pane", { pane: "secondary" });
    expect(controller.getSnapshot().drafts).toMatchObject({ split: false, primary: { text: "primary", ownerTabId: "thread:a" } });
  });

  it.each([false, true])("settles failed admitted attachment recovery (discard=%s)", async discard => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "", images: [], files: [] },
    ] });
    let fail!: (error: Error) => void;
    const file = new File(["a"], "note.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
      .mockResolvedValue(new Uint8Array([65]).buffer) });
    const { attachments } = await controller.invoke("composer.attach", { files: [file] });
    const attachmentId = attachments[0].id;
    const reading = controller.invoke("composer.resolve-attachment", { attachmentId });
    await controller.invoke("composer.checkpoint", { activeTabId: "draft:a", primary: { text: "", imageIds: [], fileIds: [], selections: [] } });
    if (discard) await controller.invoke("composer.release-attachments", { attachmentIds: [attachmentId] });
    fail(new Error("encoding failed"));
    await expect(reading).rejects.toThrow("encoding failed");
    if (discard) {
      await expect(controller.invoke("composer.retry-attachment", { attachmentId })).rejects.toThrow("Unknown composer attachment");
      return;
    }
    await controller.invoke("composer.checkpoint", { activeTabId: "draft:a", primary: { text: "retry", imageIds: [], fileIds: [attachmentId], selections: [] } });
    await expect(controller.invoke("composer.retry-attachment", { attachmentId })).resolves.toMatchObject({ status: "ready", data: "QQ==" });
    expect(controller.getSnapshot().drafts.primary.fileIds).toEqual([attachmentId]);
  });

  it("imports ready captures with their checkpoint atomically and rejects stale imports", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "", images: [], files: [] },
    ] });
    const attachment = { id: "capture", kind: "file" as const, name: "note.txt", mediaType: "text/plain", status: "ready" as const, data: "QQ==" };
    const primary = { text: "capture", imageIds: [], fileIds: [attachment.id], selections: [] };
    await expect(controller.invoke("composer.checkpoint", { activeTabId: "stale", primary, attachments: [attachment] })).rejects.toThrow("Draft owner changed");
    await expect(controller.invoke("composer.resolve-attachment", { attachmentId: attachment.id })).rejects.toThrow("Unknown composer attachment");
    await controller.invoke("composer.checkpoint", { activeTabId: "draft:a", primary, attachments: [attachment] });
    expect(controller.getSnapshot().drafts.primary.fileIds).toEqual([attachment.id]);
    expect(controller.getSnapshot().drafts.attachments[0]).toMatchObject({ id: attachment.id, data: "QQ==" });
  });

  it("finishes admitted attachment reads after the owning draft removes the resource", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "", images: [], files: [] },
    ] });
    let finish!: (bytes: ArrayBuffer) => void;
    const file = new File(["a"], "note.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: () => new Promise<ArrayBuffer>(resolve => { finish = resolve; }) });
    const { attachments } = await controller.invoke("composer.attach", { files: [file] });
    const attachmentId = attachments[0].id;
    const reading = controller.invoke("composer.resolve-attachment", { attachmentId });
    await controller.invoke("composer.checkpoint", { activeTabId: "draft:a", primary: { text: "", imageIds: [], fileIds: [], selections: [] } });
    finish(new Uint8Array([65]).buffer);
    await expect(reading).resolves.toMatchObject({ id: attachmentId, status: "ready", data: "QQ==" });
    await expect(controller.invoke("composer.resolve-attachment", { attachmentId })).rejects.toThrow("Unknown composer attachment");
    expect(controller.getSnapshot().drafts.attachments).toEqual([]);
  });

  it("rolls back earlier attachment resources when a later batch file is rejected", async () => {
    const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
    const revoke = vi.fn();
    URL.createObjectURL = vi.fn(() => "blob:batch"); URL.revokeObjectURL = revoke;
    try {
      const context = { kind: "no_project" as const, cwd: "/workspace" };
      const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
        { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "", images: [], files: [] },
      ] });
      const image = new File(["a"], "image.png", { type: "image/png" });
      Object.defineProperty(image, "arrayBuffer", { value: () => new Promise(() => {}) });
      const oversized = new File([], "large.txt", { type: "text/plain" });
      Object.defineProperty(oversized, "size", { value: 100 * 1024 * 1024 });
      await expect(controller.invoke("composer.attach", { files: [image, oversized] })).rejects.toThrow();
      expect(controller.getSnapshot().drafts.primary.imageIds).toEqual([]);
      expect(revoke).toHaveBeenCalledWith("blob:batch");
    } finally { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; }
  });

  it("imports only ready attachment values and rejects conflicting resource identities", async () => {
    const controller = new ApplicationController();
    const attachment = { id: "ready", kind: "file" as const, name: "note.txt", mediaType: "text/plain", status: "ready" as const, data: "QQ==" };
    await controller.invoke("composer.import-attachments", { attachments: [attachment] });
    await expect(controller.invoke("composer.import-attachments", { attachments: [{ ...attachment, data: "Qg==" }] })).rejects.toThrow("conflict");
    expect(await controller.invoke("composer.resolve-attachment", { attachmentId: "ready" })).toMatchObject({ data: "QQ==" });
    await controller.invoke("composer.release-attachments", { attachmentIds: ["ready"] });
    await expect(controller.invoke("composer.resolve-attachment", { attachmentId: "ready" })).rejects.toThrow("Unknown composer attachment");
  });

  it.each(["send", "queue", "steer"] as const)("submits owned attachment bytes through %s and retains them on failure", async mode => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const send = vi.fn().mockRejectedValue(new Error("delivery failed"));
    window.wuu = { startTurn: send, queueTurn: send, steerTurn: send } as unknown as WuuDesktopApi;
    const thread = { id: "thread", cwd: context.cwd, preview: "", status: mode === "send" ? "idle" : "in_progress", model_provider: "", turns: mode === "send" ? [] : [{ id: "active", status: "in_progress", items: [] }] } as never;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, thread, activeSessionTabID: "thread:thread", sessionTabs: [
      { id: "thread:thread", kind: "thread", threadID: "thread", context, title: "Thread", prompt: "", images: [], files: [{ id: "file", filename: "note.txt", media_type: "text/plain", data: "QQ==" }] },
    ] });
    expect(await settleSubmission(controller, await controller.invoke("composer.submit", { ownerTabId: "thread:thread", mode }))).toMatchObject({ phase: "failed", error: "delivery failed" });
    const args = send.mock.calls[0];
    expect(args[mode === "send" ? 3 : mode === "queue" ? 4 : 5]).toEqual([{ filename: "note.txt", media_type: "text/plain", data: "QQ==" }]);
    expect(controller.getSnapshot().drafts.primary.fileIds).toEqual(["file"]);
  });

  it.each(["resolved", "rejected"] as const)("reselects source transport and retains latest draft after a superseded switch %s", async outcome => {
    window.wuu = {} as WuuDesktopApi;
    const source = { kind: "project" as const, project_id: "a", cwd: "/a" };
    const target = { kind: "project" as const, project_id: "b", cwd: "/b" };
    let finishTarget!: (value: never) => void;
    let rejectTarget!: (error: Error) => void;
    const select = vi.spyOn(RuntimeLoader, "selectRuntimeContext").mockImplementation(async context => {
      if (context.cwd === "/b") return new Promise((resolve, reject) => { finishTarget = resolve; rejectTarget = reject; });
      return { projects: [], active_context: source } as never;
    });
    const configure = vi.spyOn(RuntimeLoader, "loadRuntimeConfiguration").mockResolvedValue({});
    try {
      const controller = new ApplicationController({ ...initialState, activeContext: source, activeSessionTabID: "draft:a", sessionTabs: [
        { id: "draft:a", kind: "draft", context: source, title: "A", createdAt: 1, prompt: "before", images: [], files: [] },
        { id: "draft:b", kind: "draft", context: target, title: "B", createdAt: 2, prompt: "destination", images: [], files: [] },
      ] });
      const leaving = controller.invoke("tab.select", { tabId: "draft:b" });
      await controller.invoke("composer.set-draft", { text: "latest source" });
      await controller.invoke("tab.select", { tabId: "draft:a" });
      expect(select).toHaveBeenLastCalledWith(source);
      if (outcome === "resolved") finishTarget({ projects: [], active_context: target } as never);
      else rejectTarget(new Error("retired transport failed"));
      await leaving;
      expect(controller.getSnapshot().tabs.activeTabId).toBe("draft:a");
      expect(controller.getSnapshot().composer.draftText).toBe("latest source");
    } finally { select.mockRestore(); configure.mockRestore(); }
  });

  it("does not report a retired draft selection failure after source recovery finishes", async () => {
    window.wuu = {} as WuuDesktopApi;
    const source = { kind: "project" as const, project_id: "a", cwd: "/a" };
    const target = { kind: "project" as const, project_id: "b", cwd: "/b" };
    let finishRecovery!: (value: never) => void;
    let recoveryStarted!: () => void;
    const recovering = new Promise<void>(resolve => { recoveryStarted = resolve; });
    const select = vi.spyOn(RuntimeLoader, "selectRuntimeContext")
      .mockRejectedValueOnce(new Error("retired selection failed"))
      .mockImplementationOnce(() => new Promise(resolve => { finishRecovery = resolve; recoveryStarted(); }))
      .mockResolvedValue({ projects: [], active_context: source } as never);
    const configure = vi.spyOn(RuntimeLoader, "loadRuntimeConfiguration").mockResolvedValue({});
    try {
      const controller = new ApplicationController({ ...initialState, activeContext: source, activeSessionTabID: "draft:a", sessionTabs: [
        { id: "draft:a", kind: "draft", context: source, title: "A", createdAt: 1, prompt: "retained", images: [], files: [] },
        { id: "draft:b", kind: "draft", context: target, title: "B", createdAt: 2, prompt: "destination", images: [], files: [] },
      ] });
      const leaving = controller.invoke("tab.select", { tabId: "draft:b" });
      await recovering;
      await controller.invoke("tab.select", { tabId: "draft:a" });
      finishRecovery({ projects: [], active_context: source } as never);
      await leaving;
      expect(controller.getSnapshot().tabs.activeTabId).toBe("draft:a");
      expect(controller.getSnapshot().composer.draftText).toBe("retained");
      expect(controller.getSnapshot().tabs.pending).toBeUndefined();
    } finally { select.mockRestore(); configure.mockRestore(); }
  });

  it.each([false, true])("fences a checkpoint navigation when its generation retires (lifecycle=%s)", async lifecycle => {
    const source = { kind: "project" as const, project_id: "a", cwd: "/a" };
    const target = { kind: "project" as const, project_id: "b", cwd: "/b" };
    let finish!: (value: unknown) => void;
    const resume = vi.fn(() => new Promise(resolve => { finish = resolve; }));
    window.wuu = { resumeThread: resume } as unknown as WuuDesktopApi;
    const select = vi.spyOn(RuntimeLoader, "selectRuntimeContext").mockResolvedValue({ projects: [], active_context: target });
    const configure = vi.spyOn(RuntimeLoader, "loadRuntimeConfiguration").mockResolvedValue({ activeContext: target, initialized: submissionInitialized });
    const catalog = vi.spyOn(RuntimeLoader, "loadRuntimeThreadList").mockResolvedValue([]);
    const controller = new ApplicationController({ ...initialState, activeContext: source, initialized: submissionInitialized });
    const generation = new AbortController();
    try {
      const navigation = controller.restoreNavigationIntent({ id: "handoff", threadId: "target", context: target }, generation.signal);
      await vi.waitFor(() => expect(resume).toHaveBeenCalledOnce());
      generation.abort(lifecycle ? new PluginLifecycleCancellationError() : undefined);
      finish({ thread: { id: "target", cwd: "/b", turns: [] } });
      await expect(navigation).rejects.toThrow();
      expect(controller.getSnapshot().tabs.pending).toBeUndefined();
      expect(controller.getState().activeContext).toEqual(source);
      expect(controller.getState().thread).toBeUndefined();
      expect(select).toHaveBeenCalledOnce();
    } finally { select.mockRestore(); configure.mockRestore(); catalog.mockRestore(); }
  });

  it("reports a current draft navigation failure and retains the source draft", async () => {
    window.wuu = {} as WuuDesktopApi;
    const source = { kind: "project" as const, project_id: "a", cwd: "/a" };
    const target = { kind: "project" as const, project_id: "b", cwd: "/b" };
    const failure = new Error("current transport failed");
    const select = vi.spyOn(RuntimeLoader, "selectRuntimeContext").mockImplementation(async context => {
      if (context.cwd === target.cwd) throw failure;
      return { projects: [], active_context: source } as never;
    });
    try {
      const controller = new ApplicationController({ ...initialState, activeContext: source, activeSessionTabID: "draft:a", sessionTabs: [
        { id: "draft:a", kind: "draft", context: source, title: "A", createdAt: 1, prompt: "retained", images: [], files: [] },
        { id: "draft:b", kind: "draft", context: target, title: "B", createdAt: 2, prompt: "destination", images: [], files: [] },
      ] });
      await expect(controller.invoke("tab.select", { tabId: "draft:b" })).rejects.toBe(failure);
      expect(select).toHaveBeenLastCalledWith(source);
      expect(controller.getSnapshot().tabs.activeTabId).toBe("draft:a");
      expect(controller.getSnapshot().composer.draftText).toBe("retained");
      expect(controller.getSnapshot().tabs.pending).toBeUndefined();
    } finally { select.mockRestore(); }
  });

  it("creates a separate draft during admission without stealing focus on completion", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    let finish!: (result: unknown) => void;
    window.wuu = { renameThread: vi.fn().mockResolvedValue({}), startThread: () => new Promise(resolve => { finish = resolve; }),
      startTurn: vi.fn(async () => ({ turn: { id: "sent", status: "in_progress", items: [] } })) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "first", images: [], files: [] },
    ] });
    await controller.invoke("composer.set-draft", { text: "edited before admission" });
    const sending = controller.invoke("composer.submit", { ownerTabId: controller.getState().activeSessionTabID });
    expect(controller.getSnapshot().navigationWorkspace.pendingConversations).toMatchObject([{ id: "draft:a", title: "edited before admission" }]);
    const next = await controller.invoke("tab.new", {});
    expect(next.tabId).not.toBe("draft:a");
    await controller.invoke("composer.set-draft", { text: "next" });
    finish({ thread: { id: "created", model_provider: "", preview: "", updated_at: "2026-10-24T00:00:00Z", cwd: context.cwd, turns: [], status: "idle" } });
    await settleSubmission(controller, await sending);
    expect(controller.getSnapshot().tabs.activeTabId).toBe(next.tabId);
    expect(controller.getSnapshot().composer.draftText).toBe("next");
    expect(controller.getSnapshot().tabs.items.find(tab => tab.threadId === "created")?.draftText).toBe("");
  });


  it("keeps pending attachment ownership across draft navigation and rejects stale checkpoints", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "", images: [], files: [] },
      { id: "draft:b", kind: "draft", context, title: "B", createdAt: 2, prompt: "", images: [], files: [] },
    ] });
    let finish!: (bytes: ArrayBuffer) => void;
    const file = new File(["document"], "note.txt", { type: "text/plain" });
    Object.defineProperty(file, "arrayBuffer", { value: () => new Promise<ArrayBuffer>(resolve => { finish = resolve; }) });
    const attached = await controller.invoke("composer.attach", { files: [file] });
    const id = attached.attachments[0].id;
    const draft = { text: "with file", imageIds: [], fileIds: [id], selections: [] };
    await controller.invoke("composer.checkpoint", { activeTabId: "draft:a", primary: draft });
    await controller.invoke("tab.select", { tabId: "draft:b" });
    await expect(controller.invoke("composer.checkpoint", { activeTabId: "draft:a", primary: draft })).rejects.toThrow("Draft owner changed");
    finish(new Uint8Array([65]).buffer);
    const resolved = await controller.invoke("composer.resolve-attachment", { attachmentId: id });
    expect(resolved).toMatchObject({ status: "ready", data: "QQ==" });
    await controller.invoke("tab.select", { tabId: "draft:a" });
    expect(controller.getSnapshot().drafts.primary.fileIds).toEqual([id]);
    expect(controller.getSnapshot().drafts.primary.text).toBe("with file");
    expect(Object.isFrozen(controller.getSnapshot().drafts.attachments[0])).toBe(true);
  });

  it("moves between draft tabs without dropping attachments or newer text", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const image = { id: "image", media_type: "image/png", data: "abc" };
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "a", images: [image], files: [] },
      { id: "draft:b", kind: "draft", context, title: "B", createdAt: 2, prompt: "b", images: [], files: [] },
    ] });
    await controller.invoke("composer.set-draft", { text: "new a" });
    await controller.invoke("tab.select", { tabId: "draft:b" });
    expect(controller.getSnapshot().composer.draftText).toBe("b");
    await controller.invoke("tab.select", { tabId: "draft:a" });
    expect(controller.getSnapshot().composer.draftText).toBe("new a");
    expect(controller.getSnapshot().tabs.items[0].hasAttachments).toBe(true);
    expect(controller.getState().sessionTabs[0]).toMatchObject({ images: [image] });
  });

  it("keeps the active tab when loading its close destination fails", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    window.wuu = { resumeThread: vi.fn().mockRejectedValue(new Error("resume failed")) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [
      { id: "draft:a", kind: "draft", context, title: "A", createdAt: 1, prompt: "retain", images: [], files: [] },
      { id: "thread:b", kind: "thread", context, title: "B", threadID: "b", prompt: "", images: [], files: [] },
    ] });
    await expect(controller.invoke("tab.close", { tabId: "draft:a" })).rejects.toThrow("resume failed");
    expect(controller.getSnapshot().tabs.activeTabId).toBe("draft:a");
    expect(controller.getSnapshot().tabs.items).toHaveLength(2);
    expect(controller.getSnapshot().tabs.pending).toBeUndefined();
  });

  it("retains catalog detail across section changes until explicitly closed", async () => {
    const controller = new ApplicationController();
    await controller.invoke("catalog.select-plugin", { pluginId: "sample" });
    await controller.invoke("catalog.select-section", { section: "skills" });
    await controller.invoke("navigation.show-section", { section: "catalog" });
    expect(controller.getSnapshot().navigation).toMatchObject({ section: "catalog", catalogSection: "skills", catalogPluginId: "sample" });
    await controller.invoke("navigation.show-section", { section: "conversations" });
    expect(controller.getSnapshot().navigation.catalogPluginId).toBe("sample");
    await controller.invoke("catalog.select-plugin", { pluginId: "" });
    expect(controller.getSnapshot().navigation.catalogPluginId).toBe("");
  });
  it("rejects unknown commands and protects nested public snapshot values", async () => {
    const controller = new ApplicationController();
    const snapshot = controller.getSnapshot();
    expect(Reflect.set(snapshot.composer.model!, "label", "Injected")).toBe(false);
    expect(Object.isFrozen(snapshot.composer.availableSubmissionModes)).toBe(true);
    await expect(controller.invoke("missing.action" as "runtime.refresh", {})).rejects.toThrow("Unknown application action");
    expect(controller.getSnapshot()).toBe(snapshot);
  });
  it("refreshes the local activation lifetime after successful connection restoration while retaining drafts", async () => {
    let restore!: () => Promise<void>;
    const initialized = { extension_inventory: [] };
    const initialize = vi.fn().mockRejectedValueOnce(new Error("restore failed")).mockResolvedValue(initialized);
    window.wuu = {
      onRuntimeRestore: (listener: () => Promise<void>) => { restore = listener; return () => {}; },
      onServerEvent: () => () => {},
      listProjects: async () => ({ projects: [] }), initialize, listUserQuestions: vi.fn().mockResolvedValue({ questions: [] }),
      listAllThreads: async () => ({ threads: [] }), listArchivedThreads: async () => ({ threads: [] }),
    } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: initialized as never });
    await controller.invoke("composer.set-draft", { text: "Survive reconnect" });
    const stop = controller.start();
    try {
      await expect(restore()).rejects.toThrow("restore failed");
      expect(controller.getState().runtimeConnectionGeneration ?? 0).toBe(0);
      await restore();
      expect(controller.getState().runtimeConnectionGeneration).toBe(1);
      expect(window.wuu.listUserQuestions).toHaveBeenCalledTimes(2);
      expect(controller.getSnapshot().composer.draftText).toBe("Survive reconnect");
      await restore();
      expect(controller.getState().runtimeConnectionGeneration).toBe(2);
    } finally { stop(); }
  });

  // Native shutdown must await accepted resource cleanup, including a terminal
  // whose stop request outlives the last mounted application consumer.
  it("waits for asynchronous terminal cleanup after its last consumer stops", async () => {
    let finish!: () => void;
    let stopping!: () => void;
    const stopStarted = new Promise<void>(resolve => { stopping = resolve; });
    window.wuu = {
      onServerEvent: () => () => {},
      listUserQuestions: async () => ({ questions: [] }),
      startTerminalSession: async () => ({ id: "terminal" }),
      stopTerminalSession: () => { stopping(); return new Promise<void>(resolve => { finish = resolve; }); },
    } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized });
    const stop = controller.start();
    await controller.terminals.start({ cwd: "/fixture", cols: 80, rows: 24 });
    stop();
    let settled = false;
    const cleanup = controller.flushCleanup().then(() => { settled = true; });
    await stopStarted;
    expect(settled).toBe(false);
    finish();
    await cleanup;
    expect(settled).toBe(true);
  });

  it("publishes the canonical state to every subscriber without duplicating it", () => {
    const controller = new ApplicationController();
    const changed = vi.fn();
    controller.subscribe(changed);
    const before = controller.getSnapshot();
    expect(controller.getSnapshot()).toBe(before);
    controller.updateState(current => ({ ...current, status: "connection failed" }));
    expect(controller.getSnapshot()).not.toBe(before);
    expect(controller.getSnapshot().connection.message).toBe("connection failed");
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("does not apply an old generation's delayed thread selection", async () => {
    let resolve!: (value: unknown) => void;
    window.wuu = { resumeThread: vi.fn(() => new Promise(done => { resolve = done; })) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController();
    const lifetime = new AbortController();
    const selecting = controller.invoke("thread.select", { threadId: "old" }, { signal: lifetime.signal });
    lifetime.abort();
    resolve({ thread: { id: "old", title: "Old", turns: [] } });
    await expect(selecting).rejects.toThrow();
    expect(controller.getSnapshot().conversation.threadId).toBeUndefined();
  });

  it("does not replay a failed send and keeps its draft", async () => {
    const send = vi.fn(async () => { throw new Error("uncertain delivery"); });
    window.wuu = { startTurn: send } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: { kind: "no_project", cwd: "/workspace" }, thread: { id: "thread", model_provider: "fixture", model: "fixture", preview: "", created_at: "", updated_at: "", cwd: "/workspace", turns: [], status: "idle" } as never, activeSessionTabID: "thread:thread", sessionTabs: [{ id: "thread:thread", kind: "thread", threadID: "thread", context: { kind: "no_project", cwd: "/workspace" }, title: "", prompt: "", images: [], files: [] }] });
    await controller.invoke("composer.set-draft", { text: "Keep me" });
    expect(await settleSubmission(controller, await controller.invoke("composer.submit", { ownerTabId: controller.getState().activeSessionTabID }))).toMatchObject({ phase: "failed", error: "uncertain delivery" });
    expect(send).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().composer.draftText).toBe("Keep me");
  });

  it("preserves the draft when creating a thread succeeds but submitting fails", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const send = vi.fn(async () => { throw new Error("uncertain delivery"); });
    window.wuu = { startThread: vi.fn(async () => ({ thread: { id: "created", model_provider: "fixture", model: "fixture", preview: "", created_at: "", updated_at: "", cwd: context.cwd, turns: [], status: "idle" } })), startTurn: send } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [{ id: "draft:a", kind: "draft", context, title: "", createdAt: 1, prompt: "", images: [], files: [] }] });
    await controller.invoke("composer.set-draft", { text: "Keep the first message" });
    expect(await settleSubmission(controller, await controller.invoke("composer.submit", { ownerTabId: controller.getState().activeSessionTabID }))).toMatchObject({ phase: "failed", error: "uncertain delivery" });
    expect(controller.getSnapshot().conversation.threadId).toBe("created");
    expect(controller.getSnapshot().composer.draftText).toBe("Keep the first message");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("keeps edits made during thread creation after the original draft is submitted", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    let created!: (value: unknown) => void;
    const send = vi.fn(async () => ({ turn: { id: "sent", status: "in_progress", started_at: "2026-10-24T00:00:00Z", items: [] } }));
    window.wuu = { startThread: vi.fn(() => new Promise(resolve => { created = resolve; })), startTurn: send } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, initialized: submissionInitialized, activeContext: context, activeSessionTabID: "draft:a", sessionTabs: [{ id: "draft:a", kind: "draft", context, title: "", createdAt: 1, prompt: "", images: [], files: [] }] });
    await controller.invoke("composer.set-draft", { text: "Original" });
    const submitting = controller.invoke("composer.submit", { ownerTabId: controller.getState().activeSessionTabID });
    await controller.invoke("composer.set-draft", { text: "Next message" });
    created({ thread: { id: "created", model_provider: "", cwd: context.cwd, preview: "", updated_at: "2026-10-24T00:00:00Z", turns: [], status: "idle" } });
    await settleSubmission(controller, await submitting);
    expect(send).toHaveBeenCalledWith("created", "Original", [], [], "standard", undefined, undefined, context, expect.any(String));
    expect(controller.getSnapshot().composer.draftText).toBe("Next message");
  });
  it("selects the target tab and restores its saved draft through the public action", async () => {
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    const first = { id: "first", cwd: context.cwd, turns: [], status: "idle" } as never;
    const second = { id: "second", cwd: context.cwd, turns: [], status: "idle" } as never;
    window.wuu = { resumeThread: vi.fn(async () => ({ thread: second })) } as unknown as WuuDesktopApi;
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread: first,
      threads: [first, second], activeSessionTabID: "thread:first", sessionTabs: [
        { id: "thread:first", kind: "thread", context, threadID: "first", title: "First", prompt: "First draft", images: [], files: [] },
        { id: "thread:second", kind: "thread", context, threadID: "second", title: "Second", prompt: "Second draft", images: [], files: [] },
      ] });
    await controller.invoke("composer.set-draft", { text: "Fresh outgoing draft" });
    await controller.invoke("thread.select", { threadId: "second" });
    expect(controller.getState().sessionTabs.find(tab => tab.id === "thread:first")).toMatchObject({ prompt: "Fresh outgoing draft" });
    expect(controller.getSnapshot().conversation.threadId).toBe("second");
    expect(controller.getSnapshot().composer.draftText).toBe("Second draft");
  });

});

// Background sessions stream through the same bridge as the visible one. Their
// tokens must not drive the shell at frame cadence, and unrelated publications
// must not replace snapshot fields whose content did not change.
describe("background streaming publication", () => {
  const context = { kind: "no_project" as const, cwd: "/fixture" };
  const thread = (id: string, turnID: string): Thread => ({ id, cwd: context.cwd, preview: "", model_provider: "fixture", model: "fixture", created_at: "", updated_at: "", status: "idle",
    turns: [{ id: turnID, status: "in_progress", items_view: "full", items: [{ id: `${turnID}-answer`, type: "agent_message", status: "in_progress", text: "" }] }] });
  const delta = (threadID: string, turnID: string, text: string) => ({ workdir: context.cwd, kind: "notification" as const,
    message: { jsonrpc: "2.0" as const, method: "item/agentMessage/delta", params: { thread_id: threadID, turn_id: turnID, item_id: `${turnID}-answer`, delta: text } } });

  it("routes a closed side chat's terminal boundary across workspaces without ingesting text deltas", async () => {
    let emit!: Parameters<WuuDesktopApi["onServerEvent"]>[0];
    window.wuu = { onServerEvent: (handler: typeof emit) => { emit = handler; return () => {}; } } as unknown as WuuDesktopApi;
    const parent = thread("main", "main-turn");
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread: parent, threads: [parent] });
    const stop = controller.start();
    try {
      const identity = { thread_id: "closed", parent_id: parent.id, placement: "side" };
      const send = (method: string, params: Record<string, unknown>) => emit({
        workdir: "/other/executor", kind: "notification", message: { method, params: { ...identity, ...params } },
      });
      send("turn/started", { turn: { id: "closed-turn", status: "in_progress" } });
      send("item/agentMessage/delta", { turn_id: "closed-turn", item_id: "reply", delta: "hidden body" });
      send("item/completed", { turn_id: "closed-turn", item: { id: "reply", type: "agent_message", status: "completed", terminal: true } });
      expect(controller.getState().thread?.side_chats).toEqual([expect.objectContaining({
        id: "closed", answer_ready: true, latest_completed_turn_id: "closed-turn",
      })]);
      expect(controller.getState().sideThreads).toEqual([]);
      expect(streamTextStore.get(streamTextKey("closed-turn", "reply", "text"))).toBeFalsy();
    } finally { stop(); streamTextStore.clearTurn("closed-turn"); }
  });

  it("publishes background session text at reading cadence while the visible session keeps frame cadence", async () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => frames.push(callback));
    let emit!: (event: Parameters<Parameters<NonNullable<WuuDesktopApi["onServerEvent"]>>[0]>[0]) => void;
    window.wuu = { onServerEvent: (handler: typeof emit) => { emit = handler; return () => {}; } } as unknown as WuuDesktopApi;
    const active = thread("active", "active-turn"), background = thread("background", "background-turn");
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread: active, threads: [active, background] });
    const stop = controller.start();
    // start() loads the runtime asynchronously; settle that publication first.
    await vi.advanceTimersByTimeAsync(0);
    let publications = 0;
    const off = controller.subscribe(() => { publications++; });
    try {
      for (const text of ["one ", "two ", "three "]) emit(delta(background.id, "background-turn", text));
      expect(publications).toBe(0);
      expect(frames).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(249);
      expect(publications).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(publications).toBe(1);
      expect(controller.getSnapshot().conversationWorkspace.threads.find(row => row.id === background.id)?.turns[0].items[0].text).toBe("one two three ");

      // Visible text for the session the user is reading updates immediately.
      emit(delta(active.id, "active-turn", "visible "));
      expect(publications).toBe(2);
      expect(controller.getSnapshot().conversation.turns[0].items[0].text).toBe("visible ");
      emit(delta(background.id, "background-turn", "four "));
      expect(publications).toBe(2);
      await vi.advanceTimersByTimeAsync(250);
      expect(publications).toBe(3);
      expect(controller.getSnapshot().conversationWorkspace.threads.find(row => row.id === background.id)?.turns[0].items[0].text).toBe("one two three four ");
    } finally {
      off(); stop(); raf.mockRestore(); vi.useRealTimers();
      streamTextStore.clearTurn("active-turn"); streamTextStore.clearTurn("background-turn");
    }
  });

  it("retains snapshot fields whose content did not change across unrelated publications", async () => {
    const active = thread("active", "active-turn");
    const controller = new ApplicationController({ ...initialState, activeContext: context, thread: active, threads: [active],
      projects: [{ id: "project", path: "/project", name: "Project", created_at: "", updated_at: "" }] });
    const before = controller.getSnapshot();
    controller.setSettings(true);
    const after = controller.getSnapshot();
    expect(after).not.toBe(before);
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.settings.open).toBe(true);
    expect(after.workspaces).toBe(before.workspaces);
    expect(after.tabs).toBe(before.tabs);
    expect(after.navigation).toBe(before.navigation);
    expect(after.conversationWorkspace).toBe(before.conversationWorkspace);
    expect(after.conversation).toBe(before.conversation);
    expect(after.activities).toBe(before.activities);
    await controller.invoke("composer.set-draft", { text: "typing" });
    expect(controller.getSnapshot().composer.draftText).toBe("typing");
    expect(controller.getSnapshot().conversation).toBe(before.conversation);
  });
});
