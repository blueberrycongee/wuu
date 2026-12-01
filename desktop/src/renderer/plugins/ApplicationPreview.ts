import { createImmutableSnapshotProjector } from "./ImmutableSnapshot";
import type { ApplicationPreviewActionMapV1, ApplicationPreviewWorkspaceV1 } from "../../../../packages/plugin-sdk/src/ui-preview";
import type { Thread } from "../../shared/protocol";
import { validPdfSelectionReference } from "../PdfSelection";
import { clearWorkspacePreviewScroll, readWorkspacePreviewRecovery, writeWorkspacePreviewRecovery } from "../WorkspacePreviewRecovery";
import { collectTurnArtifacts } from "../ArtifactOutputs";
import type { TurnFileDiffSelection } from "../TurnFileDiffTypes";
import { closeViewTab, closeViewTabsWhere, focusViewTab, openViewTab, reorderViewTabs,
  workspaceArtifactViewTab, workspaceDiffViewTab, workspaceFileViewTab, workspacePluginViewTab,
  workspaceToolViewTab, WORKSPACE_CONVERSATION_TAB_ID, type WorkspaceViewTabsState, type WorkspaceSideChatViewTab } from "../WorkspaceViewTabs";

type PreviewTabs = Pick<ApplicationPreviewWorkspaceV1, "sideChatFocusRequest" | "tabs" | "activeTabId" | "activeFileTabId" | "conversationOpen" | "conversationSelected">;

const actions = new Set<keyof ApplicationPreviewActionMapV1>([
  "preview.open-file", "preview.open-diff", "preview.open-artifact", "preview.open-tool", "preview.open-plugin",
  "preview.new-tab", "preview.focus-tab", "preview.close-tab", "preview.close-tabs", "preview.reorder-tab",
  "preview.open-conversation", "preview.close-conversation", "preview.show-conversation",
]);
export function isApplicationPreviewAction(action: string): action is keyof ApplicationPreviewActionMapV1 {
  return actions.has(action as keyof ApplicationPreviewActionMapV1);
}

/** Resource tabs survive selected UI replacement; geometry and DOM focus do not. */
export class ApplicationPreview {
  private state: WorkspaceViewTabsState = readWorkspacePreviewRecovery();
  private conversationOpen = true;
  private snapshot: PreviewTabs;
  private readonly immutable = createImmutableSnapshotProjector();
  private parentThreadID?: string;
  private readonly lastSideTab = new Map<string, string>();
  private focusSequence = 0;
  private sideChatFocusRequest?: PreviewTabs["sideChatFocusRequest"];
  constructor(private readonly host: { artifacts?: () => import("../../../../packages/plugin-sdk/src/ui-artifacts").ApplicationArtifactsV1; getThreads: () => readonly Thread[]; changed: () => void; closeSideChat?: (tab: WorkspaceSideChatViewTab) => void }) {
    this.snapshot = this.project(this.state, true);
  }

  getSnapshot(parentThreadID: string | null | undefined = this.parentThreadID): PreviewTabs {
    const parent = parentThreadID ?? undefined;
    if (parent !== this.parentThreadID) {
      const previous = this.state;
      const previousTab = previous.tabs.find(tab => tab.id === previous.activeTabID);
      const leavingSide = previousTab?.kind === "side-chat" && previousTab.parentThreadID !== parent;
      const sideTabsChanged = this.state.tabs.some(tab => tab.kind === "side-chat"
        && (tab.parentThreadID === this.parentThreadID || tab.parentThreadID === parent));
      this.parentThreadID = parent;
      this.sideChatFocusRequest = undefined;
      if (!sideTabsChanged && !leavingSide) return this.snapshot;
      const returning = parent && this.lastSideTab.get(parent);
      if (leavingSide) {
        this.lastSideTab.set(previousTab.parentThreadID, previousTab.id);
        this.state = focusViewTab(previous, this.lastVisibleTab(previous));
      }
      if (parent && returning) {
        this.state = focusViewTab(this.state, returning);
        this.lastSideTab.delete(parent);
      }
      if (this.state !== previous) writeWorkspacePreviewRecovery(this.state);
      this.snapshot = this.project(this.state, this.conversationOpen);
    }
    return this.snapshot;
  }

  private lastVisibleTab(state: WorkspaceViewTabsState): string | undefined {
    return state.activationHistory.findLast(id => state.tabs.some(tab => tab.id === id
      && (tab.kind !== "side-chat" || tab.parentThreadID === this.parentThreadID)));
  }

  sideChatForSelection(parentThreadID: string): WorkspaceSideChatViewTab | undefined {
    const { tabs, activeTabID, activationHistory } = this.state;
    const active = tabs.find(tab => tab.id === activeTabID);
    if (active?.kind === "new") return undefined;
    if (active?.kind === "side-chat" && active.parentThreadID === parentThreadID) return active;
    const candidates = tabs.filter((tab): tab is WorkspaceSideChatViewTab => tab.kind === "side-chat" && tab.parentThreadID === parentThreadID);
    const lastId = activationHistory.findLast(id => candidates.some(tab => tab.id === id));
    return candidates.find(tab => tab.id === lastId);
  }

