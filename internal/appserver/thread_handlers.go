package appserver

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/blueberrycongee/wuu/internal/access"
	"github.com/blueberrycongee/wuu/internal/agentcontrol"
	"github.com/blueberrycongee/wuu/internal/agentengine"
	"github.com/blueberrycongee/wuu/internal/agentthread"
	"github.com/blueberrycongee/wuu/internal/approvefor"
	"github.com/blueberrycongee/wuu/internal/config"
	"github.com/blueberrycongee/wuu/internal/execution"
	"github.com/blueberrycongee/wuu/internal/persistence"
	"github.com/blueberrycongee/wuu/internal/pluginhost"
	"github.com/blueberrycongee/wuu/internal/providers"
	"github.com/blueberrycongee/wuu/internal/runtime"
	"github.com/blueberrycongee/wuu/internal/session"
	"github.com/blueberrycongee/wuu/internal/statepath"
	"github.com/blueberrycongee/wuu/internal/subagent"
	"github.com/blueberrycongee/wuu/internal/worktree"
)

// workspaceKindForCWD classifies a thread by where its working directory lives.
// Threads whose cwd sits under <wuuHome>/scratch belong to the scratch
// (no-project) workspace; everything else is treated as a project
// thread. The scratch root mirrors the layout produced by the desktop
// ProjectManager.selectNoProject helper, so threads created from a scratch
// chat round-trip with the correct kind after a desktop restart.
func workspaceKindForCWD(wuuHome, cwd string) WorkspaceKind {
	if wuuHome == "" || cwd == "" {
		return WorkspaceKindProject
	}
	scratchRoot := filepath.Clean(filepath.Join(wuuHome, "scratch"))
	cleanCWD := filepath.Clean(cwd)
	if cleanCWD == scratchRoot {
		return WorkspaceKindScratch
	}
	if strings.HasPrefix(cleanCWD, scratchRoot+string(filepath.Separator)) {
		return WorkspaceKindScratch
	}
	return WorkspaceKindProject
}

func (s *Server) handleThreadStart(req Request) error {
	if s.rt != nil && s.rt.UserBinding().IsUser() {
		return s.writeResponse(req.ID, nil, errors.New("user hosts create conversations through the named-agent session service"))
	}
	binding, stateErr := s.rt.RetainState()
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()

	var params ThreadStartParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if len(params.RetiredProject) != 0 && string(params.RetiredProject) != "null" {
		return s.writeResponse(req.ID, nil, errRetiredSession)
	}
	id := session.NewID()
	persistHistory := !params.Ephemeral
	threadCWD := strings.TrimSpace(params.CWD)
	if threadCWD == "" {
		threadCWD = s.rt.RootDir
	} else {
		canonical, err := canonicalWorkspaceDirectory(threadCWD)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		threadCWD = canonical
	}
	actualWorkspace, workspaceErr := resolvedWorkspaceResource(threadCWD)
	if workspaceErr != nil {
		return s.writeResponse(req.ID, nil, workspaceErr)
	}
	// Keep the trusted local product's engine binding spelling (including
	// symlinked project roots), while policy always sees the physical root.
	// Delegated creation pins that physical root rather than a mutable alias.
	if !s.Principal(s.requestAccessContext(req)).IsOwner() {
		threadCWD = actualWorkspace.ID
	}
	workspaceID := strings.TrimSpace(params.WorkspaceID)
	if workspaceID == "" {
		workspaceID = s.rt.WorkspaceID
	}
	workspace := strings.TrimSpace(params.Workspace)
	switch workspace {
	case "", "shared":
		if strings.TrimSpace(params.BaseRevision) != "" {
			return s.writeResponse(req.ID, nil, errors.New(`base_revision requires workspace "worktree"`))
		}
	case "worktree":
		// Only a persisted, non-handoff session records the binding that later
		// turns, listing, and deletion use to find and reclaim the checkout.
		if params.Ephemeral {
			return s.writeResponse(req.ID, nil, errors.New("an ephemeral thread cannot own a worktree"))
		}
		if params.Handoff != nil {
			return s.writeResponse(req.ID, nil, errors.New("a handoff thread starts in the shared workspace"))
		}
	default:
		return s.writeResponse(req.ID, nil, fmt.Errorf("unsupported workspace %q", params.Workspace))
	}
	// Engine selection is a thread-creation decision; threads never silently
	// switch engines afterwards. The registry is the source of truth: the
	// built-in wuu engine plus any external engines this build hosts.
	// Empty request means the settings default engine.
	engineID := agentengine.NormalizeEngineID(params.Engine)
	if strings.TrimSpace(params.Engine) == "" {
		engineID = agentengine.NormalizeEngineID(string(s.rt.DefaultEngine()))
	}
	descriptorContext, cancelDescriptor := context.WithTimeout(s.requestAccessContext(req), 5*time.Second)
	descriptor, descriptorErr := s.engineDescriptorForState(descriptorContext, binding, engineID)
	cancelDescriptor()
	if descriptorErr != nil {
		return s.writeResponse(req.ID, nil, fmt.Errorf("%w: %q is unavailable: %v", agentengine.ErrUnknownEngine, engineID, descriptorErr))
	}
	hostLoop := slices.Contains(descriptor.Capabilities, "host-managed-continuation")

	selection := s.currentSessionRuntimeSelection()
	selection.Speed = strings.TrimSpace(params.Speed)
	selection.ModelOptions = params.ModelOptions
	if len(params.ModelOptions) > 0 && !slices.Contains(descriptor.Capabilities, "model-options") {
		return s.writeResponse(req.ID, nil, errors.New("selected engine does not expose additional model options"))
	}

	if err := validateSpeed(selection.Speed); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if !hostLoop {
		// Protocol engines do not share Wuu's provider catalog or effort
		// surface. Empty model/effort means the agent's native default, not
		// the current Wuu conversation's selection.
		selection.Provider = string(engineID)
		selection.Model = ""
		selection.Variant = ""
		selection.Effort = ""
	}
	if model := strings.TrimSpace(params.Model); model != "" {
		selection.Model = model
	}
	if effort := strings.TrimSpace(params.Effort); effort != "" {
		selection.Effort = effort
		if hostLoop {
			// The desktop mirrors one level choice into both columns before
			// the first send, and the runtime update path stores the level
			// in the variant column (see handleThreadModelSelection). Keep
			// that mirror here; clearing variant would make every UI that
			// prefers model_variant read the brand-new thread as "Default"
			// even though the explicit effort was stored and will run.
			selection.Variant = effort
		} else {
			// External engines own the effort field exclusively; their
			// display and execution read the effort column first.
			selection.Variant = ""
		}
	}
	if provider := strings.TrimSpace(params.Provider); provider != "" {
		selection.Provider = provider
	}
	if mode := strings.TrimSpace(params.PermissionMode); mode != "" {
		selection.PermissionMode = config.NormalizePermissionMode(mode)
	} else if slices.Contains(descriptor.Capabilities, "default-permission-unconfined") {
		// Native CLI adapters initially run without interactive approval friction.
		// The persisted generic mode is later mapped to each engine's native
		// full-access setting and remains visible in the composer.
		selection.PermissionMode = config.PermissionModeUnconfined
	}
	if params.ApproveForMe != nil {
		selection.ApproveForMe = *params.ApproveForMe
	}
	// Review is owned by the built-in engine and never expands permission mode.
	selection.ApproveForMe = selection.ApproveForMe && hostLoop && approvefor.EnabledForMode(selection.PermissionMode)
	if _, err := s.requireRequestAccess(req, MethodThreadStart, executionEffects(selection.Provider, selection.Model, selection.PermissionMode, string(engineID)), actualWorkspace); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	// Compound handoff/worktree creation has its own admission semantics;
	// it is not advertised as a generic delegated create operation.
	if !s.Principal(s.requestAccessContext(req)).IsOwner() && (params.Handoff != nil || workspace == "worktree") {
		return s.writeResponse(req.ID, nil, &access.Denied{Action: MethodThreadStart, Reason: "delegated-create-variant-unsupported"})
	}

	if params.Handoff != nil {
		th, err := s.startHandoffThread(binding, selection, params)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		th.mu.Lock()
		thread := th.snapshotLocked()
		th.mu.Unlock()
		if err := s.writeResponse(req.ID, ThreadStartResult{Thread: thread}, nil); err != nil {
			return err
		}
		if err := s.notifyThreadStarted(binding, thread); err != nil {
			return err
		}
		s.pruneCachedThreads(thread.ID)
		return nil
	}
	workspaceKind := workspaceKindForCWD(s.rt.WuuHome, threadCWD)
	threadSource := ""
	var threadWorktree session.WorktreeInfo
	// Non-nil until the thread is registered; a failed start leaves neither a
	// session nor a checkout behind.
	var abandonWorktree func()
	if workspace == "worktree" {
		manager, err := s.worktreeManager(threadCWD)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		created, err := manager.OpenOrCreate(worktree.OpenOrCreateOptions{
			SessionID:    id,
			WorkerID:     "thread",
			BaseRevision: strings.TrimSpace(params.BaseRevision),
		})
		if err != nil {
			return s.writeResponse(req.ID, nil, fmt.Errorf("worktree create: %w", err))
		}
		abandonWorktree = func() {
			_, _ = binding.Sessions.Delete(id)
			_ = manager.Cleanup(created)
		}
		defer func() {
			if abandonWorktree != nil {
				abandonWorktree()
			}
		}()
		threadWorktree = session.WorktreeInfo{Path: created.Path, BaseHEAD: created.HEAD, BaseRepo: threadCWD}
		threadCWD = created.Path
	}
	if _, err := s.requireRequestAccess(req, MethodThreadStart, nil); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if !params.Ephemeral {
		if threadWorktree.Path != "" {
			if _, err := binding.Sessions.CreateWithWorktree(id, threadCWD, session.ForkMetadata{}, threadWorktree); err != nil {
				return s.writeResponse(req.ID, nil, err)
			}
		} else if _, err := binding.Sessions.CreateWithMetadata(id, threadCWD); err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		if err := binding.Sessions.WritePluginGenerationSnapshot(id, s.rt.PluginGenerationSnapshot()); err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		if _, err := binding.Sessions.SetEngine(id, string(engineID)); err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		if _, err := binding.Sessions.SetRuntimeSelection(id, selection); err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		// Bind project threads to the active workspace's stable id so their
		// state and listing survive the project moving. Scratch threads carry
		// no project id.
		if wsID := strings.TrimSpace(workspaceID); wsID != "" {
			if _, err := binding.Sessions.SetWorkspaceID(id, wsID); err != nil {
				return s.writeResponse(req.ID, nil, err)
			}
		}
	} else {
		id = "ephemeral-" + id
	}
	if err := s.rt.PinExecutionEnvironment(id, ""); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	history := make([]providers.ChatMessage, 0, 1)
	if prompt := strings.TrimSpace(binding.SystemPrompt); prompt != "" {
		history = append(history, providers.ChatMessage{Role: "system", Content: prompt})
	}
	th := newThreadState(id, history, s.rt.ProviderName, s.rt.Model, threadCWD, persistHistory, time.Now().UTC())
	th.state = binding.Retain()
	th.EngineID = string(engineID)
	th.Source = threadSource
	applyThreadRuntimeSelection(th, selection)
	th.WorkspaceID = workspaceID
	th.WorkspaceKind = workspaceKind
	th.Ephemeral = params.Ephemeral
	th.WorktreePath = threadWorktree.Path
	th.WorktreeBaseHEAD = threadWorktree.BaseHEAD
	th.WorktreeBaseRepo = threadWorktree.BaseRepo

	s.mu.Lock()
	s.threads[id] = th
	s.mu.Unlock()
	abandonWorktree = nil
	s.startThreadPrewarm(th)

	th.mu.Lock()
	thread := th.snapshotLocked()
	th.mu.Unlock()
	if err := s.writeResponse(req.ID, ThreadStartResult{Thread: thread}, nil); err != nil {
		return err
	}
	if err := s.notifyThreadStarted(binding, thread); err != nil {
		return err
	}
	s.pruneCachedThreads(thread.ID)
	return nil
}

func (s *Server) startHandoffThread(binding *runtime.State, selection session.RuntimeSelection, params ThreadStartParams) (*threadState, error) {
	if params.Handoff == nil {
		return nil, errors.New("handoff params are required")
	}
	if params.Ephemeral {
		return nil, errors.New("handoff cannot create an ephemeral session")
	}
	parentID := strings.TrimSpace(params.Handoff.ParentSessionID)
	if parentID == "" {
		return nil, errors.New("handoff requires a source session")
	}
	if strings.TrimSpace(selection.Provider) == "" || strings.TrimSpace(selection.Model) == "" {
		return nil, errors.New("handoff requires provider and model")
	}
	createParams := pluginhost.SessionCreateParams{
		RequestID:       strings.TrimSpace(params.Handoff.RequestID),
		Visibility:      pluginhost.SessionVisibilityUser,
		ParentSessionID: parentID,
		ContextSource:   pluginhost.SessionContextSourceSeed,
		Workspace:       "shared",
		WorkspaceID:     strings.TrimSpace(params.WorkspaceID),
		Provider:        selection.Provider,
		Model:           selection.Model,
		Variant:         selection.Variant,
		Effort:          selection.Effort,
		Speed:           selection.Speed,
		PermissionMode:  selection.PermissionMode,
		Seed: &pluginhost.SessionContextSeed{
			Version: session.ContextSeedVersionV1,
			Source:  pluginhost.SessionHistorySnapshot{SessionID: parentID},
			Provenance: pluginhost.SessionSeedProvenance{
				Producer:    "desktop:handoff",
				SourceModel: strings.TrimSpace(s.rt.Model),
			},
		},
		Launch: &pluginhost.SessionLaunchParams{
			Revision: params.Handoff.Revision,
			Kind:     session.SessionLaunchKindHandoff,
			Intent:   strings.TrimSpace(params.Handoff.Intent),
			Prompt:   strings.TrimSpace(params.Handoff.Intent),
		},
	}
	result, err := s.createPluginSession(runtime.WithInvocationState(context.Background(), binding), "handoff", createParams)
	if err != nil {
		return nil, err
	}
	if th := s.thread(result.SessionID); th != nil {
		s.startThreadPrewarm(th)
		return th, nil
	}
	return nil, fmt.Errorf("handoff session %q was not loaded", result.SessionID)
}

