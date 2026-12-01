import {
  CODEX_PET_HINTS_MAX,
  type CodexPetHint,
  type SideChatSummary,
  type Thread,
  type ThreadItem,
  type Turn,
} from "../shared/protocol";
import { isUserConversationThread, isSideChatUnread, isThreadUnread, isSideChatPresentationRunning, isThreadPresentationRunning } from "./AppState";
import { translateCurrent } from "./i18n";

// The bubble's preview text is the latest stable agent_message. Thread.preview
// is not a fallback: it typically holds the first turn's user query, and
// showing that reads as stale commentary. Side chats without loaded history
// can still surface a localized activity update. Status comes from the
// latest user turn and pending blocking questions, never from
// wording, so an answer that mentions "error" or "权限" is not mislabeled.

const PET_SIDE_STATUS_KEY = {
  running: "pet.side.running",
  done: "pet.side.done",
  failed: "pet.side.failed",
  needs_review: "pet.side.needsReview",
} as const;

// Walk a thread's turns from newest to oldest, and within each turn walk its
// items from newest to oldest, to find the latest visible assistant text.
//
// Why it walks turns first, items second: a thread may interleave commentary,
// tool calls, and the eventual final_answer across many turns, but the bubble
// is bound to the most recent in-conversation output regardless of which turn
// it landed in. The newest-first descent also matches the in-progress rule:
// while commentary streams the live item's `text` accumulates deltas in
// place, so the newest item is automatically the freshest text.
//
// We deliberately skip items with empty `text` so a not-yet-streamed
// placeholder (the protocol creates the row before the first delta arrives)
// falls through to the next-newest instead of appearing as a blank bubble.
export function latestAgentMessageText(thread: Thread): string | null {
  const turns = thread.turns;
  const inheritedThrough = thread.placement === "side" ? thread.inherited_through_seq ?? 0 : 0;
  if (!turns?.length) return null;
  for (let tIndex = turns.length - 1; tIndex >= 0; tIndex -= 1) {
    const items = turns[tIndex]?.items;
    if (!items?.length) continue;
    for (let iIndex = items.length - 1; iIndex >= 0; iIndex -= 1) {
      const item: ThreadItem | undefined = items[iIndex];
      if (!item || item.type !== "agent_message") continue;
      if (item.seq && item.seq <= inheritedThrough) continue;
      const text = (item.text ?? "").trim();
      if (text) return text;
    }
  }
  return null;
}

export type ActiveSessionHintInput = {
  thread?: Thread | null;
  secondaryThread?: Thread | null;
  threads?: readonly Thread[] | null;
  // Read receipts are per conversation, including closed side chats.
  lastViewedTurnByThreadID?: Readonly<Record<string, string>>;
  // Threads with a pending blocking question or approval.
  waitingThreadIDs?: ReadonlySet<string> | null;
};

type ScoredThread = {
  id: string;
  parentID?: string;
  priority: number;
  hintStatus: CodexPetHint["status"];
  title: string;
  preview: string;
  attention: boolean;
  updatedAt: number;
};

function scoreThreads(input: ActiveSessionHintInput): ScoredThread[] {
  const all: Thread[] = [];
  if (input.thread) all.push(input.thread);
  if (input.secondaryThread) all.push(input.secondaryThread);
  for (const thread of input.threads ?? []) all.push(thread);

  const byID = new Map<string, Thread>();
  for (const thread of all) {
    if (thread && thread.id && !byID.has(thread.id)) byID.set(thread.id, thread);
  }

  const candidates = new Map<string, { row: Thread | SideChatSummary; loaded?: Thread; parent?: Thread }>();
  for (const thread of byID.values()) {
    if (thread.archived || !isUserConversationThread(thread) || thread.placement === "side") continue;
    candidates.set(thread.id, { row: thread, loaded: thread });
    for (const side of thread.side_chats ?? []) {
      candidates.set(side.id, { row: side, loaded: byID.get(side.id), parent: thread });
    }
  }
  for (const thread of byID.values()) {
    const parent = thread.parent_id && byID.get(thread.parent_id);
    if (thread.placement === "side" && !thread.ephemeral && !thread.archived && parent && !parent.archived &&
        parent.side_chats === undefined && !candidates.has(thread.id)) {
      candidates.set(thread.id, { row: thread, loaded: thread, parent });
    }
  }

  const scored = Array.from(candidates.values(), ({ row, loaded, parent }) => {
    let title = row.title?.trim() || translateCurrent(parent ? "sideThread.title" : "thread.conversation");
    if (parent) title = (parent.title?.trim() || translateCurrent("thread.conversation")) + " · " + title;
    const running = "turns" in row ? isThreadPresentationRunning(row) : isSideChatPresentationRunning(row);
    const waiting = input.waitingThreadIDs?.has(row.id) === true;
    const failedTurn = !running && loaded ? latestUserTurn(loaded) : undefined;
    const failed = !running && !waiting && ("turns" in row ? failedTurn?.status : row.last_turn_status) === "failed";
    const message = (failed && failedTurn?.error?.message) || (loaded && latestAgentMessageText(loaded));
    const viewed = input.lastViewedTurnByThreadID?.[row.id];
    const unread = input.lastViewedTurnByThreadID && ("turns" in row ? isThreadUnread(row, viewed) : isSideChatUnread(row, viewed));

    let priority: number;
    let hintStatus: CodexPetHint["status"];
    let attention = true;
    if (waiting) {
      priority = 5;
      hintStatus = "needs_review";
    } else if (failed) {
      priority = 4;
      hintStatus = "failed";
    } else if (!running && unread) {
      priority = 3;
      hintStatus = "done";
    } else if (running) {
      priority = 2;
      hintStatus = "running";
      attention = false;
    } else {
      priority = 1;
      hintStatus = "idle";
      attention = false;
    }

    // The currently focused thread wins ties on equal priority so the bubble
    // follows the user as they switch between tabs.
    if (row.id === input.thread?.id) priority += 0.5;

    const updatedAt = row.updated_at ? Date.parse(row.updated_at) || 0 : 0;
    return {
      id: row.id,
      parentID: parent?.id,
      priority,
      hintStatus,
      title,
      preview: (message || (parent && hintStatus !== "idle" ? translateCurrent(PET_SIDE_STATUS_KEY[hintStatus]) : "")).replace(/\s+/g, " ").trim(),
      attention,
      updatedAt,
    };
  });

  scored.sort((left, right) => {
    if (right.priority !== left.priority) return right.priority - left.priority;
    return right.updatedAt - left.updatedAt;
  });

  return scored;
}

// The newest turn the user started; internal and compaction turns are not
// the user's work.
function latestUserTurn(thread: Thread): Turn | undefined {
  const turns = thread.turns ?? [];
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn && (turn.kind ?? "user") === "user") return turn;
  }
  return undefined;
}

function hintFromScored(entry: ScoredThread): CodexPetHint {
  return {
    thread_id: entry.id,
    ...(entry.parentID && { parent_id: entry.parentID }),
    title: entry.title,
    status: entry.hintStatus,
    preview: entry.preview,
    attention: entry.attention,
    updated_at: entry.updatedAt || Date.now(),
  };
}

// Rank before capping so a blocking side chat can displace an idle row.
// A row with nothing to say is omitted. An empty array hides the bubble.
export function deriveActiveSessionHints(
  input: ActiveSessionHintInput,
  limit: number = CODEX_PET_HINTS_MAX,
): CodexPetHint[] {
  return scoreThreads(input)
    .filter((entry) => entry.preview.length > 0)
    .slice(0, Math.max(0, limit))
    .map(hintFromScored);
}
