package appserver

import (
	"github.com/blueberrycongee/wuu/internal/providers"
	"github.com/blueberrycongee/wuu/internal/runtime"
	"github.com/blueberrycongee/wuu/internal/session"
)

func (th *threadState) eventIdentity() *ThreadEventIdentity {
	if th == nil {
		return nil
	}
	th.mu.Lock()
	sideParent := th.SideParentID
	identity := &ThreadEventIdentity{ParentID: firstNonEmpty(sideParent, th.ParentID), Ephemeral: th.Ephemeral}
	th.mu.Unlock()
	if sideParent != "" {
		identity.Placement = session.PlacementSide
		// A peer can promote this side while this server still owns its turn.
		// Never let a terminal event reattach an already-promoted conversation.
		if row, found, err := th.state.Sessions.Find(th.ID); err == nil && found {
			identity.Placement, identity.ParentID = row.Placement, sideChatParent(row)
		}
	}
	return identity
}

func (s *Server) notifyTurnStarted(th *threadState, notification TurnStartedNotification) error {
	notification.ThreadEventIdentity = th.eventIdentity()
	if identity := notification.ThreadEventIdentity; identity != nil && identity.Placement == session.PlacementSide {
		publishSideChatTurnActivity(th.state, notification.ThreadID, notification.Turn.ID, false)
	}
	return s.writeNotification(NotificationTurnStarted, notification)
}

// Providers from before the side activity extension can still deliver events
// and serve the execution owner's live catalog.
func publishSideChatTurnActivity(binding *runtime.State, threadID, turnID string, ready bool) {
	if err := binding.Sessions.SetSideChatTurnActivity(threadID, turnID, ready); err != nil {
		providers.DebugLogf("publish side chat activity for %s: %v", threadID, err)
	}
}

func (s *Server) notifyThreadStarted(binding *runtime.State, thread Thread) error {
	thread = s.threadWithPersistedMetadata(binding, thread)
	return s.writeNotification(NotificationThreadStarted, ThreadStartedNotification{Thread: thread})
}

func (s *Server) notifyThreadUpdated(binding *runtime.State, thread Thread) error {
	thread = s.threadWithPersistedMetadata(binding, thread)
	return s.writeNotification(NotificationThreadUpdated, ThreadUpdatedNotification{Thread: thread})
}

func (s *Server) threadWithPersistedMetadata(binding *runtime.State, thread Thread) Thread {
	if metadata, ok, err := binding.Sessions.Find(thread.ID); err == nil && ok {
		if metadata.TitleRevision >= thread.TitleRevision {
			thread.Title = metadata.Title
			thread.TitleRevision = metadata.TitleRevision
			thread.Preview = firstNonEmpty(metadata.Title, thread.Preview, metadata.Summary)
		}
		if thread.Placement == session.PlacementSide || metadata.Placement == session.PlacementSide {
			thread.Placement, thread.ParentID = metadata.Placement, sideChatParent(metadata)
		}
		thread.InheritedThroughSeq = metadata.InheritedThroughSeq
		thread.Pinned = metadata.PinnedAt != nil
		thread.FolderID = metadata.FolderID
		thread.WorkspaceID = metadata.WorkspaceID
	}
	return thread
}

func (s *Server) notifyOutboundBatch(binding *runtime.State, batch []outboundNotification) {
	for _, item := range batch {
		if params, ok := item.params.(ThreadUpdatedNotification); ok {
			_ = s.notifyThreadUpdated(binding, params.Thread)
			continue
		}
		if params, ok := item.params.(ItemCompletedNotification); ok && params.Item.Type == ThreadItemAgentMessage && params.Item.Terminal {
			params.ThreadEventIdentity = s.threadForState(binding, params.ThreadID).eventIdentity()
			if identity := params.ThreadEventIdentity; identity != nil && identity.Placement == session.PlacementSide {
				publishSideChatTurnActivity(binding, params.ThreadID, params.TurnID, true)
			}
			item.params = params
		}
		_ = s.writeNotification(item.method, item.params)
	}
}