  openSideChat(tab: WorkspaceSideChatViewTab, activate = true): void {
    if (activate) this.sideChatFocusRequest = Object.freeze({ id: ++this.focusSequence, tabId: tab.id });
    this.update(openViewTab(this.state, tab, { activate, replaceActiveNewTab: activate }));
  }

  bindSideChat(tabID: string, threadID: string): void {
    const existing = this.state.tabs.find(tab => tab.id === tabID);
    if (existing?.kind !== "side-chat") return;
    this.update({ ...this.state, tabs: this.state.tabs.map(tab => tab === existing ? { ...existing, threadID } : tab) });
  }

  /** A reconnect may miss deletion/promotion. Limit cleanup to bound tabs that
   * existed at request time; draft tabs and newly opened tabs belong to the user. */
  captureSideChatRestore(): (parents: readonly Thread[]) => void {
    const before = new Set(this.state.tabs);
    return parents => {
      const byID = new Map(parents.map(parent => [parent.id, parent]));
      this.closeTabs(this.state.tabs.flatMap(tab => {
        if (tab.kind !== "side-chat" || !tab.threadID || !before.has(tab)) return [];
        const parent = byID.get(tab.parentThreadID);
        return !parent || parent.side_chats && !parent.side_chats.some(side => side.id === tab.threadID) ? [tab.id] : [];
      }));
    };
  }

  removeSideChat(threadID: string, includeChildren = false): void {
    this.closeTabs(this.state.tabs.flatMap(tab => tab.kind === "side-chat" && (tab.threadID === threadID || (includeChildren && tab.parentThreadID === threadID)) ? [tab.id] : []));
  }

  private update(state: WorkspaceViewTabsState, conversationOpen = this.conversationOpen): void {
    if (state === this.state && conversationOpen === this.conversationOpen) return;
    if (this.sideChatFocusRequest?.tabId !== state.activeTabID) this.sideChatFocusRequest = undefined;
    this.state = state;
    this.conversationOpen = conversationOpen;
    this.snapshot = this.project(state, conversationOpen);
    writeWorkspacePreviewRecovery(state);
    this.host.changed();
  }

  private project(state: WorkspaceViewTabsState, conversationOpen: boolean): PreviewTabs {
    const tabs = state.tabs.filter(tab => tab.kind !== "side-chat" || tab.parentThreadID === this.parentThreadID);
    const conversationSelected = state.activeTabID === WORKSPACE_CONVERSATION_TAB_ID;
    // Keep the last resource available to the dock while the expanded strip
    // uses the same selection history for conversations and resources.
    const activeTabId = state.activeTabID === undefined || tabs.some(tab => tab.id === state.activeTabID)
      ? state.activeTabID : this.lastVisibleTab(state);
    // Inputs are data-only; no origin WeakRef or render callbacks enter this owner.
    const projectedTabs = this.immutable(tabs);
    const previous = this.snapshot?.tabs;
    const unchanged = previous?.length === projectedTabs.length && projectedTabs.every((tab, index) => tab === previous[index]);
    return Object.freeze({ tabs: unchanged ? previous : projectedTabs,
      sideChatFocusRequest: this.sideChatFocusRequest, activeTabId, activeFileTabId: state.activeFileTabID, conversationOpen, conversationSelected });
  }

  private closeTabs(tabIds: readonly string[]): void {
    if (!tabIds.length) return;
    const closed = this.state.tabs.filter(tab => tabIds.includes(tab.id));
    for (const tab of closed) {
      if (tab.kind === "file") clearWorkspacePreviewScroll(tab.id);
      if (tab.kind === "side-chat" && this.lastSideTab.get(tab.parentThreadID) === tab.id) this.lastSideTab.delete(tab.parentThreadID);
    }
    const state = closeViewTabsWhere(this.state, tab => tabIds.includes(tab.id));
    if (state.activeTabID !== undefined) {
      this.update(state);
    } else if (!this.conversationOpen && state.tabs.length > 0) {
      this.update(focusViewTab(state, state.tabs[state.tabs.length - 1].id));
    } else {
      this.update(focusViewTab(state, WORKSPACE_CONVERSATION_TAB_ID), true);
    }
    for (const tab of closed) if (tab.kind === "side-chat") this.host.closeSideChat?.(tab);
  }

