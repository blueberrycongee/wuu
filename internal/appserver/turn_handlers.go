package appserver

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"mime"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"github.com/blueberrycongee/wuu/internal/access"
	"github.com/blueberrycongee/wuu/internal/agent"
	"github.com/blueberrycongee/wuu/internal/agentcontrol"
	"github.com/blueberrycongee/wuu/internal/agentengine"
	"github.com/blueberrycongee/wuu/internal/agentthread"
	"github.com/blueberrycongee/wuu/internal/approvefor"
	"github.com/blueberrycongee/wuu/internal/compact"
	"github.com/blueberrycongee/wuu/internal/config"
	wuucontext "github.com/blueberrycongee/wuu/internal/context"
	"github.com/blueberrycongee/wuu/internal/enginecatalog"
	"github.com/blueberrycongee/wuu/internal/engineusage"
	"github.com/blueberrycongee/wuu/internal/execution"
	hookspkg "github.com/blueberrycongee/wuu/internal/hooks"
	"github.com/blueberrycongee/wuu/internal/imageproc"
	"github.com/blueberrycongee/wuu/internal/insight"
	"github.com/blueberrycongee/wuu/internal/loopdriver"
	"github.com/blueberrycongee/wuu/internal/modelbudget"
	"github.com/blueberrycongee/wuu/internal/modelcatalog"
	"github.com/blueberrycongee/wuu/internal/modelprofile"
	"github.com/blueberrycongee/wuu/internal/modelvariant"
	"github.com/blueberrycongee/wuu/internal/persistence"
	"github.com/blueberrycongee/wuu/internal/pluginhost"
	"github.com/blueberrycongee/wuu/internal/principal"
	"github.com/blueberrycongee/wuu/internal/process"
	"github.com/blueberrycongee/wuu/internal/providers"
	"github.com/blueberrycongee/wuu/internal/runtime"
	"github.com/blueberrycongee/wuu/internal/session"
	"github.com/blueberrycongee/wuu/internal/sessiontrace"
	"github.com/blueberrycongee/wuu/internal/subagent"
	"github.com/blueberrycongee/wuu/internal/toolctx"
	"github.com/blueberrycongee/wuu/internal/toolresult"
	"github.com/blueberrycongee/wuu/internal/tools"
	"github.com/blueberrycongee/wuu/internal/workspaces"
)

type queuedTurn struct {
	clientInput         *session.AcceptedClientInput
	timing              *rpcRequestTiming
	id                  string
	msg                 providers.ChatMessage
	followups           []providers.ChatMessage
	snapshot            turnRuntimeSnapshot
	origin              string
	durable             bool
	deliveryUnconfirmed bool
	// Captured only at explicit user submission, never by a background drain.
	resumeActivities func()
}

type queuedTurnClaim struct {
	entry     queuedTurn
	cancelled bool
	committed bool
}

var errQueuedTurnCancelled = errors.New("queued turn was cancelled before admission")

const maxCancelledPendingSubmissions = 1024

type agentCompletionTurn struct {
	agentID   string
	resultID  string
	processID string
	msg       providers.ChatMessage
	snapshot  *subagent.SubAgentSnapshot
}

type startedThreadTurn struct {
	ctx        context.Context
	cancel     context.CancelFunc
	turnID     string
	turn       Turn
	runtime    turnRuntimeSnapshot
	history    []providers.ChatMessage
	admittedAt time.Time
	// userMsgSeq is the persisted seq of this turn's user message (0 when not
	// persisted). It lets prelaunch failures record a durable terminal state.
	userMsgSeq int
}

type turnReadOnlyPolicy int

const (
	turnReadOnlyIgnore turnReadOnlyPolicy = iota
	turnReadOnlySkip
	turnReadOnlyFail
)

type turnAdmissionHooks struct {
	timing              *rpcRequestTiming
	acceptedUserWork    *session.HeldUserWork
	acceptedClientInput *session.AcceptedClientInput
	// afterLease runs without th.mu after the durable lease has been acquired
	// and disk state refreshed. The lease remains attached to th, so helpers may
	// take th.mu and perform admission-only side effects without racing another
	// model turn.
	afterLease func(*threadState, *providers.ChatMessage) error
	// authorizeEffect runs without th.mu after refresh/hooks, with resolved execution
	// effects. The execution lease remains held through this admission fence.
	authorizeEffect func(provider, model, permission, engine string) error
	// beforeUserAppendLocked may rewrite history while th.mu and the durable
	// lease are held. Its commit callback runs only after the synthetic/user
	// message has been durably appended.
	beforeUserAppendLocked func(*threadState) (func() error, error)
}

type turnRuntimeSnapshot struct {
	// Transport provenance is live-only. Durable work must be explicitly
	// reauthorized; serialized owner claims cannot recreate authentication.
	AdmissionPrincipal     principal.Verified                     `json:"-"`
	AdmissionDelegation    *access.Delegation                     `json:"-"`
	AdmissionAuthorization *runtime.ExecutionAuthorizationBinding `json:"-"`

	ToolPolicy        *pluginhost.SessionTurnToolPolicy `json:",omitempty"`
	DisableTools      bool
	SourceMessage     *providers.MessageRef
	MessageRelation   *providers.MessageRelation
	ResumeAfterTurnID string
	// CWD and permissions are captured at admission. Later metadata changes
	// must not retarget an already-admitted external-engine turn.
	CWD                string
	ProviderName       string
	Model              string
	PermissionMode     string
	PermissionExplicit bool
	// ForceCompact makes the turn run one compaction pass at entry. For
	// control-plane /compact this is paired with CompactOnly; for recovery
	// flows it can still precede a normal provider request. Rides the snapshot
	// so it survives turn queueing.
	ForceCompact bool
	// CompactOnly stops after the forced compaction pass instead of sending a
	// normal provider request. This is the control-plane /compact operation.
	CompactOnly bool
	// HistoryBaselineSeq is the last durable model-context record owned by
	// this turn at admission. Whole-history rewrites preserve every record
	// appended after it and order those concurrent posts after the model result.
	HistoryBaselineSeq       int
	AgentCompletionResultIDs []string
	ProcessCompletionIDs     []string
	ExecutionRunID           string
	PluginTurn               *pluginTurnReference
	Control                  *session.Control
	// ExecutionControlBaseline retains the explicit Run admission fence even
	// when the conversation had no manager before its later adoption.
	ExecutionControlBaseline *session.Control
	RequestContext           []agent.ContextSegment
	ActiveDocument           *ActiveDocument
}

type activeDocumentOverride struct {
	steerID  string
	document *ActiveDocument
}

func (s *Server) handleTurnStart(ctx context.Context, req Request) error {
	return s.handleTurnStartAdmission(ctx, req, true)
}

func (s *Server) handleTurnStartAdmission(ctx context.Context, req Request, allowBackgroundWait bool) error {
	var params TurnStartParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	params.ThreadID = strings.TrimSpace(params.ThreadID)
	req.timing = req.timing.forThread(params.ThreadID)
	params.Prompt = strings.TrimSpace(params.Prompt)
	if params.ThreadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	images, err := normalizeTurnStartImages(params.Images)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	files, err := normalizeTurnStartFiles(params.Files)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	params.ResumeAfterTurnID = strings.TrimSpace(params.ResumeAfterTurnID)
	resuming := params.ResumeAfterTurnID != ""
	if resuming && (params.Prompt != "" || len(images) != 0 || len(files) != 0 || len(params.ContentParts) != 0 || strings.TrimSpace(params.ClientID) != "") {
		return s.writeResponse(req.ID, nil, errors.New("continue does not accept new input"))
	}
	if !resuming && params.Prompt == "" && len(images) == 0 && len(files) == 0 {
		return s.writeResponse(req.ID, nil, errors.New("prompt or attachment is required"))
	}
	// Adopt published extensions before capturing this new request. A later
	// publication is still fenced by durable admission, before any user append.
	phaseStarted := req.timing.now()
	refreshErr := s.refreshPluginGenerationIfChanged()
	req.timing.span("start_plugin_refresh", phaseStarted)
	if err := refreshErr; err != nil {
		if errors.Is(err, errPluginGenerationRefreshBusy) {
			err = threadExecutionBusyError(params.ThreadID)
		}
		return s.writeResponse(req.ID, nil, err)
	}
	phaseStarted = req.timing.now()
	binding, th, stateErr := s.retainThreadAdmissionState(params.ThreadID)
	req.timing.span("start_state", phaseStarted)
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()

	phaseStarted = req.timing.now()
	if th == nil {
		th, err = s.ensureThreadLoaded(binding, params.ThreadID)
	}
	req.timing.span("start_thread_load", phaseStarted)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	permissions, err := s.resolveThreadTurnPermissions(th, params.PermissionMode)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	th.mu.Lock()
	retiredSession := retiredSessionSource(th.Source)
	effects := executionEffects(th.ModelProvider, th.Model, permissions.Mode, string(agentengine.NormalizeEngineID(th.EngineID)))
	th.mu.Unlock()
	ctx, err = s.requireRequestAccess(req, MethodTurnStart, effects)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if retiredSession {
		return s.writeResponse(req.ID, nil, errRetiredSession)
	}
	if isManualCompactPrompt(params.Prompt) {
		if !s.Principal(ctx).IsOwner() {
			return s.writeResponse(req.ID, nil, &access.Denied{Action: MethodTurnStart, Reason: "delegated-compact-unsupported"})
		}
		th.mu.Lock()
		engineID := agentengine.NormalizeEngineID(th.EngineID)
		th.mu.Unlock()
		if !s.engineHasCapability(th, engineID, "host-managed-continuation") {
			return s.writeResponse(req.ID, nil, fmt.Errorf("compact is unavailable for %s engine threads", engineID))
		}
		if len(images) > 0 || len(files) > 0 {
			return s.writeResponse(req.ID, nil, errors.New("compact does not accept attachments"))
		}
		return s.startThreadCompactTurn(ctx, req, th, params.Prompt)
	}
	if !resuming && allowBackgroundWait && threadIsRunning(th) && threadCurrentTurnIsAnswerReady(th) {
		// Waiting for leftover settlement must not stall the serial stdio loop.
		if !s.startBackgroundWithState(binding, func(binding *runtime.State) {
			if err := s.handleTurnStartAdmission(ctx, req, false); err != nil {
				log.Printf("wuu: turn/start: %v", err)
			}
		}) {
			return s.writeResponse(req.ID, nil, errServerClosed)
		}
		return nil
	}
	phaseStarted = req.timing.now()
	userMsg, err := s.userMessageWithInputImages(ctx, params.ThreadID, params.Prompt, images, files, params.Images, params.ContentParts)
	req.timing.span("start_input_prepare", phaseStarted)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	userMsg.ClientID = strings.TrimSpace(params.ClientID)
	if _, err := s.requireRequestAccess(req, MethodTurnStart, nil); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if !resuming {
		if err := s.takeSessionControlForInput(binding, params.ThreadID); err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
	}
	snapshot := turnRuntimeSnapshot{ResumeAfterTurnID: params.ResumeAfterTurnID}.withPermissions(permissions)
	snapshot.PermissionExplicit = params.PermissionMode != nil
	snapshot.ForceCompact = isManualCompactPrompt(params.Prompt)
	snapshot.RequestContext = activeDocumentRequestContext(params.ActiveDocument)
	resumeActivities, err := s.rt.ActivityRegistry.PrepareRun(params.ThreadID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	var threadRuntime *runtime.ThreadRuntime
	started, ok, err := s.startThreadUserTurnWithAdmission(
		ctx,
		th,
		userMsg,
		snapshot,
		true,
		turnReadOnlyIgnore,
		turnAdmissionHooks{timing: req.timing, authorizeEffect: func(provider, model, permission, engine string) error {
			_, err := s.requireRequestAccess(req, MethodTurnStart, executionEffects(provider, model, permission, engine))
			return err
		}, afterLease: func(admitted *threadState, _ *providers.ChatMessage) error {
			if _, err := s.requireRequestAccess(req, MethodTurnStart, nil); err != nil {
				return err
			}
			var err error
			threadRuntime, err = s.ensureThreadRuntimeAfterAdmission(admitted)
			if err != nil {
				return err
			}
			if resuming {
				if threadRuntime != nil && threadRuntime.StreamRunner != nil && threadRuntime.StreamRunner.ToolLedger != nil {
					if err := threadRuntime.StreamRunner.ToolLedger.ValidateContinuation(ctx); err != nil {
						return err
					}
				}
				if err := s.takeSessionControlForInput(binding, params.ThreadID); err != nil {
					return err
				}
			}
			s.foldFrozenWorkerTree(admitted, threadRuntime)
			return nil
		}},
	)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if !ok {
		return s.writeResponse(req.ID, nil, fmt.Errorf("thread %q already has a running turn", params.ThreadID))
	}
	launch, accepted := s.reserveBackgroundWithState(binding, func(binding *runtime.State) {
		s.runTurn(binding, started.ctx, th, threadRuntime, started.turnID, started.runtime, started.history)
	})
	if !accepted {
		persistErr := s.abortStartedThreadTurnDurably(th, started, errServerClosed)
		return s.writeResponse(req.ID, nil, errors.Join(errServerClosed, persistErr))
	}
	defer launch.Cancel()

	if err := s.writeResponse(req.ID, TurnStartResult{Turn: started.turn}, nil); err != nil {
		return errors.Join(err, s.abortStartedThreadTurnDurably(th, started, err))
	}
	if err := s.notifyTurnStarted(th, TurnStartedNotification{
		ThreadID: params.ThreadID,
		Turn:     started.turn,
	}); err != nil {
		return errors.Join(err, s.abortStartedThreadTurnDurably(th, started, err))
	}
	resumeActivities()
	launch.Commit()
	req.timing.mark("turn_launch_committed")
	return nil
}

func (s *Server) threadRuntimePluginGenerationMatches(th *threadState) bool {
	// Catalog changes and failed mutations also advance the disk epoch. A
	// pinned runtime only needs rebuilding when activation actually replaced
	// its generation, not when package metadata was refreshed.
	if s != nil && s.rt != nil && th != nil && th.execRuntime != nil && th.execRuntime.PluginGeneration != nil {
		if th.execRuntime.CompositionID != "" {
			// Composition availability and selection are checked at admission.
			return true
		}
		return th.state != nil && th.execRuntime.PluginGeneration == th.state.Generation
	}
	return s != nil && th != nil &&
		th.runtimePluginEpoch == s.pluginGenerationEpoch.Load() &&
		th.runtimePluginRevision == s.pluginRuntimeRevision.Load()
}

func (s *Server) ensureThreadRuntimeAfterAdmission(th *threadState) (*runtime.ThreadRuntime, error) {
	threadRuntime, err := s.ensureThreadRuntime(th)
	if err != nil || threadRuntime == nil {
		return threadRuntime, err
	}
	if metadata, found, err := th.state.Sessions.Find(th.ID); err != nil {
		return nil, err
	} else if found {
		th.mu.Lock()
		th.Source = metadata.Source
		th.Instructions = metadata.Instructions
		th.mu.Unlock()
	}
	if err := s.refreshThreadGitAttribution(threadRuntime); err != nil {
		// Attribution is metadata, not a reason to block the user's turn when a
		// concurrently edited or test-only config cannot be reloaded. Preserve
		// the toolkit's last known setting and surface the diagnostic instead.
		providers.DebugLogf("refresh thread git attribution: %v", err)
	}
	if threadRuntime.StreamRunner != nil && threadRuntime.StreamRunner.ToolLedger != nil {
		if err := threadRuntime.StreamRunner.ToolLedger.Reconcile(context.Background()); err != nil {
			return nil, fmt.Errorf("recover tool ledger for thread %q: %w", th.ID, err)
		}
	}
	th.mu.Lock()
	if threadRuntime.StreamRunner != nil {
		if prompt := strings.TrimSpace(threadRuntime.StreamRunner.SystemPrompt); prompt != "" {
			th.History = replaceBaseSystemPrompt(th.History, sessionSystemPrompt(prompt, th.Instructions))
		}
	}
	history := cloneHistory(th.History)
	threadID := th.ID
	th.mu.Unlock()
	if threadRuntime.StreamRunner != nil {
		threadRuntime.StreamRunner.SynchronizeConversationUsage(history, s.latestProviderRetainedContextTokens(th.state, threadID))
	}
	return threadRuntime, nil
}

// refreshThreadGitAttribution closes a cross-runtime consistency gap for the
// global attribution toggle. Desktop workspaces and persistent named agents
// can outlive the app-server instance that changed the shared config file, so
// their cloned toolkits may carry a stale opt-out bit indefinitely. Reload the
// effective setting at turn admission, before any tool can create a commit;
// worker toolkits spawned by this turn then inherit the refreshed value.
func (s *Server) refreshThreadGitAttribution(threadRuntime *runtime.ThreadRuntime) error {
	if s == nil || s.rt == nil || threadRuntime == nil || threadRuntime.Toolkit == nil {
		return nil
	}
	cfg, _, err := s.rt.LoadEffectiveConfig()
	if err != nil {
		return fmt.Errorf("refresh git attribution setting: %w", err)
	}
	threadRuntime.Toolkit.SetGitAttributionEnabled(cfg.Agent.GitAttributionEnabledValue())
	return nil
}

func (s *Server) handleThreadCompactStart(ctx context.Context, req Request) error {
	binding, stateErr := s.rt.RetainState()
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()

	var params ThreadCompactStartParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	params.ThreadID = strings.TrimSpace(params.ThreadID)
	if params.ThreadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	th, err := s.ensureThreadLoaded(binding, params.ThreadID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	return s.startThreadCompactTurn(ctx, req, th, "")
}

func (s *Server) startThreadCompactTurn(ctx context.Context, req Request, th *threadState, displayPrompt string) error {
	if th == nil {
		return s.writeResponse(req.ID, nil, errors.New("thread not found"))
	}
	if err := s.refreshPluginGenerationIfChanged(); err != nil {
		if errors.Is(err, errPluginGenerationRefreshBusy) {
			err = threadExecutionBusyError(th.ID)
		}
		return s.writeResponse(req.ID, nil, err)
	}
	displayPrompt = strings.TrimSpace(displayPrompt)
	if displayPrompt == "" {
		displayPrompt = "/" + manualCompactSlashCommandName
	}
	displayMsg := providers.ChatMessage{Role: "user", Content: displayPrompt}
	th.mu.Lock()
	threadID := th.ID
	readOnly := th.ReadOnly
	running := th.running
	th.mu.Unlock()
	if readOnly {
		return s.writeResponse(req.ID, nil, errors.New("thread is read-only"))
	}
	if running {
		return s.writeResponse(req.ID, nil, fmt.Errorf("thread %q already has a running turn", threadID))
	}
	turnID := session.NewID()
	turnCtx, cancel := context.WithCancel(ctx)
	now := time.Now().UTC()
	th.mu.Lock()
	if th.ReadOnly {
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, errors.New("thread is read-only"))
	}
	if th.running {
		threadID = th.ID
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, fmt.Errorf("thread %q already has a running turn", threadID))
	}
	acquired, err := s.tryAcquireThreadExecutionLeaseLocked(th)
	if err != nil {
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, err)
	}
	if !acquired {
		threadID = th.ID
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, threadExecutionBusyError(threadID))
	}
	if err := s.refreshDurableThreadHistoryLocked(th); err != nil {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, err)
	}
	if th.ReadOnly {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, errors.New("thread is read-only"))
	}
	th.mu.Unlock()

	// Runtime construction and restoration must use the durable snapshot read
	// under this admission lease. A resumed app-server may otherwise compact
	// stale history or reuse a toolkit rooted at metadata another owner changed.
	threadRuntime, err := s.ensureThreadRuntimeAfterAdmission(th)
	if err != nil {
		th.mu.Lock()
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, err)
	}

	th.mu.Lock()
	if err := s.requireUserHostSessionOwnerLocked(th); err != nil {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, err)
	}
	if th.ReadOnly {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, errors.New("thread is read-only"))
	}
	if th.running {
		threadID = th.ID
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return s.writeResponse(req.ID, nil, fmt.Errorf("thread %q already has a running turn", threadID))
	}
	history := cloneHistory(th.History)
	th.cancel = cancel
	turn := th.startCompactTurnLocked(turnID, displayMsg, now)
	turnRuntime := turnRuntimeSnapshotLocked(th)
	th.currentExecutionRunID = turnRuntime.ExecutionRunID
	turnRuntime.ForceCompact = true
	turnRuntime.CompactOnly = true
	turnRuntime.HistoryBaselineSeq = th.historyHeadSeq
	threadID = th.ID
	th.mu.Unlock()
	started := startedThreadTurn{
		ctx:     turnCtx,
		cancel:  cancel,
		turnID:  turnID,
		turn:    turn,
		runtime: turnRuntime,
		history: history,
	}
	launch, accepted := s.reserveBackgroundWithState(th.state, func(binding *runtime.State) {
		s.runTurn(binding, turnCtx, th, threadRuntime, turnID, turnRuntime, history)
	})
	if !accepted {
		abortStartedThreadTurn(th, started, errServerClosed)
		return s.writeResponse(req.ID, nil, errServerClosed)
	}
	defer launch.Cancel()

	if err := s.writeResponse(req.ID, ThreadCompactStartResult{Turn: turn}, nil); err != nil {
		abortStartedThreadTurn(th, started, err)
		return err
	}
	if err := s.notifyTurnStarted(th, TurnStartedNotification{
		ThreadID: threadID,
		Turn:     turn,
	}); err != nil {
		abortStartedThreadTurn(th, started, err)
		return err
	}

	launch.Commit()
	return nil
}

func (s *Server) handleTurnQueue(ctx context.Context, req Request) error {
	var params TurnQueueParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	params.ThreadID = strings.TrimSpace(params.ThreadID)
	req.timing = req.timing.forThread(params.ThreadID)
	params.Prompt = strings.TrimSpace(params.Prompt)
	if params.ThreadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	phaseStarted := req.timing.now()
	binding, _, stateErr := s.retainUserThreadExecutionState(params.ThreadID, false)
	req.timing.span("queue_state", phaseStarted)
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	phaseStarted = req.timing.now()
	images, err := normalizeTurnStartImages(params.Images)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	files, err := normalizeTurnStartFiles(params.Files)
	req.timing.span("queue_attachment_normalize", phaseStarted)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if params.Prompt == "" && len(images) == 0 && len(files) == 0 {
		return s.writeResponse(req.ID, nil, errors.New("prompt or attachment is required"))
	}
	if isManualCompactPrompt(params.Prompt) {
		if len(images) > 0 || len(files) > 0 {
			return s.writeResponse(req.ID, nil, errors.New("compact does not accept attachments"))
		}
		return s.writeResponse(req.ID, nil, errors.New("compact cannot be queued; wait for the current turn to finish"))
	}
	phaseStarted = req.timing.now()
	th, err := s.ensureThreadLoaded(binding, params.ThreadID)
	req.timing.span("queue_thread_load", phaseStarted)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	phaseStarted = req.timing.now()
	permissions, err := s.resolveThreadTurnPermissions(th, params.PermissionMode)
	req.timing.span("queue_permissions", phaseStarted)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	th.mu.Lock()
	readOnly := th.ReadOnly
	th.mu.Unlock()
	if readOnly {
		return s.writeResponse(req.ID, nil, errors.New("thread is read-only"))
	}
	queueID := strings.TrimSpace(params.ClientID)
	if queueID == "" {
		queueID = session.NewID()
	}
	phaseStarted = req.timing.now()
	msg, err := s.userMessageWithInputImages(ctx, params.ThreadID, params.Prompt, images, files, params.Images, params.ContentParts)
	req.timing.span("queue_input_prepare", phaseStarted)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	msg.ClientID = queueID
	if !params.Hold {
		phaseStarted = req.timing.now()
		if err := s.takeSessionControlForInput(binding, params.ThreadID, req.timing); err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		req.timing.span("queue_session_control", phaseStarted)
	}
	entry := queuedTurn{timing: req.timing, id: queueID, msg: msg, snapshot: turnRuntimeSnapshot{}.withPermissions(permissions), origin: session.HeldUserWorkOriginQueue}
	if !params.Hold {
		entry.resumeActivities, err = s.rt.ActivityRegistry.PrepareRun(params.ThreadID)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
	}
	entry.snapshot.AdmissionPrincipal, _ = principal.FromContext(ctx)
	entry.snapshot.AdmissionDelegation = access.DelegationFromContext(ctx)
	entry.snapshot.AdmissionAuthorization = runtime.CaptureExecutionAuthorization(ctx)
	entry.snapshot.PermissionExplicit = params.PermissionMode != nil
	entry.snapshot.ForceCompact = isManualCompactPrompt(params.Prompt)
	entry.snapshot.ActiveDocument = cloneActiveDocument(params.ActiveDocument)
	criticalTiming := req.timing.buffered()
	defer criticalTiming.flush()
	phaseStarted = req.timing.now()
	th.mu.Lock()
	criticalTiming.span("queue_thread_mutex_wait", phaseStarted)
	for _, pendingSteer := range th.pendingSteers {
		if strings.TrimSpace(pendingSteer.ClientID) == queueID {
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, errors.New("client_id is already pending as steering input"))
		}
	}
	hold := th.interrupting || params.Hold
	var enqueued bool
	if th.PersistHistory {
		entry, enqueued, err = s.acceptQueuedUserTurn(binding, params.ThreadID, entry, hold, criticalTiming)
	} else if hold {
		err = errors.New("held input requires a persistent conversation")
	} else {
		enqueued = s.enqueueQueuedUserTurn(params.ThreadID, entry)
		if !enqueued {
			var found bool
			entry, found = s.findQueuedUserTurn(params.ThreadID, queueID)
			if !found {
				err = errQueuedTurnCancelled
			}
		}
	}
	th.mu.Unlock()
	criticalTiming.flush()
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	queued := queuedTurnSummary(params.ThreadID, entry)
	if err := s.writeResponse(req.ID, TurnQueueResult{Queued: queued}, nil); err != nil {
		return err
	}
	if enqueued {
		_ = s.writeNotification(NotificationTurnQueued, TurnQueuedNotification{
			Queued: queued, Message: heldUserMessageSummary(params.ThreadID, entry),
		})
		s.kickQueuedTurnDrain(binding, params.ThreadID)
	} else if held, err := s.loadHeldUserTurns(binding, params.ThreadID); err == nil {
		s.notifyHeldUserTurns(params.ThreadID, held)
	}
	return nil
}

func (s *Server) handleTurnUpdateQueued(ctx context.Context, req Request) error {
	var params TurnUpdateQueuedParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	params.ThreadID = strings.TrimSpace(params.ThreadID)
	params.QueueID = strings.TrimSpace(params.QueueID)
	params.Prompt = strings.TrimSpace(params.Prompt)
	if params.ThreadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	if params.QueueID == "" {
		return s.writeResponse(req.ID, nil, errors.New("queue_id is required"))
	}
	binding, _, stateErr := s.retainUserThreadExecutionState(params.ThreadID, false)
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	images, err := normalizeTurnStartImages(params.Images)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	files, err := normalizeTurnStartFiles(params.Files)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if params.Prompt == "" && len(images) == 0 && len(files) == 0 {
		return s.writeResponse(req.ID, nil, errors.New("prompt or attachment is required"))
	}
	th, err := s.ensureThreadLoaded(binding, params.ThreadID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	th.mu.Lock()
	readOnly := th.ReadOnly
	for _, steer := range th.pendingSteers {
		if steer.ClientID == params.QueueID {
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, errors.New("requeue steering input before editing it"))
		}
	}
	th.mu.Unlock()
	if readOnly {
		return s.writeResponse(req.ID, nil, errors.New("thread is read-only"))
	}

	msg, err := s.userMessageWithInputImages(ctx, params.ThreadID, params.Prompt, images, files, params.Images, params.ContentParts)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	updated, ok, err := s.updateAcceptedQueuedTurn(binding, params.ThreadID, params.QueueID, msg)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	var held []queuedTurn
	if !ok {
		updated, held, ok, err = s.updateHeldUserTurn(binding, params.ThreadID, params.QueueID, msg)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
	}
	result := TurnUpdateQueuedResult{OK: ok}
	if ok {
		result.Queued = queuedTurnSummary(params.ThreadID, updated)
	}
	if err := s.writeResponse(req.ID, result, nil); err != nil {
		return err
	}
	if ok && held != nil {
		s.notifyHeldUserTurns(params.ThreadID, held)
	}
	return nil
}

