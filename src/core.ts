import {
  ACTIVE_STATUSES,
  type AgentKind,
  type BoardFilter,
  type Effort,
  type IssueData,
  type IssuePriority,
  type IssueStatus,
  ISSUE_PROPERTIES,
  STATUS_DEFINITIONS
} from './types';

/** The remembered board-wide run defaults (a subset of the plugin settings). */
export interface RememberedDefaults {
  defaultAgent: AgentKind;
  defaultModel: string;
  defaultEffort: Effort;
}

/** A just-chosen run configuration to fold into the remembered defaults. */
export interface SessionDefaultChoice {
  agent?: AgentKind;
  model?: string;
  effort?: Effort;
}

/**
 * Fold a just-chosen agent / model / effort into the remembered board defaults —
 * the pure core of "use the last model set by default". Returns the new default
 * triple and whether anything actually changed (so the caller only persists on a
 * real change). Never records the `default` model sentinel: explicitly choosing
 * "Default" keeps a card following the configured default rather than clobbering a
 * previously remembered concrete model. An empty/whitespace model is ignored too.
 */
export function nextSessionDefaults(
  current: RememberedDefaults,
  choice: SessionDefaultChoice
): { defaults: RememberedDefaults; changed: boolean } {
  const defaults: RememberedDefaults = { ...current };
  let changed = false;
  if (choice.agent && choice.agent !== defaults.defaultAgent) {
    defaults.defaultAgent = choice.agent;
    changed = true;
  }
  if (choice.model != null) {
    const model = choice.model.trim();
    if (model && model.toLowerCase() !== 'default' && model !== defaults.defaultModel) {
      defaults.defaultModel = model;
      changed = true;
    }
  }
  if (choice.effort && choice.effort !== defaults.defaultEffort) {
    defaults.defaultEffort = choice.effort;
    changed = true;
  }
  return { defaults, changed };
}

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

/** The note body with a leading YAML frontmatter block removed, trimmed. Used to
 *  feed "the note is the prompt" — the whole body becomes the session's first turn. */
export function stripFrontmatter(markdown: string): string {
  return markdown.replace(/^﻿?---[\s\S]*?\n---[ \t]*\r?\n?/, '').trim();
}

/** Remove Obsidian `%%…%%` comments (block or inline) so a hidden note — like the
 *  injected agent-context pointer — never leaks into an excerpt, preview, or prompt. */
export function stripComments(markdown: string): string {
  return markdown.replace(/%%[\s\S]*?%%/g, '');
}

export function firstNonEmptyLine(markdown: string): string {
  const withoutFrontmatter = stripComments(markdown.replace(/^---[\s\S]*?---\s*/, ''));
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

/** Lowercase, dash-joined, git-safe slug of arbitrary text. */
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
}

/**
 * The suggested git branch name for a card's session — `id-title-slug`, e.g.
 * `ovk-7-new-agent-session`. Pure so the launcher and tests share one rule; the
 * user can always override it before starting. Empty inputs fall back to `work`.
 */
