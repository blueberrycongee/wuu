import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ThreadContextMenu } from "./ThreadContextMenu";
import { PinnedThreadList, WorkspaceGroup, WorkspaceList } from "./ThreadSidebar";
import type { DesktopProject, Thread } from "../shared/protocol";
import { sortThreads, summarizeThreadsForSidebar } from "./AppState";
import { setActiveLocale, translateCurrent } from "./i18n";
import { ConfirmDialogHost } from "./ConfirmDialog";

let container: HTMLDivElement;
let root: Root | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => {
    root?.unmount();
  });
  root = null;
  container.remove();
  document.body
    .querySelectorAll(".thread-row-context-menu")
    .forEach((menu) => menu.remove());
  delete (window as unknown as { wuu?: unknown }).wuu;
  setActiveLocale("zh-CN");
});

function changeInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("ThreadContextMenu", () => {
  function renderMenu(): { onSelect: ReturnType<typeof vi.fn>; onClose: ReturnType<typeof vi.fn> } {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    act(() => {
      root = createRoot(container);
      root.render(
        <ThreadContextMenu
          x={10}
          y={20}
          items={[{ label: "复制 thread ID", onSelect }]}
          onClose={onClose}
        />
      );
    });
    return { onSelect, onClose };
  }

  it("invokes onSelect and onClose when an item is clicked", () => {
    const { onSelect, onClose } = renderMenu();
    const button = document.body.querySelector(
      ".thread-row-context-menu button",
    ) as HTMLButtonElement | null;
    expect(button).not.toBeNull();
    act(() => {
      button!.click();
    });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes when Escape is pressed", () => {
    const { onClose } = renderMenu();
    act(() => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("WorkspaceList", () => {
  function makeWorkspace(id: string, name: string, path: string): DesktopProject {
    return {
      id,
      name,
      path,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
  }

  function makeWorkspaceThread(
    id: string,
    cwd: string,
    title: string,
    turns: Array<{
      id: string;
      status: "completed" | "in_progress" | "failed" | "interrupted";
    }> = [],
    overrides: Partial<Thread> = {},
  ): Thread {
    return {
      id,
      preview: title,
      title,
      model_provider: "openai",
      model: "gpt-4",
      cwd,
      workspace_kind: "project",
      status: "idle",
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
      turns: turns.map((turn) => ({
        id: turn.id,
        items: [],
        items_view: "full" as const,
        status: turn.status,
      })),
      ...overrides,
    };
  }

  it("can show session lists for multiple expanded projects", () => {
    const projects = [
      makeWorkspace("project-1", "wuu", "/repo/wuu"),
      makeWorkspace("project-2", "interview", "/repo/interview"),
    ];
    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceList
          projects={projects}
          activeID="project-1"
          pendingWorkspaceID={undefined}
          expandedSidebarSectionIDs={new Set(["project-1", "project-2"])}
          threadsByWorkspaceID={{
            "project-1": summarizeThreadsForSidebar([
              makeWorkspaceThread("thread-wuu", "/repo/wuu", "Wuu session"),
            ]),
            "project-2": summarizeThreadsForSidebar([
              makeWorkspaceThread(
                "thread-wrong-project",
                "/repo/wuu",
                "Wrong duplicate",
              ),
              makeWorkspaceThread(
                "thread-interview",
                "/repo/interview",
                "Interview session",
              ),
            ]),
          }}
          activeThreadID={undefined}
          pendingThreadID={undefined}
          
          lastViewedTurnByThreadID={{}}
          onToggleSidebarSectionCollapsed={() => {}}
          onStartNewThread={() => {}}
          onSelectThread={() => {}}
          onToggleThreadPinned={() => {}}
          onArchiveThread={() => {}}
          onDeleteThread={() => {}}
          
        />,
      );
    });

    const workspaceRows = container.querySelectorAll(".project-row");
    expect(workspaceRows[0]?.getAttribute("aria-expanded")).toBe("true");
    expect(workspaceRows[1]?.getAttribute("aria-expanded")).toBe("true");
    expect(container.textContent).toContain("Wuu session");
    expect(container.textContent).toContain("Interview session");
    expect(container.textContent).not.toContain("Wrong duplicate");
  });

  // These regressions exercise the list's visible behavior; geometry belongs
  // to the Electron sidebar-collapse fixture.
  function renderHistory(overrides: Partial<ComponentProps<typeof WorkspaceGroup>> = {}): void {
    act(() => {
      root ??= createRoot(container);
      root.render(<WorkspaceGroup
        project={makeWorkspace("history", "History", "/repo/history")}
        expandedSidebarSectionIDs={new Set(["history"])}
        threadsByWorkspaceID={{ history: summarizeThreadsForSidebar(Array.from({ length: 30 }, (_, index) =>
          makeWorkspaceThread(`history-${index}`, "/repo/history", `History ${index}`),
        )) }}
        lastViewedTurnByThreadID={{}}
        onToggleSidebarSectionCollapsed={() => {}}
        onStartNewThread={() => {}}
        onSelectThread={() => {}}
        onToggleThreadPinned={() => {}}
        onArchiveThread={() => {}}
        onDeleteThread={() => {}}
        {...overrides}
      />);
    });
  }

  function historyTitles(): string[] {
    return Array.from(container.querySelectorAll(".thread-row-title"), row => row.textContent ?? "");
  }

  it("keeps the recent range through creation and reveals history in batches", () => {
    renderHistory();
    expect(historyTitles()).toHaveLength(5);
    const pending = {
      id: "draft-new",
      context: { kind: "project" as const, project_id: "history", cwd: "/repo/history" },
      title: "First message",
    };
    renderHistory({ pendingConversations: [pending], activeSessionTabID: pending.id });
    expect(historyTitles()).toEqual(["First message", "History 0", "History 1", "History 2", "History 3"]);
    const retainedRow = container.querySelectorAll(".thread-row-main")[1];
    renderHistory({
      activeThreadID: "created-new",
      threadsByWorkspaceID: { history: summarizeThreadsForSidebar([
        makeWorkspaceThread("created-new", "/repo/history", pending.title, [], { status: "in_progress", created_at: "2026-01-01T00:00:01Z" }),
        ...Array.from({ length: 30 }, (_, index) =>
          makeWorkspaceThread(`history-${index}`, "/repo/history", `History ${index}`)),
      ]) },
    });
    expect(historyTitles()).toEqual(["First message", "History 0", "History 1", "History 2", "History 3"]);
    expect(container.querySelectorAll(".thread-row-main")[1]).toBe(retainedRow);
    renderHistory();
    act(() => container.querySelector<HTMLButtonElement>(".thread-list-more")!.click());
    expect(historyTitles()).toEqual(Array.from({ length: 10 }, (_, index) => `History ${index}`));
    act(() => container.querySelector<HTMLButtonElement>(".thread-list-more")!.click());
    expect(historyTitles()).toEqual(Array.from({ length: 15 }, (_, index) => `History ${index}`));
    act(() => container.querySelector<HTMLButtonElement>(".thread-list-collapse-btn")!.click());
    expect(historyTitles()).toHaveLength(5);
    expect(container.querySelector(".project-row")?.getAttribute("aria-expanded")).toBe("true");
    renderHistory({ pendingConversations: [pending], activeSessionTabID: pending.id });
    act(() => container.querySelector<HTMLButtonElement>(".thread-list-more")!.click());
    expect(historyTitles()).toEqual(["First message", ...Array.from({ length: 9 }, (_, index) => `History ${index}`)]);
    act(() => container.querySelector<HTMLButtonElement>(".thread-list-collapse-btn")!.click());
    expect(historyTitles()).toHaveLength(5);
    renderHistory({ pendingConversations: [pending], activeThreadID: "history-20" });
    expect(historyTitles()).toEqual(["First message", "History 0", "History 1", "History 2", "History 3", "History 20"]);
  });

  it("keeps workspace rows and focus stable across consecutive completion refreshes", () => {
    let threads = Array.from({ length: 7 }, (_, index) =>
      makeWorkspaceThread(`completion-${index}`, "/repo/history", `Completion ${index}`,
        [{ id: `turn-${index}`, status: "in_progress" }], { status: "in_progress" }),
    );
    const render = () => renderHistory({
      activeThreadID: "completion-4",
      threadsByWorkspaceID: { history: summarizeThreadsForSidebar(threads) },
    });
    render();
    const rows = [...container.querySelectorAll<HTMLButtonElement>(".thread-row-main")];
    act(() => rows[4].focus());
    for (const id of ["completion-5", "completion-6"]) {
      threads = threads.map(thread => thread.id === id ? {
        ...thread, title: `${thread.title} finished`, preview: "Updated summary",
        updated_at: "2026-11-02T07:00:00Z", status: "idle" as const,
        turns: thread.turns.map(turn => ({ ...turn, status: "completed" as const })),
      } : thread);
      // Completion refreshes are activity-sorted by the workspace cache.
      threads = sortThreads(threads);
      render();
      expect([...container.querySelectorAll(".thread-row-main")]).toEqual(rows);
      expect(document.activeElement).toBe(rows[4]);
      expect(rows[4].closest(".thread-row")?.getAttribute("aria-current")).toBe("page");
      expect(rows[Number(id.at(-1))].getAttribute("aria-busy")).toBe("false");
      expect(rows[Number(id.at(-1))].getAttribute("aria-label")).toContain("finished");
    }
    threads = threads.filter(thread => thread.id !== "completion-6");
    render();
    expect(rows[6].isConnected).toBe(false);
    expect(document.activeElement).toBe(rows[4]);
  });

  it("keeps a newly shown conversation above late history while admitting later creations", () => {
    const current = makeWorkspaceThread("new-session", "/repo/history", "New session", [], {
      created_at: "2026-11-02T07:00:00Z", updated_at: "2026-11-02T07:00:00Z",
    });
    const history = Array.from({ length: 7 }, (_, index) =>
      makeWorkspaceThread(`late-${index}`, "/repo/history", `Late history ${index}`));
    const render = (threads: Thread[]) => renderHistory({ threadsByWorkspaceID: { history: summarizeThreadsForSidebar(threads) } });
    render([current]);
    const row = container.querySelector(".thread-row-main");
    render([current, ...history]);
    expect(historyTitles()).toEqual(["New session", ...history.slice(0, 4).map(thread => thread.title)]);
    expect(container.querySelector(".thread-row-main")).toBe(row);
    const created = makeWorkspaceThread("next-session", "/repo/history", "Next session", [], {
      created_at: "2026-11-02T07:01:00Z", updated_at: "2026-11-02T07:01:00Z",
    });
    render([created, current, ...history]);
    expect(historyTitles()).toEqual(["Next session", "New session", ...history.slice(0, 3).map(thread => thread.title)]);
    expect(container.querySelectorAll(".thread-row-main")[1]).toBe(row);
  });

  it("adds hidden rows even when the next range is already visible as unread", () => {
    const threads = summarizeThreadsForSidebar(Array.from({ length: 23 }, (_, index) =>
      makeWorkspaceThread(`history-${index}`, "/repo/history", `History ${index}`,
        index >= 5 && index < 15 ? [{ id: `turn-${index}`, status: "completed" }] : []),
    ));
    renderHistory({ threadsByWorkspaceID: { history: threads } });
    expect(historyTitles()).toHaveLength(15);
    act(() => container.querySelector<HTMLButtonElement>(".thread-list-more")!.click());
    expect(historyTitles()).toEqual(Array.from({ length: 20 }, (_, index) => `History ${index}`));
    act(() => container.querySelector<HTMLButtonElement>(".thread-list-more")!.click());
    expect(historyTitles()).toEqual(Array.from({ length: 23 }, (_, index) => `History ${index}`));
    expect(container.querySelector(".thread-list-more")).toBeNull();
  });

  it("does not permanently retain previously selected, switching, or running history", () => {
    renderHistory({ activeThreadID: "history-20", pendingThreadID: "history-21" });
    expect(historyTitles()).toHaveLength(7);
    renderHistory();
    expect(historyTitles()).toHaveLength(5);
    const threads = summarizeThreadsForSidebar(Array.from({ length: 30 }, (_, index) =>
      makeWorkspaceThread(`history-${index}`, "/repo/history", `History ${index}`, [],
        index === 22 ? { status: "in_progress" } : {}),
    ));
    renderHistory({ threadsByWorkspaceID: { history: threads } });
    expect(historyTitles()).toContain("History 22");
    renderHistory();
    expect(historyTitles()).toHaveLength(5);
  });

  it("bounds recently read history and expires it without hiding active or newly unread threads", () => {
    vi.useFakeTimers();
    try {
      const threads = summarizeThreadsForSidebar(Array.from({ length: 10 }, (_, index) =>
        makeWorkspaceThread(`history-${index}`, "/repo/history", `History ${index}`,
          index >= 5 ? [{ id: `turn-${index}`, status: "completed" }] : []),
      ));
      const viewed: Record<string, string> = {};
      const render = (activeThreadID?: string) => renderHistory({
        threadsByWorkspaceID: { history: threads }, lastViewedTurnByThreadID: { ...viewed }, activeThreadID,
      });
      render();
      expect(historyTitles()).toHaveLength(10);
      for (let index = 5; index < 10; index++) {
        viewed[`history-${index}`] = `turn-${index}`;
        render();
        expect(historyTitles()).toContain(`History ${index}`);
        act(() => vi.advanceTimersByTime(1000));
      }
      expect(historyTitles()).toEqual([0, 1, 2, 3, 4, 7, 8, 9].map(index => `History ${index}`));
      act(() => vi.advanceTimersByTime(116000));
      expect(historyTitles()).toContain("History 7");
      act(() => vi.advanceTimersByTime(1000));
      expect(historyTitles()).not.toContain("History 7");
      delete viewed["history-8"];
      render("history-9");
      act(() => vi.advanceTimersByTime(120000));
      expect(historyTitles()).toEqual([0, 1, 2, 3, 4, 8, 9].map(index => `History ${index}`));
      render();
      expect(historyTitles()).not.toContain("History 9");
      viewed["history-8"] = "turn-8";
      render();
      expect(historyTitles()).toContain("History 8");
      act(() => vi.advanceTimersByTime(120000));
      expect(historyTitles()).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the parent thread spinning while a direct child agent runs", () => {
    const [thread] = summarizeThreadsForSidebar([
      makeWorkspaceThread("group-1", "/repo/wuu", "Group work", [], {
        child_agents: [
          {
            id: "agent-running",
            parent_id: "group-1",
            status: "running",
            task_name: "review",
          },
        ],
      }),
    ]);

    act(() => {
      root = createRoot(container);
      root.render(
        <PinnedThreadList
          threads={[thread]}
          activeID={undefined}
          pendingThreadID={undefined}
          
          lastViewedTurnByThreadID={{}}
          onSelect={() => {}}
          onTogglePinned={() => {}}
          onArchive={() => {}}
          onDelete={() => {}}
          
        />,
      );
    });

    const row = container.querySelector(".thread-row");
    expect(row?.classList.contains("running")).toBe(true);
    expect(row?.querySelector(".thread-row-spinner")).not.toBeNull();
    expect(
      row?.querySelector(".thread-row-main")?.getAttribute("aria-label"),
    ).toContain("响应中");
  });

  it("opens the rename dialog from a double-click and saves through the sidebar owner", () => {
    const [thread] = summarizeThreadsForSidebar([
      makeWorkspaceThread("thread-rename", "/repo/wuu", "Old title"),
    ]);
    const onRename = vi.fn();

    act(() => {
      root = createRoot(container);
      root.render(
        <PinnedThreadList
          threads={[thread]}
          activeID={undefined}
          pendingThreadID={undefined}
          
          lastViewedTurnByThreadID={{}}
          onSelect={() => {}}
          onTogglePinned={() => {}}
          onArchive={() => {}}
          onDelete={() => {}}
          onRename={onRename}
          
        />,
      );
    });

    const button = container.querySelector(".thread-row-main");
    expect(button).not.toBeNull();
    act(() => {
      button?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });

    // The dialog renders outside the list, prefilled and focused.
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(container.contains(dialog)).toBe(false);
    const input = dialog!.querySelector<HTMLInputElement>("input");
    expect(input?.value).toBe("Old title");
    expect(document.activeElement).toBe(input);

    act(() => {
      changeInput(input!, "New title");
    });
    act(() => {
      dialog!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(onRename).toHaveBeenCalledWith(thread, "New title");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });

  it("opens the same rename dialog from the context menu instead of window.prompt", () => {
    const [thread] = summarizeThreadsForSidebar([
      makeWorkspaceThread("thread-rename", "/repo/wuu", "Old title"),
    ]);
    const onRename = vi.fn();
    const originalPrompt = window.prompt;
    window.prompt = vi.fn();

    try {
      act(() => {
        root = createRoot(container);
        root.render(
          <PinnedThreadList
            threads={[thread]}
            activeID={undefined}
            pendingThreadID={undefined}
            
            lastViewedTurnByThreadID={{}}
            onSelect={() => {}}
            onTogglePinned={() => {}}
            onArchive={() => {}}
            onDelete={() => {}}
            onRename={onRename}
            
          />,
        );
      });

      const row = container.querySelector(".thread-row");
      expect(row).not.toBeNull();
      act(() => {
        row?.dispatchEvent(
          new MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            clientX: 10,
            clientY: 10,
          }),
        );
      });

      const item = Array.from(
        document.body.querySelectorAll(".thread-row-context-menu-item"),
      ).find((el) => el.textContent === translateCurrent("threadSidebar.rename"));
      expect(item).not.toBeUndefined();
      act(() => {
        item?.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true }),
        );
      });

      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
      const input = dialog?.querySelector<HTMLInputElement>("input");
      expect(input?.value).toBe("Old title");
      act(() => {
        changeInput(input!, "New title");
      });
      act(() => {
        dialog!.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      });

      expect(onRename).toHaveBeenCalledWith(thread, "New title");
      expect(window.prompt).not.toHaveBeenCalled();
    } finally {
      window.prompt = originalPrompt;
    }
  });

  it("deletes a conversation only after the in-app confirmation is accepted", async () => {
    const [thread] = summarizeThreadsForSidebar([
      makeWorkspaceThread("thread-delete", "/repo/wuu", "Scratch notes"),
    ]);
    const onDelete = vi.fn();
    act(() => {
      root = createRoot(container);
      root.render(
        <>
          <PinnedThreadList
            threads={[thread]}
            lastViewedTurnByThreadID={{}}
            onSelect={() => {}}
            onTogglePinned={() => {}}
            onArchive={() => {}}
            onDelete={onDelete}
          />
          <ConfirmDialogHost />
        </>,
      );
    });
    async function chooseDelete(): Promise<void> {
      act(() => {
        container.querySelector(".thread-row")?.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
        );
      });
      const item = Array.from(document.body.querySelectorAll<HTMLButtonElement>(".thread-row-context-menu-item"))
        .find((el) => el.textContent === translateCurrent("threadSidebar.delete"));
      await act(async () => item?.click());
    }
    const answer = (name: "confirm" | "cancel") => act(async () => {
      document.body.querySelector<HTMLButtonElement>(`[role="dialog"] [data-confirm-action="${name}"]`)?.click();
    });

    await chooseDelete();
    expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("Scratch notes");
    await answer("cancel");
    expect(onDelete).not.toHaveBeenCalled();

    await chooseDelete();
    await answer("confirm");
    expect(onDelete).toHaveBeenCalledWith(thread);
  });

  it("never auto-expands the active section — expansion is header-toggle only", () => {
    // Mental model regression: selecting a session (which makes its project
    // "active") must not expand anything. The section is active yet absent
    // from the expanded set, so it renders collapsed.
    const projects = [makeWorkspace("project-1", "wuu", "/repo/wuu")];
    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceList
          projects={projects}
          activeID="project-1"
          pendingWorkspaceID={undefined}
          expandedSidebarSectionIDs={new Set()}
          threadsByWorkspaceID={{
            "project-1": summarizeThreadsForSidebar([
              makeWorkspaceThread("thread-wuu", "/repo/wuu", "Wuu session"),
            ]),
          }}
          activeThreadID="thread-wuu"
          pendingThreadID={undefined}
          
          lastViewedTurnByThreadID={{}}
          onToggleSidebarSectionCollapsed={() => {}}
          onStartNewThread={() => {}}
          onSelectThread={() => {}}
          onToggleThreadPinned={() => {}}
          onArchiveThread={() => {}}
          onDeleteThread={() => {}}
          
        />,
      );
    });

    for (const row of Array.from(container.querySelectorAll(".project-row"))) {
      expect(row.getAttribute("aria-expanded")).toBe("false");
    }
    expect(container.textContent).not.toContain("Wuu session");
  });

  it("keeps pinned sessions out of project lists", () => {
    const projects = [makeWorkspace("project-1", "wuu", "/repo/wuu")];
    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceList
          projects={projects}
          activeID="project-1"
          pendingWorkspaceID={undefined}
          expandedSidebarSectionIDs={new Set(["project-1"])}
          threadsByWorkspaceID={{
            "project-1": summarizeThreadsForSidebar([
              makeWorkspaceThread("thread-pinned", "/repo/wuu", "Pinned session", [], {
                pinned: true,
              }),
              makeWorkspaceThread("thread-normal", "/repo/wuu", "Normal session"),
            ]),
          }}
          activeThreadID={undefined}
          pendingThreadID={undefined}
          
          lastViewedTurnByThreadID={{}}
          onToggleSidebarSectionCollapsed={() => {}}
          onStartNewThread={() => {}}
          onSelectThread={() => {}}
          onToggleThreadPinned={() => {}}
          onArchiveThread={() => {}}
          onDeleteThread={() => {}}
          
        />,
      );
    });

    expect(container.textContent).toContain("Normal session");
    expect(container.textContent).not.toContain("Pinned session");
  });

  it("shows project-level unread state for collapsed unread threads", () => {
    const projects = [makeWorkspace("project-1", "wuu", "/repo/wuu")];

    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceList
          projects={projects}
          activeID={undefined}
          pendingWorkspaceID={undefined}
          expandedSidebarSectionIDs={new Set()}
          threadsByWorkspaceID={{
            "project-1": summarizeThreadsForSidebar([
              makeWorkspaceThread("thread-unread", "/repo/wuu", "Unread session", [
                { id: "turn-unread", status: "completed" },
              ]),
            ]),
          }}
          activeThreadID={undefined}
          pendingThreadID={undefined}
          
          lastViewedTurnByThreadID={{}}
          onToggleSidebarSectionCollapsed={() => {}}
          onStartNewThread={() => {}}
          onSelectThread={() => {}}
          onToggleThreadPinned={() => {}}
          onArchiveThread={() => {}}
          onDeleteThread={() => {}}
          
        />,
      );
    });

    const workspaceRow = container.querySelector(".project-row");
    expect(workspaceRow?.classList.contains("has-unread")).toBe(true);
    expect(workspaceRow?.getAttribute("aria-label")).toContain("有未读对话");
    expect(workspaceRow?.querySelector(".project-row-unread")).not.toBeNull();
  });

  it("marks only the visible fork endpoint in a chained fork list", () => {
    const projects = [makeWorkspace("project-1", "wuu", "/repo/wuu")];
    const rootThread = makeWorkspaceThread("root-thread", "/repo/wuu", "Root session");
    const middleThread = makeWorkspaceThread(
      "middle-thread",
      "/repo/wuu",
      "Middle session",
      [],
      { forked_from_id: rootThread.id },
    );
    const leafThread = makeWorkspaceThread(
      "leaf-thread",
      "/repo/wuu",
      "Leaf session",
      [],
      { forked_from_id: middleThread.id },
    );

    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceList
          projects={projects}
          activeID="project-1"
          pendingWorkspaceID={undefined}
          expandedSidebarSectionIDs={new Set(["project-1"])}
          threadsByWorkspaceID={{
            "project-1": summarizeThreadsForSidebar([
              rootThread,
              middleThread,
              leafThread,
            ]),
          }}
          activeThreadID={undefined}
          pendingThreadID={undefined}
          
          lastViewedTurnByThreadID={{}}
          onToggleSidebarSectionCollapsed={() => {}}
          onStartNewThread={() => {}}
          onSelectThread={() => {}}
          onToggleThreadPinned={() => {}}
          onArchiveThread={() => {}}
          onDeleteThread={() => {}}
          
        />,
      );
    });

    expect(container.querySelectorAll(".thread-row-fork-icon").length).toBe(1);
    const middleRow = container.querySelector(
      '.thread-row-main[aria-label^="Middle session"]',
    );
    const leafRow = container.querySelector(
      '.thread-row-main[aria-label^="Middle session，分叉自其他对话"]',
    );
    expect(middleRow?.getAttribute("aria-label")).not.toContain("分叉自其他对话");
    expect(leafRow).not.toBeNull();
  });
});

