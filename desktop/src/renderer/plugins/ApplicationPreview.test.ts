import { afterEach, describe, expect, it, vi } from "vitest";
import { ApplicationPreview } from "./ApplicationPreview";

// Public contracts: normalized resource identity, MRU focus restoration,
// immutable caller data, and history-owned artifact provenance.
describe("application preview ownership", () => {
  afterEach(() => {
    window.sessionStorage.clear();
    window.localStorage.removeItem("wuu.desktop.sideChatTabs.v1");
  });

  async function saveSideChatOverFile() {
    const host = { getThreads: () => [], changed: vi.fn() };
    const preview = new ApplicationPreview(host);
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    preview.getSnapshot("parent-a");
    await preview.invoke("preview.open-file", { context, path: "first.md" });
    const fileId = preview.getSnapshot().activeTabId!;
    await preview.invoke("preview.open-file", { context, path: "second.md" });
    await preview.invoke("preview.focus-tab", { tabId: fileId });
    const side = { kind: "side-chat" as const, id: "side", threadID: "child", parentThreadID: "parent-a" };
    preview.openSideChat(side);
    return { host, fileId, side };
  }

  it("returns to the last viewed file when switching away from or closing a recovered side chat", async () => {
    const { host, fileId, side } = await saveSideChatOverFile();
    const restored = new ApplicationPreview(host);
    expect(restored.getSnapshot("parent-a").activeTabId).toBe(side.id);
    expect(restored.getSnapshot("parent-b").activeTabId).toBe(fileId);
    expect(restored.getSnapshot("parent-a").activeTabId).toBe(side.id);

    const reopened = new ApplicationPreview(host);
    expect(reopened.getSnapshot("parent-a").activeTabId).toBe(side.id);
    await reopened.invoke("preview.close-tab", { tabId: side.id });
    expect(reopened.getSnapshot().activeTabId).toBe(fileId);
  });

  it("shows the shared file on draft startup and persists the fallback after entering another parent", async () => {
    const { host, fileId, side } = await saveSideChatOverFile();
    const draft = new ApplicationPreview(host);
    expect(draft.getSnapshot(null).activeTabId).toBe(fileId);
    expect(draft.getSnapshot("parent-a").activeTabId).toBe(side.id);

    const other = new ApplicationPreview(host);
    expect(other.getSnapshot("parent-b").activeTabId).toBe(fileId);
    const reopened = new ApplicationPreview(host);
    expect(reopened.getSnapshot("parent-a").activeTabId).toBe(fileId);
    expect(other.getSnapshot("parent-a").activeTabId).toBe(side.id);
  });
  it("deduplicates normalized files and restores the most recently used surviving tab", async () => {
    const preview = new ApplicationPreview({ getThreads: () => [], changed: vi.fn() });
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    await preview.invoke("preview.open-file", { context, path: "/workspace/a.md" });
    const first = preview.getSnapshot().activeTabId!;
    await preview.invoke("preview.open-file", { context, path: "a.md" });
    expect(preview.getSnapshot().tabs).toHaveLength(1);
    await preview.invoke("preview.open-file", { context, path: "b.md" });
    await preview.invoke("preview.open-tool", { toolId: "terminal" });
    await preview.invoke("preview.focus-tab", { tabId: first });
    await preview.invoke("preview.close-tab", { tabId: first });
    expect(preview.getSnapshot().activeTabId).toBe("terminal");
  });

  it("keeps the active picker when prewarming an inactive tool", async () => {
    const preview = new ApplicationPreview({ getThreads: () => [], changed: vi.fn() });
    const { tabId } = await preview.invoke("preview.new-tab", {});
    await preview.invoke("preview.open-tool", { toolId: "terminal", activate: false });
    expect(preview.getSnapshot().activeTabId).toBe(tabId);
    expect(preview.getSnapshot().tabs.map(tab => tab.id)).toEqual([tabId, "terminal"]);
  });

  it("keeps resource selection when the conversation entry is closed, including later closes", async () => {
    const preview = new ApplicationPreview({ getThreads: () => [], changed: vi.fn() });
    const context = { kind: "no_project" as const, cwd: "/workspace" };
    await preview.invoke("preview.open-file", { context, path: "a.md" });
    const first = preview.getSnapshot().activeTabId!;
    await preview.invoke("preview.open-file", { context, path: "b.md" });
    const second = preview.getSnapshot().activeTabId!;
    await preview.invoke("preview.show-conversation", {});
    await preview.invoke("preview.close-conversation", { tabId: "thread:one" });
    expect(preview.getSnapshot()).toMatchObject({ conversationOpen: false, conversationSelected: false, activeTabId: second });
    await preview.invoke("preview.close-tab", { tabId: second });
    expect(preview.getSnapshot()).toMatchObject({ conversationOpen: false, conversationSelected: false, activeTabId: first });
    await preview.invoke("preview.close-tab", { tabId: first });
    expect(preview.getSnapshot()).toMatchObject({ conversationOpen: true, conversationSelected: true, tabs: [] });
  });

  it("reopens a cited PDF from its verified immutable URI when history is absent", async () => {
    const digest = "b".repeat(64);
    const uri = `cloud:opaque-pdf?version=${digest}`;
    const read = vi.fn().mockResolvedValue(new Response("%", { status: 206, headers: { "Content-Type": "application/pdf" } }));
    vi.stubGlobal("fetch", read);
    try {
      const acquireSource = vi.fn(async ({threadId}: {threadId?:string}) => {if(threadId!=="thread") throw new Error("Artifact is unavailable"); return {url:"wuu-artifact://lease/test",leaseId:"test"};});
      const releaseSource = vi.fn();
      const preview = new ApplicationPreview({ getThreads: () => [], changed: vi.fn(), artifacts: () => ({acquireSource, releaseSource}) as unknown as import("../../../../packages/plugin-sdk/src/ui-artifacts").ApplicationArtifactsV1 });
      await preview.invoke("preview.open-artifact", { threadId: "thread", artifactId: uri, sha256: digest, page: 3 });
      expect(preview.getSnapshot().tabs[0]).toMatchObject({ kind: "artifact", page: 3, artifact: { uri, sha256: digest } });
      await expect(preview.invoke("preview.open-artifact", { threadId: "other", artifactId: uri, sha256: digest })).rejects.toThrow("Artifact is unavailable");
      read.mockResolvedValueOnce(new Response("Not found", { status: 404 }));
      await expect(preview.invoke("preview.open-artifact", { threadId: "thread", artifactId: uri, sha256: digest })).rejects.toThrow("Artifact is unavailable");
    } finally { vi.unstubAllGlobals(); }
  });

  it("copies nested diff data and rejects artifacts absent from owned history", async () => {
    const preview = new ApplicationPreview({ getThreads: () => [], changed: vi.fn() });
    const selection = { path: "a.md", additions: 1, deletions: 0, newFile: false,
      diff: { hunks: [{ oldStart: 1, newStart: 1, lines: [{ op: "insert" as const, content: "original" }] }] } };
    await preview.invoke("preview.open-diff", { threadId: "thread", path: "a.md", selection });
    selection.diff.hunks[0].lines[0].content = "mutated";
    const tab = preview.getSnapshot().tabs[0];
    expect(tab.kind === "diff" && tab.selection.diff?.hunks[0].lines[0].content).toBe("original");
    expect(tab.kind === "diff" && Object.isFrozen(tab.selection.diff?.hunks[0].lines)).toBe(true);
    await expect(preview.invoke("preview.open-artifact", { threadId: "thread", artifactId: "missing" })).rejects.toThrow("Artifact is unavailable");
  });
});
