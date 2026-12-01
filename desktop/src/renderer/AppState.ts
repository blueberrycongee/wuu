import type {
  Agent,
  AppServerNotification,
  ConfigChangedNotification,
  DesktopProject,
  GitStatusResult,
  InitializeResult,
  TodoUpdate,
  PluginInventoryChangedNotification,
  RuntimeContext,
  ResponseSelection,
  ServerEvent,
  SideChatSummary,
  Thread,
  ThreadItem,
  ThreadSearchResultItem,
  Turn,
} from "../shared/protocol";
import {
  OPTIMISTIC_TURN_ID_PREFIX,
  reconcileOptimisticTurns,
  type ComposerFile,
  type ComposerImage,
} from "./ComposerMessages";
import { parseRequestedHandoffIntent } from "./HandoffDraft";
import { userMessageBodyText } from "./ThreadItemText";
import { localTurnTiming } from "./LocalTurnTiming";
import { isInternalUserNotificationItem } from "./InternalUserNotification";
import { threadDisplayTitle } from "./ThreadTitles";
import type { FirstRunOnboardingState } from "./FirstRunOnboarding";
import type { CodexRuntimeMenu, PermissionMode } from "./ComposerTypes";
import { sortChildAgents } from "./ThreadAgents";
import {
  hasAuthoritativeTurnItems,
  mergeTurnItemsInOrder,
  orderedTurnItems,
  upsertTurnItemInOrder,
} from "./TurnOrdering";
import {
  isRecord,
  type JsonRecord,
  numberValue,
  recordValue,
  stringValue,
} from "./ToolActivity";
import {
  streamTextKey,
  streamTextStore,
  type StreamTextField,
} from "./StreamText";
import { statusMessageForError } from "./UserFacingErrors";
import {
  formatCurrentDate,
  formatCurrentNumber,
  localizedText,
  translateCurrent as t,
} from "./i18n";

type ConversationPaneID = "primary" | "secondary";

type ComposerDraftState = {
  prompt: string;
  images: ComposerImage[];
  files: ComposerFile[];
  selections?: ResponseSelection[];
};

export type TurnStreamStatus = {
  text: string;
  liveProgress: boolean;
};

function emptyComposerDraft(): ComposerDraftState {
  return { prompt: "", images: [], files: [] };
}

function initialSplitComposerDrafts(): Record<
  ConversationPaneID,
  ComposerDraftState
> {
  return {
    primary: emptyComposerDraft(),
    secondary: emptyComposerDraft(),
  };
}

function cloneComposerDraft(draft: ComposerDraftState): ComposerDraftState {
  return {
    prompt: draft.prompt,
    // A send or navigation snapshot may predate encoding completion.
    images: draft.images.map((image) => ({ ...(image.preparation?.result ?? image) })),
    files: draft.files.map((file) => ({ ...(file.preparation?.result ?? file) })),
    ...(draft.selections?.length ? {
      selections: draft.selections.map((selection) => ({
        ...selection,
        source: { ...selection.source },
      })),
    } : {}),
  };
}

type SessionTab =
  | {
      id: string;
      sideParentThreadId?: string;
      kind: "draft";
      context: RuntimeContext;
      title: string;
      prompt: string;
      images: ComposerImage[];
      files: ComposerFile[];
      createdAt: number;
      selections?: ResponseSelection[];
    }
  | {
      id: string;
      sideParentThreadId?: string;
      kind: "thread";
      context: RuntimeContext;
      threadID: string;
      title: string;
      prompt: string;
      images: ComposerImage[];
      files: ComposerFile[];
      selections?: ResponseSelection[];
    }
  | {
      id: string;
      sideParentThreadId?: string;
      kind: "skills";
      context: RuntimeContext;
      title: string;
    };

type AppState = {
  configError?: string;
  initialized?: InitializeResult;
  runtimeConnectionGeneration?: number;
  // The last committed plugin inventory generation. Skills live in the same
  // publication, so this is the slash catalog's freshness signal even when an
  // update leaves the inventory records themselves byte-identical.
  extensionEpoch?: number;
  // Page selection outlives shell activations, including catalog refreshes.
  nativeSection?: "conversations" | "catalog";
  catalogSection?: "plugins" | "skills";
  catalogPluginID?: string;
  // Composer choices survive graph-only shell replacement within this session.
  codexRuntimeMenu?: CodexRuntimeMenu;
  draftWorktree?: { cwd: string; startBranch: string };
  draftPermissionMode?: PermissionMode | "";
  onboarding?: FirstRunOnboardingState;
  onboardingComplete?: boolean;
  // Pending search addresses survive shell replacement during workspace activation.
  conversationSearchTarget?: {
    id: string; result: ThreadSearchResultItem; query: string; ready: boolean;
    isReadingIntentCurrent?: () => boolean;
  };
  projects: DesktopProject[];
  activeContext?: RuntimeContext;
  activeProjectId?: string;
  gitStatus?: GitStatusResult;
  thread?: Thread;
  secondaryThread?: Thread;
  activePane: ConversationPaneID;
  allowThreadAutoActivation: boolean;
  sessionTabs: SessionTab[];
  activeSessionTabID: string;
  threads: Thread[];
  /** Loaded side conversations belong to their preview tabs across catalog refreshes. */
  sideThreads: Thread[];
  running: boolean;
  status: string;
  // turnTokenUsage tracks per-turn cumulative token counts
  // pushed by the appserver's "turn/usage" notification.
  turnTokenUsage: Record<string, TurnTokenUsage>;
  // turnRequestContext tracks the latest request-shape telemetry emitted
  // during a turn. It explains cache-sensitive context structure without
  // treating provider cache counters as retained conversation size.
  turnRequestContext: Record<string, TurnRequestContextDigest>;
  // turnStreamStatus tracks transient transport lifecycle chips for live turns.
  // It is UI-only state, cleared as soon as the stream reconnects or the turn
  // settles. liveProgress is structural, so chips do not infer animation from
  // Chinese display text.
  turnStreamStatus: Record<string, TurnStreamStatus>;
  // turnStreamTransport remembers the last provider-reported transport for a
  // turn so later reconnect lifecycle events can say "WebSocket" or "SSE"
  // without coupling UI text to provider names.
  turnStreamTransport: Record<string, string>;
  // lastViewedTurnByThreadID remembers the most recent turn that the user
  // has actually been on the thread for. It is the source of truth for the
  // sidebar / session-tab "has-unread" indicator on work sessions — a thread
  // is unread when its latest completed turn ID is not in this map (or the
  // entry is older). Active-tab tracking is what advances this map. The
  // user-visible completion boundary is answer-ready, not runtime cleanup:
  // a still-running turn with a terminal answer counts as completed here,
  // so unread is not deferred until turn/completed and then re-applied.
  lastViewedTurnByThreadID: Record<string, string>;
};

export type ThreadTurnSummary = Pick<
  Turn,
  "id" | "status" | "started_at" | "completed_at" | "duration_ms"
>;

export type ThreadSummary = Omit<
  Thread,
  "turns"
> & {
  turns: ThreadTurnSummary[];
  turn_count: number;
};

type ThreadRunningCandidate = {
  status: Thread["status"];
  turns?: readonly TurnAnswerReadyCandidate[];
  child_agents?: ReadonlyArray<Pick<Agent, "status" | "nested_running_count">>;
};

type TurnAnswerReadyCandidate = Pick<Turn, "status"> &
  Partial<Pick<Turn, "answer_ready_at" | "items">>;

type TurnTokenUsage = {
  threadID: string;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  // contextTokens is the retained conversation estimate produced by the
  // agent loop after request-only context has been excluded. It is what the
  // composer context meter displays.
  contextTokens?: number;
  // contextWindowTokens is the resolved runtime window size for the active
  // model at the time of the latest provider usage report. Reports that omit
  // the ceiling preserve the previous value so the context meter does not
  // flicker to "unknown" between provider reports.
  contextWindowTokens?: number;
  model?: string;
};

export type TurnRequestContextDigest = {
  stepIndex: number;
  messageCount: number;
  stablePrefix: number;
  turnPrefix: number;
  transientMessages: number;
  hiddenMessages: number;
  toolCount: number;
  stablePrefixBytes: number;
  turnPrefixBytes: number;
  messageBytes: number;
  dynamicBytes: number;
  toolSchemaBytes: number;
  promptCacheKey?: string;
  stablePrefixHash?: string;
  turnPrefixHash?: string;
  toolSurfaceHash?: string;
  loadableToolSurfaceHash?: string;
};

export type TurnContextUsage = {
  turnID: string;
  // used is the retained conversation estimate after request-only context
  // has been excluded. Raw provider input/cache usage is not a proxy for
  // this number because it can include one-off tool context.
  used: number;
  window: number;
  inputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  requestContext?: TurnRequestContextDigest;
};

type ContextUsageFallback = {
  model?: string;
  contextWindowTokens?: number;
};

const STREAM_TEXT_FIELDS: StreamTextField[] = ["text", "arguments", "result"];
// Turn usage and request-shape telemetry are UI caches, not the durable turn
// history. Completed turns already persist their usage totals on Turn.
// Keeping a generous recent window preserves model/context fallbacks while
// preventing every 250ms stream sample from copying an ever-growing record.
export const RETAINED_TURN_TELEMETRY_LIMIT = 256;

const INITIAL_DRAFT_SESSION_TAB_ID = "draft:initial";

const initialState: AppState = {
  projects: [],
  activePane: "primary",
  allowThreadAutoActivation: false,
  sessionTabs: [],
  activeSessionTabID: "",
  threads: [],
  sideThreads: [],
  running: false,
  status: "connecting",
  turnTokenUsage: {},
  turnRequestContext: {},
  turnStreamStatus: {},
  turnStreamTransport: {},
  lastViewedTurnByThreadID: {},
};

function reduceServerEvent(state: AppState, event: ServerEvent): AppState {
  switch (event.kind) {
    case "connection-reset":
      return state;
    case "notification":
      return reduceNotification(state, event.message);
    case "server-request": {
      void window.wuu.rejectServerRequest(
        event.message.id,
        `unsupported server request: ${event.message.method}`,
      );
      return state;
    }
    case "server-error":
      return {
        ...state,
        status: statusMessageForError(event.message, localizedText("error.server")),
      };
    case "server-exit":
      return {
        ...state,
        running: false,
        status: event.message.trim() || localizedText("appState.coreExited"),
      };
  }
}

function serverEventTargetsActiveContext(
  event: ServerEvent,
  state: AppState,
): boolean {
  if (event.workdir === state.activeContext?.cwd) return true;
  if (event.kind !== "notification") return false;
  const params = event.message.params as Record<string, unknown> | undefined;
  const threadID = threadIDFromParams(params)
    ?? threadFromRecord(recordValue(params, "thread"))?.id;
  // Execution ownership can differ from the conversation's workspace. Keep
  // session events flowing to loaded conversations without admitting another
  // runtime's configuration or unscoped lifecycle events.
  return Boolean(threadID && threadForTab(state, threadID));
}

type StreamingNotificationHandling =
  | "state"
  | "stream"
  | "stream-state"
  | "background-stream"
  | "skip";

// Both Harness and a mounted inspector may consume the same bridge event.
// Text belongs to the shared stream store and must be appended only once.
const ingestedStreamEvents = new WeakMap<ServerEvent, boolean>();
function ingestStreamOnce(event: ServerEvent, ingest: () => boolean): boolean {
  const previous = ingestedStreamEvents.get(event);
  if (previous !== undefined) return previous;
  const visible = ingest();
  ingestedStreamEvents.set(event, visible);
  return visible;
}

function handleStreamingNotification(
  event: ServerEvent,
  state: AppState,
): StreamingNotificationHandling {
  if (event.kind !== "notification") {
    return "state";
  }
  const notification = event.message;
  const params = notification.params as Record<string, unknown> | undefined;
  switch (notification.method) {
    case "thread/resumed": {
      const thread = threadFromRecord(recordValue(params, "thread"));
      if (thread) {
        // React may apply the snapshot later; live deltas already use this cache.
        ingestStreamOnce(event, () => {
          syncRunningThreadStreamItems(thread);
          return false;
        });
      }
      return "state";
    }
    case "item/agentMessage/delta": {
      const active = notificationTargetsActiveThread(params, state);
      if (!active && !notificationTargetsKnownThread(params, state)) {
        return "skip";
      }
      const hasVisibleText = ingestStreamOnce(event, () => appendStreamDelta(params, "text"));
      return streamHandlingForThread(active, hasVisibleText);
    }
    case "item/agentMessage/replace": {
      const active = notificationTargetsActiveThread(params, state);
      if (!active && !notificationTargetsKnownThread(params, state)) {
        return "skip";
      }
      const hasVisibleText = ingestStreamOnce(event, () => replaceStreamText(params, "text"));
      return streamHandlingForThread(active, hasVisibleText);
    }
    case "item/reasoning/delta": {
      const active = notificationTargetsActiveThread(params, state);
      if (!active && !notificationTargetsKnownThread(params, state)) {
        return "skip";
      }
      const hasVisibleText = ingestStreamOnce(event, () => appendStreamDelta(params, "text"));
      return streamHandlingForThread(active, hasVisibleText);
    }
    case "item/reasoning/replace": {
      const active = notificationTargetsActiveThread(params, state);
      if (!active && !notificationTargetsKnownThread(params, state)) {
        return "skip";
      }
      const hasVisibleText = ingestStreamOnce(event, () => replaceStreamText(params, "text"));
      return streamHandlingForThread(active, hasVisibleText);
    }
    case "item/toolCall/delta": {
      const active = notificationTargetsActiveThread(params, state);
      if (!active && !notificationTargetsKnownThread(params, state)) {
        return "skip";
      }
      ingestStreamOnce(event, () => appendStreamDelta(params, "arguments"));
      return active ? "stream" : "background-stream";
    }
    case "item/toolCall/outputDelta": {
      const active = notificationTargetsActiveThread(params, state);
      if (!active && !notificationTargetsKnownThread(params, state)) {
        return "skip";
      }
      ingestStreamOnce(event, () => appendStreamDelta(params, "result"));
      return active ? "stream" : "background-stream";
    }
    case "turn/event":
      return "skip";
    case "turn/usage":
      return "skip";
    case "item/started":
    case "item/completed":
      if (!notificationTargetsKnownThread(params, state)) {
        return "skip";
      }
      syncStreamItem(params);
      return "state";
    case "item/removed":
      if (!notificationTargetsKnownThread(params, state)) {
        return "skip";
      }
      clearRemovedItemStream(params);
      return "state";
    default:
      return "state";
  }
}

const COALESCED_BACKGROUND_THREAD_METHODS = new Set([
  "item/started",
  "item/completed",
  "item/removed",
]);

/** Tool rows for a session the user is not looking at. The visible tree does not need each one immediately. */
export function isCoalescedBackgroundThreadEvent(event: ServerEvent, state: AppState): boolean {
  if (event.kind !== "notification" || !COALESCED_BACKGROUND_THREAD_METHODS.has(event.message.method)) {
    return false;
  }
  const params = event.message.params as Record<string, unknown> | undefined;
  const threadID = threadIDFromParams(params);
  if (!threadID || threadID === state.thread?.id || threadID === state.secondaryThread?.id) {
    return false;
  }
  return state.threads.some((thread) => thread.id === threadID);
}