const threadPrewarmTimeout = 30 * time.Second

// startThreadPrewarm moves provider auth and transport setup into the gap
// between opening a blank thread and sending its first message. It deliberately
// avoids constructing the thread runtime; that would start tool/worker
// lifecycle state just to warm a connection. A failed transport prewarm leaves
// a short-lived fallback result for the normal request path.
func (s *Server) startThreadPrewarm(th *threadState) {
	if s == nil || th == nil {
		return
	}
	s.startBackgroundWithState(th.state, func(binding *runtime.State) {
		ctx, cancel := context.WithTimeout(context.Background(), threadPrewarmTimeout)
		defer cancel()
		th.mu.Lock()
		selection := runtime.ThreadModelSelection{
			Provider:       th.ModelProvider,
			Model:          th.Model,
			Variant:        th.ModelVariant,
			Effort:         th.ModelEffort,
			Speed:          th.Speed,
			PermissionMode: th.PermissionMode,
		}
		engineID := agentengine.NormalizeEngineID(th.EngineID)
		threadID := th.ID
		th.mu.Unlock()
		if err := s.rt.PrewarmThreadProvider(ctx, threadID, engineID, selection); err != nil && !errors.Is(err, context.Canceled) {
			providers.DebugLogf("thread provider prewarm %q: %v", th.ID, err)
		}
	})
}

func (s *Server) retainThreadResume(req Request) (*runtime.State, Request, ThreadResumeParams, error) {
	var params ThreadResumeParams
	if err := decodeParams(req.Params, &params); err != nil {
		return nil, req, params, err
	}
	id := strings.TrimSpace(params.SessionID)
	var err error
	if id == "" {
		current, stateErr := s.rt.RetainState()
		if stateErr != nil {
			return nil, req, params, stateErr
		}
		id, err = s.mostRecentVisibleThreadID(current)
		_ = current.Close()
		if err != nil {
			return nil, req, params, err
		}
		if id == "" {
			return nil, req, params, errors.New("no sessions found")
		}
	}
	if _, err := s.requireRequestAccess(req, MethodThreadResume, nil, access.Resource{Kind: "session", ID: id}); err != nil {
		return nil, req, params, err
	}
	// Reads follow an accepted execution's captured authority until it settles.
	// A plugin publication must not turn reopening its local owner into a new
	// admission against the replacement generation.
	req.timing = req.timing.forThread(id)
	phaseStarted := req.timing.now()
	binding, _, stateErr := s.retainUserThreadExecutionState(id, true)
	req.timing.span("resume_state", phaseStarted)
	if stateErr != nil {
		return nil, req, params, stateErr
	}
	params.SessionID = id
	return binding, req, params, nil
}

func (s *Server) handleThreadResume(req Request) error {
	binding, req, params, err := s.retainThreadResume(req)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	defer binding.Close()
	return s.handleThreadResumeForState(binding, req, params)
}

func (s *Server) handleThreadResumeForState(binding *runtime.State, req Request, params ThreadResumeParams) error {
	id := params.SessionID
	var err error
	var phaseStarted time.Time
	if th := s.threadForState(binding, id); th != nil {
		phaseStarted = req.timing.now()
		th.mu.Lock()
		restorePluginToolLabels(binding.Host, th.Turns)
		thread := th.snapshotTurnsLocked(nil)
		th.mu.Unlock()
		req.timing.span("resume_cached_snapshot", phaseStarted)
		phaseStarted = req.timing.now()
		thread, err = s.threadWithChildAgents(binding, thread)
		req.timing.span("resume_children_and_worktree", phaseStarted)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		return s.writeThreadResumeResult(binding, req, thread, params, th)
	}
	phaseStarted = req.timing.now()
	req.timing.mark("resume_persisted_load_begin")
	th, err := s.loadPersistedThreadState(binding, id, time.Now().UTC())
	req.timing.span("resume_persisted_load", phaseStarted)
	if err != nil {
		if !errors.Is(err, session.ErrSessionNotFound) {
			return s.writeResponse(req.ID, nil, err)
		}
		thread, ok, agentErr := s.agentSessionThread(binding, id)
		if agentErr != nil {
			return s.writeResponse(req.ID, nil, agentErr)
		}
		if !ok {
			return s.writeResponse(req.ID, nil, session.ErrSessionNotFound)
		}
		if params.ConversationHistory {
			thread = conversationSnapshot(thread)
		} else if params.HistoryPage {
			thread = pageThreadSnapshot(thread)
		}
		return s.writeThreadResumeResult(binding, req, thread, params, nil)
	}
	// An execution can become locally owned after the read capture. Serve the
	// read-only snapshot rather than replacing that owner or reporting a lease
	// conflict. Execution and mutation entry points still require admission.
	loaded, err := s.addLoadedThread(th)
	if err != nil && !errors.Is(err, errThreadExecutionBusy) {
		return s.writeResponse(req.ID, nil, err)
	}
	if err == nil {
		th = loaded
	}
	th.mu.Lock()
	thread := th.snapshotTurnsLocked(nil)
	th.mu.Unlock()
	phaseStarted = req.timing.now()
	thread, err = s.threadWithChildAgents(binding, thread)
	req.timing.span("resume_children_and_worktree", phaseStarted)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	return s.writeThreadResumeResult(binding, req, thread, params, th)
}

func (s *Server) writeThreadResumeResult(binding *runtime.State, req Request, thread Thread, params ThreadResumeParams, source *threadState) error {
	responseOnly := params.ResponseOnly || params.HistoryPage || params.ConversationHistory
	phaseStarted := req.timing.now()
	thread = s.threadWithPersistedMetadata(binding, thread)
	if thread.ParentID == "" && !thread.Ephemeral {
		rows, err := binding.Sessions.List(0)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		byParent, err := s.sideChatSummaries(binding, rows, func(id string) bool { return id == thread.ID })
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		attachSideChatSummaries(&thread, byParent)
	}
	held, err := s.loadHeldUserTurns(binding, thread.ID)
	req.timing.span("resume_metadata_and_held", phaseStarted)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if th := s.threadForState(binding, thread.ID); th != nil {
		s.startThreadPrewarm(th)
	}
	phaseStarted = req.timing.now()
	heldMessages := s.heldUserMessageSnapshot(thread.ID, held, req.timing)
	pendingMessages := s.pendingUserMessageSummaries(thread.ID, req.timing)
	req.timing.span("resume_pending_summaries", phaseStarted)
	criticalTiming := req.timing.buffered()
	responseErr := func() error {
		th := s.threadForState(binding, thread.ID)
		if th == nil {
			// Concurrent cache eviction or another execution owner must not
			// erase the read-only history captured by this admitted read.
			th = source
		}
		if th != nil {
			// Provider metadata can wait while Stop or stream events advance the
			// conversation. Project its history only at the response boundary,
			// then order that response before the next stream notification.
			started := req.timing.now()
			th.streamMu.Lock()
			defer th.streamMu.Unlock()
			criticalTiming.span("resume_response_stream_mutex_wait", started)
			started = req.timing.now()
			th.mu.Lock()
			criticalTiming.span("resume_response_thread_mutex_wait", started)
			started = req.timing.now()
			fresh := th.threadResumeSnapshotLocked(params)
			th.mu.Unlock()
			fresh.ChildAgents = thread.ChildAgents
			fresh.SideChats = thread.SideChats
			fresh.Placement, fresh.ParentID = thread.Placement, thread.ParentID
			fresh.Worktree = thread.Worktree
			fresh.Pinned, fresh.FolderID, fresh.WorkspaceID = thread.Pinned, thread.FolderID, thread.WorkspaceID
			if thread.TitleRevision >= fresh.TitleRevision {
				fresh.Title, fresh.TitleRevision, fresh.Preview = thread.Title, thread.TitleRevision, thread.Preview
			}
			thread = fresh
			criticalTiming.span("resume_response_snapshot", started)
		}
		result := ThreadResumeResult{
			Thread: thread, HeldUserMessages: heldMessages, PendingUserMessages: pendingMessages,
		}
		if err := s.writeResponse(req.ID, result, nil); err != nil {
			return err
		}
		if !responseOnly {
			return s.writeNotification(NotificationThreadResumed, ThreadResumedNotification{
				Thread: thread, HeldUserMessages: heldMessages, PendingUserMessages: pendingMessages,
			})
		}
		return nil
	}()
	criticalTiming.flush()
	if responseErr != nil {
		return responseErr
	}
	if s.threadForState(binding, thread.ID) != nil {
		phaseStarted = req.timing.now()
		req.timing.mark("resume_restore_begin")
		s.restorePendingProcessCompletionsOnThreadResume(binding, thread.ID)
		req.timing.span("resume_restore", phaseStarted)
	}
	// Detach old cache entries before the next request, but do not make queued
	// input wait for their subscription/provider cleanup after resume replied.
	// The server owns these captured resources until cleanup joins on shutdown.
	phaseStarted = req.timing.now()
	cleanup := s.evictCachedThreads(thread.ID)
	req.timing.span("resume_cache_detach", phaseStarted)
	if cleanup != nil {
		join := cleanup
		if req.timing != nil {
			join = func() {
				started := req.timing.now()
				req.timing.mark("resume_cleanup_begin")
				cleanup()
				req.timing.span("resume_cleanup", started)
			}
		}
		if !s.startBackground(join) {
			join()
		}
	}
	return nil
}

func (s *Server) ensureThreadLoaded(binding *runtime.State, id string) (*threadState, error) {
	if s == nil || s.closed.Load() {
		return nil, errServerClosed
	}
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, errors.New("thread_id is required")
	}
	if th := s.threadForState(binding, id); th != nil {
		return th, nil
	}
	th, err := s.loadPersistedThreadState(binding, id, time.Now().UTC())
	if err != nil {
		return nil, err
	}
	th, err = s.addLoadedThread(th)
	if err != nil {
		return nil, err
	}
	s.pruneCachedThreads(id)
	return th, nil
}

func (s *Server) addLoadedThread(th *threadState) (*threadState, error) {
	if s == nil || th == nil {
		return nil, errServerClosed
	}
	s.mu.Lock()
	if s.closed.Load() {
		s.mu.Unlock()
		return nil, errServerClosed
	}
	existing := s.threads[th.ID]
	if existing != nil && existing.state.Sessions == th.state.Sessions {
		s.mu.Unlock()
		return existing, nil
	}
	if existing != nil && (s.activeExecutionRunID(th.ID) != "" || !cachedThreadStillIdle(existing)) {
		s.mu.Unlock()
		return nil, threadExecutionBusyError(th.ID)
	}
	th.state = th.state.Retain()
	s.threads[th.ID] = th
	s.mu.Unlock()
	if existing != nil {
		s.releaseThreadRuntime(existing)
		_ = existing.state.Close()
	}
	return th, nil
}

func (s *Server) loadPersistedThreadState(binding *runtime.State, id string, now time.Time) (*threadState, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, errors.New("thread_id is required")
	}
	loaded, err := s.loadPersistedThreadSnapshot(binding, id)
	if err != nil {
		return nil, err
	}
	threadCWD := firstNonEmpty(loaded.metadata.CWD, s.rt.RootDir)
	// The persisted display projection below owns turns; do not build and
	// discard a second projection from the provider history first.
	th := newThreadState(id, nil, s.rt.ProviderName, s.rt.Model, threadCWD, true, now)
	th.state = binding
	th.History = cloneHistory(loaded.history)
	th.historyHeadSeq = loaded.baselineSeq
	th.Turns = turnsFromPersistedHistory(id, loaded.displayHistory, now, s.participantResolver(binding))
	restorePluginToolLabels(binding.Host, th.Turns)
	th.Turns = applyTokenUsageMetasToTurns(th.Turns, loaded.tokenMetas)
	th.WorkspaceKind = workspaceKindForCWD(s.rt.WuuHome, threadCWD)
	applySessionMetadata(th, loaded.metadata)
	th.SessionControl, err = s.readThreadSessionControl(binding, id)
	if err != nil {
		return nil, err
	}
	return th, nil
}

type persistedThreadSnapshot struct {
	metadata           session.Session
	workspaceRelocated bool
	history            []providers.ChatMessage
	repairedHistory    []providers.ChatMessage
	repairNeeded       bool
	baselineSeq        int
	displayHistory     []persistedMessage
	rawHistory         []persistedMessage
	tokenMetas         []persistedMessage
	pluginGeneration   session.PluginGenerationSnapshot
}

