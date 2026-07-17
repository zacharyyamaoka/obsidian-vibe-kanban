import {
  ACTIVE_STATUSES,
  type BoardFilter,
  type IssueData,
  type IssuePriority,
  type IssueStatus,
  STATUS_DEFINITIONS
} from './types';

const statuses = new Set(STATUS_DEFINITIONS.map((status) => status.id));
const priorities = new Set<IssuePriority>(['none', 'urgent', 'high', 'medium', 'low']);

export function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

export function asStringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => asString(item)).filter(Boolean);
  }
  const single = asString(value);
  return single ? [single] : [];
}

export function normalizeStatus(value: unknown): IssueStatus {
  const candidate = asString(value).toLowerCase().replaceAll(' ', '-');
  return statuses.has(candidate as IssueStatus) ? (candidate as IssueStatus) : 'todo';
}

export function normalizePriority(value: unknown): IssuePriority {
  const candidate = asString(value).toLowerCase();
  return priorities.has(candidate as IssuePriority) ? (candidate as IssuePriority) : 'none';
}

export function normalizeListInput(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export const PREVIEW_IMAGE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico'
]);

export function normalizeExtension(extension: string): string {
  return extension.toLowerCase().replace(/^\./, '').trim();
}

export function isImageExtension(extension: string): boolean {
  return PREVIEW_IMAGE_EXTENSIONS.has(normalizeExtension(extension));
}

export interface PreviewCandidate {
  path: string;
  extension: string;
  embedded: boolean;
  explicit?: boolean;
}

/**
 * Choose the single most representative attachment to show on a card, mirroring
 * Vibe Kanban's "white box" content preview. Priority: an explicit
 * `vibe-preview` override, then embedded images, then linked images, then
 * embedded non-note files, then linked non-note files. Notes and Bases never
 * become a preview — they are the card, not its representative content.
 */
export function selectPreviewCandidate(candidates: PreviewCandidate[]): PreviewCandidate | null {
  const usable = candidates.filter((candidate) => {
    const extension = normalizeExtension(candidate.extension);
    return extension !== '' && extension !== 'md' && extension !== 'base';
  });
  if (!usable.length) return null;
  const explicit = usable.find((candidate) => candidate.explicit);
  if (explicit) return explicit;
  const images = usable.filter((candidate) => isImageExtension(candidate.extension));
  return images.find((candidate) => candidate.embedded)
    ?? images[0]
    ?? usable.find((candidate) => candidate.embedded)
    ?? usable[0];
}

export function stripWikiSyntax(value: string): string {
  return value
    .trim()
    .replace(/^!?(?:\[\[)/, '')
    .replace(/\]\]$/, '')
    .split('|')[0]
    .trim();
}

