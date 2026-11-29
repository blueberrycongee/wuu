import { forwardRef, useId, useLayoutEffect, useRef, type CSSProperties, type ReactNode, type Ref } from "react";
import { isComposerTextComposing } from "./ComposerSlashCommands";
import { DictationButton, DictationErrorToast, DictationRecording, useComposerDictation } from "./ComposerDictation";
import { useI18n } from "./i18n";
import { Tooltip } from "./Tooltip";
import { Check } from "./WuuIcons";
import "./SelectionActionMenu.css";

type SelectionActionMenuProps = {
  className?: string;
  style?: CSSProperties;
  label: string;
  quoteLabel: string;
  submitLabel: string;
  commentPlaceholder: string;
  commenting: boolean;
  comment: string;
  allowEmptyComment?: boolean;
  onCommentChange: (value: string) => void;
  onQuote: () => void;
  onCommentCancel: () => void;
  onCommentSubmit: () => void;
  commentToggleRef?: Ref<HTMLButtonElement>;
  commentInputRef?: Ref<HTMLTextAreaElement>;
  extraActions?: ReactNode;
  status?: ReactNode;
};

export function SelectionCommentEditor({
  comment, commentPlaceholder, submitLabel, allowEmptyComment = true, commentInputRef,
  onCommentChange, onCommentCancel, onCommentSubmit,
}: Pick<SelectionActionMenuProps, "comment" | "commentPlaceholder" | "submitLabel" | "allowEmptyComment" |
  "commentInputRef" | "onCommentChange" | "onCommentCancel" | "onCommentSubmit">): JSX.Element {
  const { locale } = useI18n();
  const owner = useId();
  const controls = useRef<HTMLDivElement>(null);
  const dictation = useComposerDictation({ owner, prompt: comment, locale, disabled: false, onText: onCommentChange });
  const wasRecording = useRef(false);
  useLayoutEffect(() => {
    if (dictation.active || wasRecording.current) {
      controls.current?.querySelector<HTMLElement>(dictation.active ? "button" : "textarea")?.focus({ preventScroll: true });
    }
    wasRecording.current = dictation.active;
  }, [dictation.active]);
  const canSubmit = allowEmptyComment || Boolean(comment.trim());
  return <div ref={controls} className="selection-comment-editor" onKeyDown={event => {
    if (event.key !== "Escape" || isComposerTextComposing(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (dictation.active) dictation.cancel();
    else onCommentCancel();
  }}>
    <DictationErrorToast key={dictation.sessionId} message={dictation.error} />
    {dictation.active && dictation.api ? <DictationRecording api={dictation.api} sessionId={dictation.sessionId}
      phase={dictation.phase} stop={dictation.stop} cancel={dictation.cancel} /> : <>
      <textarea ref={commentInputRef} className="selection-action-comment-input" rows={1} wrap="soft"
        aria-label={commentPlaceholder} placeholder={commentPlaceholder} value={comment}
        onChange={event => onCommentChange(event.target.value)}
        onKeyDown={event => {
          if (isComposerTextComposing(event) || event.key !== "Enter" || event.shiftKey) return;
          event.preventDefault();
          event.stopPropagation();
          if (!event.repeat && canSubmit) onCommentSubmit();
        }} />
      {dictation.api && <DictationButton disabled={false} start={dictation.start} />}
      <Tooltip asChild content={submitLabel}><button type="button" className="selection-action-comment-submit"
        aria-label={submitLabel} disabled={!canSubmit} onPointerDown={event => event.preventDefault()} onClick={onCommentSubmit}>
        <Check aria-hidden="true" />
      </button></Tooltip>
    </>}
  </div>;
}

export const SelectionActionMenu = forwardRef<HTMLDivElement, SelectionActionMenuProps>(function SelectionActionMenu({
  className, style, label, quoteLabel, submitLabel, commentPlaceholder, commenting, comment, allowEmptyComment = true,
  onCommentChange, onQuote, onCommentCancel, onCommentSubmit,
  commentToggleRef, commentInputRef, extraActions, status,
}, ref) {
  return <div ref={ref} className={`selection-action-menu${commenting ? " selection-action-menu-commenting" : ""}${className ? ` ${className}` : ""}`}
    style={style} role="toolbar" aria-label={label}>
    {commenting ? <SelectionCommentEditor comment={comment} commentPlaceholder={commentPlaceholder} submitLabel={submitLabel}
      allowEmptyComment={allowEmptyComment} commentInputRef={commentInputRef} onCommentChange={onCommentChange}
      onCommentCancel={onCommentCancel} onCommentSubmit={onCommentSubmit} /> : <div className="selection-action-menu-controls">
      <button ref={commentToggleRef} type="button" className="selection-action-comment-toggle"
        onPointerDown={event => event.preventDefault()} onClick={onQuote}>{quoteLabel}</button>
      {extraActions}
    </div>}
    {status}
  </div>;
});