// loadPersistedThreadSnapshot is deliberately read-only. Loading or resuming a
// thread may race with the app-server that currently owns its execution lease,
// so even a deterministic history repair must not be written back here. The
// lease admission paths persist repairNeeded under exclusive ownership.
func (s *Server) loadPersistedThreadSnapshot(binding *runtime.State, id string) (persistedThreadSnapshot, error) {
	return s.loadPersistedThreadSnapshotWithStore(binding, binding.Sessions, id)
}

func (s *Server) loadPersistedThreadSnapshotWithStore(binding *runtime.State, store *session.Store, id string) (persistedThreadSnapshot, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return persistedThreadSnapshot{}, errors.New("thread_id is required")
	}
	metadata, ok, err := store.Find(id)
	if err != nil {
		return persistedThreadSnapshot{}, err
	}
	if !ok {
		return persistedThreadSnapshot{}, session.ErrSessionNotFound
	}
	pluginGeneration, _, err := store.ReadPluginGenerationSnapshot(id)
	if err != nil {
		return persistedThreadSnapshot{}, err
	}
	providerRecords, historyHeadSeq, err := loadProviderPersistedMessages(store, id, true)
	if err != nil {
		return persistedThreadSnapshot{}, err
	}
	providerHistory := make([]persistedMessage, 0, len(providerRecords))
	for _, rec := range providerRecords {
		if strings.EqualFold(strings.TrimSpace(rec.Role), "meta") {
			continue
		}
		providerHistory = append(providerHistory, rec)
	}
	history := chatMessagesFromPersistedMessages(providerHistory)
	repaired, err := providers.RepairAndValidateToolCallHistory(history)
	if err != nil {
		return persistedThreadSnapshot{}, err
	}
	displayHistory, err := loadPersistedMessages(store, id, true)
	if err != nil {
		return persistedThreadSnapshot{}, err
	}
	rawHistory := append([]persistedMessage(nil), displayHistory...)
	// Display and usage belong to the complete active transcript. Provider
	// checkpoints can release process records and images from model context;
	// they must not remove them from the conversation restored by the client.
	tokenMetas := make([]persistedMessage, 0)
	for _, rec := range rawHistory {
		if strings.EqualFold(strings.TrimSpace(rec.Role), "meta") {
			tokenMetas = append(tokenMetas, rec)
		}
	}
	relocated := relocatedSessionMetadata(metadata, s.registeredWorkspaces())
	loaded := persistedThreadSnapshot{
		metadata:           relocated,
		workspaceRelocated: relocated.CWD != metadata.CWD || relocated.WorktreeBaseRepo != metadata.WorktreeBaseRepo,
		repairedHistory:    repaired,
		repairNeeded:       !reflect.DeepEqual(repaired, history),
		baselineSeq:        historyHeadSeq,
		displayHistory:     displayHistory,
		rawHistory:         rawHistory,
		tokenMetas:         tokenMetas,
		pluginGeneration:   pluginGeneration,
	}
	systemPrompt := binding.SystemPrompt
	// Keep the captured configuration with its authority without rewriting
	// conversation data during this read-only load.
	loaded.history = replaceBaseSystemPrompt(repaired, sessionSystemPrompt(systemPrompt, metadata.Instructions))
	return loaded, nil
}

type forkSourceThread struct {
	admitted       *runtime.ThreadRuntime
	liveHistory    bool
	history        []providers.ChatMessage
	displayHistory []providers.ChatMessage
	rawHistory     []persistedMessage
	modelProvider  string
	model          string
	modelVariant   string
	modelEffort    string
	speed          string
	modelOptions   map[string]string
	permissionMode string
	approveForMe   bool
	cwd            string
	engineRef      string
	thread         Thread
}

func (s *Server) handleThreadFork(ctx context.Context, req Request) error {
	if s.rt != nil && s.rt.UserBinding().IsUser() {
		return s.writeResponse(req.ID, nil, errors.New("user hosts fork execution through the named-agent session service"))
	}
	binding, stateErr := s.rt.RetainState()
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	return s.handleThreadForkForState(binding, ctx, req)
}

func (s *Server) handleThreadForkForState(binding *runtime.State, ctx context.Context, req Request) error {
	if s.rt != nil && s.rt.UserBinding().IsUser() {
		return s.writeResponse(req.ID, nil, errors.New("user hosts fork execution through the named-agent session service"))
	}

	var params ThreadForkParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	sourceID := strings.TrimSpace(params.ThreadID)
	if sourceID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	mode := strings.TrimSpace(params.Mode)
	if mode == "" {
		mode = "local"
	}
	if mode != "local" && mode != "worktree" {
		return s.writeResponse(req.ID, nil, fmt.Errorf("unsupported fork mode %q", mode))
	}

	side := params.Placement == session.PlacementSide
	if params.Placement != "" && !side {
		return s.writeResponse(req.ID, nil, fmt.Errorf("unsupported placement %q", params.Placement))
	}
	if params.Anchor != "" && (params.Anchor != "latest_completed" || !side) {
		return s.writeResponse(req.ID, nil, fmt.Errorf("unsupported fork anchor %q", params.Anchor))
	}
	if side && (mode != "local" || params.Anchor != "latest_completed" || params.TurnID != "" || params.ItemID != "" || params.Target != nil) {
		return s.writeResponse(req.ID, nil, errors.New("side chats require a local fork at the latest completed turn"))
	}

	// Native history and its Wuu projection must come from the same idle
	// session revision. This lease also fences edits/turns on other connections.
	metadata, found, err := binding.Sessions.Find(sourceID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if side {
		if !found || metadata.Placement != "" || metadata.ArchivedAt != nil || metadata.Visibility == pluginhost.SessionVisibilityPlugin {
			return s.writeResponse(req.ID, nil, errors.New("side chats require an active main conversation"))
		}
		lease, err := s.acquireThreadLifecycleWriteLease(sourceID)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		defer releaseThreadLifecycleWriteLease(sourceID, lease)
	}
	canonicalHistory := false
	nativeIdle := true
	if found {
		descriptor, descriptorErr := s.engineDescriptorForState(ctx, binding, agentengine.NormalizeEngineID(metadata.EngineID))
		if descriptorErr != nil {
			return s.writeResponse(req.ID, nil, descriptorErr)
		}
		canonicalHistory = slices.Contains(descriptor.Capabilities, "canonical-history")
	}
	if found && (side || !canonicalHistory) {
		lease, err := s.tryAcquireThreadMutationLease(binding, sourceID)
		if err != nil && (!side || !errors.Is(err, errThreadExecutionBusy)) {
			return s.writeResponse(req.ID, nil, fmt.Errorf("wait for the native turn to finish before forking: %w", err))
		}
		nativeIdle = lease != nil
		defer releaseThreadMutationLease(sourceID, lease)
		metadata, _, err = binding.Sessions.Find(sourceID)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
	}
	now := time.Now().UTC()
	source, err := s.loadForkSourceThread(binding, sourceID, now)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if side && (source.thread.ReadOnly || source.thread.Ephemeral || source.thread.ParentID != "") {
		return s.writeResponse(req.ID, nil, errors.New("side chats require a writable main conversation"))
	}
	target := ThreadItem{}
	if params.Target != nil {
		target.Seq = params.Target.Seq
		target.Type = params.Target.Type
		target.SourceID = strings.TrimSpace(params.Target.SourceID)
	}
	// The provider checkpoint is only the active model context. Fork from the
	// active transcript first so earlier conversation is not silently lost.
	var history []providers.ChatMessage
	var display []forkDisplayRecord
	resolvedDisplay := false
	err = errForkTargetNotFound
	turnBoundary, endBoundary := false, false
	persistedClassify := func(rec persistedMessage) (string, bool) { return rec.Role, rec.Steered }
	chatClassify := func(msg providers.ChatMessage) (string, bool) { return msg.Role, msg.Steered }
	var sourceCutoff int
	if side {
		history, display, params.TurnID, sourceCutoff, err = latestCompletedSideChatHistory(source, nativeIdle)
		resolvedDisplay = true
		turnBoundary = true
		endBoundary = !source.liveHistory && sourceCutoff == maxHistorySeq(chatMessagesFromPersistedMessages(source.rawHistory))
	} else if len(source.rawHistory) > 0 {
		var prefix []persistedMessage
		prefix, err = forkPersistedPrefixAtTarget(source.rawHistory, source.thread.ID, source.thread.Turns, params.TurnID, params.ItemID, target)
		if err == nil {
			history = cloneForkHistory(chatMessagesFromPersistedMessages(prefix))
			display = forkDisplayRecords(prefix, history)
			resolvedDisplay = true
			turnBoundary, endBoundary = forkBoundaryAfter(source.rawHistory[len(prefix):], persistedClassify)
		}
	}
	if errors.Is(err, errForkTargetNotFound) && len(source.displayHistory) > 0 {
		history, err = forkHistoryAtTargetWithIdentity(source.displayHistory, source.thread.ID, source.thread.Turns, params.TurnID, params.ItemID, target)
		if err == nil {
			turnBoundary, endBoundary = forkBoundaryAfter(source.displayHistory[len(history):], chatClassify)
		}
	}
	if errors.Is(err, errForkTargetNotFound) {
		history, err = forkHistoryAtTargetWithIdentity(source.history, source.thread.ID, source.thread.Turns, params.TurnID, params.ItemID, target)
		if err == nil {
			turnBoundary, endBoundary = forkBoundaryAfter(source.history[len(history):], chatClassify)
		}
	}
	if errors.Is(err, errForkTargetNotFound) && source.liveHistory {
		if liveTurn, ok := turnByID(source.thread.Turns, strings.TrimSpace(params.TurnID)); ok {
			base := source.history
			var baseDisplay []forkDisplayRecord
			baseResolved := len(source.rawHistory) == 0
			if len(source.rawHistory) > 0 {
				// Streaming tools may already have been archived. Materialize
				// the live turn only after its admitted prompt, not after those
				// tools, otherwise their call/result pairs would be duplicated.
				for _, item := range liveTurn.Items {
					if item.Type != ThreadItemUserMessage {
						continue
					}
					if prefix, prefixErr := forkPersistedPrefixAtTarget(source.rawHistory, source.thread.ID, source.thread.Turns, liveTurn.ID, item.ID, item); prefixErr == nil {
						base = cloneForkHistory(chatMessagesFromPersistedMessages(prefix))
						baseDisplay = forkDisplayRecords(prefix, base)
						baseResolved = true
					}
					break
				}
			}
			var liveDisplay []forkDisplayRecord
			history, liveDisplay, err = forkLiveAnswerHistoryWithDisplay(base, liveTurn, params.ItemID, source.rawHistory, !canonicalHistory)
			if err == nil {
				display = append(baseDisplay, liveDisplay...)
				resolvedDisplay = baseResolved
			}
		}
	}
	if !side && err == nil && len(source.rawHistory) == 0 && !canonicalHistory {
		cutoffReached := false
		for _, turn := range source.thread.Turns {
			for _, item := range turn.Items {
				if item.Type == ThreadItemToolCall {
					err = errors.New("cannot verify external tool item provenance for this fork")
					break
				}
				if params.ItemID != "" && item.ID == params.ItemID && (params.TurnID == "" || turn.ID == params.TurnID) {
					cutoffReached = true
					break
				}
			}
			if err != nil || cutoffReached || (params.ItemID == "" && params.TurnID != "" && turn.ID == params.TurnID) {
				break
			}
		}
	}
	if err == nil && !resolvedDisplay {
		for _, rec := range source.rawHistory {
			if rec.Role == "meta" && rec.Content == externalArtifactHistoryRecord {
				err = errors.New("cannot determine artifact history for this fork target")
				break
			}
		}
	}
	if err != nil {
		if errors.Is(err, errForkTargetNotFound) && !canonicalHistory {
			err = fmt.Errorf("%s cannot verify this item as a native history cutoff; choose a completed turn's final reply", source.thread.EngineID)
		}
		return s.writeResponse(req.ID, nil, err)
	}

	id := session.NewID()
	fork := session.ForkMetadata{
		ForkedFromID:     source.thread.ID,
		ForkedFromTurnID: strings.TrimSpace(params.TurnID),
		ForkedFromItemID: strings.TrimSpace(params.ItemID),
	}
	forkCWD := source.cwd
	var createdWorktree *worktree.Worktree
	var forkWorktree session.WorktreeInfo
	if mode == "worktree" {
		manager, mgrErr := s.worktreeManager(source.cwd)
		if mgrErr != nil {
			return s.writeResponse(req.ID, nil, mgrErr)
		}
		createdWorktree, err = manager.Create(id, "fork", "")
		if err != nil {
			return s.writeResponse(req.ID, nil, fmt.Errorf("worktree create: %w", err))
		}
		forkCWD = createdWorktree.Path
		forkWorktree = session.WorktreeInfo{
			Path:     createdWorktree.Path,
			BaseHEAD: createdWorktree.HEAD,
			BaseRepo: firstNonEmpty(worktreeBaseRepo(source.thread.Worktree), source.cwd),
		}
	}
	cleanupWorktree := func() {
		if createdWorktree == nil {
			return
		}
		if manager, mgrErr := s.worktreeManager(source.cwd); mgrErr == nil {
			_ = manager.Cleanup(createdWorktree)
		}
	}

	var nativeRef string
	var seed session.ContextSeed
	if !side || (sourceCutoff > 0 && !canonicalHistory && nativeIdle && !source.liveHistory) {
		nativeRef, err = s.forkNativeHistory(ctx, binding, source.thread.EngineID, firstNonEmpty(metadata.EngineRef, source.engineRef), forkCWD, history, nil, agentengine.HistoryForkBoundary{WholeTurn: params.ItemID == "", TurnBoundary: turnBoundary, EndBoundary: endBoundary})
	}
	if side && !canonicalHistory && sourceCutoff > 0 && nativeRef == "" && ctx.Err() == nil {
		seed = sideChatContextSeed(sourceID, sourceCutoff, history)
		err = nil
	}
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		cleanupWorktree()
		return s.writeResponse(req.ID, nil, err)
	}
	if nativeRef != "" || side {
		for i := range history {
			// Native verification proved every copied turn is terminal.
			history[i].EngineTurnPending = false
		}
	}
	stateDir, err := s.workspaceStateDir()
	if err != nil {
		cleanupWorktree()
		return s.writeResponse(req.ID, nil, err)
	}
	if err := s.rt.PinExecutionEnvironment(id, source.thread.ID); err != nil {
		cleanupWorktree()
		return s.writeResponse(req.ID, nil, err)
	}
	artifactServices, err := binding.Services()
	if err != nil {
		cleanupWorktree()
		return s.writeResponse(req.ID, nil, err)
	}
	if err := s.preserveForkArtifactsWithDisplay(artifactServices, stateDir, source.thread.ID, id, history, display); err != nil {
		cleanupWorktree()
		return s.writeResponse(req.ID, nil, rollbackCreatedArtifacts(artifactServices.Artifacts, id, err))
	}
	// Publish the binding and copied transcript together. A native fork can be
	// orphaned if this commit fails, but an empty/misbound Wuu child cannot escape.
	initial := session.Session{
		ID: id, CWD: forkCWD, CreatedAt: now, UpdatedAt: now,
		EngineID: source.thread.EngineID, EngineRef: nativeRef,
		ForkedFromID: fork.ForkedFromID, ForkedFromTurnID: fork.ForkedFromTurnID, ForkedFromItemID: fork.ForkedFromItemID,
		WorktreePath: forkWorktree.Path, WorktreeBaseHEAD: forkWorktree.BaseHEAD, WorktreeBaseRepo: forkWorktree.BaseRepo,
		WorkspaceID: strings.TrimSpace(s.rt.WorkspaceID),
		Provider:    source.modelProvider, Model: source.model, Variant: source.modelVariant, Effort: source.modelEffort,
		Speed: source.speed, ModelOptions: source.modelOptions, PermissionMode: source.permissionMode, ApproveForMe: source.approveForMe,
		Entries: persistableMessageCount(history), Summary: threadPreview(history),
	}
	hasExternalDisplay := false
	for _, entry := range display {
		if entry.record.Content == externalArtifactHistoryRecord {
			hasExternalDisplay = true
			break
		}
	}
	initialRecords := historyRecordsFromChatMessages(history)
	var projectedRecords []persistedMessage
	if hasExternalDisplay {
		initialRecords, projectedRecords, err = forkInitialRecords(id, history, display, now)
		if err != nil {
			cleanupWorktree()
			return s.writeResponse(req.ID, nil, rollbackCreatedArtifacts(artifactServices.Artifacts, id, err))
		}
	}
	seedRecords := 0
	if side {
		initial.Placement, initial.ParentID = session.PlacementSide, sourceID
		initial.WorkspaceID, initial.Summary = metadata.WorkspaceID, ""
		initial.Instructions, initial.ToolPolicyJSON = metadata.Instructions, metadata.ToolPolicyJSON
		if err := s.rt.InheritSessionComposition(ctx, binding, sourceID, id, source.admitted); err != nil {
			return s.writeResponse(req.ID, nil, rollbackCreatedArtifacts(artifactServices.Artifacts, id, err))
		}
		if seed.Version != 0 {
			seedRecords = 1
		}
		initial.InheritedThroughSeq = len(initialRecords) + seedRecords
	}
	var sess *session.Session
	if seedRecords > 0 {
		sess, err = binding.Sessions.CreateInitializedWithLaunch(initial, initialRecords, seed, session.SessionLaunchRecord{})
	} else {
		sess, err = binding.Sessions.CreateInitialized(initial, initialRecords)
	}
	if err != nil {
		cleanupWorktree()
		return s.writeResponse(req.ID, nil, rollbackCreatedArtifacts(artifactServices.Artifacts, id, err))
	}
	if !hasExternalDisplay {
		seq := seedRecords
		for i := range history {
			history[i].Seq = 0
			if shouldPersistMessage(history[i]) {
				seq++
				history[i].Seq = seq
			}
		}
	}
	if seedRecords > 0 && hasExternalDisplay {
		for i := range history {
			if history[i].Seq > 0 {
				history[i].Seq++
			}
		}
		for i := range projectedRecords {
			projectedRecords[i].Seq++
		}
	}
	th := newThreadState(sess.ID, history, source.modelProvider, source.model, forkCWD, true, now)
	if hasExternalDisplay {
		th.historyHeadSeq = len(projectedRecords) + seedRecords
		th.Turns = turnsFromPersistedHistory(id, projectedRecords, now, s.participantResolver(binding))
		restorePluginToolLabels(binding.Host, th.Turns)
	}
	th.state = binding.Retain()
	applySessionMetadata(th, *sess)
	s.mu.Lock()
	s.threads[th.ID] = th
	s.mu.Unlock()

	th.mu.Lock()
	thread := th.resumeSnapshotLocked(params.HistoryPage)
	th.mu.Unlock()
	thread = s.threadWithWorktreeStatus(thread)
	// The creation event uses the same page as the response; a duplicate full
	// history would defeat paging before it reaches the remote transport.
	if err := s.writeResponse(req.ID, ThreadForkResult{Thread: thread, Worktree: thread.Worktree}, nil); err != nil {
		return err
	}
	if side {
		// Other windows only need the attachment, not its copied history.
		thread.Turns, thread.LatestCompletedTurnID = []Turn{}, ""
	}
	if err := s.notifyThreadStarted(binding, thread); err != nil {
		return err
	}
	s.pruneCachedThreads(thread.ID, source.thread.ID)
	return nil
}