function streamHandlingForThread(
  active: boolean,
  hasVisibleText: boolean,
): StreamingNotificationHandling {
  if (!active) {
    return "background-stream";
  }
  return hasVisibleText ? "stream-state" : "stream";
}

function serverEventShouldRefreshGit(event: ServerEvent): boolean {
  if (event.kind !== "notification") {
    return false;
  }
  return (
    event.message.method === "turn/completed" ||
    event.message.method === "turn/error"
  );
}

function notificationTargetsActiveThread(
  params: Record<string, unknown> | undefined,
  state: AppState,
): boolean {
  const threadID = threadIDFromParams(params);
  return (
    !threadID ||
    threadID === state.thread?.id ||
    threadID === state.secondaryThread?.id
  );
}

function notificationTargetsKnownThread(
  params: Record<string, unknown> | undefined,
  state: AppState,
): boolean {
  const threadID = threadIDFromParams(params);
  return !threadID || Boolean(threadForTab(state, threadID));
}

function appendStreamDelta(
  params: Record<string, unknown> | undefined,
  field: StreamTextField,
): boolean {
  const turnID = params?.turn_id as string | undefined;
  const itemID = params?.item_id as string | undefined;
  const delta = params?.delta as string | undefined;
  if (!turnID || !itemID || !delta) {
    return false;
  }
  const key = streamTextKey(turnID, itemID, field);
  if (field !== "text") {
    streamTextStore.append(key, delta);
    return false;
  }
  // Reading the whole value here defeats chunk buffering and makes V8 flatten
  // a growing string for every delta, including streams with no subscribers.
  const hadVisibleText = streamTextStore.hasVisibleText(key);
  streamTextStore.append(key, delta);
  return !hadVisibleText && /\S/.test(delta);
}

function replaceStreamText(
  params: Record<string, unknown> | undefined,
  field: StreamTextField,
): boolean {
  const turnID = params?.turn_id as string | undefined;
  const itemID = params?.item_id as string | undefined;
  const text = params?.text;
  if (!turnID || !itemID || typeof text !== "string") {
    return false;
  }
  const key = streamTextKey(turnID, itemID, field);
  const wasEmpty = !streamTextStore.hasVisibleText(key);
  streamTextStore.replace(key, text);
  return field === "text" && wasEmpty && /\S/.test(text);
}

function syncStreamItem(params: Record<string, unknown> | undefined): void {
  const turnID = params?.turn_id as string | undefined;
  const item = params?.item as ThreadItem | undefined;
  if (!turnID || !item?.id) {
    return;
  }
  const completed = (item.status ?? "in_progress") !== "in_progress";
  const hasFinalText = typeof item.text === "string" && item.text.length > 0;
  const retainTextStream =
    completed &&
    (item.type === "agent_message" || item.type === "reasoning") &&
    !hasFinalText;
  if (typeof item.text === "string") {
    // Snapshots can arrive behind the delta stream, including completed
    // snapshots. Never let an older snapshot shrink the text the user is
    // already reading; release the stream cache only after snapshots catch up.
    if (streamSnapshotCoversCachedValue(turnID, item.id, "text", item.text)) {
      streamTextStore.set(streamTextKey(turnID, item.id, "text"), item.text);
    }
  }
  if (typeof item.arguments === "string") {
    if (
      streamSnapshotCoversCachedValue(
        turnID,
        item.id,
        "arguments",
        item.arguments,
      )
    ) {
      streamTextStore.set(
        streamTextKey(turnID, item.id, "arguments"),
        item.arguments,
      );
    }
  }
  if (typeof item.result === "string") {
    if (streamSnapshotCoversCachedValue(turnID, item.id, "result", item.result)) {
      streamTextStore.set(streamTextKey(turnID, item.id, "result"), item.result);
    }
  }
  if (
    completed &&
    !retainTextStream &&
    itemStreamSnapshotsCoverCachedValues(turnID, item)
  ) {
    window.requestAnimationFrame(() =>
      streamTextStore.clearItem(turnID, item.id),
    );
  }
}

function clearRemovedItemStream(params: Record<string, unknown> | undefined): void {
  const turnID = params?.turn_id as string | undefined;
  const itemID = params?.item_id as string | undefined;
  if (turnID && itemID) {
    streamTextStore.clearItem(turnID, itemID);
  }
}

function streamSnapshotCoversCachedValue(
  turnID: string,
  itemID: string,
  field: StreamTextField,
  snapshotValue: string,
): boolean {
  const key = streamTextKey(turnID, itemID, field);
  if (!streamTextStore.has(key)) {
    return true;
  }
  return snapshotValue.length >= streamTextStore.get(key).length;
}

function itemStreamSnapshotsCoverCachedValues(
  turnID: string,
  item: ThreadItem,
): boolean {
  for (const field of STREAM_TEXT_FIELDS) {
    const key = streamTextKey(turnID, item.id, field);
    if (!streamTextStore.has(key)) {
      continue;
    }
    const value = item[field];
    if (typeof value !== "string") {
      return false;
    }
    if (!streamSnapshotCoversCachedValue(turnID, item.id, field, value)) {
      return false;
    }
  }
  return true;
}

function syncRunningThreadStreamItems(thread: Thread): void {
  for (const turn of thread.turns) {
    if (turn.status !== "in_progress") {
      continue;
    }
    for (const item of turn.items) {
      if ((item.status ?? "in_progress") !== "in_progress") {
        continue;
      }
      syncStreamItem({ turn_id: turn.id, item });
    }
  }
}

type SideChatChange = { parentID: string; id: string; patch?: Partial<SideChatSummary>; metadataOnly?: boolean };

/** Only structural events reach a closed side chat. Never subscribe its text to the stream store. */
export function sideChatChange(notification: AppServerNotification): SideChatChange | undefined {
  const params = notification.params as JsonRecord | undefined;
  switch (notification.method) {
    case "thread/started":
    case "thread/updated":
    case "thread/resumed": {
      const snapshot = recordValue(params, "thread");
      const previousParent = stringValue(params, "previous_parent_id");
      if (previousParent && typeof snapshot?.id === "string") return { parentID: previousParent, id: snapshot.id };
      if (snapshot?.placement !== "side") return;
      const thread = threadFromRecord(snapshot);
      if (!thread?.parent_id || thread.ephemeral) return;
      return { parentID: thread.parent_id, id: thread.id, patch: summarizeSideChat(thread),
        metadataOnly: notification.method === "thread/updated" && !thread.turns.length };
    }
    case "thread/deleted":
    case "turn/started":
    case "turn/completed":
    case "turn/error":
    case "item/completed": {
      const parentID = stringValue(params, "parent_id");
      const id = threadIDFromParams(params);
      if (!id || !parentID || params?.placement !== "side" || params.ephemeral) return;
      if (notification.method === "thread/deleted") return { parentID, id };
      if (notification.method === "item/completed") {
        const item = recordValue(params, "item");
        const turnID = stringValue(params, "turn_id");
        if (!turnID || item?.type !== "agent_message" || item.status !== "completed" || item.terminal !== true) return;
        return { parentID, id, patch: { answer_ready: true, latest_completed_turn_id: turnID } };
      }
      const turn = turnFromRecord(recordValue(params, "turn"));
      if (!turn) return;
      const running = turn.status === "in_progress";
      const ready = running && turnIsAnswerReady(turn);
      const updatedAt = turn.completed_at ?? turn.started_at;
      return { parentID, id, patch: { status: running ? "in_progress" : "idle",
        answer_ready: ready, last_turn_status: turn.status,
        ...(!running || ready ? { latest_completed_turn_id: turn.id } : {}),
        ...(updatedAt ? { updated_at: updatedAt } : {}),
      } };
    }
  }
}

export function applySideChatChange(parent: Thread, change: SideChatChange): Thread {
  const sides = parent.side_chats ?? [];
  const current = sides.find(side => side.id === change.id);
  if (!change.patch) {
    return current ? { ...parent, side_chats: sides.filter(side => side !== current) } : parent;
  }
  // A peer renaming an unloaded side chat emits persisted metadata with
  // empty turns and idle status. Only its execution owner can settle the turn.
  const patch = change.metadataOnly && current
    ? { title: change.patch.title ?? current.title, updated_at: laterTimestamp(current.updated_at, change.patch.updated_at) }
    : change.patch;
  const next: SideChatSummary = {
    title: "", status: "idle", updated_at: parent.updated_at, answer_ready: false,
    ...current, ...patch, id: change.id,
  };
  if (current && (Object.keys(next) as Array<keyof SideChatSummary>).every(key => next[key] === current[key])) return parent;
  const updated = current ? sides.map(side => side === current ? next : side) : [next, ...sides];
  updated.sort((left, right) => (Date.parse(right.updated_at) || 0) - (Date.parse(left.updated_at) || 0));
  return { ...parent, side_chats: updated };
}

export function reduceSideChatChange(state: AppState, change: SideChatChange): AppState {
  if (change.patch && state.threads.some(thread => thread.id === change.id && thread.placement !== "side")) return state;
  return updateThreadByID(state, change.parentID, parent => applySideChatChange(parent, change));
}

function reduceNotification(
  state: AppState,
  notification: AppServerNotification,
): AppState {
  const change = sideChatChange(notification);
  if (change) state = reduceSideChatChange(state, change);
  const params = notification.params as Record<string, unknown> | undefined;
  switch (notification.method) {
    case "config/error": {
      if (typeof params?.message !== "string") return state;
      return { ...state, configError: params.message, status: params.message };
    }
    case "config/changed": {
      if (!state.initialized || !isConfigChangedNotification(params)) {
        return state;
      }
      return {
        ...state,
        configError: undefined,
        status: state.configError && state.status === state.configError ? "ready" : state.status,
        initialized: {
          ...state.initialized,
          provider: params.provider,
          model: params.model,
          effort: params.effort,
          variant: params.variant,
          model_roles: params.model_roles,
          model_aliases: params.model_aliases,
          providers: params.providers,
        },
      };
    }
    case "plugin/inventory/changed": {
      if (!state.initialized || !isPluginInventoryChangedNotification(params)) {
        return state;
      }
      return {
        ...state,
        extensionEpoch: params.epoch,
        initialized: {
          ...state.initialized,
          extension_inventory: params.extension_inventory,
          ...("application_shell" in params ? { application_shell: params.application_shell } : {}),
        },
      };
    }
    case "thread/started":
    case "thread/resumed": {
      const thread = threadFromRecord(recordValue(params, "thread"));
      if (!thread) {
        return state;
      }
      if (thread.placement === "side") {
        // Only opening a side tab admits it. Late lifecycle events cannot reopen a closed one.
        return state.sideThreads.some(side => side.id === thread.id)
          ? updateThreadByID(state, thread.id, current => mergeListedThread(current, thread)) : state;
      }
      if (!threadMatchesActiveContext(thread, state.activeContext)) return state;
      const currentThread = threadForTab(state, thread.id);
      // Creation and resume snapshots can arrive after a newer local send.
      // Preserve that input and its sidebar label through the same merge used
      // by background lists.
      const mergedThread = currentThread
        ? mergeListedThread(currentThread, thread)
        : thread;
      const knownThread = state.threads.some((item) => item.id === thread.id);
      const updatesVisibleThread =
        state.thread?.id === thread.id ||
        state.secondaryThread?.id === thread.id;
      // Auto-activation only ever brings a normal user conversation into the
      // now-empty pane. A read-only subtask session (subagent child) is opened
      // on purpose from the sidebar / agent row — it must never hijack the
      // pane the user is looking at. When a new thread does take over the
      // pane, re-derive the composer running state from that thread instead of
      // inheriting a global flag another session may have set.
      const autoActivateNewThread =
        state.allowThreadAutoActivation &&
        !state.thread &&
        !knownThread &&
        thread.placement !== "side" &&
        !thread.read_only;
      const activateThread =
        state.thread?.id === thread.id || autoActivateNewThread;
      return reconcileSnapshotCompletion(state, {
        ...state,
        thread: activateThread ? mergedThread : state.thread,
        secondaryThread:
          state.secondaryThread?.id === thread.id
            ? mergedThread
            : state.secondaryThread,
        allowThreadAutoActivation: activateThread
          ? true
          : state.allowThreadAutoActivation,
        threads: upsertThread(state.threads, mergedThread),
        sessionTabs: syncThreadSessionTabTitle(state.sessionTabs, mergedThread),
        status: activateThread || updatesVisibleThread ? "ready" : state.status,
        running: autoActivateNewThread
          ? isThreadRunning(mergedThread)
          : state.running,
      });
    }
    case "thread/historyLoaded": {
      const threadID = threadIDFromParams(params);
      if (!threadID || typeof params?.cursor !== "string" || !Array.isArray(params.turns)) return state;
      return updateThreadByID(state, threadID, (thread) => {
        if (thread.history_cursor !== params.cursor) return thread;
        const pages = params.turns as Turn[];
        const currentIDs = new Set(thread.turns.map(turn => turn.id));
        const older = pages.filter(turn => !currentIDs.has(turn.id));
        const retained = thread.turns.map(turn => {
          const earlier = pages.find(page => page.id === turn.id);
          if (!earlier) return turn;
          const ids = new Set(turn.items.map(item => item.id));
          return { ...turn, items: [...earlier.items.filter(item => !ids.has(item.id)), ...turn.items] };
        });
        return { ...thread, turns: [...older, ...retained], history_cursor: typeof params.history_cursor === "string" ? params.history_cursor : undefined };
      });
    }
    case "thread/updated": {
      const thread = threadFromRecord(recordValue(params, "thread"));
      if (!thread) return state;
      if (thread.placement === "side"
        ? !state.sideThreads.some(side => side.id === thread.id)
        : !threadMatchesActiveContext(thread, state.activeContext)) {
        return state;
      }
      return reconcileSnapshotCompletion(
        state,
        updateThreadByID(state, thread.id, (current) => {
          const turns = mergeThreadUpdatedTurns(thread.turns, current.turns);
          return {
            ...reconcileThreadMetadata(current, thread),
            // Lifecycle snapshots can predate a confirmed archive. They may
            // refresh history, but only an explicit unarchive or list refresh
            // can bring that conversation back to the active catalog.
            archived: current.archived === true ? true : thread.archived,
            status: reconciledThreadStatus(thread, current, turns),
            turns,
            child_agents: thread.child_agents ?? current.child_agents,
          };
        }),
      );
    }
    case "agent/updated": {
      const threadID = threadIDFromParams(params);
      const agent = agentFromRecord(recordValue(params, "agent"));
      if (!threadID || !agent || !isDirectChildAgent(threadID, agent)) {
        return state;
      }
      return updateThreadByID(state, threadID, (thread) =>
        upsertThreadChildAgent(thread, agent),
      );
    }
    case "turn/started": {
      const turn = turnFromRecord(recordValue(params, "turn"));
      if (!turn) {
        return state;
      }
      const threadID = threadIDFromParams(params);
      const threadIsActive = threadID === activeThreadIDForState(state);
      const next = updateThreadByID(state, threadID, (thread) => upsertTurn(thread, turn));
      return threadIsActive ? { ...next, running: isThreadRunning(activeThreadForState(next)) } : next;
    }
    case "item/started":
    case "item/completed": {
      const item = params?.item as ThreadItem | undefined;
      const turnID = params?.turn_id as string | undefined;
      const threadID = threadIDFromParams(params);
      if (!item || !turnID) {
        return state;
      }
      const completedAtMS = params?.completed_at_ms as number | undefined;
      const answerReadyAt =
        notification.method === "item/completed" &&
        item.type === "agent_message" &&
        item.status === "completed" &&
        item.terminal === true &&
        typeof completedAtMS === "number" &&
        Number.isFinite(completedAtMS)
          ? new Date(completedAtMS).toISOString()
          : undefined;
      const next = updateThreadByID(state, threadID, (thread) => {
        const updated = upsertTurnItem(thread, turnID, item);
        return answerReadyAt
          ? markTurnAnswerReady(updated, turnID, answerReadyAt)
          : updated;
      });
      return next;
    }
    case "item/removed": {
      const turnID = params?.turn_id as string | undefined;
      const itemID = params?.item_id as string | undefined;
      const threadID = threadIDFromParams(params);
      if (!turnID || !itemID) {
        return state;
      }
      return updateThreadByID(state, threadID, (thread) =>
        removeTurnItem(thread, turnID, itemID),
      );
    }
    case "item/agentMessage/delta":
      return applyDelta(state, params, "text");
    case "item/agentMessage/replace":
      return applyReplace(state, params, "text");
    case "item/reasoning/delta":
      return applyDelta(state, params, "text");
    case "item/reasoning/replace":
      return applyReplace(state, params, "text");
    case "item/toolCall/delta":
      return applyDelta(state, params, "arguments");
    case "item/toolCall/outputDelta":
      return applyDelta(state, params, "result");
    case "turn/completed":
    case "turn/error": {
      const turn = turnFromRecord(recordValue(params, "turn"));
      const threadID = threadIDFromParams(params);
      if (!turn) {
        return threadID === activeThreadIDForState(state)
          ? { ...state, running: false }
          : state;
      }
      releaseSettledTurnStreams(turn);
      // running/status describe the pane the user is looking at. A background
      // session (another tab, or a subagent child) finishing its turn must not
      // clear the active thread's live running indicator or overwrite its
      // status text, so only scope the patch when the turn belongs to the
      // active thread.
      const threadIsActive = threadID === activeThreadIDForState(state);
      return clearTurnStreamStatus(
        updateThreadByID(
          state,
          threadID,
          (thread) => upsertTurn(thread, turn),
          threadIsActive ? { running: false, status: "ready" } : {},
        ),
        turn.id,
        { clearTransport: true },
      );
    }
    case "turn/usage": {
      const turnID = stringValue(params, "turn_id");
      if (!turnID) {
        return state;
      }
      return recordTurnTokenUsage(
        state,
        turnID,
        stringValue(params, "thread_id") ?? "",
        numberValue(params, "input_tokens") ?? 0,
        numberValue(params, "cache_creation_tokens") ?? 0,
        numberValue(params, "cache_read_tokens") ?? 0,
        numberValue(params, "context_window_tokens") ?? 0,
        stringValue(params, "model"),
        numberValue(params, "context_tokens") ?? 0,
      );
    }
    case "turn/event": {
      const turnID = stringValue(params, "turn_id");
      const event = recordValue(params, "event");
      const digest = requestContextDigestFromRecord(
        recordValue(event, "request_context"),
      );
      if (!turnID) {
        return state;
      }
      const providerState = recordValue(event, "provider_state");
      const stateWithTransport = updateTurnStreamTransport(
        state,
        turnID,
        providerState,
      );
      const providerStatus = streamStatusFromProviderState(providerState);
      const stateWithStatus =
        providerStatus === undefined
          ? stateWithTransport
          : setTurnStreamStatus(stateWithTransport, turnID, providerStatus);
      if (!digest) {
        return stateWithStatus;
      }
      return {
        ...stateWithStatus,
        turnRequestContext: withRetainedTurnTelemetry(
          stateWithStatus.turnRequestContext,
          turnID,
          digest,
        ),
      };
    }
    default:
      return state;
  }
}