func (s *Server) handleTurnDequeue(req Request) error {
	var params TurnDequeueParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	threadID := strings.TrimSpace(params.ThreadID)
	queueID := strings.TrimSpace(params.QueueID)
	if threadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	if queueID == "" {
		return s.writeResponse(req.ID, nil, errors.New("queue_id is required"))
	}
	binding, _, stateErr := s.retainUserThreadExecutionState(threadID, false)
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	persist := true
	if th := s.threadForState(binding, threadID); th != nil {
		th.mu.Lock()
		persist = th.PersistHistory
		th.mu.Unlock()
	}
	removedTurn, removed, err := s.cancelQueuedUserTurn(binding, threadID, queueID, persist)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	held, err := s.loadHeldUserTurns(binding, threadID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if err := s.writeResponse(req.ID, OKResult{OK: removed}, nil); err != nil {
		return err
	}
	if removed {
		s.notifyPluginTurnDiscarded(binding, threadID, removedTurn, "queued turn was removed")
		_ = s.writeNotification(NotificationTurnDequeued, TurnDequeuedNotification{
			ThreadID: threadID,
			QueueID:  queueID,
		})
		if held != nil {
			s.notifyHeldUserTurns(threadID, held)
		}
	}
	return nil
}

// This refusal is definitely pre-admission; clients may queue the same input.
var errIsolatedTurnRequiresQueue = errors.New("this turn is isolated; queue the message or stop the turn before sending")

func (s *Server) handleTurnSteer(ctx context.Context, req Request) error {
	var params TurnSteerParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if hasPluginReferences(params.ContentParts) {
		return s.writeResponse(req.ID, nil, errors.New("queue plugin references for the next turn so its tools and account can be validated before execution"))
	}
	params.ThreadID = strings.TrimSpace(params.ThreadID)
	params.Prompt = strings.TrimSpace(params.Prompt)
	params.ExpectedTurnID = strings.TrimSpace(params.ExpectedTurnID)
	if params.ThreadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	binding, _, stateErr := s.retainUserThreadExecutionState(params.ThreadID, false)
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	images, err := normalizeTurnStartImages(params.Images)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	files, err := normalizeTurnStartFiles(params.Files)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if params.Prompt == "" && len(images) == 0 && len(files) == 0 {
		return s.writeResponse(req.ID, nil, errors.New("prompt or attachment is required"))
	}
	th, err := s.ensureThreadLoaded(binding, params.ThreadID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	clientID := strings.TrimSpace(params.ClientID)
	if clientID == "" {
		clientID = session.NewID()
	}
	heldTurn, isHeld, err := s.findHeldUserTurn(binding, params.ThreadID, clientID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	if isHeld && heldTurn.deliveryUnconfirmed {
		return s.writeResponse(req.ID, nil, session.ErrHeldUserWorkUnconfirmed)
	}
	// Reject an obsolete UI submission before it revokes automatic management.
	// The admission checks below still run after the control transition.
	th.mu.Lock()
	if !isHeld || th.running {
		err = th.validateSteerTargetLocked(params.ExpectedTurnID)
	}
	th.mu.Unlock()
	if err != nil {
		if isHeld && errors.Is(err, errIsolatedTurnRequiresQueue) {
			err = errors.New("this turn is isolated; resume the original held input separately")
		}
		return s.writeResponse(req.ID, nil, err)
	}
	// Skill resolution can acquire the thread runtime; keep it outside the admission lock.
	var steerMsg providers.ChatMessage
	if !isHeld {
		steerMsg, err = s.userMessageWithInputImages(ctx, params.ThreadID, params.Prompt, images, files, params.Images, params.ContentParts)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
	}
	if err := s.takeSessionControlForInput(binding, params.ThreadID); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}

	th.mu.Lock()
	if s.isCancelledPendingSubmission(params.ThreadID, clientID, session.HeldUserWorkOriginSteer) {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, errors.New("steer submission was cancelled before arrival"))
	}
	if isHeld && th.interrupting {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, errors.New("interrupted turn is still stopping"))
	}
	if !th.running || th.currentTurn == "" {
		th.mu.Unlock()
		if !isHeld {
			return s.writeResponse(req.ID, nil, errors.New("no active turn to steer"))
		}
		heldTurn.resumeActivities, err = s.rt.ActivityRegistry.PrepareRun(params.ThreadID)
		if err != nil {
			return s.writeResponse(req.ID, nil, err)
		}
		started, startErr := s.startQueuedTurn(binding, context.Background(), params.ThreadID, heldTurn)
		if startErr != nil {
			return s.writeResponse(req.ID, nil, startErr)
		}
		if !started {
			return s.writeResponse(req.ID, nil, errors.New("held message could not start"))
		}
		th.mu.Lock()
		turnID := th.currentTurn
		delivery, _ := s.steerDeliveryModeLocked(th)
		th.mu.Unlock()
		if remaining, err := s.loadHeldUserTurns(binding, params.ThreadID); err == nil {
			s.notifyHeldUserTurns(params.ThreadID, remaining)
		}
		return s.writeResponse(req.ID, TurnSteerResult{TurnID: turnID, Delivery: delivery}, nil)
	}
	if err := th.validateSteerTargetLocked(params.ExpectedTurnID); err != nil {
		th.mu.Unlock()
		if isHeld && errors.Is(err, errIsolatedTurnRequiresQueue) {
			err = errors.New("this turn is isolated; resume the original held input separately")
		}
		return s.writeResponse(req.ID, nil, err)
	}
	turnID := th.currentTurn
	delivery, interruptRestart := s.steerDeliveryModeLocked(th)
	joiningRestart := interruptRestart && th.interrupting
	if joiningRestart {
		// The stop is already in flight; this input joins its held set.
		interruptRestart = false
	}
	for _, pendingSteer := range th.pendingSteers {
		if strings.TrimSpace(pendingSteer.ClientID) == clientID {
			th.mu.Unlock()
			if interruptRestart || joiningRestart {
				delivery = "interrupt_restart"
			}
			return s.writeResponse(req.ID, TurnSteerResult{TurnID: turnID, Delivery: delivery}, nil)
		}
	}
	steerDocument := params.ActiveDocument
	if isHeld {
		steerMsg = heldTurn.msg
		steerDocument = heldTurn.snapshot.ActiveDocument
	}
	steerMsg.ClientID = clientID
	steerMsg.Steered = true
	steerEntry := queuedTurn{id: clientID, msg: steerMsg, snapshot: turnRuntimeSnapshotLocked(th), origin: session.HeldUserWorkOriginSteer, durable: th.PersistHistory}
	steerEntry.snapshot.ActiveDocument = cloneActiveDocument(steerDocument)
	if isHeld {
		steerEntry.snapshot = heldTurn.snapshot
		err = s.persistUpdatedUserTurn(binding, params.ThreadID, heldTurn, steerEntry)
	} else if th.PersistHistory {
		var accepted bool
		accepted, err = s.persistAcceptedUserTurn(binding, params.ThreadID, steerEntry)
		if err == nil && !accepted {
			err = errors.New("client_id is already accepted; resume the held input")
		}
	}
	if err != nil {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, err)
	}
	removedQueuedTurn, removedQueued := s.removeQueuedUserTurn(params.ThreadID, clientID)
	th.pendingSteers = append(th.pendingSteers, steerMsg)
	th.signalSteerWakeLocked()
	// Only explicit human steering closes the visible model stream. Generated
	// completions and plugin mailbox input keep their next-boundary behavior.
	th.signalModelPreemptLocked()
	th.steerDocumentOverrides = append(th.steerDocumentOverrides, activeDocumentOverride{
		steerID: clientID, document: cloneActiveDocument(steerDocument),
	})
	th.applyLatestSteerDocumentOverrideLocked()
	if interruptRestart {
		th.interruptResumeTurnID = turnID
		if !slices.Contains(th.interruptResumeSteerIDs, clientID) {
			th.interruptResumeSteerIDs = append(th.interruptResumeSteerIDs, clientID)
		}
	}
	th.mu.Unlock()
	if removedQueued {
		s.notifyPluginTurnDiscarded(binding, params.ThreadID, removedQueuedTurn, "queued turn was converted to steering input")
		_ = s.writeNotification(NotificationTurnDequeued, TurnDequeuedNotification{
			ThreadID: params.ThreadID,
			QueueID:  clientID,
		})
	}
	if isHeld {
		if remaining, err := s.loadHeldUserTurns(binding, params.ThreadID); err == nil {
			s.notifyHeldUserTurns(params.ThreadID, remaining)
		}
	}
	_ = s.writeNotification(NotificationTurnSteered, TurnSteeredNotification{
		Message: heldUserMessageSummary(params.ThreadID, queuedTurn{
			id: clientID, msg: steerMsg,
			snapshot: turnRuntimeSnapshot{ActiveDocument: cloneActiveDocument(steerDocument)},
			origin:   session.HeldUserWorkOriginSteer,
		}),
	})
	result := TurnSteerResult{TurnID: turnID, Delivery: delivery}
	if joiningRestart {
		result.Delivery = "interrupt_restart"
	}
	if interruptRestart {
		// The engine cannot take input mid-turn; stopping it and resuming the
		// same native session with this message is its steering path. The held
		// input rejoins the queue when the interrupted turn settles.
		turnActive, interruptErr := s.interruptThreadExecution(binding, params.ThreadID, "", turnID)
		if interruptErr != nil {
			providers.DebugLogf("interrupt for steering thread %q: %v", params.ThreadID, interruptErr)
		}
		if turnActive {
			result.Delivery = "interrupt_restart"
		} else {
			th.mu.Lock()
			if th.interruptResumeTurnID == turnID {
				th.interruptResumeTurnID = ""
				th.interruptResumeSteerIDs = nil
			}
			th.mu.Unlock()
		}
	}
	return s.writeResponse(req.ID, result, nil)
}

func (th *threadState) validateSteerTargetLocked(expectedTurnID string) error {
	if !th.running || th.currentTurn == "" {
		return errors.New("no active turn to steer")
	}
	if expectedTurnID == "" {
		return errors.New("expected_turn_id is required")
	}
	if expectedTurnID != th.currentTurn {
		return fmt.Errorf("expected active turn id `%s` but found `%s`", expectedTurnID, th.currentTurn)
	}
	if th.currentTurnIsolated {
		return errIsolatedTurnRequiresQueue
	}
	if th.currentTurnKind == TurnKindCompact {
		return errors.New("cannot steer a compact turn")
	}
	return nil
}

func (th *threadState) signalSteerWakeLocked() {
	if th.steerWake == nil {
		th.steerWake = make(chan struct{})
	}
	if !th.steerWakeClosed {
		close(th.steerWake)
		th.steerWakeClosed = true
	}
}

func (th *threadState) resetSteerWakeLocked() {
	if th.steerWake == nil || th.steerWakeClosed {
		th.steerWake = make(chan struct{})
		th.steerWakeClosed = false
	}
}

func (th *threadState) steerWaitInterrupt() <-chan struct{} {
	th.mu.Lock()
	defer th.mu.Unlock()
	if th.steerWake == nil {
		th.steerWake = make(chan struct{})
	}
	return th.steerWake
}

func (th *threadState) signalModelPreemptLocked() {
	if th.modelPreemptWake == nil {
		th.modelPreemptWake = make(chan struct{})
	}
	if !th.modelPreemptClosed {
		close(th.modelPreemptWake)
		th.modelPreemptClosed = true
	}
}

func (th *threadState) resetModelPreemptLocked() {
	if th.modelPreemptWake == nil || th.modelPreemptClosed {
		th.modelPreemptWake = make(chan struct{})
		th.modelPreemptClosed = false
	}
}

func (th *threadState) modelPreemptInterrupt() <-chan struct{} {
	th.mu.Lock()
	defer th.mu.Unlock()
	if th.modelPreemptWake == nil {
		th.modelPreemptWake = make(chan struct{})
	}
	return th.modelPreemptWake
}

func (s *Server) steerAgentCompletion(binding *runtime.State, threadID, resultID string, msg providers.ChatMessage) bool {
	if s == nil || s.closed.Load() {
		return false
	}
	threadID = strings.TrimSpace(threadID)
	if threadID == "" || !chatMessageHasUserPayload(msg) {
		return false
	}
	th := s.threadForState(binding, threadID)
	if th == nil || !canResumeAgentCompletionThread(th) {
		return false
	}
	th.mu.Lock()
	answered := agentCompletionMarkerAnswered(th.History, resultID)
	th.mu.Unlock()
	if answered {
		// Admission reconciles a saved answer without another model request.
		return false
	}
	if s.completionDeliveryPaused(th, []string{resultID}, nil) {
		return true
	}
	th.mu.Lock()
	defer th.mu.Unlock()
	if !th.running || th.currentTurn == "" || th.currentTurnKind == TurnKindCompact || th.currentTurnIsolated {
		return false
	}
	// A previous turn may have saved its answer while the pause gate ran.
	if agentCompletionMarkerAnswered(th.History, resultID) {
		return false
	}
	clientID := agentCompletionClientIDForResult(resultID)
	if clientID != "" {
		for _, existing := range th.pendingSteers {
			if existing.ClientID == clientID {
				return true
			}
		}
	}
	if strings.TrimSpace(msg.Role) == "" {
		msg.Role = "user"
	}
	msg.Steered = true
	msg.ClientID = clientID
	th.pendingSteers = append(th.pendingSteers, msg)
	return true
}

func (s *Server) handleTurnUnsteer(req Request) error {
	var params TurnUnsteerParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	threadID := strings.TrimSpace(params.ThreadID)
	steerID := strings.TrimSpace(params.SteerID)
	if threadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	if steerID == "" {
		return s.writeResponse(req.ID, nil, errors.New("steer_id is required"))
	}
	binding, _, stateErr := s.retainUserThreadExecutionState(threadID, false)
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	th := s.threadForState(binding, threadID)
	if th == nil {
		return s.writeResponse(req.ID, nil, fmt.Errorf("thread %q not found", threadID))
	}
	th.mu.Lock()
	if th.nativeSteerInFlight == steerID {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, session.ErrHeldUserWorkUnconfirmed)
	}
	removedDurable := false
	if s.rt != nil && th.PersistHistory {
		var cancelErr error
		removedDurable, cancelErr = binding.Sessions.CancelHeldUserWork(threadID, steerID, session.HeldUserWorkOriginSteer)
		if cancelErr != nil {
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, cancelErr)
		}
	}
	removed := th.removePendingSteerLocked(steerID)
	removedLive := removed
	removed = removed || removedDurable
	if removed {
		th.removeSteerDocumentOverrideLocked(steerID)
	}
	th.mu.Unlock()
	held, err := s.loadHeldUserTurns(binding, threadID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}

	if removed && held != nil {
		s.notifyHeldUserTurns(threadID, held)
	}
	if !removed {
		s.recordCancelledPendingSubmission(threadID, steerID, session.HeldUserWorkOriginSteer)
	}
	if removedLive {
		_ = s.writeNotification(NotificationTurnUnsteered, TurnUnsteeredNotification{
			ThreadID: threadID, SteerID: steerID,
		})
	}
	return s.writeResponse(req.ID, OKResult{OK: removed}, nil)
}

func (s *Server) handleTurnRequeue(req Request) error {
	var params TurnRequeueParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	threadID := strings.TrimSpace(params.ThreadID)
	steerID := strings.TrimSpace(params.SteerID)
	if threadID == "" {
		return s.writeResponse(req.ID, nil, errors.New("thread_id is required"))
	}
	if steerID == "" {
		return s.writeResponse(req.ID, nil, errors.New("steer_id is required"))
	}
	binding, _, stateErr := s.retainUserThreadExecutionState(threadID, false)
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()
	th, err := s.ensureThreadLoaded(binding, threadID)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}

	th.mu.Lock()
	if th.nativeSteerInFlight == steerID {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, session.ErrHeldUserWorkUnconfirmed)
	}
	if held, found, err := s.findHeldUserTurn(binding, threadID, steerID); err != nil {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, err)
	} else if found && held.deliveryUnconfirmed {
		th.mu.Unlock()
		return s.writeResponse(req.ID, nil, session.ErrHeldUserWorkUnconfirmed)
	}
	document := th.steerDocumentOverrideLocked(steerID)
	steerIndex := -1
	for index, pending := range th.pendingSteers {
		if strings.TrimSpace(pending.ClientID) == steerID {
			steerIndex = index
			break
		}
	}
	var durableEntry *queuedTurn
	if steerIndex >= 0 && s.rt != nil && th.PersistHistory {
		entry := queuedTurn{id: steerID, msg: th.pendingSteers[steerIndex], snapshot: turnRuntimeSnapshot{ActiveDocument: document}, origin: session.HeldUserWorkOriginQueue, durable: true}
		held, found, loadErr := s.findHeldUserTurn(binding, threadID, steerID)
		if loadErr != nil {
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, loadErr)
		}
		if found {
			// Another window may have edited the accepted steer. Switching
			// modes preserves that canonical input, not this owner's cache.
			entry = held
		}
		entry.origin = session.HeldUserWorkOriginQueue
		entry.msg.Steered = false
		var persistErr error
		if found {
			persistErr = s.persistUpdatedUserTurn(binding, threadID, held, entry)
		} else {
			// Legacy/non-durable callers may have a pending steer without a row.
			var accepted bool
			accepted, persistErr = s.persistAcceptedUserTurn(binding, threadID, entry)
			if persistErr == nil && !accepted {
				persistErr = errors.New("accepted input changed before requeue; review the held message")
			}
		}
		if persistErr != nil {
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, persistErr)
		}
		durableEntry = &entry
	}
	msg, removed := th.takePendingSteerLocked(steerID)
	if removed {
		msg.Steered = false
		entry := queuedTurn{
			id:       steerID,
			msg:      msg,
			snapshot: turnRuntimeSnapshot{ActiveDocument: document},
			origin:   session.HeldUserWorkOriginQueue,
			durable:  s.rt != nil && th.PersistHistory,
		}
		if durableEntry != nil {
			entry = *durableEntry
		}
		if !s.enqueueRequeuedUserTurn(threadID, entry) {
			msg.Steered = true
			if steerIndex < 0 || steerIndex > len(th.pendingSteers) {
				th.pendingSteers = append(th.pendingSteers, msg)
			} else {
				th.pendingSteers = append(th.pendingSteers, providers.ChatMessage{})
				copy(th.pendingSteers[steerIndex+1:], th.pendingSteers[steerIndex:])
				th.pendingSteers[steerIndex] = msg
			}
			th.mu.Unlock()
			return s.writeResponse(req.ID, nil, errors.New("pending steer could not be requeued"))
		}
		th.removeSteerDocumentOverrideLocked(steerID)
		th.mu.Unlock()
		queued := queuedTurnSummary(threadID, entry)
		if err := s.writeResponse(req.ID, TurnRequeueResult{OK: true, State: "queued", Queued: queued}, nil); err != nil {
			return err
		}
		_ = s.writeNotification(NotificationTurnQueued, TurnQueuedNotification{
			Queued: queued, Message: heldUserMessageSummary(threadID, entry),
		})
		s.kickQueuedTurnDrain(binding, threadID)
		return nil
	}
	th.mu.Unlock()

	if queued, ok := s.findQueuedUserTurn(threadID, steerID); ok {
		return s.writeResponse(req.ID, TurnRequeueResult{
			OK: true, State: "queued", Queued: queuedTurnSummary(threadID, queued),
		}, nil)
	}
	return s.writeResponse(req.ID, TurnRequeueResult{OK: false, State: "consumed"}, nil)
}

func (s *Server) ensureThreadRuntime(th *threadState) (*runtime.ThreadRuntime, error) {
	if th == nil {
		return nil, errors.New("thread is required")
	}
	if s == nil || s.closed.Load() {
		return nil, errServerClosed
	}
	// A correct CWD alone is insufficient: configuration, plugins and artifacts
	// belong to the host runtime. Fence every admission, including user takeover
	// of a managed session and reuse of a runtime cached before rerouting.
	th.mu.Lock()
	boundProject := th.WorkspaceID != ""
	engineID := agentengine.NormalizeEngineID(th.EngineID)
	binding := session.Session{WorkspaceID: th.WorkspaceID, CWD: th.CWD, WorktreeBaseRepo: th.WorktreeBaseRepo}
	th.mu.Unlock()
	if boundProject {
		root, id, err := s.sessionWorkspace(binding)
		if err != nil {
			return nil, err
		}
		if !s.ownsSessionWorkspace(root, id) {
			return nil, errors.New("session must execute in its bound project runtime")
		}
	}
	// External loops still use a host-owned capability runtime. They do not
	// create a native model client or workers and cannot run remote tools.
	if !s.engineHasCapability(th, engineID, "host-managed-continuation") {
		if remote, err := s.rt.RemoteProcesses(th.ID); err != nil {
			return nil, err
		} else if remote != nil {
			return nil, errors.New("selected execution environment requires host-managed continuation")
		}
	}
	compositionID, err := s.rt.CheckSessionComposition(context.Background(), th.state, th.ID)
	if err != nil {
		return nil, err
	}
	th.mu.Lock()
	existing := th.execRuntime
	running := th.running
	var detached detachedThreadRuntime
	if existing != nil && !running {
		selectionMismatch := !s.threadRuntimeMatchesSelectionLocked(th, existing)
		workspaceMismatch := existing.Toolkit != nil && sessionWorkspacePath(existing.Toolkit.RootDir()) != sessionWorkspacePath(th.CWD)
		compositionMismatch := existing.CompositionID != compositionID
		pluginMismatch := compositionMismatch || !s.threadRuntimePluginGenerationMatches(th)
		// A generation belongs to live work, not the lifetime of a conversation.
		// Rebuild only after its turns and workers settle so tools, hooks and
		// worker closures move together. The history and session cache key stay;
		// changed model-facing definitions can invalidate the provider prefix.
		if th.pendingRuntimeReset || selectionMismatch || workspaceMismatch || pluginMismatch {
			if !threadRuntimeHasOutstandingWork(th.ID, existing) && s.activeExecutionRunID(th.ID) == "" {
				detached = detachThreadRuntimeLocked(th)
				existing = nil
			} else if compositionMismatch {
				th.mu.Unlock()
				return nil, errors.New("session composition changed while background work is running; retry after it settles")
			} else if workspaceMismatch {
				th.mu.Unlock()
				return nil, errors.New("session workspace changed while background agents are running; retry after they settle")
			} else if selectionMismatch {
				// The idle runtime was built for a different selection and
				// cannot be rebuilt while background agents still depend on
				// it. Failing admission is honest; silently running the old
				// model is not. A pending general-settings reset alone stays
				// deferred instead: the next admission that finds no
				// outstanding work consumes it.
				threadID := th.ID
				th.mu.Unlock()
				return nil, fmt.Errorf("model selection for thread %q changed while background agents are running; retry after they settle", threadID)
			}
		}
	}
	history := cloneHistory(th.History)
	rootDir := th.CWD
	modelProvider := th.ModelProvider
	model := th.Model
	modelVariant := th.ModelVariant
	modelEffort := th.ModelEffort
	speed := th.Speed
	permissionMode := th.PermissionMode
	th.mu.Unlock()
	if detached.runtime != nil || detached.subscription != nil {
		s.releaseDetachedThreadRuntime(detached)
	}
	if existing != nil {
		return existing, nil
	}
	if s.rt == nil {
		return nil, errors.New("runtime session is required")
	}
	browserWorkdir := firstNonEmpty(rootDir, s.rt.RootDir)
	selection := runtime.ThreadModelSelection{
		Provider:       modelProvider,
		Model:          model,
		Variant:        modelVariant,
		Effort:         modelEffort,
		Speed:          speed,
		PermissionMode: permissionMode,
	}
	var threadRuntime *runtime.ThreadRuntime
	if s.engineHasCapability(th, engineID, "host-managed-continuation") {
		threadRuntime, err = s.rt.NewThreadRuntimeForState(th.state, th.ID, browserWorkdir, selection)
	} else {
		threadRuntime, err = s.rt.NewThreadCapabilityRuntimeForState(th.state, th.ID, browserWorkdir, selection)
	}
	if errors.Is(err, runtime.ErrThreadProviderUnavailable) {
		// Draft selections arrive through thread/start, not config/model/update.
		// Register a discovered connection before treating the pin as removed.
		cfg, _, loadErr := s.rt.LoadEffectiveConfig()
		if loadErr != nil {
			return nil, loadErr
		}
		cfg, registerErr := s.registerDiscoveredProvider(cfg, modelProvider)
		if registerErr != nil {
			return nil, registerErr
		}
		// Another app server may have registered it since the failed build.
		if _, _, resolveErr := cfg.ResolveProvider(modelProvider); resolveErr == nil {
			threadRuntime, err = s.rt.NewThreadRuntimeForState(th.state, th.ID, browserWorkdir, selection)
		}
	}
	if errors.Is(err, runtime.ErrThreadProviderUnavailable) {
		// The pinned provider was removed from config after this session
		// selected it. Self-heal the dead provider/model pair to the
		// workspace defaults so the turn proceeds instead of every send
		// failing on the dead pin.
		healed, healErr := s.healThreadSelectionForRemovedProvider(th)
		if healErr != nil {
			return nil, healErr
		}
		healedSelection := runtime.ThreadModelSelection{
			Provider:       healed.Provider,
			Model:          healed.Model,
			Variant:        healed.Variant,
			Effort:         healed.Effort,
			Speed:          healed.Speed,
			PermissionMode: healed.PermissionMode,
		}
		threadRuntime, err = s.rt.NewThreadRuntimeForState(th.state, th.ID, browserWorkdir, healedSelection)
	}
	if err != nil {
		if errors.Is(err, runtime.ErrStateGenerationChanged) {
			return nil, errors.Join(errRetryableTurnAdmission, err)
		}
		return nil, err
	}
	if err := s.configureSessionToolPolicy(th.state, th.ID, threadRuntime); err != nil {
		s.releaseDetachedThreadRuntime(detachedThreadRuntime{runtime: threadRuntime})
		return nil, err
	}
	th.mu.Lock()
	if th.Ephemeral && threadRuntime.StreamRunner != nil {
		threadRuntime.StreamRunner.DriverBindingStore = &th.ephemeralDriver
		threadRuntime.StreamRunner.DriverCheckpointStore = &th.ephemeralDriver
	}
	th.mu.Unlock()
	// Stamp the engine the thread is bound to onto the runtime. A cached
	// runtime keeps its original stamp; threads never silently switch.
	threadRuntime.EngineID = agentengine.NormalizeEngineID(th.EngineID)
	if threadRuntime.Toolkit != nil {
		// Inject the embedded-browser bridge for every thread here. The bridge
		// closure must carry this thread's id + workdir so tab operations route
		// to the desktop views keyed by (workdir, tab_id). Set once at runtime
		// creation; the existing-runtime fast path above keeps it attached.
		// A headless client cannot execute browser actions. Apply the negotiated
		// capability before the first request, preserving an explicit disable.
		if !s.supportsBrowserClient() {
			threadRuntime.Toolkit.SetBrowserEnabled(false)
		}
		threadRuntime.Toolkit.SetBrowserBridge(s.browserBridgeForThread(browserWorkdir, th.ID))
		threadRuntime.Toolkit.SetBrowserHostFinalize(s.supportsClientMethod(MethodBrowserFinalize) && s.supportsClientMethod(MethodBrowserTurnEnded))
		threadRuntime.Toolkit.SetOnSessionWorkspaceChanged(func(root string) error {
			if err := s.rebindThreadWorkspace(th.state, th.ID, root); err != nil {
				return err
			}
			threadRuntime.Toolkit.SetBrowserBridge(s.browserBridgeForThread(root, th.ID))
			return nil
		})
	}
	// A rebuilt runtime over existing history (resume/reopen) starts with an
	// empty usage tracker. Seed it only from provider-reported usage. A local
	// context_tokens marker can omit assistant and tool-call tokens; seeding
	// that partial total would block the pre-send reconcile.
	if threadRuntime.StreamRunner != nil && len(history) > 0 {
		if retained := s.latestProviderRetainedContextTokens(th.state, th.ID); retained > 0 {
			threadRuntime.StreamRunner.SeedConversationUsageBaseline(retained, len(history))
		}
	}
	if s.beforeRuntimeInstallForTest != nil {
		s.beforeRuntimeInstallForTest(threadRuntime)
	}
	sub := s.subscribeThreadRuntime(th.state, th.ID, threadRuntime)
	th.mu.Lock()
	if s.closed.Load() {
		th.mu.Unlock()
		s.releaseDetachedThreadRuntime(detachedThreadRuntime{runtime: threadRuntime, subscription: sub})
		return nil, errServerClosed
	}
	if th.execRuntime == nil {
		if threadRuntime.StreamRunner != nil {
			if prompt := strings.TrimSpace(threadRuntime.StreamRunner.SystemPrompt); prompt != "" {
				th.History = replaceBaseSystemPrompt(th.History, sessionSystemPrompt(prompt, th.Instructions))
			}
		}
		th.execRuntime = threadRuntime
		th.runtimeSubscription = sub
		th.onPluginLeaseQuiescent = func() {
			// Retirement joins subscriptions and finalizers, so the lease
			// release loop only schedules server-owned cleanup after unlocking.
			s.startBackground(s.retireIdlePluginRuntimes)
		}
		th.runtimePluginEpoch = s.pluginGenerationEpoch.Load()
		th.runtimePluginRevision = s.pluginRuntimeRevision.Load()
		th.mu.Unlock()
		if threadRuntime.AgentControl != nil {
			// Same-boot runtime replacement can recover workers immediately;
			// a pre-restart conversation waits for an admitted user choice.
			allowed := !th.PersistHistory || th.Visibility == pluginhost.SessionVisibilityPlugin || th.ParentID != "" || !th.CreatedAt.Before(s.recoveryBootAt)
			if !allowed {
				err := persistence.Update(context.Background(), th.state.Documents, func(tx *persistence.Tx) error {
					var rec restartRecoveryRecord
					_, err := tx.Get(restartRecoveryNamespace, th.ID, &rec)
					allowed = !rec.AllowedAt.Before(s.recoveryBootAt)
					return err
				})
				if err != nil {
					providers.DebugLogf("restart worker recovery gate for %q: %v", th.ID, err)
					allowed = false
				}
			}
			if allowed {
				threadRuntime.AgentControl.StartWorkerTerminalRecovery()
				threadRuntime.AgentControl.StartQueuedWork()
			}
			s.replayPendingAgentCompletions(th.state, th.ID, threadRuntime)
		}
		s.replayPendingProcessCompletions(th.state, th.ID, threadRuntime.AgentControl, threadRuntime.ProcessManager)
		return threadRuntime, nil
	}
	existing = th.execRuntime
	th.mu.Unlock()
	s.releaseDetachedThreadRuntime(detachedThreadRuntime{runtime: threadRuntime, subscription: sub})
	return existing, nil
}

// healThreadSelectionForRemovedProvider repins a thread whose stored
// selection can no longer be built (its provider was removed from config) to
// the workspace default provider/model, persists the heal, and broadcasts the
// new selection so the composer stops showing the dead provider. Only the
// dead provider/model pair is healed: the thread's own variant/effort/
// permission pins survive, because sourcing them from the live workspace
// would silently widen a read_only pin to the workspace mode and, under an
// exec --permission-mode override, persist the never-persisted process
// override into the session row. Persist and notify are best-effort: the heal
// exists to unblock the turn. Speed survives only when the replacement model
// supports it, just as it does when explicitly switching models.
func (s *Server) healThreadSelectionForRemovedProvider(th *threadState) (session.RuntimeSelection, error) {
	if th.PersistHistory {
		selected, found, err := th.state.Sessions.Find(th.ID)
		if err != nil {
			return session.RuntimeSelection{}, err
		}
		if found && selected.ModelSelectionApplyAt == "next_step" {
			return session.RuntimeSelection{}, fmt.Errorf("%w: explicit next-step selection %s/%s requires an available provider", runtime.ErrThreadProviderUnavailable, selected.Provider, selected.Model)
		}
	}
	defaults := s.currentSessionRuntimeSelection()
	cfg, _, err := s.rt.LoadEffectiveConfig()
	if err != nil {
		return session.RuntimeSelection{}, err
	}
	provider, name, err := cfg.ResolveProvider(defaults.Provider)
	if err != nil {
		return session.RuntimeSelection{}, err
	}
	_, provider = modelcatalog.EnrichProvider(name, provider, defaults.Model)
	supportsFast, _ := modelvariant.SpeedSupport(provider, defaults.Model)
	th.mu.Lock()
	healed := session.RuntimeSelection{
		Provider:       defaults.Provider,
		Model:          defaults.Model,
		Variant:        strings.TrimSpace(th.ModelVariant),
		Effort:         strings.TrimSpace(th.ModelEffort),
		Speed:          th.Speed,
		ModelOptions:   th.ModelOptions,
		PermissionMode: strings.TrimSpace(th.PermissionMode),
		ApproveForMe:   th.ApproveForMe,
	}
	if !supportsFast {
		healed.Speed = ""
	}
	applyThreadRuntimeSelection(th, healed)
	persist := th.PersistHistory
	thread := th.snapshotLocked()
	th.mu.Unlock()
	if persist {
		if _, err := th.state.Sessions.SetRuntimeSelection(th.ID, healed); err != nil {
			providers.DebugLogf("persist healed runtime selection for thread %q: %v", th.ID, err)
		}
	}
	if err := s.notifyThreadUpdated(th.state, thread); err != nil {
		providers.DebugLogf("notify healed runtime selection for thread %q: %v", th.ID, err)
	}
	return healed, nil
}

// threadRuntimeMatchesSelectionLocked reports whether an idle cached runtime
// was built for the thread's current model selection. Another app-server
// process can repin the session between turns; admission refreshes th.* from
// disk, and this single chokepoint keeps a reused runtime from ever running a
// model it was not built for. Permission mode is deliberately not compared:
// it is re-resolved and applied to the toolkit on every turn, so a stale
// runtime never runs stale permissions and a permission-only rebuild would
// churn the prompt cache for nothing. Callers hold th.mu.
func (s *Server) threadRuntimeMatchesSelectionLocked(th *threadState, existing *runtime.ThreadRuntime) bool {
	if th == nil || existing == nil {
		return false
	}
	got := existing.Selection
	if got == (runtime.ThreadModelSelection{}) {
		// An unstamped runtime was hand-wired (test fixtures) rather than
		// built through NewThreadRuntimeForRootModel; there is no build-time
		// selection to compare against.
		return true
	}
	got.PermissionMode = ""
	want := runtime.ThreadModelSelection{
		Provider: strings.TrimSpace(th.ModelProvider),
		Model:    strings.TrimSpace(th.Model),
		Variant:  strings.TrimSpace(th.ModelVariant),
		Effort:   strings.TrimSpace(th.ModelEffort),
		Speed:    th.Speed,
	}
	return got == want
}

func (s *Server) replayPendingAgentCompletions(binding *runtime.State, threadID string, threadRuntime *runtime.ThreadRuntime) {
	if s == nil || threadRuntime == nil || threadRuntime.AgentControl == nil {
		return
	}
	pending, err := threadRuntime.AgentControl.PendingRootAgentCompletions()
	if err != nil {
		providers.DebugLogf("restore pending agent completions for thread %q: %v", threadID, err)
		return
	}
	for _, completion := range pending {
		msg := threadRuntime.AgentControl.AgentCompletionChatMessage(completion.Snapshot, agentthread.RootPath)
		consumer, _ := threadRuntime.AgentControl.AgentResultDeliveryConsumer(completion.ResultID)
		if consumer != "" {
			continue
		}
		if s.steerAgentCompletion(binding, threadID, completion.ResultID, msg) {
			continue
		}
		s.enqueueAgentCompletionTurn(binding, threadID,
			completion.Snapshot.ID,
			completion.ResultID,
			msg,
			&completion.Snapshot,
		)
	}
}