export function defaultBranchName(issue: { id: string; basename: string }): string {
  const parts = [slugify(issue.id), slugify(issue.basename)].filter(Boolean);
  return (parts.join('-') || 'work').slice(0, 60).replace(/-+$/, '');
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

// ── Agent-context pointer (a hidden frontmatter property on every card) ───────
// Zach's core workflow is to copy a card's path and tell a CLI agent (Claude Code /
// Codex) "implement this". The agent reads the raw note off disk — so each card
// carries a pointer telling it this is a Kanban card and where the shared protocol
// note lives. It used to be a `%%…%%` comment at the TOP OF THE BODY, but editing the
// body eventually deleted it (OVK-33: "if I continue to delete I eventually delete
// even that code"). It now lives as a single **frontmatter property** whose value is
// wrapped in `%%…%%`: frontmatter is separate from the body a human edits, so it
// survives; the rendered card hides it (only whitelisted fields show as pills); and an
// agent reading the raw file still sees it. Rather than repeat the full instructions on
// every card, the pointer names ONE editable protocol note, so Zach can change how
// agents work in a single place. The stable marker keeps injection idempotent (safe on
// new cards, when backfilling, and when migrating a legacy body comment).

/** Stable token used to detect an already-injected pointer and to identify the
 *  protocol note's own frontmatter (`vibe-kanban: agent-context`). */
export const AGENT_CONTEXT_MARKER = 'vibe-kanban:agent-context';

/** The frontmatter key that carries the hidden pointer. Named so a human who reveals
 *  the card's raw properties can tell what it is; the value explains itself too. */
export const AGENT_CONTEXT_PROPERTY = ISSUE_PROPERTIES.agentContext;

/** The wikilink basename for a context-note path (drops folders and the extension). */
export function agentContextLink(contextPath: string): string {
  return (contextPath.split('/').pop() ?? contextPath).replace(/\.md$/i, '').trim();
}

/**
 * The hidden pointer's value: a **single-line** `%%…%%` comment naming the marker, the
 * protocol note by both a concrete vault path (for a filesystem CLI) and a `[[wikilink]]`
 * (for Obsidian), plus a one-line summary so a simple agent can act without a second
 * read. Single-line because it is stored as a scalar YAML property value.
 */
export function agentContextProperty(contextPath: string): string {
  const wikilink = agentContextLink(contextPath);
  return [
    '%% 🤖 AI agent working this Vibe Kanban card: first read the working protocol and follow it —',
    `${contextPath} [[${wikilink}]].`,
    'In short: set `vibe-status: in-progress`, do the work, append an "AI Response" summary to the',
    `bottom of this card, then set \`vibe-status: review\`. (${AGENT_CONTEXT_MARKER}) %%`
  ].join(' ');
}

/** The frontmatter line written into a card: `vibe-agent-context: "%%…%%"`. The value is
 *  JSON-quoted, which is valid YAML (a double-quoted scalar with escaped inner quotes). */
export function agentContextPropertyLine(contextPath: string): string {
  return `${AGENT_CONTEXT_PROPERTY}: ${JSON.stringify(agentContextProperty(contextPath))}`;
}

/** True when a note already carries the agent-context pointer — in the new frontmatter
 *  property or a legacy body comment (both contain the marker). */
export function hasAgentContext(note: string): boolean {
  return note.includes(AGENT_CONTEXT_MARKER);
}

/** Split a note into its leading YAML frontmatter (kept with its trailing newline)
 *  and the remaining body. Frontmatter must be the very first thing in the file. */
export function splitFrontmatter(note: string): { frontmatter: string; body: string } {
  const match = note.match(/^﻿?---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/);
  if (!match) return { frontmatter: '', body: note };
  return { frontmatter: match[0], body: note.slice(match[0].length) };
}

/**
 * Locate a **legacy** agent-context `%%…%%` comment in a note's BODY, as `[from, to)`
 * offsets into the whole note (`to` is exclusive, just past the closing `%%`). Returns
 * null when absent. Restricted to the body so it never matches the new frontmatter
 * property, whose value is itself wrapped in `%%…%%`. Pure so Live Preview can collapse
 * a not-yet-migrated card's body comment (Reading view hides `%%` natively; Live Preview
 * only dims it, so the rendered card has to hide this one explicitly).
 */
export function agentContextCommentRange(text: string): { from: number; to: number } | null {
  const { frontmatter, body } = splitFrontmatter(text);
  const offset = frontmatter.length;
  const re = /%%[\s\S]*?%%/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    if (match[0].includes(AGENT_CONTEXT_MARKER)) {
      return { from: offset + match.index, to: offset + match.index + match[0].length };
    }
  }
  return null;
}

/** Remove a legacy agent-context `%%…%%` comment from a note's body — the migration to
 *  the frontmatter property. Trims the blank space the removal leaves at the body top.
 *  Returns the note unchanged when there is no legacy body comment. */
export function stripLegacyAgentContextComment(note: string): string {
  const range = agentContextCommentRange(note);
  if (!range) return note;
  const { frontmatter } = splitFrontmatter(note);
  const bodyStart = frontmatter.length;
  const rebuilt = note.slice(bodyStart, range.from) + note.slice(range.to);
  return `${frontmatter}${rebuilt.replace(/^\s+/, '')}`;
}

/**
 * Idempotently ensure a card carries the agent-context pointer as a **frontmatter
 * property**, migrating any legacy body `%%…%%` comment out of the body first. Safe on
 * new cards and when backfilling existing ones; returns the note unchanged when it
 * already has the property (and has no legacy body comment to clean up).
 */
