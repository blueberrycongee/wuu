import { observePreviewReads } from "./observePreviewReads";
import { sameSnapshotValue } from "./plugins/ImmutableSnapshot";
import { showActionErrorToast, showErrorToast } from "./Toast";
import { workspacePdfRevision } from "./PdfSelection";
import { ThreadContextMenu, copyToClipboard } from "./ThreadContextMenu";
import { usePreviewContent } from "./PreviewContentContext";
import { type FileTreeBatchOperation, preparePresortedFileTreeInput } from "@pierre/trees";
import { FileTree, useFileTree } from "@pierre/trees/react";
import { type CSSProperties, Suspense, lazy, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  PreviewDirectoryV1 as WorkspaceDirectoryListResult,
  PreviewFileV1 as WorkspaceFileReadResult,
  PreviewDirectoryEntryV1 as WorkspaceFileTreeEntry,
} from "../../../packages/plugin-sdk/src/ui-preview-content";
import type { ApplicationPreviewContextV1 as PreviewWorkspaceContext } from "../../../packages/plugin-sdk/src/ui-preview";
import type { WorkspaceFileSelection } from "./LinkTargets";
import { WORKSPACE_FILE_DRAG_MIME } from "./ComposerMessages";
import { isMarkdownDocument, MarkdownDocumentReading } from "./MarkdownDocumentReading";
import { revealScrollbar } from "./ScrollbarReveal";
import { FileSelectionSurface } from "./FileSelectionSurface";
import type { WorkspaceMonacoViewState } from "./WorkspaceMonacoEditor";
import { desktopApiErrorMessage } from "./WorkspaceReviewHelpers";
import { workspacePathToSlash } from "./WorkspacePaths";
import { readWorkspacePreviewScroll, writeWorkspacePreviewScroll } from "./WorkspacePreviewRecovery";
import { translateCurrent, useI18n } from "./i18n";
import { FilePreviewPresentation } from "./plugins/FilePreviewPresentation";
import { VideoPreview } from "./VideoPreview";
import { WorkspacePanelEmpty } from "./WorkspacePanelEmpty";
import { WorkspacePreviewBoundary } from "./WorkspacePreviewBoundary";

// monaco-editor is several MB of JS; a static import here would drag it into
// the eager startup chunk. Load it only when a code editor actually mounts.
const WorkspaceMonacoEditor = lazy(async () => ({
  default: (await import("./WorkspaceMonacoEditor")).WorkspaceMonacoEditor,
}));

const WorkspacePdfPreview = lazy(async () => ({
  default: (await import("./WorkspacePdfPreview")).WorkspacePdfPreview,
}));

const WORKSPACE_FILE_TREE_STYLE = {
  contain: "strict",
  height: "100%",
  minHeight: 0,
  minWidth: 0,
  width: "100%",
  // The tree measures its scrollbar gutter once per shadow root, before
  // unsafeCSS gives the scroller the renderer's thin scrollbar, and caches the
  // wider default width. A host declaration outranks that :host value, so pass
  // the renderer's measured gutter instead. Remove once @pierre/trees measures
  // with unsafeCSS applied.
  "--trees-scrollbar-gutter-measured": "var(--scrollbar-width)"
} as CSSProperties;

