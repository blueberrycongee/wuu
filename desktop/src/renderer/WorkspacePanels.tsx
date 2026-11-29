import type { UIRegisterFocusTargetV1 } from "../../../packages/plugin-sdk/src/ui";
import {
  type CSSProperties,
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  createContext,
  useContext,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { WorkspaceDocumentTurnDock } from "./WorkspaceDocumentTurnDock";
import {
  closestCenter,
  DndContext,
  DragOverlay,
  PointerSensor,
  useSensor,
  useSensors,
  type DragCancelEvent,
  type DragEndEvent,
  type DragStartEvent
} from "@dnd-kit/core";
import { restrictToHorizontalAxis } from "@dnd-kit/modifiers";
import { horizontalListSortingStrategy, SortableContext, useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useDropAnimation, useSortableTransition } from "./SortableMotion";
import { motionDurationMs } from "./motion";
import {
  createWindowResizeSettleScheduler,
  isWindowResizing,
} from "./WindowResizeState";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  FileDiff,
  FileText,
  FolderOpen,
  Globe,
  GripHorizontal,
  LayoutGrid,
  LoaderCircle,
  Maximize2,
  MessageCircle,
  Minimize2,
  PanelLeft,
  PanelLeftOpen,
  PanelRight,
  PanelRightOpen,
  Plus,
  ShieldCheck,
  Terminal,
  Trash2,
  X,
} from "./WuuIcons";
import type { RuntimeContext, Thread } from "../shared/protocol";
import {
  formatWorkspaceFileTarget,
  parseWorkspaceFileTarget,
  resolveWorkspaceFileTarget,
} from "./LinkTargets";
import { TurnFileDiffPanel } from "./TurnFileDiffPanel";
import { ArtifactPreview } from "./ArtifactOutputs";
import { WorkspaceBrowserPanel } from "./WorkspaceBrowserPanel";
import {
  WorkspaceFilePreview,
  WorkspaceFileTree,
  type WorkspaceFileDirtyState,
} from "./WorkspaceFiles";
import { WorkspaceReviewPanel } from "./WorkspaceReviewPanels";
import { confirmAction } from "./ConfirmDialog";
import { WorkspacePanelLoading } from "./LoadingViews";
import { WorkspacePanelEmpty } from "./WorkspacePanelEmpty";
import { WORKSPACE_CONVERSATION_TAB_ID, type WorkspaceFileViewTab, type WorkspaceViewTab } from "./WorkspaceViewTabs";
import { handleTabListKeyDown, useTabCloseFocusRestoration } from "./TabKeyboardNavigation";
import { useStripEnterReady, useTabExitRetention } from "./TabMotion";
import { translateCurrent, useI18n } from "./i18n";
import { TruncatedText } from "./TruncatedText";
import { Tooltip } from "./Tooltip";
import { ShellCanvasArtwork } from "./background/ShellCanvasArtwork";
import type { TranslationKey } from "./i18n/resources/zh-CN";
import { immutableHeaderSnapshot } from "./plugins/HeaderPresentation";
import { PluginIcon } from "./PublicIcon";
import type { ApplicationServiceV1, UICompositionV1 } from "../../../packages/plugin-sdk/src/ui";
import { PreviewContentProvider } from "./PreviewContentContext";
import { ConversationControlsProvider } from "./ConversationControlsContext";
import { ImagePreviewProvider } from "./ImagePreview";
import { ArtifactsProvider } from "./ArtifactsContext";
import { BrowserControlsProvider } from "./BrowserControlsContext";
import { TerminalControlsProvider } from "./TerminalControlsContext";
import { SideChatPanel } from "./SideChatPanel";
import { ThreadContextMenu } from "./ThreadContextMenu";
import { threadSessionTabID } from "./AppState";
import { FileSelectionProvider } from "./FileSelectionContext";
import { WorkspaceBrowserOpenContext, type WorkspaceBrowserOpenModifiers } from "./WorkspaceBrowserOpen";
import { showErrorToast } from "./Toast";
import { UIContributionErrorDisplayContext } from "./plugins/ApplicationShell";

export interface WorkspacePanelLayout {
  registerFocusTarget?: UIRegisterFocusTargetV1;
  open: boolean;
  covered?: boolean;
  toolsVisible?: boolean;
  runtimeControlsRef?: (element: HTMLDivElement | null) => void;
  present: boolean;
  prewarm?: boolean;
  globalized: boolean;
  sheetPhase?: "docked" | "arming" | "open" | "exiting" | "docking";
  onToggleGlobalize: () => void;
  canExitGlobalized?: boolean;
  browserOverlaySuppressed?: boolean;
  onDirtyFileTabsChange?: (dirty: boolean) => void;
  conversationTabVisible?: boolean;
  documentComposer?: boolean;
  pane: "primary" | "secondary";
}
const PreviewIconLoader = createContext<ApplicationServiceV1["catalog"]["loadIcon"] | undefined>(undefined);

export const WorkspaceRightPanel = memo(function WorkspaceRightPanel(props: WorkspacePanelLayout & {
  application: ApplicationServiceV1;
  slots: UICompositionV1;
}): JSX.Element {
  const { application, slots } = props;
  const ownerTabId = useSyncExternalStore(application.subscribe, () => application.getSnapshot().previewWorkspace.ownerTabId);
  const source = useMemo(() => ({ ownerTabId }), [ownerTabId]);
  const openURL = useCallback((url: string, modifiers?: WorkspaceBrowserOpenModifiers) => {
    void application.invoke("preview.open-url", { url, modifiers }).catch(showErrorToast);
  }, [application]);
  return <ConversationControlsProvider application={application} slots={slots} slotOwner="wuu.default-preview"><ArtifactsProvider application={application}><ImagePreviewProvider><FileSelectionProvider application={application} source={source}>
    <WorkspaceBrowserOpenContext.Provider value={openURL}>
      <PreviewContentProvider service={application.previewContent} slots={slots}>
        <BrowserControlsProvider service={application.browser}>
          <TerminalControlsProvider controls={application.terminals} appearance={application.settingsControls}>
              <PreviewIconLoader.Provider value={application.catalog.loadIcon}>
                <WorkspacePanelContent {...props} />
              </PreviewIconLoader.Provider>
          </TerminalControlsProvider>
        </BrowserControlsProvider>
      </PreviewContentProvider>
    </WorkspaceBrowserOpenContext.Provider>
  </FileSelectionProvider></ImagePreviewProvider></ArtifactsProvider></ConversationControlsProvider>;
});

type WorkspaceTerminalPanelComponent = typeof import("./WorkspaceTerminalPanel").WorkspaceTerminalPanel;

let cachedWorkspaceTerminalPanel: WorkspaceTerminalPanelComponent | undefined;
let workspaceTerminalPanelPromise: Promise<WorkspaceTerminalPanelComponent> | undefined;

function loadWorkspaceTerminalPanel(): Promise<WorkspaceTerminalPanelComponent> {
  if (cachedWorkspaceTerminalPanel) {
    return Promise.resolve(cachedWorkspaceTerminalPanel);
  }
  workspaceTerminalPanelPromise ??= import("./WorkspaceTerminalPanel").then(
    (module) => {
      cachedWorkspaceTerminalPanel = module.WorkspaceTerminalPanel;
      module.preloadWorkspaceTerminalRuntime();
      return module.WorkspaceTerminalPanel;
    },
    (error: unknown) => {
      workspaceTerminalPanelPromise = undefined;
      throw error;
    },
  );
  return workspaceTerminalPanelPromise;
}

export type WorkspacePanelView = "files" | "review" | "terminal" | "browser";

const WORKSPACE_TOOL_ITEMS: Array<{
  id: WorkspacePanelView;
  titleKey: TranslationKey;
}> = [
  { id: "files", titleKey: "workspace.tool.files" },
  { id: "review", titleKey: "workspace.tool.review" },
  { id: "terminal", titleKey: "workspace.tool.terminal" },
  { id: "browser", titleKey: "workspace.tool.browser" },
];

export const WORKSPACE_FILE_TREE_DEFAULT_WIDTH = 320;
export const WORKSPACE_FILE_TREE_MIN_WIDTH = 180;
export const WORKSPACE_FILE_TREE_MAX_WIDTH = 480;
// Code and prose need this much beside the tree; a narrower panel gives the
// document the whole width and keeps the tree one step away.
export const WORKSPACE_FILE_CONTENT_MIN_WIDTH = 360;
const WORKSPACE_FILE_TREE_COLLAPSE_THRESHOLD = 140;
const WORKSPACE_FILE_TREE_WIDTH_STEP = 24;
const WORKSPACE_TOOL_RAIL_COLLAPSED_KEY = "wuu.desktop.workspaceToolRailCollapsed";
const WORKSPACE_FILE_TREE_WIDTH_KEY = "wuu.desktop.fileTreeWidth";
const WORKSPACE_FILE_TREE_SIDE_KEY = "wuu.desktop.fileTreeSide";
const WORKSPACE_FILE_TREE_VISIBLE_KEY = "wuu.desktop.fileTreeVisible";
const WORKSPACE_PANEL_PREWARM_TIMEOUT_MS = 2_000;