  async invoke<Action extends keyof ApplicationPreviewActionMapV1>(action: Action,
    input: ApplicationPreviewActionMapV1[Action]["input"], signal?: AbortSignal): Promise<ApplicationPreviewActionMapV1[Action]["result"]> {
    signal?.throwIfAborted();
    let result: unknown;
    switch (action) {
      case "preview.open-file": {
        const { context, path } = input as ApplicationPreviewActionMapV1["preview.open-file"]["input"];
        const tab = workspaceFileViewTab({ context: { ...context }, path });
        if (tab.selection || tab.anchor) clearWorkspacePreviewScroll(tab.id);
        this.update(openViewTab(this.state, tab)); break;
      }
      case "preview.open-diff": {
        const { threadId, path, selection } = input as ApplicationPreviewActionMapV1["preview.open-diff"]["input"];
        if (selection.path !== path) throw new Error("Diff selection does not match its file");
        this.update(openViewTab(this.state, workspaceDiffViewTab({ threadID: threadId, path,
          selection: structuredClone(selection) as TurnFileDiffSelection }))); break;
      }
      case "preview.open-artifact": {
        const { threadId, artifactId, sha256, page } = input as ApplicationPreviewActionMapV1["preview.open-artifact"]["input"];
        const thread = this.host.getThreads().find(thread => thread.id === threadId);
        let artifact = thread?.turns.flatMap(collectTurnArtifacts).find(artifact => artifact.id === artifactId
          || sha256 !== undefined && artifact.uri === artifactId && artifact.sha256 === sha256);
        if (page !== undefined && (!Number.isSafeInteger(page) || page < 1)) throw new Error("Artifact page must be a positive integer");
        if (!artifact && validPdfSelectionReference({ start_page: page ?? 1, end_page: page ?? 1,
          artifact_uri: artifactId, artifact_sha256: sha256, artifact_thread_id: threadId })) {
          const artifacts = this.host.artifacts?.();
          if (!artifacts) throw new Error("Selected artifact loading is unavailable");
          const candidate = { id: artifactId, itemId: "", index: 0, placement: "inline" as const, type: "file" as const,
            name: "Document.pdf", mimeType: "application/pdf", uri: artifactId, sha256, locator:thread?.session_locator, delivered: true };
          const source = await artifacts.acquireSource({...candidate, threadId}, {signal});
          try {
            const response = await fetch(source.url, { headers: { Range: "bytes=0-0" }, signal });
            await response.body?.cancel(); signal?.throwIfAborted();
            if (response.ok && response.headers.get("Content-Type")?.split(";")[0] === "application/pdf") artifact = candidate;
          } finally { if (source.leaseId) artifacts.releaseSource(source.leaseId); }
        }
        if (!artifact || sha256 !== undefined && artifact.sha256 !== sha256) throw new Error("Artifact is unavailable or its snapshot changed");
        this.update(openViewTab(this.state, workspaceArtifactViewTab({ threadID: threadId, cwd: thread?.cwd,
          artifact: structuredClone({...artifact,locator:thread?.session_locator}), page, pageRequest: page === undefined ? undefined : crypto.randomUUID() }))); break;
      }
      case "preview.open-tool": {
        const { toolId, activate = true } = input as ApplicationPreviewActionMapV1["preview.open-tool"]["input"];
        this.update(openViewTab(this.state, workspaceToolViewTab(toolId), { activate, replaceActiveNewTab: activate })); break;
      }
      case "preview.open-plugin": {
        const value = input as ApplicationPreviewActionMapV1["preview.open-plugin"]["input"];
        this.update(openViewTab(this.state, workspacePluginViewTab({ id: value.entryId, pluginId: value.pluginId,
          generation: value.generation, view: value.viewTypeId, title: value.title, icon: value.icon && { ...value.icon } }), { replaceActiveNewTab: true })); break;
      }
      case "preview.new-tab": {
        const tabId = `new:${crypto.randomUUID()}`;
        this.update(openViewTab(this.state, { kind: "new", id: tabId })); result = { tabId }; break;
      }
      case "preview.focus-tab": {
        const { tabId } = input as ApplicationPreviewActionMapV1["preview.focus-tab"]["input"];
        if (tabId !== undefined && !this.state.tabs.some(tab => tab.id === tabId)) throw new Error(`Unknown preview tab: ${tabId}`);
        this.update(focusViewTab(this.state, tabId)); break;
      }
      case "preview.close-tab": {
        const { tabId } = input as ApplicationPreviewActionMapV1["preview.close-tab"]["input"];
        this.closeTabs([tabId]); break;
      }
      case "preview.close-tabs": {
        const { tabIds } = input as ApplicationPreviewActionMapV1["preview.close-tabs"]["input"];
        this.closeTabs(tabIds); break;
      }
      case "preview.reorder-tab": {
        const { tabId, overTabId } = input as ApplicationPreviewActionMapV1["preview.reorder-tab"]["input"];
        this.update(reorderViewTabs(this.state, tabId, overTabId)); break;
      }
      case "preview.open-conversation": this.update(this.state, true); break;
      case "preview.close-conversation": {
        let state = closeViewTab(this.state, WORKSPACE_CONVERSATION_TAB_ID);
        if (state.activeTabID === undefined && state.tabs.length > 0) state = focusViewTab(state, state.tabs[state.tabs.length - 1].id);
        this.update(state, false); break;
      }
      case "preview.show-conversation": this.update(focusViewTab(this.state, WORKSPACE_CONVERSATION_TAB_ID), true); break;
    }
    return result as ApplicationPreviewActionMapV1[Action]["result"];
  }
}