const WORKSPACE_TREE_CSS = `
  :host {
    --trees-fg-override: var(--wuu-workspace-file-tree-color, var(--ink));
    --trees-fg-muted-override: var(--wuu-workspace-file-tree-muted-color, var(--ink-tertiary));
    --trees-bg-override: var(--wuu-workspace-file-tree-background, transparent);
    --trees-bg-muted-override: var(--wuu-workspace-file-tree-muted-background, var(--surface-2));
    --trees-search-bg-override: var(--wuu-workspace-file-tree-search-background, transparent);
    --trees-selected-fg-override: var(--wuu-workspace-file-tree-selected-color, var(--ink-strong));
    --trees-selected-bg-override: var(--wuu-workspace-file-tree-selected-background, var(--selection-surface));
    --trees-selected-focused-border-color-override: var(--wuu-workspace-file-tree-selected-border, transparent);
    --trees-border-color-override: var(--wuu-workspace-file-tree-border-color, transparent);
    --trees-font-family-override: var(--wuu-workspace-file-tree-font-family, var(--appearance-ui-font, system-ui, sans-serif));
    --trees-font-size-override: var(--font-ui);
    --trees-search-font-weight-override: 400;
    --trees-focus-ring-color-override: var(--focus-ring);
    /* Rows and the search field share one outer edge and one content axis:
       highlight edges meet the field border at the panel's row inset, and
       icons meet the placeholder on the pane inset. The scroll container owns
       the row inset because only it subtracts the scrollbar gutter, so rows
       and field also end on the same edge. */
    --trees-padding-inline-override: var(--workspace-row-inset);
    --trees-item-margin-x-override: 0px;
    --trees-item-padding-x-override: var(--workspace-row-pad-x);
    --workspace-tree-content-inset-end: calc(var(--workspace-file-tree-rail-inset, 0px) + max(
      var(--trees-padding-inline),
      var(--trees-scrollbar-gutter-measured, var(--trees-scrollbar-gutter))
    ));
  }

  /* Document styles stop at the shadow boundary, so the tree restates the
     renderer's scrollbar policy (styles/scrollbars.css) for its scroller. */
  [data-file-tree-virtualized-scroll='true'] {
    padding-inline-end: calc(var(--workspace-tree-content-inset-end) - var(--trees-scrollbar-gutter-measured, var(--trees-scrollbar-gutter)));
    scrollbar-width: thin;
    scrollbar-color: var(--scrollbar-ink) var(--scrollbar-track-bg);
    transition: --scrollbar-ink var(--motion-slower) var(--ease-out);
  }

  .scrollbar-visible {
    --scrollbar-ink: var(--scrollbar-thumb);
    transition-duration: var(--motion-base);
  }

  /* Search and rows share the rail inset; the scrollbar stays outside it. */
  [data-file-tree-search-container] {
    box-sizing: border-box;
    width: 100%;
    margin-inline: 0;
    padding-inline-end: var(--workspace-tree-content-inset-end);
  }

  /* The shared field box. The document's border-box sizing stops at the shadow
     boundary, so without it the row-height input grows by its padding and
     border and stands taller than the dock handle beside it. */
  [data-file-tree-search-input] {
    box-sizing: border-box;
    min-width: 0;
    height: var(--control-field-height);
    padding: var(--control-padding-block) calc(var(--trees-item-padding-x) - 1px);
    line-height: 1.5;
    border: var(--wuu-workspace-file-tree-search-border, 1px solid transparent);
    border-radius: var(--wuu-workspace-file-tree-search-radius, var(--radius-sm));
    background: var(--wuu-workspace-file-tree-search-background, var(--ink-overlay-4));
    color: var(--wuu-workspace-file-tree-color, var(--ink));
    transition:
      background-color var(--motion-fast) var(--ease-out),
      border-color var(--motion-fast) var(--ease-out);
  }

  /* A quiet filled field at rest, like the tree rows below it; editing lifts
     it onto the field surface with the shared field edge. */
  [data-file-tree-search-input]:focus,
  [data-file-tree-search-input][data-file-tree-search-input-fake-focus="true"] {
    border-color: var(--field-border);
    background: var(--wuu-workspace-file-tree-search-background, var(--field-bg));
  }

  [data-file-tree-search-input]::placeholder {
    color: var(--placeholder-ink);
  }

  /* Beside a document the dock handle ends the search row on the toolbar inset
     (workspace.css); the field stops one gap before it. */
  :host-context(.workspace-files-tree.dockable) [data-file-tree-search-container] {
    padding-inline-end: calc(var(--control-toolbar-inset) + var(--control-size-toolbar) + var(--space-2));
  }

  :host-context(html[data-focus-modality="pointer"]) [data-file-tree-search-input]:focus-visible,
  :host-context(html[data-focus-modality="pointer"]) [data-file-tree-search-input][data-file-tree-search-input-fake-focus="true"] {
    outline: none;
  }

  /* The ellipsis hides the clipped glyphs under it by painting the row's
     background. The tree itself is transparent over its panel, so the marker
     paints the panel's surface instead; hover and selection still add their
     overlay on top. */
  [data-type="item"] {
    --truncate-marker-background-color: var(--wuu-workspace-file-tree-background, var(--paper));
  }

  /* A middle-truncated name keeps its extension whole and shortens only the
     stem. The library lets the extension take a sliver of the shrink, which
     wraps its break-all measuring copy and shows a second ellipsis over the
     extension. */
  [data-truncate-group-container="middle"] > div[data-truncate-segment-priority="1"] {
    flex-shrink: 0;
  }
`;

export type WorkspaceFileDirtyState = {
  root?: string;
  path?: string;
  dirty: boolean;
};