func (s *Server) subscribeThreadRuntime(binding *runtime.State, threadID string, threadRuntime *runtime.ThreadRuntime) *threadRuntimeSubscription {
	if threadRuntime == nil || (threadRuntime.AgentControl == nil && threadRuntime.ProcessManager == nil) {
		return nil
	}
	control := threadRuntime.AgentControl
	var modelState *runtime.State
	// Per-participant model pins persist the raw pin but not the stream
	// client (StreamClient is not serializable). When a queued spawn
	// restores after a process restart the AgentControl calls the
	// installed resolver to rebuild the client; otherwise it would
	// silently fall back to the worker default client and route the
	// request to the wrong provider. Read the provider from AgentControl
	// on every call because advanced config updates change worker defaults
	// without rebuilding the thread runtime.
	if s.rt != nil && control != nil {
		// The AgentControl was built with this conversation's own worker
		// provider (NewThreadRuntimeForRoot, from its worker role). Do NOT
		// overwrite it with the workspace worker provider: a conversation
		// pinned to a foreign provider would then judge a pin naming the
		// workspace provider as "same provider" and route that model through
		// this conversation's connection (issue #81 P3). Keep the construction
		// value; only seed the workspace worker provider when the control never
		// recorded one (a conversation that follows the workspace default).
		// Session finalization uses imported durable state; model resolution
		// belongs to the admitted execution graph, including its generation-bound configuration.
		var captureErr error
		modelState, captureErr = s.retainThreadExecutionState(binding, threadRuntime)
		var models runtime.StateModels
		var services *runtime.StateServices
		modelsErr, servicesErr := captureErr, captureErr
		if captureErr == nil {
			models, modelsErr = modelState.Models()
			services, servicesErr = modelState.Services()
		}
		workerProvider := strings.TrimSpace(control.WorkerProviderName())
		if workerProvider == "" && modelsErr == nil {
			workerProvider = firstNonEmpty(models.Roles.Worker.Provider, models.Roles.Main.Provider)
			control.SetWorkerProviderName(workerProvider)
		}
		ref := newRuntimeSessionReference(services)
		control.SetModelPinClientResolver(func(rawPin string) (string, providers.StreamClient, error) {
			if servicesErr != nil {
				return "", nil, servicesErr
			}
			return resolveParticipantModelOverride(ref, "spawn", rawPin, control.WorkerProviderName())
		})
		control.SetModelAliasResolver(func(alias string) agentcontrol.AliasResolutionResult {
			if servicesErr != nil {
				return agentcontrol.AliasResolutionResult{Err: servicesErr}
			}
			if modelsErr != nil {
				return agentcontrol.AliasResolutionResult{Err: modelsErr}
			}
			return s.resolveSubagentModelAliasWithServices(services, models, alias)
		})
		control.SetProviderClientResolver(func(provider string) (providers.StreamClient, error) {
			if servicesErr != nil {
				return nil, servicesErr
			}
			return s.resolveSubagentProviderClientWithServices(services, provider)
		})
	}
	sub := &threadRuntimeSubscription{
		state:          binding.Retain(),
		modelState:     modelState,
		statusCh:       make(chan subagent.Notification, 64),
		streamCh:       make(chan subagent.StreamNotification, 256),
		processCh:      make(chan process.Event, 64),
		processManager: threadRuntime.ProcessManager,
		done:           make(chan struct{}),
	}
	// Subscription callbacks transfer their own retained handle, even after
	// the caller releases the handle used to create this subscription.
	binding = sub.state
	if control != nil {
		sub.terminalUnsubscribe = control.SubscribeWorkerTerminalFinalizer(func(notification subagent.Notification) error {
			return s.finalizeAgentTerminal(binding, threadID, control, notification)
		})
		control.Subscribe(sub.statusCh)
		sub.wg.Add(1)
		go func() {
			defer sub.wg.Done()
			s.forwardAgentNotifications(binding, threadID, control, sub.statusCh, sub.done)
		}()

		control.SubscribeStream(sub.streamCh)
		sub.wg.Add(1)
		go func() {
			defer sub.wg.Done()
			s.forwardAgentStreamNotifications(binding, threadID, control, sub.streamCh, sub.done)
		}()
	}
	if threadRuntime.ProcessManager != nil {
		threadRuntime.ProcessManager.Subscribe(sub.processCh)
		sub.wg.Add(1)
		go func() {
			defer sub.wg.Done()
			s.forwardProcessNotifications(binding, threadID, control, threadRuntime.ProcessManager, sub.processCh, sub.done)
		}()
	}
	return sub
}

func (s *Server) releaseThreadRuntime(th *threadState) {
	if th == nil {
		return
	}
	th.mu.Lock()
	detached := detachThreadRuntimeLocked(th)
	th.maybeReleasePluginGenerationExecutionLeaseLocked()
	th.mu.Unlock()
	s.releaseDetachedThreadRuntime(detached)
}

func releaseThreadRuntime(th *threadState) {
	if th == nil {
		return
	}
	th.mu.Lock()
	detached := detachThreadRuntimeLocked(th)
	th.maybeReleasePluginGenerationExecutionLeaseLocked()
	th.mu.Unlock()
	releaseDetachedThreadRuntime(detached)
}

type detachedThreadRuntime struct {
	runtime      *runtime.ThreadRuntime
	subscription *threadRuntimeSubscription
}

func detachThreadRuntimeLocked(th *threadState) detachedThreadRuntime {
	if th == nil {
		return detachedThreadRuntime{}
	}
	detached := detachedThreadRuntime{
		runtime:      th.execRuntime,
		subscription: th.runtimeSubscription,
	}
	th.execRuntime = nil
	th.runtimeSubscription = nil
	th.runtimePluginEpoch = 0
	th.runtimePluginRevision = 0
	th.pendingRuntimeReset = false
	return detached
}

func (s *Server) releaseDetachedThreadRuntime(detached detachedThreadRuntime) {
	releaseThreadRuntimeSubscription(detached.runtime, detached.subscription)
	if detached.runtime != nil && detached.runtime.CompositionID != "" {
		if err := detached.runtime.CloseComposition(); err != nil {
			providers.DebugLogf("close product composition: %v", err)
		}
		return
	}
	if detached.runtime != nil && detached.runtime.PluginGeneration != nil {
		generation := detached.runtime.PluginGeneration
		detached.runtime.PluginGeneration = nil
		if s != nil && s.rt != nil {
			s.rt.ReleasePluginGeneration(generation)
		}
	}
}

func releaseDetachedThreadRuntime(detached detachedThreadRuntime) {
	releaseThreadRuntimeSubscription(detached.runtime, detached.subscription)
	if detached.runtime != nil && detached.runtime.CompositionID != "" {
		if err := detached.runtime.CloseComposition(); err != nil {
			providers.DebugLogf("close product composition: %v", err)
		}
		return
	}
	if detached.runtime != nil && detached.runtime.PluginGeneration != nil {
		generation := detached.runtime.PluginGeneration
		detached.runtime.PluginGeneration = nil
		generation.Release()
	}
}

func threadRuntimeHasOutstandingAgentWork(threadRuntime *runtime.ThreadRuntime) bool {
	if threadRuntime == nil || threadRuntime.AgentControl == nil {
		return false
	}
	control := threadRuntime.AgentControl
	if control.HasOwnedWorkerExecutions() || control.HasPendingWorkerTerminalFinalizations() {
		return true
	}
	for _, snapshot := range control.List() {
		if !subagent.IsTerminal(snapshot.Status) {
			return true
		}
	}
	return false
}

func threadRuntimeAwaitsAutoContinuation(th *threadState, threadRuntime *runtime.ThreadRuntime) bool {
	if threadRuntime == nil {
		return false
	}
	return threadRuntimeHasOutstandingAgentWork(threadRuntime) ||
		threadHasOutstandingProcessCompletion(th, threadRuntime.AgentControl, threadRuntime.ProcessManager)
}

func threadRuntimeHasOutstandingWork(threadID string, threadRuntime *runtime.ThreadRuntime) bool {
	if threadRuntimeHasOutstandingAgentWork(threadRuntime) {
		return true
	}
	if threadRuntime == nil || threadRuntime.ProcessManager == nil {
		return false
	}
	processes, err := threadRuntime.ProcessManager.List()
	if err != nil {
		providers.DebugLogf("inspect live managed processes for thread %q: %v", threadID, err)
		return true
	}
	for _, p := range processes {
		if p.Lifecycle != process.LifecycleManaged || !processEventBelongsToThread(threadID, threadRuntime.AgentControl, process.Event{Process: p}) {
			continue
		}
		switch p.Status {
		case process.StatusStarting, process.StatusRunning, process.StatusStopping:
			return true
		}
	}
	return false
}

func releaseThreadRuntimeSubscription(threadRuntime *runtime.ThreadRuntime, sub *threadRuntimeSubscription) {
	if threadRuntime != nil && threadRuntime.AgentControl != nil && sub != nil {
		threadRuntime.AgentControl.Unsubscribe(sub.statusCh)
		threadRuntime.AgentControl.UnsubscribeStream(sub.streamCh)
	}
	if sub != nil && sub.processManager != nil {
		sub.processManager.Unsubscribe(sub.processCh)
	}
	if sub != nil && sub.terminalUnsubscribe != nil {
		sub.terminalUnsubscribe()
	}
	if sub != nil {
		sub.stop()
	}
	if threadRuntime != nil && threadRuntime.AgentControl != nil {
		threadRuntime.AgentControl.Close()
	}
	if sub != nil {
		_ = sub.modelState.Close()
		_ = sub.state.Close()
	}
}

func normalizeTurnStartImages(images []TurnStartImage) ([]providers.InputImage, error) {
	if len(images) == 0 {
		return nil, nil
	}
	out := make([]providers.InputImage, 0, len(images))
	for index, image := range images {
		mediaType := strings.TrimSpace(image.MediaType)
		data := strings.TrimSpace(image.Data)
		if data == "" {
			return nil, fmt.Errorf("image %d data is required", index+1)
		}
		var err error
		mediaType, data, err = normalizeImagePayload(mediaType, data)
		if err != nil {
			return nil, fmt.Errorf("image %d: %w", index+1, err)
		}
		rawBytes, err := base64.StdEncoding.DecodeString(data)
		if err != nil {
			return nil, fmt.Errorf("image %d: base64 decode: %w", index+1, err)
		}
		mode := imageproc.ModeDefault
		if image.Original {
			mode = imageproc.ModeOriginal
		}
		result, err := imageproc.Encode("", rawBytes, imageproc.Options{Mode: mode})
		if err != nil {
			return nil, fmt.Errorf("image %d: %w", index+1, err)
		}
		out = append(out, providers.InputImage{
			MediaType: result.MediaType,
			Data:      base64.StdEncoding.EncodeToString(result.Bytes),
			Width:     result.Width,
			Height:    result.Height,
		})
	}
	return out, nil
}

const maxInputFileBytes = 20 * 1024 * 1024

func normalizeTurnStartFiles(files []TurnStartFile) ([]providers.InputFile, error) {
	if len(files) == 0 {
		return nil, nil
	}
	out := make([]providers.InputFile, 0, len(files))
	totalBytes := 0
	for index, file := range files {
		mediaType := strings.TrimSpace(file.MediaType)
		data := strings.TrimSpace(file.Data)
		if data == "" {
			return nil, fmt.Errorf("file %d data is required", index+1)
		}
		var err error
		mediaType, data, err = normalizeFilePayload(mediaType, data)
		if err != nil {
			return nil, fmt.Errorf("file %d: %w", index+1, err)
		}
		totalBytes += base64.StdEncoding.DecodedLen(len(data))
		if strings.HasSuffix(data, "==") {
			totalBytes -= 2
		} else if strings.HasSuffix(data, "=") {
			totalBytes--
		}
		if totalBytes > maxInputFileBytes {
			return nil, errors.New("file attachments exceed the 20MB total size limit")
		}
		out = append(out, providers.InputFile{
			MediaType: mediaType,
			Data:      data,
			Filename:  strings.TrimSpace(file.Filename),
		})
	}
	return out, nil
}

func userMessageFromPrompt(prompt string, images []providers.InputImage, files []providers.InputFile, contentPartSets ...[]providers.MessageContentPart) (providers.ChatMessage, error) {
	content, display, ok := renderLightweightSlashCommandPrompt(prompt)
	msg, err := literalUserMessageFromPrompt(content, images, files)
	if err != nil {
		return providers.ChatMessage{}, err
	}
	if ok {
		msg.DisplayContent = display
	}
	if len(contentPartSets) > 0 {
		for _, part := range contentPartSets[0] {
			if part.Type == "plugin_reference" && (part.Text == "" || part.Plugin == nil || part.Plugin.PluginID == "" && part.Plugin.MCPServer == "") {
				return providers.ChatMessage{}, errors.New("invalid plugin reference; remove it and select the plugin again")
			}
		}
		parts := normalizeMessageContentParts(contentPartSets[0])
		var flattened strings.Builder
		for _, part := range parts {
			flattened.WriteString(part.Text)
		}
		// Turn handlers trim the outer prompt before this point, while pasted
		// clipboard text may legitimately retain leading/trailing whitespace.
		// Compare the same canonical form so that harmless boundary whitespace
		// does not discard the card metadata; internal ordering/content must still
		// match exactly.
		if len(parts) > 0 && strings.TrimSpace(flattened.String()) == prompt {
			msg.ContentParts = parts
		} else if hasPluginReferences(contentPartSets[0]) {
			return providers.ChatMessage{}, errors.New("plugin references do not match the message; restore the draft and select them again")
		}
	}
	return msg, nil
}

func normalizeMessageContentParts(parts []providers.MessageContentPart) []providers.MessageContentPart {
	out := make([]providers.MessageContentPart, 0, len(parts))
	for _, part := range parts {
		part.Type = strings.TrimSpace(part.Type)
		// Only the host can assign a working-copy path to an attachment.
		part.LocalPath = ""
		if part.Text == "" {
			continue
		}
		switch part.Type {
		case "text", "pasted_text":
			part.Source, part.Intent, part.Comment, part.ID = nil, "", "", ""
		case "plugin_reference":
			if part.Plugin == nil || part.Plugin.PluginID == "" && part.Plugin.MCPServer == "" {
				continue
			}
			part.Source, part.Intent, part.Comment, part.ID = nil, "", "", ""
		case "file_selection":
			if !validFileSelectionPart(part) {
				continue
			}
		case "response_selection":
			part.Source, part.Intent, part.Comment, part.ID = nil, "", "", ""
		default:
			continue
		}
		if part.Type != "plugin_reference" {
			part.Plugin = nil
		}
		selection := part.Selection
		part.Selection = nil
		if part.Type == "response_selection" {
			// Invalid rich metadata must never hide or replace the provider text.
			part.Type = "text"
			part.Title = ""
			const prefix = "Quoted assistant response (JSON):\n"
			if selection != nil && strings.TrimSpace(selection.ID) != "" && strings.TrimSpace(selection.Text) != "" &&
				strings.TrimSpace(selection.Source.ThreadID) != "" && strings.TrimSpace(selection.Source.TurnID) != "" && strings.TrimSpace(selection.Source.ItemID) != "" &&
				selection.Source.StartOffset >= 0 && selection.Source.EndOffset > selection.Source.StartOffset &&
				strings.HasPrefix(part.Text, prefix) && strings.HasSuffix(part.Text, "\n") {
				rangeText := selection.Source.RangeText
				if rangeText == "" {
					rangeText = selection.Text
				}
				span := 0
				for _, r := range rangeText {
					span += utf16.RuneLen(r)
				}
				var payload map[string]*string
				body := strings.TrimSuffix(strings.TrimPrefix(part.Text, prefix), "\n")
				if selection.Source.EndOffset-selection.Source.StartOffset == span &&
					json.Unmarshal([]byte(body), &payload) == nil && len(payload) == 2 &&
					payload["text"] != nil && *payload["text"] == selection.Text &&
					payload["comment"] != nil && *payload["comment"] == selection.Comment {
					copied := *selection
					part.Selection = &copied
					part.Type = "response_selection"
				}
			}
		}
		part.Title = strings.TrimSpace(part.Title)
		out = append(out, part)
	}
	return out
}

func validFileSelectionPart(part providers.MessageContentPart) bool {
	if strings.TrimSpace(part.ID) == "" || (part.Intent != "comment" && part.Intent != "edit" && part.Intent != "quote") {
		return false
	}
	source := part.Source
	if source == nil || strings.TrimSpace(source.Workspace) == "" || strings.TrimSpace(source.Path) == "" ||
		strings.TrimSpace(source.Revision) == "" || source.Quote == "" {
		return false
	}
	if pdf := source.PDF; pdf != nil {
		if pdf.StartPage < 1 || pdf.EndPage < pdf.StartPage || source.StartLine != 0 || source.StartColumn != 0 || source.EndLine != 0 || source.EndColumn != 0 {
			return false
		}
		// A URI is provenance, never permission to read a different resource.
		if pdf.ArtifactURI != "" || pdf.ArtifactSHA256 != "" || pdf.ArtifactThreadID != "" {
			// Provenance carries an opaque provider reference, not a read grant.
			// Actual reads match persisted metadata through the selected service.
			if pdf.ArtifactURI == "" || strings.ContainsAny(pdf.ArtifactURI, "\x00\r\n") || len(pdf.ArtifactSHA256) != 64 || pdf.ArtifactThreadID == "" || source.Revision != "sha256:"+pdf.ArtifactSHA256 {
				return false
			}
			if _, err := hex.DecodeString(pdf.ArtifactSHA256); err != nil {
				return false
			}
		}
		return true
	}
	return source.StartLine > 0 && source.StartColumn > 0 && source.EndLine > 0 && source.EndColumn > 0 &&
		(source.EndLine > source.StartLine || (source.EndLine == source.StartLine && source.EndColumn >= source.StartColumn))
}

// literalUserMessageFromPrompt builds a user-role message without interpreting
// slash-prefixed text. Plugin-origin input is data, not a user command.
func literalUserMessageFromPrompt(prompt string, images []providers.InputImage, files []providers.InputFile) (providers.ChatMessage, error) {
	msg := providers.ChatMessage{
		Role:    "user",
		Content: prompt,
		Images:  images,
		Files:   files,
	}
	return msg, nil
}

func normalizeImagePayload(mediaType, data string) (string, string, error) {
	if strings.HasPrefix(strings.ToLower(data), "data:") {
		header, payload, ok := strings.Cut(data, ",")
		if !ok {
			return "", "", errors.New("invalid data URL")
		}
		if !strings.Contains(strings.ToLower(header), ";base64") {
			return "", "", errors.New("image data URL must be base64")
		}
		if mediaType == "" {
			mediaType = strings.TrimPrefix(strings.Split(header, ";")[0], "data:")
		}
		data = strings.TrimSpace(payload)
	}
	if mediaType == "" {
		mediaType = "image/png"
	}
	if !strings.HasPrefix(strings.ToLower(mediaType), "image/") {
		return "", "", fmt.Errorf("unsupported media type %q", mediaType)
	}
	if _, err := base64.StdEncoding.DecodeString(data); err != nil {
		return "", "", fmt.Errorf("invalid base64 data: %w", err)
	}
	return mediaType, data, nil
}

func normalizeFilePayload(mediaType, data string) (string, string, error) {
	if strings.HasPrefix(strings.ToLower(data), "data:") {
		header, payload, ok := strings.Cut(data, ",")
		if !ok {
			return "", "", errors.New("invalid data URL")
		}
		if !strings.Contains(strings.ToLower(header), ";base64") {
			return "", "", errors.New("file data URL must be base64")
		}
		if mediaType == "" {
			mediaType = strings.TrimPrefix(strings.Split(header, ";")[0], "data:")
		}
		data = strings.TrimSpace(payload)
	}
	mediaType = strings.TrimSpace(strings.ToLower(mediaType))
	if mediaType == "" {
		mediaType = "application/octet-stream"
	}
	parsedType, _, err := mime.ParseMediaType(mediaType)
	if err != nil || !strings.Contains(parsedType, "/") {
		return "", "", fmt.Errorf("invalid file media type %q", mediaType)
	}
	mediaType = parsedType
	if base64.StdEncoding.DecodedLen(len(data)) > maxInputFileBytes+2 {
		return "", "", fmt.Errorf("file exceeds the 20MB size limit")
	}
	if _, err := base64.StdEncoding.DecodeString(data); err != nil {
		return "", "", fmt.Errorf("invalid base64 data: %w", err)
	}
	return mediaType, data, nil
}

func (s *Server) handleTurnInterrupt(req Request) error {
	var params TurnInterruptParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	threadID := strings.TrimSpace(params.ThreadID)
	req.timing = req.timing.forThread(threadID)
	started := req.timing.now()
	binding, runID, err := s.retainUserThreadExecutionState(threadID, false)
	req.timing.span("interrupt_state", started)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	defer binding.Close()
	if _, err := s.requireRequestAccess(req, MethodTurnInterrupt, nil); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	err = s.interruptThreadForUserState(binding, threadID, runID, "", req.timing)
	return s.writeResponse(req.ID, OKResult{OK: err == nil}, err)
}

// User reads, pending input and interruption follow accepted execution ownership,
// including a Run waiting between turns after a replacement provider is published.
// Idle reads and new admissions still use the explicitly selected authority.
func (s *Server) retainUserThreadExecutionState(threadID string, includeFailedSettlement bool) (*runtime.State, string, error) {
	runID := s.activeExecutionRunID(threadID)
	var binding *runtime.State
	if runID != "" {
		held, _, err := s.retainExecutionRun(runID)
		if err == nil {
			binding = held
		} else if !errors.Is(err, errExecutionRunChanged) {
			return nil, "", err
		}
	}
	if binding == nil {
		s.mu.Lock()
		if th := s.threads[threadID]; th != nil {
			th.mu.Lock()
			if cachedThreadExecutionActiveLocked(th) || includeFailedSettlement && th.turnCompletion.failed() {
				binding = th.state.Retain()
			}
			th.mu.Unlock()
		}
		s.mu.Unlock()
	}
	if binding == nil {
		var err error
		binding, err = s.rt.RetainState()
		if err != nil {
			return nil, "", err
		}
	}
	return binding, runID, nil
}

func (s *Server) interruptThreadForUser(threadID string, timings ...*rpcRequestTiming) error {
	var timing *rpcRequestTiming
	if len(timings) != 0 {
		timing = timings[0]
	}
	started := timing.now()
	binding, runID, err := s.retainUserThreadExecutionState(threadID, false)
	timing.span("interrupt_state", started)
	if err != nil {
		return err
	}
	defer binding.Close()
	return s.interruptThreadForUserState(binding, threadID, runID, "", timings...)
}

func (s *Server) interruptThreadForUserState(binding *runtime.State, threadID, runID, expectedTurnID string, timings ...*rpcRequestTiming) error {
	var timing *rpcRequestTiming
	if len(timings) != 0 {
		timing = timings[0]
	}
	started := timing.now()
	controlErr := s.takeSessionControl(binding, threadID, session.ControlPaused, timing)
	timing.span("interrupt_session_control", started)
	if err := controlErr; err != nil {
		return err
	}
	if runID != "" {
		// An accepted Run can be between turns while a schema correction starts.
		s.setExecutionRunInterruptStatus(runID, execution.StatusInterrupted)
	}
	turnActive, err := s.interruptThreadExecution(binding, threadID, runID, expectedTurnID, timings...)
	if err == nil && !turnActive && runID != "" {
		_, err = s.failAndDetachExecutionRun(runID, execution.StatusInterrupted, "interrupted", "cancelled", context.Canceled)
	}
	return err
}

func (s *Server) interruptOwnedThreadExecution(binding *runtime.State, threadID string) error {
	var resetErr error
	// Cached threads do not imply local execution ownership. Signal the lease
	// holder before local interruption can release the current execution lease.
	if s.rt != nil {
		_, resetErr = binding.Sessions.RequestThreadExecutionReset(s.rt.SessionDir, threadID)
	}
	if s.threadForState(binding, threadID) != nil {
		_, err := s.interruptThreadExecution(binding, threadID, "", "")
		return errors.Join(resetErr, err)
	}
	return resetErr
}

// interruptThreadExecution is the shared interruption core for turn/interrupt
// and run/interrupt. The bool reports whether an active Turn will perform the
// terminal settlement; false means the caller interrupted only between-turn
// background work.
func (s *Server) interruptThreadExecution(binding *runtime.State, threadID, expectedRunID, expectedTurnID string, timings ...*rpcRequestTiming) (bool, error) {
	var timing *rpcRequestTiming
	if len(timings) != 0 {
		timing = timings[0].buffered()
	}
	defer timing.flush()
	th := s.threadForState(binding, threadID)
	if th == nil {
		return false, fmt.Errorf("thread %q not found", threadID)
	}
	phaseStarted := timing.now()
	th.mu.Lock()
	timing.span("interrupt_thread_mutex_wait", phaseStarted)
	cancel := th.cancel
	threadRuntime := th.execRuntime
	turnID := strings.TrimSpace(th.currentTurn)
	expectedTurnID = strings.TrimSpace(expectedTurnID)
	if expectedTurnID != "" && turnID != expectedTurnID {
		th.mu.Unlock()
		return false, nil
	}
	if cancel != nil && strings.TrimSpace(expectedRunID) != "" && th.currentExecutionRunID != strings.TrimSpace(expectedRunID) {
		currentRunID := th.currentExecutionRunID
		th.mu.Unlock()
		return false, fmt.Errorf("%w: expected %q, current %q", errExecutionRunChanged, expectedRunID, currentRunID)
	}
	if cancel == nil {
		hasAgentWork := threadRuntimeHasOutstandingAgentWork(threadRuntime)
		var interruptedThread Thread
		if hasAgentWork {
			th.workerTreeFrozen = true
			interruptedThread = th.snapshotLocked()
		}
		th.mu.Unlock()
		timing.flush()
		s.rt.ActivityRegistry.PauseThread(threadID)
		if hasAgentWork && threadRuntime.AgentControl != nil {
			phaseStarted = timing.now()
			threadRuntime.AgentControl.FreezeWorkerTree()
			timing.span("interrupt_freeze_workers", phaseStarted)
		}
		phaseStarted = timing.now()
		stopErr := s.stopResumeProcessesForThread(threadID, threadRuntime)
		timing.span("interrupt_stop_processes", phaseStarted)
		if err := stopErr; err != nil {
			return false, err
		}
		if hasAgentWork {
			if err := s.notifyThreadUpdated(binding, interruptedThread); err != nil {
				return false, err
			}
		}
		return false, nil
	}
	s.pruneRevokedSteersLocked(th)
	var humanSteers, pluginSteers []providers.ChatMessage
	for _, msg := range th.pendingSteers {
		if isGeneratedSessionInput(msg.Origin) {
			pluginSteers = append(pluginSteers, msg)
		} else {
			humanSteers = append(humanSteers, msg)
		}
	}
	pendingSteers := queuedTurnsFromSteers(humanSteers)
	th.applySteerDocumentOverridesLocked(pendingSteers)
	var retainedClientTurns []queuedTurn
	toHold := make([]queuedTurn, 0, len(pendingSteers))
	for _, entry := range pendingSteers {
		if s.isUserHostClientInput(entry) {
			entry.snapshot.PluginTurn.QueueID = entry.id
			if control, ok := th.pendingSteerControls[entry.msg.ClientID]; ok {
				entry.snapshot.Control = &control
			}
			retainedClientTurns = append(retainedClientTurns, entry)
			continue
		}
		entry.origin = session.HeldUserWorkOriginSteer
		toHold = append(toHold, entry)
	}
	queue := s.turnQueue(threadID)
	queue.mu.Lock()
	queued := append([]queuedTurn(nil), queue.pending...)
	queue.pending = nil
	queue.mu.Unlock()
	userQueued := make([]queuedTurn, 0, len(queued))
	var discardedPluginTurns []queuedTurn
	for _, entry := range queued {
		// Personal client submissions retain their delivery reference for retry
		// and lifecycle receipts. That reference is not a generated-input marker:
		// stopping this reply must not cancel a later authenticated user request.
		if s.isUserHostClientInput(entry) {
			retainedClientTurns = append(retainedClientTurns, entry)
			continue
		}
		if entry.snapshot.PluginTurn != nil {
			discardedPluginTurns = append(discardedPluginTurns, entry)
			continue
		}
		entry.origin = session.HeldUserWorkOriginQueue
		userQueued = append(userQueued, entry)
	}
	toHold = append(toHold, userQueued...)
	phaseStarted = timing.now()
	held, err := s.appendHeldUserTurns(binding, threadID, toHold)
	timing.span("interrupt_hold_inputs", phaseStarted)
	if err != nil {
		queue.mu.Lock()
		queue.pending = append(queued, queue.pending...)
		queue.mu.Unlock()
		th.mu.Unlock()
		return false, err
	}
	s.prependQueuedUserTurns(threadID, retainedClientTurns)
	th.pendingSteers = nil
	th.interrupting = true
	th.workerTreeFrozen = true
	control := threadAgentControlLocked(th)
	th.mu.Unlock()
	s.rt.ActivityRegistry.PauseThread(threadID)
	// Cancel the active turn before notifying plugin observers. A plugin host
	// service may be running inside the same helper process as the observer; a
	// synchronous observer callback here would otherwise re-enter that ordered
	// process and prevent the cancellation response from ever being returned.
	cancel()
	timing.mark("interrupt_cancel_called")
	timing.flush()
	observer, observerErr := s.retainThreadExecutionState(binding, threadRuntime)
	if observerErr != nil {
		providers.DebugLogf("retain interrupted turn observer for %q: %v", threadID, observerErr)
	} else {
		s.notifyPluginTurnInterruptedAsync(observer, pluginhost.AgentTurnInterruptedInput{
			ThreadID: threadID,
			TurnID:   turnID,
			Cause:    "turn_interrupted",
		})
		_ = observer.Close()
	}
	// turn/interrupt means "freeze this work", not "leave background workers
	// running": cancel the whole anonymous-worker tree, clear its queued
	// spawns, and keep partial results as resumable state. The next
	// user-initiated turn lifts the freeze with a whole-tree snapshot.
	if control != nil {
		phaseStarted = timing.now()
		control.FreezeWorkerTree()
		timing.span("interrupt_freeze_workers", phaseStarted)
		timing.flush()
	}
	phaseStarted = timing.now()
	stopErr := s.stopResumeProcessesForThread(threadID, threadRuntime)
	timing.span("interrupt_stop_processes", phaseStarted)
	timing.flush()
	if err := stopErr; err != nil {
		return true, err
	}
	phaseStarted = timing.now()
	for _, entry := range discardedPluginTurns {
		s.notifyPluginTurnDiscarded(binding, threadID, entry, "queued turn was interrupted")
	}
	// Pending steers have no durable history yet. Record explicit cancellation
	// so an extension's recovery policy does not redeliver them after this stop.
	for _, entry := range queuedTurnsFromSteers(pluginSteers) {
		s.notifyPluginTurnDiscarded(binding, threadID, entry, "steered input was interrupted")
	}
	timing.span("interrupt_lifecycle", phaseStarted)
	discardedIDs := queuedTurnIDs(discardedPluginTurns)
	s.notifyQueuedTurnsDequeued(threadID, discardedIDs)
	s.notifyHeldUserTurns(threadID, held)
	return true, nil
}

// stopResumeProcessesForThread stops only processes whose completion would
// automatically resume this thread. Detached services intentionally outlive
// the thread's waiting state and are left alone.
func (s *Server) stopResumeProcessesForThread(threadID string, threadRuntime *runtime.ThreadRuntime) error {
	var manager *process.Manager
	if threadRuntime != nil {
		manager = threadRuntime.ProcessManager
	}
	if manager == nil {
		manager = s.processManagerForThread(threadID)
	}
	if manager == nil {
		return nil
	}
	processes, err := manager.List()
	if err != nil {
		return fmt.Errorf("list background processes: %w", err)
	}
	for _, p := range processes {
		if p.Lifecycle != process.LifecycleManaged ||
			p.CompletionMode != process.CompletionModeResume ||
			!s.processBelongsToThread(threadID, p) {
			continue
		}
		switch p.Status {
		case process.StatusStarting, process.StatusRunning:
			if _, err := manager.Stop(p.ID); err != nil {
				return fmt.Errorf("stop background process %q: %w", p.ID, err)
			}
		}
	}
	return nil
}

// threadAgentControlLocked returns the thread's orchestration control.
// Caller holds th.mu.
func threadAgentControlLocked(th *threadState) *agentcontrol.AgentControl {
	if th == nil || th.execRuntime == nil {
		return nil
	}
	return th.execRuntime.AgentControl
}