function isPluginInventoryChangedNotification(
  value: unknown,
): value is PluginInventoryChangedNotification {
  if (!isRecord(value) || typeof value.epoch !== "number" || !Array.isArray(value.extension_inventory)) {
    return false;
  }
  return value.extension_inventory.every((item) =>
    isRecord(item)
    && typeof item.id === "string"
    && typeof item.name === "string"
    && typeof item.kind === "string"
    && typeof item.state === "string"
    && isRecord(item.provenance),
  );
}

function isConfigChangedNotification(
  value: unknown,
): value is ConfigChangedNotification {
  if (!isRecord(value) || typeof value.provider !== "string" || typeof value.model !== "string") {
    return false;
  }
  if (value.effort !== undefined && typeof value.effort !== "string") {
    return false;
  }
  if (value.variant !== undefined && typeof value.variant !== "string") {
    return false;
  }
  return Array.isArray(value.model_roles) && Array.isArray(value.providers);
}

function setTurnStreamStatus(
  state: AppState,
  turnID: string,
  status: TurnStreamStatus | null,
): AppState {
  if (!status || status.text.trim() === "") {
    return clearTurnStreamStatus(state, turnID);
  }
  const existing = state.turnStreamStatus[turnID];
  if (
    existing?.text === status.text &&
    existing.liveProgress === status.liveProgress
  ) {
    return state;
  }
  return {
    ...state,
    turnStreamStatus: {
      ...state.turnStreamStatus,
      [turnID]: status,
    },
  };
}

function clearTurnStreamStatus(
  state: AppState,
  turnID: string,
  options: { clearTransport?: boolean } = {},
): AppState {
  const hasStatus = state.turnStreamStatus[turnID] !== undefined;
  const hasTransport = state.turnStreamTransport[turnID] !== undefined;
  if (!hasStatus && !(options.clearTransport && hasTransport)) {
    return state;
  }
  const nextStatus = hasStatus
    ? { ...state.turnStreamStatus }
    : state.turnStreamStatus;
  if (hasStatus) {
    delete nextStatus[turnID];
  }
  const nextTransport =
    options.clearTransport && hasTransport
      ? { ...state.turnStreamTransport }
      : state.turnStreamTransport;
  if (options.clearTransport && hasTransport) {
    delete nextTransport[turnID];
  }
  return {
    ...state,
    turnStreamStatus: nextStatus,
    turnStreamTransport: nextTransport,
  };
}

function updateTurnStreamTransport(
  state: AppState,
  turnID: string,
  providerState: JsonRecord | undefined,
): AppState {
  const transport = transportFromProviderState(providerState);
  if (!transport || state.turnStreamTransport[turnID] === transport) {
    return state;
  }
  return {
    ...state,
    turnStreamTransport: {
      ...state.turnStreamTransport,
      [turnID]: transport,
    },
  };
}

function transportFromProviderState(
  providerState: JsonRecord | undefined,
): string | undefined {
  if (!providerState) {
    return undefined;
  }
  const fallbackTransport = normalizedTransport(
    stringValue(providerState, "fallback_transport"),
  );
  if (booleanValue(providerState, "fallback_active") === true && fallbackTransport) {
    return fallbackTransport;
  }
  return normalizedTransport(stringValue(providerState, "transport"));
}

function streamStatusFromProviderState(
  providerState: JsonRecord | undefined,
): TurnStreamStatus | undefined {
  if (!providerState) {
    return undefined;
  }
  const diagnostic = stringValue(providerState, "diagnostic");
  const fallbackActive = booleanValue(providerState, "fallback_active") === true;
  if (diagnostic !== "provider_transport_failure" && !fallbackActive) {
    return undefined;
  }
  const failedTransport = failedTransportLabelFromProviderState(providerState);
  const fallbackTransport = transportLabel(
    stringValue(providerState, "fallback_transport"),
  );
  const failurePhase = stringValue(providerState, "transport_failure_phase");
  const eventsEmitted =
    booleanValue(providerState, "events_emitted") === true ||
    failurePhase === "after_message_stream_start";
  if (eventsEmitted) {
    return {
      text: t("appState.streamInterrupted", {
        subject: transportSubject(failedTransport),
      }),
      liveProgress: false,
    };
  }
  if (fallbackTransport) {
    return {
      text: failedTransport
        ? t("appState.transportFallback", {
            failed: failedTransport,
            fallback: fallbackTransport,
          })
        : t("appState.streamFallback", { fallback: fallbackTransport }),
      liveProgress: false,
    };
  }
  return {
    text: t("appState.streamInterrupted", {
      subject: transportSubject(failedTransport),
    }),
    liveProgress: false,
  };
}

function failedTransportLabelFromProviderState(
  providerState: JsonRecord,
): string | undefined {
  const failedTransport = transportLabel(
    stringValue(providerState, "failed_transport"),
  );
  if (failedTransport) {
    return failedTransport;
  }
  const fallbackReason = stringValue(providerState, "fallback_reason")
    ?.trim()
    .toLowerCase();
  if (
    fallbackReason?.includes("websocket") ||
    fallbackReason?.includes("web socket")
  ) {
    return "WebSocket";
  }
  return transportLabel(stringValue(providerState, "transport"));
}

function transportSubject(transport: string | undefined): string {
  return transport
    ? t("appState.namedMessageStream", { transport })
    : t("appState.messageStream");
}

function transportLabel(transport: string | undefined): string | undefined {
  switch (normalizedTransport(transport)) {
    case "websocket":
    case "websocket-cached":
    case "ws":
      return "WebSocket";
    case "sse":
    case "http":
    case "https":
      return "HTTP";
    default:
      return undefined;
  }
}

function normalizedTransport(transport: string | undefined): string | undefined {
  const normalized = transport?.trim().toLowerCase();
  return normalized ? normalized : undefined;
}

