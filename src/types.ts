export const ISSUE_MARKER = 'issue';

export const ISSUE_PROPERTIES = {
  marker: 'vibe-kanban',
  id: 'vibe-id',
  status: 'vibe-status',
  priority: 'vibe-priority',
  order: 'vibe-order',
  contexts: 'vibe-contexts',
  workspace: 'vibe-workspace',
  agent: 'vibe-agent',
  model: 'vibe-model',
  effort: 'vibe-effort',
  session: 'vibe-session',
  /** YAML-native index of every agent conversation attached to this card. */
  sessions: 'vibe-sessions',
  branch: 'vibe-branch',
  repository: 'vibe-repository',
  targetBranch: 'vibe-target-branch',
  worktree: 'vibe-worktree',
  pullRequest: 'vibe-pull-request',
  pullRequestState: 'vibe-pull-request-state',
  profile: 'vibe-profile',
  needsAttention: 'vibe-needs-attention',
  attentionReason: 'vibe-attention-reason',
  attentionDetail: 'vibe-attention-detail',
  parent: 'vibe-parent',
  related: 'vibe-related',
  blockedBy: 'vibe-blocked-by',
  blocks: 'vibe-blocks',
  duplicates: 'vibe-duplicates',
  duplicateOf: 'vibe-duplicate-of',
  duplicatedBy: 'vibe-duplicated-by',
  blocked: 'vibe-blocked',
  blockedCount: 'vibe-blocked-count',
  archived: 'vibe-archived',
  description: 'vibe-description',
  preview: 'vibe-preview',
  /**
   * Hidden pointer telling a CLI agent this note is a Kanban card and where the
   * shared protocol note lives. Lives in the frontmatter (not the body) so editing
   * the body can't delete it; its value is wrapped in `%%…%%`. See `core.ts`.
   */
  agentContext: 'vibe-agent-context',
  created: 'date created',
  modified: 'date modified'
} as const;

export type IssueStatus =
  | 'backlog'
  | 'todo'
  | 'in-progress'
  | 'review'
  | 'done'
  | 'cancelled';

export type IssuePriority = 'none' | 'urgent' | 'high' | 'medium' | 'low';
export type AgentKind = 'claude-code' | 'codex' | 'manual';
export type AttentionReason = '' | 'approval' | 'question' | 'failure' | 'conflict' | 'review';
/**
 * Effort vocabulary — the union of every CLI's reasoning levels so a card can hold
 * whichever provider it targets. Claude's `--effort` takes low/medium/high/xhigh/max;
 * Codex's `model_reasoning_effort` adds `ultra` on the gpt-5.6 models. The launcher's
 * effort slider only offers the levels valid for the card's current provider.
 */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';

/**
 * Where a card note opens:
 * - `same`   → the current leaf (replaces the board; the back arrow returns to it).
 * - `window` → a separate desktop window (pop-out), falling back to a tab on mobile.
 * - `split`  → a split pane beside the current leaf.
 */
export type OpenTarget = 'same' | 'window' | 'split';

/**
 * The single representative attachment shown on a card ("white box" preview).
 * `image` renders a thumbnail from a vault resource URL; `file` renders a
 * labelled chip for a non-image, non-note attachment (a log, JSON, PDF, …).
 */
export type IssuePreview =
  | { kind: 'image'; src: string; label: string; path: string }
  | { kind: 'file'; extension: string; label: string; path: string };

export interface StatusDefinition {
  id: IssueStatus;
  label: string;
  color: string;
}

export const STATUS_DEFINITIONS: StatusDefinition[] = [
  { id: 'backlog', label: 'Backlog', color: 'var(--color-yellow)' },
  { id: 'todo', label: 'To do', color: 'var(--color-blue)' },
  { id: 'in-progress', label: 'In progress', color: 'var(--color-orange)' },
  { id: 'review', label: 'In review', color: 'var(--color-purple)' },
  { id: 'done', label: 'Done', color: 'var(--color-green)' },
  { id: 'cancelled', label: 'Cancelled', color: 'var(--text-faint)' }
];

export const ACTIVE_STATUSES: IssueStatus[] = ['todo', 'in-progress', 'review', 'done'];

