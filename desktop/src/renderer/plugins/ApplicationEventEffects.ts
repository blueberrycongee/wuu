import type { ApplicationEnvironmentV1 } from "../../../../packages/plugin-sdk/src/ui-environment";
import type { ConversationTarget, Thread, ServerEvent, StreamNotice, SystemNotificationParams, TurnEventNotification, UserQuestionRequest } from "../../shared/protocol";
import { activeThreadIDForState, isUserConversationThread, serverEventShouldRefreshGit, serverEventTargetsActiveContext, threadForTab, type AppState } from "../AppState";
import { turnTelemetryStore } from "../TurnTelemetryStore";
import { externalAgentActivityStore } from "../ExternalAgentActivityStore";
import { showErrorToast, showToast } from "../Toast";
import { translateCurrent } from "../i18n";

/** Effects share the controller's event ordering, without another subscriber or reducer. */
export class ApplicationEventEffects {
  private readonly lifetime = new AbortController();
  private readonly shownNotices = new Set<string>();

  constructor(private readonly host: {
    getState: () => AppState;
    getCachedThreads?: () => Thread[];
    getEnvironment: () => Pick<ApplicationEnvironmentV1, "scheduleStatusRefresh">;
    notify?: (input: SystemNotificationParams) => Promise<unknown>;
    reportError: (error: unknown) => void;
  }) {}

  dispose(): void {
    this.lifetime.abort();
  }

  receive(event: ServerEvent): void {
    if (this.lifetime.signal.aborted) return;
    // These stores also represent background workspaces; active-context routing
    // only limits the visible runtime's error notices and environment refresh.
    turnTelemetryStore.ingest(event);
    externalAgentActivityStore.ingest(event);
    const state = this.host.getState();
    if (event.kind === "notification") {
      const method = event.message.method;
      if (method === "user-question/requested" || method === "turn/completed") {
        const params = event.message.params as {
          thread_id?: string; parent_id?: string; placement?: "side"; ephemeral?: boolean; request?: UserQuestionRequest;
        } | undefined;
        const question = method === "user-question/requested";
        const id = question ? params?.request?.thread_id : params?.thread_id;
        if (id && params) {
          const target = this.notificationTarget(id, params, state);
          if (target) void this.notify({
            target,
            title: translateCurrent(question ? "notification.questionTitle" : "notification.turnCompletedTitle"),
            body: translateCurrent(question ? "notification.questionBody" : "notification.turnCompletedBody"),
            category: question ? "question" : "turn_completed",
          });
        }
      }
    }
    if (!serverEventTargetsActiveContext(event, state)) return;
    // Before initialization the launch view already presents these failures.
    if (state.initialized) {
      if (event.kind === "server-error") {
        showErrorToast(event.message, translateCurrent("error.server"));
      } else if (event.kind === "server-exit") {
        showErrorToast(event.message, translateCurrent("appState.coreExited"), "app-server:exit");
      } else if (event.kind === "notification" && event.message.method === "config/error") {
        const message = (event.message.params as { message?: unknown } | undefined)?.message;
        if (typeof message === "string") showErrorToast(message, "", "app-server:config-error");
      } else if (event.kind === "notification" && event.message.method === "turn/event") {
        this.showEngineNotice(event.message.params as TurnEventNotification | undefined, state);
      }
    }
    // The existing predicate only accepts completed/error turns, never stream
    // deltas, so no second streaming ingestion/classification is necessary.
    if (serverEventShouldRefreshGit(event)) {
      this.host.getEnvironment().scheduleStatusRefresh(600, { signal: this.lifetime.signal });
    }
  }

  private notificationTarget(id: string, identity: Pick<Thread, "ephemeral" | "placement" | "parent_id">, state: AppState): ConversationTarget | undefined {
    if (!isUserConversationThread(identity)) return;
    if (identity.placement === "side" && identity.parent_id) return { thread_id: id, parent_id: identity.parent_id };
    const cached = this.host.getCachedThreads?.() ?? [];
    const loaded = threadForTab(state, id) ?? cached.find(thread => thread.id === id);
    if (loaded) {
      if (!isUserConversationThread(loaded)) return;
      return loaded.parent_id ? { thread_id: id, parent_id: loaded.parent_id } : { thread_id: id };
    }
    const parent = [state.thread, state.secondaryThread, ...state.threads, ...cached]
      .find(thread => thread?.side_chats?.some(side => side.id === id));
    if (parent) return { thread_id: id, parent_id: parent.id };
    // New servers send an explicit false for known, non-ephemeral roots.
    if (identity.ephemeral === false && !identity.parent_id && !identity.placement) return { thread_id: id };
  }

  private showEngineNotice(params: TurnEventNotification | undefined, state: AppState): void {
    const notice = params?.event.notice;
    const threadID = params?.thread_id;
    if (!notice || !threadID || threadID !== activeThreadIDForState(state)) return;
    const key = `${threadID}:${notice.code || notice.message}`;
    if (this.shownNotices.has(key)) return;
    this.shownNotices.add(key);
    showToast({ message: engineNoticeText(notice), dedupeKey: `engine-notice:${key}` });
  }

  private async notify(input: SystemNotificationParams): Promise<void> {
    try {
      await this.host.notify?.(input);
    } catch (error) {
      if (!this.lifetime.signal.aborted) this.host.reportError(error);
    }
  }
}

function engineNoticeText(notice: StreamNotice): string {
  if (notice.code === "mcp_unavailable") return translateCurrent("runtime.mcpUnavailable");
  return notice.message;
}