function booleanValue(record: JsonRecord, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function positiveInteger(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const integer = Math.floor(value);
  return integer > 0 ? integer : undefined;
}

function releaseSettledTurnStreams(turn: Turn): void {
  if (turn.status === "in_progress") {
    return;
  }
  for (const item of turn.items) {
    if (item.status === "in_progress") {
      continue;
    }
    for (const field of STREAM_TEXT_FIELDS) {
      const value = item[field];
      if (
        typeof value === "string" &&
        value.length > 0 &&
        streamSnapshotCoversCachedValue(turn.id, item.id, field, value)
      ) {
        streamTextStore.clearField(turn.id, item.id, field);
      }
    }
  }
}

function requestContextDigestFromRecord(
  record: JsonRecord | undefined,
): TurnRequestContextDigest | undefined {
  if (!record) {
    return undefined;
  }
  const stepIndex = numberValue(record, "step_index");
  const messageCount = numberValue(record, "message_count");
  const stablePrefix = numberValue(record, "stable_prefix");
  const turnPrefix = numberValue(record, "turn_prefix");
  if (
    stepIndex === undefined ||
    messageCount === undefined ||
    stablePrefix === undefined ||
    turnPrefix === undefined
  ) {
    return undefined;
  }
  return {
    stepIndex,
    messageCount,
    stablePrefix,
    turnPrefix,
    transientMessages: numberValue(record, "transient_messages") ?? 0,
    hiddenMessages: numberValue(record, "hidden_messages") ?? 0,
    toolCount: numberValue(record, "tool_count") ?? 0,
    stablePrefixBytes: numberValue(record, "stable_prefix_bytes") ?? 0,
    turnPrefixBytes: numberValue(record, "turn_prefix_bytes") ?? 0,
    messageBytes: numberValue(record, "message_bytes") ?? 0,
    dynamicBytes: numberValue(record, "dynamic_bytes") ?? 0,
    toolSchemaBytes: numberValue(record, "tool_schema_bytes") ?? 0,
    promptCacheKey: stringValue(record, "prompt_cache_key"),
    stablePrefixHash: stringValue(record, "stable_prefix_hash"),
    turnPrefixHash: stringValue(record, "turn_prefix_hash"),
    toolSurfaceHash: stringValue(record, "tool_surface_hash"),
    loadableToolSurfaceHash: stringValue(
      record,
      "loadable_tool_surface_hash",
    ),
  };
}

function applyDelta(
  state: AppState,
  params: Record<string, unknown> | undefined,
  field: "text" | "arguments" | "result",
): AppState {
  const threadID = threadIDFromParams(params);
  const turnID = params?.turn_id as string | undefined;
  const itemID = params?.item_id as string | undefined;
  const delta = params?.delta as string | undefined;
  if (!turnID || !itemID || !delta) {
    return state;
  }
  return updateThreadByID(state, threadID, (thread) =>
    updateTurnItem(thread, turnID, itemID, (item) => ({
      ...item,
      [field]: `${item[field] ?? ""}${delta}`,
    })),
  );
}

function applyReplace(
  state: AppState,
  params: Record<string, unknown> | undefined,
  field: "text" | "arguments" | "result",
): AppState {
  const threadID = threadIDFromParams(params);
  const turnID = params?.turn_id as string | undefined;
  const itemID = params?.item_id as string | undefined;
  const text = params?.text;
  if (!turnID || !itemID || typeof text !== "string") {
    return state;
  }
  return updateThreadByID(state, threadID, (thread) =>
    updateTurnItem(thread, turnID, itemID, (item) => ({
      ...item,
      [field]: text,
    })),
  );
}

function threadIDFromParams(
  params: Record<string, unknown> | undefined,
): string | undefined {
  const threadID = params?.thread_id;
  return typeof threadID === "string" && threadID ? threadID : undefined;
}

function updateThreadByID(
  state: AppState,
  threadID: string | undefined,
  update: (thread: Thread) => Thread,
  activePatch: Partial<Pick<AppState, "running" | "status">> = {},
): AppState {
  if (!threadID) {
    return state;
  }
  const primaryActive = state.thread?.id === threadID;
  const secondaryActive = state.secondaryThread?.id === threadID;
  if (
    (primaryActive && state.thread) ||
    (secondaryActive && state.secondaryThread)
  ) {
    const currentThread = primaryActive ? state.thread : state.secondaryThread;
    if (!currentThread) {
      return state;
    }
    const thread = update(currentThread);
    const patch =
      activeThreadIDForState(state) === threadID ||
      activePatch.running === false
        ? activePatch
        : {};
    return {
      ...state,
      ...patch,
      thread: primaryActive ? thread : state.thread,
      secondaryThread: secondaryActive ? thread : state.secondaryThread,
      // Explicit updates, including title rollback, must reach every projection.
      // Incoming snapshots reconcile their titles before entering this callback.
      threads: replaceThreadPreservingOrder(state.threads, thread)
        ?? sortThreads([...state.threads.filter((item) => item.id !== thread.id), thread]),
      sessionTabs: syncThreadSessionTabTitle(state.sessionTabs, thread),
    };
  }
  const side = state.sideThreads.find(thread => thread.id === threadID);
  if (side) {
    const updated = update(side);
    if (updated === side) return state;
    return { ...state, sideThreads: state.sideThreads.map(thread => thread === side ? updated : thread),
      sessionTabs: syncThreadSessionTabTitle(state.sessionTabs, updated) };
  }
  const index = state.threads.findIndex((thread) => thread.id === threadID);
  if (index < 0) {
    return state;
  }
  const updatedThread = update(state.threads[index]);
  if (updatedThread === state.threads[index]) {
    return state;
  }
  const preserved = replaceThreadPreservingOrder(state.threads, updatedThread);
  const threads = preserved ?? sortThreads(
    state.threads.map((thread, threadIndex) => threadIndex === index ? updatedThread : thread),
  );
  return {
    ...state,
    threads,
    sessionTabs: syncThreadSessionTabTitle(state.sessionTabs, updatedThread),
  };
}

function updateThread(
  state: AppState,
  update: (thread: Thread) => Thread,
): AppState {
  if (!state.thread) {
    return state;
  }
  const thread = update(state.thread);
  return { ...state, thread, threads: upsertThread(state.threads, thread) };
}

/**
 * Salvage locally-known tail turns/items when a thread resume returns a
 * snapshot that lags behind what the client already holds.
 *
 * Switching session tabs re-resumes the target thread and would otherwise
 * replace its turns wholesale with the server snapshot (selectThread in
 * App.tsx). When the user just sent a message and immediately switched away
 * and back, that snapshot can still be missing the just-sent turn — it lives
 * only in client state (an optimistic turn whose turn/start hasn't committed,
 * or a freshly-committed turn the store snapshot lags on) — so the message
 * disappears on return.
 *
 * We only salvage when the resumed turns are a strict prefix of the turns the
 * client already holds — either by whole turns or by extra items at the end of
 * an existing turn. That is the unambiguous "client is ahead" signature. Any
 * other divergence (an edit/fork that truncated history, or a server snapshot
 * that is genuinely ahead of the client) breaks the prefix match, and we defer
 * to the resumed snapshot as authoritative. The overlapping prefix always uses
 * the server's turn/item objects unless they regress a known completion
 * boundary; the client's extra tail carries over. Full terminal turns are
 * authoritative even when their items
 * are a prefix: missing items there are obsolete, not newer local work.
 */
export function reconcileResumedThreadTurns(
  resumed: Thread,
  local: Thread | undefined,
): Thread {
  if (local) resumed = reconcileThreadMetadata(local, resumed);
  const localTurns = local ? reconcileOptimisticTurns(local.turns, resumed.turns) : undefined;
  if (localTurns) {
    const turns = preserveTurnCompletions(resumed.turns, localTurns);
    const status = reconciledThreadStatus(resumed, local, turns);
    if (turns !== resumed.turns || status !== resumed.status) resumed = { ...resumed, turns, status };
  }
  if (!localTurns || localTurns.length < resumed.turns.length) {
    return resumed;
  }
  for (let index = 0; index < resumed.turns.length; index += 1) {
    if (resumed.turns[index].id !== localTurns[index].id) {
      return resumed;
    }
    if (!turnItemsArePrefix(resumed.turns[index], localTurns[index])) {
      return resumed;
    }
  }
  let changed = false;
  const mergedTurns = resumed.turns.map((turn, index) => {
    const localTurn = localTurns[index];
    if (hasAuthoritativeTurnItems(turn) || localTurn.items.length <= turn.items.length) {
      return turn;
    }
    changed = true;
    return {
      ...turn,
      items: [...turn.items, ...localTurn.items.slice(turn.items.length)],
    };
  });
  const salvagedTail = localTurns.slice(resumed.turns.length);
  if (salvagedTail.length > 0) {
    changed = true;
  }
  return changed
    ? { ...resumed, turns: [...mergedTurns, ...salvagedTail] }
    : resumed;
}

// A history edit first rewinds the server thread, then immediately starts a
// replacement turn. Preserve that local placeholder when the rewind's
// thread/updated notification arrives after the optimistic render. A follow-up
// started after the previous answer is ready is the same shape: keep an
// in-progress tail when a stale snapshot still omits it.
function mergeThreadUpdatedTurns(incoming: Turn[], current: Turn[]): Turn[] {
  current = reconcileOptimisticTurns(current, incoming);
  incoming = preserveTurnCompletions(incoming, current);
  if (incoming.length === 0) {
    return current;
  }
  if (incoming.length >= current.length) {
    return incoming;
  }
  for (let index = 0; index < incoming.length; index += 1) {
    if (incoming[index].id !== current[index].id) {
      return incoming;
    }
  }
  const localTail = current.slice(incoming.length);
  return localTail.every(
    (turn) =>
      turn.status === "in_progress" ||
      turn.id.startsWith(OPTIMISTIC_TURN_ID_PREFIX),
  )
    ? [...incoming, ...localTail]
    : incoming;
}

function preserveTurnCompletion(incoming: Turn, previous: Turn | undefined): Turn {
  // Both completion boundaries are monotonic for the same turn, including
  // the final answer before provider cleanup releases the execution lease.
  if (
    previous && incoming.status === "in_progress" && (
      previous.status !== "in_progress" ||
      (turnIsAnswerReady(previous) && !turnIsAnswerReady(incoming))
    )
  ) {
    return previous;
  }
  return incoming;
}

function preserveTurnCompletions(incoming: Turn[], current: Turn[]): Turn[] {
  const currentByID = new Map(current.map((turn) => [turn.id, turn]));
  const turns = incoming.map((turn) =>
    preserveTurnCompletion(turn, currentByID.get(turn.id)),
  );
  return turns.every((turn, index) => turn === incoming[index]) ? incoming : turns;
}

function reconciledThreadStatus(
  incoming: Thread,
  previous: Thread | undefined,
  turns: Turn[],
): Thread["status"] {
  // Preserving settled turns alone is insufficient: status is also consulted
  // by the sidebar and composer, so a stale thread flag must not revive them.
  return incoming.status === "in_progress" && previous?.status === "idle" &&
    !turns.some((turn) => turn.status === "in_progress")
    ? "idle"
    : incoming.status;
}

function turnItemsArePrefix(resumed: Turn, local: Turn): boolean {
  if (resumed.items.length > local.items.length) {
    return false;
  }
  for (let index = 0; index < resumed.items.length; index += 1) {
    if (resumed.items[index].id !== local.items[index].id) {
      return false;
    }
  }
  return true;
}

function sameSidebarOrder(left: Thread, right: Thread): boolean {
  const leftRunning = isThreadRunning(left);
  const rightRunning = isThreadRunning(right);
  return leftRunning === rightRunning
    && sidebarThreadSortTime(left, leftRunning) === sidebarThreadSortTime(right, rightRunning);
}

// Tool events rewrite one session without moving its sidebar row. Re-sorting
// the whole list on each of those events is what makes a background ACP
// session expensive once the workspace has a long session list.
function replaceThreadPreservingOrder(threads: Thread[], thread: Thread): Thread[] | undefined {
  const index = threads.findIndex((item) => item.id === thread.id);
  if (index < 0) {
    return undefined;
  }
  const current = threads[index];
  if (!sameSidebarOrder(current, thread)) {
    return undefined;
  }
  if (current === thread) {
    return threads;
  }
  const next = threads.slice();
  next[index] = thread;
  return next;
}

function upsertThread(threads: Thread[], thread: Thread | undefined): Thread[] {
  if (thread && isThread(thread)) {
    const threadID = thread.id;
    const existing = threads.find((item) => item.id === threadID);
    if (existing) thread = reconcileThreadMetadata(existing, thread);
    const preserved = replaceThreadPreservingOrder(threads, thread);
    if (preserved) {
      return preserved;
    }
  }
  const validThreads = sortThreads(threads);
  if (!isThread(thread)) {
    return validThreads;
  }
  // Archive semantics intentionally retain the thread in `state.threads` so the
  // Settings → Archive page can list every archived session, and so the archive
  // action stays reversible from there. Read-only threads are still real
  // conversations that need to render — they only differ in mutation rights.
  // Filtering archived out of sidebar surfaces is the job of pinnedThreads /
  // workspaceThreads, not of this generic upsert.
  const index = validThreads.findIndex((item) => item.id === thread.id);
  if (index < 0) {
    return sortThreads([thread, ...validThreads]);
  }
  const next = validThreads.slice();
  next[index] = thread;
  return sortThreads(next);
}

function conversationPaneThreadsByID(
  threads: Thread[],
  primaryThread?: Thread,
  secondaryThread?: Thread,
): Map<string, Thread> {
  const byID = new Map<string, Thread>();
  for (const thread of threads) {
    byID.set(thread.id, thread);
  }
  if (primaryThread) {
    byID.set(primaryThread.id, primaryThread);
  }
  if (secondaryThread) {
    byID.set(secondaryThread.id, secondaryThread);
  }
  return byID;
}

function sortThreads(threads: Thread[]): Thread[] {
  // Two-section sort: running threads first, then settled ones. Keys come from
  // `sidebarThreadSortTime`, so a running thread keeps one position for as long
  // as it runs. Settled threads keep the recency-first behavior, so the most
  // recently completed conversation bubbles to the top of the settled group.
  // Archived threads stay in the list so the Settings → Archive page can show
  // them; sidebar surfaces must filter them out themselves.
  const valid = threads.filter((thread): thread is Thread => isThread(thread));
  return sortThreadCandidates(valid);
}

function summarizeAgentForSidebar(agent: Agent): Agent {
  return {
    id: agent.id,
    type: agent.type,
    task_name: agent.task_name,
    agent_profile: agent.agent_profile,
    agent_path: agent.agent_path,
    parent_id: agent.parent_id,
    description: agent.description,
    status: agent.status,
    nested_count: agent.nested_count,
    nested_running_count: agent.nested_running_count,
    started_at: agent.started_at,
    completed_at: agent.completed_at,
    pinned: agent.pinned,
    archived: agent.archived,
  };
}

function summarizeTurnForSidebar(turn: Turn): ThreadTurnSummary {
  const answerReady = turn.status === "in_progress" && turnIsAnswerReady(turn);
  return {
    id: turn.id,
    status: answerReady ? "completed" : turn.status,
    started_at: turn.started_at,
    completed_at:
      turn.completed_at ?? (answerReady ? turn.answer_ready_at : undefined),
    duration_ms: turn.duration_ms,
  };
}

function summarizeThreadForSidebar(
  thread: Thread,
  runningThreadIDs?: ReadonlySet<string>,
): ThreadSummary {
  const answerReady = activeTurnIsAnswerReady(thread);
  const status =
    answerReady && thread.status === "in_progress" ? "idle" : thread.status;
  return {
    id: thread.id,
    parent_id: thread.parent_id,
    agent_path: thread.agent_path,
    preview: thread.preview,
    title: thread.title,
    title_revision: thread.title_revision,
    source: thread.source,
    model_provider: thread.model_provider,
    model: thread.model,
    engine_id: thread.engine_id,
    cwd: thread.cwd,
    workspace_id: thread.workspace_id,
    workspace_kind: thread.workspace_kind,
    status: runningThreadIDs?.has(thread.id) && !answerReady ? "in_progress" : status,
    session_control: thread.session_control,
    ephemeral: thread.ephemeral,
    read_only: thread.read_only,
    pinned: thread.pinned,
    folder_id: thread.folder_id,
    archived: thread.archived,
    archive_reason: thread.archive_reason,
    forked_from_id: thread.forked_from_id,
    forked_from_turn_id: thread.forked_from_turn_id,
    forked_from_item_id: thread.forked_from_item_id,
    worktree: thread.worktree,
    created_at: thread.created_at,
    updated_at: thread.updated_at,
    latest_completed_turn_id: thread.latest_completed_turn_id,
    turns: thread.turns.map(summarizeTurnForSidebar),
    turn_count: thread.turns.length,
    child_agents: thread.child_agents?.map(summarizeAgentForSidebar),
    side_chats: thread.side_chats,
  };
}

function summarizeThreadsForSidebar(
  threads: Thread[],
  runningThreadIDs?: ReadonlySet<string>,
): ThreadSummary[] {
  // Apply sidebar visibility at the shared Thread -> ThreadSummary boundary.
  // Project buckets consume these summaries directly, so leaving filtering to
  // their downstream sort path lets live subagent thread updates leak into the
  // left rail even though pinned and scratch sections hide them correctly.
  // Cross-workdir running state belongs at the same boundary: every sidebar
  // bucket must see it, including ordinary project sections whose cached thread
  // snapshots do not receive the active renderer's turn lifecycle updates.
  return sortThreadSummaries(
    threads.filter(thread => thread.placement !== "side").map((thread) => summarizeThreadForSidebar(thread, runningThreadIDs)),
  );
}

function summarizeWorkspaceThreadsForSidebar(
  workspaceThreadsByWorkspaceID: Record<string, Thread[]>,
  liveThreads: readonly Thread[],
  runningThreadIDs?: ReadonlySet<string>,
): Record<string, ThreadSummary[]> {
  // Project buckets come from the sidebar's own thread cache, which does not
  // receive the active renderer's turn lifecycle updates. Overlay the live
  // thread records before summarizing so a click-time optimistic turn reaches
  // project rows and the bell's running section right away instead of waiting
  // for the main process to report it back through runningThreadIDs. The
  // pinned and scratch buckets already derive from live state; without this
  // overlay project buckets sit one freshness tier behind them.
  //
  // Bucket membership stays owned by the cache: a live record only replaces a
  // cached one that is already in the bucket, so this never invents rows for a
  // project the cache has not listed yet.
  const liveByID = new Map<string, Thread>();
  for (const thread of liveThreads) {
    liveByID.set(thread.id, thread);
  }
  const next: Record<string, ThreadSummary[]> = {};
  for (const [workspaceID, threads] of Object.entries(workspaceThreadsByWorkspaceID)) {
    next[workspaceID] = summarizeThreadsForSidebar(
      threads.map((thread) => {
        const live = liveByID.get(thread.id);
        return live ? reconcileThreadMetadata(thread, live) : thread;
      }),
      runningThreadIDs,
    );
  }
  return next;
}

function sortThreadSummaries(threads: ThreadSummary[]): ThreadSummary[] {
  const valid = threads.filter(
    (thread): thread is ThreadSummary =>
      Boolean(thread && typeof thread.id === "string") &&
      !thread.archived &&
      !thread.read_only &&
      // The sidebar lists root sessions of a project. A thread whose
      // parent_id is set is a host-managed worker. Those live
      // under the parent thread's info panel ("子任务"), not in the
      // sidebar navigation list, regardless of pin state.
      !thread.parent_id &&
      // Older/recovered worker records can lose parent_id while retaining
      // their agent_path. agent_path is worker-only metadata, so keep these
      // records out of the root-session rail as well.
      !thread.agent_path,
  );
  return sortThreadCandidates(valid);
}

type ThreadSortCandidate = ThreadRunningCandidate &
  Pick<Thread, "created_at" | "updated_at">;

type ThreadSortEntry<T extends ThreadSortCandidate> = {
  thread: T;
  time: number;
};

function sortThreadCandidates<T extends ThreadSortCandidate>(threads: T[]): T[] {
  const running: ThreadSortEntry<T>[] = [];
  const settled: ThreadSortEntry<T>[] = [];
  for (const thread of threads) {
    const threadRunning = isThreadRunning(thread);
    const entry = {
      thread,
      time: sidebarThreadSortTime(thread, threadRunning),
    };
    (threadRunning ? running : settled).push(entry);
  }
  const byNewest = (left: ThreadSortEntry<T>, right: ThreadSortEntry<T>) =>
    right.time - left.time;
  running.sort(byNewest);
  settled.sort(byNewest);
  return [
    ...running.map((entry) => entry.thread),
    ...settled.map((entry) => entry.thread),
  ];
}

function threadCreatedTime(thread: Pick<Thread, "created_at" | "updated_at">): number {
  const createdAt = Date.parse(thread.created_at);
  return Number.isFinite(createdAt) ? createdAt : 0;
}

/**
 * Ordering key for a sidebar session row.
 *
 * `updated_at` advances every time the host projects an item, so it only orders
 * a row that has settled. A row that is still running keeps a creation-time key
 * instead: the list must hold still while the sessions in it stream. The
 * workspace sections and the attention view share this key so the same session
 * cannot be ordered differently in each.
 */
export function sidebarThreadSortTime(
  thread: Pick<Thread, "created_at" | "updated_at">,
  running: boolean,
): number {
  return running ? threadCreatedTime(thread) : threadTime(thread);
}

function mergeListedThreads(current: Thread[], listed: Thread[]): Thread[] {
  const currentByID = new Map(
    current.filter(isThread).map((thread) => [thread.id, thread]),
  );
  // `listed` is built as [...live, ...archived-local-copies], so the same id can
  // appear twice when a listing fetched before a local archive/unarchive flip
  // lands after the optimistic update. Keep the later (local intent) snapshot
  // instead of emitting two rows for one conversation.
  const deduped = new Map<string, Thread>();
  for (const thread of listed) {
    deduped.set(thread.id, thread);
  }
  return sortThreads(
    [...deduped.values()].map((thread) => {
      const existing = currentByID.get(thread.id);
      if (!existing) {
        return thread;
      }
      return mergeListedThread(existing, thread);
    }),
  );
}

// Titles and organization changes do not advance updated_at. Preserve snapshots
// changed while a list request was in flight instead of ordering by timestamp.
export function reconcileSidebarThreadList(
  requested: Thread[] | undefined,
  current: Thread[] | undefined,
  listed: Thread[],
): Thread[] {
  const before = new Map((requested ?? []).map((thread) => [thread.id, thread]));
  const now = new Map((current ?? []).map((thread) => [thread.id, thread]));
  const result = new Map(listed.map((thread) => [thread.id, thread]));
  for (const id of before.keys()) {
    if (!now.has(id)) result.delete(id);
  }
  for (const [id, thread] of now) {
    if (before.get(id) !== thread) {
      const incoming = result.get(id);
      result.set(id, incoming ? reconcileThreadMetadata(incoming, thread) : thread);
    }
  }
  return sortThreads([...result.values()]);
}

// A later turn timestamp does not make its captured title newer. Title
// revisions are committed with the title and survive reconnects and restarts.
function reconcileThreadMetadata(existing: Thread, incoming: Thread): Thread {
  if (incoming.side_chats === undefined && existing.side_chats !== undefined) {
    incoming = { ...incoming, side_chats: existing.side_chats };
  }
  if (existing.title?.trim() && (
    !incoming.title?.trim() ||
    (existing.title_revision ?? 0) > (incoming.title_revision ?? 0)
  )) {
    return {
      ...incoming,
      title: existing.title,
      title_revision: existing.title_revision,
      preview: existing.preview,
    };
  }
  return incoming;
}

function mergeListedThread(existing: Thread, listed: Thread): Thread {
  listed = reconcileThreadMetadata(existing, listed);
  const turns = mergeListedThreadTurns(existing.turns, listed.turns);
  return {
    ...listed,
    title: listed.title?.trim() ? listed.title : existing.title,
    preview: listed.preview?.trim() ? listed.preview : existing.preview,
    status: reconciledThreadStatus(listed, existing, turns),
    turns,
    child_agents:
      listed.child_agents !== undefined
        ? listed.child_agents
        : existing.child_agents,
  };
}

function mergeListedThreadTurns(existing: Turn[], listed: Turn[]): Turn[] {
  existing = reconcileOptimisticTurns(existing, listed);
  if (listed.length === 0) {
    return existing.length === 0 ? listed : existing;
  }

  let merged = listed;
  if (
    existing.length >= listed.length &&
    listed.every(
      (turn, index) =>
        turn.id === existing[index].id && turnItemsArePrefix(turn, existing[index]),
    )
  ) {
    let needsMerge = existing.length > listed.length;
    const listedTurns = listed.map((turn, index) => {
      const local = existing[index];
      if (hasAuthoritativeTurnItems(turn) || local.items.length <= turn.items.length) {
        return turn;
      }
      needsMerge = true;
      const mergedTurn = {
        ...turn,
        items: [...turn.items, ...local.items.slice(turn.items.length)],
      };
      const localKeys = Object.keys(local) as Array<keyof Turn>;
      const mergedKeys = Object.keys(mergedTurn);
      const unchanged =
        localKeys.length === mergedKeys.length &&
        localKeys.every((key) => {
          if (key !== "items") {
            return Object.is(local[key], mergedTurn[key]);
          }
          return (
            local.items.length === mergedTurn.items.length &&
            local.items.every((item, itemIndex) => item === mergedTurn.items[itemIndex])
          );
        });
      return unchanged ? local : mergedTurn;
    });
    if (needsMerge) {
      merged = [...listedTurns, ...existing.slice(listed.length)];
    }
  }

  const result = preserveTurnCompletions(merged, existing);
  // A shorter listed snapshot can preserve the cached tail while reusing the
  // same listed prefix on every reconciliation. Keep the original array once
  // every resulting element is already present at the same position; callers
  // use this identity to stop cache synchronization effects from self-looping.
  if (
    result.length === existing.length &&
    result.every((turn, index) => turn === existing[index])
  ) {
    return existing;
  }
  return result;
}

function reconcileListedThreadState(state: AppState, listed: Thread[]): AppState {
  // thread/list carries live threads only; archived entries live in renderer
  // state and must survive the merge (Settings → Archive reads them).
  const archived = state.threads.filter((thread) => thread.archived);
  const threads = mergeListedThreads(state.threads, [...listed, ...archived]);
  const listedByID = new Map(threads.map((thread) => [thread.id, thread]));
  const thread = state.thread
    ? (listedByID.get(state.thread.id) ?? state.thread)
    : undefined;
  const secondaryThread = state.secondaryThread
    ? (listedByID.get(state.secondaryThread.id) ?? state.secondaryThread)
    : undefined;

  releaseNewlySettledTurnStreams(state.thread, thread);
  releaseNewlySettledTurnStreams(state.secondaryThread, secondaryThread);

  const sessionTabs = threads.reduce(
    (tabs, listedThread) => syncThreadSessionTabTitle(tabs, listedThread),
    state.sessionTabs,
  );
  const reconciled = { ...state, threads, thread, secondaryThread, sessionTabs };
  const wasRunning = state.running || isThreadRunning(activeThreadForState(state));
  const running = isThreadRunning(activeThreadForState(reconciled));
  return {
    ...reconciled,
    running,
    status: wasRunning && !running ? "ready" : state.status,
  };
}

function releaseNewlySettledTurnStreams(
  previous: Thread | undefined,
  next: Thread | undefined,
): void {
  if (!previous || !next) {
    return;
  }
  const previousByID = new Map(previous.turns.map((turn) => [turn.id, turn]));
  for (const turn of next.turns) {
    if (
      turn.status !== "in_progress" &&
      previousByID.get(turn.id)?.status === "in_progress"
    ) {
      releaseSettledTurnStreams(turn);
    }
  }
}

function reconcileSnapshotCompletion(previous: AppState, next: AppState): AppState {
  releaseNewlySettledTurnStreams(previous.thread, next.thread);
  releaseNewlySettledTurnStreams(previous.secondaryThread, next.secondaryThread);
  const before = activeThreadForState(previous);
  const after = activeThreadForState(next);
  // A snapshot can repair a missed terminal event. Only clear a running turn's
  // flag, not independent submission/compaction state or another pane's work.
  return before?.id === after?.id && isThreadRunning(before) && !isThreadRunning(after)
    ? { ...next, running: false, status: "ready" }
    : next;
}

export function mergeSidebarThread(existing: Thread, incoming: Thread): Thread {
  return mergeListedThread(existing, incoming);
}

function conversationSearchThreadMeta(thread: Thread): string {
  const updatedAt = threadTime(thread);
  const timeLabel =
    updatedAt > 0 ? conversationSearchTimeLabel(updatedAt) : t("appState.unknownTime");
  return thread.pinned
    ? t("appState.pinnedTime", { time: timeLabel })
    : timeLabel;
}

function conversationSearchTimeLabel(atMs: number, nowMs = Date.now()): string {
  const elapsedMs = Math.max(0, nowMs - atMs);
  if (elapsedMs < 60_000) {
    return t("time.justNow");
  }
  if (elapsedMs < 60 * 60_000) {
    const minutes = Math.floor(elapsedMs / 60_000);
    return t(minutes === 1 ? "time.minuteAgo" : "time.minutesAgo", {
      count: formatCurrentNumber(minutes),
    });
  }

  const date = new Date(atMs);
  const now = new Date(nowMs);
  if (sameCalendarDay(date, now)) {
    return t("appState.todayAt", { time: formatHourMinute(date) });
  }

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameCalendarDay(date, yesterday)) {
    return t("appState.yesterdayAt", { time: formatHourMinute(date) });
  }

  if (date.getFullYear() === now.getFullYear()) {
    return formatCurrentDate(date, { month: "short", day: "numeric" });
  }
  return formatCurrentDate(date, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function sameCalendarDay(left: Date, right: Date): boolean {
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

function formatHourMinute(date: Date): string {
  return formatCurrentDate(date, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

// R4: threads that don't belong to any registered workspace are almost
// always no-project scratch conversations, whose cwd is an internal
// ~/.wuu/scratch/<date> directory (see allocateNoProjectCwd in
// src/main/projects.ts). Falling back to that directory's basename used to
// surface the raw date-stamped folder name in the search result's context
// label — a wuu implementation detail nobody asked to see. "无工作区" reads
// the same way the sidebar's scratch group already does.
function conversationSearchContextLabel(
  thread: Thread,
  projects: DesktopProject[],
): string {
  const project = projects.find((candidate) => threadBelongsToWorkspace(thread, candidate));
  return project?.name ?? t("appState.noWorkspace");
}

function pinnedThreads(threads: Thread[]): Thread[] {
  return sortThreads(threads).filter((thread) => thread.pinned && !thread.archived);
}

function pinnedThreadSummaries(threads: ThreadSummary[]): ThreadSummary[] {
  return sortThreadSummaries(threads).filter((thread) => thread.pinned);
}

function workspaceThreads(threads: Thread[]): Thread[] {
  return sortThreads(threads).filter((thread) => !thread.pinned && !thread.archived);
}

function workspaceThreadSummaries(threads: ThreadSummary[]): ThreadSummary[] {
  return sortThreadSummaries(threads).filter((thread) => !thread.pinned);
}

export function threadWorkspacePath(
  thread: Pick<Thread, "cwd" | "worktree">,
): string {
  return thread.worktree?.base_repo?.trim() || thread.cwd;
}

export function threadBelongsToWorkspace(
  thread: Pick<Thread, "cwd" | "workspace_id" | "worktree">,
  project: Pick<DesktopProject, "id" | "path">,
): boolean {
  if (thread.workspace_id?.trim()) {
    return thread.workspace_id === project.id;
  }
  return sameDesktopPath(threadWorkspacePath(thread), project.path);
}

function sameDesktopPath(left: string, right: string): boolean {
  return cleanDesktopPath(left) === cleanDesktopPath(right);
}

function cleanDesktopPath(path: string): string {
  const trimmed = path.trim();
  const withoutTrailingSlash = trimmed.replace(/\/+$/, "");
  return withoutTrailingSlash || trimmed;
}

/**
 * Resolve the RuntimeContext a thread should open under. A cwd match against
 * a registered project always wins, even when the thread's own
 * workspace_kind says otherwise (e.g. a thread created before a project was
 * registered at that path). Everything else resolves to a no_project context
 * rooted at the thread's own cwd so the workspace panel follows the thread
 * instead of staying on the previously active project. The desktop no longer
 * creates no-project conversations; this remains the read path for legacy
 * and CLI-owned sessions.
 */
export function resolveThreadRuntimeContext(
  thread: Thread,
  projects: DesktopProject[],
): Exclude<RuntimeContext, { kind: "user" }> {
  const project = projects.find((candidate) =>
    threadBelongsToWorkspace(thread, candidate),
  );
  if (project) {
    return { kind: "project", project_id: project.id, cwd: project.path };
  }
  return { kind: "no_project", cwd: thread.cwd };
}

/**
 * Derive the RuntimeContext the workspace panel's file tree, file preview,
 * and terminal should root at. This is ordinarily just the active
 * RuntimeContext, but a worktree-fork thread's own cwd (Thread.cwd) points
 * at a git worktree directory distinct from the project root that
 * resolveThreadRuntimeContext resolves the thread to (threadWorkspacePath
 * prefers worktree.base_repo, so the *context* stays pinned to the base
 * project while the *thread* itself runs out of the worktree). When the
 * active thread's cwd differs from the active context's cwd, the panel
 * should follow the thread instead — kind/project_id are preserved so
 * labels (project name, etc.) stay stable; only cwd moves.
 *
 * The diff/review panel deliberately does NOT use this: gitStatus is
 * fetched from the app-server bound to activeContext's own workdir, so
 * feeding it the thread's cwd would silently show diff data for the wrong
 * directory. Callers should keep passing activeContext straight through to
 * the diff view.
 */
export function workspacePanelContext(
  activeContext: RuntimeContext | undefined,
  thread: Thread | undefined,
): Exclude<RuntimeContext, { kind: "user" }> | undefined {
  if (activeContext?.kind === "user") return undefined;
  if (!thread || !thread.cwd || thread.cwd === activeContext?.cwd) {
    return activeContext;
  }
  if (!activeContext) {
    return { kind: "no_project", cwd: thread.cwd };
  }
  return { ...activeContext, cwd: thread.cwd };
}

function createDraftSessionTab(
  id: string,
  context: RuntimeContext,
  draft: ComposerDraftState = emptyComposerDraft(),
): SessionTab {
  return {
    id,
    kind: "draft",
    context,
    title: t("tabs.newConversation"),
    ...cloneComposerDraft(draft),
    createdAt: Date.now(),
  };
}

function createThreadSessionTab(
  thread: Thread,
  context: RuntimeContext,
  draft: ComposerDraftState = emptyComposerDraft(),
): SessionTab {
  return {
    id: threadSessionTabID(thread.id),
    kind: "thread",
    context,
    threadID: thread.id,
    ...(thread.placement === "side" && { sideParentThreadId: thread.parent_id }),
    title: threadDisplayTitle(thread),
    ...cloneComposerDraft(draft),
  };
}

// Thread tab titles are snapshots taken when the tab is created. The live
// label prefers the current thread (sessionTabLabel), but after a workspace
// switch the thread may only exist in the cross-workspace sidebar cache — or
// nowhere in the renderer state yet. Keep the snapshot fresh whenever the app
// learns a newer thread record so background tabs never regress to the stale
// creation-time placeholder (e.g. "未命名对话") until they are clicked.
function syncThreadSessionTabTitle(
  tabs: SessionTab[],
  thread: Thread,
): SessionTab[] {
  const title = threadDisplayTitle(thread);
  let changed = false;
  const next = tabs.map((tab) => {
    if (tab.kind !== "thread" || tab.threadID !== thread.id || tab.title === title) {
      return tab;
    }
    changed = true;
    return { ...tab, title };
  });
  return changed ? next : tabs;
}

function createSkillsSessionTab(context: RuntimeContext): SessionTab {
  return {
    id: skillsSessionTabID(context),
    kind: "skills",
    context,
    title: "skills",
  };
}

function threadSessionTabID(threadID: string): string {
  return `thread:${threadID}`;
}

function skillsSessionTabID(context: RuntimeContext): string {
  return `skills:${runtimeContextKey(context)}`;
}

function runtimeContextKey(context: RuntimeContext): string {
  return context.kind === "project"
    ? `project:${context.project_id}`
    : `no_project:${context.cwd}`;
}

function draftSessionTabIDForContext(context: RuntimeContext): string {
  return `${INITIAL_DRAFT_SESSION_TAB_ID}:${runtimeContextKey(context)}`;
}

function draftSessionTabForContext(
  tabs: SessionTab[],
  context: RuntimeContext,
): SessionTab | undefined {
  for (let index = tabs.length - 1; index >= 0; index -= 1) {
    const tab = tabs[index];
    if (tab.kind === "draft" && sameRuntimeContext(tab.context, context)) {
      return tab;
    }
  }
  return undefined;
}

function sessionTabForLoadedRuntime(
  tabs: SessionTab[],
  context: RuntimeContext,
  thread: Thread | undefined,
): SessionTab {
  // A recovered tab must match the directory as well as the project id.
  // Workspace relocation must not put old input into a different runtime.
  const contextTabs = tabs.filter((tab) => sameRuntimeContext(tab.context, context) && tab.context.cwd === context.cwd);
  if (thread) {
    return createThreadSessionTab(
      thread,
      context,
      sessionTabDraftForThreadID(contextTabs, thread.id),
    );
  }
  return (
    draftSessionTabForContext(contextTabs, context) ??
    createDraftSessionTab(draftSessionTabIDForContext(context), context)
  );
}

function withLoadedRuntimeSessionTab(
  current: AppState,
  loadedState: Partial<AppState>,
): AppState {
  const next = {
    ...current,
    ...loadedState,
  };
  const context = loadedState.activeContext;
  if (!context) {
    return next;
  }
  const tab = sessionTabForLoadedRuntime(
    current.sessionTabs,
    context,
    loadedState.thread,
  );
  return {
    ...next,
    sessionTabs: ensureSessionTab(current.sessionTabs, tab),
    activeSessionTabID: tab.id,
  };
}

function activeSessionTab(state: AppState): SessionTab | undefined {
  return state.sessionTabs.find((tab) => tab.id === state.activeSessionTabID);
}

function ensureSessionTab(tabs: SessionTab[], tab: SessionTab): SessionTab[] {
  const index = tabs.findIndex((candidate) => candidate.id === tab.id);
  if (index < 0) {
    return [...tabs, tab];
  }
  const next = tabs.slice();
  next[index] = { ...tab };
  return next;
}

function openForkThreadAsPrimary(
  state: AppState,
  {
    sourceThread,
    forkThread,
    context,
    sourceDraft,
    splitDrafts,
  }: {
    sourceThread: Thread;
    forkThread: Thread;
    context: RuntimeContext;
    sourceDraft: ComposerDraftState;
    splitDrafts?: Partial<Record<ConversationPaneID, ComposerDraftState>>;
  },
): AppState {
  const source =
    state.secondaryThread?.id === sourceThread.id
      ? state.secondaryThread
      : state.thread?.id === sourceThread.id
        ? state.thread
        : sourceThread;
  let tabs = state.sessionTabs;
  if (state.thread && state.thread.id !== source.id && splitDrafts?.primary) {
    tabs = ensureSessionTab(
      tabs,
      createThreadSessionTab(state.thread, context, splitDrafts.primary),
    );
  }
  if (
    state.secondaryThread &&
    state.secondaryThread.id !== source.id &&
    splitDrafts?.secondary
  ) {
    tabs = ensureSessionTab(
      tabs,
      createThreadSessionTab(
        state.secondaryThread,
        context,
        splitDrafts.secondary,
      ),
    );
  }
  tabs = ensureSessionTab(
    tabs,
    createThreadSessionTab(source, context, sourceDraft),
  );
  const forkTab = createThreadSessionTab(forkThread, context);
  return {
    ...state,
    thread: forkThread,
    secondaryThread: undefined,
    activePane: "primary",
    allowThreadAutoActivation: true,
    sessionTabs: ensureSessionTab(tabs, forkTab),
    activeSessionTabID: forkTab.id,
    threads: upsertThread(upsertThread(state.threads, source), forkThread),
    running: isThreadRunning(forkThread),
    status: "ready",
  };
}

function removeSessionTab(tabs: SessionTab[], tabID: string): SessionTab[] {
  return tabs.filter((tab) => tab.id !== tabID);
}

type ComposerDraftSnapshot = {
  activeTabID: string;
  activeDraft: ComposerDraftState;
  tabs: Array<{ tab: SessionTab; createIfMissing: boolean }>;
};

// Capture draft owners before navigation changes the active tab or clears the
// split composers. A later completion must never assign them to its current tab.
function captureComposerDrafts(
  state: AppState,
  drafts: ComposerDraftState | Record<ConversationPaneID, ComposerDraftState>,
): ComposerDraftSnapshot {
  if ("primary" in drafts) {
    const tabs: ComposerDraftSnapshot["tabs"] = [];
    for (const pane of ["primary", "secondary"] as const) {
      const thread = pane === "primary" ? state.thread : state.secondaryThread;
      if (!thread) continue;
      const existing = state.sessionTabs.find(
        tab => tab.id === threadSessionTabID(thread.id),
      );
      const context = existing?.context ?? resolveThreadRuntimeContext(thread, state.projects);
      tabs.push({
        tab: createThreadSessionTab(thread, context, drafts[pane]),
        createIfMissing: !existing,
      });
    }
    return {
      activeTabID: state.activeSessionTabID,
      activeDraft: cloneComposerDraft(drafts[state.activePane]),
      tabs,
    };
  }
  const tab = activeSessionTab(state);
  return {
    activeTabID: state.activeSessionTabID,
    activeDraft: cloneComposerDraft(drafts),
    tabs: tab && (tab.kind === "draft" || tab.kind === "thread")
      ? [{
          tab: { ...tab, selections: undefined, ...cloneComposerDraft(drafts) },
          createIfMissing: false,
        }]
      : [],
  };
}

// Encoding and edits can finish while a cold navigation waits. Refresh only
// the original owners, before clearing/restoring any destination composer.
function refreshComposerDrafts(
  snapshot: ComposerDraftSnapshot,
  latest: ComposerDraftSnapshot,
): ComposerDraftSnapshot {
  const tabs = snapshot.tabs.map((entry) => {
    const current = latest.tabs.find(({ tab }) => tab.id === entry.tab.id);
    return current ? {
      ...entry,
      tab: { ...entry.tab, selections: undefined, ...cloneSessionTabDraft(current.tab) },
    } : entry;
  });
  const active = tabs.find(({ tab }) => tab.id === snapshot.activeTabID);
  return { ...snapshot, tabs, activeDraft: active ? cloneSessionTabDraft(active.tab) : snapshot.activeDraft };
}

function persistComposerDrafts(
  state: AppState,
  snapshot: ComposerDraftSnapshot,
): AppState {
  let tabs = state.sessionTabs;
  for (const { tab: captured, createIfMissing } of snapshot.tabs) {
    const existing = tabs.find(tab => tab.id === captured.id);
    if (!existing && !createIfMissing) continue;
    tabs = ensureSessionTab(tabs, {
      ...(existing ?? captured),
      selections: undefined,
      ...cloneSessionTabDraft(captured),
    });
  }
  return { ...state, sessionTabs: tabs };
}

// composerDraftHasContent tells apart a truly blank draft from one the user
// has started typing into (text, an attached image, or a file). Only the
// latter is worth carrying across a context switch.
function composerDraftHasContent(draft: ComposerDraftState): boolean {
  return (
    draft.prompt.trim().length > 0 ||
    draft.images.length > 0 ||
    draft.files.length > 0 ||
    (draft.selections?.length ?? 0) > 0
  );
}

/**
 * Applies a project/no-project runtime switch while carrying an in-progress
 * draft along with the user instead of stranding it in the tab they're
 * leaving.
 *
 * The hero-project-pill / WorkspacePickerMenu let the user retarget a *draft*
 * conversation at a different project (or at no project) before ever
 * sending anything. If they had already typed a prompt (or attached images
 * / files), silently persisting that text back into the old context's
 * draft tab and showing the new context's (usually empty) draft tab reads
 * as "the app ate what I typed" — the content is technically still there,
 * just one tab away, but the user just watched their composer go blank.
 *
 * When the outgoing tab is a draft with content, this carries that content
 * into whichever tab the switch lands on (overwriting that tab's own prior
 * draft) and leaves the old tab's stored draft untouched, rather than
 * persisting the outgoing content into it. When the outgoing tab is a
 * thread (an actual conversation, not a fresh draft) or the draft is empty,
 * this is the ordinary persistComposerDrafts +
 * withLoadedRuntimeSessionTab pairing.
 */
function applyLoadedRuntimeWithDraftCarry(
  current: AppState,
  loadedState: Partial<AppState>,
  outgoingDraft: ComposerDraftSnapshot,
): AppState {
  const carry =
    outgoingDraft.tabs.find(({ tab }) => tab.id === outgoingDraft.activeTabID)?.tab.kind === "draft" &&
    composerDraftHasContent(outgoingDraft.activeDraft);
  const persisted = carry
    ? current
    : persistComposerDrafts(current, outgoingDraft);
  const next = withLoadedRuntimeSessionTab(persisted, loadedState);
  if (!carry) {
    return next;
  }
  const targetTabID = next.activeSessionTabID;
  return {
    ...next,
    sessionTabs: next.sessionTabs.map((tab) =>
      tab.id === targetTabID && (tab.kind === "draft" || tab.kind === "thread")
        ? {
            ...tab,
            selections: undefined,
            ...cloneComposerDraft(outgoingDraft.activeDraft),
          }
        : tab,
    ),
  };
}

function bindActiveSessionTabToThread(
  tabs: SessionTab[],
  activeTabID: string,
  thread: Thread,
  context: RuntimeContext,
): SessionTab[] {
  // Binding the server identity keeps input entered while creation was pending.
  const sourceTab = tabs.find((tab) => tab.id === activeTabID);
  const threadTab = createThreadSessionTab(thread, context, sourceTab ? cloneSessionTabDraft(sourceTab) : undefined);
  const existingThreadTab = tabs.find((tab) => tab.id === threadTab.id);
  if (existingThreadTab) {
    return tabs
      .filter((tab) => tab.id !== activeTabID || tab.id === threadTab.id)
      .map((tab) => (tab.id === threadTab.id ? threadTab : tab));
  }
  return tabs.map((tab) => (tab.id === activeTabID ? threadTab : tab));
}

function sessionTabDraftForThread(
  state: AppState,
  threadID: string,
): ComposerDraftState {
  return sessionTabDraftForThreadID(state.sessionTabs, threadID);
}

function sessionTabDraftForThreadID(
  tabs: SessionTab[],
  threadID: string,
): ComposerDraftState {
  const tab = tabs.find(
    (item) => item.kind === "thread" && item.threadID === threadID,
  );
  return tab ? cloneSessionTabDraft(tab) : emptyComposerDraft();
}

function cloneSessionTabDraft(tab: SessionTab): ComposerDraftState {
  if (tab.kind !== "draft" && tab.kind !== "thread") {
    return emptyComposerDraft();
  }
  return cloneComposerDraft(tab);
}

function threadForTab(state: AppState, threadID: string): Thread | undefined {
  if (state.thread?.id === threadID) {
    return state.thread;
  }
  if (state.secondaryThread?.id === threadID) {
    return state.secondaryThread;
  }
  return state.sideThreads.find(thread => thread.id === threadID) ?? state.threads.find(thread => thread.id === threadID);
}

function threadNeedsResumeOnReselect(state: AppState, threadID: string): boolean {
  const thread = threadForTab(state, threadID);
  return !thread || thread.turns.length === 0;
}

// workspaceNameForContext resolves the display name of the workspace a tab is
// bound to. A project context whose project has been removed/relocated (so it
// is no longer in state.projects) falls back to the cwd basename so the tab
// still reads as *something* rather than blank. No-project tabs only remain
// from legacy sessions and are labelled as having no workspace.
export function workspaceNameForContext(context: RuntimeContext, projects: DesktopProject[]): string {
  if (context.kind === "no_project") {
    return t("appState.noWorkspace");
  }
  if (context.kind === "user") return context.product_domain;
  const project = projects.find(
    (candidate) => candidate.id === context.project_id,
  );
  return project?.name || fileNameFromPath(context.cwd) || t("sidebar.workspace");
}

function sessionTabLabel(tab: SessionTab, state: AppState): string {
  if (tab.kind === "draft") {
    // A draft (unsent) tab is labelled by its workspace — the project name —
    // not the typed prompt. Each workspace has at most one draft tab, so the
    // name is unambiguous; once the draft is sent it becomes a thread tab and
    // switches to the conversation title (below).
    return workspaceNameForContext(tab.context, state.projects);
  }
  if (tab.kind === "skills") {
    return t("skills.title");
  }
  return threadDisplayTitle(
    threadForTab(state, tab.threadID),
    state.threads,
    tab.title || t("search.untitledConversation"),
  );
}

function fileNameFromPath(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function threadTime(thread: Pick<Thread, "updated_at" | "created_at">): number {
  const updatedAt = Date.parse(thread.updated_at);
  if (Number.isFinite(updatedAt)) {
    return updatedAt;
  }
  const createdAt = Date.parse(thread.created_at);
  return Number.isFinite(createdAt) ? createdAt : 0;
}

function requireThread(result: { thread?: Thread }, message: string): Thread {
  if (!isThread(result.thread)) {
    throw new Error(message);
  }
  // A renderer only consumes high-rate deltas for its active workdir. When a
  // running conversation is resumed after a cross-workspace tab switch, the
  // RPC snapshot therefore may be ahead of the StreamTextStore buffer that
  // was last painted before the switch. Seed the buffer from that authoritative
  // in-progress snapshot before rendering or appending newly arriving deltas;
  // otherwise the pane keeps showing the old partial text until item/completed
  // replaces it with the final response.
  syncRunningThreadStreamItems(result.thread);
  return result.thread;
}

function activeThreadForState(state: AppState): Thread | undefined {
  const tab = activeSessionTab(state);
  if (tab) {
    if (tab.kind !== "thread") return undefined;
    return [state.thread, state.secondaryThread, ...state.threads]
      .find((thread) => thread?.id === tab.threadID);
  }
  if (state.activePane === "secondary" && state.secondaryThread) {
    return state.secondaryThread;
  }
  return state.thread;
}

function threadForPane(
  state: AppState,
  pane: ConversationPaneID,
): Thread | undefined {
  return pane === "secondary" ? state.secondaryThread : state.thread;
}

const EMPTY_QUERY_TEXTS: readonly string[] = Object.freeze([]);
// Turn objects are structurally shared across AppState updates, so per-turn
// and per-turns-array results stay valid until the runtime replaces them.
const queryTextsForTurnCache = new WeakMap<Turn, readonly string[]>();
const queryTextsForThreadCache = new WeakMap<readonly Turn[], readonly string[]>();

function queryTextsForThread(thread: Thread | undefined): readonly string[] {
  if (!thread) {
    return EMPTY_QUERY_TEXTS;
  }
  const cached = queryTextsForThreadCache.get(thread.turns);
  if (cached) {
    return cached;
  }
  const queries: string[] = [];
  for (const turn of thread.turns) {
    let turnTexts = queryTextsForTurnCache.get(turn);
    if (!turnTexts) {
      const texts: string[] = [];
      for (const item of turn.items) {
        const text = queryTextForUserItem(item);
        if (text) {
          texts.push(text);
        }
      }
      turnTexts = Object.freeze(texts);
      queryTextsForTurnCache.set(turn, turnTexts);
    }
    queries.push(...turnTexts);
  }
  const frozen = Object.freeze(queries);
  queryTextsForThreadCache.set(thread.turns, frozen);
  return frozen;
}

const handoffIntentForTurnCache = new WeakMap<Turn, string | null>();

function requestedHandoffIntentForTurn(turn: Turn): string | null {
  const cached = handoffIntentForTurnCache.get(turn);
  if (cached !== undefined) {
    return cached;
  }
  const items = turn.items;
  for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex -= 1) {
    const item = items[itemIndex];
    if (item.type !== "tool_call" || item.status !== "completed") {
      continue;
    }
    const payload = item.result ?? item.text ?? "";
    const intent = parseRequestedHandoffIntent(payload);
    if (intent !== null) {
      handoffIntentForTurnCache.set(turn, intent);
      return intent;
    }
  }
  handoffIntentForTurnCache.set(turn, null);
  return null;
}

function requestedHandoffIntentForThread(thread: Thread | undefined): string | undefined {
  if (!thread) {
    return undefined;
  }
  for (let turnIndex = thread.turns.length - 1; turnIndex >= 0; turnIndex -= 1) {
    const intent = requestedHandoffIntentForTurn(thread.turns[turnIndex]);
    if (intent !== null) {
      return intent;
    }
  }
  return undefined;
}

function queryTextForUserItem(item: ThreadItem): string | undefined {
  if (item.type !== "user_message") {
    return undefined;
  }
  // Process notifications are internal runtime events, not query bubbles.
  if (isInternalUserNotificationItem(item)) {
    return undefined;
  }
  const text = (item.text ?? "").trim();
  if (!text) {
    return undefined;
  }
  return text;
}

function activeThreadIDForState(state: AppState): string | undefined {
  return activeThreadForState(state)?.id;
}

// Thread snapshots are immutable, so the parsed result is stable per thread
// object; caching keeps prop identity stable for memoized side panels across
// stream-frame publications that only appended token text.
const latestTodoUpdateCache = new WeakMap<Thread, TodoUpdate | null>();

function latestTodoUpdateForThread(
  thread: Thread | undefined,
): TodoUpdate | undefined {
  if (!thread) {
    return undefined;
  }
  if (latestTodoUpdateCache.has(thread)) {
    return latestTodoUpdateCache.get(thread) ?? undefined;
  }
  for (let turnIndex = thread.turns.length - 1; turnIndex >= 0; turnIndex--) {
    const turn = thread.turns[turnIndex];
    for (let itemIndex = turn.items.length - 1; itemIndex >= 0; itemIndex--) {
      const item = turn.items[itemIndex];
      if (item.display?.capability !== "todo" || !item.arguments) {
        continue;
      }
      const update = parseTodoUpdateArguments(item.arguments);
      if (update) {
        latestTodoUpdateCache.set(thread, update);
        return update;
      }
    }
  }
  latestTodoUpdateCache.set(thread, null);
  return undefined;
}

// Gates `latestTodoUpdateForThread` on the thread still running a turn.
// The floating "跳到最新" pill cluster's progress chip should track only a
// TODO list that is actively in flight — once the turn completes, the message
// flow's own completed-turn action row takes over that vertical space, and
// a stale TODO chip would sit on top of it. `latestTodoUpdateForThread`
// itself stays turn-status-agnostic: the environment side panel (opened
// explicitly by the user) intentionally keeps showing the most recent TODO list
// as a completed checklist after the turn finishes.
function activeTodoUpdateForThread(
  thread: Thread | undefined,
): TodoUpdate | undefined {
  if (!isThreadRunning(thread)) {
    return undefined;
  }
  return latestTodoUpdateForThread(thread);
}

function parseTodoUpdateArguments(
  argumentsJSON: string,
): TodoUpdate | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJSON);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.todos)) {
    return undefined;
  }
  const todos = parsed.todos
    .map((raw): TodoUpdate["todos"][number] | undefined => {
      if (!isRecord(raw)) {
        return undefined;
      }
      const content = stringValue(raw, "content")?.trim();
      const status = stringValue(raw, "status");
      if (
        !content ||
        (status !== "pending" &&
          status !== "in_progress" &&
          status !== "completed")
      ) {
        return undefined;
      }
      return { content, status };
    })
    .filter((item): item is TodoUpdate["todos"][number] => Boolean(item));
  if (todos.length === 0) {
    return undefined;
  }
  const explanation = stringValue(parsed, "explanation")?.trim();
  return explanation ? { explanation, todos } : { todos };
}

function setThreadForPane(
  state: AppState,
  pane: ConversationPaneID,
  thread: Thread | undefined,
): AppState {
  if (pane === "secondary") {
    return { ...state, secondaryThread: thread };
  }
  return { ...state, thread };
}

function activeWorkspaceID(
  context: RuntimeContext | undefined,
): string | undefined {
  return context?.kind === "project" ? context.project_id : undefined;
}

function sameRuntimeContext(
  left: RuntimeContext | undefined,
  right: RuntimeContext | undefined,
): boolean {
  if (!left || !right || left.kind !== right.kind) {
    return false;
  }
  if (left.kind === "project" && right.kind === "project") {
    return left.project_id === right.project_id;
  }
  return left.cwd === right.cwd;
}

function threadMatchesActiveContext(
  thread: Thread,
  context: RuntimeContext | undefined,
): boolean {
  return Boolean(context && threadWorkspacePath(thread) === context.cwd);
}

function isThread(value: unknown): value is Thread {
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as Thread).id === "string",
  );
}

