/**
 * Pure, file-first issue relationship and action planning.
 *
 * This module deliberately has no Obsidian imports. It turns Markdown
 * frontmatter into normalized graph data and returns declarative mutations for
 * the UI/store adapter to apply with `processFrontMatter`. Destructive actions
 * are descriptors only: the adapter must confirm and use Obsidian's
 * `FileManager.trashFile`, never `Vault.delete`.
 */

export const ISSUE_RELATION_PROPERTIES = {
  marker: 'vibe-kanban',
  id: 'vibe-id',
  status: 'vibe-status',
  order: 'vibe-order',
  parent: 'vibe-parent',
  blockedBy: 'vibe-blocked-by',
  blocks: 'vibe-blocks',
  related: 'vibe-related',
  duplicateOf: 'vibe-duplicate-of',
  duplicatedBy: 'vibe-duplicated-by',
  blocked: 'vibe-blocked',
  blockedCount: 'vibe-blocked-count',
  archived: 'vibe-archived',
  workspace: 'vibe-workspace',
  branch: 'vibe-branch',
  session: 'vibe-session',
  sessions: 'vibe-sessions',
  pullRequests: 'vibe-pull-requests',
  pullRequestUrl: 'vibe-pr-url',
  pullRequestNumber: 'vibe-pr-number',
  pullRequestStatus: 'vibe-pr-status',
  created: 'date created',
  modified: 'date modified'
} as const;

export type IssueRelationshipKind = 'blocked-by' | 'blocks' | 'related' | 'duplicate';
export type RelationshipDisplayKind = IssueRelationshipKind | 'duplicated-by';

export interface MarkdownIssueRecord {
  /** Vault-relative Markdown path. */
  path: string;
  basename?: string;
  frontmatter: Record<string, unknown>;
  /** Optional note body, used by duplicate-card plans. */
  body?: string;
}

export interface IssueReference {
  raw: string;
  /** A YAML-safe Obsidian wikilink value. Resolved references use a full path. */
  link: string;
  targetKey: string | null;
  targetPath: string | null;
  resolved: boolean;
  ambiguous: boolean;
}

export interface NormalizedRelationshipSet {
  blockedBy: IssueReference[];
  blocks: IssueReference[];
  related: IssueReference[];
  duplicateOf: IssueReference[];
  duplicatedBy: IssueReference[];
}

export interface NormalizedIssueNode {
  /** Case-folded vault path without `.md`; stable only within this graph. */
  key: string;
  path: string;
  basename: string;
  id: string;
  status: string;
  order: number;
  parent: IssueReference | null;
  relationships: NormalizedRelationshipSet;
  frontmatter: Record<string, unknown>;
  body: string;
}

export type RelationProblemCode =
  | 'duplicate-path'
  | 'duplicate-id'
  | 'ambiguous-reference'
  | 'unresolved-reference'
  | 'self-link'
  | 'parent-cycle'
  | 'blocking-cycle';

export interface RelationProblem {
  code: RelationProblemCode;
  message: string;
  sourcePath?: string;
  property?: string;
  rawReference?: string;
  paths?: string[];
}

export interface IssueRelationGraph {
  nodes: NormalizedIssueNode[];
  byKey: Map<string, NormalizedIssueNode>;
  byId: Map<string, NormalizedIssueNode>;
  byBasename: Map<string, NormalizedIssueNode[]>;
  /** Parent key -> direct child keys. */
  childrenByParent: Map<string, string[]>;
  problems: RelationProblem[];
}

export interface MetadataPatch {
  path: string;
  set: Record<string, unknown>;
  remove?: string[];
}

export interface OperationError {
  code: 'not-found' | 'self-link' | 'cycle' | 'invalid-input';
  message: string;
  paths?: string[];
}

export type OperationResult<T> =
  | { ok: true; plan: T }
  | { ok: false; errors: OperationError[] };

interface ReferenceLookup {
  node: NormalizedIssueNode | null;
  ambiguous: boolean;
}

const RELATION_LIST_PROPERTIES = [
  ISSUE_RELATION_PROPERTIES.blockedBy,
  ISSUE_RELATION_PROPERTIES.blocks,
  ISSUE_RELATION_PROPERTIES.related,
  ISSUE_RELATION_PROPERTIES.duplicateOf,
  ISSUE_RELATION_PROPERTIES.duplicatedBy
] as const;

const TERMINAL_BLOCKER_STATUSES = new Set(['done', 'cancelled']);

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value.trim() : fallback;
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => text(item)).filter(Boolean);
  const single = text(value);
  return single ? [single] : [];
}

function record(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function cloneValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item)) as T;
  if (value != null && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) copy[key] = cloneValue(item);
    return copy as T;
  }
  return value;
}

function normalizeVaultPath(value: string): string {
  const segments: string[] = [];
  for (const segment of value.replaceAll('\\', '/').replace(/^\/+/, '').split('/')) {
    const trimmed = segment.trim();
    if (!trimmed || trimmed === '.') continue;
    if (trimmed === '..') segments.pop();
    else segments.push(trimmed);
  }
  return segments.join('/');
}