// foldFrozenWorkerTree lifts a turn/interrupt freeze for this user turn: it
// takes the held synthetic completion turns, settles the control's frozen
// results, and stages the whole-tree snapshot as request-only context plus
// the answered-marking result ids. Workers are not restarted; the root
// resumes selected ones with send_message.
func (s *Server) foldFrozenWorkerTree(th *threadState, threadRuntime *runtime.ThreadRuntime) {
	if s == nil || th == nil {
		return
	}
	th.mu.Lock()
	frozen := th.workerTreeFrozen
	th.workerTreeFrozen = false
	control := threadAgentControlLocked(th)
	th.mu.Unlock()
	if !frozen {
		return
	}
	if control == nil && threadRuntime != nil {
		control = threadRuntime.AgentControl
	}
	pending := s.takePendingAgentCompletionTurns(th.ID)
	var frozenResults []agentcontrol.FrozenWorkerResult
	var workers []subagent.SubAgentSnapshot
	if control != nil {
		frozenResults = control.ResolveFrozenWorkerTree()
		if manager := control.Manager(); manager != nil {
			workers = manager.List()
		}
	}
	resultIDs := make([]string, 0, len(pending))
	for _, turn := range pending {
		if id := strings.TrimSpace(turn.resultID); id != "" {
			resultIDs = append(resultIDs, id)
		}
	}
	block := frozenWorkerTreeBlock(pending, frozenResults, workers)
	th.mu.Lock()
	th.frozenTreeContext = agent.RequestOnlyContextBlocks([]wuucontext.Block{block})
	th.frozenTreeResultIDs = resultIDs
	th.mu.Unlock()
}

const frozenTreeResultTextLimit = 2000

// frozenWorkerTreeBlock renders the whole-tree status snapshot the root
// receives after an interrupt: completed results, cancelled workers' partial
// results, and resume hints.
func frozenWorkerTreeBlock(pending []agentCompletionTurn, frozen []agentcontrol.FrozenWorkerResult, workers []subagent.SubAgentSnapshot) wuucontext.Block {
	var b strings.Builder
	b.WriteString("The previous turn was interrupted and its whole anonymous-worker tree was frozen: running workers were cancelled with their partial results preserved, and queued spawns were cleared. Nothing restarts automatically. Review the tree status below; resume a specific worker with send_message when its work should continue.\n")
	seen := map[string]struct{}{}
	writeResult := func(id, task, status, result, errText string) {
		if id == "" {
			return
		}
		if _, dup := seen[id]; dup {
			return
		}
		seen[id] = struct{}{}
		b.WriteString("\n- ")
		b.WriteString(id)
		if task != "" {
			b.WriteString(" (")
			b.WriteString(task)
			b.WriteString(")")
		}
		b.WriteString(": ")
		b.WriteString(status)
		if errText != "" {
			b.WriteString(" — error: ")
			b.WriteString(errText)
		}
		if result != "" {
			if len(result) > frozenTreeResultTextLimit {
				result = result[:frozenTreeResultTextLimit] + "… (truncated)"
			}
			b.WriteString("\n  result: ")
			b.WriteString(result)
		}
		switch status {
		case string(subagent.StatusCancelled), string(subagent.StatusInterrupted):
			b.WriteString("\n  resumable: send_message to this worker continues from its preserved state")
		}
	}
	for _, turn := range pending {
		if turn.snapshot == nil {
			continue
		}
		snap := turn.snapshot
		errText := ""
		if snap.Error != nil {
			errText = snap.Error.Error()
		}
		writeResult(snap.ID, snap.TaskName, string(snap.Status), snap.Result, errText)
	}
	for _, fr := range frozen {
		errText := ""
		if fr.Snapshot.Error != nil {
			errText = fr.Snapshot.Error.Error()
		}
		writeResult(fr.Snapshot.ID, fr.Snapshot.TaskName, string(fr.Snapshot.Status), fr.Snapshot.Result, errText)
	}
	for _, snap := range workers {
		errText := ""
		if snap.Error != nil {
			errText = snap.Error.Error()
		}
		writeResult(snap.ID, snap.TaskName, string(snap.Status), snap.Result, errText)
	}
	return wuucontext.Block{
		Kind:    wuucontext.BlockTaskState,
		Title:   "Frozen worker tree",
		Source:  "turn-interrupt",
		Content: b.String(),
	}
}

func (s *Server) runTurn(binding *runtime.State, ctx context.Context, th *threadState, threadRuntime *runtime.ThreadRuntime, turnID string, turnRuntime turnRuntimeSnapshot, history []providers.ChatMessage) {
	th.mu.Lock()
	if th.currentTurn != turnID {
		th.mu.Unlock()
		return
	}
	completion := &threadTurnCompletion{turnID: turnID, done: make(chan struct{}), durabilityErr: errors.New("turn runner exited before durable settlement")}
	th.turnCompletion = completion
	th.mu.Unlock()
	defer close(completion.done)
	stopResetWatch := s.watchThreadExecutionReset(ctx, th, turnID)
	defer stopResetWatch()
	requestContext := cloneContextSegments(turnRuntime.RequestContext)
	requestContext = append(requestContext, activeDocumentRequestContext(turnRuntime.ActiveDocument)...)
	completion.durabilityErr = s.runTurnWithRequestContext(binding, ctx, th, threadRuntime, turnID, turnRuntime, history, requestContext)
}

func activeDocumentRequestContext(document *ActiveDocument) []agent.ContextSegment {
	if document == nil {
		return nil
	}
	path := strings.TrimSpace(document.Path)
	if path == "" {
		return nil
	}
	return agent.RequestOnlyContextBlocks([]wuucontext.Block{{
		Kind:   wuucontext.BlockActiveFiles,
		Title:  "Active document",
		Source: "desktop.document_focus",
		Content: fmt.Sprintf(
			"The user sent this query while viewing workspace file %q. Treat it as the current document and likely edit target. Read its latest contents before making changes; do not assume the copy from earlier conversation history is current.",
			path,
		),
		TokenBudget: 160,
	}})
}

func cloneActiveDocument(document *ActiveDocument) *ActiveDocument {
	if document == nil {
		return nil
	}
	cloned := *document
	return &cloned
}

func (th *threadState) applyLatestSteerDocumentOverrideLocked() {
	if len(th.steerDocumentOverrides) == 0 {
		th.activeSteerContextSet = false
		th.activeSteerDocument = nil
		return
	}
	latest := th.steerDocumentOverrides[len(th.steerDocumentOverrides)-1]
	th.activeSteerContextSet = true
	th.activeSteerDocument = cloneActiveDocument(latest.document)
}

func (th *threadState) removeSteerDocumentOverrideLocked(steerID string) {
	for index := len(th.steerDocumentOverrides) - 1; index >= 0; index-- {
		if th.steerDocumentOverrides[index].steerID != steerID {
			continue
		}
		th.steerDocumentOverrides = append(
			th.steerDocumentOverrides[:index],
			th.steerDocumentOverrides[index+1:]...,
		)
		break
	}
	th.applyLatestSteerDocumentOverrideLocked()
}

func (th *threadState) steerDocumentOverrideLocked(steerID string) *ActiveDocument {
	for index := len(th.steerDocumentOverrides) - 1; index >= 0; index-- {
		if th.steerDocumentOverrides[index].steerID == steerID {
			return cloneActiveDocument(th.steerDocumentOverrides[index].document)
		}
	}
	return nil
}

func (th *threadState) applySteerDocumentOverridesLocked(turns []queuedTurn) {
	for index := range turns {
		turns[index].snapshot.ActiveDocument = th.steerDocumentOverrideLocked(turns[index].id)
	}
}

func activeDocumentContextForTurn(base []agent.ContextSegment, overrideSet bool, document *ActiveDocument) []agent.ContextSegment {
	context := cloneContextSegments(base)
	if !overrideSet {
		return context
	}
	filtered := context[:0]
	for _, segment := range context {
		if len(segment.Blocks) == 1 &&
			segment.Blocks[0].Kind == wuucontext.BlockActiveFiles &&
			segment.Blocks[0].Source == "desktop.document_focus" {
			continue
		}
		filtered = append(filtered, segment)
	}
	return append(filtered, activeDocumentRequestContext(document)...)
}

func turnRuntimeSnapshotLocked(th *threadState) turnRuntimeSnapshot {
	if th == nil {
		return turnRuntimeSnapshot{}
	}
	return turnRuntimeSnapshot{
		CWD:            th.CWD,
		ProviderName:   th.ModelProvider,
		Model:          th.Model,
		PermissionMode: th.PermissionMode,
	}
}

func (snapshot turnRuntimeSnapshot) permissions() config.ResolvedPermissions {
	return normalizeTurnPermissions(config.ResolvedPermissions{Mode: snapshot.PermissionMode})
}

func (snapshot turnRuntimeSnapshot) withPermissions(permissions config.ResolvedPermissions) turnRuntimeSnapshot {
	permissions = normalizeTurnPermissions(permissions)
	snapshot.PermissionMode = permissions.Mode
	return snapshot
}

func normalizeTurnPermissions(permissions config.ResolvedPermissions) config.ResolvedPermissions {
	return config.ResolvedPermissions{Mode: config.NormalizePermissionMode(permissions.Mode)}
}

func (s *Server) resolveTurnPermissions(permissionMode *string) (config.ResolvedPermissions, error) {
	if permissionMode != nil {
		return config.ResolvedPermissions{Mode: config.NormalizePermissionMode(*permissionMode)}, nil
	}
	if s != nil && s.rt != nil {
		return normalizeTurnPermissions(s.rt.Permissions), nil
	}
	return normalizeTurnPermissions(config.ResolvedPermissions{}), nil
}

func (s *Server) resolveThreadTurnPermissions(th *threadState, requested *string) (config.ResolvedPermissions, error) {
	if s != nil && s.rt != nil && s.rt.PermissionModeExplicit {
		return s.resolveTurnPermissionMode("", requested)
	}
	mode := ""
	if th != nil {
		th.mu.Lock()
		mode = strings.TrimSpace(th.PermissionMode)
		persist := th.PersistHistory
		threadID := th.ID
		th.mu.Unlock()
		// Preflight checks must see another app-server's latest saved pin.
		// Admission revalidates it after acquiring execution ownership.
		if persist && s != nil && s.rt != nil {
			if metadata, ok, err := th.state.Sessions.Find(threadID); err != nil {
				return config.ResolvedPermissions{}, err
			} else if ok {
				mode = strings.TrimSpace(metadata.PermissionMode)
			}
		}
	}
	return s.resolveTurnPermissionMode(mode, requested)
}

func (s *Server) resolveTurnPermissionMode(mode string, requested *string) (config.ResolvedPermissions, error) {
	if s != nil && s.rt != nil && s.rt.PermissionModeExplicit {
		// A process-scoped explicit override (exec --permission-mode) beats
		// the thread pin without being written back into session metadata.
		permissions := normalizeTurnPermissions(s.rt.Permissions)
		if requested != nil && config.NormalizePermissionMode(*requested) != permissions.Mode {
			return config.ResolvedPermissions{}, errors.New("permission mode does not match this process's explicit permission override")
		}
		return permissions, nil
	}
	mode = strings.TrimSpace(mode)
	if mode == "" && s != nil && s.rt != nil {
		mode = s.rt.Permissions.Mode
	}
	permissions := normalizeTurnPermissions(config.ResolvedPermissions{Mode: mode})
	if requested != nil && config.NormalizePermissionMode(*requested) != permissions.Mode {
		return config.ResolvedPermissions{}, errors.New("permission mode does not match the thread selection; refresh the thread before starting a turn")
	}
	return permissions, nil
}

func usageContextWindowTokens(runner *agent.StreamRunner) int {
	if runner == nil {
		return 0
	}
	if runner.MaxInputTokens > 0 && (runner.ContextWindowOverride <= 0 || runner.MaxInputTokens < runner.ContextWindowOverride) {
		return runner.MaxInputTokens
	}
	if runner.ContextWindowOverride > 0 {
		return runner.ContextWindowOverride
	}
	return 0
}