function isThreadRunning(
  thread: ThreadRunningCandidate | undefined,
): boolean {
  return Boolean(
    thread?.status === "in_progress" ||
    thread?.turns?.some((turn) => turn.status === "in_progress"),
  );
}

function isThreadExecuting(
  thread: ThreadRunningCandidate | undefined,
): boolean {
  return Boolean(
    isThreadRunning(thread) ||
    thread?.child_agents?.some(agentRunning),
  );
}

export function agentRunning(
  agent: Pick<Agent, "status" | "nested_running_count">,
): boolean {
  if ((agent.nested_running_count ?? 0) > 0) {
    return true;
  }
  switch (agent.status.trim().toLowerCase()) {
    case "pending":
    case "queued":
    case "running":
      return true;
    default:
      return false;
  }
}

function activeTurnForThread<T extends Pick<Turn, "status">>(
  thread: { turns?: readonly T[] } | undefined,
): T | undefined {
  const turns = thread?.turns;
  if (!turns) {
    return undefined;
  }
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn.status === "in_progress") {
      return turn;
    }
  }
  return undefined;
}

function turnIsAnswerReady(
  turn:
    | Partial<Pick<Turn, "answer_ready_at" | "items">>
    | undefined,
): boolean {
  return Boolean(
    turn?.answer_ready_at ||
      turn?.items?.some(
        (item) =>
          item.type === "agent_message" &&
          item.status === "completed" &&
          item.terminal === true,
      ),
  );
}