export function WorkspaceFileTree({
  activeContext,
  open,
  selectedFilePath,
  onOpenFile,
}: {
  activeContext?: PreviewWorkspaceContext;
  open: boolean;
  selectedFilePath?: string;
  onOpenFile: (path: string) => void;
}): JSX.Element {
  const { service } = usePreviewContent();
  const { t } = useI18n();
  const workspaceRoot = activeContext?.cwd;
  const [scope, setScope] = useState({ service, workspaceRoot });
  const [directories, setDirectories] = useState<Record<string, WorkspaceDirectoryListResult>>({});
  const [expanded, setExpanded] = useState<string[]>([]);
  const [error, setError] = useState<string>();
  const [retry, setRetry] = useState(0);
  if (scope.service !== service || scope.workspaceRoot !== workspaceRoot) {
    setScope({ service, workspaceRoot });
    setDirectories({});
    setExpanded([]);
    setError(undefined);
  }
  const updateExpanded = useCallback((paths: string[]) => {
    setExpanded(current => sameSnapshotValue(current, paths) ? current : paths);
  }, []);
  const receive = useCallback((path: string, result: WorkspaceDirectoryListResult) => {
    if (!path) setError(undefined);
    setDirectories(current => {
      const previous = current[path];
      if (sameSnapshotValue(previous, result)) return current;
      if (path) {
        const parent = path.slice(0, Math.max(0, path.lastIndexOf("/")));
        if (!current[parent]?.entries.some(entry => entry.path === path + "/")) return current;
      }
      const next = { ...current, [path]: result };
      const remaining = new Set(result.entries.map(entry => entry.path));
      for (const entry of previous?.entries ?? []) {
        if (entry.kind !== "directory" || remaining.has(entry.path)) continue;
        for (const cached of Object.keys(next)) {
          if ((cached + "/").startsWith(entry.path)) delete next[cached];
        }
      }
      return next;
    });
  }, []);
  const failed = useCallback((path: string, reason: unknown) => {
    if (path) showErrorToast(reason, translateCurrent("workspace.files.readDirectoryFailed"));
    else setError(desktopApiErrorMessage(reason, translateCurrent("workspace.files.readFailed")));
  }, []);
  if (!workspaceRoot) return <WorkspacePanelEmpty title={t("workspace.files.noWorkspace")} />;
  const rootDirectory = directories[""];
  const observedDirectories = rootDirectory?.entries.length && !error ? ["", ...expanded] : [""];
  return <>
    {open && observedDirectories.map(path => <WorkspaceDirectoryObserver key={path}
      path={path} root={workspaceRoot} receive={receive} failed={failed} retry={path ? 0 : retry} />)}
    {error ? <WorkspacePanelEmpty title={t("workspace.files.readFailedTitle")} description={error}
      action={<button type="button" className="secondary-button" onClick={() => setRetry(value => value + 1)}>
        {t("appState.retryAction")}
      </button>} />
      : !rootDirectory ? <WorkspacePanelEmpty title={t("workspace.files.reading")} />
      : rootDirectory.entries.length === 0 ? <WorkspacePanelEmpty title={t("workspace.files.empty")} description={formatWorkspaceRoot(workspaceRoot)} />
      : <div className="workspace-file-panel">
          {rootDirectory.truncated ? <div className="workspace-file-tree-limit">{t("workspace.files.truncated")}</div> : null}
          <WorkspaceFileTreeView key={workspaceRoot} directories={directories} workspaceRoot={rootDirectory.root}
            selectedFilePath={normalizeSelectedWorkspaceFilePath(selectedFilePath, workspaceRoot)}
            onOpenFile={onOpenFile} onExpandedChange={updateExpanded} />
        </div>}
  </>;
}

function WorkspaceDirectoryObserver({ root, path, receive, failed, retry }: {
  root: string; path: string; retry: number;
  receive: (path: string, result: WorkspaceDirectoryListResult) => void;
  failed: (path: string, error: unknown) => void;
}): null {
  const { service } = usePreviewContent();
  useEffect(() => {
    const target = { root, path };
    return observePreviewReads(service, target, signal => service.listDirectory(target, { signal }),
      result => receive(path, result), error => failed(path, error)).stop;
  }, [service, root, path, receive, failed, retry]);
  return null;
}