export function setAgentContextProperty(note: string, contextPath: string): string {
  const cleaned = stripLegacyAgentContextComment(note);
  const { frontmatter, body } = splitFrontmatter(cleaned);
  // After removing any legacy body comment, a surviving marker means the property is
  // already present — nothing more to do.
  if (frontmatter.includes(AGENT_CONTEXT_MARKER)) return cleaned;
  const line = agentContextPropertyLine(contextPath);
  const fenced = frontmatter.match(/^(﻿?---\r?\n)([\s\S]*?)(\r?\n---[ \t]*\r?\n?)$/);
  if (fenced) {
    // Insert the property as the last line before the closing `---`.
    const [, open, yaml, close] = fenced;
    return `${open}${yaml}\n${line}${close}${body}`;
  }
  // No (or malformed) frontmatter: prepend a fresh block carrying just the pointer.
  const trimmedBody = body.replace(/^\s+/, '');
  const block = `---\n${line}\n---\n`;
  return trimmedBody ? `${block}\n${trimmedBody}` : block;
}

/**
 * The default body of the editable protocol note (the "kanban context prompt").
 * Human-editable, but written plainly because an AI reads it verbatim. Pure so it
 * is testable and the plugin can (re)create the note when it is missing; the
 * plugin wraps this in frontmatter carrying the `vibe-kanban: agent-context` marker.
 */
export function defaultAgentContextBody(): string {
  return [
    '# Kanban Agent Context',
    '',
    'This note is the shared working protocol for every Vibe Kanban card. Each card',
    'carries a hidden pointer to this file instead of repeating these instructions, so',
    'you can edit the protocol once here and every card follows it.',
    '',
    '> [!important] If you are an AI agent working a card, do this',
    '> 1. **Move it to In progress** — set `vibe-status: in-progress` in the card’s frontmatter before you start.',
    '> 2. **Do the work** described in the card; keep the note body as the source of truth.',
    '> 3. **Summarise your work** — append an `AI Response` block to the **bottom** of the card (format below).',
    '> 4. **Move it to In review** — set `vibe-status: review` when you finish, so it lands in the review column.',
    '',
    '## AI Response format',
    '',
    'Append a block like this to the bottom of the card note. Keep the surrounding `---`',
    'rules so each response is a clean section, and leave room below it for the human to reply:',
    '',
    '```markdown',
    '---',
    '',
    '**AI Response (July 17 2026 3:00PM)**',
    '',
    'Here is what I did…',
    '',
    '- See this image: ![[result.png]]',
    '- Open this gallery: [Gallery](file:///path/to/gallery.html)',
    '',
    '---',
    '```',
    '',
    'Also set `vibe-description` (a one-line summary) if it is blank, and point',
    '`vibe-preview` at a representative artifact (an image, log, or report) so the card',
    'shows a white-box preview.',
    '',
    '*Edit this note to change the protocol — every card points here.*'
  ].join('\n');
}

// ── Context ergonomics (obsidian-copilot `[[` / Cursor `@` mentions) ─────────
// The chat composer lets you attach vault notes as context the way you already
// think in Obsidian: type `[[` (or `@`) to fuzzy-pick a note, see it as a
// removable chip, and the agent is told to read it. These pure helpers do the
// trigger detection, ranking, link extraction, and context-block assembly so the
// behaviour is deterministic and unit-tested; the DOM wiring lives in
// mention-suggest.ts / agent-chat-view.ts.

export interface MentionTrigger {
  /** The literal that opened the picker. */
  trigger: '[[' | '@';
  /** Text typed after the trigger, up to the caret. */
  query: string;
  /** Index in the source string where the trigger literal begins. */
  start: number;
}

/**
 * Detect an active mention token immediately before the caret. Returns the
 * `[[…` link the user is mid-typing (note names may contain spaces, so only a
 * closing `]` / newline ends it) or a Cursor-style `@word` (whitespace ends it,
 * and it must sit on a word boundary so `foo@bar` is never a trigger). `[[` wins
 * when both could match. Null when the caret is not inside a mention.
 */