function activeTurnIsAnswerReady(
  thread: { turns?: readonly TurnAnswerReadyCandidate[] } | undefined,
): boolean {
  return turnIsAnswerReady(activeTurnForThread(thread));
}

function isThreadPresentationRunning(
  thread: ThreadRunningCandidate | undefined,
  aggregateRunning = false,
): boolean {
  // The terminal answer is the user-visible completion boundary. Runtime
  // cleanup can briefly leave the turn or child agents marked as executing,
  // but presentation surfaces must stop showing activity at this point.
  return !activeTurnIsAnswerReady(thread) && (isThreadExecuting(thread) || aggregateRunning);
}

function latestCompletedTurnID(thread: {
  latest_completed_turn_id?: string;
  turns: Array<Pick<Turn, "id" | "status" | "answer_ready_at">>;
}): string | undefined {
  // Walk newest → oldest. Answer-ready is the user-visible completion
  // boundary, so an in_progress tail with a terminal answer still counts.
  // A still-running tail without that boundary stays unread-deferred, even
  // if a stale latest_completed_turn_id is sitting on the thread.
  for (let index = thread.turns.length - 1; index >= 0; index -= 1) {
    const turn = thread.turns[index];
    if (turn.status === "in_progress" && !turnIsAnswerReady(turn)) {
      return undefined;
    }
    return turn.id;
  }
  return thread.latest_completed_turn_id;
}