type WorkspaceFileTreeSide = "left" | "right";

function scheduleIdleTask(callback: () => void, timeoutMs: number): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const idleCallbackID = window.requestIdleCallback(callback, { timeout: timeoutMs });
    return () => window.cancelIdleCallback(idleCallbackID);
  }
  const timeoutID = window.setTimeout(callback, Math.min(timeoutMs, 500));
  return () => window.clearTimeout(timeoutID);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function clampWorkspaceFileTreeWidth(
  width: number,
  panelWidth = Number.POSITIVE_INFINITY,
): number {
  if (!Number.isFinite(panelWidth) || panelWidth <= 0) {
    return clamp(width, WORKSPACE_FILE_TREE_MIN_WIDTH, WORKSPACE_FILE_TREE_MAX_WIDTH);
  }
  const maxForPanel = Math.max(
    WORKSPACE_FILE_TREE_MIN_WIDTH,
    Math.min(WORKSPACE_FILE_TREE_MAX_WIDTH, panelWidth - WORKSPACE_FILE_CONTENT_MIN_WIDTH),
  );
  return clamp(width, WORKSPACE_FILE_TREE_MIN_WIDTH, maxForPanel);
}

function initialWorkspaceFileTreeWidth(): number {
  if (typeof window === "undefined") {
    return WORKSPACE_FILE_TREE_DEFAULT_WIDTH;
  }
  const stored = Number(window.localStorage.getItem(WORKSPACE_FILE_TREE_WIDTH_KEY));
  if (!Number.isFinite(stored) || stored <= 0) {
    return WORKSPACE_FILE_TREE_DEFAULT_WIDTH;
  }
  return clampWorkspaceFileTreeWidth(stored);
}

function initialWorkspaceFileTreeSide(): WorkspaceFileTreeSide {
  if (typeof window === "undefined") {
    return "right";
  }
  return window.localStorage.getItem(WORKSPACE_FILE_TREE_SIDE_KEY) === "left" ? "left" : "right";
}

function initialWorkspaceFileTreeVisible(): boolean {
  if (typeof window === "undefined") {
    return true;
  }
  return window.localStorage.getItem(WORKSPACE_FILE_TREE_VISIBLE_KEY) !== "false";
}