describe("WorkspaceGroup remove workspace", () => {
  function makeWorkspace(id: string, name: string, path: string): DesktopProject {
    return {
      id,
      name,
      path,
      created_at: "2026-01-01T00:00:00Z",
      updated_at: "2026-01-01T00:00:00Z",
    };
  }

  const baseProps = {
    activeID: undefined,
    pendingWorkspaceID: undefined,
    expandedSidebarSectionIDs: new Set<string>(),
    threadsByWorkspaceID: {},
    activeThreadID: undefined,
    pendingThreadID: undefined,
    
    lastViewedTurnByThreadID: {},
    onToggleSidebarSectionCollapsed: () => {},
    onStartNewThread: () => {},
    onSelectThread: () => {},
    onToggleThreadPinned: () => {},
    onArchiveThread: () => {},
    onDeleteThread: () => {},
    
  };

  function openContextMenu(): void {
    const header = container.querySelector(".sidebar-section-header-group");
    expect(header).not.toBeNull();
    act(() => {
      header?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 10,
          clientY: 10,
        }),
      );
    });
  }

  it("reports a hydrating project on its header without opening an empty body", () => {
    const project = makeWorkspace("project-1", "wuu", "/repo/wuu");
    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceGroup
          {...baseProps}
          project={project}
          expandedSidebarSectionIDs={new Set([project.id])}
          loadingWorkspaceThreadIDs={new Set([project.id])}
        />,
      );
    });

    // A placeholder row here would flash and vanish whenever the list resolves
    // empty within a frame, so the header carries the loading state alone.
    expect(container.textContent).not.toContain("还没有对话");
    expect(container.querySelector(".thread-list-collapse")).toBeNull();
    expect(container.querySelector(".project-row")?.getAttribute("aria-busy")).toBe("true");
    expect(container.querySelector(".project-row-loading")).not.toBeNull();
  });

  it("opens a 移除工作区 menu on a real project row and reports the id", () => {
    const removed: string[] = [];
    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceGroup
          {...baseProps}
          project={makeWorkspace("project-1", "wuu", "/repo/wuu")}
          onRemoveWorkspace={(id) => removed.push(id)}
        />,
      );
    });

    openContextMenu();
    expect(document.body.querySelector(".thread-row-context-menu")).not.toBeNull();
    const item = Array.from(
      document.body.querySelectorAll(".thread-row-context-menu-item"),
    ).find((el) => el.textContent === translateCurrent("threadSidebar.removeWorkspace"));
    expect(item).not.toBeUndefined();

    act(() => {
      item?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });
    expect(removed).toEqual(["project-1"]);
  });

  it("offers a 重新定位 menu item on a real project row and reports the id", () => {
    const relocated: string[] = [];
    act(() => {
      root = createRoot(container);
      root.render(
        <WorkspaceGroup
          {...baseProps}
          project={makeWorkspace("project-1", "wuu", "/repo/wuu")}
          onRelocateWorkspace={(id) => relocated.push(id)}
        />,
      );
    });

    openContextMenu();
    const item = Array.from(
      document.body.querySelectorAll(".thread-row-context-menu-item"),
    ).find((el) => el.textContent === "重新定位…");
    expect(item).not.toBeUndefined();

    act(() => {
      item?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
    });
    expect(relocated).toEqual(["project-1"]);
  });

  it("retains an overflow thread during the recently-read grace period when only its side chat is marked read", () => {
    const project = makeWorkspace("project-1", "wuu", "/repo/wuu");
    const makeThread = (index: number, sideChats?: Thread["side_chats"]): Thread => ({
      id: `thread-${index}`,
      cwd: project.path,
      workspace_id: project.id,
      title: `Conversation ${index}`,
      preview: `Conversation ${index}`,
      model_provider: "fixture",
      model: "fixture",
      status: "idle",
      created_at: `2026-01-01T00:0${index}:00Z`,
      updated_at: `2026-01-01T00:0${index}:00Z`,
      latest_completed_turn_id: `main-turn-${index}`,
      turns: [],
      side_chats: sideChats,
    });
    const threads = summarizeThreadsForSidebar([
      makeThread(6),
      makeThread(5),
      makeThread(4),
      makeThread(3),
      makeThread(2),
      makeThread(1, [{
        id: "side-1",
        title: "Side",
        status: "idle",
        answer_ready: false,
        latest_completed_turn_id: "side-turn-1",
        updated_at: "2026-01-01T00:07:00Z",
      }]),
    ]);
    const baseRead: Record<string, string> = {
      "thread-6": "main-turn-6",
      "thread-5": "main-turn-5",
      "thread-4": "main-turn-4",
      "thread-3": "main-turn-3",
      "thread-2": "main-turn-2",
      "thread-1": "main-turn-1",
    };
    const renderGroup = (lastViewedTurnByThreadID: Record<string, string>) => {
      act(() => {
        if (!root) root = createRoot(container);
        root.render(
          <WorkspaceGroup
            {...baseProps}
            project={project}
            expandedSidebarSectionIDs={new Set([project.id])}
            threadsByWorkspaceID={{ [project.id]: threads }}
            lastViewedTurnByThreadID={lastViewedTurnByThreadID}
          />,
        );
      });
    };

    renderGroup(baseRead);
    expect(container.textContent).toContain("Conversation 1");
    renderGroup({ ...baseRead, "side-1": "side-turn-1" });
    expect(container.textContent).toContain("Conversation 1");
  });

});