function isThreadUnread(
  thread: (ThreadRunningCandidate & {
    archived?: boolean;
    latest_completed_turn_id?: string;
    turns: Array<Pick<Turn, "id" | "status" | "answer_ready_at">>;
  }) | undefined,
  lastViewedTurnID: string | undefined,
): boolean {
  if (!thread || thread.archived) return false;
  const lastTurnID = latestCompletedTurnID(thread);
  if (!lastTurnID) return false;
  if (!lastViewedTurnID) return true;
  return lastTurnID !== lastViewedTurnID;
}

export function isUserConversationThread(thread: Pick<Thread, "ephemeral" | "parent_id" | "placement">): boolean {
  return !thread.ephemeral && (!thread.parent_id || thread.placement === "side");
}

export function summarizeSideChat(thread: Thread): SideChatSummary {
  const tail = thread.turns.at(-1);
  const inheritedThrough = thread.inherited_through_seq ?? 0;
  const inherited = inheritedThrough > 0 && tail?.items.length && tail.items.every(item =>
    item.seq && item.seq <= inheritedThrough);
  return {
    id: thread.id, title: thread.title || thread.preview || "", updated_at: thread.updated_at,
    status: thread.status, answer_ready: activeTurnIsAnswerReady(thread),
    latest_completed_turn_id: inherited ? undefined : latestCompletedTurnID(thread) ?? thread.latest_completed_turn_id,
    last_turn_status: inherited ? undefined : tail?.status,
  };
}

export function isSideChatPresentationRunning(side: SideChatSummary): boolean {
  return side.status === "in_progress" && !side.answer_ready;
}

export function isSideChatUnread(side: SideChatSummary, viewed: string | undefined): boolean {
  return !isSideChatPresentationRunning(side) && Boolean(side.latest_completed_turn_id && side.latest_completed_turn_id !== viewed);
}

export function sideChatActivity(
  thread: { side_chats?: readonly SideChatSummary[] } | undefined,
  viewed: Readonly<Record<string, string>>,
): { running: number; unread: number } {
  let running = 0, unread = 0;
  for (const side of thread?.side_chats ?? []) {
    if (isSideChatPresentationRunning(side)) running++;
    if (isSideChatUnread(side, viewed[side.id])) unread++;
  }
  return { running, unread };
}

function markThreadTurnsViewed(
  state: AppState,
  threadID: string,
): AppState {
  const thread = threadForTab(state, threadID);
  if (!thread) return state;
  if (isThreadPresentationRunning(thread)) return state;
  const lastTurnID = thread.placement === "side" ? summarizeSideChat(thread).latest_completed_turn_id : latestCompletedTurnID(thread);
  if (lastTurnID && state.lastViewedTurnByThreadID[threadID] !== lastTurnID) {
    return {
      ...state,
      lastViewedTurnByThreadID: {
        ...state.lastViewedTurnByThreadID,
        [threadID]: lastTurnID,
      },
    };
  }
  return state;
}

function markThreadSummariesViewed(
  state: AppState,
  threads: readonly ThreadSummary[],
  includeSideChats = true,
): AppState {
  let nextLastViewed = state.lastViewedTurnByThreadID;
  function record(id: string, latest: string | undefined) {
    if (!latest || nextLastViewed[id] === latest) return;
    if (nextLastViewed === state.lastViewedTurnByThreadID) nextLastViewed = { ...nextLastViewed };
    nextLastViewed[id] = latest;
  }
  for (const thread of threads) {
    if (!isThreadPresentationRunning(thread)) record(thread.id, latestCompletedTurnID(thread));
    if (includeSideChats) for (const side of thread.side_chats ?? []) {
      if (!isSideChatPresentationRunning(side)) record(side.id, side.latest_completed_turn_id);
    }
  }
  return nextLastViewed === state.lastViewedTurnByThreadID
    ? state
    : { ...state, lastViewedTurnByThreadID: nextLastViewed };
}

function activeTurnIDForThread(thread: Thread | undefined): string | undefined {
  return activeTurnForThread(thread)?.id;
}

type ComposerRunningAction = "queue" | "steer";

function resolveComposerRunningAction(
  requestedAction: ComposerRunningAction,
  thread: Thread | undefined,
): ComposerRunningAction {
  return requestedAction === "steer" && activeTurnAcceptsSteering(thread)
    ? "steer"
    : "queue";
}

function activeTurnAcceptsSteering(thread: Thread | undefined): boolean {
  const turn = activeTurnForThread(thread);
  return Boolean(
    turn &&
      !turn.items.some(
        (item) =>
          item.type === "agent_message" &&
          item.status === "completed" &&
          item.terminal === true,
      ),
  );
}

function presentationRunningThreadIDs(
  threads: readonly (Thread | undefined)[],
  runningThreadIDs: ReadonlySet<string>,
): ReadonlySet<string> {
  const visible = new Set(runningThreadIDs);
  for (const thread of threads) {
    if (thread && activeTurnIsAnswerReady(thread)) {
      visible.delete(thread.id);
    }
  }
  return visible;
}

function turnStreamStatusForThread(
  state: AppState,
  thread: Thread | undefined,
): TurnStreamStatus | undefined {
  const turnID = activeTurnIDForThread(thread);
  return turnID ? state.turnStreamStatus[turnID] : undefined;
}

function isStateActiveThreadRunning(state: AppState): boolean {
  return Boolean(state.running || isThreadRunning(activeThreadForState(state)));
}

function upsertTurn(thread: Thread, turn: Turn): Thread {
  const reconciled = reconcileOptimisticTurns(thread.turns, [turn]);
  if (reconciled !== thread.turns) thread = { ...thread, turns: reconciled };
  const index = thread.turns.findIndex((item) => item.id === turn.id);
  if (index >= 0 && preserveTurnCompletion(turn, thread.turns[index]) !== turn) return thread;
  const turns = thread.turns.slice();
  if (index < 0) turns.push({ ...turn, items: orderedTurnItems(turn.items) });
  else turns[index] = { ...turn, items: mergeTurnItemsInOrder(turns[index], turn) };
  const status = turns.some((item) => item.status === "in_progress") ? "in_progress" : "idle";
  return threadWithTurnSummary({ ...thread, turns, status }, turn);
}

function threadWithTurnSummary(thread: Thread, turn: Turn): Thread {
  const preview = hasText(thread.preview) ? thread.preview : turnPreview(turn);
  return {
    ...thread,
    preview,
    latest_completed_turn_id:
      turn.status === "in_progress"
        ? thread.latest_completed_turn_id
        : turn.id,
    updated_at: laterTimestamp(
      thread.updated_at,
      turn.completed_at ?? turn.started_at,
    ),
  };
}