func (s *Server) runTurnWithRequestContext(binding *runtime.State, ctx context.Context, th *threadState, threadRuntime *runtime.ThreadRuntime, turnID string, turnRuntime turnRuntimeSnapshot, history []providers.ChatMessage, requestContext []agent.ContextSegment) (durabilityErr error) {
	ctx = runtime.WithInvocationState(ctx, binding)
	// Reading history may install a runtime. Restored workers and nested result
	// delivery start only after ordinary work passes turn admission, including
	// the restart gate. All model resolvers and finalizers are installed by now.
	if threadRuntime != nil && threadRuntime.AgentControl != nil && turnRuntime.ToolPolicy == nil && !turnRuntime.CompactOnly {
		threadRuntime.AgentControl.StartWorkerTerminalRecovery()
		threadRuntime.AgentControl.StartQueuedWork()
	}
	browserTurn := &browserTurnState{threadID: th.ID, turnID: turnID, executionID: rand.Text(), bridges: make(map[string]*browserBridge)}
	ctx = context.WithValue(ctx, browserTurnContextKey{}, browserTurn)
	ctx = s.rt.ActivityRegistry.BeginExecution(ctx, th.ID, browserTurn.executionID)
	ctx = loopdriver.WithExecutionContext(ctx, loopdriver.ExecutionContext{SessionID: th.ID, ExecutionID: turnID, SourceMessage: turnRuntime.SourceMessage, MessageRelation: providers.CloneMessageRelation(turnRuntime.MessageRelation)})
	turnKit := s.rt.Toolkit
	if threadRuntime != nil {
		turnKit = threadRuntime.Toolkit
	}
	defer func() {
		s.rt.ActivityRegistry.EndExecution(th.ID, browserTurn.executionID)
		_ = s.finishBrowserTurn(browserTurn, turnKit)
	}()
	// A refresh during this turn kept its generation leased. Release it once
	// all turn cleanup has finished, unless background work still depends on it.
	defer func() {
		if durabilityErr == nil {
			s.retireIdlePluginRuntimes()
		}
	}()
	notify := func(method string, params any) {
		_ = s.writeNotification(method, params)
	}
	// Batches built under the threadState lock flush through the server's
	// group-broadcast outlet so a thread/updated snapshot in the batch is
	// re-wrapped with group Members (see notifyOutboundBatch).
	notifyBatch := func(batch []outboundNotification) { s.notifyOutboundBatch(binding, batch) }
	runner := s.rt.StreamRunner
	if threadRuntime != nil {
		runner = threadRuntime.StreamRunner
	}
	// Resolve the engine session for this turn. The built-in wuu engine is
	// the native runner selected above; a thread bound to an engine this
	// build cannot host fails every turn with an explicit error instead of
	// silently running the native loop.
	sessionInstructions := ""
	metadata, found, instructionsErr := binding.Sessions.Find(th.ID)
	if instructionsErr == nil && found {
		sessionInstructions = metadata.Instructions
	}
	var additionalDirectories []string
	externalEngine := turnKit != nil && agentengine.NormalizeEngineID(th.EngineID) != agentengine.EngineWuu
	if externalEngine {
		catalog := turnKit.RegisteredWorkspaces()
		additionalDirectories = workspaces.Roots(catalog)
		if guidance := workspaces.Instructions(catalog); guidance != "" {
			sessionInstructions = strings.TrimSpace(sessionInstructions + "\n\n" + guidance)
		}
	}
	capabilityErr := instructionsErr
	referenceParts := latestPluginReferenceParts(history)
	var pluginGuidance string
	if capabilityErr == nil && hasPluginReferences(referenceParts) {
		servers := pluginReferenceServers(referenceParts)
		if len(servers) > 0 && (turnKit == nil || turnKit.MCPManager() == nil) {
			capabilityErr = errors.New("this conversation cannot execute MCP connections; choose an engine with conversation plugin support")
		} else {
			if turnKit != nil {
				var pluginTools []string
				for _, part := range referenceParts {
					if part.Type != "plugin_reference" || part.Plugin == nil || part.Plugin.MCPServer != "" {
						continue
					}
					for _, definition := range binding.Host.ToolDefinitions() {
						if tool, ok := binding.Host.Tool(definition.Name); ok && tool.PluginID == part.Plugin.PluginID {
							pluginTools = append(pluginTools, definition.Name)
						}
					}
				}
				turnKit.SetTurnConversationTools(servers, pluginTools)
				defer turnKit.SetTurnConversationTools(nil, nil)
			}
			if len(servers) > 0 {
				manager := turnKit.MCPManager()
				generation := manager.Generation()
				turnKit.FreezeToolSurface()
				defer turnKit.UnfreezeToolSurface()
				pluginGuidance, capabilityErr = s.resolvePluginReferences(ctx, referenceParts, binding.Host, turnKit)
				currentManager, managerErr := s.mcpManager()
				if managerErr != nil || currentManager != manager || manager.Generation() != generation {
					capabilityErr = errors.New("plugin connections changed while starting this turn; select the connections again")
				}
			} else {
				pluginGuidance, capabilityErr = s.resolvePluginReferences(ctx, referenceParts, binding.Host, turnKit)
			}
		}
	}
	// Collect capability usage contracts only after conversation references have
	// admitted their servers and plugin tools, so their declared guidance
	// reaches the engine alongside the built-in contracts.
	if capabilityErr == nil && externalEngine && threadRuntime != nil && threadRuntime.CapabilityTools != nil {
		if guidance := externalCapabilityInstructions(threadRuntime.CapabilityTools.Definitions()); guidance != "" {
			sessionInstructions = strings.TrimSpace(sessionInstructions + "\n\n" + guidance)
		}
	}
	// Plugin-client submissions preserve literal text. Supply resolved tool and
	// account identities at execution time, after the live reference checks.
	if capabilityErr == nil && turnRuntime.PluginTurn != nil && pluginGuidance != "" {
		requestContext = append(requestContext, agent.RequestOnlyContextBlocks([]wuucontext.Block{{Kind: wuucontext.BlockAdditionalContext, Source: "plugin-selection", Content: pluginGuidance}})...)
		sessionInstructions = strings.TrimSpace(sessionInstructions + "\n\n" + pluginGuidance)
	}
	// A restricted turn must not initialize an external bridge before its
	// admitted engine has proved that it can enforce the restriction.
	if (turnRuntime.DisableTools || turnRuntime.ToolPolicy != nil) && (runner == nil || agentengine.NormalizeEngineID(th.EngineID) != agentengine.EngineWuu ||
		threadRuntime != nil && agentengine.NormalizeEngineID(string(threadRuntime.EngineID)) != agentengine.EngineWuu) {
		capabilityErr = fmt.Errorf("the selected agent engine cannot enforce %s", turnToolRestrictionName(turnRuntime.DisableTools))
	}
	var capabilities *externalCapabilities
	if capabilityErr == nil {
		capabilityCtx := ctx
		th.mu.Lock()
		worktreePath := strings.TrimSpace(th.WorktreePath)
		th.mu.Unlock()
		if worktreePath != "" && turnKit != nil {
			capabilityCtx = toolctx.WithWorktreeBinding(capabilityCtx, turnKit.RootDir(), worktreePath)
		}
		capabilities, capabilityErr = startExternalCapabilities(capabilityCtx, binding, threadRuntime)
	}
	if capabilities != nil {
		capabilities.publishArtifact = func(ctx context.Context, call providers.ToolCall, result toolresult.Result) error {
			return s.publishExternalArtifact(ctx, binding, th, turnID, call, result)
		}
		defer capabilities.Close()
	}
	var mcpServers []agentengine.MCPServer
	if capabilities != nil {
		mcpServers = []agentengine.MCPServer{capabilities.Binding()}
	}
	if capabilityErr == nil {
		capabilityErr = s.retainEngineScope(ctx, binding, agentengine.NormalizeEngineID(th.EngineID))
	}
	// Optional proxy methods do not establish ownership. Resolve capabilities
	// from this turn's captured graph once, so only one path can consume input.
	var engineDescriptor agentengine.Descriptor
	if capabilityErr == nil {
		engineDescriptor, capabilityErr = s.engineDescriptorForState(ctx, binding, agentengine.NormalizeEngineID(th.EngineID))
	}
	if capabilityErr == nil && hasPluginReferences(referenceParts) && !slices.Contains(engineDescriptor.Capabilities, "conversation-plugins") {
		capabilityErr = errors.New("the selected engine does not support conversation plugins; choose a compatible engine or remove the references")
	}
	engineHistory := history
	th.mu.Lock()
	seedID, externalRef, inheritedThrough := th.SeedID, th.EngineRef, th.InheritedThroughSeq
	th.mu.Unlock()
	if capabilityErr == nil && externalEngine && externalRef == "" && seedID != "" && inheritedThrough > 0 {
		var seed session.ContextSeed
		var found bool
		seed, found, capabilityErr = binding.Sessions.LoadContextSeed(seedID)
		if capabilityErr == nil && !found {
			capabilityErr = errors.New("inherited context seed is unavailable")
		}
		if capabilityErr == nil {
			for i := len(history) - 1; i >= 0; i-- {
				if history[i].Role == "user" && history[i].Seq > inheritedThrough {
					engineHistory = slices.Clone(history)
					engineHistory[i].Content = "Context from the earlier conversation (reference only):\n" + seed.Body +
						"\nCurrent user request:\n" + history[i].Content
					break
				}
			}
		}
	}
	hostSteering := slices.Contains(engineDescriptor.Capabilities, "host-managed-steering")
	nativeSteering := !hostSteering && slices.Contains(engineDescriptor.Capabilities, "active-turn-steering")
	var engine agentengine.Session
	if capabilityErr != nil {
		engine = agentengine.FailedSession(capabilityErr)
	} else {
		engine = s.rt.EngineSessionForThread(ctx, threadRuntime, agentengine.ThreadBinding{
			ThreadID:              th.ID,
			RootDir:               firstNonEmpty(turnRuntime.CWD, s.rt.RootDir),
			AdditionalDirectories: additionalDirectories,
			Model:                 th.Model,
			Effort:                th.ModelEffort,
			Speed:                 th.Speed,
			ModelOptions:          th.ModelOptions,
			PermissionMode:        turnRuntime.permissions().Mode,
			Instructions:          sessionInstructions,
			MCPServers:            mcpServers,
			ExternalRef:           th.EngineRef,
			PersistRef: func(ref string) error {
				return s.persistThreadEngineRef(binding, th.ID, ref)
			},
			PersistTurnRef: func(nativeTurnID string, pending bool) error {
				th.mu.Lock()
				defer th.mu.Unlock()
				for i := len(th.History) - 1; i >= 0; i-- {
					msg := &th.History[i]
					if msg.Role != "user" || msg.Steered {
						continue
					}
					// Settlement may reconcile an earlier canceled native turn before
					// admitting the new prompt. Match its durable ID, not the latest row.
					if !pending && nativeTurnID != "" && msg.EngineTurnID != nativeTurnID {
						continue
					}
					if th.PersistHistory {
						seq, ref := msg.Seq, th.EngineRef
						// Native output must keep draining while its boundary is made
						// durable. Settings can prepend a runtime prompt, so locate
						// the admitted user row again by its durable identity.
						th.mu.Unlock()
						err := binding.Sessions.SetHistoryEngineTurnID(th.ID, seq, ref, nativeTurnID, pending)
						th.mu.Lock()
						if err != nil {
							return err
						}
						msg = nil
						for j := range th.History {
							if th.History[j].Seq == seq && th.History[j].Role == "user" {
								msg = &th.History[j]
								break
							}
						}
						if msg == nil {
							return errors.New("native turn no longer has its admitted user message")
						}
					}
					msg.EngineTurnID = nativeTurnID
					msg.EngineTurnPending = pending
					return nil
				}
				return errors.New("native turn has no admitted user message")
			},
			RequestApproval: func(approvalCtx context.Context, request agentengine.ApprovalRequest) (agentengine.ApprovalDecision, error) {
				return s.requestEngineApproval(approvalCtx, th.ID, turnID, request)
			},
			RequestUserInput: func(inputCtx context.Context, request agentengine.UserInputRequest) (map[string][]string, error) {
				return s.requestEngineUserInput(inputCtx, th.ID, turnID, request)
			},
		})
	}
	if engine == nil {
		engine = runtime.EngineUnavailableSession(agentengine.NormalizeEngineID(th.EngineID))
	}
	// Bindings are acquired for this turn, including external-engine process
	// ownership. Release before publishing its terminal outcome or admitting
	// another turn, with the deferred call covering early exits as well.
	closeEngine := sync.OnceFunc(func() {
		if capabilities != nil {
			capabilities.Close()
		}
		_ = engine.Close(context.Background())
	})
	defer closeEngine()
	turnWorktreePath := ""
	var frozenTreeContext []agent.ContextSegment
	if th != nil {
		th.mu.Lock()
		turnWorktreePath = strings.TrimSpace(th.WorktreePath)
		if turnRuntime.ToolPolicy == nil {
			frozenTreeContext = th.frozenTreeContext
			th.frozenTreeContext = nil
		}
		if th.steerWake == nil {
			th.steerWake = make(chan struct{})
		}
		th.mu.Unlock()
	}
	if len(frozenTreeContext) > 0 {
		requestContext = append(append([]agent.ContextSegment(nil), requestContext...), frozenTreeContext...)
	}
	// The runner bookkeeping below (per-turn callback wiring, force-compact
	// flags, restore) only applies to the built-in wuu engine's native
	// runner. External-engine threads run through their selected engine
	// session instead and have no StreamRunner.
	var baseTurnTools agent.ToolExecutor
	var baseForceInitialCompact bool
	var baseResumeSampling bool
	var baseCompactOnly bool
	var baseToolWaitInterrupt func() <-chan struct{}
	var baseModelInterrupt func() <-chan struct{}
	var baseBeforeStep func() []providers.ChatMessage
	var baseBeforeRequestContext func() []agent.ContextSegment
	var baseOnRequestContext func(agent.RequestContextInfo)
	var baseOnCompactAttempt func(agent.CompactAttemptInfo)
	var baseOnToolBatchRejected func(agent.ToolBatchRejectionInfo)
	var baseOnUsage func(input, output int)
	var baseOnTokenUsage func(providers.TokenUsage)
	var baseArchiveHistory agent.HistoryArchiveFunc
	var baseCommitFreshContext agent.FreshContextCommitFunc
	restoreRunner := func() {}
	if runner != nil {
		baseTurnTools = runner.Tools
		if turnRuntime.ToolPolicy != nil {
			policy := pluginhost.SessionToolPolicy(*turnRuntime.ToolPolicy)
			if policy.Allow != nil && len(policy.Allow) == 0 {
				policy.Deny = append(append([]string(nil), policy.Deny...), "*")
			}
			runner.Tools = newSessionToolPolicyExecutor(runner.Tools, policy)
		}
		if turnRuntime.DisableTools {
			runner.Tools = newSessionToolPolicyExecutor(runner.Tools, pluginhost.SessionToolPolicy{Deny: []string{"*"}})
		}
		baseForceInitialCompact = runner.ForceInitialCompact
		baseResumeSampling = runner.ResumeSampling
		baseCompactOnly = runner.CompactOnly
		baseToolWaitInterrupt = runner.ToolWaitInterrupt
		baseModelInterrupt = runner.ModelInterrupt
		baseBeforeStep = runner.BeforeStep
		baseBeforeRequestContext = runner.BeforeRequestContext
		baseOnRequestContext = runner.OnRequestContext
		baseOnCompactAttempt = runner.OnCompactAttempt
		baseOnToolBatchRejected = runner.OnToolBatchRejected
		baseOnUsage = runner.OnUsage
		baseOnTokenUsage = runner.OnTokenUsage
		baseArchiveHistory = runner.ArchiveHistory
		baseCommitFreshContext = runner.CommitFreshContext
		var restoreRunnerOnce sync.Once
		restoreRunner = func() {
			restoreRunnerOnce.Do(func() {
				runner.Tools = baseTurnTools
				runner.ForceInitialCompact = baseForceInitialCompact
				runner.ResumeSampling = baseResumeSampling
				runner.CompactOnly = baseCompactOnly
				runner.ToolWaitInterrupt = baseToolWaitInterrupt
				runner.ModelInterrupt = baseModelInterrupt
				runner.BeforeStep = baseBeforeStep
				runner.BeforeRequestContext = baseBeforeRequestContext
				runner.OnRequestContext = baseOnRequestContext
				runner.OnCompactAttempt = baseOnCompactAttempt
				runner.OnToolBatchRejected = baseOnToolBatchRejected
				runner.OnUsage = baseOnUsage
				runner.OnTokenUsage = baseOnTokenUsage
				runner.ArchiveHistory = baseArchiveHistory
				runner.CommitFreshContext = baseCommitFreshContext
			})
		}
		if th != nil {
			runner.ToolWaitInterrupt = th.steerWaitInterrupt
			runner.ModelInterrupt = th.modelPreemptInterrupt
		} else {
			runner.ToolWaitInterrupt = nil
			runner.ModelInterrupt = nil
		}
		runner.CommitFreshContext = func(commitCtx context.Context, messages []providers.ChatMessage, head int, key string, note agent.CompactionNote) ([]providers.ChatMessage, int, error) {
			if err := commitCtx.Err(); err != nil {
				return nil, head, err
			}
			if th == nil || !th.PersistHistory {
				return nil, head, errors.New("durable session history is unavailable")
			}
			inheritMessageRelation(messages, turnRuntime.MessageRelation)
			records := historyRecordsFromChatMessages(messages)
			checkpoint, err := binding.Sessions.StoreContextWindow(th.ID, records, head, session.CompactionNote{
				ProviderKey: key, Markdown: note.Markdown, CoveredMessages: note.CoveredMessages, CoveredHash: note.CoveredHash,
			})
			if err != nil {
				return nil, head, err
			}
			committed := providers.CloneChatMessages(messages)
			index := 0
			for i := range committed {
				if shouldPersistMessage(committed[i]) {
					committed[i].Seq = checkpoint.Replacement[index].Seq
					index++
				}
			}
			for _, record := range checkpoint.Replacement[len(records):] {
				if strings.EqualFold(record.Role, "meta") {
					continue
				}
				persisted, err := persistedMessageFromHistoryRecord(record)
				if err != nil {
					return nil, head, err
				}
				committed = append(committed, chatMessagesFromPersistedMessages([]persistedMessage{persisted})...)
			}
			return committed, checkpoint.ThroughSeq, nil
		}
		runner.ArchiveHistory = nil
		if th != nil && th.PersistHistory {
			runner.ArchiveHistory = func(archiveCtx context.Context, messages []providers.ChatMessage) (agent.HistoryArchive, error) {
				inheritMessageRelation(messages, turnRuntime.MessageRelation)
				th.mu.Lock()
				th.bindStreamDisplayIDsLocked(turnID, messages)
				th.mu.Unlock()
				seqs, endSeq, err := appendChatMessagesReturningSeqs(binding.Sessions, th.ID, messages)
				if err != nil {
					// These messages left the live steer queue but were not sent.
					// Clear its optimistic view before publishing held recovery.
					for _, message := range messages {
						if message.Steered && isHumanUserMessage(message) {
							notify(NotificationTurnUnsteered, TurnUnsteeredNotification{ThreadID: th.ID, SteerID: message.ClientID})
						}
					}
					return agent.HistoryArchive{}, err
				}
				// A rejected steer remains held. Publish its transcript item only
				// after the atomic history/receipt checkpoint has succeeded.
				th.mu.Lock()
				if th.currentTurn == turnID {
					th.stampDurableAgentMessageSeqsLocked(turnID, messages, seqs)
				}
				var batch []outboundNotification
				for _, message := range messages {
					if message.Steered && isHumanUserMessage(message) {
						batch = append(batch, th.materializeSteerLocked(turnID, message, time.Now().UTC())...)
					}
				}
				th.mu.Unlock()
				notifyBatch(batch)
				if endSeq > 0 {
					return agent.HistoryArchive{Seqs: seqs, HeadSeq: endSeq}, nil
				}
				page, err := binding.Sessions.WithContext(archiveCtx).
					ReadHistoryPage(th.ID, 1, 1)
				if err != nil {
					return agent.HistoryArchive{}, err
				}
				return agent.HistoryArchive{Seqs: seqs, HeadSeq: page.HeadSeq}, nil
			}
		}
	}
	defer restoreRunner()
	// Fork-to-worktree step 5: bind the thread's isolated checkout into the
	// tool execution context. All turn variants funnel through here, so a
	// worktree-bound thread's file/shell tools switch their execution CWD to
	// the checkout (after their ordinary sandbox checks) even when the
	// runtime happens to be rooted at the parent repo.
	if turnWorktreePath != "" && turnKit != nil {
		ctx = toolctx.WithWorktreeBinding(ctx, turnKit.RootDir(), turnWorktreePath)
	}
	turnPermissions := turnRuntime.permissions()
	turnRuntime = turnRuntime.withPermissions(turnPermissions)
	// Assigned unconditionally every turn: the runner is per-thread and
	// long-lived, so a /compact turn must not leave the force flag armed
	// for the turns that follow it.
	if runner != nil {
		runner.ForceInitialCompact = turnRuntime.ForceCompact
		runner.ResumeSampling = turnRuntime.ResumeAfterTurnID != ""
		runner.CompactOnly = turnRuntime.CompactOnly
	}
	reviewIntent := &nativeReviewIntent{}
	reviewIntent.append(history)
	if threadRuntime != nil {
		if threadRuntime.Toolkit != nil && s.rt.UserBinding().Domain() == "personal" {
			threadRuntime.Toolkit.SetFileActionGate(s.personalFileGate)
			threadRuntime.Toolkit.SetCommandActionGate(s.personalCommandGate)
		}
		th.mu.Lock()
		approveForMe := th.ApproveForMe && approvefor.EnabledForMode(turnPermissions.Mode)
		th.mu.Unlock()
		var reviewer tools.Reviewer
		if runner != nil {
			reviewer = turnScopedReviewer{server: s, turnID: turnID, runner: runner, intent: reviewIntent}
		}
		// External engines own inference. Keep review-required actions blocked
		// rather than silently invoking the workspace's unrelated Wuu model.
		threadRuntime.ConfigureExecutionPermissions(turnPermissions, approveForMe, reviewer)
	}
	// Resolve the real runtime context ceiling for the active provider/model
	// so turn/usage notifications can drive a "已用 / 总数" meter in the UI.
	// Model-step dispatch updates these fields; totals remain turn-wide.
	contextWindowTokens := usageContextWindowTokens(runner)
	usageProvider := turnRuntime.ProviderName
	var usageRevision uint64
	usageModel := th.Model
	if runner != nil {
		usageModel = runner.Model
	}
	toolRecordStart := 0
	if threadRuntime != nil && threadRuntime.Toolkit != nil {
		toolRecordStart = len(threadRuntime.Toolkit.ToolTelemetry())
	}
	// Forward provider-reported token usage into throttled "turn/usage"
	// notifications so live UIs can render a real token-speed gauge when the
	// provider exposes stream-time cumulative usage. We keep completed calls
	// separate from the in-flight call because stream usage snapshots are
	// cumulative for the current provider request, not deltas.
	const usageNotifyInterval = 100 * time.Millisecond
	var usagePushMu sync.Mutex
	var lastUsagePushAt time.Time
	var lastUsagePushed providers.TokenUsage
	var lastContextTokensPushed int
	var completedUsage providers.TokenUsage
	var liveUsage providers.TokenUsage
	addUsage := func(a, b providers.TokenUsage) providers.TokenUsage {
		return providers.TokenUsage{
			InputTokens:         a.InputTokens + b.InputTokens,
			OutputTokens:        a.OutputTokens + b.OutputTokens,
			CacheCreationTokens: a.CacheCreationTokens + b.CacheCreationTokens,
			CacheReadTokens:     a.CacheReadTokens + b.CacheReadTokens,
		}
	}
	notifyUsage := func(snapshot providers.TokenUsage, contextTokens int, force bool) {
		now := time.Now()
		usagePushMu.Lock()
		// The stream's final EventUsage and the loop's per-call
		// OnTokenUsage both report the same cumulative totals; pushing
		// an unchanged snapshot again is pure noise for consumers.
		if snapshot == lastUsagePushed && contextTokens == lastContextTokensPushed && !lastUsagePushAt.IsZero() {
			usagePushMu.Unlock()
			return
		}
		shouldPush := force || lastUsagePushAt.IsZero() || now.Sub(lastUsagePushAt) >= usageNotifyInterval
		if shouldPush {
			lastUsagePushAt = now
			lastUsagePushed = snapshot
			lastContextTokensPushed = contextTokens
		}
		model, provider, revision, ceiling := usageModel, usageProvider, usageRevision, contextWindowTokens
		if revision == 0 {
			provider = ""
		}
		usagePushMu.Unlock()
		if !shouldPush {
			return
		}
		notify(NotificationTurnUsage, TurnUsageNotification{
			ThreadID:               th.ID,
			TurnID:                 turnID,
			Model:                  model,
			Provider:               provider,
			ModelSelectionRevision: revision,
			InputTokens:            snapshot.InputTokens,
			OutputTokens:           snapshot.OutputTokens,
			ContextTokens:          contextTokens,
			CacheCreationTokens:    snapshot.CacheCreationTokens,
			CacheReadTokens:        snapshot.CacheReadTokens,
			ContextWindowTokens:    ceiling,
		})
	}
	if runner != nil {
		runner.OnUsage = func(inputTokens, outputTokens int) {
			if baseOnUsage != nil {
				baseOnUsage(inputTokens, outputTokens)
			}
		}
	}
	var contextRequests []sessiontrace.RequestContextRecord
	var providerStates []sessiontrace.ProviderStateRecord
	var compactAttempts []sessiontrace.CompactRecord
	var barrierRejections []sessiontrace.BarrierToolBatchRejectionRecord
	if runner != nil {
		runner.OnTokenUsage = func(usage providers.TokenUsage) {
			if baseOnTokenUsage != nil {
				baseOnTokenUsage(usage)
			}
			attachUsageToLatestRequestContext(contextRequests, usage)
			usagePushMu.Lock()
			completedUsage = addUsage(completedUsage, usage)
			liveUsage = providers.TokenUsage{}
			usageSnapshot := completedUsage
			usagePushMu.Unlock()
			notifyUsage(usageSnapshot, usage.TotalContextTokens(), true)
		}
		runner.OnRequestContext = func(info agent.RequestContextInfo) {
			if baseOnRequestContext != nil {
				baseOnRequestContext(info)
			}
			contextRequests = append(contextRequests, sessiontrace.RequestContextRecord{
				StepIndex:                info.StepIndex,
				TransientMessages:        info.TransientMessages,
				ContentBytes:             info.ContentBytes,
				BlockKinds:               append([]string(nil), info.BlockKinds...),
				BlockKindCounts:          cloneStringIntMap(info.BlockKindCounts),
				BlockKindBytes:           cloneStringIntMap(info.BlockKindBytes),
				SegmentLifecycleCounts:   cloneStringIntMap(info.SegmentLifecycleCounts),
				SegmentPlacementCounts:   cloneStringIntMap(info.SegmentPlacementCounts),
				SegmentCachePolicyCounts: cloneStringIntMap(info.SegmentCachePolicyCounts),
				MessageCount:             info.MessageCount,
				SystemMessages:           info.SystemMessages,
				HiddenMessages:           info.HiddenMessages,
				ToolCount:                info.ToolCount,
				StablePrefix:             info.StablePrefix,
				TurnPrefix:               info.TurnPrefix,
				DynamicBytes:             info.DynamicBytes,
				SystemBytes:              info.SystemBytes,
				StablePrefixBytes:        info.StablePrefixBytes,
				TurnPrefixBytes:          info.TurnPrefixBytes,
				MessageBytes:             info.MessageBytes,
				ToolSchemaBytes:          info.ToolSchemaBytes,
				LoadableToolCount:        info.LoadableToolCount,
				LoadableToolSchemaBytes:  info.LoadableToolSchemaBytes,
				LoadableToolSurfaceHash:  info.LoadableToolSurfaceHash,
				SystemHash:               info.SystemHash,
				StablePrefixHash:         info.StablePrefixHash,
				TurnPrefixHash:           info.TurnPrefixHash,
				ToolSurfaceHash:          info.ToolSurfaceHash,
				PromptCacheKey:           info.PromptCacheKey,
				InputTokens:              info.InputTokens,
				OutputTokens:             info.OutputTokens,
				CacheCreationTokens:      info.CacheCreationTokens,
				CacheReadTokens:          info.CacheReadTokens,
				SystemSections:           requestContextSystemSections(info.SystemSections),
			})
		}
		runner.OnCompactAttempt = func(info agent.CompactAttemptInfo) {
			if baseOnCompactAttempt != nil {
				baseOnCompactAttempt(info)
			}
			compactAttempts = append(compactAttempts, compactRecord(info))
		}
		runner.OnToolBatchRejected = func(info agent.ToolBatchRejectionInfo) {
			if baseOnToolBatchRejected != nil {
				baseOnToolBatchRejected(info)
			}
			barrierRejections = append(barrierRejections, barrierToolBatchRejectionRecord(info))
		}
		runner.BeforeStep = func() []providers.ChatMessage {
			var messages []providers.ChatMessage
			if baseBeforeStep != nil {
				messages = append(messages, baseBeforeStep()...)
			}
			th.mu.Lock()
			s.pruneRevokedSteersLocked(th)
			// A terminal event can arrive after the durable pending-result scan
			// has already included that result in this turn.
			th.pendingSteers = slices.DeleteFunc(th.pendingSteers, func(message providers.ChatMessage) bool {
				ids := agentCompletionResultIDs(message.ClientID)
				if len(ids) == 0 {
					return false
				}
				for _, id := range ids {
					if !slices.Contains(turnRuntime.AgentCompletionResultIDs, id) {
						return false
					}
				}
				return true
			})
			var nativePending []providers.ChatMessage
			if !hostSteering {
				var generated []providers.ChatMessage
				for _, pending := range th.pendingSteers {
					if isHumanUserMessage(pending) {
						nativePending = append(nativePending, pending)
					} else {
						generated = append(generated, pending)
					}
				}
				th.pendingSteers = generated
			}
			steers, batch := th.takePendingSteersLocked(turnID, time.Now().UTC())
			th.pendingSteers = append(th.pendingSteers, nativePending...)
			th.resetSteerWakeLocked()
			th.resetModelPreemptLocked()
			// This admission starts a fresh model stream; late events from the
			// preempted transport are no longer accepted.
			th.preemptingAgentTurnID = ""
			for _, msg := range steers {
				delete(th.pendingSteerControls, msg.ClientID)
			}
			th.mu.Unlock()
			notifyBatch(batch)
			reviewIntent.append(steers)
			for _, steer := range steers {
				if ids := agentCompletionResultIDs(steer.ClientID); len(ids) > 0 {
					turnRuntime.AgentCompletionResultIDs = append(turnRuntime.AgentCompletionResultIDs, ids...)
				}
			}
			if len(steers) > 0 {
				messages = append(messages, steers...)
			}
			// Isolated turns cannot absorb unrelated durable results. Leave their
			// delivery obligations intact for a separate ordinary turn.
			var completionBatch []outboundNotification
			// Reused runtimes have no installation replay to collect retained
			// agent results after a human message permits recovery. Collect them
			// with the same pause and answer-receipt gates as process results.
			if turnRuntime.ToolPolicy == nil && threadRuntime != nil && threadRuntime.AgentControl != nil {
				control := threadRuntime.AgentControl
				pending, pendingErr := control.PendingRootAgentCompletions()
				if pendingErr != nil {
					providers.DebugLogf("read pending agent completions for thread %q: %v", th.ID, pendingErr)
				}
				for _, completion := range pending {
					if slices.Contains(turnRuntime.AgentCompletionResultIDs, completion.ResultID) {
						continue
					}
					if err := gateAlreadyDeliveredCompletions(history, threadRuntime, []string{completion.ResultID}, nil); err != nil {
						if !errors.Is(err, errAgentCompletionAlreadyDelivered) {
							providers.DebugLogf("reconcile agent completion %q for thread %q: %v", completion.ResultID, th.ID, err)
						}
						continue
					}
					if s.completionDeliveryPaused(th, []string{completion.ResultID}, nil) {
						continue
					}
					message := control.AgentCompletionChatMessage(completion.Snapshot, agentthread.RootPath)
					message.ClientID = agentCompletionClientIDForResult(completion.ResultID)
					message.Steered = true
					messages = append(messages, message)
					turnRuntime.AgentCompletionResultIDs = append(turnRuntime.AgentCompletionResultIDs, completion.ResultID)
					th.mu.Lock()
					completionBatch = append(completionBatch, th.materializeSteerLocked(turnID, message, time.Now().UTC())...)
					th.mu.Unlock()
				}
			}
			// Completed processes join the next request while work is active.
			// Keep the durable obligation until this turn's answer is persisted;
			// the existing completion queue remains the recovery path on failure.
			if turnRuntime.ToolPolicy == nil && threadRuntime != nil && threadRuntime.ProcessManager != nil {
				manager := threadRuntime.ProcessManager
				pending, err := manager.PendingCompletions()
				if err != nil {
					providers.DebugLogf("read active process completions for thread %q: %v", th.ID, err)
				}
				for _, p := range pending {
					event := process.Event{Process: p}
					if slices.Contains(turnRuntime.ProcessCompletionIDs, p.ID) || !processEventBelongsToThread(th.ID, threadRuntime.AgentControl, event) {
						continue
					}
					if s.completionDeliveryPaused(th, nil, []string{p.ID}) {
						continue
					}
					// An answer can survive a restart before its delivery acknowledgement.
					// Reconcile that receipt just as synthetic turn admission does.
					if err := gateAlreadyDeliveredCompletions(history, threadRuntime, nil, []string{p.ID}); err != nil {
						if !errors.Is(err, errAgentCompletionAlreadyDelivered) {
							providers.DebugLogf("reconcile active process completion %q for thread %q: %v", p.ID, th.ID, err)
						}
						continue
					}
					message := processCompletionChatMessage(manager, event)
					message.Steered = true
					messages = append(messages, message)
					turnRuntime.ProcessCompletionIDs = append(turnRuntime.ProcessCompletionIDs, p.ID)
					th.mu.Lock()
					completionBatch = append(completionBatch, th.materializeSteerLocked(turnID, message, time.Now().UTC())...)
					th.mu.Unlock()
				}
			}
			// The pause gate reads the turn projection, including a failed
			// explicit recovery that collected results without a new event.
			notifyBatch(completionBatch)
			return messages
		}
		turnRequestContext := cloneContextSegments(requestContext)
		runner.BeforeRequestContext = func() []agent.ContextSegment {
			var segments []agent.ContextSegment
			if baseBeforeRequestContext != nil {
				segments = append(segments, baseBeforeRequestContext()...)
			}
			th.mu.Lock()
			activeSteerContextSet := th.activeSteerContextSet
			activeSteerDocument := th.activeSteerDocument
			th.mu.Unlock()
			segments = append(
				segments,
				activeDocumentContextForTurn(turnRequestContext, activeSteerContextSet, activeSteerDocument)...,
			)
			return segments
		}
	}
	driverCtx := ctx
	joinNativeSteering := func() {}
	if native, ok := engine.(agentengine.SteeringSession); ok && nativeSteering && th.PersistHistory {
		th.mu.Lock()
		th.nativeSteerUnsupported = false
		th.mu.Unlock()
		joinNativeSteering = s.startNativeSteering(driverCtx, th, turnID, native)
	}
	turnResult, err := engine.RunTurn(driverCtx, agentengine.TurnInput{History: engineHistory}, func(ev providers.StreamEvent) {
		th.streamMu.Lock()
		defer th.streamMu.Unlock()
		th.mu.Lock()
		if th.currentTurn != turnID {
			th.mu.Unlock()
			return
		}
		var runningSnapshot *Thread
		if ev.Type == providers.EventModelStep && ev.ModelStep != nil {
			step := *ev.ModelStep
			// Legacy embedded clients may omit a named provider. They still
			// use the admitted turn route, never the pending selection.
			if step.Provider == "" && step.Revision == 0 {
				step.Provider = turnRuntime.ProviderName
			}
			ev.ModelStep = &step
			changed := th.runningProviderName != step.Provider || th.runningModel != step.Model || th.runningModelRevision != step.Revision
			th.runningProviderName, th.runningModel, th.runningModelRevision = step.Provider, step.Model, step.Revision
			if changed {
				snapshot := th.snapshotLocked()
				runningSnapshot = &snapshot
			}
		}
		batch := th.applyStreamEventWithRelationLocked(turnID, ev, time.Now().UTC(), turnRuntime.MessageRelation)
		th.mu.Unlock()
		if ev.Type == providers.EventModelStep && ev.ModelStep != nil {
			usagePushMu.Lock()
			usageProvider, usageModel, usageRevision = ev.ModelStep.Provider, ev.ModelStep.Model, ev.ModelStep.Revision
			if ev.ModelStep.ContextWindowTokens != 0 || ev.ModelStep.Revision != 0 {
				contextWindowTokens = ev.ModelStep.ContextWindowTokens
			}
			lastUsagePushAt = time.Time{}
			usagePushMu.Unlock()
			if runningSnapshot != nil {
				_ = s.notifyThreadUpdated(th.state, *runningSnapshot)
			}
		}
		if ev.Type == providers.EventUsage && ev.Usage != nil {
			usagePushMu.Lock()
			liveUsage = *ev.Usage
			usageSnapshot := addUsage(completedUsage, liveUsage)
			usagePushMu.Unlock()
			notifyUsage(usageSnapshot, ev.Usage.TotalContextTokens(), false)
		}
		if ev.Type == providers.EventProviderState && ev.ProviderState != nil {
			providerStates = append(providerStates, providerStateRecord(ev.ProviderState))
		}
		notifyBatch(batch)
		if ev.Type != providers.EventModelPreempted {
			notify(NotificationTurnEvent, TurnEventNotification{
				ThreadID: th.ID,
				TurnID:   turnID,
				Event:    sanitizeStreamEvent(ev),
			})
		}
	})
	joinNativeSteering()
	closeEngine()
	// RunTurn returns the engine outcome; the built-in wuu engine's result is
	// the native loop result the rest of the turn accounting consumes.
	res := turnResult.Result
	inheritMessageRelation(res.NewMessages, turnRuntime.MessageRelation)
	inheritMessageRelation(res.DurableNewMessages, turnRuntime.MessageRelation)
	for index := range res.ModelSteps {
		if res.ModelSteps[index].Provider == "" && res.ModelSteps[index].Revision == 0 {
			res.ModelSteps[index].Provider = turnRuntime.ProviderName
		}
	}
	recordedProvider, recordedModel := loopResultModelIdentity(res, turnRuntime.ProviderName, turnRuntime.Model)
	th.mu.Lock()
	title, threadCWD := th.Title, th.CWD
	th.mu.Unlock()
	_, stopErr := binding.DispatchHook(ctx, hookspkg.Stop, &hookspkg.Input{
		SessionID: th.ID,
		CWD:       threadCWD,
		Title:     title,
		Message:   stopHookMessage(res),
	})
	err = errors.Join(err, stopErr)
	// RunWithCallback has consumed every per-turn callback. Restore the
	// long-lived runner before the thread can become idle and admit another
	// turn; the deferred call remains as panic-safe cleanup.
	restoreRunner()
	s.rt.ActivityRegistry.EndExecution(th.ID, browserTurn.executionID)
	browserCleanupErr := s.finishBrowserTurn(browserTurn, turnKit)

	if errors.Is(err, context.Canceled) && !errors.Is(err, agent.ErrModelReceiptLifecycle) {
		th.mu.Lock()
		handoff := th.completeAfterAnswerReadyCancel && !th.interrupting && currentTurnIsAnswerReadyLocked(th)
		th.mu.Unlock()
		if handoff {
			err = nil
		}
	}
	err = errors.Join(err, browserCleanupErr)

	now := time.Now().UTC()
	completionAnswerReady := false
	if err == nil && len(turnRuntime.AgentCompletionResultIDs) > 0 {
		completionAnswerReady = markAgentCompletionAnswer(&res, turnRuntime.AgentCompletionResultIDs)
	}
	processCompletionAnswerReady := false
	if err == nil && len(turnRuntime.ProcessCompletionIDs) > 0 {
		processCompletionAnswerReady = markProcessCompletionAnswer(&res, turnRuntime.ProcessCompletionIDs)
	}
	th.mu.Lock()
	if th.currentTurn != turnID {
		th.mu.Unlock()
		return errors.New("turn ownership changed before durable settlement")
	}
	var historyErr error
	var persistErr error
	turnKind := th.currentTurnKind
	res.NewMessages = th.trimExternalArtifactMessagesLocked(turnID, res.NewMessages)
	if res.DurableMessagesTracked {
		res.DurableNewMessages = th.trimExternalArtifactMessagesLocked(turnID, res.DurableNewMessages)
	}
	// Retain every valid message the loop produced, including partial assistant
	// output and paired tool calls/results from failed or interrupted turns.
	persistNewMessages := err == nil || len(res.NewMessages) > 0
	if persistNewMessages {
		rewriteHistory := res.HistoryRewritten
		if res.HistoryRewritten {
			th.History = cloneHistory(res.NewMessages)
		} else {
			th.History = append(th.History, res.NewMessages...)
		}
		if repaired, nerr := providers.RepairAndValidateToolCallHistory(th.History); nerr != nil {
			historyErr = nerr
		} else if !reflect.DeepEqual(repaired, th.History) {
			th.History = repaired
			rewriteHistory = true
		}
		if historyErr != nil {
			persistErr = historyErr
		} else if err != nil {
			persistErr = s.persistFailedTurnResultLocked(th, res, rewriteHistory, turnRuntime.ProviderName, turnRuntime.Model, turnRuntime.HistoryBaselineSeq)
		} else {
			persistErr = s.persistTurnResultLocked(th, res, rewriteHistory, turnRuntime.ProviderName, turnRuntime.Model, turnRuntime.HistoryBaselineSeq)
		}
	} else if res.HistoryRewritten && len(res.NewMessages) > 0 && th.PersistHistory {
		th.History = cloneHistory(res.NewMessages)
		if repaired, nerr := providers.RepairAndValidateToolCallHistory(th.History); nerr != nil {
			historyErr = nerr
		} else if !reflect.DeepEqual(repaired, th.History) {
			th.History = repaired
		}
		if historyErr != nil {
			persistErr = historyErr
		} else {
			persistErr = s.persistFailedTurnResultLocked(th, res, true, turnRuntime.ProviderName, turnRuntime.Model, turnRuntime.HistoryBaselineSeq)
		}
	} else {
		if usageErr := appendLoopTokenUsage(binding.Sessions, th.ID, turnRuntime.ProviderName, turnRuntime.Model, res); usageErr != nil {
			persistErr = usageErr
		} else if th.PersistHistory {
			persistErr = binding.Sessions.UpdateIndex(th.ID, persistableMessageCount(th.History), threadPreview(ownThreadHistory(th.History, th.InheritedThroughSeq)))
		}
	}
	if persistErr == nil && th.PersistHistory {
		persistErr = persistDriverCheckpoint(binding, th.ID, res)
	}
	durabilityErr = errors.Join(durabilityErr, persistErr)
	status := TurnStatusCompleted
	if err != nil {
		status = TurnStatusFailed
		if errors.Is(err, context.Canceled) && !errors.Is(err, agent.ErrModelReceiptLifecycle) {
			status = TurnStatusInterrupted
		}
	}
	if err == nil && persistErr != nil {
		err = persistErr
		status = TurnStatusFailed
	} else if err != nil && persistErr != nil {
		err = errors.Join(err, persistErr)
	}
	var titleHistory []providers.ChatMessage
	if err == nil {
		// Title generation must use the admission snapshot, not th.History.
		// A successful turn may replace th.History with compacted provider
		// history, where the original first user prompt has been summarized away
		// or a later retained user message looks like the first one. The admission
		// snapshot is immutable for this run and supplies the first-turn title
		// source when no durable summary exists yet. Retries prefer that summary.
		titleHistory = cloneHistory(history)
	}
	accountingTurn := th.ensureTurnLocked(turnID, now)
	startedAt := now
	if accountingTurn.StartedAt != nil {
		startedAt = *accountingTurn.StartedAt
	}
	var reconnectItem *ThreadItem
	if item, ok := streamReconnectItemForPersistLocked(th, turnID); ok {
		reconnectItem = &item
	}
	th.mu.Unlock()

	// Persist a terminal boundary for every user turn, including ordinary
	// successes. History projection uses this durable timestamp to restore the
	// elapsed duration after restart instead of fabricating a sub-second result.
	// Internal successful continuations are still folded into the visible turn.
	shouldPersistTerminal := status != TurnStatusCompleted || turnKind == TurnKindUser
	var structured *TurnError
	if err != nil {
		value := BuildTurnError(err, turnRuntime.ProviderName)
		structured = &value
	}
	var terminalErr error
	if shouldPersistTerminal {
		terminalErr = s.persistTurnTerminal(th, turnID, turnKind, status, structured, now, reconnectItem, recordedProvider, recordedModel, providers.TokenUsage{
			InputTokens: res.InputTokens, OutputTokens: res.OutputTokens,
			CacheCreationTokens: res.CacheCreationTokens, CacheReadTokens: res.CacheReadTokens,
		})
	}
	durabilityErr = errors.Join(durabilityErr, terminalErr)
	if terminalErr != nil {
		if err != nil {
			err = errors.Join(err, terminalErr)
		} else {
			err = terminalErr
			status = TurnStatusFailed
			titleHistory = nil
		}
	}

	th.mu.Lock()
	turn := th.finishTurnLocked(turnID, status, err, now, string(res.FinishReason), res.StopReason, res.Truncated)
	turn.ModelProvider, turn.Model = recordedProvider, recordedModel
	applyTokenUsageToTurn(&turn, providers.TokenUsage{
		InputTokens:         res.InputTokens,
		OutputTokens:        res.OutputTokens,
		CacheCreationTokens: res.CacheCreationTokens,
		CacheReadTokens:     res.CacheReadTokens,
	}, res.ContextTokens, recordedModel)
	th.replaceTurnLocked(turn)
	th.mu.Unlock()

	tracePath, traceErr := s.persistTurnTrace(binding, threadRuntime, runner, th.ID, turnRuntime, turn, res, err, toolRecordStart, contextRequests, providerStates, compactAttempts, barrierRejections)
	indexError := ""
	if traceErr != nil {
		tracePath = ""
		indexError = "Selected index write was not confirmed; its outcome may be unknown."
	}

	// Surface the Go core's typed error classification to clients while
	// preserving the raw Error string inside the structured payload.
	if err != nil {
		value := BuildTurnError(err, turnRuntime.ProviderName)
		structured = &value
		turn.Error = structured
	}
	th.mu.Lock()
	if structured != nil {
		th.replaceTurnLocked(turn)
	}
	// Keep the execution lease through trace persistence and runner cleanup so
	// the next turn cannot observe a half-restored runtime.
	var nativeHeld []queuedTurn
	th.interrupting = false
	resumeSteerIDs := th.interruptResumeSteerIDs
	if th.interruptResumeTurnID != turnID {
		resumeSteerIDs = nil
	}
	th.interruptResumeTurnID = ""
	th.interruptResumeSteerIDs = nil
	s.pruneRevokedSteersLocked(th)
	unconsumedSteers := th.drainPendingSteersLocked()
	if nativeSteering && th.PersistHistory && !th.nativeSteerUnsupported {
		var human, generated []providers.ChatMessage
		for _, message := range unconsumedSteers {
			if isHumanUserMessage(message) {
				human = append(human, message)
			} else {
				generated = append(generated, message)
			}
		}
		if len(human) > 0 {
			entries := queuedTurnsFromSteers(human)
			th.applySteerDocumentOverridesLocked(entries)
			for index := range entries {
				entries[index].origin = session.HeldUserWorkOriginSteer
			}
			var holdErr error
			nativeHeld, holdErr = s.appendHeldUserTurns(binding, th.ID, entries)
			if holdErr != nil {
				providers.DebugLogf("retain native steering at turn completion for %q: %v", th.ID, holdErr)
			}
		}
		unconsumedSteers = generated
	}
	if len(unconsumedSteers) > 0 {
		if threadRuntime != nil && threadRuntime.AgentControl != nil {
			unconsumedSteers = filterConsumedAgentCompletionSteers(unconsumedSteers, threadRuntime.AgentControl)
		}
		if len(unconsumedSteers) > 0 {
			queuedSteers := coalescedQueuedTurnsFromSteers(unconsumedSteers)
			for i := range queuedSteers {
				if c, ok := th.pendingSteerControls[queuedSteers[i].msg.ClientID]; ok {
					queuedSteers[i].snapshot.Control = &c
					delete(th.pendingSteerControls, queuedSteers[i].msg.ClientID)
				}
			}
			th.applySteerDocumentOverridesLocked(queuedSteers)
			ready := queuedSteers[:0]
			for _, entry := range queuedSteers {
				if isHumanUserMessage(entry.msg) {
					held, found, loadErr := s.findHeldUserTurn(binding, th.ID, entry.id)
					if loadErr != nil {
						providers.DebugLogf("recover pending steer %q: %v", entry.id, loadErr)
						continue
					}
					if found {
						entry = held
						entry.origin = session.HeldUserWorkOriginQueue
						entry.msg.Steered = false
						if err := s.persistUpdatedUserTurn(binding, th.ID, held, entry); err != nil {
							providers.DebugLogf("requeue pending steer %q: %v", entry.id, err)
							continue
						}
					}
				}
				ready = append(ready, entry)
			}
			s.prependQueuedUserTurns(th.ID, ready)
		}
	}
	// Retry only acknowledgement writes after a saved answer. Inference and
	// persistence failures leave the obligation pending for explicit recovery;
	// replaying them here would reset the request layer's retry budget.
	completionClaimFailed := false
	if err == nil && completionAnswerReady && persistErr == nil && threadRuntime != nil && threadRuntime.AgentControl != nil {
		for _, resultID := range turnRuntime.AgentCompletionResultIDs {
			resultID = strings.TrimSpace(resultID)
			if resultID == "" {
				continue
			}
			claimed, consumedBy, claimErr := threadRuntime.AgentControl.ClaimAgentResultDeliveryID(resultID, "auto_completion")
			if claimErr != nil {
				completionClaimFailed = true
				providers.DebugLogf("persist completed agent result claim %q for thread %q: %v", resultID, th.ID, claimErr)
				continue
			}
			if !claimed && consumedBy == "" {
				completionClaimFailed = true
				providers.DebugLogf("completed agent result %q disappeared before claim for thread %q", resultID, th.ID)
			}
		}
	}
	processCompletionClaimFailed := false
	if err == nil && processCompletionAnswerReady && persistErr == nil && threadRuntime != nil && threadRuntime.ProcessManager != nil {
		for _, processID := range turnRuntime.ProcessCompletionIDs {
			processID = strings.TrimSpace(processID)
			if processID == "" {
				continue
			}
			if _, markErr := threadRuntime.ProcessManager.MarkCompletionDelivered(processID, "auto_completion"); markErr != nil {
				processCompletionClaimFailed = true
				providers.DebugLogf("persist completed process delivery %q for thread %q: %v", processID, th.ID, markErr)
			}
		}
	}
	th.releaseTurnExecutionLocked(turnID)
	th.mu.Unlock()
	s.resumeInterruptedSteers(binding, th.ID, resumeSteerIDs)
	if len(nativeHeld) > 0 {
		s.notifyHeldUserTurnsWithError(th.ID, nativeHeld, "native turn ended before steering input was accepted")
	}
	// A terminal notification is the client-visible completion barrier. By the
	// time it is published all durable settlement and runtime cleanup
	// is finished, and the execution lease is available for the next request.
	// Local queue drains are kicked only after this write, preserving terminal
	// before successor ordering on this server without making an immediate user
	// turn spuriously fail as busy.
	awaitingAutoContinuation := err == nil && threadRuntimeAwaitsAutoContinuation(th, threadRuntime)
	executionRetryPrompt := ""
	executionRunError := err
	var runUpdate Run
	hasRunUpdate := false
	if runID := strings.TrimSpace(turnRuntime.ExecutionRunID); runID != "" {
		if err == nil && turn.Status == TurnStatusCompleted {
			awaitingAutoContinuation, executionRetryPrompt, executionRunError = s.executionRunSuccessfulTurnOutcome(runID, th.ID, threadRuntime, res.Content)
		}
		settled, _, settleErr := s.settleExecutionRunTurn(runID, turnID, tracePath, turn, structured, executionRunError, awaitingAutoContinuation, now)
		if settleErr != nil {
			durabilityErr = errors.Join(durabilityErr, settleErr)
			providers.DebugLogf("settle execution run %q turn %q: %v", runID, turnID, settleErr)
		} else {
			runUpdate = settled
			hasRunUpdate = true
		}
	}
	if err != nil {
		notify(NotificationTurnError, TurnErrorNotification{
			ThreadEventIdentity: th.eventIdentity(),
			ThreadID:            th.ID,
			TurnID:              turnID,
			Error:               structured.Message,
			Code:                structured.Code,
			Category:            string(structured.Category),
			Provider:            structured.Provider,
			StatusCode:          structured.StatusCode,
			IndexError:          indexError,
			Turn:                turn,
		})
	} else {
		notify(NotificationTurnCompleted, TurnCompletedNotification{
			ThreadEventIdentity:      th.eventIdentity(),
			ThreadID:                 th.ID,
			Turn:                     turn,
			Content:                  res.Content,
			InputTokens:              res.InputTokens,
			OutputTokens:             res.OutputTokens,
			ContextTokens:            res.ContextTokens,
			CacheCreationTokens:      res.CacheCreationTokens,
			CacheReadTokens:          res.CacheReadTokens,
			FinishReason:             string(res.FinishReason),
			StopReason:               res.StopReason,
			Truncated:                res.Truncated,
			TracePath:                tracePath,
			IndexError:               indexError,
			AwaitingAutoContinuation: awaitingAutoContinuation,
		})
	}
	if err != nil && th.PersistHistory {
		// A steer removed from the live queue can fail its persistence fence
		// before dispatch. Restore its editable held view without a reconnect.
		if held, loadErr := s.loadHeldUserTurns(binding, th.ID); loadErr != nil {
			providers.DebugLogf("load held input after failed turn %q: %v", turnID, loadErr)
		} else if len(held) > 0 {
			if status == TurnStatusInterrupted && durabilityErr == nil && isExpectedTurnCancellation(err) {
				s.notifyHeldUserTurns(th.ID, held)
			} else {
				s.notifyHeldUserTurnsWithError(th.ID, held, err.Error())
			}
		}
	}
	if hasRunUpdate {
		notify(NotificationRunUpdated, RunUpdatedNotification{Run: runUpdate})
	}
	// Observers are advisory and must not delay terminal state publication. In
	// particular, a plugin helper can be blocked in a host service while core
	// is trying to report the cancellation of that same service's child turn.
	// Capture only the settled outcome: execution can succeed before a required
	// terminal or Run write fails, and observers may schedule follow-up work.
	completedObservation := pluginhost.AgentTurnCompletedInput{
		ThreadID: th.ID, TurnID: turnID, StartedAt: startedAt, CompletedAt: now,
		Succeeded: err == nil && durabilityErr == nil, InputTokens: res.InputTokens, OutputTokens: res.OutputTokens,
	}
	observer, observerErr := s.retainThreadExecutionState(binding, threadRuntime)
	if observerErr != nil {
		providers.DebugLogf("retain completed turn observer for %q: %v", th.ID, observerErr)
	} else {
		_ = s.startBackgroundWithState(observer, func(binding *runtime.State) {
			ctx, cancel := context.WithTimeout(context.Background(), pluginObserverDeliveryTimeout)
			defer cancel()
			if observerErr := s.notifyPluginTurnCompleted(binding, ctx, completedObservation); observerErr != nil {
				providers.DebugLogf("notify plugin turn observers for thread %q turn %q: %v", th.ID, turnID, observerErr)
			}
		})
		_ = observer.Close()
	}
	if reference := turnRuntime.PluginTurn; reference != nil {
		lifecycleState := pluginhost.TurnLifecycleCompleted
		errorText := ""
		if err != nil {
			lifecycleState = pluginhost.TurnLifecycleFailed
			if errors.Is(err, context.Canceled) && !errors.Is(err, agent.ErrModelReceiptLifecycle) {
				lifecycleState = pluginhost.TurnLifecycleInterrupted
			}
			errorText = err.Error()
		}
		s.notifyPluginReferenceLifecycle(binding, reference, pluginhost.AgentTurnLifecycleInput{
			RequestID: reference.RequestID, State: lifecycleState, ThreadID: th.ID,
			TurnID: turnID, QueueID: reference.QueueID, Error: errorText,
			StartedAt: &startedAt, CompletedAt: &now,
			InputTokens: res.InputTokens, OutputTokens: res.OutputTokens, FinalOutput: res.Content,
		})
	}
	if completionClaimFailed {
		s.scheduleThreadExecutionLeaseRetry(binding, func(binding *runtime.State) {
			s.replayPendingAgentCompletions(binding, th.ID, threadRuntime)
		})
	}
	if processCompletionClaimFailed {
		s.scheduleThreadExecutionLeaseRetry(binding, func(binding *runtime.State) {
			s.replayPendingProcessCompletions(binding, th.ID, threadRuntime.AgentControl, threadRuntime.ProcessManager)
		})
	}
	// A failed canonical checkpoint is not an admission boundary. Keep queued
	// work held and the failed owner projection available for explicit recovery.
	if durabilityErr != nil {
		return
	}
	if err != nil {
		s.kickAgentCompletionDrain(binding, th.ID)
		s.kickQueuedTurnDrain(binding, th.ID)
		return
	}
	if executionRetryPrompt != "" {
		if retryErr := s.startExecutionSchemaRetry(context.Background(), th, turnRuntime, executionRetryPrompt); retryErr != nil {
			s.failExecutionSchemaRetry(binding, turnRuntime.ExecutionRunID, retryErr)
		}
		return
	}
	if !turnRuntime.CompactOnly {
		_ = s.startBackgroundWithState(binding, func(binding *runtime.State) {
			s.generateThreadTitle(binding, th.ID, titleHistory, threadRuntime)
		})
	}
	s.kickAgentCompletionDrain(binding, th.ID)
	s.kickQueuedTurnDrain(binding, th.ID)
	return
}