/** Extract the linkpath from an Obsidian wikilink, embed, or plain path/id. */
export function issueLinkTarget(value: string): string {
  let target = value.trim();
  if (target.startsWith('![[') && target.endsWith(']]')) target = target.slice(3, -2);
  else if (target.startsWith('[[') && target.endsWith(']]')) target = target.slice(2, -2);
  const alias = target.indexOf('|');
  if (alias >= 0) target = target.slice(0, alias);
  const subpath = target.search(/[#^]/);
  if (subpath >= 0) target = target.slice(0, subpath);
  return normalizeVaultPath(target.replace(/\.md$/i, '').trim());
}

function issueKey(value: string): string {
  return issueLinkTarget(value).toLocaleLowerCase();
}

function basenameFromPath(path: string): string {
  const name = normalizeVaultPath(path).split('/').pop() ?? '';
  return name.replace(/\.md$/i, '');
}

/** Store a full vault path as an Obsidian wikilink-compatible YAML value. */
export function wikilinkForPath(path: string): string {
  const target = issueLinkTarget(path);
  return target ? `[[${target}]]` : '';
}

function lookupReference(graph: IssueRelationGraph, value: string): ReferenceLookup {
  const target = issueLinkTarget(value);
  if (!target) return { node: null, ambiguous: false };
  const exact = graph.byKey.get(target.toLocaleLowerCase());
  if (exact) return { node: exact, ambiguous: false };
  const byId = graph.byId.get(target.toLocaleLowerCase());
  if (byId) return { node: byId, ambiguous: false };
  const candidates = graph.byBasename.get(basenameFromPath(target).toLocaleLowerCase()) ?? [];
  return candidates.length === 1
    ? { node: candidates[0], ambiguous: false }
    : { node: null, ambiguous: candidates.length > 1 };
}

/** Resolve a path, wikilink, basename, or `vibe-id` to one graph node. */
export function resolveIssue(graph: IssueRelationGraph, value: string | NormalizedIssueNode): NormalizedIssueNode | null {
  if (typeof value !== 'string') return graph.byKey.get(value.key) ?? null;
  return lookupReference(graph, value).node;
}

function makeReference(graph: IssueRelationGraph, raw: string): IssueReference {
  const resolved = lookupReference(graph, raw);
  return {
    raw,
    link: resolved.node ? wikilinkForPath(resolved.node.path) : wikilinkForPath(issueLinkTarget(raw)),
    targetKey: resolved.node?.key ?? null,
    targetPath: resolved.node?.path ?? null,
    resolved: !!resolved.node,
    ambiguous: resolved.ambiguous
  };
}

function referenceIdentity(reference: IssueReference): string {
  return reference.targetKey ?? `raw:${issueKey(reference.raw)}`;
}

function pushReference(values: IssueReference[], reference: IssueReference): void {
  const identity = referenceIdentity(reference);
  if (!values.some((candidate) => referenceIdentity(candidate) === identity)) values.push(reference);
}

function emptyRelationships(): NormalizedRelationshipSet {
  return { blockedBy: [], blocks: [], related: [], duplicateOf: [], duplicatedBy: [] };
}

function relationProblem(
  problems: RelationProblem[],
  reference: IssueReference,
  source: NormalizedIssueNode,
  property: string
): boolean {
  if (reference.targetKey === source.key) {
    problems.push({
      code: 'self-link',
      message: `${source.basename} cannot link to itself through ${property}.`,
      sourcePath: source.path,
      property,
      rawReference: reference.raw
    });
    return true;
  }
  if (!reference.resolved) {
    problems.push({
      code: reference.ambiguous ? 'ambiguous-reference' : 'unresolved-reference',
      message: reference.ambiguous
        ? `${property} on ${source.basename} matches more than one note.`
        : `${property} on ${source.basename} does not resolve to an issue note.`,
      sourcePath: source.path,
      property,
      rawReference: reference.raw
    });
  }
  return false;
}

function canonicalCycle(keys: string[]): string {
  const ring = keys.slice(0, -1);
  if (!ring.length) return '';
  const rotations = ring.map((_, index) => [...ring.slice(index), ...ring.slice(0, index)].join('>'));
  rotations.sort();
  return rotations[0];
}

function directedCycles(nodes: NormalizedIssueNode[], adjacency: (node: NormalizedIssueNode) => string[]): string[][] {
  const byKey = new Map(nodes.map((node) => [node.key, node]));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const emitted = new Set<string>();
  const cycles: string[][] = [];

  const visit = (key: string): void => {
    state.set(key, 1);
    stack.push(key);
    const node = byKey.get(key);
    for (const next of node ? adjacency(node) : []) {
      if (!byKey.has(next)) continue;
      const nextState = state.get(next) ?? 0;
      if (nextState === 0) visit(next);
      else if (nextState === 1) {
        const start = stack.lastIndexOf(next);
        const cycle = [...stack.slice(start), next];
        const signature = canonicalCycle(cycle);
        if (!emitted.has(signature)) {
          emitted.add(signature);
          cycles.push(cycle);
        }
      }
    }
    stack.pop();
    state.set(key, 2);
  };

  for (const node of nodes) if ((state.get(node.key) ?? 0) === 0) visit(node.key);
  return cycles;
}

/** Build a normalized parent/child and typed-relationship graph from note metadata. */
export function buildIssueRelationGraph(records: MarkdownIssueRecord[]): IssueRelationGraph {
  const graph: IssueRelationGraph = {
    nodes: [],
    byKey: new Map(),
    byId: new Map(),
    byBasename: new Map(),
    childrenByParent: new Map(),
    problems: []
  };

  for (const input of records) {
    const path = normalizeVaultPath(input.path);
    if (!path) continue;
    const key = issueKey(path);
    const basename = input.basename?.trim() || basenameFromPath(path);
    const id = text(input.frontmatter[ISSUE_RELATION_PROPERTIES.id], basename);
    const rawOrder = Number(input.frontmatter[ISSUE_RELATION_PROPERTIES.order]);
    const node: NormalizedIssueNode = {
      key,
      path,
      basename,
      id,
      status: text(input.frontmatter[ISSUE_RELATION_PROPERTIES.status], 'todo').toLocaleLowerCase(),
      order: Number.isFinite(rawOrder) ? rawOrder : 0,
      parent: null,
      relationships: emptyRelationships(),
      frontmatter: cloneValue(input.frontmatter),
      body: input.body ?? ''
    };
    graph.nodes.push(node);
    if (graph.byKey.has(key)) {
      graph.problems.push({ code: 'duplicate-path', message: `Duplicate issue path: ${path}`, paths: [path] });
    } else graph.byKey.set(key, node);

    const idKey = id.toLocaleLowerCase();
    if (idKey) {
      const duplicate = graph.byId.get(idKey);
      if (duplicate) {
        graph.problems.push({
          code: 'duplicate-id',
          message: `Duplicate vibe-id ${id}.`,
          paths: [duplicate.path, path]
        });
      } else graph.byId.set(idKey, node);
    }
    const basenameKey = basename.toLocaleLowerCase();
    graph.byBasename.set(basenameKey, [...(graph.byBasename.get(basenameKey) ?? []), node]);
  }

  const addRelation = (
    source: NormalizedIssueNode,
    property: string,
    sourceList: keyof NormalizedRelationshipSet,
    inverseList: keyof NormalizedRelationshipSet
  ): void => {
    for (const raw of list(source.frontmatter[property])) {
      const reference = makeReference(graph, raw);
      const invalid = relationProblem(graph.problems, reference, source, property);
      if (!invalid) pushReference(source.relationships[sourceList], reference);
      if (!invalid && reference.resolved) {
        const target = graph.byKey.get(reference.targetKey!);
        if (target) pushReference(target.relationships[inverseList], makeReference(graph, source.path));
      }
    }
  };

  for (const node of graph.nodes) {
    const rawParent = text(node.frontmatter[ISSUE_RELATION_PROPERTIES.parent]);
    if (rawParent) {
      const parent = makeReference(graph, rawParent);
      if (!relationProblem(graph.problems, parent, node, ISSUE_RELATION_PROPERTIES.parent)) node.parent = parent;
    }
    addRelation(node, ISSUE_RELATION_PROPERTIES.blockedBy, 'blockedBy', 'blocks');
    addRelation(node, ISSUE_RELATION_PROPERTIES.blocks, 'blocks', 'blockedBy');
    addRelation(node, ISSUE_RELATION_PROPERTIES.related, 'related', 'related');
    addRelation(node, ISSUE_RELATION_PROPERTIES.duplicateOf, 'duplicateOf', 'duplicatedBy');
    addRelation(node, ISSUE_RELATION_PROPERTIES.duplicatedBy, 'duplicatedBy', 'duplicateOf');
  }

  for (const node of graph.nodes) {
    if (!node.parent?.targetKey) continue;
    const children = graph.childrenByParent.get(node.parent.targetKey) ?? [];
    if (!children.includes(node.key)) children.push(node.key);
    graph.childrenByParent.set(node.parent.targetKey, children);
  }

  const cycles = directedCycles(graph.nodes, (node) => node.parent?.targetKey ? [node.parent.targetKey] : []);
  for (const cycle of cycles) {
    const paths = cycle.map((key) => graph.byKey.get(key)?.path ?? key);
    graph.problems.push({ code: 'parent-cycle', message: `Parent cycle: ${paths.join(' -> ')}`, paths });
  }
  const blockingCycles = directedCycles(
    graph.nodes,
    (node) => node.relationships.blocks.flatMap((reference) => reference.targetKey ? [reference.targetKey] : [])
  );
  for (const cycle of blockingCycles) {
    const paths = cycle.map((key) => graph.byKey.get(key)?.path ?? key);
    graph.problems.push({ code: 'blocking-cycle', message: `Blocking cycle: ${paths.join(' -> ')}`, paths });
  }
  return graph;
}

function issueComparator(left: NormalizedIssueNode, right: NormalizedIssueNode): number {
  return left.order - right.order || left.basename.localeCompare(right.basename) || left.path.localeCompare(right.path);
}

/** List direct children by default, or every descendant in breadth-first order. */
export function listChildren(
  graph: IssueRelationGraph,
  parent: string | NormalizedIssueNode,
  options: { recursive?: boolean } = {}
): NormalizedIssueNode[] {
  const root = resolveIssue(graph, parent);
  if (!root) return [];
  const result: NormalizedIssueNode[] = [];
  const visited = new Set([root.key]);
  let frontier = [root.key];
  do {
    const next: string[] = [];
    for (const parentKey of frontier) {
      const children = (graph.childrenByParent.get(parentKey) ?? [])
        .flatMap((key) => graph.byKey.get(key) ?? [])
        .filter((node) => !visited.has(node.key))
        .sort(issueComparator);
      for (const child of children) {
        visited.add(child.key);
        result.push(child);
        next.push(child.key);
      }
    }
    frontier = next;
  } while (options.recursive && frontier.length);
  return result;
}

export interface ChildProgress {
  parent: NormalizedIssueNode | null;
  children: NormalizedIssueNode[];
  total: number;
  completed: number;
  cancelled: number;
  terminal: number;
  remaining: number;
  /** Successful completion only (`done / total`), not cancelled work. */
  completionPercent: number;
  /** All settled work (`(done + cancelled) / total`). */
  resolutionPercent: number;
}

/** Summarize direct child progress without conflating cancellation with success. */
export function getChildProgress(graph: IssueRelationGraph, parent: string | NormalizedIssueNode): ChildProgress {
  const parentNode = resolveIssue(graph, parent);
  const children = parentNode ? listChildren(graph, parentNode) : [];
  const completed = children.filter((child) => child.status === 'done').length;
  const cancelled = children.filter((child) => child.status === 'cancelled').length;
  const terminal = completed + cancelled;
  const total = children.length;
  return {
    parent: parentNode,
    children,
    total,
    completed,
    cancelled,
    terminal,
    remaining: total - terminal,
    completionPercent: total ? Math.round(completed / total * 100) : 0,
    resolutionPercent: total ? Math.round(terminal / total * 100) : 0
  };
}

function pathExists(graph: IssueRelationGraph, from: string, target: string, edges: (node: NormalizedIssueNode) => string[]): boolean {
  const queue = [from];
  const visited = new Set<string>();
  while (queue.length) {
    const key = queue.shift()!;
    if (key === target) return true;
    if (visited.has(key)) continue;
    visited.add(key);
    const node = graph.byKey.get(key);
    if (node) queue.push(...edges(node));
  }
  return false;
}

export interface LinkChildPlan {
  parent: NormalizedIssueNode;
  child: NormalizedIssueNode;
  previousParent: NormalizedIssueNode | null;
  changed: boolean;
  patches: MetadataPatch[];
}

/** Plan reparenting an existing card; rejects self-links and ancestor cycles. */
export function planLinkExistingChild(
  graph: IssueRelationGraph,
  parent: string | NormalizedIssueNode,
  child: string | NormalizedIssueNode
): OperationResult<LinkChildPlan> {
  const parentNode = resolveIssue(graph, parent);
  const childNode = resolveIssue(graph, child);
  const errors: OperationError[] = [];
  if (!parentNode) errors.push({ code: 'not-found', message: 'Parent issue was not found.' });
  if (!childNode) errors.push({ code: 'not-found', message: 'Child issue was not found.' });
  if (errors.length || !parentNode || !childNode) return { ok: false, errors };
  if (parentNode.key === childNode.key) {
    return { ok: false, errors: [{ code: 'self-link', message: 'An issue cannot be its own child.', paths: [childNode.path] }] };
  }
  if (pathExists(graph, parentNode.key, childNode.key, (node) => node.parent?.targetKey ? [node.parent.targetKey] : [])) {
    return {
      ok: false,
      errors: [{
        code: 'cycle',
        message: `Linking ${childNode.basename} under ${parentNode.basename} would create a parent cycle.`,
        paths: [childNode.path, parentNode.path]
      }]
    };
  }
  const previousParent = childNode.parent?.targetKey ? graph.byKey.get(childNode.parent.targetKey) ?? null : null;
  const changed = childNode.parent?.targetKey !== parentNode.key;
  return {
    ok: true,
    plan: {
      parent: parentNode,
      child: childNode,
      previousParent,
      changed,
      patches: changed ? [{
        path: childNode.path,
        set: { [ISSUE_RELATION_PROPERTIES.parent]: wikilinkForPath(parentNode.path) }
      }] : []
    }
  };
}

function storedReferenceMatches(graph: IssueRelationGraph, raw: string, target: NormalizedIssueNode): boolean {
  const resolved = lookupReference(graph, raw).node;
  return resolved?.key === target.key || (!resolved && issueKey(raw) === target.key);
}

function appendStoredReference(
  graph: IssueRelationGraph,
  value: unknown,
  target: NormalizedIssueNode
): { values: string[]; changed: boolean } {
  const values = list(value);
  if (values.some((raw) => storedReferenceMatches(graph, raw, target))) return { values, changed: false };
  return { values: [...values, wikilinkForPath(target.path)], changed: true };
}

function relationList(node: NormalizedIssueNode, kind: IssueRelationshipKind): IssueReference[] {
  if (kind === 'blocked-by') return node.relationships.blockedBy;
  if (kind === 'blocks') return node.relationships.blocks;
  if (kind === 'related') return node.relationships.related;
  return node.relationships.duplicateOf;
}

function blockingEdge(kind: IssueRelationshipKind, source: NormalizedIssueNode, target: NormalizedIssueNode): [string, string] | null {
  if (kind === 'blocks') return [source.key, target.key];
  if (kind === 'blocked-by') return [target.key, source.key];
  return null;
}

export interface RelationshipLinkPlan {
  source: NormalizedIssueNode;
  target: NormalizedIssueNode;
  kind: IssueRelationshipKind;
  changed: boolean;
  patches: MetadataPatch[];
}

/**
 * Plan a two-sided typed relationship using full-path wikilinks. The source
 * semantics match the action label: `A blocks B`, `A is blocked by B`, `A is
 * related to B`, or `A is a duplicate of B`.
 */
export function planRelationshipLink(
  graph: IssueRelationGraph,
  source: string | NormalizedIssueNode,
  kind: IssueRelationshipKind,
  target: string | NormalizedIssueNode
): OperationResult<RelationshipLinkPlan> {
  const sourceNode = resolveIssue(graph, source);
  const targetNode = resolveIssue(graph, target);
  const errors: OperationError[] = [];
  if (!sourceNode) errors.push({ code: 'not-found', message: 'Source issue was not found.' });
  if (!targetNode) errors.push({ code: 'not-found', message: 'Related issue was not found.' });
  if (errors.length || !sourceNode || !targetNode) return { ok: false, errors };
  if (sourceNode.key === targetNode.key) {
    return { ok: false, errors: [{ code: 'self-link', message: 'An issue cannot relate to itself.', paths: [sourceNode.path] }] };
  }

  const alreadyExists = relationList(sourceNode, kind).some((reference) => reference.targetKey === targetNode.key);
  const edge = blockingEdge(kind, sourceNode, targetNode);
  if (!alreadyExists && edge && pathExists(
    graph,
    edge[1],
    edge[0],
    (node) => node.relationships.blocks.flatMap((reference) => reference.targetKey ? [reference.targetKey] : [])
  )) {
    return {
      ok: false,
      errors: [{
        code: 'cycle',
        message: `The blocking relationship between ${sourceNode.basename} and ${targetNode.basename} would create a cycle.`,
        paths: [sourceNode.path, targetNode.path]
      }]
    };
  }

  let sourceProperty: string;
  let targetProperty: string;
  if (kind === 'blocked-by') {
    sourceProperty = ISSUE_RELATION_PROPERTIES.blockedBy;
    targetProperty = ISSUE_RELATION_PROPERTIES.blocks;
  } else if (kind === 'blocks') {
    sourceProperty = ISSUE_RELATION_PROPERTIES.blocks;
    targetProperty = ISSUE_RELATION_PROPERTIES.blockedBy;
  } else if (kind === 'related') {
    sourceProperty = targetProperty = ISSUE_RELATION_PROPERTIES.related;
  } else {
    sourceProperty = ISSUE_RELATION_PROPERTIES.duplicateOf;
    targetProperty = ISSUE_RELATION_PROPERTIES.duplicatedBy;
  }

  const sourceValue = appendStoredReference(graph, sourceNode.frontmatter[sourceProperty], targetNode);
  const targetValue = appendStoredReference(graph, targetNode.frontmatter[targetProperty], sourceNode);
  const patches: MetadataPatch[] = [];
  if (sourceValue.changed) patches.push({ path: sourceNode.path, set: { [sourceProperty]: sourceValue.values } });
  if (targetValue.changed) patches.push({ path: targetNode.path, set: { [targetProperty]: targetValue.values } });
  return {
    ok: true,
    plan: { source: sourceNode, target: targetNode, kind, changed: patches.length > 0, patches }
  };
}

export interface BlockedState {
  issue: NormalizedIssueNode | null;
  blocked: boolean;
  activeBlockers: NormalizedIssueNode[];
  resolvedBlockers: NormalizedIssueNode[];
  unknownBlockers: IssueReference[];
  blockerCount: number;
  basePatch: Record<string, boolean | number>;
}

/** Compute the persisted booleans/counts that an Obsidian Base can filter. */
export function computeBlockedState(
  graph: IssueRelationGraph,
  issue: string | NormalizedIssueNode
): BlockedState {
  const node = resolveIssue(graph, issue);
  const activeBlockers: NormalizedIssueNode[] = [];
  const resolvedBlockers: NormalizedIssueNode[] = [];
  const unknownBlockers: IssueReference[] = [];
  for (const reference of node?.relationships.blockedBy ?? []) {
    const blocker = reference.targetKey ? graph.byKey.get(reference.targetKey) : null;
    if (!blocker) unknownBlockers.push(reference);
    else if (TERMINAL_BLOCKER_STATUSES.has(blocker.status)) resolvedBlockers.push(blocker);
    else activeBlockers.push(blocker);
  }
  const blockerCount = activeBlockers.length + unknownBlockers.length;
  const blocked = blockerCount > 0;
  return {
    issue: node,
    blocked,
    activeBlockers,
    resolvedBlockers,
    unknownBlockers,
    blockerCount,
    basePatch: {
      [ISSUE_RELATION_PROPERTIES.blocked]: blocked,
      [ISSUE_RELATION_PROPERTIES.blockedCount]: blockerCount
    }
  };
}

/** Build one frontmatter patch per card so Bases never need to traverse the graph. */
export function projectBaseBlockedState(graph: IssueRelationGraph): MetadataPatch[] {
  return graph.nodes.map((node) => ({ path: node.path, set: computeBlockedState(graph, node).basePatch }));
}

export type DuplicateSessionPolicy = 'reset' | 'copy';
export type DuplicateRelationshipPolicy = 'reset' | 'copy';
export type DuplicateParentPolicy = 'copy' | 'reset';

export interface DuplicateCardOptions {
  newId: string;
  targetPath: string;
  newOrder: number;
  now: string;
  sessionPolicy?: DuplicateSessionPolicy;
  relationshipPolicy?: DuplicateRelationshipPolicy;
  parentPolicy?: DuplicateParentPolicy;
  branchPolicy?: 'reset' | 'copy';
  pullRequestPolicy?: 'reset' | 'copy';
}

export interface DuplicateCardPlan {
  action: 'create';
  sourcePath: string;
  targetPath: string;
  frontmatter: Record<string, unknown>;
  body: string;
  policies: Required<Pick<
    DuplicateCardOptions,
    'sessionPolicy' | 'relationshipPolicy' | 'parentPolicy' | 'branchPolicy' | 'pullRequestPolicy'
  >>;
  preservedProperties: string[];
  resetProperties: string[];
}

const PR_PROPERTIES = [
  ISSUE_RELATION_PROPERTIES.pullRequests,
  'vibe-prs',
  'vibe-pr',
  ISSUE_RELATION_PROPERTIES.pullRequestUrl,
  ISSUE_RELATION_PROPERTIES.pullRequestNumber,
  ISSUE_RELATION_PROPERTIES.pullRequestStatus,
  'vibe-pr-branch'
] as const;

/**
 * Plan a new note from a card. Human/custom metadata and the body survive;
 * identity, order, timestamps, computed blocked state, and operational links
 * follow explicit policies. Safe defaults reset sessions, branch, PRs, and
 * typed relationships while preserving the parent/context.
 */
export function planDuplicateCard(
  source: MarkdownIssueRecord,
  options: DuplicateCardOptions
): OperationResult<DuplicateCardPlan> {
  const newId = options.newId.trim();
  let targetPath = normalizeVaultPath(options.targetPath);
  if (targetPath && !targetPath.toLocaleLowerCase().endsWith('.md')) targetPath += '.md';
  const errors: OperationError[] = [];
  if (!newId) errors.push({ code: 'invalid-input', message: 'A duplicate card needs a new non-empty vibe-id.' });
  if (!targetPath) errors.push({ code: 'invalid-input', message: 'A duplicate card needs a target Markdown path.' });
  if (!Number.isFinite(options.newOrder)) errors.push({ code: 'invalid-input', message: 'A duplicate card needs a finite order.' });
  if (!options.now.trim()) errors.push({ code: 'invalid-input', message: 'A duplicate card needs an explicit timestamp.' });
  if (targetPath && issueKey(targetPath) === issueKey(source.path)) {
    errors.push({ code: 'invalid-input', message: 'A duplicate card cannot overwrite its source path.', paths: [source.path] });
  }
  if (errors.length) return { ok: false, errors };

  const policies = {
    sessionPolicy: options.sessionPolicy ?? 'reset',
    relationshipPolicy: options.relationshipPolicy ?? 'reset',
    parentPolicy: options.parentPolicy ?? 'copy',
    branchPolicy: options.branchPolicy ?? 'reset',
    pullRequestPolicy: options.pullRequestPolicy ?? 'reset'
  } as const;
  const frontmatter = cloneValue(source.frontmatter);
  const reset = new Set<string>();
  frontmatter[ISSUE_RELATION_PROPERTIES.marker] = text(frontmatter[ISSUE_RELATION_PROPERTIES.marker], 'issue') || 'issue';
  frontmatter[ISSUE_RELATION_PROPERTIES.id] = newId;
  frontmatter[ISSUE_RELATION_PROPERTIES.order] = options.newOrder;
  frontmatter[ISSUE_RELATION_PROPERTIES.created] = options.now;
  frontmatter[ISSUE_RELATION_PROPERTIES.modified] = options.now;
  frontmatter[ISSUE_RELATION_PROPERTIES.blocked] = false;
  frontmatter[ISSUE_RELATION_PROPERTIES.blockedCount] = 0;
  reset.add(ISSUE_RELATION_PROPERTIES.id);
  reset.add(ISSUE_RELATION_PROPERTIES.order);
  reset.add(ISSUE_RELATION_PROPERTIES.created);
  reset.add(ISSUE_RELATION_PROPERTIES.modified);
  reset.add(ISSUE_RELATION_PROPERTIES.blocked);
  reset.add(ISSUE_RELATION_PROPERTIES.blockedCount);
  delete frontmatter[ISSUE_RELATION_PROPERTIES.archived];
  reset.add(ISSUE_RELATION_PROPERTIES.archived);

  if (policies.sessionPolicy === 'reset') {
    frontmatter[ISSUE_RELATION_PROPERTIES.session] = '';
    frontmatter[ISSUE_RELATION_PROPERTIES.sessions] = [];
    reset.add(ISSUE_RELATION_PROPERTIES.session);
    reset.add(ISSUE_RELATION_PROPERTIES.sessions);
  }
  if (policies.relationshipPolicy === 'reset') {
    for (const property of RELATION_LIST_PROPERTIES) {
      frontmatter[property] = [];
      reset.add(property);
    }
  }
  if (policies.parentPolicy === 'reset') {
    frontmatter[ISSUE_RELATION_PROPERTIES.parent] = '';
    reset.add(ISSUE_RELATION_PROPERTIES.parent);
  }
  if (policies.branchPolicy === 'reset') {
    frontmatter[ISSUE_RELATION_PROPERTIES.branch] = '';
    reset.add(ISSUE_RELATION_PROPERTIES.branch);
  }
  if (policies.pullRequestPolicy === 'reset') {
    for (const property of PR_PROPERTIES) {
      delete frontmatter[property];
      reset.add(property);
    }
  }

  const preservedProperties = Object.keys(source.frontmatter).filter((property) => !reset.has(property));
  return {
    ok: true,
    plan: {
      action: 'create',
      sourcePath: normalizeVaultPath(source.path),
      targetPath,
      frontmatter,
      body: source.body ?? '',
      policies,
      preservedProperties,
      resetProperties: [...reset]
    }
  };
}

export interface ArchiveIssuePlan {
  action: 'archive';
  issue: NormalizedIssueNode;
  patch: MetadataPatch;
  linkedChildCount: number;
  relationshipCount: number;
}

/** Archive is reversible metadata only; status and relationships are preserved. */
export function planArchiveIssue(
  graph: IssueRelationGraph,
  issue: string | NormalizedIssueNode,
  options: { now: string }
): OperationResult<ArchiveIssuePlan> {
  const node = resolveIssue(graph, issue);
  if (!node) return { ok: false, errors: [{ code: 'not-found', message: 'Issue to archive was not found.' }] };
  if (!options.now.trim()) return { ok: false, errors: [{ code: 'invalid-input', message: 'Archive needs an explicit timestamp.' }] };
  return {
    ok: true,
    plan: {
      action: 'archive',
      issue: node,
      patch: {
        path: node.path,
        set: {
          [ISSUE_RELATION_PROPERTIES.archived]: true,
          [ISSUE_RELATION_PROPERTIES.modified]: options.now
        }
      },
      linkedChildCount: graph.childrenByParent.get(node.key)?.length ?? 0,
      relationshipCount: Object.values(node.relationships).reduce((count, values) => count + values.length, 0)
    }
  };
}

function removeStoredReference(
  graph: IssueRelationGraph,
  value: unknown,
  target: NormalizedIssueNode
): { values: string[]; changed: boolean } {
  const current = list(value);
  const values = current.filter((raw) => !storedReferenceMatches(graph, raw, target));
  return { values, changed: values.length !== current.length };
}

export interface TrashIssuePlan {
  action: 'trash';
  issue: NormalizedIssueNode;
  confirmation: { required: true; method: 'fileManager.promptForDeletion' };
  trash: { method: 'fileManager.trashFile'; path: string };
  /** Apply only after confirmation and a successful trash operation. */
  cleanupPatches: MetadataPatch[];
  executionOrder: ['confirm', 'trash', 'cleanup'];
  affectedPaths: string[];
  warnings: string[];
}

/**
 * Describe a safe removal. This function never deletes anything and never
 * returns a `Vault.delete` operation. The adapter confirms, calls
 * `FileManager.trashFile` (respecting the user's Obsidian trash preference),
 * then applies the dangling-reference cleanup patches.
 */
export function planTrashIssue(
  graph: IssueRelationGraph,
  issue: string | NormalizedIssueNode,
  options: { now?: string } = {}
): OperationResult<TrashIssuePlan> {
  const target = resolveIssue(graph, issue);
  if (!target) return { ok: false, errors: [{ code: 'not-found', message: 'Issue to trash was not found.' }] };
  const cleanupPatches: MetadataPatch[] = [];
  for (const node of graph.nodes) {
    if (node.key === target.key) continue;
    const set: Record<string, unknown> = {};
    const parentValue = text(node.frontmatter[ISSUE_RELATION_PROPERTIES.parent]);
    if (parentValue && storedReferenceMatches(graph, parentValue, target)) set[ISSUE_RELATION_PROPERTIES.parent] = '';
    for (const property of RELATION_LIST_PROPERTIES) {
      const removed = removeStoredReference(graph, node.frontmatter[property], target);
      if (removed.changed) set[property] = removed.values;
    }
    if (Object.keys(set).length) {
      if (options.now?.trim()) set[ISSUE_RELATION_PROPERTIES.modified] = options.now;
      cleanupPatches.push({ path: node.path, set });
    }
  }
  const childCount = graph.childrenByParent.get(target.key)?.length ?? 0;
  const affectedPaths = cleanupPatches.map((patch) => patch.path);
  const warnings: string[] = [];
  if (childCount) warnings.push(`${childCount} direct child${childCount === 1 ? '' : 'ren'} will become parentless.`);
  if (affectedPaths.length) warnings.push(`${affectedPaths.length} linked note${affectedPaths.length === 1 ? '' : 's'} will be cleaned up after trash succeeds.`);
  return {
    ok: true,
    plan: {
      action: 'trash',
      issue: target,
      confirmation: { required: true, method: 'fileManager.promptForDeletion' },
      trash: { method: 'fileManager.trashFile', path: target.path },
      cleanupPatches,
      executionOrder: ['confirm', 'trash', 'cleanup'],
      affectedPaths,
      warnings
    }
  };
}

export interface LinkedSessionSummary {
  id: string;
  title: string;
  agent: string;
  model: string;
  phase: string;
  archived: boolean;
  created: string;
  updated: string;
  selected: boolean;
}

export interface LinkedPullRequestSummary {
  url: string;
  number: number | null;
  title: string;
  status: string;
  branch: string;
}

export interface LinkedExecutionItem {
  kind: 'workspace' | 'session' | 'branch' | 'pull-request';
  label: string;
  value: string;
  href?: string;
  status?: string;
}

export interface LinkedExecutionSummary {
  workspace: string | null;
  branch: string | null;
  selectedSessionId: string | null;
  sessions: LinkedSessionSummary[];
  activeSessionCount: number;
  pullRequests: LinkedPullRequestSummary[];
  links: LinkedExecutionItem[];
  baseProjection: Record<string, boolean | number>;
}

function sessionSummaries(frontmatter: Record<string, unknown>): LinkedSessionSummary[] {
  const selected = text(frontmatter[ISSUE_RELATION_PROPERTIES.session]);
  const summaries: LinkedSessionSummary[] = [];
  const seen = new Set<string>();
  const rawSessions = Array.isArray(frontmatter[ISSUE_RELATION_PROPERTIES.sessions])
    ? frontmatter[ISSUE_RELATION_PROPERTIES.sessions] as unknown[]
    : [];
  for (const value of rawSessions) {
    const row = record(value);
    const id = text(row?.id);
    if (!row || !id || seen.has(id)) continue;
    seen.add(id);
    summaries.push({
      id,
      title: text(row.title, 'Agent session'),
      agent: text(row.agent, 'manual'),
      model: text(row.model, 'default'),
      phase: text(row.phase, 'idle').toLocaleLowerCase(),
      archived: row.archived === true,
      created: text(row.created),
      updated: text(row.updated),
      selected: id === selected
    });
  }
  if (selected && !seen.has(selected)) {
    summaries.push({
      id: selected,
      title: 'Main',
      agent: text(frontmatter['vibe-agent'], 'manual'),
      model: text(frontmatter['vibe-model'], 'default'),
      phase: 'idle',
      archived: false,
      created: '',
      updated: '',
      selected: true
    });
  }
  return summaries;
}

function parsePullRequest(value: unknown): LinkedPullRequestSummary | null {
  if (typeof value === 'string') {
    const url = value.trim();
    if (!url) return null;
    const number = /\/(?:pull|pulls|merge_requests)\/(\d+)/i.exec(url)?.[1];
    return { url, number: number ? Number(number) : null, title: '', status: 'unknown', branch: '' };
  }
  const row = record(value);
  if (!row) return null;
  const url = text(row.url) || text(row.pr_url);
  const rawNumber = row.number ?? row.pr_number;
  const numberText = text(rawNumber);
  const explicitNumber = typeof rawNumber === 'number'
    ? rawNumber
    : numberText ? Number(numberText) : Number.NaN;
  const inferredNumber = /\/(?:pull|pulls|merge_requests)\/(\d+)/i.exec(url)?.[1];
  const parsedNumber = Number.isFinite(explicitNumber)
    ? explicitNumber
    : inferredNumber ? Number(inferredNumber) : Number.NaN;
  if (!url && !Number.isFinite(parsedNumber)) return null;
  return {
    url,
    number: Number.isFinite(parsedNumber) ? parsedNumber : null,
    title: text(row.title) || text(row.pr_title),
    status: (text(row.status) || text(row.pr_status) || 'unknown').toLocaleLowerCase(),
    branch: text(row.branch) || text(row.head_branch)
  };
}

function pullRequestSummaries(frontmatter: Record<string, unknown>): LinkedPullRequestSummary[] {
  const candidates: unknown[] = [];
  for (const property of [ISSUE_RELATION_PROPERTIES.pullRequests, 'vibe-prs', 'vibe-pr']) {
    const value = frontmatter[property];
    if (Array.isArray(value)) candidates.push(...value);
    else if (value != null && value !== '') candidates.push(value);
  }
  const singularUrl = text(frontmatter[ISSUE_RELATION_PROPERTIES.pullRequestUrl]);
  if (singularUrl) candidates.push({
    url: singularUrl,
    number: frontmatter[ISSUE_RELATION_PROPERTIES.pullRequestNumber],
    status: frontmatter[ISSUE_RELATION_PROPERTIES.pullRequestStatus],
    branch: frontmatter['vibe-pr-branch']
  });
  const result: LinkedPullRequestSummary[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const pullRequest = parsePullRequest(candidate);
    if (!pullRequest) continue;
    const identity = pullRequest.url.toLocaleLowerCase() || `#${pullRequest.number}`;
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    result.push(pullRequest);
  }
  return result;
}

/** Project all execution links attached to a card into one UI/Base-friendly summary. */
export function projectLinkedExecution(frontmatter: Record<string, unknown>): LinkedExecutionSummary {
  const workspace = text(frontmatter[ISSUE_RELATION_PROPERTIES.workspace]) || null;
  const branch = text(frontmatter[ISSUE_RELATION_PROPERTIES.branch]) || null;
  const selectedSessionId = text(frontmatter[ISSUE_RELATION_PROPERTIES.session]) || null;
  const sessions = sessionSummaries(frontmatter);
  const activeSessionCount = sessions.filter((session) => !session.archived && session.phase === 'running').length;
  const pullRequests = pullRequestSummaries(frontmatter);
  const links: LinkedExecutionItem[] = [];
  if (workspace) links.push({ kind: 'workspace', label: basenameFromPath(workspace) || workspace, value: workspace });
  if (sessions.length) {
    const selected = sessions.find((session) => session.selected) ?? sessions.find((session) => !session.archived) ?? sessions[0];
    links.push({
      kind: 'session',
      label: `${sessions.length} session${sessions.length === 1 ? '' : 's'}`,
      value: selected.id,
      status: activeSessionCount ? 'running' : selected.phase
    });
  }
  if (branch) links.push({ kind: 'branch', label: branch, value: branch });
  for (const pullRequest of pullRequests) {
    links.push({
      kind: 'pull-request',
      label: pullRequest.title || (pullRequest.number != null ? `PR #${pullRequest.number}` : 'Pull request'),
      value: pullRequest.url || String(pullRequest.number ?? ''),
      ...(pullRequest.url ? { href: pullRequest.url } : {}),
      status: pullRequest.status
    });
  }
  const hasOpenPullRequest = pullRequests.some((pullRequest) => !['closed', 'merged'].includes(pullRequest.status));
  return {
    workspace,
    branch,
    selectedSessionId,
    sessions,
    activeSessionCount,
    pullRequests,
    links,
    baseProjection: {
      'vibe-has-workspace': !!workspace,
      'vibe-session-count': sessions.length,
      'vibe-has-active-session': activeSessionCount > 0,
      'vibe-has-branch': !!branch,
      'vibe-pr-count': pullRequests.length,
      'vibe-has-open-pr': hasOpenPullRequest
    }
  };
}