export function sameLink(left: string, right: string): boolean {
  const normalize = (value: string): string => stripWikiSyntax(value)
    .replaceAll('\\', '/')
    .replace(/^\/+/, '')
    .replace(/\.md$/i, '')
    .toLowerCase();
  const a = normalize(left);
  const b = normalize(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const basename = (value: string) => value.split('/').pop() ?? value;
  // A bare wiki-link resolves to a note basename in Obsidian. Full paths remain
  // exact, while this fallback preserves ordinary [[Note name]] contexts.
  return (!a.includes('/') && a === basename(b)) || (!b.includes('/') && b === basename(a));
}

export function parseBoardFilter(source: string): BoardFilter {
  const filter: BoardFilter = { scope: 'current' };
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf(':');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (!value) continue;
    if (key === 'scope') filter.scope = value === 'all' || value === 'current' ? value : value;
    if (key === 'title') filter.title = value;
    if (key === 'statuses' || key === 'status') {
      const parsed = normalizeListInput(value)
        .map((item) => normalizeStatus(item))
        .filter((item, index, all) => all.indexOf(item) === index);
      if (parsed.length) filter.statuses = parsed;
    }
    if (key === 'tags' || key === 'tag') filter.tags = normalizeListInput(value).map((tag) => tag.replace(/^#/, ''));
    if (key === 'workspace') filter.workspace = value;
    if (key === 'priority') filter.priority = normalizePriority(value);
  }
  return filter;
}

export function filterIssues(
  issues: IssueData[],
  filter: BoardFilter,
  hostPath?: string,
  search = '',
  view: 'active' | 'all' | 'backlog' | 'cancelled' = 'active'
): IssueData[] {
  const query = search.trim().toLowerCase();
  const scopedPath = filter.scope === 'current' ? hostPath : filter.scope === 'all' ? '' : filter.scope;
  return issues.filter((issue) => {
    if (scopedPath) {
      const linked = [...issue.contexts, ...issue.links].some((link) => sameLink(link, scopedPath));
      if (!linked) return false;
    }
    if (filter.statuses?.length && !filter.statuses.includes(issue.status)) return false;
    if (filter.tags?.length && !filter.tags.every((tag) => issue.tags.map((item) => item.toLowerCase()).includes(tag.toLowerCase()))) return false;
    if (filter.workspace && issue.workspace !== filter.workspace) return false;
    if (filter.priority && filter.priority !== 'none' && issue.priority !== filter.priority) return false;
    if (view === 'active' && !ACTIVE_STATUSES.includes(issue.status)) return false;
    if (view === 'backlog' && issue.status !== 'backlog') return false;
    if (view === 'cancelled' && issue.status !== 'cancelled') return false;
    if (query) {
      const haystack = `${issue.id} ${issue.basename} ${issue.excerpt} ${issue.tags.join(' ')}`.toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
}

export function columnsFor(filter: BoardFilter, view: 'active' | 'all' | 'backlog' | 'cancelled'): IssueStatus[] {
  if (filter.statuses?.length) return filter.statuses;
  if (view === 'backlog') return ['backlog'];
  if (view === 'cancelled') return ['cancelled'];
  if (view === 'all') return STATUS_DEFINITIONS.map((status) => status.id);
  return ACTIVE_STATUSES;
}

export function issueOrderComparator(a: IssueData, b: IssueData): number {
  return a.order - b.order || a.created.localeCompare(b.created) || a.basename.localeCompare(b.basename);
}

export function firstNonEmptyLine(markdown: string): string {
  const withoutFrontmatter = markdown.replace(/^---[\s\S]*?---\s*/, '');
  return withoutFrontmatter
    .split(/\r?\n/)
    .map((line) => line.replace(/^#{1,6}\s+/, '').trim())
    .find((line) => line && !line.startsWith('%%'))
    ?.slice(0, 220) ?? '';
}

export function nextOrder(issues: IssueData[], status: IssueStatus): number {
  const max = issues.filter((issue) => issue.status === status).reduce((current, issue) => Math.max(current, issue.order), 0);
  return max + 1000;
}

const AGENT_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  manual: 'Manual'
};

export function agentLabel(agent: string): string {
  return AGENT_LABELS[agent] ?? (agent || 'Manual');
}

const PRIORITY_LABELS: Record<string, string> = {
  none: 'No priority',
  urgent: 'Urgent',
  high: 'High',
  medium: 'Medium',
  low: 'Low'
};

export function priorityLabel(priority: string): string {
  return PRIORITY_LABELS[priority] ?? 'No priority';
}

/**
 * True when a linked note is an AI chat transcript. This is the seam the rendered
 * card uses to surface "associated AI chats": a link resolves to a chat when its
 * basename ends with a `(CHAT)` tag (the vault's transcript convention) or it
 * lives under a `Chats/` folder. Pure so the detection is unit-tested.
 */
export function isAiChatLink(target: { basename: string; path: string }): boolean {
  const base = target.basename.trim().toLowerCase();
  const path = target.path.trim().toLowerCase();
  return /\(chat\)\s*$/.test(base) || /(^|\/)chats?(\/|$)/.test(path);
}

/**
 * The card-as-contract protocol block. This is the seam that links the board to a
 * bring-your-own AI session: Vibe Kanban ships no AI, so the note itself carries
 * the context that tells any agent (a CLI like Claude Code / Codex, or a future
 * in-app copilot) that it is working a Kanban card and what to write back.
 */
export function issueAgentContract(): string {
  return [
    'This is a Vibe Kanban card. Its Markdown note is the single source of truth — do not create a parallel task tracker.',
    'When you work on it:',
    '- Move it across the board by setting `vibe-status` in the note frontmatter (backlog · todo · in-progress · review · done · cancelled).',
    '- If `vibe-description` is blank, write one short line summarising the outcome.',
    '- Attach a representative artifact (an image, log, or report) and reference it as `vibe-preview` so the card shows a white-box preview.',
    '- Keep the note body updated with progress and evidence of done.'
  ].join('\n');
}

/**
 * A copy-paste-ready brief for a bring-your-own agent. Fully deterministic so it
 * can be unit-tested and shown verbatim in the AI side panel: the human sees
 * exactly the context the agent receives.
 */
export function buildIssuePrompt(issue: IssueData): string {
  const field = (label: string, value: string): string => `- ${label}: ${value}`;
  return [
    `# ${issue.id}: ${issue.basename}`,
    '',
    issue.description || issue.excerpt || 'Open the issue note for the full brief.',
    '',
    '## Card',
    field('Status', issue.status),
    field('Priority', issue.priority),
    field('Working directory', issue.workspace || 'not set'),
    field('Agent · model · effort', `${agentLabel(issue.agent)} · ${issue.model} · ${issue.effort}`),
    field('Context notes', issue.contexts.length ? issue.contexts.join(', ') : 'none recorded'),
    '',
    '## Protocol',
    issueAgentContract(),
    '',
    `Issue note: [[${issue.basename}]]`
  ].join('\n');
}
