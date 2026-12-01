package appserver

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/blueberrycongee/wuu/internal/config"
	"github.com/blueberrycongee/wuu/internal/persistence"
	"github.com/blueberrycongee/wuu/internal/pluginhost"
	"github.com/blueberrycongee/wuu/internal/pluginprotocol"
	"github.com/blueberrycongee/wuu/internal/session"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/blueberrycongee/wuu/internal/providers"
)

func TestAttachedChatForkListAndPromote(t *testing.T) {
	rt := newTestRuntime(t, &fakeClient{responses: []providers.ChatResponse{{Content: "previous answer"}}})
	out := &lockedBuffer{}
	bindThreadDeleteArtifacts(t, rt, &threadDeleteArtifactProvider{})
	srv := New(rt, out)
	t.Cleanup(srv.Close)

	dispatchPayload(t, srv, "parent", MethodThreadStart, ThreadStartParams{})
	parent := remarshal[ThreadStartResult](t, responseByID(t, parseOutput(t, out.String()), "parent")["result"]).Thread
	fork := func(request string) Thread {
		t.Helper()
		dispatchPayload(t, srv, request, MethodThreadFork, map[string]string{"thread_id": parent.ID, "placement": "side", "anchor": "latest_completed"})
		response := responseByID(t, parseOutput(t, out.String()), request)
		if response["error"] != nil {
			t.Fatalf("fork: %v", response["error"])
		}
		return remarshal[ThreadForkResult](t, response["result"]).Thread
	}
	list := func(request, method string, params any) []Thread {
		t.Helper()
		dispatchPayload(t, srv, request, method, params)
		response := responseByID(t, parseOutput(t, out.String()), request)
		if response["error"] != nil {
			t.Fatalf("list: %v", response["error"])
		}
		return remarshal[ThreadListResult](t, response["result"]).Threads
	}
	empty := fork("empty")
	if empty.ParentID != parent.ID || empty.Placement != "side" || empty.InheritedThroughSeq != 0 || len(empty.Turns) != 0 {
		t.Fatalf("empty child: %+v", empty)
	}
	dispatchPayload(t, srv, "first", MethodTurnStart, TurnStartParams{ThreadID: parent.ID, Prompt: "previous prompt"})
	waitForNotificationCount(t, out, NotificationTurnCompleted, 1)

	// A pending tool call and its user prompt have already been written by
	// an in-progress turn. Neither may enter the attached conversation.
	if err := appendChatMessages(rt.Sessions, parent.ID, []providers.ChatMessage{
		{Role: "user", Content: "running prompt"},
		{Role: "assistant", ToolCalls: []providers.ToolCall{{ID: "pending", Name: "shell", Arguments: "{}"}}},
	}); err != nil {
		t.Fatal(err)
	}
	live := srv.thread(parent.ID)
	live.mu.Lock()
	live.running = true
	live.mu.Unlock()
	t.Cleanup(func() { live.mu.Lock(); live.running = false; live.mu.Unlock() })
	child := fork("inherited")
	if child.ParentID != parent.ID || child.ForkedFromID != parent.ID || child.InheritedThroughSeq < 2 || child.Preview != "" || len(child.Turns) != 1 {
		t.Fatalf("inherited child: %+v", child)
	}
	history, err := loadChatMessages(rt.Sessions, child.ID)
	if err != nil {
		t.Fatal(err)
	}
	var visible []string
	for _, message := range visibleMessagesForTest(history) {
		visible = append(visible, message.Content)
	}
	if !slices.Equal(visible, []string{"previous prompt", "previous answer"}) {
		t.Fatalf("inherited history: %v", visible)
	}
	for _, method := range []string{MethodThreadListAll, MethodThreadList} {
		roots := list(method, method, ThreadListParams{SummaryOnly: true})
		if len(roots) != 1 || roots[0].ID != parent.ID || roots[0].SideChats == nil || len(*roots[0].SideChats) != 2 {
			t.Fatalf("%s roots: %+v", method, roots)
		}
		for _, side := range *roots[0].SideChats {
			if side.LatestCompletedTurnID != "" {
				t.Fatalf("inherited context counted as side reply: %+v", side)
			}
		}
	}
	filter := map[string]any{"parent_thread_id": parent.ID, "placement": "side", "summary_only": true}
	if threads := list("children", MethodThreadList, filter); len(threads) != 2 || threads[0].ID != child.ID || threads[1].ID != empty.ID {
		t.Fatalf("children: %+v", threads)
	}
	if _, err := rt.Sessions.UpdateWorkspaceBinding(empty.ID, t.TempDir(), "", "", ""); err != nil {
		t.Fatal(err)
	}
	peerOut := &lockedBuffer{}
	peer := New(rt, peerOut)
	t.Cleanup(peer.Close)
	dispatchPayload(t, peer, "listed-by-parent", MethodThreadList, ThreadListParams{SummaryOnly: true})
	workspace := remarshal[ThreadListResult](t, responseByID(t, parseOutput(t, peerOut.String()), "listed-by-parent")["result"]).Threads
	if len(workspace) != 1 || workspace[0].SideChats == nil || len(*workspace[0].SideChats) != 2 {
		t.Fatalf("workspace list lost side with another execution cwd: %+v", workspace)
	}
	dispatchPayload(t, peer, "open-side", MethodThreadResume, ThreadResumeParams{SessionID: child.ID, ResponseOnly: true})
	dispatchPayload(t, srv, "promote", "thread/promote", map[string]string{"thread_id": child.ID})
	response := responseByID(t, parseOutput(t, out.String()), "promote")
	if response["error"] != nil {
		t.Fatalf("promote: %v", response["error"])
	}
	events := notificationsByMethod(parseOutput(t, out.String()), NotificationThreadStarted)
	promoted := remarshal[ThreadStartedNotification](t, events[len(events)-1]["params"])
	if promoted.PreviousParentID != parent.ID || promoted.Thread.ID != child.ID {
		t.Fatalf("promotion missing old parent: %+v", promoted)
	}
	if threads := list("after-promote", MethodThreadList, filter); len(threads) != 1 || threads[0].ID != empty.ID {
		t.Fatalf("children after promotion: %+v", threads)
	}
	if threads := list("roots-after-promote", MethodThreadListAll, ThreadListParams{}); !slices.ContainsFunc(threads, func(thread Thread) bool {
		return thread.ID == child.ID && thread.Placement == "" && thread.ParentID == "" && thread.ForkedFromID == parent.ID
	}) {
		t.Fatalf("roots after promotion: %+v", threads)
	}
	dispatchPayload(t, peer, "roots-on-peer", MethodThreadListAll, ThreadListParams{SummaryOnly: true})
	peerRoots := remarshal[ThreadListResult](t, responseByID(t, parseOutput(t, peerOut.String()), "roots-on-peer")["result"]).Threads
	if !slices.ContainsFunc(peerRoots, func(thread Thread) bool {
		return thread.ID == child.ID && thread.Placement == "" && thread.ParentID == ""
	}) {
		t.Fatalf("stale cached attachment hid promoted conversation: %+v", peerRoots)
	}
	lease := acquireExternalThreadLease(t, rt.Sessions, rt.SessionDir, empty.ID)
	if err := srv.notifyTurnStarted(srv.thread(empty.ID), TurnStartedNotification{ThreadID: empty.ID, Turn: Turn{ID: "ready", Status: TurnStatusInProgress}}); err != nil {
		t.Fatal(err)
	}
	dispatchPayload(t, peer, "other-owner", MethodThreadResume, ThreadResumeParams{SessionID: parent.ID, ResponseOnly: true})
	during := remarshal[ThreadResumeResult](t, responseByID(t, parseOutput(t, peerOut.String()), "other-owner")["result"]).Thread
	if during.SideChats == nil || len(*during.SideChats) != 1 || (*during.SideChats)[0].Status != ThreadStatusInProgress {
		t.Fatalf("lost external execution: %+v", during.SideChats)
	}
	liveSide := srv.thread(empty.ID)
	now := time.Now().UTC()
	liveSide.mu.Lock()
	liveSide.running = true
	liveSide.Turns = []Turn{{ID: "ready", Status: TurnStatusInProgress, AnswerReadyAt: &now}}
	liveSide.mu.Unlock()
	binding := testRuntimeState(t, rt)
	srv.notifyOutboundBatch(binding, []outboundNotification{itemCompleted(empty.ID, "ready", ThreadItem{Type: ThreadItemAgentMessage, Status: ThreadItemStatusCompleted, Terminal: true}, now)})
	dispatchPayload(t, peer, "ready-on-peer", MethodThreadResume, ThreadResumeParams{SessionID: parent.ID, ResponseOnly: true})
	ready := remarshal[ThreadResumeResult](t, responseByID(t, parseOutput(t, peerOut.String()), "ready-on-peer")["result"]).Thread
	if ready.SideChats == nil || len(*ready.SideChats) != 1 || !(*ready.SideChats)[0].AnswerReady || (*ready.SideChats)[0].LatestCompletedTurnID != "ready" {
		t.Fatalf("lost externally ready answer: %+v", ready.SideChats)
	}
	liveSide.mu.Lock()
	liveSide.running = false
	liveSide.mu.Unlock()
	if err := lease.Release(); err != nil {
		t.Fatal(err)
	}
	dispatchPayload(t, srv, "delete-side", MethodThreadDelete, ThreadDeleteParams{ThreadID: empty.ID})
	msg := notificationByMethod(t, parseOutput(t, out.String()), NotificationThreadDeleted)
	deleted := remarshal[ThreadDeleteResult](t, msg["params"])
	if deleted.ParentID != parent.ID || deleted.ThreadID != empty.ID {
		t.Fatalf("deletion missing old parent: %+v", deleted)
	}
	dispatchPayload(t, srv, "resume-parent", MethodThreadResume, ThreadResumeParams{SessionID: parent.ID, ResponseOnly: true})
	resumed := remarshal[ThreadResumeResult](t, responseByID(t, parseOutput(t, out.String()), "resume-parent")["result"])
	if resumed.Thread.SideChats == nil || len(*resumed.Thread.SideChats) != 0 {
		t.Fatalf("resume did not clear the last side chat: %+v", resumed.Thread)
	}
}

