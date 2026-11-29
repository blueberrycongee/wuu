import type { ApplicationConversationThreadV1 } from "../../../packages/plugin-sdk/src/ui-conversation";
import type { ApplicationEnvironmentV1 } from "../../../packages/plugin-sdk/src/ui-environment";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  FileDiff,
  GitBranch,
  Plus,
  Search,
  X
} from "./WuuIcons";
import { type FormEvent as ReactFormEvent, type ReactNode, type RefObject, useState, useSyncExternalStore } from "react";
import type { GitStatusResult } from "../shared/protocol";
import { useI18n } from "./i18n";
import { Tooltip } from "./Tooltip";
import { showErrorToast } from "./Toast";
import { WorktreeNotice } from "./WorktreeNotice";

export type EnvironmentPanelMenu = "branch" | null;
export type EnvironmentPanelMotionState = "open" | "closing";

export function EnvironmentPanel({
  panelRef,
  motionState,
  environment,
  activeMenu,
  running,
  pullRequestDisabledReason,
  onSetActiveMenu,
  onClose,
  onOpenWorktree,
  onOpenReview,
  onOpenCommit,
  onOpenPullRequest,
  pluginSections,
  thread,
}: {
  panelRef: RefObject<HTMLDivElement | null>;
  motionState: EnvironmentPanelMotionState;
  environment: ApplicationEnvironmentV1;
  activeMenu: EnvironmentPanelMenu;
  running: boolean;
  pullRequestDisabledReason: string;
  onSetActiveMenu: (menu: EnvironmentPanelMenu) => void;
  onClose: () => void;
  onOpenWorktree?: (path: string) => Promise<void>;
  onOpenReview: () => void;
  onOpenCommit: () => void;
  onOpenPullRequest: () => void;
  /** Host-mounted plugin summaries. Each contribution owns its own error boundary. */
  pluginSections?: ReactNode;
  thread?: Pick<ApplicationConversationThreadV1, "cwd" | "worktree">;
}): JSX.Element {
  const { t, formatNumber } = useI18n();
  const snapshot = useSyncExternalStore(
    listener => environment.subscribe(listener),
    () => environment.getSnapshot(),
    () => environment.getSnapshot(),
  );
  const gitStatus = snapshot.status;

  async function selectBranch(branch: string): Promise<void> {
    try {
      await environment.checkoutBranch(branch);
      onSetActiveMenu(null);
    } catch (error) {
      showErrorToast(error, t("git.checkoutFailed"));
    }
  }

  async function createBranch(branch: string): Promise<void> {
    await environment.createAndCheckoutBranch(branch);
    onSetActiveMenu(null);
  }
  const diff = gitStatus?.diff ?? { files: 0, additions: 0, deletions: 0 };
  const hasChanges = Boolean(gitStatus?.is_repo && (gitStatus.dirty_count > 0 || diff.files > 0));
  // Outside a repository every Git row would repeat that it is unavailable;
  // say it once instead. Until the first status arrives the rows stay quiet.
  const notRepository = gitStatus?.is_repo === false;
  const branchLabel = gitStatus?.is_repo
    ? gitStatus.branch ?? "detached"
    : t("common.loadingEllipsis");
  const prDisabled = Boolean(pullRequestDisabledReason && !gitStatus?.pr_url);

  return (
    <aside
      className={`environment-panel ${motionState}`}
      ref={panelRef}
      aria-label={t("environment.info")}
      aria-hidden={motionState === "closing" ? true : undefined}
      data-wuu-component="environment-panel"
      data-wuu-state={motionState}
    >
      <div className="environment-panel-header environment-panel-close-row">
        <div className="environment-panel-actions">
          <button className="icon-button" type="button" aria-label={t("environment.closeInfo")} onClick={onClose}>
            <X className="icon" aria-hidden="true" />
          </button>
        </div>
      </div>

      {pluginSections}

      <div className="environment-panel-body">
        {thread?.worktree ? <WorktreeNotice key={thread.worktree.path} thread={thread} /> : null}
        {notRepository ? (
          <p className="environment-panel-note">{t("environment.notGitRepository")}</p>
        ) : <>
        <div className="environment-row-group">
          <EnvironmentActionRow
            className="environment-change-row"
            disabled={!gitStatus?.is_repo}
            onClick={onOpenReview}
            icon={<FileDiff className="icon-lg" aria-hidden="true" />}
            label={t("environment.changes")}
            meta={
              hasChanges
                ? (
                  <>
                    {t(diff.files === 1 ? "environment.fileCountOne" : "environment.fileCount", {
                      count: formatNumber(diff.files),
                    })}
                    <span className="environment-diff">
                      <span className="additions">+{formatNumber(diff.additions)}</span>
                      <span className="deletions">-{formatNumber(diff.deletions)}</span>
                    </span>
                  </>
                )
                : null
            }
          />
          <EnvironmentActionRow
            className={activeMenu === "branch" ? "active" : undefined}
            disabled={!gitStatus?.is_repo}
            onClick={() => onSetActiveMenu(activeMenu === "branch" ? null : "branch")}
            icon={<GitBranch className="icon-lg" aria-hidden="true" />}
            label={branchLabel}
            trailing={gitStatus?.is_repo ? <ChevronRight className="icon-sm" aria-hidden="true" /> : null}
          />
        </div>
        {/* Commit and PR are usually asked of the agent, so they follow the
            status rows as quiet text actions instead of a group of their own. */}
        <div className="environment-git-actions">
          <button
            className="environment-text-action"
            type="button"
            disabled={!hasChanges || running || !snapshot.capabilities.commit}
            onClick={onOpenCommit}
          >
            {t("environment.commit")}
          </button>
          <Tooltip content={prDisabled ? pullRequestDisabledReason : undefined}>
            <button
              className="environment-text-action"
              type="button"
              disabled={prDisabled || running || (!gitStatus?.pr_url && !snapshot.capabilities.pullRequest)}
              onClick={onOpenPullRequest}
            >
              {t(gitStatus?.pr_url ? "environment.viewPR" : "environment.createPR")}
            </button>
          </Tooltip>
        </div>
        </>}
      </div>

      {activeMenu === "branch" && gitStatus?.is_repo ? (
        <EnvironmentBranchMenu
          gitStatus={gitStatus}
          canCheckout={snapshot.capabilities.checkout}
          canCreateBranch={snapshot.capabilities.createBranch}
          onSelectBranch={selectBranch}
          onOpenWorktree={onOpenWorktree}
          onCreateBranch={createBranch}
        />
      ) : null}
    </aside>
  );
}