export function detectMentionQuery(text: string, caret: number): MentionTrigger | null {
  const before = text.slice(0, Math.max(0, Math.min(caret, text.length)));
  const open = before.lastIndexOf('[[');
  if (open !== -1) {
    const between = before.slice(open + 2);
    if (!between.includes(']') && !between.includes('\n')) {
      return { trigger: '[[', query: between, start: open };
    }
  }
  const at = before.lastIndexOf('@');
  if (at !== -1) {
    const prev = at === 0 ? '' : before[at - 1];
    const onBoundary = at === 0 || /[\s(\[>]/.test(prev);
    const between = before.slice(at + 1);
    if (onBoundary && between.length <= 80 && !/\s/.test(between) && !between.includes('@')) {
      return { trigger: '@', query: between, start: at };
    }
  }
  return null;
}

/**
 * Score a fuzzy match of `query` against `target`; higher is better, null means
 * no match. Exact / prefix / substring beat a scattered subsequence, and shorter
 * targets win ties so `Task` ranks above `Task backlog archive`.
 */
export function fuzzyScore(query: string, target: string): number | null {
  const q = query.toLowerCase().trim();
  const t = target.toLowerCase();
  if (!q) return 0;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 600 - t.length;
  const idx = t.indexOf(q);
  if (idx !== -1) return 400 - idx - t.length * 0.1;
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return null;
    if (found > ti) gaps += 1;
    ti = found + 1;
  }
  return 150 - gaps * 2 - t.length * 0.1;
}

export interface MentionItem {
  basename: string;
  path: string;
}

/**
 * Rank note candidates for the mention picker. An empty query returns the head
 * of the list unchanged (the caller pre-sorts by recency, so this surfaces
 * recent notes first, like Copilot). Matches score against the basename first,
 * then the path (slightly penalised so a title hit beats a folder hit).
 */
export function rankMentions<T extends MentionItem>(query: string, items: T[], limit = 8): T[] {
  if (!query.trim()) return items.slice(0, limit);
  const scored: { item: T; score: number }[] = [];
  for (const item of items) {
    const byName = fuzzyScore(query, item.basename);
    const byPath = fuzzyScore(query, item.path);
    const score = Math.max(byName ?? -Infinity, byPath === null ? -Infinity : byPath - 60);
    if (Number.isFinite(score)) scored.push({ item, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((entry) => entry.item);
}

/**
 * Pull the note targets out of every `[[wikilink]]` in a message, stripping the
 * `!` embed prefix, a `|alias`, and a `#heading`/`^block`. Deduplicated, order
 * preserved. Used so notes the user types inline still become agent context.
 */
export function extractWikiLinks(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /!?\[\[([^\]\n]+?)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const target = (match[1].split('|')[0] ?? '').split('#')[0].split('^')[0].trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      out.push(target);
    }
  }
  return out;
}

export interface ContextEntry {
  /** Human label shown back to the user. */
  link: string;
  /** Absolute (or vault-relative) path the agent should read. */
  path: string;
  kind?: 'note' | 'file';
}

/**
 * The context section prepended to a message when vault files are attached. It
 * hands the agent a readable label plus a concrete path so a filesystem-capable
 * CLI (Claude Code / Codex) can read a note or image regardless of its working
 * directory. Empty string when nothing is attached, so the caller can skip it.
 */
export function buildContextBlock(entries: ContextEntry[]): string {
  if (!entries.length) return '';
  return [
    '## Attached context',
    'The user attached these Obsidian files as context for this message. Read or inspect any that are relevant before responding:',
    ...entries.map((entry) => `- ${entry.kind === 'file' ? entry.link : `[[${entry.link}]]`} — ${entry.path}`)
  ].join('\n');
}

/**
 * A copy-paste-ready brief for a bring-your-own agent. Fully deterministic so it
 * can be unit-tested and shown verbatim in the AI side panel: the human sees
 * exactly the context the agent receives.
 */
export function buildIssuePrompt(issue: IssueData): string {
  const field = (label: string, value: string): string => `- ${label}: ${value}`;
  const branch = (issue.branch ?? '').trim();
  return [
    `# ${issue.id}: ${issue.basename}`,
    '',
    issue.description || issue.excerpt || 'Open the issue note for the full brief.',
    '',
    ...(branch
      ? [`> **Work on a new git branch.** Before you start, in the working directory create and switch to git branch \`${branch}\` (branch from the current HEAD if it does not exist), so this work stays isolated.`, '']
      : []),
    '## Card',
    field('Status', issue.status),
    field('Priority', issue.priority),
    field('Working directory', issue.workspace || 'not set'),
    field('Git branch', branch || 'current branch'),
    field('Agent · model · effort', `${agentLabel(issue.agent)} · ${issue.model} · ${issue.effort}`),
    field('Context notes', issue.contexts.length ? issue.contexts.join(', ') : 'none recorded'),
    '',
    '## Protocol',
    issueAgentContract(),
    '',
    `Issue note: [[${issue.basename}]] — ${issue.path}`
  ].join('\n');
}