func TestSideChatActivitySurvivesClosingTheThread(t *testing.T) {
	rt := newTestRuntime(t, &fakeClient{responses: []providers.ChatResponse{{Content: "side answer"}}})
	out := &lockedBuffer{}
	srv := New(rt, out)
	t.Cleanup(srv.Close)
	dispatchPayload(t, srv, "parent", MethodThreadStart, ThreadStartParams{})
	parent := remarshal[ThreadStartResult](t, responseByID(t, parseOutput(t, out.String()), "parent")["result"]).Thread
	dispatchPayload(t, srv, "side", MethodThreadFork, map[string]string{"thread_id": parent.ID, "placement": "side", "anchor": "latest_completed"})
	side := remarshal[ThreadForkResult](t, responseByID(t, parseOutput(t, out.String()), "side")["result"]).Thread
	dispatchPayload(t, srv, "ask", MethodTurnStart, TurnStartParams{ThreadID: side.ID, Prompt: "question"})
	messages := waitForNotificationCount(t, out, NotificationTurnCompleted, 1)
	for _, method := range []string{NotificationTurnStarted, NotificationTurnCompleted} {
		fields := remarshal[map[string]any](t, notificationByMethod(t, messages, method)["params"])
		if fields["thread_id"] != side.ID || fields["parent_id"] != parent.ID || fields["placement"] != "side" {
			t.Fatalf("unroutable %s: %v", method, fields)
		}
	}
	turnID := remarshal[TurnStartResult](t, responseByID(t, messages, "ask")["result"]).Turn.ID
	// A fresh connection with no loaded side panel must reconstruct the same
	// activity using session metadata alone.
	peerOut := &lockedBuffer{}
	peer := New(rt, peerOut)
	t.Cleanup(peer.Close)
	dispatchPayload(t, peer, "list", MethodThreadListAll, ThreadListParams{SummaryOnly: true})
	roots := remarshal[ThreadListResult](t, responseByID(t, parseOutput(t, peerOut.String()), "list")["result"]).Threads
	if len(roots) != 1 || roots[0].SideChats == nil || len(*roots[0].SideChats) != 1 {
		t.Fatalf("missing persisted side activity: %+v", roots)
	}
	summary := (*roots[0].SideChats)[0]
	if summary.LatestCompletedTurnID != turnID || summary.LastTurnStatus != TurnStatusCompleted || summary.Status != ThreadStatusIdle {
		t.Fatalf("stale side activity: %+v", summary)
	}
}

