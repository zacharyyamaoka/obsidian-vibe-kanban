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
  parent: 'vibe-parent',
  related: 'vibe-related',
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
export type Effort = 'low' | 'medium' | 'high' | 'max';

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
  parent: string;
  related: string[];
  excerpt: string;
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
}

export interface ObsidianVibeKanbanSettings {
  issueFolder: string;
  idPrefix: string;
  nextIssueNumber: number;
  defaultWorkspace: string;
  defaultAgent: AgentKind;
  defaultModel: string;
  defaultEffort: Effort;
  openNewNotesToSide: boolean;
  knownWorkspaces: string[];
}