const WorkspaceFileTreeView = memo(function WorkspaceFileTreeView({ directories, workspaceRoot, selectedFilePath, onOpenFile, onExpandedChange }: {
  directories: Record<string, WorkspaceDirectoryListResult>;
  workspaceRoot: string;
  selectedFilePath?: string;
  onOpenFile: (path: string) => void;
  onExpandedChange: (paths: string[]) => void;
}): JSX.Element {
  const { service } = usePreviewContent();
  const { locale, t } = useI18n();
  const treeFrameRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  // Selecting a menu item closes the menu immediately. Feedback belongs to the
  // owning tree, which survives that dismissal but not a workspace switch.
  const reportActionError = (error: unknown): void => {
    if (mountedRef.current) showActionErrorToast(error);
  };
  const paths = useMemo(() => Object.values(directories).flatMap((directory) => directory.entries.map((entry) => entry.path)), [directories]);
  // useFileTree builds its model once at mount and never re-reads the
  // options object, so the prepared input is only consumed on the first
  // render. Later directory loads stream in through model.batch below;
  // recomputing the full sorted input on every load would be discarded
  // work.
  const initialPreparedInputRef = useRef<ReturnType<typeof preparePresortedFileTreeInput> | null>(null);
  if (initialPreparedInputRef.current === null) {
    initialPreparedInputRef.current = preparePresortedFileTreeInput(paths);
  }
  const selectedFilePathRef = useRef(selectedFilePath);
  const onOpenFileRef = useRef(onOpenFile);
  const pathSet = useMemo(() => new Set(paths), [paths]);
  const modelPaths = useRef(pathSet);
  const revealedFilePath = useRef<string | undefined>(undefined);
  const syncingSelectionRef = useRef(false);
  const { model } = useFileTree({
    flattenEmptyDirectories: false,
    initialExpansion: "closed",
    initialSelectedPaths: selectedFilePath ? [selectedFilePath] : [],
    icons: { set: "complete", colored: true },
    // The virtualizer and its shadow DOM must agree on the touch target size.
    // Leave room for the full supported 13–20px UI range. Keep the model's
    // virtual offsets and rendered rows identical when font preferences change.
    itemHeight: window.matchMedia?.("(pointer: coarse)").matches ? 44 : 32,
    overscan: 8,
    preparedInput: initialPreparedInputRef.current,
    search: true,
    searchBlurBehavior: "retain",
    stickyFolders: false,
    unsafeCSS: WORKSPACE_TREE_CSS,
    onSelectionChange: (selectedPaths) => {
      if (syncingSelectionRef.current) return;
      const path = selectedPaths[0];
      if (!path || path.endsWith("/") || path === selectedFilePathRef.current) return;
      onOpenFileRef.current(path);
    }
  });

  useEffect(() => { onOpenFileRef.current = onOpenFile; }, [onOpenFile]);
  useEffect(() => {
    const next = pathSet;
    const operations: FileTreeBatchOperation[] = [];
    for (const path of modelPaths.current) {
      if (next.has(path)) continue;
      // Removing the highest missing directory also removes its descendants.
      if (parentDirectoryPathsForFile(path).some(parent => !next.has(parent + "/"))) continue;
      operations.push({ type: "remove", path, recursive: true });
    }
    for (const path of next) {
      if (!modelPaths.current.has(path)) operations.push({ type: "add", path });
    }
    if (operations.length) model.batch(operations);
    modelPaths.current = next;
    const syncExpanded = () => {
      const expanded = paths.filter(path => {
        if (!path.endsWith("/")) return false;
        const item = model.getItem(path);
        return item && "isExpanded" in item && item.isExpanded();
      });
      const open = new Set(expanded);
      onExpandedChange(expanded.filter(path => parentDirectoryPathsForFile(path).every(parent => open.has(parent + "/")))
        .map(path => path.slice(0, -1)));
    };
    syncExpanded();
    return model.subscribe(syncExpanded);
  }, [model, paths, pathSet, onExpandedChange]);
  useEffect(() => {
    selectedFilePathRef.current = selectedFilePath;
    if (revealedFilePath.current === selectedFilePath && selectedFilePath && model.getItem(selectedFilePath)) return;
    revealedFilePath.current = undefined;
    if (!selectedFilePath) return;
    for (const parentPath of parentDirectoryPathsForFile(selectedFilePath)) {
      const parent = model.getItem(`${parentPath}/`);
      if (parent && "expand" in parent) parent.expand();
    }
    const selectedItem = model.getItem(selectedFilePath);
    if (!selectedItem) return;
    syncingSelectionRef.current = true;
    try {
      for (const path of model.getSelectedPaths()) {
        if (path !== selectedFilePath) model.getItem(path)?.deselect();
      }
      selectedItem.select();
    } finally {
      syncingSelectionRef.current = false;
    }
    revealedFilePath.current = selectedFilePath;
    model.scrollToPath(selectedFilePath, { focus: false, offset: "nearest" });
  }, [model, paths, selectedFilePath]);

  useEffect(() => {
    const host = treeFrameRef.current?.querySelector<HTMLElement>("file-tree-container");
    if (!host?.shadowRoot) return undefined;
    const enhanceShadowTree = (): void => {
      const search = host.shadowRoot?.querySelector<HTMLInputElement>("[data-file-tree-search-input]");
      if (search) {
        search.placeholder = t("workspace.files.searchPlaceholder");
      }
      const options = host.shadowRoot?.querySelector<HTMLButtonElement>("[data-type='context-menu-trigger']");
      if (options) options.setAttribute("aria-label", t("workspace.files.options"));
      // Rows render without draggable (the library's own drag-and-drop stays
      // off — it would reselect rows and mutate the tree model). Mark them
      // as drag sources here so a row can carry its workspace-relative path
      // into the composer. React does not rewrite props whose value never
      // changes, so this survives re-renders and only needs re-applying when
      // virtualization remounts a row — which this observer covers.
      for (const row of host.shadowRoot?.querySelectorAll<HTMLElement>("[data-item-path]") ?? []) {
        row.draggable = true;
      }
    };
    enhanceShadowTree();
    const observer = new MutationObserver(enhanceShadowTree);
    observer.observe(host.shadowRoot, { childList: true, subtree: true });
    // Scroll events are not composed, so the document's reveal listener never
    // sees the tree's scroller; reveal its thumb from inside the shadow root.
    const shadowRoot = host.shadowRoot;
    const handleScroll = (event: Event): void => {
      if (event.target instanceof HTMLElement) revealScrollbar(event.target);
    };
    shadowRoot.addEventListener("scroll", handleScroll, { capture: true, passive: true });
    return () => {
      observer.disconnect();
      shadowRoot.removeEventListener("scroll", handleScroll, { capture: true });
    };
  }, [locale]);

  useEffect(() => {
    const frame = treeFrameRef.current;
    if (!frame) return undefined;
    const handleDragStart = (event: DragEvent): void => {
      const path = workspaceTreeDragPath(event.composedPath());
      if (!path || !event.dataTransfer) return;
      event.dataTransfer.effectAllowed = "copy";
      event.dataTransfer.setData(WORKSPACE_FILE_DRAG_MIME, path);
      event.dataTransfer.setData("text/plain", path);
    };
    frame.addEventListener("dragstart", handleDragStart);
    return () => frame.removeEventListener("dragstart", handleDragStart);
  }, []);

  return (
    <div className="workspace-file-tree-frame" ref={treeFrameRef}>
      <FileTree
        model={model}
        style={WORKSPACE_FILE_TREE_STYLE}
        renderContextMenu={(item, context) => service.capabilities.nativeItemMenu ? (
          <MacWorkspaceTreeContextMenu
            path={item.path}
            workspaceRoot={workspaceRoot}
            onClose={() => context.close()}
          />
        ) : (
          <WorkspaceTreeContextMenu
            onError={reportActionError}
            entry={{ ...item, path: absoluteWorkspacePath(workspaceRoot, item.path) }}
            workspaceRoot={workspaceRoot}
            x={context.anchorRect.left}
            y={context.anchorRect.bottom}
            onClose={() => context.close()}
          />
        )}
      />
    </div>
  );
});