func TestAttachedChatUsesOwnFirstPromptForPreview(t *testing.T) {
	history := []providers.ChatMessage{
		{Seq: 1, Role: "user", Content: "parent prompt"},
		{Seq: 2, Role: "assistant", Content: "parent answer"},
		{Role: "user", Content: "child prompt"},
	}
	th := newThreadState("child", history, "", "", "", true, time.Now())
	th.InheritedThroughSeq = 2
	if got := th.snapshotLocked().Preview; got != "child prompt" {
		t.Fatalf("preview = %q", got)
	}
}

func TestAttachedChatDeletionPreflightsAllChildren(t *testing.T) {
	rt := newTestRuntime(t, &fakeClient{})
	out := &lockedBuffer{}
	bindThreadDeleteArtifacts(t, rt, &threadDeleteArtifactProvider{})
	srv := New(rt, out)
	t.Cleanup(srv.Close)
	parent, err := rt.Sessions.CreateWithMetadata("parent", rt.RootDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"idle", "busy", "independent"} {
		if _, err := rt.Sessions.CreateInitialized(session.Session{
			ID: id, CWD: parent.CWD, ParentID: parent.ID, Placement: session.PlacementSide, ForkedFromID: parent.ID,
		}, nil); err != nil {
			t.Fatal(err)
		}
	}
	dispatchPayload(t, srv, "promote", MethodThreadPromote, map[string]string{"thread_id": "independent"})
	lease := acquireExternalThreadLease(t, rt.Sessions, rt.SessionDir, "busy")
	dispatchPayload(t, srv, "blocked", MethodThreadDelete, ThreadDeleteParams{ThreadID: parent.ID})
	if responseByID(t, parseOutput(t, out.String()), "blocked")["error"] == nil {
		t.Fatal("deleted a parent with an executing child")
	}
	for _, id := range []string{parent.ID, "idle", "busy", "independent"} {
		if _, found, err := rt.Sessions.Find(id); err != nil || !found {
			t.Fatalf("child or parent disappeared: %s, %v", id, err)
		}
	}
	if err := lease.Release(); err != nil {
		t.Fatal(err)
	}
	dispatchPayload(t, srv, "delete", MethodThreadDelete, ThreadDeleteParams{ThreadID: parent.ID})
	if response := responseByID(t, parseOutput(t, out.String()), "delete"); response["error"] != nil {
		t.Fatalf("delete: %v", response["error"])
	}
	for _, id := range []string{parent.ID, "idle", "busy", "independent"} {
		if _, found, err := rt.Sessions.Find(id); err != nil || found != (id == "independent") {
			t.Fatalf("find %s: found %v, %v", id, found, err)
		}
	}
}