func (s *Server) handleThreadEditMessage(ctx context.Context, req Request) error {
	binding, stateErr := s.rt.RetainState()
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	return s.handleThreadEditMessageForState(binding, ctx, req)
}

func (s *Server) handleThreadEditMessageForState(binding *runtime.State, ctx context.Context, req Request) error {

	var params ThreadEditMessageParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	threadID := strings.TrimSpace(params.ThreadID)
	if threadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	th, err := s.ensureThreadLoaded(binding, threadID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if s.hasQueuedUserTurns(threadID) {
		return s.writeResponse(req.ID, nil, errors.New("queued messages must be sent or removed before editing history"))
	}

	th.mu.Lock()
	if th.ReadOnly {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, errors.New("thread is read-only"))
	}
	if th.running {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, errors.New("thread is running"))
	}
	var mutationLease *session.DocumentThreadExecutionLease
	if th.PersistHistory {
		mutationLease, err = s.tryAcquireThreadMutationLease(binding, th.ID)
		if err != nil {
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, err)
		}
		if err := s.refreshDurableThreadHistoryLocked(th); err != nil {
			releaseThreadMutationLease(th.ID, mutationLease)
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, err)
		}
		if th.ReadOnly {
			releaseThreadMutationLease(th.ID, mutationLease)
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, errors.New("thread is read-only"))
		}
	}
	current := th.snapshotLocked()
	historyBaselineSeq := th.historyHeadSeq
	nextHistory, draft, err := editHistoryBeforeUserMessage(th.History, th.ID, current.Turns, params.TurnID, params.ItemID)
	if err != nil {
		releaseThreadMutationLease(th.ID, mutationLease)
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, err)
	}
	engineID, oldNativeRef, cwd := th.EngineID, th.EngineRef, th.CWD
	fromSeq := th.History[len(nextHistory)].Seq
	removedHistory := cloneHistory(th.History[len(nextHistory):])
	// Every provider operation can block, including a replacement for the
	// canonical-history engine. Fence mutation without holding the dispatch lock.
	th.nativeHistoryMutation = true
	th.mu.Unlock()
	nativeRef, err := s.forkNativeHistory(ctx, binding, engineID, oldNativeRef, cwd, nextHistory, removedHistory, agentengine.HistoryForkBoundary{WholeTurn: true, TurnBoundary: true})
	th.mu.Lock()
	th.nativeHistoryMutation = false
	if err == nil {
		err = ctx.Err()
	}
	if err != nil {
		releaseThreadMutationLease(th.ID, mutationLease)
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, err)
	}
	if nativeRef != "" {
		for i := range nextHistory {
			nextHistory[i].EngineTurnPending = false
		}
	}
	committedHistory := nextHistory
	var committedDisplay []persistedMessage
	if th.PersistHistory {
		// The resolved edit target supplies the physical cut, even when the
		// provider context has already released the earlier conversation.
		var rewriteErr error
		if nativeRef != "" {
			rewriteErr = binding.Sessions.RewriteHistoryRecordsForEngineEdit(th.ID, historyRecordsFromChatMessages(nextHistory), fromSeq, historyBaselineSeq, oldNativeRef, nativeRef)
		} else {
			rewriteErr = binding.Sessions.RewriteHistoryRecordsForEdit(th.ID, historyRecordsFromChatMessages(nextHistory), fromSeq, historyBaselineSeq)
		}
		if err := rewriteErr; err != nil {
			releaseThreadMutationLease(th.ID, mutationLease)
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, err)
		}
		if nativeRef != "" {
			th.EngineRef = nativeRef
		}
		committedRecords, committedHeadSeq, loadErr := loadProviderPersistedMessages(binding.Sessions, th.ID, false)
		if loadErr != nil {
			releaseThreadMutationLease(th.ID, mutationLease)
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, loadErr)
		}
		activeRecords, loadErr := loadPersistedMessages(binding.Sessions, th.ID, true)
		if loadErr != nil {
			releaseThreadMutationLease(th.ID, mutationLease)
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, loadErr)
		}
		committedDisplay = activeRecords
		committedHistory = chatMessagesFromPersistedMessages(committedRecords)
		th.historyHeadSeq = committedHeadSeq
		if err := binding.Sessions.UpdateIndex(th.ID, persistableMessageCount(committedHistory), threadPreview(committedHistory)); err != nil {
			releaseThreadMutationLease(th.ID, mutationLease)
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, err)
		}
	}
	now := time.Now().UTC()
	th.History = committedHistory
	th.Turns = turnsFromHistory(th.ID, committedHistory, now)
	if th.PersistHistory {
		th.Turns = turnsFromPersistedHistory(th.ID, committedDisplay, now, s.participantResolver(binding))
		restorePluginToolLabels(binding.Host, th.Turns)
	}
	th.UpdatedAt = now
	th.currentTurn = ""
	th.currentExecutionRunID = ""
	th.currentTurnResumed = false
	th.nextItemIndex = 0
	th.activeAgentItemID = ""
	th.agentStream = nil
	th.activeReasoningItemID = ""
	th.toolItems = make(map[string]string)
	th.streamText = nil
	thread := th.snapshotLocked()
	releaseThreadMutationLease(th.ID, mutationLease)
	th.mu.Unlock()

	if err := s.writeResponse(req.ID, ThreadEditMessageResult{Thread: thread, Draft: draft}, nil); err != nil {
		return err
	}
	return s.notifyThreadUpdated(binding, thread)
}