function MacWorkspaceTreeContextMenu({
  path,
  workspaceRoot,
  onClose,
}: {
  path: string;
  workspaceRoot: string;
  onClose: () => void;
}): null {
  const { service } = usePreviewContent();
  const openedRef = useRef(false);
  const mountedRef = useRef(false);
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => {
    if (openedRef.current) return;
    openedRef.current = true;
    void service.showItemMenu({ path, root: workspaceRoot }).then(() => {
      if (mountedRef.current) onClose();
    }, error => {
      if (!mountedRef.current) return;
      showActionErrorToast(error);
      onClose();
    });
  }, [service, path, workspaceRoot, onClose]);
  return null;
}

function WorkspaceTreeContextMenu({
  entry, workspaceRoot, x, y, onClose, onError
}: {
  entry: WorkspaceFileTreeEntry;
  onError: (error: unknown) => void;
  workspaceRoot: string;
  x: number;
  y: number;
  onClose: () => void;
}): JSX.Element {
  const { service } = usePreviewContent();
  const { t } = useI18n();
  const absolutePath = entry.path;
  const normalizedRoot = workspaceRoot.replace(/\\/g, "/").replace(/\/$/, "");
  const normalizedPath = absolutePath.replace(/\\/g, "/");
  const relativePath = normalizedPath.startsWith(`${normalizedRoot}/`)
    ? normalizedPath.slice(normalizedRoot.length + 1) : absolutePath;
  const copy = async (text: string): Promise<void> => {
    if (!await copyToClipboard(text)) onError(t("common.copyFailed"));
  };
  return <ThreadContextMenu x={x} y={y} onClose={onClose} items={[
    { label: t("workspace.files.copyPath"), onSelect: () => { void copy(absolutePath); } },
    { label: t("workspace.files.copyRelativePath"), onSelect: () => { void copy(relativePath); } },
    { label: t("workspace.files.copyFileName"), onSelect: () => { void copy(entry.name); } },
    { separator: true },
    { label: t("workspace.files.revealInFileManager"), disabled: !service.capabilities.revealItem,
      onSelect: () => service.revealItem({ root: workspaceRoot, path: relativePath }).catch(onError) },
  ]} />;
}