function WorkspacePanelContent({
  application, slots, open, covered = false, toolsVisible = true, present, prewarm = false,
  globalized, sheetPhase = "docked", onToggleGlobalize, canExitGlobalized = true,
  browserOverlaySuppressed = false, onDirtyFileTabsChange, conversationTabVisible = false,
  documentComposer = false, pane, runtimeControlsRef, registerFocusTarget,
}: WorkspacePanelLayout & { application: ApplicationServiceV1; slots: UICompositionV1 }): JSX.Element {
  const { t } = useI18n();
  const [toolRailCollapsed, setToolRailCollapsed] = useState(
    () => window.localStorage.getItem(WORKSPACE_TOOL_RAIL_COLLAPSED_KEY) === "true",
  );
  const toggleToolRail = () => {
    const collapsed = !toolRailCollapsed;
    setToolRailCollapsed(collapsed);
    window.localStorage.setItem(WORKSPACE_TOOL_RAIL_COLLAPSED_KEY, String(collapsed));
  };
  const panelRef = useRef<HTMLElement>(null);
  const preview = useSyncExternalStore(application.subscribe, () => application.getSnapshot().previewWorkspace);
  const sessionTabId = useSyncExternalStore(application.subscribe, () => application.getSnapshot().tabs.activeTabId);
  const conversationActive = Boolean(conversationTabVisible && preview.conversationOpen !== false && preview.conversationSelected);
  const showSideCatalog = open && !conversationActive && !preview.tabs.some(tab => tab.id === preview.activeTabId && tab.kind !== "new");
  const sideCatalogParent = useSyncExternalStore(application.subscribe, () =>
    showSideCatalog ? application.getSnapshot().sideConversation.parentThreadId : undefined);
  const sideCatalogRevision = useSyncExternalStore(application.subscribe, () =>
    sideCatalogParent ? application.getSnapshot().sideConversation.catalogRevision : undefined);
  const hasBoundSideTabs = preview.tabs.some(tab => tab.kind === "side-chat" && tab.threadID);
  const showSideThreads = hasBoundSideTabs || Boolean(sideCatalogParent);
  const sideThreadByID = useSyncExternalStore(application.subscribe, useMemo(() => {
    let byID = new Map<string, Thread>();
    let previous: ReturnType<typeof application.getSnapshot>["conversationWorkspace"]["threads"] | undefined;
    return () => {
      const threads = showSideThreads ? application.getSnapshot().conversationWorkspace.threads : undefined;
      if (previous === threads) return byID;
      previous = threads;
      const sideThreads = threads?.filter(thread => thread.placement === "side") ?? [];
      if (sideThreads.length !== byID.size || sideThreads.some(thread => byID.get(thread.id) !== thread)) {
        byID = new Map(sideThreads.map(thread => [thread.id, thread as Thread]));
      }
      return byID;
    };
  }, [application, showSideThreads]));
  // Detach public immutable display data before using the existing mutable leaf renderers.
  const detached = useMemo(() => new WeakMap<object, WorkspaceViewTab>(), []);
  const previewTabs = useMemo(() => preview.tabs.map(tab => {
    let copy = detached.get(tab);
    if (!copy) {
      copy = structuredClone(tab) as WorkspaceViewTab;
      detached.set(tab, copy);
    }
    return copy;
  }), [detached, preview.tabs]);
  const tabs = useMemo(() => hasBoundSideTabs ? previewTabs.map(tab => {
    if (tab.kind !== "side-chat" || !tab.threadID) return tab;
    const thread = sideThreadByID.get(tab.threadID);
    return { ...tab, title: thread?.title || thread?.preview || undefined };
  }) : previewTabs, [previewTabs, hasBoundSideTabs, sideThreadByID]);
  const terminalBusy = useSyncExternalStore(application.subscribe, () =>
    application.getSnapshot().conversationWorkspace.threads.find(thread => thread.id === preview.threadId)?.status === "in_progress");
  const running = useSyncExternalStore(application.subscribe, () => application.getSnapshot().composer.running === true);
  const { activeContext, workspaceContext, browserActivity, browserDockTarget } = preview;
  const activeTabID = preview.activeTabId;
  const activeFileTabID = preview.activeFileTabId;
  const selectedFileTab = tabs.find(tab => tab.id === activeFileTabID);
  const selectedFilePath = selectedFileTab?.kind === "file" ? selectedFileTab.path : undefined;
  const browserNavigation = preview.browserNavigation;
  const onSelectTab = (tabId: string) => { void application.invoke("preview.focus-tab", { tabId }).catch(showErrorToast); };
  const onCloseTab = (tabId: string) => { void application.invoke("preview.close-tab", { tabId }).catch(showErrorToast); };
  const onOpenTool = (toolId: WorkspacePanelView) => {
    void application.invoke("preview.open-tool", { toolId })
      .then(() => application.invoke("navigation.reveal-region", { region: "auxiliary" }))
      .catch(showErrorToast);
  };
  const onShowTools = () => {
    void application.invoke("preview.new-tab", {})
      .then(() => application.invoke("navigation.reveal-region", { region: "auxiliary" }))
      .catch(showErrorToast);
  };
  const onReorderTabs = (tabId: string, overTabId: string) => { void application.invoke("preview.reorder-tab", { tabId, overTabId }).catch(showErrorToast); };
  const onOpenFile = useCallback((path: string, context = workspaceContext) => {
    if (context) void application.invoke("preview.open-file", { context, path }).catch(showErrorToast);
  }, [application, workspaceContext]);
  const conversationTab = useMemo(() => conversationTabVisible && preview.conversationOpen !== false ? {
    id: sessionTabId, title: preview.conversationTitle, active: preview.conversationSelected,
    closable: preview.conversationOpen === true,
    onSelect: () => { void application.invoke("preview.show-conversation", {}).catch(showErrorToast); },
  } : undefined, [application, conversationTabVisible, sessionTabId, preview.conversationOpen,
    preview.conversationTitle, preview.conversationSelected]);
  const documentContext = useMemo(() => ({ variant: "document", pane }), [pane]);
  const focusedComposer = documentComposer ? <DocumentTurnDock application={application} threadId={preview.threadId}
    cwd={workspaceContext?.cwd} onOpenFile={onOpenFile} onOpenConversation={() => {
      void application.invoke("navigation.reveal-region", { region: "primary" })
        .then(() => application.invoke("navigation.focus-composer", { tabId: sessionTabId }))
        .catch(showErrorToast);
    }}>
    <slots.Slot name="wuu.default-preview/application.composer" context={documentContext} />
  </DocumentTurnDock> : null;
  const selectedTabID = conversationActive ? WORKSPACE_CONVERSATION_TAB_ID : activeTabID;
  const visibleTabs = tabs;
  const activeTab = activeTabID ? visibleTabs.find((tab) => tab.id === activeTabID) : undefined;
  const showingPicker = !activeTab || activeTab.kind === "new";
  const activeSideTab = activeTab?.kind === "side-chat" ? activeTab : undefined;
  const sideOwner = activeSideTab?.threadID ? threadSessionTabID(activeSideTab.threadID) : activeSideTab?.id;
  const hasSideDraft = useSyncExternalStore(application.subscribe, () => Boolean(sideOwner && application.getSnapshot().drafts.sideChats?.[sideOwner]));
  const needsSideLoad = Boolean(activeSideTab?.threadID && sideOwner && (!hasSideDraft || !sideThreadByID.has(activeSideTab.threadID)));
  const [sideLoadFailed, setSideLoadFailed] = useState<string>();
  function loadSideTab(tab: NonNullable<typeof activeSideTab>): void {
    setSideLoadFailed(undefined);
    void application.invoke("side.open", { parentThreadId: tab.parentThreadID, threadId: tab.threadID })
      .catch(error => { setSideLoadFailed(tab.id); showErrorToast(error); });
  }
  useEffect(() => {
    if (open && !conversationActive && needsSideLoad && activeSideTab && sideLoadFailed !== activeSideTab.id) loadSideTab(activeSideTab);
  }, [open, conversationActive, needsSideLoad, activeSideTab?.id, sideLoadFailed]);
  const [sideMenu, setSideMenu] = useState<{ x: number; y: number; threadId: string; tabId: string }>();
  const removeSideChat = async (threadId: string, promote: boolean) => {
    if (!promote && !await confirmAction({
      title: t("sideThread.deleteTitle"), message: t("sideThread.deleteHint"), confirmLabel: t("common.delete"), tone: "danger",
    })) return false;
    await application.invoke(promote ? "side.promote" : "side.delete", { threadId });
    return true;
  };
  const terminalTabOpen = tabs.some((tab) => tab.kind === "terminal");
  // Latch after the terminal has been shown so a later tool tab does not
  // tear the pty down. Closing the terminal tab releases it.
  const [terminalMounted, setTerminalMounted] = useState(false);
  if (activeTab?.kind === "terminal" && !terminalMounted) {
    setTerminalMounted(true);
  } else if (!terminalTabOpen && terminalMounted) {
    setTerminalMounted(false);
  }
  const fileTabs = tabs.filter((tab): tab is WorkspaceFileViewTab => tab.kind === "file");
  const [dirtyFileTabIDs, setDirtyFileTabIDs] = useState<Set<string>>(() => new Set());
  const enterReady = useStripEnterReady();
  const tabEntries = useTabExitRetention(visibleTabs, (tab) => tab.id);
  const [draggingTabID, setDraggingTabID] = useState<string | undefined>(undefined);
  const [draggingTabWidth, setDraggingTabWidth] = useState<number | undefined>(undefined);
  const [fileTreeWidth, setFileTreeWidth] = useState(initialWorkspaceFileTreeWidth);
  const [fileTreeSide, setFileTreeSide] = useState<WorkspaceFileTreeSide>(initialWorkspaceFileTreeSide);
  const [fileTreeVisible, setFileTreeVisible] = useState(initialWorkspaceFileTreeVisible);
  // Too narrow for the tree beside a document: the document takes the panel
  // and the tree stays available through the Files tab.
  const [fileSplitStacked, setFileSplitStacked] = useState(false);
  const stackedFileView = fileSplitStacked && activeTab?.kind === "file";
  // The saved visibility is untouched; a stacked document only sets it aside.
  const fileTreeDocked = fileTreeVisible && !stackedFileView;
  // The Files tab is the tree itself; beside a document the tree follows the
  // saved choice.
  const fileTreeShown = activeTab?.kind === "files" || fileTreeDocked;
  const fileTreeBesideDocument = activeTab?.kind === "file" && fileTreeDocked;
  const moveFileTreeLabel = t(fileTreeSide === "right" ? "workspace.moveFileTreeLeft" : "workspace.moveFileTreeRight");
  const [draggingFileTree, setDraggingFileTree] = useState(false);
  const [fileTreeDropSide, setFileTreeDropSide] = useState<WorkspaceFileTreeSide | undefined>(undefined);
  const [bodyPrewarmed, setBodyPrewarmed] = useState(false);
  const fileTreePreferredWidthRef = useRef(fileTreeWidth);
  const fileTreeVisibleRef = useRef(fileTreeVisible);
  const fileTreeDockDragRef = useRef(false);
  const [resizingFileSplit, setResizingFileSplit] = useState(false);
  const fileSplitRef = useRef<HTMLDivElement>(null);
  const fileContentRef = useRef<HTMLElement>(null);
  const documentComposerRef = useRef<HTMLDivElement>(null);
  const artifactContentRef = useRef<HTMLDivElement>(null);
  const fileTreeRef = useRef<HTMLElement>(null);
  const fileTreeDragPreviewRef = useRef<HTMLDivElement>(null);
  const fileSplitResizeRef = useRef<{ startX: number; startTreeWidth: number } | null>(null);
  const tabSensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  const dropAnimation = useDropAnimation();
  const draggingTab = draggingTabID ? tabs.find((tab) => tab.id === draggingTabID) : undefined;
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const { requestFocusRestoration, tabListRef } = useTabCloseFocusRestoration(
    selectedTabID,
    [...(conversationTab ? [WORKSPACE_CONVERSATION_TAB_ID] : []), ...visibleTabs.map((tab) => tab.id)],
    addButtonRef,
  );
  useLayoutEffect(() => registerFocusTarget?.({
    focus: options => {
      const tab = tabListRef.current?.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
      if (!open || covered || !tab) return false;
      tab.focus(options); return true;
    },
    contains: element => panelRef.current?.contains(element) ?? false,
  }), [registerFocusTarget, open, covered, tabListRef]);

  useLayoutEffect(() => {
    const content = activeTab?.kind === "artifact" ? artifactContentRef.current : fileContentRef.current;
    const composer = documentComposerRef.current;
    if (!content || !composer) return;
    // Document annotations must remain above the floating composer's actual
    // footprint, including attachments and expanded input at larger font sizes.
    const measure = () => content.style.setProperty(
      "--workspace-document-composer-inset", `${composer.getBoundingClientRect().height + 16}px`,
    );
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(composer);
    return () => {
      observer?.disconnect();
      content.style.removeProperty("--workspace-document-composer-inset");
    };
  }, [Boolean(focusedComposer), activeTab?.kind, activeTab?.id, open, present]);
  // Keep the active tab visible after selection, opening and pane resizing.
  // Tabs retain their label/close lanes instead of collapsing to icons.
  useLayoutEffect(() => {
    const strip = tabListRef.current;
    if (!strip || !selectedTabID) {
      return undefined;
    }
    const reveal = (): void => {
      const tab = strip.querySelector<HTMLElement>(".workspace-tool-tab.active");
      if (!tab) {
        return;
      }
      const stripBox = strip.getBoundingClientRect();
      const tabBox = tab.getBoundingClientRect();
      if (tabBox.left < stripBox.left) {
        strip.scrollLeft -= stripBox.left - tabBox.left;
      } else if (tabBox.right > stripBox.right) {
        strip.scrollLeft += tabBox.right - stripBox.right;
      }
    };
    reveal();
    const timer = window.setTimeout(reveal, motionDurationMs("--motion-base", 180));
    const settle = createWindowResizeSettleScheduler(reveal);
    const observer = new ResizeObserver(() => {
      if (isWindowResizing()) settle.schedule();
      else reveal();
    });
    observer.observe(strip);
    const activeElement = strip.querySelector<HTMLElement>(".workspace-tool-tab.active");
    if (activeElement) observer.observe(activeElement);
    return () => {
      settle.cancel();
      window.clearTimeout(timer);
      observer.disconnect();
    };
  }, [selectedTabID, Boolean(conversationTab), tabListRef, visibleTabs.length]);

  useEffect(() => {
    if (!prewarm && !open) {
      return undefined;
    }
    return scheduleIdleTask(() => {
      void loadWorkspaceTerminalPanel().catch(() => undefined);
    }, WORKSPACE_PANEL_PREWARM_TIMEOUT_MS);
  }, [open, prewarm]);

  useEffect(() => {
    if (!prewarm || bodyPrewarmed || open) {
      return undefined;
    }
    return scheduleIdleTask(() => setBodyPrewarmed(true), WORKSPACE_PANEL_PREWARM_TIMEOUT_MS);
  }, [bodyPrewarmed, open, prewarm]);

  useEffect(() => {
    onDirtyFileTabsChange?.(dirtyFileTabIDs.size > 0);
  }, [dirtyFileTabIDs, onDirtyFileTabsChange]);

  useEffect(() => {
    window.localStorage.setItem(
      WORKSPACE_FILE_TREE_WIDTH_KEY,
      String(fileTreePreferredWidthRef.current),
    );
  }, []);

  // The split only exists once the body mounts; a panel that starts closed must
  // attach the fit observer when it opens, not keep the stored width forever.
  const bodyMounted = present || bodyPrewarmed || tabs.length > 0;

  useEffect(() => {
    const split = fileSplitRef.current;
    if (!split || typeof ResizeObserver === "undefined") {
      return undefined;
    }
    const splitElement = split;

    function fitFileTreeToPanel(): void {
      const panelWidth = splitElement.getBoundingClientRect().width;
      if (panelWidth <= 0) {
        return;
      }
      setFileSplitStacked(panelWidth < WORKSPACE_FILE_TREE_MIN_WIDTH + WORKSPACE_FILE_CONTENT_MIN_WIDTH);
      setFileTreeWidth((current) => {
        const next = clampWorkspaceFileTreeWidth(
          fileTreePreferredWidthRef.current,
          panelWidth,
        );
        return next === current ? current : next;
      });
    }

    const settle = createWindowResizeSettleScheduler(fitFileTreeToPanel);
    const observer = new ResizeObserver(() => {
      if (isWindowResizing()) {
        settle.schedule();
        return;
      }
      fitFileTreeToPanel();
    });
    observer.observe(splitElement);
    fitFileTreeToPanel();
    return () => {
      settle.cancel();
      observer.disconnect();
    };
  }, [bodyMounted]);

  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("resizing-workspace-file-split", resizingFileSplit);
    if (!resizingFileSplit) {
      return () => root.classList.remove("resizing-workspace-file-split");
    }

    function handlePointerMove(event: PointerEvent): void {
      const session = fileSplitResizeRef.current;
      if (!session) {
        return;
      }
      const panelWidth = fileSplitRef.current?.getBoundingClientRect().width;
      const nextWidth =
        session.startTreeWidth +
        (event.clientX - session.startX) * (fileTreeSide === "left" ? 1 : -1);
      if (nextWidth < WORKSPACE_FILE_TREE_COLLAPSE_THRESHOLD) {
        setFileTreeVisibility(false);
        return;
      }
      setFileTreeVisibility(true);
      setPreferredFileTreeWidth(nextWidth, panelWidth);
    }

    function finishResize(): void {
      fileSplitResizeRef.current = null;
      setResizingFileSplit(false);
    }

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", finishResize);
    window.addEventListener("pointercancel", finishResize);
    return () => {
      root.classList.remove("resizing-workspace-file-split");
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", finishResize);
      window.removeEventListener("pointercancel", finishResize);
    };
  }, [fileTreeSide, resizingFileSplit]);

  function resizeFileTreeBy(delta: number): void {
    const panelWidth = fileSplitRef.current?.getBoundingClientRect().width;
    setPreferredFileTreeWidth(fileTreeWidth + delta, panelWidth);
  }

  function setPreferredFileTreeWidth(width: number, panelWidth?: number): void {
    const preferredWidth = clampWorkspaceFileTreeWidth(width);
    fileTreePreferredWidthRef.current = preferredWidth;
    window.localStorage.setItem(WORKSPACE_FILE_TREE_WIDTH_KEY, String(preferredWidth));
    setFileTreeWidth(clampWorkspaceFileTreeWidth(preferredWidth, panelWidth));
  }

  function startFileSplitResize(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    fileSplitResizeRef.current = { startX: event.clientX, startTreeWidth: fileTreeWidth };
    setResizingFileSplit(true);
  }

  function handleFileSplitKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      resizeFileTreeBy(
        fileTreeSide === "right" ? WORKSPACE_FILE_TREE_WIDTH_STEP : -WORKSPACE_FILE_TREE_WIDTH_STEP,
      );
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      resizeFileTreeBy(
        fileTreeSide === "left" ? WORKSPACE_FILE_TREE_WIDTH_STEP : -WORKSPACE_FILE_TREE_WIDTH_STEP,
      );
    } else if (event.key === "Home") {
      event.preventDefault();
      resizeFileTreeBy(WORKSPACE_FILE_TREE_MAX_WIDTH);
    } else if (event.key === "End") {
      event.preventDefault();
      setFileTreeVisibility(false);
    }
  }

  function resetFileTreeWidth(): void {
    const panelWidth = fileSplitRef.current?.getBoundingClientRect().width;
    setPreferredFileTreeWidth(WORKSPACE_FILE_TREE_DEFAULT_WIDTH, panelWidth);
  }

  function moveFileTree(side: WorkspaceFileTreeSide): void {
    window.localStorage.setItem(WORKSPACE_FILE_TREE_SIDE_KEY, side);
    setFileTreeSide(side);
  }

  function setFileTreeVisibility(visible: boolean): void {
    if (fileTreeVisibleRef.current === visible) {
      return;
    }
    fileTreeVisibleRef.current = visible;
    window.localStorage.setItem(WORKSPACE_FILE_TREE_VISIBLE_KEY, String(visible));
    setFileTreeVisible(visible);
  }

  function startFileTreeDockDrag(event: ReactDragEvent<HTMLElement>): void {
    const dragPreview = fileTreeDragPreviewRef.current;
    if (!dragPreview) {
      return;
    }
    const rect = dragPreview.getBoundingClientRect();
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-wuu-file-tree", fileTreeSide);
    event.dataTransfer.setDragImage(dragPreview, rect.width / 2, rect.height / 2);
    fileTreeDockDragRef.current = true;
    setDraggingFileTree(true);
    setFileTreeDropSide(fileTreeSide);
  }

  function fileTreeSideAt(clientX: number): WorkspaceFileTreeSide {
    const rect = fileSplitRef.current?.getBoundingClientRect();
    if (!rect) {
      return fileTreeSide;
    }
    return clientX < rect.left + rect.width / 2 ? "left" : "right";
  }

  function handleFileTreeDockDragOver(event: ReactDragEvent<HTMLDivElement>): void {
    if (!fileTreeDockDragRef.current) {
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    setFileTreeDropSide(fileTreeSideAt(event.clientX));
  }

  function finishFileTreeDockDrag(): void {
    fileTreeDockDragRef.current = false;
    setDraggingFileTree(false);
    setFileTreeDropSide(undefined);
  }

  function dropFileTree(event: ReactDragEvent<HTMLDivElement>): void {
    if (!fileTreeDockDragRef.current) {
      return;
    }
    event.preventDefault();
    moveFileTree(fileTreeSideAt(event.clientX));
    finishFileTreeDockDrag();
  }

  function handleFileTreeDockKeyDown(event: ReactKeyboardEvent<HTMLElement>): void {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      moveFileTree(event.key === "ArrowLeft" ? "left" : "right");
    }
  }

  function startTabDrag(event: DragStartEvent): void {
    setDraggingTabID(String(event.active.id));
    setDraggingTabWidth(event.active.rect.current.initial?.width);
  }

  function endTabDrag(event: DragEndEvent): void {
    const activeID = String(event.active.id);
    const overID = event.over ? String(event.over.id) : undefined;
    if (overID && activeID !== overID) {
      onReorderTabs(activeID, overID);
    }
    finishTabDrag();
  }

  function cancelTabDrag(_event: DragCancelEvent): void {
    finishTabDrag();
  }

  function finishTabDrag(): void {
    setDraggingTabID(undefined);
    setDraggingTabWidth(undefined);
  }

  const updateFileDirtyState = useCallback((tabID: string, dirty: boolean): void => {
    setDirtyFileTabIDs((current) => {
      if (current.has(tabID) === dirty) {
        return current;
      }
      const next = new Set(current);
      if (dirty) {
        next.add(tabID);
      } else {
        next.delete(tabID);
      }
      return next;
    });
  }, []);

  async function requestCloseTab(tab: WorkspaceViewTab): Promise<void> {
    if (
      tab.kind === "file" &&
      dirtyFileTabIDs.has(tab.id) &&
      !(await confirmAction({
        title: t("workspace.unsavedCloseTitle"),
        message: t("workspace.unsavedCloseConfirm", { name: workspaceViewTabLabel(tab) }),
        confirmLabel: t("workspace.discardChanges"),
        tone: "danger",
      }))
    ) {
      return;
    }
    setDirtyFileTabIDs((current) => {
      if (!current.has(tab.id)) {
        return current;
      }
      const next = new Set(current);
      next.delete(tab.id);
      return next;
    });
    requestFocusRestoration();
    onCloseTab(tab.id);
  }

  const headerTabs = useMemo(() => visibleTabs.map((tab) => {
    const busy = (tab.kind === "terminal" && terminalBusy) ||
      (tab.kind === "browser" && browserActivity?.state === "active") ||
      (tab.kind === "side-chat" && Boolean(tab.threadID && sideThreadByID.get(tab.threadID)?.status === "in_progress"));
    return {
      id: tab.id,
      title: workspaceViewTabLabel(tab),
      subtitle: tab.kind === "file" || tab.kind === "diff" ? tab.path : undefined,
      kind: tab.kind,
      busy: busy || undefined,
      dirty: (tab.kind === "file" && dirtyFileTabIDs.has(tab.id)) || undefined,
    };
  }), [visibleTabs, terminalBusy, browserActivity?.state, sideThreadByID, dirtyFileTabIDs, t]);
  const headerContext = useMemo(() => ({ snapshot: immutableHeaderSnapshot({
    scope: "workspace",
    title: conversationActive ? conversationTab?.title : activeTab ? workspaceViewTabLabel(activeTab) : t("workspace.artifactsAndTools"),
    subtitle: !conversationActive && (activeTab?.kind === "file" || activeTab?.kind === "diff") ? activeTab.path : undefined,
    tabs: conversationTab ? [{ id: conversationTab.id, title: conversationTab.title, kind: "conversation", closable: conversationTab.closable }, ...headerTabs] : headerTabs,
    activeTabId: conversationActive ? conversationTab?.id : selectedTabID,
    busy: headerTabs.some((tab) => tab.busy) || undefined,
    dirty: headerTabs.some((tab) => tab.dirty) || undefined,
  }) }), [headerTabs, activeTab, conversationTab, conversationActive, selectedTabID, t]);
  const activeViewKind = conversationActive ? "conversation" : activeTab?.kind;
  const workspaceHeaderContext = useMemo(() => Object.freeze({ scope: "workspace", open, globalized, activeViewKind }),
    [open, globalized, activeViewKind]);
  const panelActive = open && !covered && !conversationActive;
  const treeVisible = panelActive && fileTreeShown && (activeTab?.kind === "files" || activeTab?.kind === "file");
  const treeContext = useMemo(() => ({ root: workspaceContext?.cwd, selectedFilePath, visible: treeVisible }),
    [workspaceContext?.cwd, selectedFilePath, treeVisible]);
  const pluginContext = useMemo(() => activeTab?.kind === "plugin" ? { pluginId: activeTab.pluginId,
    generation: activeTab.fingerprint, viewTypeId: activeTab.viewTypeId, tabId: activeTab.id, region: "workspace" } : undefined, [activeTab]);

  return (
    <>
    {!covered && toolsVisible && !open ? (
      <nav className={toolRailCollapsed ? "workspace-tool-rail-collapsed" : "workspace-tool-rail"}
        aria-label={t("workspace.tools")} data-wuu-component="workspace-tool-rail">
        <Tooltip content={t(toolRailCollapsed ? "workspace.expandTools" : "workspace.collapseTools")}>
          <button className="icon-button workspace-tool-rail-toggle" type="button"
            data-wuu-component="workspace-tool-rail-toggle"
            aria-label={t(toolRailCollapsed ? "workspace.expandTools" : "workspace.collapseTools")}
            aria-expanded={!toolRailCollapsed} onClick={toggleToolRail}>
            {toolRailCollapsed ? <ChevronDown /> : <ChevronUp />}
          </button>
        </Tooltip>
        {!toolRailCollapsed ? <>
        <Tooltip content={t("workspace.newPage")}>
          <button className="icon-button" type="button" aria-label={t("workspace.newPage")}
            aria-pressed={open && !conversationActive && showingPicker} onClick={onShowTools}>
            <Plus />
          </button>
        </Tooltip>
        {(["browser", "terminal", "files"] as const).map((tool) => (
          <Tooltip key={tool} content={t(workspaceToolFor(tool).titleKey)}>
            <button className="icon-button" type="button" data-wuu-tool={tool}
              aria-label={t(workspaceToolFor(tool).titleKey)}
              aria-pressed={open && !conversationActive && (activeTab?.kind === tool || (tool === "files" && activeTab?.kind === "file"))}
              onClick={() => onOpenTool(tool)}>
              <WorkspaceToolIcon view={tool} />
            </button>
          </Tooltip>
        ))}
        <div className="workspace-composer-controls" ref={runtimeControlsRef} />
        <div className="workspace-tool-rail-contributions">
          <UIContributionErrorDisplayContext.Provider value={false}>
            <slots.Slot name="wuu.default-preview/workspace.rail" />
          </UIContributionErrorDisplayContext.Provider>
        </div>
        </> : null}
      </nav>
    ) : null}
    {/* The panel covers an expanded rail, so keep its composer target mounted
      * while the rail is hidden and preserve the compact input layout. */}
    {!covered && toolsVisible && open && !toolRailCollapsed ? (
      <div className="workspace-composer-controls" ref={runtimeControlsRef} hidden />
    ) : null}
    <aside
      ref={panelRef}
      className={`workspace-right-panel${showingPicker ? " tools" : " detail"}${activeTab?.kind === "review" ? " review" : ""}${activeTab?.kind === "diff" ? " diff" : ""}${activeTab?.kind === "files" || activeTab?.kind === "file" ? " files" : ""}${activeTab?.kind === "terminal" ? " terminal" : ""}${activeTab?.kind === "browser" ? " browser" : ""}${focusedComposer ? " document-focus" : ""}`}
      data-wuu-component="workspace-panel"
      data-wuu-view={conversationActive ? "conversation" : activeTab?.kind ?? "picker"}
      data-sheet={
        sheetPhase === "exiting"
          ? "parked"
          : sheetPhase === "docked"
            ? undefined
            : sheetPhase
      }
      aria-hidden={!open || covered}
      inert={!open || covered}
    >
      <ShellCanvasArtwork />
      <div className="workspace-panel-tabbar" data-wuu-component="workspace-panel-header">
        <slots.Slot
          name="wuu.default-preview/workspace.header"
          context={workspaceHeaderContext}
        />
        <slots.Slot
          name="wuu.default-preview/header.workspace"
          context={headerContext}
          fallback={(
            <>
        {globalized ? (
          <span className="workspace-panel-sidebar-hit-hole" aria-hidden="true" />
        ) : null}
        <DndContext
          sensors={tabSensors}
          collisionDetection={closestCenter}
          modifiers={[restrictToHorizontalAxis]}
          onDragStart={startTabDrag}
          onDragEnd={endTabDrag}
          onDragCancel={cancelTabDrag}
        >
          <SortableContext items={visibleTabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
            <div
              ref={tabListRef}
              className="workspace-panel-tabs"
              role="tablist"
              aria-label={t("workspace.artifactsAndTools")}
              data-enter-ready={enterReady ? "" : undefined}
              data-scroll-fade="inline"
              onKeyDown={handleTabListKeyDown}
            >
              {conversationTab ? (
                <div
                  className={`workspace-tool-tab workspace-conversation-tab${conversationActive ? " active" : ""}`}
                  data-wuu-component="workspace-conversation-tab"
                  data-wuu-active={conversationActive ? "true" : "false"}
                >
                  <button
                    className="workspace-tool-tab-main"
                    type="button"
                    role="tab"
                    aria-selected={conversationActive}
                    aria-label={conversationTab.title}
                    tabIndex={conversationActive ? 0 : -1}
                    disabled={!open}
                    onClick={conversationTab.onSelect}
                  >
                    <MessageCircle className="icon" />
                    <TruncatedText text={conversationTab.title} />
                  </button>
                  {conversationTab.closable ? <button
                    className="workspace-tool-tab-close"
                    type="button"
                    data-wuu-component="workspace-conversation-tab-close"
                    aria-label={t("workspace.closeTab", { label: conversationTab.title })}
                    disabled={!open}
                    onClick={() => {
                      requestFocusRestoration();
                      void application.invoke("preview.close-conversation", { tabId: conversationTab.id }).catch(showErrorToast);
                    }}
                  >
                    <X className="icon-xs" />
                  </button> : null}
                </div>
              ) : null}
              {tabEntries.map((entry) => {
                const tab = entry.tab;
                if (entry.closing) {
                  // Exit retention (TabMotion.ts): inert collapsing ghost so
                  // the neighbours slide over instead of jumping.
                  return (
                    <div
                      key={`closing-${tab.id}`}
                      className="workspace-tool-tab closing"
                      aria-hidden="true"
                      data-wuu-component="workspace-tool-tab"
                      data-wuu-state="closing"
                    >
                      <span className="workspace-tool-tab-main">
                        <WorkspaceViewTabIcon tab={tab} className="icon" />
                        <span>{workspaceViewTabLabel(tab)}</span>
                      </span>
                    </div>
                  );
                }
                const active = tab.id === selectedTabID;
                return (
                  <SortableWorkspaceViewTab
                    key={tab.id}
                    tab={tab}
                    active={active}
                    dirty={tab.kind === "file" && dirtyFileTabIDs.has(tab.id)}
                    busy={tab.kind === "side-chat" && Boolean(tab.threadID && sideThreadByID.get(tab.threadID)?.status === "in_progress")}
                    onContextMenu={tab.kind === "side-chat" && tab.threadID ? (event) => {
                      event.preventDefault();
                      setSideMenu({ x: event.clientX, y: event.clientY, threadId: tab.threadID!, tabId: tab.id });
                    } : undefined}
                    open={open}
                    reorderable={visibleTabs.length > 1}
                    onSelect={() => onSelectTab(tab.id)}
                    onClose={() => void requestCloseTab(tab)}
                  />
                );
              })}
            </div>
          </SortableContext>
          {/* Portaled to <body>: the overlay is position:fixed and dnd-kit
            * places it in viewport coordinates, but .workspace-right-panel
            * has transform/will-change/contain — any of which makes it the
            * containing block for fixed descendants, so an in-panel overlay
            * renders offset by the panel's own position ("drifts" the moment
            * the drag starts). The session strip doesn't need this because
            * no ancestor of it is transformed. React portals keep context,
            * so DndContext still drives the overlay. */}
          {createPortal(
            <DragOverlay dropAnimation={dropAnimation}>
              {draggingTab ? (
                <WorkspaceViewTabPreview
                  tab={draggingTab}
                  active={draggingTab.id === selectedTabID}
                  dirty={dirtyFileTabIDs.has(draggingTab.id)}
                  width={draggingTabWidth}
                />
              ) : null}
            </DragOverlay>,
            document.body,
          )}
        </DndContext>
        <span className="workspace-panel-tabbar-spacer" />
        <button
          ref={addButtonRef}
          className="icon-button workspace-panel-add"
          type="button"
          aria-label={t("workspace.newPage")}
          disabled={!open}
          onClick={onShowTools}
        >
          <Plus />
        </button>
        <Tooltip asChild content={
            globalized && !canExitGlobalized
              ? t("workspace.tooNarrowToDock")
              : globalized
                ? t("workspace.exitFullPanel")
                : t("workspace.expandFullPanel")
          }><button
          className={`icon-button workspace-panel-globalize${globalized ? " active" : ""}`}
          type="button"
          aria-label={
            globalized && !canExitGlobalized
              ? t("workspace.tooNarrowToDock")
              : globalized
                ? t("workspace.exitFullPanel")
                : t("workspace.expandFullPanel")
          }
          aria-pressed={globalized}
          disabled={!open || (globalized && !canExitGlobalized)}
          onClick={onToggleGlobalize}
        >
          {globalized ? <Minimize2 className="icon" /> : <Maximize2 className="icon" />}
        </button></Tooltip>
            </>
          )}
        />
      </div>
      {bodyMounted ? (
        <>
          <div
            className={`workspace-panel-body${showingPicker ? " picker" : ""}`}
            inert={conversationActive}
            aria-hidden={conversationActive || undefined}
          >
            <div
              className={`workspace-files-split${resizingFileSplit ? " resizing" : ""}${fileTreeShown ? "" : " tree-hidden"}${draggingFileTree ? " tree-dragging" : ""}`}
              data-wuu-component="workspace-files"
              data-tree-drop-side={fileTreeDropSide}
              data-tree-side={fileTreeSide}
              hidden={activeTab?.kind !== "files" && activeTab?.kind !== "file"}
              ref={fileSplitRef}
              style={{ "--workspace-file-tree-width": `${fileTreeWidth}px` } as CSSProperties}
              onDragOver={handleFileTreeDockDragOver}
              onDrop={dropFileTree}
            >
              <section
                className="workspace-files-content"
                ref={fileContentRef}
                data-wuu-component="workspace-file-content"
                aria-label={t("workspace.fileContent")}
              >
                <div className="workspace-files-content-body">
                  {fileTabs.map((tab) => (
                    <WorkspaceFileResource
                      active={panelActive && activeTab?.kind === "file" && tab.id === activeFileTabID}
                      key={tab.id}
                      onDirtyChange={updateFileDirtyState}
                      onOpenFile={onOpenFile}
                      tab={tab}
                      running={running && tab.context.cwd === workspaceContext?.cwd}
                      threadId={preview.threadId}
                    />
                  ))}
                </div>
                {focusedComposer && activeTab?.kind === "file" ? (
                  <div ref={documentComposerRef} className="workspace-document-composer" data-testid="workspace-document-composer">
                    {focusedComposer}
                  </div>
                ) : null}
              </section>
              <div
                className="workspace-files-resizer"
                hidden={!fileTreeBesideDocument}
                role="separator"
                aria-label={t("workspace.resizeFileContentTree")}
                aria-orientation="vertical"
                aria-valuemin={WORKSPACE_FILE_TREE_MIN_WIDTH}
                aria-valuemax={WORKSPACE_FILE_TREE_MAX_WIDTH}
                aria-valuenow={Math.round(fileTreeWidth)}
                tabIndex={0}
                onPointerDown={startFileSplitResize}
                onDoubleClick={resetFileTreeWidth}
                onKeyDown={handleFileSplitKeyDown}
              />
              <section
                className={`workspace-files-tree${fileTreeBesideDocument ? " dockable" : ""}`}
                data-wuu-component="workspace-file-tree"
                aria-label={t("workspace.fileTree")}
                hidden={!fileTreeShown}
                ref={fileTreeRef}
              >
                {/* Docking sides only mean something beside a document: the
                    button moves the tree across, and can also be dragged. */}
                {fileTreeBesideDocument ? (
                  <Tooltip content={moveFileTreeLabel} side="bottom">
                    <button
                      className="workspace-file-tree-drag-handle"
                      type="button"
                      draggable
                      aria-label={moveFileTreeLabel}
                      onClick={() => moveFileTree(fileTreeSide === "right" ? "left" : "right")}
                      onDragStart={startFileTreeDockDrag}
                      onDragEnd={finishFileTreeDockDrag}
                      onKeyDown={handleFileTreeDockKeyDown}
                    >
                      {fileTreeSide === "right" ? <PanelLeft className="icon" /> : <PanelRight className="icon" />}
                    </button>
                  </Tooltip>
                ) : null}
                <slots.Slot name="wuu.default-preview/workspace.file-tree"
                  context={treeContext}
                  fallback={<WorkspaceFileTree
                    activeContext={workspaceContext}
                    open={treeVisible}
                    selectedFilePath={selectedFilePath}
                    onOpenFile={onOpenFile}
                  />}
                />
              </section>
              {activeTab?.kind === "file" && !fileTreeDocked ? (
                <Tooltip asChild content={t("workspace.showFileTree")}><button
                  className={`icon-button workspace-file-tree-reveal ${fileTreeSide}`}
                  type="button"
                  aria-label={t("workspace.showFileTree")}
                  onClick={() => (stackedFileView ? onOpenTool("files") : setFileTreeVisibility(true))}
                >
                  {fileTreeSide === "left" ? (
                    <PanelLeftOpen className="icon" />
                  ) : (
                    <PanelRightOpen className="icon" />
                  )}
                </button></Tooltip>
              ) : null}
            </div>
            {createPortal(
              <div
                ref={fileTreeDragPreviewRef}
                className="workspace-file-tree-drag-preview"
                aria-hidden="true"
              >
                <span className="workspace-file-tree-drag-preview-icon">
                  <FolderOpen size={17} />
                </span>
                <span>{t("workspace.fileTree")}</span>
                <GripHorizontal size={14} />
              </div>,
              document.body,
            )}
            {tabs.some((tab) => tab.kind === "browser") ? (
              <div
                className="workspace-panel-content-swap"
                hidden={activeTab?.kind !== "browser"}
                aria-hidden={activeTab?.kind !== "browser"}
              >
                <WorkspaceBrowserPanel
                  visible={open && !conversationActive && activeTab?.kind === "browser"}
                  threadID={preview.threadId}
                  activeContext={activeContext}
                  activity={browserActivity}
                  dockTarget={browserDockTarget}
                  requestedURL={browserNavigation}
                  overlaySuppressed={browserOverlaySuppressed}
                />
              </div>
            ) : null}
            {terminalMounted && terminalTabOpen ? (
              <div
                className="workspace-panel-content-swap"
                hidden={activeTab?.kind !== "terminal"}
                aria-hidden={activeTab?.kind !== "terminal"}
              >
                <WorkspaceTerminalHost
                  active={open && !conversationActive && activeTab?.kind === "terminal"}
                  activeContext={workspaceContext}
                  application={application} threadId={preview.threadId}
                />
              </div>
            ) : null}
            {tabs.flatMap(tab => {
              if (tab.kind !== "side-chat") return [];
              const rendered = tab.id === activeSideTab?.id;
              const ownerTabId = tab.threadID ? threadSessionTabID(tab.threadID) : tab.id;
              return [<div key={tab.id} className="workspace-side-thread-content" hidden={!rendered}
                inert={!open || conversationActive || !rendered}>
                {sideLoadFailed === tab.id && needsSideLoad ? <button type="button" onClick={() => loadSideTab(tab)}>{t("settings.errorRetry")}</button>
                  : <SideChatPanel active={open && !conversationActive && rendered}
                      thread={tab.threadID ? sideThreadByID.get(tab.threadID) : undefined} loading={rendered && needsSideLoad} onOpenFile={onOpenFile}
                      composer={<slots.Slot name="wuu.default-preview/application.composer" context={{ ownerTabId, sideChat: true, visible: rendered && open && !conversationActive }} />} />}
              </div>];
            })}
            {sideMenu && <ThreadContextMenu x={sideMenu.x} y={sideMenu.y} onClose={() => setSideMenu(undefined)} items={[
              { label: t("sideThread.promote"), onSelect: () => { void removeSideChat(sideMenu.threadId, true).catch(showErrorToast); } },
              { label: t("workspace.closeTab", { label: t("sideThread.title") }), onSelect: () => onCloseTab(sideMenu.tabId) },
              { label: t("common.delete"), danger: true, disabled: sideThreadByID.get(sideMenu.threadId)?.status === "in_progress",
                onSelect: () => { void removeSideChat(sideMenu.threadId, false).catch(showErrorToast); } },
            ]} />}
            {tabs.map(tab => {
              if (tab.kind !== "review" && tab.kind !== "diff" && tab.kind !== "artifact") return null;
              const selected = activeTabID === tab.id;
              const active = panelActive && selected;
              return <RetainedWorkspaceTab key={tab.id} active={active} selected={selected}>
                {tab.kind === "artifact" ? (
                  <div className="workspace-artifact-document" ref={selected ? artifactContentRef : undefined}>
                    <ArtifactPreview active={active} artifact={tab.artifact} threadID={tab.threadID}
                      initialPage={tab.page} pageRequest={tab.pageRequest} cwd={tab.cwd} mode="panel"
                      onClose={() => onCloseTab(tab.id)} />
                    {focusedComposer && selected ? (
                      <div ref={documentComposerRef} className="workspace-document-composer" data-testid="workspace-document-composer">
                        {focusedComposer}
                      </div>
                    ) : null}
                  </div>
                ) : tab.kind === "diff" ? (
                  <TurnFileDiffPanel active={active} selection={tab.selection} onClose={() => onCloseTab(tab.id)} />
                ) : <WorkspaceReviewPanel active={active} environment={application.environment} onOpenFile={onOpenFile} />}
              </RetainedWorkspaceTab>;
            })}
            {showingPicker || activeTab?.kind === "plugin" ? (
              <div className="workspace-panel-content-swap enter" key={activeTab?.id ?? "picker"}>
                {showingPicker ? <WorkspaceToolPicker
                    slots={slots}
                    onSelectTool={onOpenTool}
                    sideChats={sideCatalogParent ? <SideChatPicker
                      key={sideCatalogParent} application={application}
                      parentThreadId={sideCatalogParent} revision={sideCatalogRevision} tabs={tabs}
                      liveChats={sideThreadByID} remove={removeSideChat} /> : undefined}
                  />
                  : <slots.Slot name="wuu.default-preview/workspace.view" context={pluginContext} />}
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </aside>
    </>
  );
}

function RetainedWorkspaceTab({ active, selected, children }: { active: boolean; selected: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(false);
  if (active && !visited) setVisited(true);
  return active || visited ? <div className="workspace-panel-content-swap" hidden={!selected}>{children}</div> : null;
}

function DocumentTurnDock({ application, threadId, ...props }: {
  application: ApplicationServiceV1; threadId?: string;
} & Omit<React.ComponentProps<typeof WorkspaceDocumentTurnDock>, "turns">) {
  const turns = useSyncExternalStore(application.subscribe, () =>
    application.getSnapshot().conversationWorkspace.threads.find(thread => thread.id === threadId)?.turns);
  return <WorkspaceDocumentTurnDock {...props} turns={(turns as Thread["turns"] | undefined) ?? []} />;
}

function WorkspaceTerminalHost({
  active,
  activeContext,
  application, threadId,
}: {
  active: boolean;
  activeContext?: RuntimeContext;
  application: ApplicationServiceV1; threadId?: string;
}): JSX.Element {
  const thread = useSyncExternalStore(application.subscribe, () =>
    application.getSnapshot().conversationWorkspace.threads.find(thread => thread.id === threadId)) as Thread | undefined;
  const [Panel, setPanel] = useState<WorkspaceTerminalPanelComponent | undefined>(
    () => cachedWorkspaceTerminalPanel,
  );
  useEffect(() => {
    if (Panel) {
      return undefined;
    }
    let cancelled = false;
    void loadWorkspaceTerminalPanel().then(
      (loaded) => {
        if (!cancelled) {
          setPanel(() => loaded);
        }
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [Panel]);
  if (!Panel) {
    return <WorkspacePanelLoading />;
  }
  return <Panel active={active} activeContext={activeContext} thread={thread} />;
}

const WorkspaceFileResource = memo(function WorkspaceFileResource({
  active,
  onDirtyChange,
  onOpenFile,
  tab,
  running,
  threadId,
}: {
  active: boolean;
  onDirtyChange: (tabID: string, dirty: boolean) => void;
  onOpenFile: (path: string, sourceContext?: Exclude<RuntimeContext, { kind: "user" }>) => void;
  tab: WorkspaceFileViewTab;
  running: boolean;
  threadId?: string;
}): JSX.Element {
  const handleDirtyChange = useCallback(
    (state: WorkspaceFileDirtyState) => onDirtyChange(tab.id, state.dirty),
    [onDirtyChange, tab.id],
  );
  const handleOpenFile = useCallback((reference: string) => {
    const target = parseWorkspaceFileTarget(reference);
    onOpenFile(
      target
        ? formatWorkspaceFileTarget(resolveWorkspaceFileTarget(tab.path, target))
        : reference,
      tab.context,
    );
  }, [onOpenFile, tab.path, tab.context]);

  return (
    <div
      className={`workspace-file-resource${active ? " active" : ""}`}
      data-workspace-tab-id={tab.id}
      hidden={!active}
    >
      <WorkspaceFilePreview
        active={active}
        activeContext={tab.context}
        anchor={tab.anchor}
        editorResourceID={tab.id}
        selection={tab.selection}
        running={running}
        threadId={threadId}
        selectedFilePath={tab.path}
        onOpenFile={handleOpenFile}
        onDirtyChange={handleDirtyChange}
      />
    </div>
  );
});

function SortableWorkspaceViewTab({
  tab,
  active,
  dirty,
  busy,
  open,
  reorderable,
  onSelect,
  onClose,
  onContextMenu,
}: {
  tab: WorkspaceViewTab;
  active: boolean;
  dirty: boolean;
  busy: boolean;
  open: boolean;
  reorderable: boolean;
  onSelect: () => void;
  onClose: () => void;
  onContextMenu?: React.MouseEventHandler;
}): JSX.Element {
  const { t } = useI18n();
  const { attributes, listeners, setActivatorNodeRef, setNodeRef, transform, transition, isDragging } = useSortable({
    id: tab.id,
    disabled: !reorderable,
    transition: useSortableTransition(),
  });
  const { role: _dragRole, ...dragAttributes } = attributes;
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition
  };
  const label = workspaceViewTabLabel(tab);
  const tooltip = workspaceViewTabTooltip(tab);
  return (
    <div
      ref={setNodeRef}
      onContextMenu={onContextMenu}
      className={`workspace-tool-tab${active ? " active" : ""}${dirty ? " dirty" : ""}${reorderable ? " can-reorder" : ""}${
        isDragging ? " dragging" : ""
      }`}
      style={style}
      aria-grabbed={isDragging || undefined}
      data-wuu-component="workspace-tool-tab"
      data-wuu-active={active ? "true" : "false"}
      data-wuu-tab-kind={tab.kind}
      data-wuu-state={isDragging ? "dragging" : undefined}
    >
      {/* Keep the full resource path available when its title is truncated;
       * a hint that only repeats the visible label adds hover noise. */}
      <Tooltip content={tooltip} disabled={tooltip === label && tab.kind !== "side-chat"}>
        <button
          ref={setActivatorNodeRef}
          className="workspace-tool-tab-main"
          type="button"
          {...dragAttributes}
          {...listeners}
          role="tab"
          aria-selected={active}
          aria-busy={busy || undefined}
          aria-label={dirty ? t("workspace.tabUnsaved", { label }) : label}
          tabIndex={active ? 0 : -1}
          disabled={!open}
          onClick={onSelect}
        >
        {busy ? <LoaderCircle className="icon control-busy-icon" aria-hidden="true" /> : <WorkspaceViewTabIcon tab={tab} className="icon" />}
        <span>{label}</span>
        {dirty ? <span className="workspace-tab-dirty-indicator" aria-hidden="true" /> : null}
      </button>
      </Tooltip>
      <button
        className="workspace-tool-tab-close"
        type="button"
        draggable={false}
        data-wuu-component="workspace-tool-tab-close"
        aria-label={t("workspace.closeTab", { label })}
        disabled={!open}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      >
        <X className="icon-xs" />
      </button>
    </div>
  );
}

function WorkspaceViewTabPreview({
  tab,
  active,
  dirty,
  width
}: {
  tab: WorkspaceViewTab;
  active: boolean;
  dirty: boolean;
  width?: number;
}): JSX.Element {
  const label = workspaceViewTabLabel(tab);
  return (
    <div
      className={`workspace-tool-tab workspace-tool-tab-drag-overlay${active ? " active" : ""}${dirty ? " dirty" : ""}`}
      style={width ? { width } : undefined}
      data-wuu-component="workspace-tool-tab"
      data-wuu-active={active ? "true" : "false"}
      data-wuu-tab-kind={tab.kind}
      data-wuu-state="dragging"
    >
      <div className="workspace-tool-tab-main">
        <WorkspaceViewTabIcon tab={tab} className="icon" />
        <span>{label}</span>
        {dirty ? <span className="workspace-tab-dirty-indicator" aria-hidden="true" /> : null}
      </div>
      <div className="workspace-tool-tab-close" aria-hidden="true" data-wuu-component="workspace-tool-tab-close">
        <X className="icon-xs" />
      </div>
    </div>
  );
}

function WorkspaceToolPicker({
  slots,
  onSelectTool,
  sideChats,
}: {
  slots: UICompositionV1;
  sideChats?: JSX.Element;
  onSelectTool: (view: WorkspacePanelView) => void;
}): JSX.Element {
  const { t } = useI18n();
  // The list moves like a menu: arrows walk the tools, Home and End jump.
  function handleKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(".workspace-tool-menu-item, .workspace-tool-menu-more > summary"))
      .filter((item) => item.tagName === "SUMMARY" || !item.closest("details:not([open])"));
    const index = items.indexOf(document.activeElement as HTMLElement);
    const target =
      event.key === "ArrowDown" ? items[(index + 1) % items.length]
        : event.key === "ArrowUp" ? items[(index - 1 + items.length) % items.length]
          : event.key === "Home" ? items[0]
            : event.key === "End" ? items.at(-1)
              : undefined;
    if (target) {
      event.preventDefault();
      target.focus();
    }
  }
  return (
    <div
      className="workspace-tool-menu"
      aria-label={t("workspace.tools")}
      data-wuu-component="workspace-tool-picker"
      onKeyDown={handleKeyDown}
    >
      <section className="workspace-tool-menu-section" aria-label={t("workspace.tools")}>
        <div className="workspace-tool-menu-list">
          {WORKSPACE_TOOL_ITEMS.map((item) => (
            <button
              key={item.id}
              className="workspace-tool-menu-item"
              data-wuu-component="workspace-tool"
              data-wuu-tool={item.id}
              type="button"
              onClick={() => onSelectTool(item.id)}
            >
              <span className="workspace-tool-menu-icon" aria-hidden="true">
                <WorkspaceToolIcon view={item.id} className="icon" />
              </span>
              <span className="workspace-tool-menu-copy">
                <strong>{t(item.titleKey)}</strong>
              </span>
            </button>
          ))}
        </div>
        <slots.Slot name="wuu.default-preview/workspace.tools" />
      </section>
      {sideChats}
    </div>
  );
}

function SideChatPicker({ application, parentThreadId, revision, tabs, liveChats, remove }: {
  application: ApplicationServiceV1;
  parentThreadId: string;
  revision?: number;
  tabs: WorkspaceViewTab[];
  liveChats: ReadonlyMap<string, Thread>;
  remove(threadId: string, promote: boolean): Promise<boolean>;
}): JSX.Element {
  const { t } = useI18n();
  const [saved, setSaved] = useState<readonly Thread[]>([]);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const request = new AbortController();
    setFailed(false);
    void application.invoke("side.list", { parentThreadId }, { signal: request.signal }).then(result => {
      if (!request.signal.aborted) setSaved(result.threads as readonly Thread[]);
    }, () => { if (!request.signal.aborted) setFailed(true); });
    return () => request.abort();
  }, [application, parentThreadId, revision, attempt]);

  const open = (threadId?: string) => { void application.invoke("side.open", { parentThreadId, threadId }).catch(showErrorToast); };
  return <section className="workspace-tool-menu-section">
    <button className="workspace-tool-menu-item" data-wuu-component="workspace-tool" data-wuu-tool="side-chat" type="button" onClick={() => open()}>
      <span className="workspace-tool-menu-icon" aria-hidden="true"><MessageCircle className="icon" /></span>
      <span className="workspace-tool-menu-copy"><strong>{t("sideThread.new")}</strong></span>
    </button>
    {failed && <button className="workspace-tool-menu-item" type="button" onClick={() => setAttempt(value => value + 1)}>{t("settings.errorRetry")}</button>}
    {saved.length > 0 && <>
      <h3 className="side-chat-picker-heading">{t("sideThread.history")}</h3>
      {saved.map(row => {
        const live = liveChats.get(row.id);
        const running = (live?.status ?? row.status) === "in_progress";
        const opened = tabs.some(tab => tab.kind === "side-chat" && tab.threadID === row.id);
        return <div key={row.id} className="side-chat-picker-row">
          <button className="workspace-tool-menu-item" type="button" onClick={() => open(row.id)} aria-busy={running || undefined}>
            <span className="workspace-tool-menu-icon" aria-hidden="true">{running ? <LoaderCircle className="icon control-busy-icon" /> : <MessageCircle className="icon" />}</span>
            <span className="workspace-tool-menu-copy side-chat-picker-copy">
              <strong>{live?.title || row.title || live?.preview || row.preview || t("sideThread.title")}</strong>
              {opened && <span>{t("sideThread.opened")}</span>}
            </span>
          </button>
          <div className="side-chat-picker-actions">
            <Tooltip content={t("sideThread.promote")}>
              <button className="icon-button" type="button" aria-label={t("sideThread.promote")}
                onClick={() => { void remove(row.id, true).then(changed => { if (changed) setSaved(rows => rows.filter(item => item.id !== row.id)); }).catch(showErrorToast); }}>
                <ArrowUpRight className="icon" aria-hidden="true" />
              </button>
            </Tooltip>
            <Tooltip content={t("common.delete")}>
              <button className="icon-button" type="button" disabled={running} aria-label={t("common.delete")}
                onClick={() => { void remove(row.id, false).then(changed => { if (changed) setSaved(rows => rows.filter(item => item.id !== row.id)); }).catch(showErrorToast); }}>
                <Trash2 className="icon" aria-hidden="true" />
              </button>
            </Tooltip>
          </div>
        </div>;
      })}
    </>}
  </section>;
}

export function WorkspaceToolIcon({ view, className }: { view: WorkspacePanelView; className?: string }): JSX.Element {
  switch (view) {
    case "files":
      return <FolderOpen className={className} />;
    case "review":
      return <ShieldCheck className={className} />;
    case "terminal":
      return <Terminal className={className} />;
    case "browser":
      return <Globe className={className} />;
  }
}

function workspaceToolFor(view: WorkspacePanelView): (typeof WORKSPACE_TOOL_ITEMS)[number] {
  return WORKSPACE_TOOL_ITEMS.find((item) => item.id === view) ?? WORKSPACE_TOOL_ITEMS[0];
}

function workspaceViewTabLabel(tab: WorkspaceViewTab): string {
  if (tab.kind === "new") return translateCurrent("workspace.newPage");
  if (tab.kind === "side-chat") return tab.title || translateCurrent("sideThread.title");
  return tab.kind === "diff" || tab.kind === "file" || tab.kind === "plugin" || tab.kind === "artifact"
    ? tab.title
    : translateCurrent(workspaceToolFor(tab.kind).titleKey);
}

function workspaceViewTabTooltip(tab: WorkspaceViewTab): string {
  if (tab.kind === "new") return translateCurrent("workspace.newPage");
  if (tab.kind === "side-chat") return tab.title || translateCurrent("sideThread.title");
  if (tab.kind === "plugin" || tab.kind === "artifact") return tab.title;
  return tab.kind === "diff" || tab.kind === "file"
    ? tab.path
    : translateCurrent(workspaceToolFor(tab.kind).titleKey);
}

function WorkspaceViewTabIcon({ tab, className }: { tab: WorkspaceViewTab; className?: string }): JSX.Element {
  const loadIcon = useContext(PreviewIconLoader);
  if (tab.kind === "new") return <LayoutGrid className={className} />;
  if (tab.kind === "side-chat") return <MessageCircle className={className} />;
  if (tab.kind === "diff") {
    return <FileDiff className={className} />;
  }
  if (tab.kind === "file" || tab.kind === "artifact") {
    return <FileText className={className} />;
  }
  if (tab.kind === "plugin") {
    return <PluginIcon loadIcon={loadIcon} icon={tab.icon} pluginId={tab.pluginId} fingerprint={tab.fingerprint} className={className} />;
  }
  return <WorkspaceToolIcon view={tab.kind} className={className} />;
}