func (s *Server) loadForkSourceThread(binding *runtime.State, id string, now time.Time) (forkSourceThread, error) {
	if th := s.threadForState(binding, id); th != nil {
		th.mu.Lock()
		defer th.mu.Unlock()
		restorePluginToolLabels(binding.Host, th.Turns)
		source := forkSourceThread{
			liveHistory:    th.running || !th.PersistHistory,
			history:        cloneHistory(th.History),
			displayHistory: cloneHistory(th.History),
			modelProvider:  th.ModelProvider,
			model:          th.Model,
			modelVariant:   th.ModelVariant,
			modelEffort:    th.ModelEffort,
			speed:          th.Speed,
			modelOptions:   th.ModelOptions,
			permissionMode: th.PermissionMode,
			approveForMe:   th.ApproveForMe,
			cwd:            th.CWD,
			engineRef:      th.EngineRef,
			thread:         th.snapshotLocked(),
		}
		if th.running {
			source.admitted = th.execRuntime
		}
		if th.PersistHistory {
			loaded, err := s.loadPersistedThreadSnapshot(binding, id)
			if err != nil {
				return forkSourceThread{}, err
			}
			source.displayHistory = chatMessagesFromPersistedMessages(loaded.displayHistory)
			source.rawHistory = loaded.rawHistory
			// An idle cache may predate an edit made by another connection.
			// Only this connection's executing turn can supply unpersisted
			// history. Holding th.mu keeps that ownership stable during loading.
			if !source.liveHistory {
				source.history = loaded.history
			}
		}
		return source, nil
	}

	if _, ok, err := binding.Sessions.Find(id); err != nil {
		return forkSourceThread{}, err
	} else if !ok {
		return forkSourceThread{}, session.ErrSessionNotFound
	}
	history, err := loadChatMessages(binding.Sessions, id)
	if err != nil {
		return forkSourceThread{}, err
	}
	repaired, err := providers.RepairAndValidateToolCallHistory(history)
	if err != nil {
		return forkSourceThread{}, err
	}
	// Forking reads the source snapshot but never mutates it. Any repair is
	// persisted only by an execution/mutation admission that owns the source.
	history = replaceBaseSystemPrompt(repaired, binding.SystemPrompt)
	th := newThreadState(id, history, s.rt.ProviderName, s.rt.Model, s.rt.RootDir, true, now)
	th.state = binding
	displayHistory := cloneHistory(history)
	var rawHistory []persistedMessage
	if loaded, loadErr := s.loadPersistedThreadSnapshot(binding, id); loadErr != nil {
		return forkSourceThread{}, loadErr
	} else {
		displayHistory = chatMessagesFromPersistedMessages(loaded.displayHistory)
		rawHistory = loaded.rawHistory
		th.Turns = turnsFromPersistedHistory(id, loaded.displayHistory, now, s.participantResolver(binding))
		restorePluginToolLabels(binding.Host, th.Turns)
	}
	if metas, err := loadMetaMessages(binding.Sessions, id); err != nil {
		return forkSourceThread{}, err
	} else {
		th.Turns = applyTokenUsageMetasToTurns(th.Turns, metas)
	}
	if metadata, ok, err := binding.Sessions.Find(id); err != nil {
		return forkSourceThread{}, err
	} else if ok {
		applySessionMetadata(th, relocatedSessionMetadata(metadata, s.registeredWorkspaces()))
	}
	th.mu.Lock()
	thread := th.snapshotLocked()
	th.mu.Unlock()
	return forkSourceThread{
		history:        cloneHistory(th.History),
		displayHistory: displayHistory,
		rawHistory:     rawHistory,
		modelProvider:  th.ModelProvider,
		model:          th.Model,
		modelVariant:   th.ModelVariant,
		modelEffort:    th.ModelEffort,
		speed:          th.Speed,
		modelOptions:   th.ModelOptions,
		permissionMode: th.PermissionMode,
		approveForMe:   th.ApproveForMe,
		cwd:            th.CWD,
		engineRef:      th.EngineRef,
		thread:         thread,
	}, nil
}

func (s *Server) handleThreadList(binding *runtime.State, req Request) error {
	var params ThreadListParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if params.Placement != "" || params.ParentThreadID != "" {
		return s.listSideChats(binding, req, params)
	}
	targetCWD := firstNonEmpty(params.CWD, s.rt.RootDir)
	// Trust the active workspace's stable id only when the caller didn't pin a
	// specific cwd; an explicit params.CWD falls back to pure cwd matching.
	targetWorkspaceID := ""
	if strings.TrimSpace(params.CWD) == "" {
		targetWorkspaceID = s.rt.WorkspaceID
	}
	// A side can execute in a different worktree from its parent. Capture the
	// catalog once and scope roots by workspace, attachments by parent id.
	catalog, err := binding.Sessions.List(0)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	matches := session.ListWorkspaceMatcher(targetCWD, targetWorkspaceID)
	registered := s.registeredWorkspaces()
	sessions := make([]session.Session, 0)
	for _, row := range catalog {
		if matches(row) {
			sessions = append(sessions, relocatedSessionMetadata(row, registered))
		}
	}
	s.refreshListedSessionMetadata(binding, sessions)
	// Agent worker sessions are persisted alongside regular conversations, but
	// their worker-only parent/path metadata lives in the agent thread store
	// rather than the session index. Build this set once before constructing
	// entries so a restarted server cannot leak workers into the root rail
	// without turning a list request into an N² metadata scan.
	agentThreadIDs := make(map[string]struct{})
	rootIDs, err := s.rootThreadIDsForSessions(binding, sessions)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if err := agentthread.InitializeDocumentStores(context.Background(), binding.Documents, rootIDs, s.agentThreadLegacyDirs); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	for _, rootID := range rootIDs {
		store, storeErr := s.agentThreadStore(binding, rootID)
		if storeErr != nil {
			return s.writeResponse(req.ID, nil, storeErr)
		}
		if store == nil {
			continue
		}
		threads, err := store.ListThreads()
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		for _, meta := range threads {
			if meta.Source.Kind == agentthread.SourceThreadSpawn {
				agentThreadIDs[meta.ID] = struct{}{}
			}
		}
	}

	entryForSession, cancelDescriptors := s.threadEntryBuilder(binding)
	defer cancelDescriptors()
	entries := make(map[string]threadListEntry, len(sessions))
	for _, sess := range sessions {
		if sess.Placement == session.PlacementSide || sess.Visibility == pluginhost.SessionVisibilityPlugin {
			continue
		}
		if sess.ArchivedAt != nil {
			continue
		}
		if _, isAgentThread := agentThreadIDs[sess.ID]; isAgentThread {
			continue
		}
		entries[sess.ID] = entryForSession(sess)
	}

	s.mu.Lock()
	for _, th := range s.threads {
		if th.state == nil || th.state.Sessions != binding.Sessions {
			continue
		}
		th.mu.Lock()
		thread := th.listSnapshotLocked(params.SummaryOnly)
		visibility := th.Visibility
		entry := threadListEntry{thread: thread, pinnedAt: th.PinnedAt}
		th.mu.Unlock()
		if thread.Placement == session.PlacementSide || visibility == pluginhost.SessionVisibilityPlugin {
			delete(entries, thread.ID)
			continue
		}
		if thread.Ephemeral {
			continue
		}
		if thread.ReadOnly && !retiredSessionSource(thread.Source) {
			continue
		}
		if thread.Archived {
			delete(entries, thread.ID)
			continue
		}
		if persisted, ok := entries[thread.ID]; ok {
			entry.thread.Pinned = persisted.thread.Pinned
			entry.thread.FolderID = persisted.thread.FolderID
			entry.thread.WorkspaceID = persisted.thread.WorkspaceID
			entry.pinnedAt = persisted.pinnedAt
			entries[thread.ID] = entry
			continue
		}
		if sameThreadListCWD(thread.CWD, targetCWD) || sameThreadListCWD(worktreeBaseRepo(thread.Worktree), targetCWD) {
			entries[thread.ID] = entry
		}
	}
	s.mu.Unlock()

	if err := s.attachListedSideChats(binding, catalog, entries); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	result, err := s.threadListResult(binding, entries, params.SummaryOnly)
	return s.writeResponse(req.ID, result, err)
}

// handleThreadListAll returns active root conversations across every workspace.
// Global folders must not depend on a project section having been expanded.
func (s *Server) handleThreadListAll(binding *runtime.State, req Request) error {
	var params ThreadListParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	sessions, err := binding.Sessions.List(0)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	agentThreadIDs := make(map[string]struct{})
	rootIDs, err := s.rootThreadIDs(binding)
	registered := s.registeredWorkspaces()
	for i := range sessions {
		sessions[i] = relocatedSessionMetadata(sessions[i], registered)
	}
	s.refreshListedSessionMetadata(binding, sessions)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if err := agentthread.InitializeDocumentStores(context.Background(), binding.Documents, rootIDs, s.agentThreadLegacyDirs); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	for _, rootID := range rootIDs {
		store, storeErr := s.agentThreadStore(binding, rootID)
		if storeErr != nil {
			return s.writeResponse(req.ID, nil, storeErr)
		}
		if store == nil {
			continue
		}
		threads, err := store.ListThreads()
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		for _, meta := range threads {
			if meta.Source.Kind == agentthread.SourceThreadSpawn {
				agentThreadIDs[meta.ID] = struct{}{}
			}
		}
	}
	entryForSession, cancelDescriptors := s.threadEntryBuilder(binding)
	defer cancelDescriptors()
	entries := make(map[string]threadListEntry, len(sessions))
	for _, sess := range sessions {
		if sess.Placement == session.PlacementSide || sess.Visibility == pluginhost.SessionVisibilityPlugin || sess.ArchivedAt != nil {
			continue
		}
		if _, isAgentThread := agentThreadIDs[sess.ID]; isAgentThread {
			continue
		}
		entries[sess.ID] = entryForSession(sess)
	}
	s.mu.Lock()
	for _, th := range s.threads {
		if th.state == nil || th.state.Sessions != binding.Sessions {
			continue
		}
		th.mu.Lock()
		thread := th.listSnapshotLocked(params.SummaryOnly)
		visibility := th.Visibility
		entry := threadListEntry{thread: thread, pinnedAt: th.PinnedAt}
		th.mu.Unlock()
		if persisted, ok := entries[thread.ID]; ok {
			entry.thread.Pinned = persisted.thread.Pinned
			entry.thread.FolderID = persisted.thread.FolderID
			entry.thread.WorkspaceID = persisted.thread.WorkspaceID
			entry.pinnedAt = persisted.pinnedAt
			thread = entry.thread
		}
		if thread.Placement == session.PlacementSide || visibility == pluginhost.SessionVisibilityPlugin || thread.Ephemeral || (thread.ReadOnly && !retiredSessionSource(thread.Source)) || thread.Archived {
			delete(entries, thread.ID)
			continue
		}
		if _, isAgentThread := agentThreadIDs[thread.ID]; isAgentThread {
			delete(entries, thread.ID)
			continue
		}
		entries[thread.ID] = entry
	}
	s.mu.Unlock()
	if err := s.attachListedSideChats(binding, sessions, entries); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	result, err := s.threadListResult(binding, entries, params.SummaryOnly)
	return s.writeResponse(req.ID, result, err)
}

// handleThreadListArchived returns every archived session the running server
// knows about, regardless of cwd. The Settings → Archive panel is global —
// it must surface threads the user has archived across every workspace and
// scratch directory, not just the active one. After an app restart the
// archive page reconstructs itself exclusively from this handler, so we
// merge disk-backed sessions with in-memory threads (in-memory wins when
// both exist, mirroring handleThreadList's policy) and ignore the caller's
// cwd argument.
func (s *Server) handleThreadListArchived(binding *runtime.State, req Request) error {
	var params ThreadListParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}

	sessions, err := binding.Sessions.List(0)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	entryForSession, cancelDescriptors := s.threadEntryBuilder(binding)
	defer cancelDescriptors()
	entries := make(map[string]threadListEntry, len(sessions))
	registered := s.registeredWorkspaces()
	for i := range sessions {
		sessions[i] = relocatedSessionMetadata(sessions[i], registered)
	}
	s.refreshListedSessionMetadata(binding, sessions)
	for _, sess := range sessions {
		if sess.Placement == session.PlacementSide || sess.Visibility == pluginhost.SessionVisibilityPlugin {
			continue
		}
		if sess.ArchivedAt == nil {
			continue
		}
		entries[sess.ID] = entryForSession(sess)
	}

	s.mu.Lock()
	for _, th := range s.threads {
		if th.state == nil || th.state.Sessions != binding.Sessions {
			continue
		}
		th.mu.Lock()
		thread := th.listSnapshotLocked(params.SummaryOnly)
		visibility := th.Visibility
		entry := threadListEntry{thread: thread, pinnedAt: th.PinnedAt}
		th.mu.Unlock()
		if thread.Placement == session.PlacementSide || visibility == pluginhost.SessionVisibilityPlugin {
			delete(entries, thread.ID)
			continue
		}
		if thread.Ephemeral {
			continue
		}
		if thread.ReadOnly && !retiredSessionSource(thread.Source) {
			continue
		}
		if !thread.Archived {
			continue
		}
		entries[thread.ID] = entry
	}
	s.mu.Unlock()

	result, err := s.threadListResult(binding, entries, params.SummaryOnly)
	return s.writeResponse(req.ID, result, err)
}

func (s *Server) threadListResult(binding *runtime.State, entries map[string]threadListEntry, summaryOnly bool) (ThreadListResult, error) {
	ids := make([]string, 0, len(entries))
	for id := range entries {
		ids = append(ids, id)
	}
	if err := agentthread.InitializeDocumentStores(context.Background(), binding.Documents, ids, s.agentThreadLegacyDirs); err != nil {
		return ThreadListResult{}, err
	}
	// Management is shared across app-servers, not owned by the active workspace.
	// Read it after merging live snapshots so both unloaded sessions and stale
	// in-memory relationships reflect persisted control (including releases).
	controls, err := binding.Sessions.ListControls()
	if err != nil {
		return ThreadListResult{}, err
	}
	threads := make([]threadListEntry, 0, len(entries))
	for _, entry := range entries {
		threads = append(threads, entry)
	}
	sortThreadListEntries(threads)
	result := make([]Thread, 0, len(threads))
	for _, entry := range threads {
		entry.thread.SessionControl = threadSessionControl(controls[entry.thread.ID])
		// Sidebar refreshes are summary lists. Dirty worktree state is a git
		// status per checkout, and a workspace can store one for many
		// sessions. Running those on every list blocks the app server.
		// Full thread snapshots still report it.
		thread, err := s.threadWithChildAgentsStatus(binding, entry.thread, !summaryOnly)
		if err != nil {
			return ThreadListResult{}, err
		}
		if summaryOnly {
			thread.Turns = []Turn{}
		}
		result = append(result, thread)
	}
	return ThreadListResult{Threads: result}, nil
}