function absoluteWorkspacePath(root: string, path: string): string {
  return `${root.replace(/[\\/]+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/**
 * Resolve the workspace-relative path carried by a tree row drag. Rows live
 * in the tree's shadow root, so walk the composed path instead of reading
 * event.target, which is retargeted to the shadow host. Tree paths are
 * already workspace-relative; directories keep their trailing slash.
 */
export function workspaceTreeDragPath(eventPath: readonly EventTarget[]): string | undefined {
  for (const target of eventPath) {
    if (target instanceof HTMLElement && target.dataset.itemPath) {
      return target.dataset.itemPath;
    }
  }
  return undefined;
}

function normalizeSelectedWorkspaceFilePath(path: string | undefined, workspaceRoot: string | undefined): string | undefined {
  if (!path || !workspaceRoot) {
    return undefined;
  }
  const normalizedPath = workspacePathToSlash(path, workspaceRoot).replace(/\/+$/, "");
  const normalizedRoot = workspacePathToSlash(workspaceRoot, workspaceRoot).replace(/\/+$/, "");
  const relativePath = normalizedPath.startsWith(`${normalizedRoot}/`)
    ? normalizedPath.slice(normalizedRoot.length + 1)
    : normalizedPath.startsWith("/")
      ? undefined
      : normalizedPath;
  if (!relativePath) {
    return undefined;
  }
  return normalizeWorkspaceRelativeFilePath(relativePath);
}

function normalizeWorkspaceRelativeFilePath(path: string): string | undefined {
  const value = path
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  if (!value || value.includes("\0") || value.split("/").some((segment) => !segment || segment === "..")) {
    return undefined;
  }
  return value;
}

function parentDirectoryPathsForFile(path: string): string[] {
  const segments = path.split("/").filter(Boolean);
  return segments.slice(0, -1).map((_, index) => segments.slice(0, index + 1).join("/"));
}

export function formatWorkspaceRoot(root: string): string {
  const segments = root.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? root;
}

function samePreviewFile(current: WorkspaceFileReadResult | undefined, next: WorkspaceFileReadResult): boolean {
  // Media URLs point to disk and the hash covers only the preview prefix.
  // PDF selection revisions also include mtime.
  return current !== undefined && current.path === next.path && current.root === next.root
    && current.text === next.text && current.sha256 === next.sha256 && current.size_bytes === next.size_bytes
    && current.binary === next.binary && current.truncated === next.truncated
    && current.renderable_url === next.renderable_url && current.renderable_kind === next.renderable_kind
    && (!(next.renderable_kind === "pdf" || next.renderable_url && next.truncated) || current.mtime_ms === next.mtime_ms);
}

export function WorkspaceFilePreview({
  active = true,
  activeContext,
  editorResourceID,
  selectedFilePath,
  selection,
  anchor,
  running = false,
  threadId,
  onOpenFile,
  onDirtyChange
}: {
  active?: boolean;
  activeContext?: PreviewWorkspaceContext;
  editorResourceID?: string;
  selectedFilePath?: string;
  selection?: WorkspaceFileSelection;
  anchor?: string;
  running?: boolean;
  threadId?: string;
  onOpenFile?: (path: string) => void;
  onDirtyChange?: (state: WorkspaceFileDirtyState) => void;
}): JSX.Element {
  const { service } = usePreviewContent();
  const { t } = useI18n();
  const [{ file, loading, error }, setPreview] = useState<{
    file?: WorkspaceFileReadResult; loading: boolean; error?: string;
  }>({ loading: true });
  const text = file?.text ?? "";
  const receiveFile = useCallback((result: WorkspaceFileReadResult) => {
    setPreview(current => !current.loading && !current.error && samePreviewFile(current.file, result)
      ? current : { file: result, loading: false });
  }, []);
  const [presenterReloadKey, setPresenterReloadKey] = useState(0);
  const [exporting, setExporting] = useState(false);
  const editorViewStateRef = useRef<WorkspaceMonacoViewState | null>(null);
  const observation = useRef<ReturnType<typeof observePreviewReads> | undefined>(undefined);
  const markdownHostRef = useRef<HTMLDivElement>(null);
  const fileScrollRef = useRef<HTMLDivElement>(null);
  const restoredScrollRef = useRef(false);
  const selectedWorkspaceFilePath = useMemo(
    () => normalizeSelectedWorkspaceFilePath(selectedFilePath, activeContext?.cwd),
    [activeContext?.cwd, selectedFilePath]
  );

  const selectedFileKey = `${activeContext?.cwd ?? ""}\n${selectedWorkspaceFilePath ?? ""}`;
  const selectedFileKeyRef = useRef(selectedFileKey);
  const exportGenerationRef = useRef(0);
  useLayoutEffect(() => {
    selectedFileKeyRef.current = selectedFileKey;
    exportGenerationRef.current += 1;
    return () => { exportGenerationRef.current += 1; };
  }, [selectedFileKey, service]);
  useEffect(() => {
    setExporting(false);
    setPreview({ loading: true });
    editorViewStateRef.current = null;
  }, [service, selectedFileKey]);

  useEffect(() => {
    if (!active || !selectedWorkspaceFilePath || !activeContext?.cwd) return;
    const target = { root: activeContext.cwd, path: selectedWorkspaceFilePath };
    const reads = observePreviewReads(service, target, signal => service.readFile(target, { signal }), receiveFile, reason => {
      const error = desktopApiErrorMessage(reason, translateCurrent("workspace.files.openFailed"));
      setPreview(current => ({ file: current.file, loading: false, error }));
    });
    observation.current = reads;
    return () => { observation.current = undefined; reads.stop(); };
  }, [active, service, activeContext?.cwd, selectedWorkspaceFilePath, presenterReloadKey, receiveFile]);

  const previousRun = useRef({ running, threadId, observation: observation.current });
  useEffect(() => {
    const previous = previousRun.current;
    if (previous.running && !running && previous.threadId === threadId && previous.observation === observation.current) {
      observation.current?.refreshIfUnobserved();
    }
    previousRun.current = { running, threadId, observation: observation.current };
  }, [running, threadId, active, service, selectedFileKey, presenterReloadKey]);

  const isMarkdown = Boolean(file && isMarkdownDocument(file.path));
  const isMarkdownReadingMode = isMarkdown && !selection;
  const dirtyStatePath = file?.path ?? selectedWorkspaceFilePath;

  useLayoutEffect(() => {
    if (!active || !isMarkdownReadingMode || !editorResourceID || !fileScrollRef.current) return;
    const scroll = readWorkspacePreviewScroll(editorResourceID);
    if (scroll !== undefined) {
      fileScrollRef.current.scrollTop = scroll;
      restoredScrollRef.current = Boolean(anchor);
    }
  }, [active, editorResourceID, isMarkdownReadingMode, file?.path]);

  useEffect(() => {
    if (!active || !isMarkdownReadingMode || !anchor) {
      return;
    }
    if (restoredScrollRef.current) { restoredScrollRef.current = false; return; }
    const target = Array.from(markdownHostRef.current?.querySelectorAll<HTMLElement>("[id]") ?? [])
      .find((element) => element.id === anchor);
    target?.scrollIntoView({ block: "start" });
  }, [active, anchor, text, isMarkdownReadingMode]);

  useEffect(() => {
    onDirtyChange?.({
      root: activeContext?.cwd,
      path: dirtyStatePath,
      dirty: false,
    });
  }, [activeContext?.cwd, dirtyStatePath, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange?.({
        root: activeContext?.cwd,
        path: dirtyStatePath,
        dirty: false,
      });
    };
  }, [activeContext?.cwd, dirtyStatePath, onDirtyChange]);

  if (!activeContext) {
    return <WorkspacePanelEmpty title={t("workspace.files.noWorkspace")} />;
  }

  if (!selectedWorkspaceFilePath) {
    return <WorkspacePanelEmpty title={t("workspace.files.noContent")} />;
  }

  const mediaVersion = file && (file.truncated ? file.sha256 + "-" + file.mtime_ms : file.sha256);
  const mediaURL = file?.renderable_url?.startsWith("wuu-file://local/")
    ? file.renderable_url + "?v=" + encodeURIComponent(mediaVersion ?? "")
    : file?.renderable_url;
  const fallback = loading ? (
      <WorkspacePanelEmpty title={t("workspace.files.opening")} />
    ) : error ? (
      <WorkspacePanelEmpty
        title={t("workspace.files.openFailedTitle")}
        description={error}
        action={<button type="button" className="secondary-button" onClick={() => setPresenterReloadKey(value => value + 1)}>
          {t("appState.retryAction")}
        </button>}
      />
    ) : !file ? (
      <WorkspacePanelEmpty title={t("workspace.files.noContent")} />
    ) : file.renderable_url ? (
      file.renderable_kind === "video" ? (
        <article className="workspace-file-preview readonly">
          <VideoPreview key={mediaVersion} src={mediaURL!} title={file.path} active={active} />
        </article>
      ) : file.renderable_kind === "pdf" ? (
        <article className="workspace-file-preview readonly">
          <WorkspacePreviewBoundary resourceKey={file.path}>
            <Suspense fallback={<div className="workspace-file-pdf-preview" />}>
              <WorkspacePdfPreview url={file.renderable_url} title={file.path} active={active}
                source={{ workspace: activeContext.cwd, path: file.path, revision: workspacePdfRevision(file) }}
                initialPage={anchor?.startsWith("pdf-page=") ? Number(new URLSearchParams(anchor).get("pdf-page")) : undefined}
                pageRequest={anchor}
                onRefresh={async (signal) => {
                  const refreshed = await service.readFile({ path: file.path, root: activeContext.cwd }, { signal });
                  if (signal.aborted || selectedFileKeyRef.current !== selectedFileKey) return false;
                  receiveFile(refreshed);
                  return refreshed.renderable_kind === "pdf"
                    && refreshed.renderable_url === file.renderable_url
                    && workspacePdfRevision(refreshed) === workspacePdfRevision(file);
                }} />
            </Suspense>
          </WorkspacePreviewBoundary>
        </article>
      ) : (
      <article className="workspace-file-preview readonly">
        <div className="workspace-file-image-preview">
          <img key={mediaVersion} src={mediaURL} alt={file.path} />
        </div>
      </article>
      )
    ) : file.binary ? (
      <WorkspacePanelEmpty
        title={t("workspace.files.cannotPreview")}
        description={t("workspace.files.binary")}
        action={service.capabilities.revealItem ? (
          <button
            className="settings-button"
            type="button"
            onClick={() => void service.revealItem({ path: file.path, root: activeContext.cwd })}
          >
            {t("workspace.files.revealInFileManager")}
          </button>
        ) : undefined}
      />
    ) : (
      <article className="workspace-file-preview readonly">
        {file.truncated ? <p className="workspace-file-preview-notice" role="status">{t("workspace.files.previewTruncated")}</p> : null}
        <FileSelectionSurface key={`${activeContext.cwd}:${file.path}`} workspace={activeContext.cwd} path={file.path} text={text} active={active}>
          {(selectionControls) => (
            <div ref={fileScrollRef} className={`workspace-file-editor-scroll ${isMarkdownReadingMode ? "markdown-reading" : "code"}`}
              onScroll={event => { if (isMarkdownReadingMode && editorResourceID) writeWorkspacePreviewScroll(editorResourceID, event.currentTarget.scrollTop); }}>
              {isMarkdownReadingMode ? (
                <MarkdownDocumentReading
                  ref={markdownHostRef}
                  text={text}
                  cwd={activeContext.cwd}
                  documentPath={file.path}
                  onOpenFile={onOpenFile}
                  allowRawHtml
                  sourceMapping
                />
              ) : active ? (
                <WorkspacePreviewBoundary resourceKey={file.path}>
                  <Suspense fallback={null}>
                    <WorkspaceMonacoEditor
                      {...selectionControls}
                      initialViewState={editorViewStateRef.current}
                      path={file.path}
                      resourceID={editorResourceID ?? `${activeContext.cwd}:${file.path}`}
                      selection={selection}
                      text={text}
                      readOnly
                      onViewStateChange={(viewState) => {
                        editorViewStateRef.current = viewState;
                      }}
                    />
                  </Suspense>
                </WorkspacePreviewBoundary>
              ) : null}
            </div>
          )}
        </FileSelectionSurface>
      </article>
    );
  const presentation = (
    <FilePreviewPresentation
      workspaceRoot={activeContext.cwd}
      workspaceRelativePath={selectedWorkspaceFilePath}
      file={file}
      text={text}
      selection={selection}
      loading={loading}
      error={error}
      fallback={fallback}
      open={onOpenFile}
      reveal={service.capabilities.revealItem ? (path) => service.revealItem({ path, root: activeContext.cwd }) : undefined}
      reload={() => setPresenterReloadKey((value) => value + 1)}
    />
  );
  if (!service.capabilities.exportFile) return presentation;
  return <div className="workspace-file-with-export">
    <div className="workspace-file-export-actions">
      <button type="button" disabled={loading || exporting || !file} onClick={() => {
        if (!file || exporting) return;
        const generation = exportGenerationRef.current;
        setExporting(true);
        void service.exportFile({ path: file.path, root: activeContext.cwd })
          .catch(error => {
            if (exportGenerationRef.current === generation) {
              showActionErrorToast(error, translateCurrent("workspace.files.openFailed"));
            }
          })
          .finally(() => {
            if (exportGenerationRef.current === generation) setExporting(false);
          });
      }}>{t("artifacts.downloadNamed", { name: file?.path ?? selectedWorkspaceFilePath })}</button>
    </div>
    <div className="workspace-file-export-preview">{presentation}</div>
  </div>;
}