// Only ordinary cancellation is a successful stop. A joined provider or
// persistence failure must remain visible even when it also wraps cancellation.
func isExpectedTurnCancellation(err error) bool {
	if err == context.Canceled {
		return true
	}
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		causes := joined.Unwrap()
		if len(causes) == 0 {
			return false
		}
		for _, cause := range causes {
			if !isExpectedTurnCancellation(cause) {
				return false
			}
		}
		return true
	}
	if wrapped, ok := err.(interface{ Unwrap() error }); ok {
		return isExpectedTurnCancellation(wrapped.Unwrap())
	}
	return false
}

func persistDriverCheckpoint(binding *runtime.State, threadID string, res agent.LoopResult) error {
	if strings.TrimSpace(res.DriverID) == "" || res.DriverContractVersion < 1 || len(res.DriverCheckpoint) == 0 {
		return nil
	}
	return binding.Sessions.SaveDriverCheckpoint(threadID, session.DriverCheckpointRecord{
		ContractVersion: res.DriverContractVersion,
		DriverID:        res.DriverID,
		DriverVersion:   res.DriverVersion,
		State:           append(json.RawMessage(nil), res.DriverCheckpoint...),
	})
}

func (s *Server) persistTurnTrace(binding *runtime.State, threadRuntime *runtime.ThreadRuntime, runner *agent.StreamRunner, threadID string, turnRuntime turnRuntimeSnapshot, turn Turn, res agent.LoopResult, runErr error, toolRecordStart int, contextRequests []sessiontrace.RequestContextRecord, providerStates []sessiontrace.ProviderStateRecord, compactAttempts []sessiontrace.CompactRecord, barrierRejectionsArg ...[]sessiontrace.BarrierToolBatchRejectionRecord) (string, error) {
	services, err := binding.Services()
	if err != nil {
		return "", err
	}
	// Omitted optional indexing has no write to confirm. Use captured graph
	// edges, which survive retirement, so a lost selected index still reports
	// its failure rather than being mistaken for an intentionally absent one.
	selected := false
	for _, dependency := range services.Snapshot.PluginHost.Dependencies()[runtime.StateServicesConsumer] {
		if dependency.Service == pluginhost.KernelDataQueryService && dependency.Major == pluginhost.DataQueryServiceMajor {
			selected = true
			break
		}
	}
	if !selected {
		return "", nil
	}
	providerName := strings.TrimSpace(turnRuntime.ProviderName)
	permissions := turnRuntime.permissions()
	model := ""
	apiModel := ""
	if runner != nil {
		model = runner.Model
		apiModel = runner.APIModel
	}
	providerName, model = loopResultModelIdentity(res, providerName, model)
	revisedModel := false
	for _, step := range res.ModelSteps {
		revisedModel = revisedModel || step.Revision != 0
	}
	if len(res.ModelSteps) > 0 {
		if providerName == "" {
			apiModel = ""
		} else {
			apiModel = res.ModelSteps[0].APIModel
		}
	}
	var modelBudget modelbudget.Budget
	if threadRuntime != nil {
		modelBudget = threadRuntime.ModelBudget
	}
	errorText := ""
	if runErr != nil {
		errorText = runErr.Error()
	}
	profile := sessiontrace.NewModelProfileRecordWithBudget(providerName, model, apiModel, modelBudget)
	if profile != nil && runner != nil {
		profile.FreeformTool = modelprofile.SupportsFreeformTools(firstNonEmpty(apiModel, model), runner.ProviderOptions)
	}
	if revisedModel || providerName == "" && len(res.ModelSteps) > 0 {
		// A turn-wide profile cannot describe a revised model's options or
		// budgets. Per-step receipts retain the dispatched identity and ceiling.
		profile = nil
	}
	turnRecord := sessiontrace.TurnRecord{
		ModelSteps:          append([]providers.ModelStepUsage(nil), res.ModelSteps...),
		ThreadID:            threadID,
		TurnID:              turn.ID,
		Status:              string(turn.Status),
		ProviderName:        providerName,
		Model:               model,
		APIModel:            apiModel,
		ModelProfile:        profile,
		PermissionMode:      permissions.Mode,
		StartedAt:           turn.StartedAt,
		CompletedAt:         turn.CompletedAt,
		DurationMS:          turn.DurationMS,
		InputTokens:         res.InputTokens,
		OutputTokens:        res.OutputTokens,
		CacheCreationTokens: res.CacheCreationTokens,
		CacheReadTokens:     res.CacheReadTokens,
		FinishReason:        string(res.FinishReason),
		StopReason:          res.StopReason,
		Truncated:           res.Truncated,
		HistoryRewritten:    res.HistoryRewritten,
		DriverID:            res.DriverID,
		DriverVersion:       res.DriverVersion,
		DriverContract:      res.DriverContractVersion,
		DriverStatus:        res.DriverStatus,
		DriverCheckpoint:    append(json.RawMessage(nil), res.DriverCheckpoint...),
		ReceiptDiagnostic:   res.ReceiptDiagnostic,
		Error:               errorText,
	}
	finalRecord := sessiontrace.FinalRecord{
		Status:              string(turn.Status),
		InputTokens:         res.InputTokens,
		OutputTokens:        res.OutputTokens,
		CacheCreationTokens: res.CacheCreationTokens,
		CacheReadTokens:     res.CacheReadTokens,
		FinishReason:        string(res.FinishReason),
		StopReason:          res.StopReason,
		Truncated:           res.Truncated,
		FinalAnswerPreview:  res.Content,
		Error:               errorText,
	}
	var records []tools.ToolExecutionRecord
	var inventory []tools.ToolInfo
	if threadRuntime != nil && threadRuntime.Toolkit != nil {
		records = threadRuntime.Toolkit.ToolTelemetry()
		inventory = threadRuntime.Toolkit.ToolInfos()
	}
	if toolRecordStart > 0 && toolRecordStart < len(records) {
		records = records[toolRecordStart:]
	} else if toolRecordStart >= len(records) {
		records = nil
	}
	var barrierRejections []sessiontrace.BarrierToolBatchRejectionRecord
	if len(barrierRejectionsArg) > 0 {
		barrierRejections = barrierRejectionsArg[0]
	}
	rawEvents, err := sessiontrace.TurnEvents(turnRecord, finalRecord, inventory, records, contextRequests, providerStates, compactAttempts, barrierRejections)
	if err != nil {
		return "", err
	}
	events := make([]pluginhost.DataEvent, len(rawEvents))
	for i, event := range rawEvents {
		events[i] = pluginhost.DataEvent(event)
	}
	receipt, err := services.Index.AppendTurn(context.Background(), pluginhost.DataAppendTurnParams{ThreadID: threadID, TurnID: turn.ID, Events: events})
	if err != nil {
		return "", err
	}
	return receipt.DiagnosticPath, nil
}

func compactRecord(info agent.CompactAttemptInfo) sessiontrace.CompactRecord {
	return sessiontrace.CompactRecord{
		Reason:            string(info.Reason),
		Status:            string(info.Status),
		TokensBefore:      info.TokensBefore,
		LastResponseTotal: info.LastResponseTotal,
		PendingDelta:      info.PendingDelta,
		UsageAdjustment:   string(info.UsageAdjustment),
		MessagesBefore:    info.MessagesBefore,
		MessagesAfter:     info.MessagesAfter,
		Error:             info.Error,
	}
}

func barrierToolBatchRejectionRecord(info agent.ToolBatchRejectionInfo) sessiontrace.BarrierToolBatchRejectionRecord {
	return sessiontrace.BarrierToolBatchRejectionRecord{
		StepIndex:     info.StepIndex,
		BarrierTool:   info.BarrierTool,
		SiblingTools:  append([]string(nil), info.SiblingTools...),
		ToolCallCount: info.ToolCallCount,
	}
}

func providerStateRecord(state *providers.ProviderStateSummary) sessiontrace.ProviderStateRecord {
	if state == nil {
		return sessiontrace.ProviderStateRecord{}
	}
	return sessiontrace.ProviderStateRecord{
		StepIndex:              state.StepIndex,
		Provider:               state.Provider,
		Protocol:               state.Protocol,
		Transport:              state.Transport,
		ReplayMode:             state.ReplayMode,
		PreviousResponseIDUsed: state.PreviousResponseIDUsed,
		ConnectionReused:       state.ConnectionReused,
		Diagnostic:             state.Diagnostic,
		TransportFailurePhase:  state.TransportFailurePhase,
		FallbackTransport:      state.FallbackTransport,
		EventsEmitted:          state.EventsEmitted,
		FallbackActive:         state.FallbackActive,
		FallbackReason:         state.FallbackReason,
		FallbackPinStatus:      state.FallbackPinStatus,
		FallbackRetryAfterMS:   state.FallbackRetryAfterMS,
		FallbackTTLMS:          state.FallbackTTLMS,
		InputItems:             state.InputItems,
		FullInputItems:         state.FullInputItems,
		DeltaInputItems:        state.DeltaInputItems,
	}
}

func attachUsageToLatestRequestContext(records []sessiontrace.RequestContextRecord, usage providers.TokenUsage) {
	if len(records) == 0 {
		return
	}
	record := &records[len(records)-1]
	record.InputTokens = usage.InputTokens
	record.OutputTokens = usage.OutputTokens
	record.CacheCreationTokens = usage.CacheCreationTokens
	record.CacheReadTokens = usage.CacheReadTokens
}

func (s *Server) enqueueAgentCompletionTurn(binding *runtime.State, threadID, agentID, resultID string, msg providers.ChatMessage, snapshot *subagent.SubAgentSnapshot) {
	if s == nil || s.closed.Load() {
		return
	}
	threadID = strings.TrimSpace(threadID)
	if threadID == "" || !chatMessageHasUserPayload(msg) {
		return
	}
	th := s.threadForState(binding, threadID)
	if th == nil || !canResumeAgentCompletionThread(th) {
		return
	}
	if strings.TrimSpace(msg.Role) == "" {
		msg.Role = "user"
	}

	completions := s.completionQueue(threadID)
	completions.mu.Lock()
	if s.closed.Load() {
		completions.mu.Unlock()
		return
	}
	resultID = strings.TrimSpace(resultID)
	if resultID != "" {
		for _, pending := range completions.pending {
			if strings.TrimSpace(pending.resultID) == resultID {
				completions.mu.Unlock()
				return
			}
		}
	}
	completions.pending = append(completions.pending, agentCompletionTurn{
		agentID:  strings.TrimSpace(agentID),
		resultID: resultID,
		msg:      msg,
		snapshot: cloneSubAgentSnapshot(snapshot),
	})
	completions.mu.Unlock()

	s.kickAgentCompletionDrain(binding, threadID)
}

func (s *Server) enqueueQueuedUserTurn(threadID string, entry queuedTurn) bool {
	return s.enqueueQueuedUserTurnWithPolicy(threadID, entry, false)
}

func (s *Server) enqueueRequeuedUserTurn(threadID string, entry queuedTurn) bool {
	return s.enqueueQueuedUserTurnWithPolicy(threadID, entry, true)
}

func (s *Server) enqueueQueuedUserTurnWithPolicy(threadID string, entry queuedTurn, supersedeCancellation bool) bool {
	if s == nil || s.closed.Load() {
		return false
	}
	threadID = strings.TrimSpace(threadID)
	entry.id = strings.TrimSpace(entry.id)
	if threadID == "" || entry.id == "" || !chatMessageHasUserPayload(entry.msg) {
		return false
	}
	if strings.TrimSpace(entry.msg.Role) == "" {
		entry.msg.Role = "user"
	}
	// Keep an upstream request identity distinct from the local queue identity.
	// Plugin session sends use ClientID for idempotency across lifecycle replay;
	// replacing it with the queue ID makes the same request look new on retry.
	if strings.TrimSpace(entry.msg.ClientID) == "" {
		entry.msg.ClientID = entry.id
	}
	entry.msg.Steered = false

	queue := s.turnQueue(threadID)
	queue.mu.Lock()
	if s.closed.Load() {
		queue.mu.Unlock()
		return false
	}
	if supersedeCancellation {
		// A queue cancellation from a stale client belongs to this message's
		// previous delivery mode. An explicit steer -> queue transition is the
		// new authoritative intent for the stable id and supersedes it.
		if queue.cancelled[entry.id] == session.HeldUserWorkOriginQueue {
			delete(queue.cancelled, entry.id)
		}
	}
	if queue.cancelledSubmission(entry.id, session.HeldUserWorkOriginQueue) {
		queue.mu.Unlock()
		return false
	}
	for _, pending := range queue.pending {
		if pending.id == entry.id {
			queue.mu.Unlock()
			return false
		}
	}
	if claim := queue.claim(entry.id); claim != nil && !claim.cancelled {
		queue.mu.Unlock()
		return false
	}
	queue.pending = append(queue.pending, entry)
	queue.mu.Unlock()
	return true
}

func (s *Server) recordCancelledPendingSubmission(threadID, id, origin string) {
	if strings.TrimSpace(threadID) == "" && strings.TrimSpace(id) == "" {
		return
	}
	queue := s.turnQueue(threadID)
	queue.mu.Lock()
	defer queue.mu.Unlock()
	if queue.cancelled == nil {
		queue.cancelled = make(map[string]string)
	}
	if len(queue.cancelled) >= maxCancelledPendingSubmissions {
		clear(queue.cancelled)
	}
	queue.cancelled[strings.TrimSpace(id)] = origin
}

func (s *Server) isCancelledPendingSubmission(threadID, id, origin string) bool {
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return false
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	return queue.cancelledSubmission(id, origin)
}

func (s *Server) removeQueuedUserTurn(threadID, queueID string) (queuedTurn, bool) {
	threadID = strings.TrimSpace(threadID)
	queueID = strings.TrimSpace(queueID)
	if threadID == "" || queueID == "" {
		return queuedTurn{}, false
	}
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return queuedTurn{}, false
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	pending := queue.pending
	next := pending[:0]
	var removed queuedTurn
	found := false
	for _, entry := range pending {
		if !found && entry.id == queueID {
			removed = entry
			found = true
			continue
		}
		next = append(next, entry)
	}
	if len(next) == 0 {
		queue.pending = nil
	} else {
		queue.pending = next
	}
	if !found {
		if claim := queue.claim(queueID); claim != nil && !claim.cancelled && !claim.committed {
			claim.cancelled = true
			removed = claim.entry
			found = true
		}
	}
	return removed, found
}

func (s *Server) replaceQueuedUserTurn(threadID, queueID string, msg providers.ChatMessage) (queuedTurn, bool) {
	threadID = strings.TrimSpace(threadID)
	queueID = strings.TrimSpace(queueID)
	if threadID == "" || queueID == "" || !chatMessageHasUserPayload(msg) {
		return queuedTurn{}, false
	}
	if strings.TrimSpace(msg.Role) == "" {
		msg.Role = "user"
	}
	msg.ClientID = queueID
	msg.Steered = false

	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return queuedTurn{}, false
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	pending := queue.pending
	for index, entry := range pending {
		if entry.id != queueID {
			continue
		}
		updated := queuedTurn{id: queueID, msg: msg, snapshot: entry.snapshot}
		pending[index] = updated
		queue.pending = pending
		return updated, true
	}
	return queuedTurn{}, false
}

func (s *Server) findQueuedUserTurn(threadID, queueID string) (queuedTurn, bool) {
	threadID = strings.TrimSpace(threadID)
	queueID = strings.TrimSpace(queueID)
	if threadID == "" || queueID == "" {
		return queuedTurn{}, false
	}
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return queuedTurn{}, false
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	for _, entry := range queue.pending {
		if entry.id == queueID {
			return entry, true
		}
	}
	if claim := queue.claim(queueID); claim != nil && !claim.cancelled {
		return claim.entry, true
	}
	return queuedTurn{}, false
}

func (s *Server) kickQueuedTurnDrain(binding *runtime.State, threadID string) {
	s.tryDrainQueuedTurns(binding, threadID, false)
}

func (s *Server) tryDrainQueuedTurns(binding *runtime.State, threadID string, synchronous bool) {
	if s == nil || s.closed.Load() {
		return
	}
	threadID = strings.TrimSpace(threadID)
	if threadID == "" {
		return
	}
	if s.activeExecutionRunID(threadID) != "" {
		return
	}

	queue := s.turnQueue(threadID)
	queue.mu.Lock()
	if s.closed.Load() {
		queue.mu.Unlock()
		return
	}
	if len(queue.pending) == 0 || queue.draining {
		queue.mu.Unlock()
		return
	}
	queue.draining = true
	queue.mu.Unlock()

	if synchronous {
		s.drainQueuedTurns(binding, threadID)
		return
	}
	_ = s.startBackgroundWithState(binding, func(binding *runtime.State) {
		s.drainQueuedTurns(binding, threadID)
	})
	return
}

func (s *Server) drainQueuedTurns(binding *runtime.State, threadID string) {
	if s == nil {
		return
	}
	if s.closed.Load() {
		entries := s.discardQueuedTurns(threadID)
		for _, entry := range entries {
			s.notifyPluginTurnDiscardedWithRetry(binding, threadID, entry, "app-server closed before queued turn started", true)
		}
		s.clearQueuedTurnDrain(threadID)
		return
	}
	if s.beforeQueuedTurnThreadLookupForTest != nil {
		s.beforeQueuedTurnThreadLookupForTest()
	}
	admissionState, th, admissionErr := s.retainThreadAdmissionState(threadID)
	if admissionErr != nil {
		s.clearQueuedTurnDrain(threadID)
		if !errors.Is(admissionErr, errServerClosed) {
			providers.DebugLogf("prepare next admission for thread %q: %v", threadID, admissionErr)
			s.scheduleThreadAdmissionRetry(func(current *runtime.State) { s.kickQueuedTurnDrain(current, threadID) })
		}
		return
	}
	defer admissionState.Close()
	binding = admissionState
	if th == nil {
		discardedEntries := s.discardQueuedTurns(threadID)
		for _, entry := range discardedEntries {
			if s.closed.Load() {
				s.notifyPluginTurnDiscardedWithRetry(binding, threadID, entry, "app-server closed before queued turn started", true)
			} else {
				s.notifyPluginTurnDiscarded(binding, threadID, entry, "thread no longer exists")
			}
		}
		s.clearQueuedTurnDrain(threadID)
		return
	}
	if threadIsRunning(th) {
		s.clearQueuedTurnDrain(threadID)
		// Completion may have tried to kick the queue while this drain still
		// owned the marker and been rejected as a duplicate. Recheck after
		// releasing ownership so that interleaving cannot lose the only wake-up.
		if !threadIsRunning(th) {
			s.kickQueuedTurnDrain(binding, threadID)
		}
		return
	}

	entry, ok := s.takeNextQueuedUserTurn(threadID)
	if !ok {
		s.clearQueuedTurnDrain(threadID)
		return
	}
	started, err := s.startQueuedTurn(binding, context.Background(), threadID, entry)
	executionBusy := errors.Is(err, errThreadExecutionBusy)
	retryableAdmission := errors.Is(err, errRetryableTurnAdmission)
	requeueCandidate := !started && (err == nil || executionBusy || retryableAdmission)
	cancelled := s.settleQueuedTurnClaim(threadID, entry, requeueCandidate)
	if errors.Is(err, errQueuedTurnCancelled) || errors.Is(err, session.ErrHeldUserWorkSettled) || cancelled {
		err = errQueuedTurnCancelled
		executionBusy = false
		retryableAdmission = false
		requeueCandidate = false
	}
	if entry.clientInput != nil && err != nil && !executionBusy && !retryableAdmission {
		if reference := entry.snapshot.PluginTurn; reference != nil && reference.Origin != nil {
			defer reference.Origin.Close()
		}
		if _, holdErr := binding.Sessions.ChangeClientInput(*entry.clientInput, "held", "", nil, nil, nil); holdErr == nil {
			err = nil
		} else if errors.Is(holdErr, session.ErrClientInputSettled) {
			err = nil
		}
	}
	if errors.Is(err, errServerClosed) && entry.snapshot.PluginTurn != nil {
		// A claimed item is no longer in Close's pending-queue snapshot. Only
		// shutdown before durable admission is replayable; a rejected launcher
		// can also return errServerClosed after the user turn was appended.
		if _, admitted := s.findSessionInput(th, entry.msg.ClientID); !admitted {
			s.notifyPluginTurnDiscardedWithRetry(binding, threadID, entry, "app-server closed before queued turn started", true)
			err = nil
		}
	}
	if err != nil && !executionBusy && !retryableAdmission && !errors.Is(err, errQueuedTurnCancelled) {
		providers.DebugLogf("start queued turn for thread %q: %v", threadID, err)
		if reference := entry.snapshot.PluginTurn; reference != nil {
			// Terminal observation: persist to the outbox and deliver in the
			// background. The drain must never synchronously re-enter a plugin
			// helper that may be blocked inside a host service call waiting on
			// this very drain (single-worker plugin processes).
			s.notifyPluginReferenceLifecycle(binding, reference, pluginhost.AgentTurnLifecycleInput{
				RequestID: reference.RequestID, State: pluginhost.TurnLifecycleFailed,
				ThreadID: threadID, QueueID: reference.QueueID, Error: err.Error(),
			})
		}
		if entry.snapshot.PluginTurn == nil {
			if holdErr := s.holdRejectedQueuedTurn(binding, threadID, entry, err); holdErr == nil {
				err = nil
			} else {
				providers.DebugLogf("hold rejected queued turn for thread %q: %v", threadID, holdErr)
			}
		}
		if err != nil {
			_ = s.writeNotification(NotificationTurnDequeued, TurnDequeuedNotification{
				ThreadID: threadID,
				QueueID:  entry.id,
			})
		}
	}
	requeued := requeueCandidate && !cancelled
	s.clearQueuedTurnDrain(threadID)
	if requeued && (executionBusy || retryableAdmission) {
		s.scheduleThreadAdmissionRetry(func(binding *runtime.State) {
			s.kickQueuedTurnDrain(binding, threadID)
		})
		return
	}
	if requeued || s.hasQueuedUserTurns(threadID) {
		s.kickQueuedTurnDrain(binding, threadID)
	}
	return
}

func (s *Server) startThreadUserTurn(ctx context.Context, th *threadState, userMsg providers.ChatMessage, snapshot turnRuntimeSnapshot, failIfRunning bool, readOnlyPolicy turnReadOnlyPolicy) (startedThreadTurn, bool, error) {
	return s.startThreadUserTurnWithAdmission(ctx, th, userMsg, snapshot, failIfRunning, readOnlyPolicy, turnAdmissionHooks{})
}