func sameThreadListCWD(left, right string) bool {
	return cleanThreadListCWD(left) == cleanThreadListCWD(right)
}

func cleanThreadListCWD(cwd string) string {
	if cwd == "" {
		return ""
	}
	if abs, err := filepath.Abs(cwd); err == nil {
		return filepath.Clean(abs)
	}
	return filepath.Clean(cwd)
}

func (s *Server) handleThreadPin(req Request) error {
	binding, stateErr := s.rt.RetainState()
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()

	var params ThreadPinParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	id := strings.TrimSpace(params.ThreadID)
	if id == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	metadata, err := binding.Sessions.UpdatePinned(id, params.Pinned)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	thread, err := s.threadAfterMetadataUpdate(binding, metadata)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if err := s.writeResponse(req.ID, ThreadPinResult{Thread: thread}, nil); err != nil {
		return err
	}
	return s.notifyThreadUpdated(binding, thread)
}

func (s *Server) handleThreadArchive(ctx context.Context, req Request) error {
	binding, stateErr := s.rt.RetainState()
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	return s.handleThreadArchiveForState(ctx, binding, req)
}

func (s *Server) handleThreadArchiveForState(ctx context.Context, binding *runtime.State, req Request) error {
	if s.closed.Load() {
		return s.writeResponse(req.ID, nil, errServerClosed)
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	if s.sessionOperationCtx != nil {
		stop := context.AfterFunc(s.sessionOperationCtx, cancel)
		defer stop()
	}
	if err := ctx.Err(); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	var params ThreadArchiveParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	id := strings.TrimSpace(params.ThreadID)
	if id == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	if params.Archived && params.Force {
		if err := s.settleThreadExecutionForForcedArchive(ctx, binding, id); err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
	}
	if params.Archived {
		owner, _, err := s.retainUserThreadExecutionState(id, true)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		defer owner.Close()
		if err := validateArchiveExecutionOwner(binding, owner, id); err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		if th := s.threadForState(owner, id); th != nil {
			th.mu.Lock()
			running := th.running
			var settlementErr error
			if th.turnCompletion.failed() {
				settlementErr = th.turnCompletion.durabilityErr
			}
			th.mu.Unlock()
			if settlementErr != nil {
				return s.writeResponse(req.ID, nil, fmt.Errorf("cannot archive before durable turn settlement: %w", settlementErr))
			}
			if running {
				return s.writeResponse(req.ID, nil, errors.New("cannot archive a running thread"))
			}
		}
	}
	var mutationLease *session.DocumentThreadExecutionLease
	if params.Archived {
		var leaseErr error
		mutationLease, leaseErr = s.tryAcquireThreadMutationLease(binding, id)
		if leaseErr != nil {
			return s.writeResponse(req.ID, nil, leaseErr)
		}
	}
	// Consent and request lifetime can change while the owned runner settles.
	// Revalidate the original principal/resources immediately before the write.
	if _, err := s.requireRequestAccess(req, MethodThreadArchive, nil); err != nil {
		releaseThreadMutationLease(id, mutationLease)
		return s.writeResponse(req.ID, nil, err)
	}
	if err := ctx.Err(); err != nil {
		releaseThreadMutationLease(id, mutationLease)
		return s.writeResponse(req.ID, nil, err)
	}
	if s.closed.Load() {
		releaseThreadMutationLease(id, mutationLease)
		return s.writeResponse(req.ID, nil, errServerClosed)
	}
	metadata, err := binding.Sessions.WithContext(ctx).UpdateArchived(id, params.Archived)
	if err != nil {
		releaseThreadMutationLease(id, mutationLease)
		var uncertain *persistence.CommitError
		if errors.Is(err, session.ErrOutcomeUnknown) || errors.As(err, &uncertain) {
			err = fmt.Errorf("thread archive outcome is unknown; inspect the session before retrying: %w", err)
		}
		return s.writeResponse(req.ID, nil, err)
	}
	// The durable mutation is finished, but auxiliary snapshot providers may
	// still be unwinding. Cancellation can report that committed outcome now;
	// this owner must join the physical refresh before releasing its lease and
	// ordered session lane. The child borrows this binding only until that join.
	type refreshedArchive struct {
		thread Thread
		err    error
	}
	refreshed := make(chan refreshedArchive, 1)
	if !s.startBackground(func() {
		thread, err := s.threadAfterMetadataUpdate(binding, metadata)
		refreshed <- refreshedArchive{thread: thread, err: err}
	}) {
		releaseThreadMutationLease(id, mutationLease)
		return s.writeResponse(req.ID, nil, fmt.Errorf("thread archive state was committed but its refreshed view is unavailable: %w", errServerClosed))
	}
	var result refreshedArchive
	select {
	case result = <-refreshed:
	case <-ctx.Done():
		writeErr := s.writeResponse(req.ID, nil, fmt.Errorf("thread archive state was committed but its refreshed view is unavailable: %w", ctx.Err()))
		<-refreshed
		releaseThreadMutationLease(id, mutationLease)
		return writeErr
	}
	releaseThreadMutationLease(id, mutationLease)
	if result.err != nil {
		return s.writeResponse(req.ID, nil, fmt.Errorf("thread archive state was committed but its refreshed view is unavailable: %w", result.err))
	}
	return s.writeResponse(req.ID, ThreadArchiveResult{Thread: result.thread}, nil)
}

func validateArchiveExecutionOwner(binding, owner *runtime.State, threadID string) error {
	// A retained execution may outlive a provider generation. Only follow it
	// when the selected metadata still identifies the same conversation/workspace.
	if owner.Sessions != binding.Sessions {
		previous, found, err := owner.Sessions.Find(threadID)
		if err != nil {
			return err
		}
		current, selected, err := binding.Sessions.Find(threadID)
		if err != nil {
			return err
		}
		sameWorkspace := previous.WorkspaceID != "" && previous.WorkspaceID == current.WorkspaceID
		if previous.WorkspaceID == "" && current.WorkspaceID == "" {
			sameWorkspace = sameThreadListCWD(previous.CWD, current.CWD)
		}
		if !found || !selected || previous.ID != current.ID || previous.CreatedAt.IsZero() || !previous.CreatedAt.Equal(current.CreatedAt) || !sameWorkspace {
			return errors.New("selected conversation does not match the retained execution owner")
		}
	}
	return nil
}

var errArchivedWhileRunning = errors.New("archived while the conversation was still running")

// settleThreadExecutionForForcedArchive is the escape hatch behind
// thread/archive force: it makes a thread whose execution state can no longer
// settle on its own idle so the durable archive mutation can be admitted.
// The canonical stuck shape is a runner that died without clearing the
// running flag; nothing ever settles the turn again, so the thread would stay
// un-archivable forever.
//
// A live runner is interrupted with the usual semantics (queued work is held,
// the worker tree freezes, observers are notified) and joined so its canonical
// partial history and terminal result are durable. A dead runner is settled
// in place. An unresponsive live runner retains its execution lease. Cross-process ownership is unaffected: a live owner in
// another app-server still holds the OS-level execution lock, so the mutation
// lease acquisition that follows keeps rejecting the archive.
func (s *Server) settleThreadExecutionForForcedArchive(ctx context.Context, binding *runtime.State, threadID string) error {
	owner, runID, err := s.retainUserThreadExecutionState(threadID, true)
	if err != nil {
		return err
	}
	defer owner.Close()
	th := s.threadForState(owner, threadID)
	if th == nil {
		return nil
	}
	if err := validateArchiveExecutionOwner(binding, owner, threadID); err != nil {
		return err
	}
	th.mu.Lock()
	expectedTurnID := th.currentTurn
	ownedLease := th.executionLease
	ownedCompletion := th.turnCompletion
	var completion *threadTurnCompletion
	if current := th.turnCompletion; current != nil && (current.turnID == expectedTurnID || expectedTurnID == "" && current.failed()) {
		completion = current
	}
	live := th.cancel != nil
	th.mu.Unlock()
	if live || runID != "" {
		if err := s.interruptThreadForUserState(owner, threadID, runID, expectedTurnID); err != nil {
			// Failed pause/held-input persistence is not permission to discard the
			// queue or release an execution that still owns it.
			return fmt.Errorf("cannot archive before interruption is confirmed: %w", err)
		}
	}

	// A confirmed archive stays pending through physical settlement rather than
	// asking the user to repeat consent after an arbitrary cleanup deadline.
	// Do not hold th.mu while the runner checkpoints partial output and settles.
	if completion != nil {
		select {
		case <-completion.done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if completion != nil && completion.durabilityErr != nil {
		return fmt.Errorf("cannot archive before durable turn settlement: %w", completion.durabilityErr)
	}
	now := time.Now().UTC()
	th.mu.Lock()
	if th.turnCompletion != ownedCompletion || th.currentTurn != "" && th.currentTurn != expectedTurnID || th.executionLease != nil && th.executionLease != ownedLease {
		th.mu.Unlock()
		return errors.New("conversation execution changed while cancelling; retry archive after it stops")
	}
	turnID := strings.TrimSpace(th.currentTurn)
	turnKind := th.currentTurnKind
	providerName, model := th.runningProviderName, th.runningModel
	settledTurnID := ""
	var reconnectItem *ThreadItem
	switch {
	case turnID != "":
		th.completeTurnLocked(turnID, TurnStatusInterrupted, errArchivedWhileRunning, now, "", "", false)
		settledTurnID = turnID
		if item, ok := streamReconnectItemForPersistLocked(th, turnID); ok {
			reconnectItem = &item
		}
	case th.executionLease != nil || th.admissionReserved || th.running:
		// Stuck without an active turn record: a leaked admission or a
		// running flag whose runner is gone. Release the execution lease so
		// the archive mutation can be admitted.
		th.releaseThreadExecutionLeaseLocked()
		th.running = false
	}
	th.mu.Unlock()
	var settlementErr error
	if settledTurnID != "" {
		diagnostic := BuildTurnError(errArchivedWhileRunning, "")
		if err := s.persistTurnTerminal(th, settledTurnID, turnKind, TurnStatusInterrupted, &diagnostic, now, reconnectItem, providerName, model, providers.TokenUsage{}); err != nil {
			settlementErr = err
		}
	}
	// Forced turn settlement clears currentTurn, so its late runner deliberately
	// cannot settle the accepted Run. Persist that outcome through its retained owner.
	if runID != "" {
		if _, err := s.failAndDetachExecutionRun(runID, execution.StatusInterrupted, "archived", "cancelled", errArchivedWhileRunning); err != nil && !errors.Is(err, errExecutionRunChanged) {
			settlementErr = errors.Join(settlementErr, err)
		}
	}
	if settlementErr != nil {
		// A dead runner has no completion callback to retain its failed terminal
		// write. Keep the same retry fence without replacing a successor's outcome.
		th.mu.Lock()
		if th.turnCompletion == ownedCompletion && th.currentTurn == "" && th.executionLease == nil {
			failed := &threadTurnCompletion{turnID: settledTurnID, done: make(chan struct{}), durabilityErr: settlementErr}
			close(failed.done)
			th.turnCompletion = failed
		}
		th.mu.Unlock()
	}
	return settlementErr
}

func (s *Server) handleThreadRename(req Request) error {
	binding, stateErr := s.rt.RetainState()
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()

	var params ThreadRenameParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	id := strings.TrimSpace(params.ThreadID)
	if id == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	metadata, err := binding.Sessions.UpdateTitle(id, params.Title)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	thread, err := s.threadAfterMetadataUpdate(binding, metadata)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if err := s.writeResponse(req.ID, ThreadRenameResult{Thread: thread}, nil); err != nil {
		return err
	}
	return s.notifyThreadUpdated(binding, thread)
}

type threadListEntry struct {
	thread   Thread
	pinnedAt *time.Time
}

func applySessionMetadata(th *threadState, metadata session.Session) {
	if !metadata.CreatedAt.IsZero() {
		th.CreatedAt = metadata.CreatedAt
	}
	if !metadata.UpdatedAt.IsZero() {
		th.UpdatedAt = metadata.UpdatedAt
	} else if !metadata.CreatedAt.IsZero() {
		th.UpdatedAt = metadata.CreatedAt
	}
	if strings.TrimSpace(metadata.CWD) != "" {
		th.CWD = metadata.CWD
	}
	if metadata.TitleRevision >= th.TitleRevision {
		th.Title = metadata.Title
		th.TitleRevision = metadata.TitleRevision
	}
	th.Source = metadata.Source
	th.SideParentID = sideChatParent(metadata)
	th.InheritedThroughSeq = metadata.InheritedThroughSeq
	th.SeedID = metadata.SeedID
	th.Owner = metadata.Owner
	th.Visibility = metadata.Visibility
	th.Instructions = metadata.Instructions
	th.EngineID = string(agentengine.NormalizeEngineID(metadata.EngineID))
	if selection := runtimeSelectionFromSession(metadata); selection.Provider != "" {
		applyThreadRuntimeSelection(th, selection)
	}
	th.EngineRef = strings.TrimSpace(metadata.EngineRef)
	th.ForkedFromID = metadata.ForkedFromID
	th.ForkedFromTurnID = metadata.ForkedFromTurnID
	th.ForkedFromItemID = metadata.ForkedFromItemID
	th.WorktreePath = metadata.WorktreePath
	th.WorktreeBaseHEAD = metadata.WorktreeBaseHEAD
	th.WorktreeBaseRepo = metadata.WorktreeBaseRepo
	th.WorkspaceID = metadata.WorkspaceID
	th.PinnedAt = metadata.PinnedAt
	th.FolderID = metadata.FolderID
	th.ArchivedAt = metadata.ArchivedAt
	th.ArchiveReason = metadata.ArchiveReason
}

// persistThreadEngineRef stores the engine's native session reference for a
// thread (for example a codex thread id) in the session row and the live
// thread state. It is invoked by engine sessions after they create their
// native thread on first use, so later turns resume it.
func (s *Server) persistThreadEngineRef(binding *runtime.State, threadID, ref string) error {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return nil
	}
	if _, err := binding.Sessions.SetEngineRef(threadID, ref); err != nil {
		return err
	}
	if th := s.threadForState(binding, threadID); th != nil {
		th.mu.Lock()
		th.EngineRef = ref
		th.mu.Unlock()
	}
	return nil
}

// runtimeSelectionFromSession is the one conversion from a persisted session
// row to its runtime selection. List entries, loaded threads, and legacy
// migration all read the row through it so they cannot diverge on which
// selection fields a session carries.
func runtimeSelectionFromSession(sess session.Session) session.RuntimeSelection {
	return session.RuntimeSelection{
		Provider:       strings.TrimSpace(sess.Provider),
		Model:          strings.TrimSpace(sess.Model),
		Variant:        strings.TrimSpace(sess.Variant),
		Effort:         strings.TrimSpace(sess.Effort),
		Speed:          sess.Speed,
		ModelOptions:   sess.ModelOptions,
		PermissionMode: strings.TrimSpace(sess.PermissionMode),
		ApproveForMe:   sess.ApproveForMe,
	}
}

func applyThreadRuntimeSelection(th *threadState, selection session.RuntimeSelection) {
	if th == nil {
		return
	}
	th.ModelProvider = strings.TrimSpace(selection.Provider)
	th.Model = strings.TrimSpace(selection.Model)
	th.ModelVariant = strings.TrimSpace(selection.Variant)
	th.ModelEffort = strings.TrimSpace(selection.Effort)
	th.Speed = selection.Speed
	th.ModelOptions = selection.ModelOptions
	if mode := strings.TrimSpace(selection.PermissionMode); mode != "" {
		th.PermissionMode = config.NormalizePermissionMode(mode)
	}
	th.ApproveForMe = selection.ApproveForMe
}

// One captured listing shares a deadline and memo, including failed discovery.
// Legacy rows must not multiply a slow provider's descriptor latency.
func (s *Server) threadEntryBuilder(binding *runtime.State) (func(session.Session) threadListEntry, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	hostManaged := make(map[agentengine.EngineID]bool)
	return func(sess session.Session) threadListEntry {
		provider, model := s.rt.ProviderName, s.rt.Model
		updatedAt := sess.UpdatedAt
		if updatedAt.IsZero() {
			updatedAt = sess.CreatedAt
		}
		selection := runtimeSelectionFromSession(sess)
		if selection.Provider != "" {
			provider, model = selection.Provider, selection.Model
		} else {
			id := agentengine.NormalizeEngineID(sess.EngineID)
			managed, known := hostManaged[id]
			if !known {
				descriptor, err := s.engineDescriptorForState(ctx, binding, id)
				managed = err == nil && slices.Contains(descriptor.Capabilities, "host-managed-continuation")
				hostManaged[id] = managed
			}
			if !managed {
				provider, model = string(agentengine.NormalizeEngineID(sess.EngineID)), ""
			}
		}
		permissionMode := ""
		if selection.PermissionMode != "" {
			permissionMode = config.NormalizePermissionMode(selection.PermissionMode)
		}
		return threadListEntry{
			thread: Thread{
				ID:                    sess.ID,
				ParentID:              sideChatParent(sess),
				Placement:             sess.Placement,
				InheritedThroughSeq:   sess.InheritedThroughSeq,
				Source:                sess.Source,
				ReadOnly:              retiredSessionSource(sess.Source),
				Preview:               firstNonEmpty(sess.Title, sess.Summary),
				Title:                 sess.Title,
				TitleRevision:         sess.TitleRevision,
				ModelProvider:         firstNonEmpty(selection.Provider, provider),
				Model:                 firstNonEmpty(selection.Model, model),
				ModelVariant:          selection.Variant,
				ModelEffort:           selection.Effort,
				Speed:                 selection.Speed,
				ModelOptions:          selection.ModelOptions,
				PermissionMode:        permissionMode,
				ApproveForMe:          sess.ApproveForMe,
				EngineID:              string(agentengine.NormalizeEngineID(sess.EngineID)),
				CWD:                   sess.CWD,
				WorkspaceID:           sess.WorkspaceID,
				Status:                ThreadStatusIdle,
				Pinned:                sess.PinnedAt != nil,
				FolderID:              sess.FolderID,
				Archived:              sess.ArchivedAt != nil,
				ArchiveReason:         sess.ArchiveReason,
				ForkedFromID:          sess.ForkedFromID,
				ForkedFromTurnID:      sess.ForkedFromTurnID,
				ForkedFromItemID:      sess.ForkedFromItemID,
				Worktree:              threadWorktreeInfo(sess.WorktreePath, sess.WorktreeBaseHEAD, sess.WorktreeBaseRepo),
				CreatedAt:             sess.CreatedAt,
				UpdatedAt:             updatedAt,
				LatestCompletedTurnID: sess.LatestCompletedTurnID,
				Turns:                 []Turn{},
			},
			pinnedAt: sess.PinnedAt,
		}
	}, cancel
}

func (s *Server) threadWithChildAgents(binding *runtime.State, thread Thread) (Thread, error) {
	return s.threadWithChildAgentsStatus(binding, thread, true)
}

func (s *Server) threadWithChildAgentsStatus(binding *runtime.State, thread Thread, worktreeStatus bool) (Thread, error) {
	agents, err := s.childAgentsForThread(binding, thread.ID)
	if err != nil {
		return thread, err
	}
	thread.ChildAgents = agents
	if !worktreeStatus {
		return thread, nil
	}
	return s.threadWithWorktreeStatus(thread), nil
}

func (s *Server) threadWithWorktreeStatus(thread Thread) Thread {
	if thread.Worktree == nil || strings.TrimSpace(thread.Worktree.Path) == "" {
		return thread
	}
	info := *thread.Worktree
	// A worktree that no longer exists on disk (moved or deleted since the
	// session was created) cannot report status. Spawning git against the
	// stale path costs a process start per stale thread on every listing,
	// which dominates thread/list once worktrees are removed.
	if stat, statErr := os.Stat(info.Path); statErr != nil || !stat.IsDir() {
		return thread
	}
	manager, err := s.worktreeManager(firstNonEmpty(info.BaseRepo, thread.CWD, s.rt.RootDir))
	if err == nil {
		if status, statusErr := manager.Status(&worktree.Worktree{Path: info.Path, HEAD: info.BaseHEAD}); statusErr == nil {
			info.Dirty = status.Dirty
			info.ChangedFiles = append([]string(nil), status.ChangedFiles...)
		}
	}
	thread.Worktree = &info
	return thread
}

func (s *Server) worktreeManager(parentRepo string) (*worktree.Manager, error) {
	if s == nil || s.rt == nil {
		return nil, errors.New("runtime session is required")
	}
	parentRepo = firstNonEmpty(parentRepo, s.rt.RootDir)
	stateDir, err := s.workspaceStateDir()
	if err != nil {
		return nil, err
	}
	return worktree.NewManager(parentRepo, statepath.WorktreeRoot(stateDir))
}

func worktreeBaseRepo(info *WorktreeInfo) string {
	if info == nil {
		return ""
	}
	return strings.TrimSpace(info.BaseRepo)
}

func (s *Server) childAgentsForThread(binding *runtime.State, threadID string) ([]Agent, error) {
	store, storeErr := s.agentThreadStore(binding, threadID)
	if storeErr != nil {
		return nil, storeErr
	}
	if store == nil {
		return nil, nil
	}
	threads, err := store.ListThreads()
	if err != nil {
		return nil, err
	}
	threads, err = s.reconcilePersistedTerminalAgentThreads(binding, threadID, store, threads)
	if err != nil {
		return nil, err
	}

	children := make([]Agent, 0)
	childIndexByPath := make(map[string]int)
	childIDs := make([]string, 0, len(threads))
	for _, meta := range threads {
		if !isDirectChildAgentThread(threadID, meta) {
			continue
		}
		childIDs = append(childIDs, meta.ID)
	}
	if len(childIDs) == 0 {
		return nil, nil
	}
	// Resolve pin/archive flags for every direct child in one store open.
	// Per-child session.Find opens and reconfigures the (potentially huge)
	// sessions database once per child, which dominates thread/list for
	// workspaces with many subagent sessions.
	childPinnedArchived, err := binding.Sessions.FindPinnedArchived(childIDs)
	if err != nil {
		return nil, err
	}
	for _, meta := range threads {
		if !isDirectChildAgentThread(threadID, meta) {
			continue
		}
		flags := childPinnedArchived[meta.ID]
		childIndexByPath[meta.Path] = len(children)
		children = append(children, agentFromThreadMetadata(meta, flags.Pinned, flags.Archived))
	}
	if len(children) == 0 {
		return nil, nil
	}

	for _, meta := range threads {
		if meta.Source.Kind != agentthread.SourceThreadSpawn {
			continue
		}
		for path, index := range childIndexByPath {
			if meta.ID == children[index].ID || !strings.HasPrefix(meta.Path, path+"/") {
				continue
			}
			children[index].NestedCount++
			if isRunningAgentStatus(string(meta.Status)) {
				children[index].NestedRunningCount++
			}
			break
		}
	}

	sort.Slice(children, func(i, j int) bool {
		left := children[i].StartedAt
		right := children[j].StartedAt
		if !left.Equal(right) {
			return left.Before(right)
		}
		return children[i].AgentPath < children[j].AgentPath
	})
	return children, nil
}

// reconcilePersistedTerminalAgentThreads repairs a UI-facing thread index when
// the worker snapshot reached a terminal state before the previous process
// recorded the matching thread status. AgentControl performs the full durable
// task reconciliation when an execution runtime is created, but thread/list
// and thread/resume must also report terminal truth without requiring the user
// to start another turn first.
func (s *Server) reconcilePersistedTerminalAgentThreads(
	binding *runtime.State,
	rootThreadID string,
	store *agentthread.Store,
	threads []agentthread.Metadata,
) ([]agentthread.Metadata, error) {
	if s == nil || store == nil || strings.TrimSpace(rootThreadID) == "" {
		return threads, nil
	}
	var stateDirs []string
	for index := range threads {
		meta := threads[index]
		if meta.Source.Kind != agentthread.SourceThreadSpawn ||
			!isRunningAgentStatus(string(meta.Status)) {
			continue
		}
		if stateDirs == nil {
			var err error
			stateDirs, err = s.threadArtifactStateDirs(rootThreadID)
			if err != nil {
				return nil, err
			}
		}
		active := false
		paths := make([]string, 0, len(stateDirs))
		for _, stateDir := range stateDirs {
			artifactDir := statepath.SessionArtifactDir(stateDir, rootThreadID)
			running, err := agentcontrol.WorkerExecutionActive(filepath.Join(artifactDir, "harness"), meta.ID)
			if err != nil {
				return nil, fmt.Errorf("inspect worker %q execution lease: %w", meta.ID, err)
			}
			active = active || running
			paths = append(paths, filepath.Join(artifactDir, "workers", meta.ID+".json"))
		}
		if active {
			continue
		}
		run, err := subagent.LoadPersistedRunFromDocuments(binding.Documents, rootThreadID, meta.ID, paths...)

		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("load worker %q snapshot: %w", meta.ID, err)
		}
		status, terminal := terminalAgentThreadStatus(run.Status)
		if !terminal {
			continue
		}
		meta.Status = status
		if !run.CompletedAt.IsZero() {
			meta.UpdatedAt = run.CompletedAt
		}
		if err := store.RecordStatus(meta); err != nil {
			return nil, fmt.Errorf("persist terminal worker %q thread status: %w", meta.ID, err)
		}
		threads[index] = meta
	}
	return threads, nil
}

func terminalAgentThreadStatus(status subagent.Status) (agentthread.Status, bool) {
	switch status {
	case subagent.StatusCompleted:
		return agentthread.StatusCompleted, true
	case subagent.StatusFailed, subagent.StatusInterrupted:
		return agentthread.StatusFailed, true
	case subagent.StatusCancelled:
		return agentthread.StatusCancelled, true
	default:
		return "", false
	}
}

func (s *Server) agentSessionThread(binding *runtime.State, agentID string) (Thread, bool, error) {
	rootID, meta, ok, err := s.agentThreadMetadata(binding, agentID)
	if err != nil || !ok {
		return Thread{}, ok, err
	}

	var rec persistedAgentHistory
	if control := s.liveAgentControl(rootID); control != nil && control.Manager() != nil {
		if sa := control.Manager().Get(meta.ID); sa != nil {
			snap := sa.Snapshot()
			var th *threadState
			if isRunningSubAgentStatus(snap.Status) {
				th, _, _ = s.ensureLiveAgentThread(binding, rootID, control, snap, time.Now().UTC())
			} else {
				th, _, _, _ = s.syncFinalAgentThread(binding, rootID, control, snap, time.Now().UTC())
			}
			if th != nil {
				th.mu.Lock()
				thread := th.snapshotLocked()
				th.mu.Unlock()
				return thread, true, nil
			}
		}
	}
	history, hasHistory := s.liveAgentHistory(rootID, meta.ID)
	if !hasHistory {
		path, err := s.agentHistoryPath(rootID, meta.ID)
		if err != nil {
			return Thread{}, true, err
		}
		if path != "" {
			paths, pathErr := s.agentHistoryPaths(rootID, meta.ID)
			if pathErr != nil {
				return Thread{}, true, pathErr
			}
			loaded, err := loadAgentHistory(binding.Documents, rootID, meta.ID, paths...)
			if err != nil {
				if !errors.Is(err, os.ErrNotExist) {
					return Thread{}, true, err
				}
			} else {
				rec = loaded
				history = cloneHistory(rec.Messages)
			}
		}
	}
	if len(history) == 0 {
		history = fallbackAgentHistory(meta, rec)
	}

	now := time.Now().UTC()
	createdAt := meta.CreatedAt
	if createdAt.IsZero() {
		createdAt = rec.StartedAt
	}
	if createdAt.IsZero() {
		createdAt = now
	}
	updatedAt := meta.UpdatedAt
	if updatedAt.IsZero() {
		updatedAt = rec.CompletedAt
	}
	if updatedAt.IsZero() {
		updatedAt = createdAt
	}
	model := firstNonEmpty(rec.Model, meta.Model, s.rt.Model)
	cwd := firstNonEmpty(meta.CWD, s.rt.RootDir)

	return Thread{
		ID:            meta.ID,
		ParentID:      rootID,
		AgentPath:     meta.Path,
		Preview:       agentSessionPreview(meta, rec, history),
		ModelProvider: s.rt.ProviderName,
		Model:         model,
		CWD:           cwd,
		Status:        ThreadStatusIdle,
		ReadOnly:      true,
		CreatedAt:     createdAt,
		UpdatedAt:     updatedAt,
		Turns:         turnsFromHistory(meta.ID, history, now),
	}, true, nil
}

func (s *Server) agentThreadMetadata(binding *runtime.State, agentID string) (string, agentthread.Metadata, bool, error) {
	agentID = strings.TrimSpace(agentID)
	if agentID == "" {
		return "", agentthread.Metadata{}, false, nil
	}
	rootIDs, err := s.rootThreadIDs(binding)
	if err != nil {
		return "", agentthread.Metadata{}, false, err
	}
	for _, rootID := range rootIDs {
		store, storeErr := s.agentThreadStore(binding, rootID)
		if storeErr != nil {
			return "", agentthread.Metadata{}, false, storeErr
		}
		if store == nil {
			continue
		}
		threads, err := store.ListThreads()
		if err != nil {
			return "", agentthread.Metadata{}, false, err
		}
		for _, meta := range threads {
			if meta.ID == agentID && meta.Source.Kind == agentthread.SourceThreadSpawn {
				return rootID, meta, true, nil
			}
		}
	}
	return "", agentthread.Metadata{}, false, nil
}

func (s *Server) rootThreadIDs(binding *runtime.State) ([]string, error) {
	if s == nil || s.rt == nil {
		return nil, nil
	}
	sessions, err := binding.Sessions.ListForCWD(s.rt.RootDir, s.rt.WorkspaceID, 0)
	if err != nil {
		return nil, err
	}
	return s.rootThreadIDsForSessions(binding, sessions)
}

// rootThreadIDsForSessions is rootThreadIDs with the workspace session list
// already loaded, so thread/list does not rescan the sessions table for the
// same rows it just fetched.
func (s *Server) rootThreadIDsForSessions(binding *runtime.State, sessions []session.Session) ([]string, error) {
	if s == nil || s.rt == nil {
		return nil, nil
	}
	seen := make(map[string]bool)
	var ids []string
	add := func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			return
		}
		seen[id] = true
		ids = append(ids, id)
	}

	for _, sess := range sessions {
		add(sess.ID)
	}

	s.mu.Lock()
	for id, th := range s.threads {
		if th == nil || th.state == nil || th.state.Sessions != binding.Sessions {
			continue
		}
		th.mu.Lock()
		cwd := th.CWD
		readOnly := th.ReadOnly
		th.mu.Unlock()
		if !readOnly && cwd == s.rt.RootDir {
			add(id)
		}
	}
	s.mu.Unlock()
	return ids, nil
}