function EnvironmentActionRow({
  className,
  icon,
  label,
  meta,
  trailing,
  disabled,
  onClick,
}: {
  className?: string;
  icon: ReactNode;
  label: ReactNode;
  meta?: ReactNode;
  trailing?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
}): JSX.Element {
  return (
    <button
      className={className ? `environment-row ${className}` : "environment-row"}
      type="button"
      disabled={disabled}
      onClick={onClick}
    >
      {icon}
      <strong>{label}</strong>
      <span className="environment-row-meta">{meta}</span>
      {trailing ? <span className="environment-row-trailing">{trailing}</span> : null}
    </button>
  );
}

function EnvironmentBranchMenu({
  gitStatus,
  canCheckout,
  canCreateBranch,
  onSelectBranch,
  onOpenWorktree,
  onCreateBranch
}: {
  gitStatus: GitStatusResult;
  canCheckout: boolean;
  canCreateBranch: boolean;
  onSelectBranch: (branch: string) => void;
  onOpenWorktree?: (path: string) => Promise<void>;
  onCreateBranch: (branch: string) => Promise<void>;
}): JSX.Element {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [newBranch, setNewBranch] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const branches = (gitStatus.branches ?? []).filter((branch) =>
    normalizedQuery ? branch.toLocaleLowerCase().includes(normalizedQuery) : true
  );

  async function submitNewBranch(event: ReactFormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const branch = newBranch.trim();
    if (!branch || submitting) {
      return;
    }
    setSubmitting(true);
    try {
      await onCreateBranch(branch);
      setNewBranch("");
    } catch (createError) {
      showErrorToast(createError, t("environment.createBranchFailed"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="environment-side-menu branch" role="menu">
      <label className="menu-search environment-search">
        <Search className="icon-sm" aria-hidden="true" />
        <input value={query} aria-label={t("environment.searchBranches")} placeholder={t("environment.searchBranches")} onChange={(event) => setQuery(event.target.value)} />
      </label>
      {gitStatus.dirty_count > 0 ? (
        <div className="environment-side-note">{t("environment.dirtyBranchNote")}</div>
      ) : null}
      <div className="environment-branch-list">
        {branches.length === 0 ? <div className="environment-empty">{t("environment.noMatchingBranches")}</div> : null}
        {branches.map((branch) => {
          const selected = branch === gitStatus.branch;
          const worktreePath = selected ? undefined : gitStatus.branch_worktrees?.find((worktree) => worktree.branch === branch)?.path;
          return (
            <button key={branch} aria-label={worktreePath ? `${branch}, ${t("git.openExistingWorktree")}: ${worktreePath}` : branch} role="menuitem" type="button" aria-current={selected || undefined}
              disabled={selected || submitting || (worktreePath ? !onOpenWorktree : !canCheckout)}
              onClick={async () => {
                setSubmitting(true);
                try {
                  if (worktreePath) await onOpenWorktree?.(worktreePath);
                  else await onSelectBranch(branch);
                } catch (error) {
                  showErrorToast(error, t("git.checkoutFailed"));
                } finally {
                  setSubmitting(false);
                }
              }}>
              <GitBranch className="icon" />
              <span className="environment-branch-name">
                <span>{branch}</span>
              </span>
              {worktreePath ? <ArrowUpRight className="icon" aria-hidden="true" /> : selected ? <Check className="icon" /> : null}
            </button>
          );
        })}
      </div>
      <form className="environment-create-branch" onSubmit={(event) => void submitNewBranch(event)}>
        <input value={newBranch} placeholder={t("environment.newBranchName")} onChange={(event) => setNewBranch(event.target.value)} />
        <button type="submit" disabled={!newBranch.trim() || submitting || !canCreateBranch}>
          <Plus className="icon" />
        </button>
      </form>
    </div>
  );
}