// startThreadUserTurnWithAdmission owns every durable pre-turn side effect.
// It acquires the cross-process lease and refreshes disk state before running
// hooks, then keeps ownership through the user append and turn lifecycle.
func (s *Server) startThreadUserTurnWithAdmission(ctx context.Context, th *threadState, userMsg providers.ChatMessage, snapshot turnRuntimeSnapshot, failIfRunning bool, readOnlyPolicy turnReadOnlyPolicy, hooks turnAdmissionHooks) (startedThreadTurn, bool, error) {
	// Accepted plugin work owns its invocation after the admitting callback
	// returns. A supplied capture, including a failed one, remains authoritative.
	if !runtime.HasInvocationState(ctx) && snapshot.PluginTurn != nil && snapshot.PluginTurn.Origin != nil {
		ctx = runtime.WithInvocationState(ctx, snapshot.PluginTurn.Origin)
	}
	if caller, ok := principal.FromContext(ctx); ok {
		snapshot.AdmissionPrincipal = caller
		snapshot.AdmissionDelegation = access.DelegationFromContext(ctx)
		snapshot.AdmissionAuthorization = runtime.CaptureExecutionAuthorization(ctx)
	} else if snapshot.AdmissionPrincipal.Identity() != (principal.Identity{}) {
		ctx = principal.WithContext(ctx, snapshot.AdmissionPrincipal)
		if snapshot.AdmissionDelegation != nil {
			ctx = access.WithDelegation(ctx, *snapshot.AdmissionDelegation)
		}
		ctx = runtime.WithExecutionAuthorization(ctx, snapshot.AdmissionAuthorization)
	}
	// Queue admission must revalidate the captured live source, not just its
	// authenticated identity. An expired snapshot must not become anonymous.
	if caller, ok := principal.FromContext(ctx); ok {
		if err := caller.Check(ctx); err != nil {
			return startedThreadTurn{}, false, err
		}
	}
	timing := hooks.timing.buffered()
	defer timing.flush()
	timing.mark("admission_begin")
	if th == nil {
		return startedThreadTurn{}, false, errors.New("thread is required")
	}
	if s == nil || s.closed.Load() {
		return startedThreadTurn{}, false, errServerClosed
	}
	if strings.TrimSpace(userMsg.Role) == "" {
		userMsg.Role = "user"
	}
	resuming := snapshot.ResumeAfterTurnID != ""
	if !resuming && !chatMessageHasUserPayload(userMsg) {
		return startedThreadTurn{}, false, nil
	}
	if failIfRunning && !resuming {
		started := timing.now()
		timing.mark("answer_ready_handoff_begin")
		if err := s.waitAndHandoffAnswerReadyTurn(ctx, th); err != nil {
			return startedThreadTurn{}, false, err
		}
		timing.span("answer_ready_handoff", started)
	}
	// Refresh before taking the target thread lock: activate may synchronously
	// use session.send, list, or inspect. Reentrant sends use normal queue retry.
	phaseStarted := timing.now()
	refreshErr := s.refreshPluginGenerationIfChanged()
	timing.span("admission_plugin_refresh", phaseStarted)
	if err := refreshErr; err != nil {
		if errors.Is(err, errPluginGenerationRefreshBusy) {
			err = threadExecutionBusyError(th.ID)
		}
		return startedThreadTurn{}, false, err
	}
	turnID := session.NewID()
	turnCtx, cancel := context.WithCancel(ctx)
	now := time.Now().UTC()

	phaseStarted = timing.now()
	th.mu.Lock()
	timing.span("admission_thread_mutex_wait", phaseStarted)
	if s.closed.Load() {
		th.mu.Unlock()
		cancel()
		return startedThreadTurn{}, false, errServerClosed
	}
	if (snapshot.DisableTools || snapshot.ToolPolicy != nil) && agentengine.NormalizeEngineID(th.EngineID) != agentengine.EngineWuu {
		th.mu.Unlock()
		cancel()
		return startedThreadTurn{}, false, fmt.Errorf("the selected agent engine cannot enforce %s", turnToolRestrictionName(snapshot.DisableTools))
	}
	if th.running {
		th.mu.Unlock()
		cancel()
		if failIfRunning {
			return startedThreadTurn{}, false, fmt.Errorf("thread %q already has a running turn", th.ID)
		}
		return startedThreadTurn{}, false, nil
	}
	if th.ReadOnly {
		switch readOnlyPolicy {
		case turnReadOnlyFail:
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, errors.New("thread is read-only")
		case turnReadOnlySkip:
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, nil
		}
	}
	phaseStarted = timing.now()
	acquired, err := s.tryAcquireThreadExecutionLeaseLocked(th)
	timing.span("admission_execution_lease", phaseStarted)
	if err != nil {
		th.mu.Unlock()
		cancel()
		return startedThreadTurn{}, false, err
	}
	if !acquired {
		threadID := th.ID
		th.mu.Unlock()
		cancel()
		return startedThreadTurn{}, false, threadExecutionBusyError(threadID)
	}
	phaseStarted = timing.now()
	timing.mark("admission_history_refresh_begin")
	refreshErr = s.refreshDurableThreadHistoryLocked(th)
	timing.span("admission_history_refresh", phaseStarted)
	if err := refreshErr; err != nil {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return startedThreadTurn{}, false, err
	}
	if th.ReadOnly {
		switch readOnlyPolicy {
		case turnReadOnlyFail:
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, errors.New("thread is read-only")
		case turnReadOnlySkip:
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, nil
		}
	}
	if resuming {
		var resumeErr error
		switch {
		case agentengine.NormalizeEngineID(th.EngineID) != agentengine.EngineWuu:
			resumeErr = errors.New("continue is available only for Wuu engine threads")
		case th.ReadOnly:
			resumeErr = errors.New("thread is read-only")
		case len(th.Turns) == 0 || len(th.History) == 0:
			resumeErr = errors.New("no history to continue")
		case th.Turns[len(th.Turns)-1].ID != snapshot.ResumeAfterTurnID:
			resumeErr = errors.New("continue source turn is stale; refresh the thread")
		}
		if resumeErr != nil {
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, resumeErr
		}
	}
	th.mu.Unlock()

	abortAdmission := func() {
		th.mu.Lock()
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
	}
	if snapshot.Control != nil {
		if err := th.state.Sessions.ValidateControl(*snapshot.Control); err != nil {
			abortAdmission()
			return startedThreadTurn{}, false, err
		}
	}
	if userMsg.ClientID != "" && isGeneratedSessionInput(userMsg.Origin) {
		if _, found := s.findSessionInput(th, userMsg.ClientID); found {
			abortAdmission()
			return startedThreadTurn{}, false, errSessionInputApplied
		}
	}
	if th.PersistHistory && userMsg.ClientID != "" && hooks.acceptedUserWork == nil {
		found, err := th.state.Sessions.HasHeldUserWorkReceipt(th.ID, userMsg.ClientID)
		if err != nil || found {
			abortAdmission()
			if err != nil {
				return startedThreadTurn{}, false, err
			}
			return startedThreadTurn{}, false, session.ErrHeldUserWorkSettled
		}
	}
	if hooks.afterLease != nil {
		phaseStarted = timing.now()
		timing.mark("admission_runtime_prepare_begin")
		err := hooks.afterLease(th, &userMsg)
		timing.span("admission_runtime_prepare", phaseStarted)
		if err != nil {
			abortAdmission()
			return startedThreadTurn{}, false, err
		}
	}

	th.mu.Lock()
	threadID := th.ID
	threadCWD := th.CWD
	th.mu.Unlock()
	if !resuming && !chatMessageHasUserPayload(userMsg) {
		abortAdmission()
		return startedThreadTurn{}, false, nil
	}
	if !resuming {
		phaseStarted = timing.now()
		_, hookErr := th.state.DispatchHook(ctx, hookspkg.UserPromptSubmit, &hookspkg.Input{
			SessionID: threadID, CWD: threadCWD, Prompt: userMsg.Content,
		})
		timing.span("admission_prompt_hook", phaseStarted)
		if err := hookErr; err != nil {
			abortAdmission()
			return startedThreadTurn{}, false, fmt.Errorf("user prompt hook: %w", err)
		}
	}

	// Runtime preparation and prompt hooks can outlive source authorization.
	// Check again before committing the queued claim or appending user history.
	if caller, ok := principal.FromContext(ctx); ok {
		if err := caller.Check(ctx); err != nil {
			abortAdmission()
			return startedThreadTurn{}, false, err
		}
	}

	th.mu.Lock()
	if s.closed.Load() {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return startedThreadTurn{}, false, errServerClosed
	}
	if err := s.requireUserHostSessionOwnerLocked(th); err != nil {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return startedThreadTurn{}, false, err
	}
	// running cannot become true while executionLease is our local admission
	// reservation, but retain the guard so future non-turn writers fail closed.
	if th.running {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		if failIfRunning {
			return startedThreadTurn{}, false, fmt.Errorf("thread %q already has a running turn", th.ID)
		}
		return startedThreadTurn{}, false, nil
	}
	if th.ReadOnly {
		switch readOnlyPolicy {
		case turnReadOnlyFail:
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, errors.New("thread is read-only")
		case turnReadOnlySkip:
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, nil
		}
	}
	// Resolve only after the durable refresh and admission hooks. A queued
	// or cached preflight selection cannot override the newly admitted pin.
	// All entrypoints, including automatic completions, honor process limits.
	var requestedPermission *string
	if snapshot.PermissionExplicit {
		requestedPermission = &snapshot.PermissionMode
	}
	permissions, err := s.resolveTurnPermissionMode(th.PermissionMode, requestedPermission)
	if err != nil {
		th.releaseThreadExecutionLeaseLocked()
		th.mu.Unlock()
		cancel()
		return startedThreadTurn{}, false, err
	}
	if hooks.authorizeEffect != nil {
		provider, model, engine, savedMode := th.ModelProvider, th.Model, th.EngineID, th.PermissionMode
		th.mu.Unlock()
		err := hooks.authorizeEffect(provider, model, permissions.Mode, string(agentengine.NormalizeEngineID(engine)))
		th.mu.Lock()
		if err == nil && (th.ModelProvider != provider || th.Model != model || th.EngineID != engine || th.PermissionMode != savedMode) {
			err = errors.New("execution effects changed during authorization")
		}
		if err != nil {
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, err
		}
	}
	var commitAfterAppend func() error
	if hooks.beforeUserAppendLocked != nil {
		var err error
		commitAfterAppend, err = hooks.beforeUserAppendLocked(th)
		if err != nil {
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, err
		}
	}
	var userMsgSeq int
	userAlreadyPersisted := false
	if clientID := strings.TrimSpace(userMsg.ClientID); clientID != "" {
		for _, existing := range th.History {
			if strings.TrimSpace(existing.ClientID) == clientID {
				userAlreadyPersisted = true
				userMsgSeq = existing.Seq
				break
			}
		}
	}
	// Bind receipt admission to the same stable turn identity used by execution
	// and history reconstruction, while the thread lock protects turn order.
	if th.PersistHistory {
		turnID = fmt.Sprintf("%s-turn-%04d", th.ID, len(th.Turns)+1)
	}
	if th.PersistHistory && resuming {
		turnID = fmt.Sprintf("%s-turn-%04d", th.ID, len(th.Turns)+1)
		seq, err := th.state.Sessions.AppendHistoryRecordReturningSeq(th.ID, session.HistoryRecord{
			Role: "meta", Content: turnContinueHistoryRecord, ClientID: turnID, At: now,
		})
		if err != nil {
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, err
		}
		userMsgSeq = seq // terminalize even if launch fails after this boundary.
		th.historyHeadSeq = max(th.historyHeadSeq, seq)
	} else if th.PersistHistory && !userAlreadyPersisted {
		phaseStarted = timing.now()
		var seq int
		var err error
		if hooks.acceptedClientInput != nil {
			rec := historyRecordFromPersistedMessage(persistedMessageFromChatMessage(userMsg))
			seq, err = th.state.Sessions.AppendAcceptedClientHistoryRecord(th.ID, rec, *hooks.acceptedClientInput, turnID, snapshot.Control, snapshot.ExecutionControlBaseline)
		} else {
			seq, err = appendControlledChatMessage(th.state.Sessions, th.ID, userMsg, snapshot.Control, snapshot.ExecutionControlBaseline, hooks.acceptedUserWork)
		}
		timing.span("admission_user_persist", phaseStarted)
		if err != nil {
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, err
		}
		userMsgSeq = seq
		th.historyHeadSeq = max(th.historyHeadSeq, seq)
	}
	if snapshot.ToolPolicy == nil && !snapshot.CompactOnly {
		if err := s.recordRecoveryTurn(th, turnID, "running"); err != nil {
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, err
		}
	}
	userMsg.Seq = userMsgSeq
	if commitAfterAppend != nil {
		if err := commitAfterAppend(); err != nil {
			th.releaseThreadExecutionLeaseLocked()
			th.mu.Unlock()
			cancel()
			return startedThreadTurn{}, false, errors.Join(errRetryableTurnAdmission, err)
		}
	}
	history := cloneHistory(th.History)
	if !resuming && !userAlreadyPersisted {
		history = append(history, userMsg)
	}
	th.History = history
	th.cancel = cancel
	var turn Turn
	resumed := false
	if userAlreadyPersisted {
		turn, resumed = th.resumePersistedUserTurnLocked(userMsg.ClientID, now)
	}
	if !resumed {
		turn = th.startTurnLocked(turnID, userMsg, now)
	} else {
		turnID = turn.ID
	}
	turnRuntime := turnRuntimeSnapshotLocked(th).withPermissions(permissions)
	turnRuntime.MessageRelation = providers.CloneMessageRelation(userMsg.Relation)
	if isHumanUserMessage(userMsg) && userMsg.Seq > 0 {
		turnRuntime.SourceMessage = &providers.MessageRef{SessionID: th.ID, Seq: userMsg.Seq}
	}
	turnRuntime.AdmissionPrincipal = snapshot.AdmissionPrincipal
	turnRuntime.AdmissionDelegation = snapshot.AdmissionDelegation
	turnRuntime.AdmissionAuthorization = snapshot.AdmissionAuthorization
	turnRuntime.ResumeAfterTurnID = snapshot.ResumeAfterTurnID
	turnRuntime.PermissionExplicit = snapshot.PermissionExplicit
	turnRuntime.ForceCompact = snapshot.ForceCompact
	turnRuntime.CompactOnly = snapshot.CompactOnly
	turnRuntime.HistoryBaselineSeq = th.historyHeadSeq
	turnRuntime.AgentCompletionResultIDs = append([]string(nil), snapshot.AgentCompletionResultIDs...)
	turnRuntime.ProcessCompletionIDs = append([]string(nil), snapshot.ProcessCompletionIDs...)
	// Completion results folded from a lifted tree freeze are answered by
	// this user turn (foldFrozenWorkerTree staged them under the same lock
	// discipline as the snapshot fields).
	if snapshot.ToolPolicy == nil && len(th.frozenTreeResultIDs) > 0 {
		turnRuntime.AgentCompletionResultIDs = append(turnRuntime.AgentCompletionResultIDs, th.frozenTreeResultIDs...)
		th.frozenTreeResultIDs = nil
	}
	turnRuntime.ExecutionRunID = snapshot.ExecutionRunID
	turnRuntime.PluginTurn = clonePluginTurnReference(snapshot.PluginTurn)
	turnRuntime.DisableTools = snapshot.DisableTools
	turnRuntime.ToolPolicy = snapshot.ToolPolicy
	th.currentTurnIsolated = snapshot.ToolPolicy != nil
	th.currentExecutionRunID = turnRuntime.ExecutionRunID
	turnRuntime.RequestContext = cloneContextSegments(snapshot.RequestContext)
	th.mu.Unlock()
	timing.mark("admission_committed")

	return startedThreadTurn{
		ctx:        turnCtx,
		cancel:     cancel,
		turnID:     turnID,
		turn:       turn,
		runtime:    turnRuntime,
		history:    history,
		admittedAt: now,
		userMsgSeq: userMsgSeq,
	}, true, nil
}

func (s *Server) startQueuedTurn(binding *runtime.State, ctx context.Context, threadID string, entry queuedTurn) (bool, error) {
	threadID = strings.TrimSpace(threadID)
	if threadID == "" {
		return false, errors.New("thread_id is required")
	}
	if strings.TrimSpace(entry.msg.Role) == "" {
		entry.msg.Role = "user"
	}
	if !chatMessageHasUserPayload(entry.msg) {
		return false, nil
	}
	entry.id = strings.TrimSpace(entry.id)
	if entry.id == "" {
		entry.id = session.NewID()
	}
	if strings.TrimSpace(entry.msg.ClientID) == "" {
		entry.msg.ClientID = entry.id
	}
	var acceptedUserWork *session.HeldUserWork
	if entry.durable {
		row, err := heldUserWorkRow(entry)
		if err != nil {
			return false, err
		}
		acceptedUserWork = &row
	}
	if entry.clientInput != nil {
		if err := s.materializeAcceptedClientInput(binding, &entry); err != nil {
			return false, err
		}
	}
	entry.msg.Steered = false

	if s.beforeQueuedTurnThreadLookupForTest != nil {
		s.beforeQueuedTurnThreadLookupForTest()
	}
	th := s.threadForState(binding, threadID)
	if th == nil {
		if s.closed.Load() {
			return false, errServerClosed
		}
		return false, fmt.Errorf("thread %q not found", threadID)
	}
	var threadRuntime *runtime.ThreadRuntime
	// Queue-time permission validation does not pin the later execution.
	// Admission resolves the current mode after refreshing durable metadata.
	snapshot := entry.snapshot
	snapshot.PermissionExplicit = false
	started, ok, err := s.startThreadUserTurnWithAdmission(
		ctx,
		th,
		entry.msg,
		snapshot,
		false,
		turnReadOnlyFail,
		turnAdmissionHooks{
			timing:              entry.timing,
			acceptedUserWork:    acceptedUserWork,
			acceptedClientInput: entry.clientInput,
			afterLease: func(admitted *threadState, _ *providers.ChatMessage) error {
				if entry.durable {
					if _, found := s.findSessionInput(admitted, entry.msg.ClientID); found {
						return session.ErrHeldUserWorkSettled
					}
				}
				var runtimeErr error
				threadRuntime, runtimeErr = s.ensureThreadRuntimeAfterAdmission(admitted)
				if runtimeErr != nil {
					return runtimeErr
				}
				if err := gateAlreadyDeliveredCompletions(admitted.History, threadRuntime, snapshot.AgentCompletionResultIDs, snapshot.ProcessCompletionIDs); err != nil {
					return err
				}
				if s.completionDeliveryPaused(admitted, snapshot.AgentCompletionResultIDs, snapshot.ProcessCompletionIDs) {
					return errCompletionDeliveryPaused
				}
				return nil
			},
			beforeUserAppendLocked: func(_ *threadState) (func() error, error) {
				if err := s.commitQueuedTurnClaim(threadID, entry.id); err != nil {
					return nil, err
				}
				return nil, nil
			},
		},
	)
	if errors.Is(err, errAgentCompletionAlreadyDelivered) || errors.Is(err, errCompletionDeliveryPaused) {
		return true, nil
	}
	if err != nil || !ok {
		return ok, err
	}
	if s.beforeQueuedTurnBackgroundForTest != nil {
		s.beforeQueuedTurnBackgroundForTest()
	}
	launch, accepted := s.reserveBackgroundWithState(th.state, func(binding *runtime.State) {
		s.runTurn(binding, started.ctx, th, threadRuntime, started.turnID, started.runtime, started.history)
	})
	if !accepted {
		persistErr := s.abortStartedThreadTurnDurably(th, started, errServerClosed)
		return false, errors.Join(errServerClosed, persistErr)
	}
	defer launch.Cancel()

	if err := s.notifyTurnStarted(th, TurnStartedNotification{
		ThreadID: threadID,
		Turn:     started.turn,
		QueueID:  entry.id,
	}); err != nil {
		return false, errors.Join(err, s.abortStartedThreadTurnDurably(th, started, err))
	}
	if len(entry.followups) > 0 {
		th.mu.Lock()
		if th.currentTurn == started.turnID {
			for _, followup := range entry.followups {
				followup.Steered = true
				th.pendingSteers = append(th.pendingSteers, followup)
			}
			th.signalSteerWakeLocked()
		}
		th.mu.Unlock()
	}
	if entry.resumeActivities != nil {
		entry.resumeActivities()
	}
	launch.Commit()
	entry.timing.mark("turn_launch_committed")
	if reference := started.runtime.PluginTurn; reference != nil {
		// Best-effort background observation. Plugin helpers are single-worker
		// processes; a synchronous call from the drain can re-enter a helper
		// that is blocked in a host service waiting on this drain.
		s.notifyPluginReferenceLifecycle(binding, reference, pluginhost.AgentTurnLifecycleInput{
			RequestID: reference.RequestID, State: pluginhost.TurnLifecycleRunning,
			ThreadID: threadID, TurnID: started.turnID, QueueID: reference.QueueID,
			StartedAt: &started.admittedAt,
		})
	}
	return true, nil
}

func gateAlreadyDeliveredCompletions(history []providers.ChatMessage, threadRuntime *runtime.ThreadRuntime, agentResultIDs, processIDs []string) error {
	agentResultIDs = uniqueSortedCompletionIDs(agentResultIDs)
	processIDs = uniqueSortedCompletionIDs(processIDs)
	if len(agentResultIDs) == 0 && len(processIDs) == 0 {
		return nil
	}
	if len(agentResultIDs) > 0 {
		if threadRuntime == nil || threadRuntime.AgentControl == nil {
			return errors.Join(errRetryableTurnAdmission, errors.New("agent completion control is unavailable"))
		}
		for _, resultID := range agentResultIDs {
			consumer, err := threadRuntime.AgentControl.AgentResultDeliveryConsumer(resultID)
			if err != nil {
				return errors.Join(errRetryableTurnAdmission, err)
			}
			if consumer != "" {
				return errAgentCompletionAlreadyDelivered
			}
			if agentCompletionMarkerAnswered(history, resultID) {
				claimed, consumedBy, err := threadRuntime.AgentControl.ClaimAgentResultDeliveryID(resultID, "auto_completion")
				if err != nil {
					return errors.Join(errRetryableTurnAdmission, err)
				}
				if !claimed && consumedBy == "" {
					return errors.Join(errRetryableTurnAdmission, fmt.Errorf("agent result delivery %q is unavailable", resultID))
				}
				return errAgentCompletionAlreadyDelivered
			}
		}
	}
	if len(processIDs) > 0 {
		if threadRuntime == nil || threadRuntime.ProcessManager == nil {
			return errors.Join(errRetryableTurnAdmission, errors.New("process completion manager is unavailable"))
		}
		for _, processID := range processIDs {
			pending, err := threadRuntime.ProcessManager.CompletionPending(processID)
			if err != nil {
				return errors.Join(errRetryableTurnAdmission, err)
			}
			if !pending {
				return errAgentCompletionAlreadyDelivered
			}
			if processCompletionMarkerAnswered(history, processID) {
				if _, err := threadRuntime.ProcessManager.MarkCompletionDelivered(processID, "history_answer"); err != nil {
					return errors.Join(errRetryableTurnAdmission, err)
				}
				return errAgentCompletionAlreadyDelivered
			}
		}
	}
	return nil
}

func (s *Server) takeNextQueuedUserTurn(threadID string) (queuedTurn, bool) {
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return queuedTurn{}, false
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	pending := queue.pending
	if len(pending) == 0 {
		return queuedTurn{}, false
	}
	index := 0
	for candidate := range pending {
		if pending[candidate].snapshot.PluginTurn == nil || s.isUserHostClientInput(pending[candidate]) {
			index = candidate
			break
		}
	}
	entry := pending[index]
	if len(pending) == 1 {
		queue.pending = nil
	} else {
		next := append([]queuedTurn(nil), pending[:index]...)
		queue.pending = append(next, pending[index+1:]...)
	}
	if queue.claimed == nil {
		queue.claimed = make(map[string]*queuedTurnClaim)
	}
	queue.claimed[entry.id] = &queuedTurnClaim{entry: entry}
	return entry, true
}

// commitQueuedTurnClaim runs while the thread lock is held immediately before
// the user message append. A dequeue that wins first prevents the append;
// after this point the message is committed and cancellation is too late.
func (s *Server) commitQueuedTurnClaim(threadID, queueID string) error {
	queue := s.turnQueue(threadID)
	queue.mu.Lock()
	defer queue.mu.Unlock()
	claim := queue.claim(queueID)
	if claim == nil {
		return nil
	}
	if claim.cancelled {
		return errQueuedTurnCancelled
	}
	claim.committed = true
	return nil
}

// settleQueuedTurnClaim closes the temporary ownership gap between taking an
// entry and committing or putting it back. Claim removal and requeue happen
// under one lock, so cancellation can never miss both representations.
func (s *Server) settleQueuedTurnClaim(threadID string, entry queuedTurn, requeue bool) bool {
	queue := s.turnQueue(threadID)
	queue.mu.Lock()
	defer queue.mu.Unlock()
	claim := queue.claim(entry.id)
	cancelled := claim != nil && claim.cancelled
	delete(queue.claimed, strings.TrimSpace(entry.id))
	if requeue && !cancelled {
		existing := append([]queuedTurn(nil), queue.pending...)
		queue.pending = append([]queuedTurn{entry}, existing...)
	}
	return cancelled
}

func (s *Server) prependQueuedUserTurns(threadID string, entries []queuedTurn) {
	threadID = strings.TrimSpace(threadID)
	if threadID == "" || len(entries) == 0 {
		return
	}
	queue := s.turnQueue(threadID)
	queue.mu.Lock()
	defer queue.mu.Unlock()
	if s.closed.Load() {
		return
	}
	existing := append([]queuedTurn(nil), queue.pending...)
	queue.pending = append(append([]queuedTurn(nil), entries...), existing...)
}

func (s *Server) hasQueuedUserTurns(threadID string) bool {
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return false
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	return len(queue.pending) > 0
}

func (s *Server) hasQueuedUserWork(threadID string) bool {
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return false
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	return len(queue.pending) > 0 || queue.draining
}

func (s *Server) discardQueuedUserTurns(threadID string) []string {
	return queuedTurnIDs(s.discardQueuedTurns(threadID))
}

func (s *Server) discardQueuedTurns(threadID string) []queuedTurn {
	threadID = strings.TrimSpace(threadID)
	if threadID == "" {
		return nil
	}
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return nil
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	entries := append([]queuedTurn(nil), queue.pending...)
	queue.pending = nil
	return entries
}

func (s *Server) discardQueuedUserWork(threadID string) []string {
	threadID = strings.TrimSpace(threadID)
	if threadID == "" {
		return nil
	}
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return nil
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	queueIDs := queuedTurnIDs(queue.pending)
	queue.pending = nil
	queue.draining = false
	return queueIDs
}

func queuedTurnIDs(entries []queuedTurn) []string {
	if len(entries) == 0 {
		return nil
	}
	queueIDs := make([]string, 0, len(entries))
	for _, entry := range entries {
		if id := strings.TrimSpace(entry.id); id != "" {
			queueIDs = append(queueIDs, id)
		}
	}
	return queueIDs
}

func (s *Server) notifyQueuedTurnsDequeued(threadID string, queueIDs []string) {
	for _, queueID := range queueIDs {
		_ = s.writeNotification(NotificationTurnDequeued, TurnDequeuedNotification{
			ThreadID: threadID,
			QueueID:  queueID,
		})
	}
}

func (s *Server) clearQueuedTurnDrain(threadID string) {
	queue := s.peekTurnQueue(threadID)
	if queue == nil {
		return
	}
	queue.mu.Lock()
	defer queue.mu.Unlock()
	queue.draining = false
}

func (s *Server) kickAgentCompletionDrain(binding *runtime.State, threadID string) {
	s.tryDrainAgentCompletionTurns(binding, threadID, false)
}

func (s *Server) tryDrainAgentCompletionTurns(binding *runtime.State, threadID string, synchronous bool) {
	if s == nil || s.closed.Load() {
		return
	}
	threadID = strings.TrimSpace(threadID)
	if threadID == "" {
		return
	}

	completions := s.completionQueue(threadID)
	completions.mu.Lock()
	if s.closed.Load() {
		completions.mu.Unlock()
		return
	}
	if len(completions.pending) == 0 || completions.draining {
		completions.mu.Unlock()
		return
	}
	completions.draining = true
	completions.mu.Unlock()

	if synchronous {
		s.drainAgentCompletionTurns(binding, threadID)
		return
	}
	_ = s.startBackgroundWithState(binding, func(binding *runtime.State) {
		s.drainAgentCompletionTurns(binding, threadID)
	})
	return
}

func (s *Server) drainAgentCompletionTurns(binding *runtime.State, threadID string) {
	if s == nil {
		return
	}
	if s.closed.Load() {
		s.discardPendingAgentCompletionTurns(threadID)
		s.clearAgentCompletionDrain(threadID)
		return
	}
	admissionState, th, admissionErr := s.retainThreadAdmissionState(threadID)
	if admissionErr != nil {
		s.clearAgentCompletionDrain(threadID)
		if !errors.Is(admissionErr, errServerClosed) {
			providers.DebugLogf("prepare next admission for thread %q: %v", threadID, admissionErr)
			s.scheduleThreadAdmissionRetry(func(current *runtime.State) { s.kickAgentCompletionDrain(current, threadID) })
		}
		return
	}
	defer admissionState.Close()
	binding = admissionState
	if th == nil || !canResumeAgentCompletionThread(th) {
		s.discardPendingAgentCompletionTurns(threadID)
		s.clearAgentCompletionDrain(threadID)
		return
	}
	if threadIsRunning(th) {
		s.clearAgentCompletionDrain(threadID)
		// Match the queued-user drain handshake: a completion kick can race with
		// this owner releasing its marker, so recheck after the release before
		// allowing the wake-up to disappear.
		if !threadIsRunning(th) {
			s.kickAgentCompletionDrain(binding, threadID)
		}
		return
	}
	// User-authored work wins over automatic completion wakeups. The user turn
	// will kick this drain again after it reaches a terminal state.
	if s.hasQueuedUserWork(threadID) {
		s.clearAgentCompletionDrain(threadID)
		s.kickQueuedTurnDrain(binding, threadID)
		return
	}
	// A frozen tree holds its pending completion turns: the next user turn
	// consumes them as part of the whole-tree snapshot instead of synthetic
	// turns waking a frozen orchestration (turn/interrupt tree freeze).
	th.mu.Lock()
	frozen := th.workerTreeFrozen
	th.mu.Unlock()
	if frozen {
		s.clearAgentCompletionDrain(threadID)
		return
	}

	pending := s.takePendingAgentCompletionTurns(threadID)
	if len(pending) == 0 {
		s.clearAgentCompletionDrain(threadID)
		return
	}
	// One durable result id per synthetic wakeup gives retries a stable
	// idempotency key independent of process-local batching boundaries.
	current := pending[:1]
	if len(pending) > 1 {
		s.prependPendingAgentCompletionTurns(threadID, pending[1:])
	}

	started, err := s.startSyntheticTurn(binding, context.Background(), threadID, combineAgentCompletionMessages(current), current)
	executionBusy := errors.Is(err, errThreadExecutionBusy)
	retryableAdmission := errors.Is(err, errRetryableTurnAdmission)
	if err != nil && !executionBusy {
		providers.DebugLogf("start agent completion turn for thread %q: %v", threadID, err)
	}
	requeued := false
	if !started && (err == nil || executionBusy || retryableAdmission) {
		s.prependPendingAgentCompletionTurns(threadID, current)
		requeued = true
	}
	s.clearAgentCompletionDrain(threadID)
	if requeued && (executionBusy || retryableAdmission) {
		s.scheduleThreadAdmissionRetry(func(binding *runtime.State) {
			s.kickAgentCompletionDrain(binding, threadID)
		})
		return
	}
	// Admission can consume an already delivered result without starting a turn.
	// In that case no runTurn will wake the remaining completion queue.
	if requeued || s.hasQueuedAgentCompletionWork(threadID) {
		s.kickAgentCompletionDrain(binding, threadID)
	}
	return
}

func (s *Server) startSyntheticTurn(binding *runtime.State, ctx context.Context, threadID string, userMsg providers.ChatMessage, pending []agentCompletionTurn) (bool, error) {
	threadID = strings.TrimSpace(threadID)
	if threadID == "" {
		return false, errors.New("thread_id is required")
	}
	if strings.TrimSpace(userMsg.Role) == "" {
		userMsg.Role = "user"
	}
	if !chatMessageHasUserPayload(userMsg) {
		return false, nil
	}

	th := s.threadForState(binding, threadID)
	if th == nil {
		return false, fmt.Errorf("thread %q not found", threadID)
	}
	if !canResumeAgentCompletionThread(th) {
		return false, nil
	}
	var threadRuntime *runtime.ThreadRuntime
	pending = cloneAgentCompletionTurns(pending)
	completionResultIDs := make([]string, 0, len(pending))
	processCompletionIDs := make([]string, 0, len(pending))
	for _, turn := range pending {
		if resultID := strings.TrimSpace(turn.resultID); resultID != "" {
			completionResultIDs = append(completionResultIDs, resultID)
		}
		if processID := strings.TrimSpace(turn.processID); processID != "" {
			processCompletionIDs = append(processCompletionIDs, processID)
		}
	}

	started, ok, err := s.startThreadUserTurnWithAdmission(
		ctx,
		th,
		userMsg,
		turnRuntimeSnapshot{AgentCompletionResultIDs: completionResultIDs, ProcessCompletionIDs: processCompletionIDs, ExecutionRunID: s.activeExecutionRunID(threadID)},
		false,
		turnReadOnlySkip,
		turnAdmissionHooks{
			afterLease: func(admitted *threadState, admittedMsg *providers.ChatMessage) error {
				var err error
				threadRuntime, err = s.ensureThreadRuntimeAfterAdmission(admitted)
				if err != nil {
					return err
				}
				if err := gateAlreadyDeliveredCompletions(admitted.History, threadRuntime, completionResultIDs, processCompletionIDs); err != nil {
					return err
				}
				if s.completionDeliveryPaused(admitted, completionResultIDs, processCompletionIDs) {
					return errCompletionDeliveryPaused
				}
				*admittedMsg = combineAgentCompletionMessages(pending)
				if clientID := agentCompletionClientID(pending); clientID != "" {
					admittedMsg.ClientID = clientID
				} else if clientID := processCompletionClientID(processCompletionIDs); clientID != "" {
					admittedMsg.ClientID = clientID
				}
				return nil
			},
		},
	)
	if errors.Is(err, errAgentCompletionAlreadyDelivered) || errors.Is(err, errCompletionDeliveryPaused) {
		return true, nil
	}
	if err != nil || !ok {
		return ok, err
	}
	if err := s.attachExecutionTurn(started.runtime.ExecutionRunID, threadID, started.turnID, started.admittedAt); err != nil {
		persistErr := s.abortStartedThreadTurnDurably(th, started, err)
		return false, errors.Join(err, persistErr)
	}

	_ = s.notifyTurnStarted(th, TurnStartedNotification{
		ThreadID: threadID,
		Turn:     started.turn,
	})
	if !s.startBackgroundWithState(th.state, func(binding *runtime.State) {
		s.runTurn(binding, started.ctx, th, threadRuntime, started.turnID, started.runtime, started.history)
	}) {
		// The synthetic completion message was already appended durably at
		// admission; a memory-only rollback would leave an orphan user
		// message with no terminal meta after restart, and its completion
		// result could be consumed twice. Record the terminal projection
		// exactly like a rejected ordinary user turn.
		persistErr := s.abortStartedThreadTurnDurably(th, started, errServerClosed)
		return false, errors.Join(errServerClosed, persistErr)
	}
	return true, nil
}

func canResumeAgentCompletionThread(th *threadState) bool {
	if th == nil {
		return false
	}
	th.mu.Lock()
	defer th.mu.Unlock()
	return !th.ReadOnly
}

func threadIsRunning(th *threadState) bool {
	if th == nil {
		return false
	}
	th.mu.Lock()
	defer th.mu.Unlock()
	return th.running
}

// waitAndHandoffAnswerReadyTurn lets a user follow-up take the execution slot
// once the current turn's final answer is visible. Leftover provider cleanup
// is cancelled and completed, not treated as a busy rejection.
func (s *Server) waitAndHandoffAnswerReadyTurn(ctx context.Context, th *threadState) error {
	if s == nil || th == nil {
		return errors.New("thread is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		if s.closed.Load() {
			return errServerClosed
		}
		th.mu.Lock()
		if !th.running {
			th.mu.Unlock()
			return nil
		}
		if !currentTurnIsAnswerReadyLocked(th) {
			th.mu.Unlock()
			return nil
		}
		if !th.interrupting {
			th.completeAfterAnswerReadyCancel = true
		}
		cancel := th.cancel
		waiter := th.addIdleWaiterLocked()
		th.mu.Unlock()
		if cancel != nil {
			cancel()
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-waiter:
		}
	}
}

func (s *Server) takePendingAgentCompletionTurns(threadID string) []agentCompletionTurn {
	completions := s.peekCompletionQueue(threadID)
	if completions == nil {
		return nil
	}
	completions.mu.Lock()
	defer completions.mu.Unlock()
	if s.closed.Load() {
		return nil
	}
	pending := cloneAgentCompletionTurns(completions.pending)
	completions.pending = nil
	return pending
}

func (s *Server) prependPendingAgentCompletionTurns(threadID string, turns []agentCompletionTurn) {
	if len(turns) == 0 {
		return
	}
	completions := s.completionQueue(threadID)
	completions.mu.Lock()
	defer completions.mu.Unlock()
	if s.closed.Load() {
		return
	}
	existing := cloneAgentCompletionTurns(completions.pending)
	completions.pending = append(cloneAgentCompletionTurns(turns), existing...)
}