export interface BoardFilter {
  scope: 'current' | 'all' | string;
  title?: string;
  statuses?: IssueStatus[];
  tags?: string[];
  workspace?: string;
  priority?: IssuePriority;
}

export interface IssueData {
  path: string;
  basename: string;
  id: string;
  status: IssueStatus;
  priority: IssuePriority;
  order: number;
  contexts: string[];
  tags: string[];
  workspace: string;
  agent: AgentKind;
  model: string;
  effort: Effort;
  /** The selected/resumable session retained for legacy integrations. */
  session: string;
  /** Every agent session attached to this card, including archived history. */
  sessions: import('./session-registry').AgentSessionRecord[];
  /** Git branch the agent should work on. Empty = the workspace's current branch. */
  branch: string;
  /** Canonical Git root, target base branch, and isolated worktree selected for the card. */
  repository: string;
  targetBranch: string;
  worktree: string;
  pullRequest: string;
  pullRequestState: string;
  profile: string;
  /** Durable, Base-filterable attention signal. */
  needsAttention: boolean;
  attentionReason: AttentionReason;
  attentionDetail: string;
  parent: string;
  related: string[];
  blockedBy: string[];
  blocks: string[];
  duplicates: string[];
  duplicateOf: string[];
  duplicatedBy: string[];
  blocked: boolean;
  blockedCount: number;
  archived: boolean;
  description: string;
  excerpt: string;
  preview: IssuePreview | null;
  links: string[];
  created: string;
  modified: string;
}

export interface NewIssueInput {
  title: string;
  description: string;
  status: IssueStatus;
  priority: IssuePriority;
  tags: string[];
  contexts: string[];
  workspace: string;
  agent: AgentKind;
  model: string;
  effort: Effort;
  parent?: string;
  profile?: string;
}

export interface AgentProfile {
  id: string;
  name: string;
  agent: AgentKind;
  model: string;
  effort: Effort;
  bypassPermissions: boolean;
  /** Optional environment additions passed only to the selected runner. */
  environment: Record<string, string>;
  /** Optional instruction prepended to the first turn (for plan/review profiles). */
  instructions: string;
}

export interface PromptTag {
  id: string;
  label: string;
  prompt: string;
}

export interface NewBoardInput {
  name: string;
  boardFolder: string;
  cardFolder: string;
}

export interface ObsidianVibeKanbanSettings {
  issueFolder: string;
  projectsRoot: string;
  idPrefix: string;
  nextIssueNumber: number;
  defaultWorkspace: string;
  defaultAgent: AgentKind;
  defaultModel: string;
  defaultEffort: Effort;
  openNewCardInNewWindow: boolean;
  renderedCardView: boolean;
  /**
   * When true (default), a hidden `%%…%%` pointer is written into every new card
   * telling an AI agent it is working a Kanban card and to follow the shared
   * protocol note. Invisible in Obsidian; read off disk by a CLI agent.
   */
  injectAgentContext: boolean;
  /** The single editable protocol note every card's hidden pointer references. */
  agentContextNote: string;
  /**
   * When true (default), "Insert board in current note" prepends an H1 heading
   * above the board embed so the board appears in Obsidian's outline / header
   * navigation and is easy to select, rename, or delete as a unit.
   */
  insertBoardHeading: boolean;
  /** The H1 text used when `insertBoardHeading` is on. */
  boardHeadingText: string;
  terminalCommand: string;
  /**
   * When true (default), the in-panel Claude Code agent runs in bypass mode
   * (`--permission-mode=bypassPermissions`): tools run without ever raising an
   * Approve/Deny prompt. Turn off for supervised mode, where each tool call must
   * be approved in the AI panel.
   */
  bypassPermissions: boolean;
  selfHealEnabled: boolean;
  bridgeRepoPath: string;
  knownWorkspaces: string[];
  /** Root used for card-owned worktrees. Empty chooses a sibling path beside the repository. */
  worktreeRoot: string;
  notificationsEnabled: boolean;
  notifyOnCompletion: boolean;
  notifyOnAttention: boolean;
  notificationSound: boolean;
  quietMode: boolean;
  agentProfiles: AgentProfile[];
  defaultProfile: string;
  promptTags: PromptTag[];
  processLogRetentionDays: number;
}