describe("WorkspaceGroup missing workspace", () => {
  const baseProps = {
    activeID: undefined,
    pendingWorkspaceID: undefined,
    expandedSidebarSectionIDs: new Set<string>(),
    threadsByWorkspaceID: {},
    activeThreadID: undefined,
    pendingThreadID: undefined,
    
    lastViewedTurnByThreadID: {},
    onToggleSidebarSectionCollapsed: () => {},
    onStartNewThread: () => {},
    onSelectThread: () => {},
    onToggleThreadPinned: () => {},
    onArchiveThread: () => {},
    onDeleteThread: () => {},
    
    onRemoveWorkspace: () => {},
  };

  function renderWorkspace(project: DesktopProject): void {
    act(() => {
      root = createRoot(container);
      root.render(<WorkspaceGroup {...baseProps} project={project} />);
    });
  }

  const makeWorkspace = (missing?: boolean): DesktopProject => ({
    id: "project-1",
    name: "wuu",
    path: "/repo/wuu",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    missing,
  });

  it.each([false, true])("only explains a new-conversation button when its workspace is missing (%s)", (missing) => {
    vi.useFakeTimers();
    try {
      renderWorkspace(makeWorkspace(missing));
      const button = container.querySelector<HTMLButtonElement>(".project-row-new-thread")!;
      expect(button.getAttribute("aria-label")).toBeTruthy();
      act(() => {
        button.dispatchEvent(new Event("pointerover", { bubbles: true }));
        vi.advanceTimersByTime(600);
      });
      expect(document.querySelector(".tooltip-layer") !== null).toBe(missing);
    } finally { vi.useRealTimers(); }
  });

  it("dims a missing workspace and disables its 新建对话 button", () => {
    renderWorkspace(makeWorkspace(true));
    expect(container.querySelector(".project-group-missing")).not.toBeNull();
    const newThread = container.querySelector<HTMLButtonElement>(
      ".project-row-new-thread",
    );
    expect(newThread?.disabled).toBe(true);
  });
});