func (s *Server) discardPendingAgentCompletionTurns(threadID string) {
	completions := s.peekCompletionQueue(threadID)
	if completions == nil {
		return
	}
	completions.mu.Lock()
	defer completions.mu.Unlock()
	completions.pending = nil
}

func (s *Server) clearAgentCompletionDrain(threadID string) {
	completions := s.peekCompletionQueue(threadID)
	if completions == nil {
		return
	}
	completions.mu.Lock()
	defer completions.mu.Unlock()
	completions.draining = false
}

func (s *Server) hasQueuedAgentCompletionWork(threadID string) bool {
	completions := s.peekCompletionQueue(threadID)
	if completions == nil {
		return false
	}
	completions.mu.Lock()
	defer completions.mu.Unlock()
	return len(completions.pending) > 0 || completions.draining
}

func combineAgentCompletionMessages(turns []agentCompletionTurn) providers.ChatMessage {
	if len(turns) == 0 {
		return providers.ChatMessage{Role: "user", ReadOnly: true}
	}
	if len(turns) == 1 {
		msg := turns[0].msg
		msg.ReadOnly = true
		return msg
	}
	contents := make([]string, 0, len(turns))
	name := ""
	for _, turn := range turns {
		msg := turn.msg
		if name == "" {
			name = strings.TrimSpace(msg.Name)
		}
		if content := strings.TrimSpace(msg.Content); content != "" {
			contents = append(contents, content)
		}
	}
	return providers.ChatMessage{
		Role: "user",
		Name: name,
		// A merged completion is generated evidence even when its parts have
		// different (or legacy missing) names/origins and lose their envelopes.
		ReadOnly: true,
		Content:  strings.Join(contents, "\n\n"),
	}
}

const (
	agentCompletionClientIDPrefix       = "wuu-agent-completion:"
	agentCompletionAnswerClientIDPrefix = "wuu-agent-completion-answer:"
)

func agentCompletionClientID(turns []agentCompletionTurn) string {
	ids := make([]string, 0, len(turns))
	seen := make(map[string]bool, len(turns))
	for _, turn := range turns {
		id := strings.TrimSpace(turn.resultID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	if len(ids) == 0 {
		return ""
	}
	sort.Strings(ids)
	return agentCompletionClientIDPrefix + strings.Join(ids, ",")
}

func agentCompletionClientIDForResult(resultID string) string {
	resultID = strings.TrimSpace(resultID)
	if resultID == "" {
		return ""
	}
	return agentCompletionClientIDPrefix + resultID
}

func agentCompletionResultIDs(clientID string) []string {
	clientID = strings.TrimSpace(clientID)
	if !strings.HasPrefix(clientID, agentCompletionClientIDPrefix) {
		return nil
	}
	raw := strings.TrimPrefix(clientID, agentCompletionClientIDPrefix)
	if raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if id := strings.TrimSpace(part); id != "" {
			out = append(out, id)
		}
	}
	return out
}

func agentCompletionAnswerResultIDs(clientID string) []string {
	return completionReceipts(clientID).Agents
}

func splitAgentCompletionResultIDs(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if id := strings.TrimSpace(part); id != "" {
			out = append(out, id)
		}
	}
	return out
}

// markAgentCompletionAnswer stamps the successful final assistant row with a
// durable outcome marker. A streamed partial assistant from a cancelled or
// failed turn never receives this marker, so restart recovery cannot mistake
// visible partial text for a completed consumption of the child result.
func markAgentCompletionAnswer(res *agent.LoopResult, resultIDs []string) bool {
	return markCompletionAnswer(res, completionAnswerReceipts{Agents: resultIDs})
}

func agentCompletionMarkerAnswered(history []providers.ChatMessage, resultID string) bool {
	resultID = strings.TrimSpace(resultID)
	if resultID == "" {
		return false
	}
	marker := -1
	for i, msg := range history {
		for _, id := range agentCompletionResultIDs(msg.ClientID) {
			if id == resultID {
				marker = i
				break
			}
		}
	}
	if marker < 0 {
		return false
	}
	for _, msg := range history[marker+1:] {
		for _, answeredID := range agentCompletionAnswerResultIDs(msg.ClientID) {
			if answeredID == resultID {
				return true
			}
		}
		if strings.EqualFold(strings.TrimSpace(msg.Role), "user") &&
			!msg.Hidden && !msg.Steered && !compact.IsInternalContextMessage(msg) {
			return false
		}
	}
	return false
}

func cloneAgentCompletionTurns(turns []agentCompletionTurn) []agentCompletionTurn {
	if len(turns) == 0 {
		return nil
	}
	msgs := make([]providers.ChatMessage, 0, len(turns))
	for _, turn := range turns {
		msgs = append(msgs, turn.msg)
	}
	msgs = cloneHistory(msgs)
	out := make([]agentCompletionTurn, 0, len(turns))
	for i, turn := range turns {
		out = append(out, agentCompletionTurn{
			agentID:   turn.agentID,
			resultID:  turn.resultID,
			processID: turn.processID,
			msg:       msgs[i],
			snapshot:  cloneSubAgentSnapshot(turn.snapshot),
		})
	}
	return out
}

func cloneSubAgentSnapshot(snapshot *subagent.SubAgentSnapshot) *subagent.SubAgentSnapshot {
	if snapshot == nil {
		return nil
	}
	clone := *snapshot
	return &clone
}

func queuedTurnSummary(threadID string, entry queuedTurn) QueuedTurn {
	preview := strings.TrimSpace(chatMessageDisplayContent(entry.msg))
	if preview == "" && len(entry.msg.Images) > 0 {
		if len(entry.msg.Images) == 1 {
			preview = "[Image #1]"
		} else {
			preview = fmt.Sprintf("[%d images]", len(entry.msg.Images))
		}
	}
	if preview == "" && len(entry.msg.Files) > 0 {
		if len(entry.msg.Files) == 1 {
			preview = filePreview(entry.msg.Files[0], 1)
		} else {
			preview = fmt.Sprintf("[%d files]", len(entry.msg.Files))
		}
	}
	return QueuedTurn{
		ID:         entry.id,
		ThreadID:   threadID,
		Preview:    preview,
		ImageCount: len(entry.msg.Images),
		FileCount:  len(entry.msg.Files),
	}
}

func chatMessageHasUserPayload(msg providers.ChatMessage) bool {
	return strings.TrimSpace(msg.Content) != "" || len(msg.Images) > 0 || len(msg.Files) > 0
}

func queuedTurnsFromSteers(msgs []providers.ChatMessage) []queuedTurn {
	if len(msgs) == 0 {
		return nil
	}
	out := make([]queuedTurn, 0, len(msgs))
	for _, msg := range msgs {
		id := strings.TrimSpace(msg.ClientID)
		if id == "" {
			id = session.NewID()
		}
		msg.ClientID = id
		msg.Steered = false
		snapshot := turnRuntimeSnapshot{}
		if pluginID, requestID, ok := pluginSessionRequestFromClientID(id); ok {
			snapshot.PluginTurn = &pluginTurnReference{PluginID: pluginID, RequestID: requestID}
		}
		if ids := agentCompletionResultIDs(id); len(ids) > 0 {
			snapshot.AgentCompletionResultIDs = ids
		}
		out = append(out, queuedTurn{id: id, msg: msg, snapshot: snapshot})
	}
	return out
}

func coalescedQueuedTurnsFromSteers(msgs []providers.ChatMessage) []queuedTurn {
	queued := queuedTurnsFromSteers(msgs)
	if len(queued) < 2 {
		return queued
	}
	out := make([]queuedTurn, 0, len(queued))
	for index := 0; index < len(queued); {
		entry := queued[index]
		reference := entry.snapshot.PluginTurn
		if reference == nil {
			out = append(out, entry)
			index++
			continue
		}
		next := index + 1
		for next < len(queued) {
			candidate := queued[next].snapshot.PluginTurn
			if candidate == nil || candidate.PluginID != reference.PluginID {
				break
			}
			entry.followups = append(entry.followups, queued[next].msg)
			next++
		}
		out = append(out, entry)
		index = next
	}
	return out
}

func filterConsumedAgentCompletionSteers(steers []providers.ChatMessage, control *agentcontrol.AgentControl) []providers.ChatMessage {
	if len(steers) == 0 || control == nil {
		return steers
	}
	out := make([]providers.ChatMessage, 0, len(steers))
	for _, steer := range steers {
		ids := agentCompletionResultIDs(steer.ClientID)
		if len(ids) == 0 {
			out = append(out, steer)
			continue
		}
		consumed := false
		for _, id := range ids {
			consumer, _ := control.AgentResultDeliveryConsumer(id)
			if consumer != "" {
				consumed = true
				break
			}
		}
		if !consumed {
			out = append(out, steer)
		}
	}
	return out
}

func (s *Server) persistTurnResultLocked(th *threadState, res agent.LoopResult, rewriteHistory bool, providerName, model string, historyBaselineSeq int) error {
	if !th.PersistHistory {
		return nil
	}
	th.bindStreamDisplayIDsLocked(th.currentTurn, th.History)
	th.bindStreamDisplayIDsLocked(th.currentTurn, res.NewMessages)
	th.bindStreamDisplayIDsLocked(th.currentTurn, res.DurableNewMessages)
	indexHistory := th.History
	if rewriteHistory {
		rewriteBaselineSeq := max(historyBaselineSeq, res.HistoryArchiveHeadSeq)
		if res.DurableMessagesTracked && len(res.DurableNewMessages) > 0 {
			seqs, endSeq, err := appendChatMessagesReturningSeqs(th.state.Sessions, th.ID, res.DurableNewMessages)
			if err != nil {
				return err
			}
			th.History = applyPersistedHistorySeqs(th.History, res.DurableNewMessages, seqs)
			th.stampDurableAgentMessageSeqsLocked(th.currentTurn, res.DurableNewMessages, seqs)
			if endSeq > rewriteBaselineSeq {
				rewriteBaselineSeq = endSeq
			}
		}
		if err := rewriteChatHistoryAtBaseline(th.state.Sessions, th.ID, th.History, rewriteBaselineSeq); err != nil {
			return err
		}
		// The transaction may have merged meta tail records that arrived while
		// the model ran. Count the committed history rather than
		// overwriting the session index from the turn's pre-merge snapshot.
		if committedRecords, committedHeadSeq, err := loadProviderPersistedMessages(th.state.Sessions, th.ID, false); err != nil {
			return err
		} else {
			committed := chatMessagesFromPersistedMessages(committedRecords)
			indexHistory = committed
			th.History = cloneHistory(committed)
			th.historyHeadSeq = committedHeadSeq
		}
	} else {
		messagesToAppend := res.NewMessages
		if res.DurableMessagesTracked {
			messagesToAppend = res.DurableNewMessages
		}
		seqs, _, err := appendChatMessagesReturningSeqs(th.state.Sessions, th.ID, messagesToAppend)
		if err != nil {
			return err
		}
		th.stampDurableAgentMessageSeqsLocked(th.currentTurn, messagesToAppend, seqs)
	}
	if err := appendLoopTokenUsage(th.state.Sessions, th.ID, providerName, model, res); err != nil {
		return err
	}
	if err := th.state.Sessions.UpdateIndex(th.ID, persistableMessageCount(indexHistory), threadPreview(ownThreadHistory(indexHistory, th.InheritedThroughSeq))); err != nil {
		return err
	}
	s.invalidateSettingsUsage()
	return nil
}

func applyPersistedHistorySeqs(messages, persisted []providers.ChatMessage, seqs []int) []providers.ChatMessage {
	if len(messages) == 0 || len(persisted) == 0 || len(seqs) == 0 {
		return messages
	}
	out := cloneHistory(messages)
	searchFrom := 0
	for persistedIndex, persistedMessage := range persisted {
		if persistedIndex >= len(seqs) || seqs[persistedIndex] <= 0 {
			continue
		}
		displayID := persistedMessage.DisplayID
		persistedMessage.DisplayID = ""
		persistedMessage.Seq = 0
		for messageIndex := searchFrom; messageIndex < len(out); messageIndex++ {
			candidate := providers.CloneChatMessage(out[messageIndex])
			candidate.Seq = 0
			candidate.DisplayID = ""
			if !reflect.DeepEqual(candidate, persistedMessage) {
				continue
			}
			out[messageIndex].Seq = seqs[persistedIndex]
			out[messageIndex].DisplayID = displayID
			searchFrom = messageIndex + 1
			break
		}
	}
	return out
}

func (s *Server) persistFailedTurnResultLocked(th *threadState, res agent.LoopResult, rewriteHistory bool, providerName, model string, historyBaselineSeq int) error {
	if th.PersistHistory {
		return s.persistTurnResultLocked(th, res, rewriteHistory, providerName, model, historyBaselineSeq)
	}
	if err := appendLoopTokenUsage(th.state.Sessions, th.ID, providerName, model, res); err != nil {
		return err
	}
	s.invalidateSettingsUsage()
	return nil
}

type settingsUsageCacheEntry struct {
	store     *session.Store
	response  SettingsUsageResponse
	zone      string
	expiresAt time.Time
}

// usageLocation resolves the IANA time zone a usage request buckets days in.
// Empty means UTC; an unknown zone is an error rather than a silent UTC
// fallback.
func usageLocation(zone string) (*time.Location, error) {
	zone = strings.TrimSpace(zone)
	if zone == "" {
		return time.UTC, nil
	}
	loc, err := time.LoadLocation(zone)
	if err != nil {
		return nil, fmt.Errorf("invalid timezone: %w", err)
	}
	return loc, nil
}

func (s *Server) invalidateSettingsUsage() {
	if s == nil {
		return
	}
	s.settingsUsageMu.Lock()
	s.settingsUsageCache = nil
	s.settingsUsageMu.Unlock()
}

// handleSettingsUsage returns the aggregated token usage snapshot for
// the desktop settings page. The snapshot always covers the full
// token_usage trail — every row, including zero-At legacy imports, so
// long-running sessions and migrated history contribute their real
// totals.
func (s *Server) handleSettingsUsage(req Request) error {
	binding, err := s.rt.RetainState()
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	defer binding.Close()
	var params SettingsUsageQuery
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	loc, err := usageLocation(params.TimeZone)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	now := time.Now().UTC()
	s.settingsUsageMu.Lock()
	defer s.settingsUsageMu.Unlock()
	if cached := s.settingsUsageCache; cached != nil && cached.store == binding.Sessions && cached.zone == loc.String() && now.Before(cached.expiresAt) {
		return s.writeResponse(req.ID, cached.response, nil)
	}

	scan, err := insight.CollectUsageScan(binding.Sessions)
	if err != nil {
		return s.writeResponse(req.ID, nil, fmt.Errorf("collect usage: %w", err))
	}
	rows := scan.TokenRows

	metrics, days := aggregateUsageRows(rows, loc)
	engineBreakdowns, boundRows, outsideRows := s.buildEngineBreakdowns(binding.Sessions, rows)
	days = mergeEngineLedgerDays(days, boundRows, outsideRows, loc)

	response := SettingsUsageResponse{
		TotalSessions:    countUsageSessions(rows),
		GeneratedAt:      now.Format(time.RFC3339Nano),
		Metrics:          metrics,
		ModelBreakdowns:  buildUsageModelBreakdowns(rows),
		EngineBreakdowns: engineBreakdowns,
		SkillUsage:       scan.Skills,
		Days:             days,
	}
	// Usage analytics is an approximate convenience view, not a live meter.
	// Keep the full-history scan out of the normal interaction path for two hours.
	s.settingsUsageCache = &settingsUsageCacheEntry{store: binding.Sessions, response: response, zone: loc.String(), expiresAt: now.Add(2 * time.Hour)}
	return s.writeResponse(req.ID, response, nil)
}

// handleUsageOverview returns the empty conversation home's usage summary.
// Unlike handleSettingsUsage it reads only token_usage rows, so it needs no
// cache, and it buckets days in the caller's time zone so they line up with
// the calendar the desktop draws.
func (s *Server) handleUsageOverview(req Request) error {
	binding, stateErr := s.rt.RetainState()
	if stateErr != nil {
		return s.writeResponse(req.ID, nil, stateErr)
	}
	defer binding.Close()

	var params UsageOverviewParams
	if err := decodeParams(req.Params, &params); err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	loc, err := usageLocation(params.TimeZone)
	if err != nil {
		return s.writeResponse(req.ID, nil, err)
	}
	rows, err := binding.Sessions.ListTokenUsage()
	if err != nil {
		return s.writeResponse(req.ID, nil, fmt.Errorf("collect usage: %w", err))
	}
	metrics, days := aggregateUsageRows(rows, loc)
	return s.writeResponse(req.ID, UsageOverviewResponse{
		TotalSessions: countUsageSessions(rows),
		Metrics:       metrics,
		Days:          days,
	}, nil)
}

// countUsageSessions returns the number of distinct session IDs present
// in the token_usage trail.
func countUsageSessions(rows []insight.TokenUsageRow) int {
	seen := make(map[string]struct{})
	for _, r := range rows {
		seen[r.SessionID] = struct{}{}
	}
	return len(seen)
}

// engineUsageScanTimeout bounds the local-ledger scan so a large engine log
// directory cannot stall the settings response; the file cache makes repeat
// scans incremental.
const engineUsageScanTimeout = 30 * time.Second

// buildEngineBreakdowns attributes the in-Wuu token_usage trail to each
// thread's bound engine, then reads the engines' own on-disk ledgers for the
// usage recorded outside Wuu. Engines whose turns report usage drop their
// Wuu-claimed sessions at scan time, so the two columns never count the same
// work twice. Engines that never report usage to the trail — the ACP family,
// such as Devin — return bound-session rows too; those land in the InWuu
// column because Wuu's own trail cannot cover them. InWuu.Sessions counts
// every thread bound to the engine, so a bound but unreported engine still
// surfaces with zero tokens. A ledger that fails to scan leaves Outside nil
// rather than reporting partial data as complete. buildEngineBreakdowns also
// returns the ledger rows that survived engine failure filtering, split into
// bound (in-Wuu) and outside, so the daily series can color the same days the
// breakdown counts.
func (s *Server) buildEngineBreakdowns(store *session.Store, rows []insight.TokenUsageRow) ([]SettingsEngineUsage, []engineusage.Row, []engineusage.Row) {
	sessions, err := store.List(0)
	if err != nil {
		providers.DebugLogf("usage engine breakdown: list sessions: %v", err)
		sessions = nil
	}
	engineBySession := make(map[string]string, len(sessions))
	boundSessions := make(map[string]int)
	exclude := engineusage.ExcludeRefs{}
	for _, sess := range sessions {
		id := string(agentengine.NormalizeEngineID(sess.EngineID))
		engineBySession[sess.ID] = id
		boundSessions[id]++
		if ref := strings.TrimSpace(sess.EngineRef); ref != "" {
			if exclude[id] == nil {
				exclude[id] = map[string]struct{}{}
			}
			exclude[id][ref] = struct{}{}
		}
	}

	engines := make(map[string]*SettingsEngineUsage)
	get := func(id string) *SettingsEngineUsage {
		b, ok := engines[id]
		if !ok {
			b = &SettingsEngineUsage{Engine: id, Name: engineUsageDisplayName(id)}
			engines[id] = b
		}
		return b
	}

	for _, r := range rows {
		id, ok := engineBySession[r.SessionID]
		if !ok {
			id = string(agentengine.EngineWuu)
		}
		b := get(id)
		b.InWuu.InputTokens += r.InputTokens
		b.InWuu.OutputTokens += r.OutputTokens
		b.InWuu.CacheCreationTokens += r.CacheCreationTokens
		b.InWuu.CacheReadTokens += r.CacheReadTokens
	}
	for id, bound := range boundSessions {
		get(id).InWuu.Sessions = bound
	}

	ctx, cancel := context.WithTimeout(context.Background(), engineUsageScanTimeout)
	defer cancel()
	if s.usageScanner == nil {
		s.usageScanner = &engineusage.Scanner{}
	}
	scanned := s.usageScanner.Scan(ctx, exclude)
	for engine, scanErr := range scanned.Failed {
		providers.DebugLogf("usage engine breakdown: scan %s ledger: %v", engine, scanErr)
	}
	outsideSessions := make(map[string]map[string]struct{})
	var boundRows, outsideRows []engineusage.Row
	for _, r := range scanned.Rows {
		if _, failed := scanned.Failed[r.Engine]; failed {
			continue
		}
		b := get(r.Engine)
		if _, bound := exclude[r.Engine][r.SessionID]; bound && r.SessionID != "" {
			// A ledger row for a session a Wuu thread drives. Only engines
			// that never report usage to the trail reach this branch —
			// reporting engines drop bound sessions inside the scan — so it
			// is in-Wuu spend, not a recount of a claimed native session.
			b.InWuu.InputTokens += r.InputTokens
			b.InWuu.OutputTokens += r.OutputTokens
			b.InWuu.CacheCreationTokens += r.CacheCreationTokens
			b.InWuu.CacheReadTokens += r.CacheReadTokens
			boundRows = append(boundRows, r)
			continue
		}
		outsideRows = append(outsideRows, r)
		if b.Outside == nil {
			b.Outside = &EngineUsageSum{}
		}
		b.Outside.InputTokens += r.InputTokens
		b.Outside.OutputTokens += r.OutputTokens
		b.Outside.CacheCreationTokens += r.CacheCreationTokens
		b.Outside.CacheReadTokens += r.CacheReadTokens
		if r.SessionID != "" {
			if outsideSessions[r.Engine] == nil {
				outsideSessions[r.Engine] = map[string]struct{}{}
			}
			outsideSessions[r.Engine][r.SessionID] = struct{}{}
		}
	}
	for id, seen := range outsideSessions {
		if engines[id].Outside != nil {
			engines[id].Outside.Sessions = len(seen)
		}
	}

	out := make([]SettingsEngineUsage, 0, len(engines))
	for _, b := range engines {
		outside := EngineUsageSum{}
		if b.Outside != nil {
			outside = *b.Outside
		}
		if b.InWuu.TotalTokens() == 0 && b.InWuu.Sessions == 0 && outside.TotalTokens() == 0 && outside.Sessions == 0 {
			continue
		}
		out = append(out, *b)
	}
	sort.Slice(out, func(i, j int) bool {
		ti, tj := out[i].InWuu.TotalTokens(), out[j].InWuu.TotalTokens()
		if out[i].Outside != nil {
			ti += out[i].Outside.TotalTokens()
		}
		if out[j].Outside != nil {
			tj += out[j].Outside.TotalTokens()
		}
		if ti != tj {
			return ti > tj
		}
		return out[i].Engine < out[j].Engine
	})
	return out, boundRows, outsideRows
}

// mergeEngineLedgerDays folds engine-ledger rows into the daily series so the
// trend and heatmap color every day the page counts. Bound rows — ledger
// usage of sessions Wuu threads drive — add to the day's own token fields,
// with the hit rate recomputed over the widened denominators; outside rows
// land on day.Outside. Turns and agents stay exactly what aggregateUsageRows
// computed.
func mergeEngineLedgerDays(days []SettingsUsageDay, boundRows, outsideRows []engineusage.Row, loc *time.Location) []SettingsUsageDay {
	index := make(map[string]int, len(days))
	for i, day := range days {
		index[day.Date] = i
	}
	dayIndex := func(date string) int {
		if i, ok := index[date]; ok {
			return i
		}
		days = append(days, SettingsUsageDay{Date: date})
		index[date] = len(days) - 1
		return len(days) - 1
	}
	for _, r := range boundRows {
		if r.At.IsZero() {
			continue
		}
		day := &days[dayIndex(r.At.In(loc).Format("2006-01-02"))]
		day.InputTokens += r.InputTokens
		day.OutputTokens += r.OutputTokens
		day.CacheCreationTokens += r.CacheCreationTokens
		day.CacheReadTokens += r.CacheReadTokens
		if prompt := day.InputTokens + day.CacheReadTokens; prompt > 0 {
			day.CacheHitRate = float64(day.CacheReadTokens) / float64(prompt)
		}
	}

	type outsideBucket struct {
		sum      EngineUsageSum
		sessions map[string]struct{}
	}
	byDate := make(map[string]*outsideBucket)
	for _, r := range outsideRows {
		if r.At.IsZero() {
			continue
		}
		date := r.At.In(loc).Format("2006-01-02")
		bucket := byDate[date]
		if bucket == nil {
			bucket = &outsideBucket{}
			byDate[date] = bucket
		}
		bucket.sum.InputTokens += r.InputTokens
		bucket.sum.OutputTokens += r.OutputTokens
		bucket.sum.CacheCreationTokens += r.CacheCreationTokens
		bucket.sum.CacheReadTokens += r.CacheReadTokens
		if r.SessionID != "" {
			if bucket.sessions == nil {
				bucket.sessions = map[string]struct{}{}
			}
			bucket.sessions[r.SessionID] = struct{}{}
		}
	}
	for date, bucket := range byDate {
		bucket.sum.Sessions = len(bucket.sessions)
		sum := bucket.sum
		days[dayIndex(date)].Outside = &sum
	}
	sort.Slice(days, func(i, j int) bool { return days[i].Date < days[j].Date })
	return days
}

func engineUsageDisplayName(id string) string {
	if id == string(agentengine.EngineWuu) {
		return "Wuu"
	}
	if entry, ok := enginecatalog.Lookup(id); ok {
		return entry.Name
	}
	return id
}

func buildUsageModelBreakdowns(rows []insight.TokenUsageRow) []insight.ModelUsage {
	buckets := make(map[string]*insight.ModelUsage)
	sessionsByBucket := make(map[string]map[string]struct{})
	for _, r := range rows {
		key := r.Provider + "|" + r.Model
		bucket, ok := buckets[key]
		if !ok {
			bucket = &insight.ModelUsage{Provider: r.Provider, Model: r.Model}
			buckets[key] = bucket
		}
		bucket.InputTokens += r.InputTokens
		bucket.OutputTokens += r.OutputTokens
		bucket.CacheCreationTokens += r.CacheCreationTokens
		bucket.CacheReadTokens += r.CacheReadTokens
		if r.SessionID != "" {
			seen := sessionsByBucket[key]
			if seen == nil {
				seen = make(map[string]struct{})
				sessionsByBucket[key] = seen
			}
			seen[r.SessionID] = struct{}{}
		}
	}

	breakdowns := make([]insight.ModelUsage, 0, len(buckets))
	for key, bucket := range buckets {
		// token_usage rows double as context-size markers (compaction
		// checkpoints, turns whose provider reported no usage): their token
		// sums are all zero. A bucket made only of such rows carries no
		// spend signal and would render as a meaningless 0/0 card.
		if bucket.TotalContextTokens() == 0 {
			continue
		}
		bucket.Sessions = len(sessionsByBucket[key])
		breakdowns = append(breakdowns, *bucket)
	}
	sort.Slice(breakdowns, func(i, j int) bool {
		return breakdowns[i].TotalContextTokens() > breakdowns[j].TotalContextTokens()
	})
	return breakdowns
}

// aggregateUsageRows is the single source of truth for the desktop
// usage views' metrics and daily series. It never reads from session
// metadata — only the per-row token_usage trail — so the headline
// numbers and the heatmap stay numerically consistent. Days and the date
// range are calendar dates in loc.
func aggregateUsageRows(rows []insight.TokenUsageRow, loc *time.Location) (SettingsUsageMetrics, []SettingsUsageDay) {
	metrics := SettingsUsageMetrics{}
	type dayBucket struct {
		input, output, cacheRead, cacheCreation int
		turns                                   int
	}
	daysByDate := make(map[string]*dayBucket)

	var minAt, maxAt time.Time
	for _, r := range rows {
		metrics.InputTokens += r.InputTokens
		metrics.OutputTokens += r.OutputTokens
		metrics.CacheReadTokens += r.CacheReadTokens
		metrics.CacheCreationTokens += r.CacheCreationTokens
		metrics.Turns++
		if !r.At.IsZero() {
			if minAt.IsZero() || r.At.Before(minAt) {
				minAt = r.At
			}
			if r.At.After(maxAt) {
				maxAt = r.At
			}
			date := r.At.In(loc).Format("2006-01-02")
			bucket, ok := daysByDate[date]
			if !ok {
				bucket = &dayBucket{}
				daysByDate[date] = bucket
			}
			bucket.input += r.InputTokens
			bucket.output += r.OutputTokens
			bucket.cacheRead += r.CacheReadTokens
			bucket.cacheCreation += r.CacheCreationTokens
			bucket.turns++
		}
	}

	metrics.PromptTokens = metrics.InputTokens + metrics.CacheReadTokens
	metrics.ContextTokens = metrics.InputTokens + metrics.CacheReadTokens + metrics.OutputTokens
	if metrics.PromptTokens > 0 {
		metrics.CacheHitRate = float64(metrics.CacheReadTokens) / float64(metrics.PromptTokens)
	}
	if !minAt.IsZero() {
		metrics.DateRange = [2]string{minAt.In(loc).Format("2006-01-02"), maxAt.In(loc).Format("2006-01-02")}
		metrics.ActiveDays = len(daysByDate)
	}

	days := make([]SettingsUsageDay, 0, len(daysByDate))
	for date, b := range daysByDate {
		prompt := b.input + b.cacheRead
		var rate float64
		if prompt > 0 {
			rate = float64(b.cacheRead) / float64(prompt)
		}
		days = append(days, SettingsUsageDay{
			Date:                date,
			InputTokens:         b.input,
			OutputTokens:        b.output,
			CacheCreationTokens: b.cacheCreation,
			CacheReadTokens:     b.cacheRead,
			CacheHitRate:        rate,
			Turns:               b.turns,
		})
	}
	sort.Slice(days, func(i, j int) bool { return days[i].Date < days[j].Date })

	return metrics, days
}

// stopHookMessage provides a single-line, bounded snippet of the turn's final
// assistant message for Stop hooks that surface it to the user (for example a
// desktop notification). Collapsing whitespace keeps the payload easy to embed
// in plain-text commands without exposing raw formatting or a full response.
func stopHookMessage(res agent.LoopResult) string {
	const max = 200
	text := strings.Join(strings.Fields(strings.TrimSpace(res.Content)), " ")
	r := []rune(text)
	if len(r) <= max {
		return text
	}
	return string(r[:max-1]) + "…"
}

func requestContextSystemSections(sections []agent.SystemPromptSectionInfo) []sessiontrace.SystemSectionRecord {
	if len(sections) == 0 {
		return nil
	}
	out := make([]sessiontrace.SystemSectionRecord, 0, len(sections))
	for _, section := range sections {
		out = append(out, sessiontrace.SystemSectionRecord{
			Key:    section.Key,
			Static: section.Static,
			Bytes:  section.Bytes,
			Hash:   section.Hash,
		})
	}
	return out
}

func cloneStringIntMap(in map[string]int) map[string]int {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]int, len(in))
	for key, value := range in {
		out[key] = value
	}
	return out
}

// Capabilities come from the admitted graph, never an engine identity whitelist.
func (s *Server) engineHasCapability(th *threadState, id agentengine.EngineID, capability string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	descriptor, err := s.engineDescriptorForState(ctx, th.state, id)
	return err == nil && slices.Contains(descriptor.Capabilities, capability)
}

func (s *Server) engineDescriptorForState(ctx context.Context, binding *runtime.State, id agentengine.EngineID) (agentengine.Descriptor, error) {
	registry := s.rt.Engines()
	if registry == nil {
		return agentengine.Descriptor{}, agentengine.ErrUnknownEngine
	}
	if registry.IsResolved() {
		var descriptor struct {
			ID                agentengine.EngineID `json:"id"`
			Version           string               `json:"version"`
			Capabilities      []string             `json:"capabilities"`
			RequiresHostModel *bool                `json:"requires_host_model,omitempty"`
			Enabled           bool                 `json:"enabled"`
		}
		if err := binding.CallEngine(ctx, id, "descriptor", struct{}{}, &descriptor); err != nil {
			return agentengine.Descriptor{}, err
		}
		if descriptor.ID != id || !descriptor.Enabled {
			return agentengine.Descriptor{}, agentengine.ErrUnknownEngine
		}
		return agentengine.Descriptor{ID: id, Version: descriptor.Version, Capabilities: descriptor.Capabilities, RequiresHostModel: descriptor.RequiresHostModel}, nil
	}
	// Explicit embedded registries are supported without silently substituting
	// them when a production graph selection is missing or unavailable.
	if factory, ok := registry.Lookup(id); ok {
		return factory.Descriptor(ctx)
	}
	return agentengine.Descriptor{}, agentengine.ErrUnknownEngine
}