func TestMigrateAttachedChatKeepsArchivedParentHistory(t *testing.T) {
	rt := newTestRuntime(t, &fakeClient{})
	parent, err := rt.Sessions.CreateWithMetadata("parent", rt.RootDir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rt.Sessions.UpdateArchived(parent.ID, true); err != nil {
		t.Fatal(err)
	}
	legacy := map[string]any{
		"main_thread_id": parent.ID, "side_thread_id": "legacy-side",
		"messages": []map[string]string{
			{"id": "question", "role": "user", "text": "old question"},
			{"id": "answer", "role": "assistant", "text": "old answer", "status": "completed"},
		},
	}
	if err := persistence.Update(context.Background(), rt.Documents, func(tx *persistence.Tx) error {
		return tx.Put(legacySideChatNamespace, parent.ID, legacy)
	}); err != nil {
		t.Fatal(err)
	}
	srv := New(rt, &lockedBuffer{})
	t.Cleanup(srv.Close)
	binding := testRuntimeState(t, srv.rt)
	for i := 0; i < 2; i++ {
		if err := migrateLegacySideChats(binding); err != nil {
			t.Fatalf("migration %d: %v", i, err)
		}
	}
	migrated, found, err := rt.Sessions.Find("legacy-side")
	if err != nil || !found || migrated.ParentID != parent.ID || migrated.Placement != session.PlacementSide || migrated.Summary != "old question" {
		t.Fatalf("migrated session = %+v, found %v, %v", migrated, found, err)
	}
	history, err := loadChatMessages(rt.Sessions, migrated.ID)
	if err != nil || len(history) != 2 || history[1].Content != "old answer" {
		t.Fatalf("migrated history = %+v, %v", history, err)
	}
	remaining, err := rt.Documents.Read(context.Background(), persistence.Query{Namespace: legacySideChatNamespace})
	if err != nil || len(remaining.Documents) != 0 {
		t.Fatalf("legacy records remain: %+v, %v", remaining.Documents, err)
	}
}

type sideChatNativeForkFixture struct {
	embeddedEngineMetadata
	forkSupported bool
}

func (*sideChatNativeForkFixture) ID() string { return "fixture.side-chat-engine" }

func (fixture *sideChatNativeForkFixture) Status() pluginhost.Status {
	status := fixture.embeddedEngineMetadata.Status()
	status.ID = fixture.ID()
	return status
}

func (fixture *sideChatNativeForkFixture) ProvidedServices() []pluginhost.ServiceDescriptor {
	services := fixture.embeddedEngineMetadata.ProvidedServices()
	services[0].Name = "engine.cursor"
	return services
}

func (fixture *sideChatNativeForkFixture) InvokeService(ctx context.Context, params pluginhost.ServiceInvokeParams) (json.RawMessage, error) {
	if params.Method != "history_fork" {
		return fixture.embeddedEngineMetadata.InvokeService(ctx, params)
	}
	if !fixture.forkSupported {
		return nil, errors.New("native fork unavailable")
	}
	var request pluginprotocol.EngineHistoryForkRequest
	if err := json.Unmarshal(params.Params, &request); err != nil {
		return nil, err
	}
	if request.Ref != "main-native-ref" || !request.EndBoundary || !request.WholeTurn {
		return nil, errors.New("native fork boundary changed")
	}
	return json.Marshal(pluginprotocol.EngineHistoryForkResult{Ref: "isolated-native-ref"})
}

func TestAttachedChatExternalForkAndHandoff(t *testing.T) {
	const engine = "cursor"
	const originalRef = "main-native-ref"
	for _, tt := range []struct {
		name          string
		forkSupported bool
		running       bool
		expectSeed    bool
	}{
		{name: "idle native", forkSupported: true},
		{name: "busy native", forkSupported: true, running: true, expectSeed: true},
		{name: "native fork unavailable", expectSeed: true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			rt := newTestRuntime(t, &fakeClient{})
			factory := stubProtocolEngine{id: engine}
			if err := rt.Engines().Register(factory); err != nil {
				t.Fatal(err)
			}
			parent, err := rt.Sessions.CreateInitialized(session.Session{ID: "parent", CWD: rt.RootDir, EngineID: engine, EngineRef: originalRef,
				Provider: engine, Model: "external-model", PermissionMode: "unconfined"}, []session.HistoryRecord{
				{Role: "user", Content: "main question", EngineTurnID: "native-turn-1"},
				{Role: "assistant", Content: "main reply", EngineTurnID: "native-turn-1", Phase: string(providers.MessagePhaseFinalAnswer)},
				{Role: "meta", Content: turnTerminalHistoryRecord, StopReason: string(TurnStatusCompleted)},
			})
			if err != nil {
				t.Fatal(err)
			}
			out := &lockedBuffer{}
			attachTestModelGeneration(t, rt, config.NewMemoryService("test.side-chat-config", config.Default()),
				&threadDeleteArtifactProvider{}, &threadDeleteServiceConsumer{},
				&sideChatNativeForkFixture{embeddedEngineMetadata: embeddedEngineMetadata{factory: factory}, forkSupported: tt.forkSupported})
			srv := New(rt, out)
			t.Cleanup(srv.Close)
			if tt.running {
				lease := acquireExternalThreadLease(t, rt.Sessions, rt.SessionDir, parent.ID)
				t.Cleanup(func() { _ = lease.Release() })
				if err := appendChatMessages(rt.Sessions, parent.ID, []providers.ChatMessage{
					{Role: "user", Content: "pending prompt", EngineTurnPending: true},
					{Role: "assistant", Content: "provisional answer", Phase: providers.MessagePhaseFinalAnswer},
				}); err != nil {
					t.Fatal(err)
				}
			}
			dispatchPayload(t, srv, "external", MethodThreadFork, ThreadForkParams{ThreadID: parent.ID, Placement: session.PlacementSide, Anchor: "latest_completed"})
			response := waitForResponseByID(t, out, "external")
			if response["error"] != nil {
				t.Fatalf("fork external child: %v", response["error"])
			}
			child := remarshal[ThreadForkResult](t, response["result"]).Thread
			row, found, err := rt.Sessions.Find(child.ID)
			if err != nil || !found || row.Model != parent.Model || row.PermissionMode != parent.PermissionMode || child.InheritedThroughSeq < 2 {
				t.Fatalf("external chat selection or history lost: %+v, %v", row, err)
			}
			if !tt.expectSeed {
				if row.EngineRef != "isolated-native-ref" || row.SeedID != "" {
					t.Fatalf("native fork lost its independent ref: %+v", row)
				}
				return
			}
			seed, found, err := rt.Sessions.LoadContextSeed(row.SeedID)
			if row.EngineRef != "" || err != nil || !found || !strings.Contains(seed.Body, "main reply") || strings.Contains(seed.Body, "pending prompt") {
				t.Fatalf("invalid handoff seed: %+v, row %+v, error %v", seed, row, err)
			}
		})
	}
}