function turnPreview(turn: Turn): string {
  const userItem = turn.items.find((item) => item.type === "user_message");
  if (!userItem) {
    return "";
  }
  const text = userMessageBodyText(userItem.text ?? "", userItem.content_parts).trim();
  if (text) {
    return text;
  }
  const images = userItem.images ?? [];
  if (images.length === 1) {
    return localizedText("appState.imageNumber", { number: 1 });
  }
  if (images.length > 1) {
    return localizedText("appState.images", { count: images.length });
  }
  const files = userItem.files ?? [];
  if (files.length === 1) {
    const name = files[0].filename?.trim();
    if (!name) {
      return localizedText("appState.fileNumber", { number: 1 });
    }
    return localizedText("appState.fileNamed", {
      name,
    });
  }
  if (files.length > 1) {
    return localizedText("appState.files", { count: files.length });
  }
  return "";
}

function hasText(value: string): boolean {
  return value.trim() !== "";
}

function laterTimestamp(
  current: string,
  candidate: string | null | undefined,
): string {
  if (!candidate) {
    return current;
  }
  const currentTime = Date.parse(current);
  const candidateTime = Date.parse(candidate);
  if (!Number.isFinite(candidateTime)) {
    return current;
  }
  return !Number.isFinite(currentTime) || candidateTime > currentTime
    ? candidate
    : current;
}

function updateTurnItem(
  thread: Thread,
  turnID: string,
  itemID: string,
  update: (item: ThreadItem) => ThreadItem,
): Thread {
  const turns = thread.turns.map((turn) => {
    if (turn.id !== turnID) {
      return turn;
    }
    const index = turn.items.findIndex((item) => item.id === itemID);
    if (index < 0) {
      return turn;
    }
    const items = turn.items.slice();
    items[index] = update(items[index]);
    return { ...turn, items };
  });
  return { ...thread, turns };
}

function upsertTurnItem(
  thread: Thread,
  turnID: string,
  item: ThreadItem,
): Thread {
  const turns = thread.turns.map((turn) => {
    if (turn.id !== turnID) {
      return turn;
    }
    return { ...turn, items: upsertTurnItemInOrder(turn, item) };
  });
  return { ...thread, turns };
}

function markTurnAnswerReady(
  thread: Thread,
  turnID: string,
  answerReadyAt: string,
): Thread {
  return {
    ...thread,
    turns: thread.turns.map((turn) => {
      if (turn.id !== turnID || turn.answer_ready_at) return turn;
      const ready = { ...turn, answer_ready_at: answerReadyAt };
      // Background conversations may not render before provider cleanup ends.
      localTurnTiming(ready);
      return ready;
    }),
  };
}

function removeTurnItem(thread: Thread, turnID: string, itemID: string): Thread {
  const turns = thread.turns.map((turn) =>
    turn.id === turnID
      ? { ...turn, items: turn.items.filter((item) => item.id !== itemID) }
      : turn,
  );
  return { ...thread, turns };
}

function upsertThreadChildAgent(thread: Thread, agent: Agent): Thread {
  const current = thread.child_agents ?? [];
  const index = current.findIndex((item) => item.id === agent.id);
  const nextAgent = mergeAgentSummary(
    index >= 0 ? current[index] : undefined,
    agent,
  );
  const next = current.slice();
  if (index < 0) {
    next.push(nextAgent);
  } else {
    next[index] = nextAgent;
  }
  return { ...thread, child_agents: sortChildAgents(next) };
}

function mergeAgentSummary(current: Agent | undefined, incoming: Agent): Agent {
  if (!current) {
    return incoming;
  }
  return {
    ...current,
    ...incoming,
    nested_count: incoming.nested_count ?? current.nested_count,
    nested_running_count:
      incoming.nested_running_count ?? current.nested_running_count,
    started_at: incoming.started_at ?? current.started_at,
    completed_at: incoming.completed_at ?? current.completed_at,
  };
}

function threadItemFromRecord(
  record: JsonRecord | undefined,
): ThreadItem | undefined {
  if (
    !record ||
    typeof record.id !== "string" ||
    typeof record.type !== "string"
  ) {
    return undefined;
  }
  return record as ThreadItem;
}

function turnFromRecord(record: JsonRecord | undefined): Turn | undefined {
  if (!record || typeof record.id !== "string") {
    return undefined;
  }
  const items = record.items;
  if (items !== undefined && items !== null && !Array.isArray(items)) {
    return undefined;
  }
  return {
    ...record,
    // Older cores emitted null before a turn's first item. Treat absent and
    // null collections as empty at this untrusted protocol boundary so one
    // malformed event cannot take down the conversation renderer.
    items: Array.isArray(items) ? items : [],
  } as Turn;
}

function threadFromRecord(record: JsonRecord | undefined): Thread | undefined {
  if (
    !record ||
    typeof record.id !== "string" ||
    !Array.isArray(record.turns)
  ) {
    return undefined;
  }
  const turns: Turn[] = [];
  for (const value of record.turns) {
    if (!isRecord(value)) {
      return undefined;
    }
    const turn = turnFromRecord(value);
    if (!turn) {
      return undefined;
    }
    turns.push(turn);
  }
  return { ...record, turns } as Thread;
}

function agentFromRecord(record: JsonRecord | undefined): Agent | undefined {
  const id = stringValue(record, "id");
  const status = stringValue(record, "status");
  if (!id || !status) {
    return undefined;
  }
  return {
    id,
    type: stringValue(record, "type"),
    task_name: stringValue(record, "task_name"),
    agent_profile: stringValue(record, "agent_profile"),
    agent_path: stringValue(record, "agent_path"),
    parent_id: stringValue(record, "parent_id"),
    description: stringValue(record, "description"),
    status,
    result: stringValue(record, "result"),
    error: stringValue(record, "error"),
    input_tokens: numberValue(record, "input_tokens"),
    output_tokens: numberValue(record, "output_tokens"),
    cache_creation_tokens: numberValue(record, "cache_creation_tokens"),
    cache_read_tokens: numberValue(record, "cache_read_tokens"),
    nested_count: numberValue(record, "nested_count"),
    nested_running_count: numberValue(record, "nested_running_count"),
    started_at: stringValue(record, "started_at"),
    completed_at: stringValue(record, "completed_at"),
  };
}

function isDirectChildAgent(threadID: string, agent: Agent): boolean {
  if (agent.parent_id === threadID) {
    return true;
  }
  return agentPathDepth(agent.agent_path) === 2;
}

function agentPathDepth(path: string | undefined): number {
  const trimmed = path?.trim().replace(/^\/+|\/+$/g, "") ?? "";
  return trimmed ? trimmed.split("/").length : 0;
}

function recordTurnTokenUsage(
  state: AppState,
  turnID: string,
  threadID: string,
  inputTokens: number,
  cacheCreationTokens: number,
  cacheReadTokens: number,
  contextWindowTokens: number = 0,
  model?: string,
  contextTokens: number = 0,
): AppState {
  const turnTokenUsage = state.turnTokenUsage ?? {};
  const previous = turnTokenUsage[turnID];
  // A real usage snapshot is the authoritative source for the context
  // ceiling. If Go omitted the ceiling (zero or undefined) we still want the
  // meter to keep showing the last known value rather than collapse to
  // "unknown" — most providers emit usage and ceiling together, but a
  // transient omission should not erase state.
  const resolvedWindow =
    contextWindowTokens && contextWindowTokens > 0
      ? contextWindowTokens
      : previous?.contextWindowTokens;
  const resolvedModel = model || previous?.model;
  const resolvedContextTokens =
    contextTokens && contextTokens > 0 ? contextTokens : previous?.contextTokens;
  return {
    ...state,
    turnTokenUsage: withRetainedTurnTelemetry<TurnTokenUsage>(
      turnTokenUsage,
      turnID,
      {
        threadID,
        inputTokens,
        cacheCreationTokens,
        cacheReadTokens,
        ...(resolvedContextTokens
          ? { contextTokens: resolvedContextTokens }
          : {}),
        ...(resolvedWindow ? { contextWindowTokens: resolvedWindow } : {}),
        ...(resolvedModel ? { model: resolvedModel } : {}),
      },
    ),
  };
}

function withRetainedTurnTelemetry<T>(
  record: Readonly<Record<string, T>>,
  turnID: string,
  value: T,
): Record<string, T> {
  const retainedTurnIDs = Object.keys(record)
    .filter((candidate) => candidate !== turnID)
    .slice(-(RETAINED_TURN_TELEMETRY_LIMIT - 1));
  const next: Record<string, T> = {};
  for (const retainedTurnID of retainedTurnIDs) {
    next[retainedTurnID] = record[retainedTurnID];
  }
  next[turnID] = value;
  return next;
}

function activeTurnContextUsage(
  state: AppState,
  turnID?: string,
): TurnContextUsage | undefined {
  if (!turnID) {
    return undefined;
  }
  const usage = state.turnTokenUsage?.[turnID];
  if (
    !usage?.contextWindowTokens ||
    usage.contextWindowTokens <= 0 ||
    !usage.contextTokens ||
    usage.contextTokens <= 0
  ) {
    return undefined;
  }
  return {
    turnID,
    used: usage.contextTokens,
    window: usage.contextWindowTokens,
    inputTokens: usage.inputTokens,
    cacheCreationTokens: usage.cacheCreationTokens,
    cacheReadTokens: usage.cacheReadTokens,
    requestContext: state.turnRequestContext?.[turnID],
  };
}

// latestContextUsageForThread walks the thread's turns from newest to
// oldest and returns the most recent retained-context estimate with a
// known context ceiling. Raw provider input/cache usage is intentionally
// ignored here: it can include request-only tool context that should not
// be shown as current conversation occupancy.
//
// When no real usage is available, falls back to the current runtime
// ceiling even before a thread exists, so the meter renders at 0% from
// the moment a model/provider with a trusted limit is picked.
// Returns undefined only when the model has no known ceiling — we'd
// rather hide the meter than mislead the user with a guessed size.
function latestContextUsageForThread(
  state: AppState,
  thread: Thread | undefined,
  fallback: ContextUsageFallback = {},
): TurnContextUsage | undefined {
  const model = thread?.model || fallback.model || "";
  const currentModel = normalizeModelID(model);
  if (thread) {
    for (let i = thread.turns.length - 1; i >= 0; i -= 1) {
      const turn = thread.turns[i];
      const usage = state.turnTokenUsage?.[turn.id];
      if (
        !usage?.contextWindowTokens ||
        usage.contextWindowTokens <= 0 ||
        !usage.contextTokens ||
        usage.contextTokens <= 0
      ) {
        const turnUsageModel = turn.usage_model;
        if (
          turnUsageModel &&
          currentModel &&
          normalizeModelID(turnUsageModel) !== currentModel
        ) {
          continue;
        }
        const contextTokens = turn.context_tokens ?? 0;
        if (contextTokens <= 0) {
          continue;
        }
        const inputTokens = turn.input_tokens ?? 0;
        const cacheCreationTokens = turn.cache_creation_tokens ?? 0;
        const cacheReadTokens = turn.cache_read_tokens ?? 0;
        const turnWindow =
          fallback.contextWindowTokens && fallback.contextWindowTokens > 0
            ? fallback.contextWindowTokens
            : undefined;
        if (!turnWindow) {
          continue;
        }
        return {
          turnID: turn.id,
          used: contextTokens,
          window: turnWindow,
          inputTokens,
          cacheCreationTokens,
          cacheReadTokens,
          requestContext: state.turnRequestContext?.[turn.id],
        };
      }
      if (
        usage.model &&
        currentModel &&
        normalizeModelID(usage.model) !== currentModel
      ) {
        continue;
      }
      return {
        turnID: turn.id,
        used: usage.contextTokens,
        window: usage.contextWindowTokens,
        inputTokens: usage.inputTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        cacheReadTokens: usage.cacheReadTokens,
        requestContext: state.turnRequestContext?.[turn.id],
      };
    }
  }
  const fallbackWindow =
    fallback.contextWindowTokens && fallback.contextWindowTokens > 0
      ? fallback.contextWindowTokens
      : undefined;
  if (!fallbackWindow) {
    return undefined;
  }
  return {
    turnID: "",
    used: 0,
    window: fallbackWindow,
    inputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
  };
}

function normalizeModelID(model: string | undefined): string {
  return (model ?? "").trim().toLowerCase();
}

export {
  activeTodoUpdateForThread,
  activeWorkspaceID,
  activeSessionTab,
  activeThreadForState,
  activeThreadIDForState,
  activeTurnContextUsage,
  latestContextUsageForThread,
  activeTurnForThread,
  activeTurnIDForThread,
  turnStreamStatusForThread,
  agentFromRecord,
  applyLoadedRuntimeWithDraftCarry,
  recordTurnTokenUsage,
  bindActiveSessionTabToThread,
  cloneComposerDraft,
  cloneSessionTabDraft,
  composerDraftHasContent,
  conversationPaneThreadsByID,
  conversationSearchContextLabel,
  conversationSearchThreadMeta,
  createDraftSessionTab,
  createSkillsSessionTab,
  createThreadSessionTab,
  draftSessionTabForContext,
  draftSessionTabIDForContext,
  emptyComposerDraft,
  ensureSessionTab,
  handleStreamingNotification,
  syncRunningThreadStreamItems,
  hasText,
  initialSplitComposerDrafts,
  initialState,
  isStateActiveThreadRunning,
  isThreadExecuting,
  isThreadPresentationRunning,
  isThreadRunning,
  isThreadUnread,
  latestCompletedTurnID,
  latestTodoUpdateForThread,
  markThreadSummariesViewed,
  markThreadTurnsViewed,
  mergeAgentSummary,
  mergeListedThreads,
  reconcileListedThreadState,
  openForkThreadAsPrimary,
  parseTodoUpdateArguments,
  captureComposerDrafts,
  refreshComposerDrafts,
  persistComposerDrafts,
  pinnedThreads,
  pinnedThreadSummaries,
  presentationRunningThreadIDs,
  workspaceThreads,
  workspaceThreadSummaries,
  queryTextForUserItem,
  queryTextsForThread,
  requestedHandoffIntentForThread,
  reduceNotification,
  reduceServerEvent,
  activeTurnAcceptsSteering,
  activeTurnIsAnswerReady,
  turnIsAnswerReady,
  resolveComposerRunningAction,
  removeSessionTab,
  replaceStreamText,
  requireThread,
  runtimeContextKey,
  sameRuntimeContext,
  serverEventShouldRefreshGit,
  serverEventTargetsActiveContext,
  sessionTabDraftForThread,
  sessionTabDraftForThreadID,
  sessionTabForLoadedRuntime,
  sessionTabLabel,
  setThreadForPane,
  skillsSessionTabID,
  sortThreads,
  summarizeWorkspaceThreadsForSidebar,
  summarizeThreadForSidebar,
  summarizeThreadsForSidebar,
  threadItemFromRecord,
  threadForPane,
  threadForTab,
  threadNeedsResumeOnReselect,
  threadFromRecord,
  threadMatchesActiveContext,
  threadSessionTabID,
  threadTime,
  turnFromRecord,
  turnPreview,
  updateThread,
  updateThreadByID,
  updateTurnItem,
  upsertThread,
  upsertThreadChildAgent,
  upsertTurn,
  upsertTurnItem,
  withLoadedRuntimeSessionTab,
};

export type { AppState, ComposerDraftSnapshot, ComposerDraftState, ComposerRunningAction, ConversationPaneID, SessionTab };
