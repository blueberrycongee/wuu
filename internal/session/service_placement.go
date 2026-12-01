package session

import (
	"errors"

	"github.com/blueberrycongee/wuu/internal/persistence"
)

var placementDomainMethods = []string{"PromoteSideChat", "DeleteWithSideChats", "SetSideChatTurnActivity"}

func (s *Store) DeleteWithSideChats(id string, children []string, onlyIfArchived bool) ([]Session, error) {
	var result []Session
	err := s.invoke("DeleteWithSideChats", []any{id, children, onlyIfArchived}, []any{&result})
	return result, err
}

func (s *Store) PromoteSideChat(id string) (Session, error) {
	var result Session
	err := s.invoke("PromoteSideChat", []any{id}, []any{&result})
	return result, err
}

func (s *documentStore) PromoteSideChat(id string) (Session, error) {
	var result Session
	err := s.transaction(func(tx *persistence.Tx) error {
		thread, err := requireSessionDocument(tx, id)
		if err != nil {
			return err
		}
		if thread.Placement != PlacementSide {
			return errors.New("thread is not an attached side chat")
		}
		thread.Placement, thread.ParentID = "", ""
		thread.ActiveSideTurnID, thread.SideAnswerReady = "", false
		if err := putSessionDocument(tx, thread); err != nil {
			return err
		}
		result = thread
		return nil
	})
	return result, err
}

// SetSideChatTurnActivity publishes presentation boundaries to other execution
// hosts. The terminal history write clears this transient value atomically.
func (s *Store) SetSideChatTurnActivity(id, turnID string, ready bool) error {
	return s.invoke("SetSideChatTurnActivity", []any{id, turnID, ready}, []any{})
}

func (s *documentStore) SetSideChatTurnActivity(id, turnID string, ready bool) error {
	return s.transaction(func(tx *persistence.Tx) error {
		row, err := requireSessionDocument(tx, id)
		if err != nil {
			return err
		}
		if row.Placement != PlacementSide || (row.ActiveSideTurnID == turnID && row.SideAnswerReady == ready) {
			return nil
		}
		row.ActiveSideTurnID, row.SideAnswerReady = turnID, ready
		return putSessionDocument(tx, row)
	})
}