func (s *Server) liveAgentHistory(rootID, agentID string) ([]providers.ChatMessage, bool) {
	control := s.liveAgentControl(rootID)
	if control == nil || control.Manager() == nil {
		return nil, false
	}
	return control.Manager().History(agentID)
}

func (s *Server) liveAgentControl(rootID string) *agentcontrol.AgentControl {
	th := s.thread(rootID)
	if th == nil {
		return nil
	}
	th.mu.Lock()
	threadRuntime := th.execRuntime
	th.mu.Unlock()
	if threadRuntime == nil {
		return nil
	}
	return threadRuntime.AgentControl
}

func (s *Server) agentHistoryPath(rootID, agentID string) (string, error) {
	rootID = strings.TrimSpace(rootID)
	agentID = strings.TrimSpace(agentID)
	if s == nil || s.rt == nil || rootID == "" || agentID == "" {
		return "", nil
	}
	stateDir, err := s.workspaceStateDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(statepath.SessionArtifactDir(stateDir, rootID), "workers", agentID+".json"), nil
}

func (s *Server) agentThreadStore(binding *runtime.State, threadID string) (*agentthread.Store, error) {
	if s == nil || s.rt == nil || strings.TrimSpace(threadID) == "" {
		return nil, nil
	}
	return agentthread.NewDocumentStoreWithLegacyResolver(binding.Documents, threadID, func() ([]string, error) {
		return s.agentThreadLegacyDirs(threadID)
	}), nil
}

func (s *Server) agentThreadLegacyDirs(threadID string) ([]string, error) {
	stateDirs, err := s.threadArtifactStateDirs(threadID)
	if err != nil {
		return nil, err
	}
	dirs := make([]string, 0, len(stateDirs))
	for _, stateDir := range stateDirs {
		dirs = append(dirs, filepath.Join(statepath.SessionArtifactDir(stateDir, threadID), "threads"))
	}
	return dirs, nil
}

func (s *Server) workspaceStateDir() (string, error) {
	if s == nil || s.rt == nil {
		return "", errors.New("runtime session is required")
	}
	if stateDir := strings.TrimSpace(s.rt.StateDir); stateDir != "" {
		return stateDir, nil
	}
	home, err := statepath.Home("")
	if err != nil {
		return "", err
	}
	if id := strings.TrimSpace(s.rt.WorkspaceID); id != "" {
		return statepath.WorkspaceDirByID(home, id)
	}
	return statepath.WorkspaceDir(home, s.rt.RootDir)
}

func fallbackAgentHistory(meta agentthread.Metadata, rec persistedAgentHistory) []providers.ChatMessage {
	prompt := firstNonEmpty(rec.Prompt, meta.LastTaskMessage)
	result := strings.TrimSpace(rec.Result)
	errorText := strings.TrimSpace(rec.Error)
	history := make([]providers.ChatMessage, 0, 2)
	if prompt != "" {
		history = append(history, providers.ChatMessage{Role: "user", Content: prompt})
	}
	if result != "" {
		history = append(history, providers.ChatMessage{Role: "assistant", Content: result})
	} else if errorText != "" {
		history = append(history, providers.ChatMessage{Role: "assistant", Content: "Worker failed: " + errorText})
	}
	return history
}

func agentSessionPreview(meta agentthread.Metadata, rec persistedAgentHistory, history []providers.ChatMessage) string {
	if preview := firstNonEmpty(rec.Description, meta.TaskName, threadPreview(history), rec.Prompt, meta.LastTaskMessage, meta.ID); preview != "" {
		return preview
	}
	return "子任务"
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if trimmed := strings.TrimSpace(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func isDirectChildAgentThread(threadID string, meta agentthread.Metadata) bool {
	if meta.Source.Kind != agentthread.SourceThreadSpawn || meta.ID == threadID {
		return false
	}
	if meta.Source.ParentPath == agentthread.RootPath {
		return true
	}
	return strings.TrimSpace(meta.ParentID) == strings.TrimSpace(threadID) && agentPathDepth(meta.Path) == 2
}

func agentFromThreadMetadata(meta agentthread.Metadata, pinArchive ...bool) Agent {
	startedAt := meta.CreatedAt
	if startedAt.IsZero() {
		startedAt = meta.UpdatedAt
	}
	var pinned, archived bool
	if len(pinArchive) > 0 {
		pinned = pinArchive[0]
	}
	if len(pinArchive) > 1 {
		archived = pinArchive[1]
	}
	return Agent{
		ID:           meta.ID,
		Type:         meta.Role,
		TaskName:     meta.TaskName,
		AgentProfile: meta.AgentProfile,
		AgentPath:    meta.Path,
		ParentID:     meta.ParentID,
		Description:  meta.TaskName,
		Status:       string(meta.Status),
		Pinned:       pinned,
		Archived:     archived,
		StartedAt:    startedAt,
	}
}

func isRunningAgentStatus(status string) bool {
	switch strings.TrimSpace(status) {
	case string(agentthread.StatusPending), string(agentthread.StatusRunning):
		return true
	default:
		return false
	}
}

func agentPathDepth(path string) int {
	trimmed := strings.Trim(strings.TrimSpace(path), "/")
	if trimmed == "" {
		return 0
	}
	return strings.Count(trimmed, "/") + 1
}

func sortThreadListEntries(entries []threadListEntry) {
	sort.Slice(entries, func(i, j int) bool {
		leftPinned := entries[i].pinnedAt != nil
		rightPinned := entries[j].pinnedAt != nil
		if leftPinned != rightPinned {
			return leftPinned
		}
		leftTime := entries[i].thread.UpdatedAt
		if leftTime.IsZero() {
			leftTime = entries[i].thread.CreatedAt
		}
		rightTime := entries[j].thread.UpdatedAt
		if rightTime.IsZero() {
			rightTime = entries[j].thread.CreatedAt
		}
		if !leftTime.Equal(rightTime) {
			return leftTime.After(rightTime)
		}
		return entries[i].thread.ID > entries[j].thread.ID
	})
}

func (s *Server) mostRecentVisibleThreadID(binding *runtime.State) (string, error) {
	sessions, err := binding.Sessions.ListForCWD(s.rt.RootDir, s.rt.WorkspaceID, 0)
	if err != nil {
		return "", err
	}
	entryForSession, cancelDescriptors := s.threadEntryBuilder(binding)
	defer cancelDescriptors()
	entries := make([]threadListEntry, 0, len(sessions))
	for _, sess := range sessions {
		if sess.ArchivedAt != nil {
			continue
		}
		entries = append(entries, entryForSession(sess))
	}
	sortThreadListEntries(entries)
	if len(entries) == 0 {
		return "", nil
	}
	return entries[0].thread.ID, nil
}

func (s *Server) threadAfterMetadataUpdate(binding *runtime.State, metadata session.Session) (Thread, error) {
	metadata = relocatedSessionMetadata(metadata, s.registeredWorkspaces())
	control, err := s.readThreadSessionControl(binding, metadata.ID)
	if err != nil {
		return Thread{}, err
	}
	if th := s.threadForState(binding, metadata.ID); th != nil {
		th.mu.Lock()
		applySessionMetadata(th, metadata)
		th.SessionControl = control
		thread := th.snapshotLocked()
		th.mu.Unlock()
		thread.SessionControl = control
		return s.threadWithChildAgents(binding, thread)
	}
	entryForSession, cancelDescriptors := s.threadEntryBuilder(binding)
	defer cancelDescriptors()
	thread := entryForSession(metadata).thread
	thread.SessionControl = control
	return s.threadWithChildAgents(binding, thread)
}

// Shared metadata wins over snapshots cached by another workspace app-server.
func (s *Server) refreshListedSessionMetadata(binding *runtime.State, sessions []session.Session) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, metadata := range sessions {
		if th := s.threads[metadata.ID]; th != nil && th.state != nil && th.state.Sessions == binding.Sessions {
			th.mu.Lock()
			if metadata.TitleRevision >= th.TitleRevision {
				th.Title = metadata.Title
				th.TitleRevision = metadata.TitleRevision
			}
			th.SideParentID = sideChatParent(metadata)
			th.ArchivedAt = metadata.ArchivedAt
			th.ArchiveReason = metadata.ArchiveReason
			th.PinnedAt = metadata.PinnedAt
			th.mu.Unlock()
		}
	}
}

func (s *Server) hasRunningThread() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, th := range s.threads {
		th.mu.Lock()
		running := th.running
		th.mu.Unlock()
		if running {
			return true
		}
	}
	return false
}

func (s *Server) agentHistoryPaths(rootID, workerID string) ([]string, error) {
	stateDirs, err := s.threadArtifactStateDirs(rootID)
	if err != nil {
		return nil, err
	}
	paths := make([]string, 0, len(stateDirs))
	for _, dir := range stateDirs {
		paths = append(paths, filepath.Join(statepath.SessionArtifactDir(dir, rootID), "workers", workerID+".json"))
	}
	return paths, nil
}
