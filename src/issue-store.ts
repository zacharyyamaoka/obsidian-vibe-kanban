import { type CachedMetadata, App, TFile, normalizePath } from 'obsidian';
import { asString, asStringList, firstNonEmptyLine, setAgentContextProperty, isImageExtension, nextOrder, normalizeExtension, normalizePriority, normalizeStatus, selectPreviewCandidate, stripWikiSyntax, type PreviewCandidate } from './core';
import { readAgentSessions } from './session-registry';
import { ISSUE_MARKER, ISSUE_PROPERTIES, type AgentKind, type AttentionReason, type Effort, type IssueData, type IssuePreview, type IssuePriority, type IssueStatus, type NewIssueInput, type ObsidianVibeKanbanSettings } from './types';

function now(): string {
  return new Date().toISOString();
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function yamlList(key: string, values: string[]): string[] {
  return values.length ? [key + ':', ...values.map((value) => `  - ${yamlQuote(value)}`)] : [`${key}: []`];
}

function safeFilename(value: string): string {
  const stem = value
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return stem || 'Untitled issue';
}

function propertyValue(frontmatter: Record<string, unknown> | undefined, key: string): unknown {
  return frontmatter?.[key];
}

function asBoolean(value: unknown): boolean {
  return value === true || (typeof value === 'string' && value.toLowerCase() === 'true');
}

function attentionReason(value: unknown): AttentionReason {
  const candidate = asString(value) as AttentionReason;
  return ['', 'approval', 'question', 'failure', 'conflict', 'review'].includes(candidate) ? candidate : '';
}

export class IssueStore {
  constructor(
    private readonly app: App,
    private readonly settings: ObsidianVibeKanbanSettings,
    private readonly persistSettings: () => Promise<void>,
    /** Ensures the shared agent-context protocol note exists before a card points
     *  at it, so the hidden pointer never dangles. Supplied by the plugin. */
    private readonly ensureContextNote?: () => Promise<unknown>
  ) {}

  async all(): Promise<IssueData[]> {
    const files = this.app.vault.getMarkdownFiles();
    const candidates = files.filter((file) => {
      const frontmatter = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
      return asString(propertyValue(frontmatter, ISSUE_PROPERTIES.marker)).toLowerCase() === ISSUE_MARKER;
    });
    return Promise.all(candidates.map((file) => this.toIssue(file)));
  }

  async toIssue(file: TFile): Promise<IssueData> {
    const cache = this.app.metadataCache.getFileCache(file);
    const frontmatter = cache?.frontmatter as Record<string, unknown> | undefined;
    const markdown = await this.app.vault.cachedRead(file);
    const rawLinks = Object.keys(this.app.metadataCache.resolvedLinks[file.path] ?? {});
    const tags = asStringList(propertyValue(frontmatter, 'tags')).map((tag) => tag.replace(/^#/, ''));
    // Early plugin builds wrote `claude`; normalize it into the public
    // `claude-code` identifier so legacy cards become valid session tabs.
    const configuredAgent = asString(propertyValue(frontmatter, ISSUE_PROPERTIES.agent), 'claude-code') || 'claude-code';
    const agent: AgentKind = configuredAgent === 'codex' || configuredAgent === 'manual'
      ? configuredAgent
      : 'claude-code';
    const model = asString(propertyValue(frontmatter, ISSUE_PROPERTIES.model), 'default');
    const effort = (asString(propertyValue(frontmatter, ISSUE_PROPERTIES.effort), 'high') || 'high') as Effort;
    const legacySession = asString(propertyValue(frontmatter, ISSUE_PROPERTIES.session));
    const sessions = readAgentSessions(propertyValue(frontmatter, ISSUE_PROPERTIES.sessions), {
      session: legacySession,
      agent,
      model,
      effort
    });
    const session = sessions.some((candidate) => candidate.id === legacySession)
      ? legacySession
      : sessions.find((candidate) => !candidate.archived)?.id ?? legacySession;
    return {
      path: file.path,
      basename: file.basename,
      id: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.id), file.basename),
      status: normalizeStatus(propertyValue(frontmatter, ISSUE_PROPERTIES.status)),
      priority: normalizePriority(propertyValue(frontmatter, ISSUE_PROPERTIES.priority)),
      order: Number(propertyValue(frontmatter, ISSUE_PROPERTIES.order)) || 0,
      contexts: asStringList(propertyValue(frontmatter, ISSUE_PROPERTIES.contexts)),
      tags,
      workspace: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.workspace)),
      agent,
      model,
      effort,
      session,
      sessions,
      branch: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.branch)),
      repository: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.repository)),
      targetBranch: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.targetBranch)),
      worktree: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.worktree)),
      pullRequest: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.pullRequest)),
      pullRequestState: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.pullRequestState)),
      profile: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.profile)),
      needsAttention: asBoolean(propertyValue(frontmatter, ISSUE_PROPERTIES.needsAttention)),
      attentionReason: attentionReason(propertyValue(frontmatter, ISSUE_PROPERTIES.attentionReason)),
      attentionDetail: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.attentionDetail)),
      parent: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.parent)),
      related: asStringList(propertyValue(frontmatter, ISSUE_PROPERTIES.related)),
      blockedBy: asStringList(propertyValue(frontmatter, ISSUE_PROPERTIES.blockedBy)),
      blocks: asStringList(propertyValue(frontmatter, ISSUE_PROPERTIES.blocks)),
      duplicates: asStringList(propertyValue(frontmatter, ISSUE_PROPERTIES.duplicates)),
      duplicateOf: asStringList(propertyValue(frontmatter, ISSUE_PROPERTIES.duplicateOf)),
      duplicatedBy: asStringList(propertyValue(frontmatter, ISSUE_PROPERTIES.duplicatedBy)),
      blocked: asBoolean(propertyValue(frontmatter, ISSUE_PROPERTIES.blocked)),
      blockedCount: Number(propertyValue(frontmatter, ISSUE_PROPERTIES.blockedCount)) || 0,
      archived: asBoolean(propertyValue(frontmatter, ISSUE_PROPERTIES.archived)),
      description: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.description)),
      excerpt: firstNonEmptyLine(markdown),
      preview: this.resolvePreview(file, cache, frontmatter),
      links: rawLinks,
      created: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.created)),
      modified: asString(propertyValue(frontmatter, ISSUE_PROPERTIES.modified))
    };
  }

  /**
   * Find the card's representative content. Prefers an explicit `vibe-preview`
   * override, then the note's embedded/linked images, then any other attached
   * file (a log, JSON, PDF, …). Returns an image thumbnail source or a labelled
   * file chip; markdown notes and Bases are never treated as previews.
   */
  private resolvePreview(
    file: TFile,
    cache: CachedMetadata | null,
    frontmatter: Record<string, unknown> | undefined
  ): IssuePreview | null {
    const candidates: PreviewCandidate[] = [];
    const push = (rawLink: string | undefined, embedded: boolean, explicit = false): void => {
      const linkpath = asString(rawLink).split('#')[0].split('|')[0].trim();
      if (!linkpath) return;
      const target = this.app.metadataCache.getFirstLinkpathDest(linkpath, file.path);
      if (!(target instanceof TFile) || target.path === file.path) return;
      candidates.push({ path: target.path, extension: normalizeExtension(target.extension), embedded, explicit });
    };

    const override = asString(propertyValue(frontmatter, ISSUE_PROPERTIES.preview));
    if (override) push(stripWikiSyntax(override), true, true);
    for (const embed of cache?.embeds ?? []) push(embed.link, true);
    for (const link of cache?.links ?? []) push(link.link, false);

    const chosen = selectPreviewCandidate(candidates);
    if (!chosen) return null;
    const target = this.app.vault.getAbstractFileByPath(chosen.path);
    if (!(target instanceof TFile)) return null;
    if (isImageExtension(target.extension)) {
      return { kind: 'image', src: this.app.vault.getResourcePath(target), label: target.name, path: target.path };
    }
    return { kind: 'file', extension: normalizeExtension(target.extension), label: target.name, path: target.path };
  }

  /**
   * Create a new card note. `folderOverride` lets a caller write the card into a
   * specific folder — used by the project-gated New Session composer to place a
   * session's card in its project's own "Kanban cards" folder — while the default
   * remains the configured issue folder.
   */
  async create(input: NewIssueInput, folderOverride?: string): Promise<TFile> {
    const folder = (folderOverride ?? this.settings.issueFolder).trim() || this.settings.issueFolder;
    await this.ensureFolder(folder);
    const allIssues = await this.all();
    const id = `${this.settings.idPrefix}-${this.settings.nextIssueNumber}`;
    this.settings.nextIssueNumber += 1;
    await this.persistSettings();
    if (this.settings.injectAgentContext) await this.ensureContextNote?.();
    const file = await this.app.vault.create(
      await this.uniquePath(folder, safeFilename(input.title)),
      this.renderNewIssue(id, input, nextOrder(allIssues, input.status))
    );
    return file;
  }

  async makeIssue(file: TFile, defaults: Pick<NewIssueInput, 'status' | 'contexts' | 'workspace' | 'agent' | 'model' | 'effort'>): Promise<void> {
    const cache = this.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    if (asString(cache?.[ISSUE_PROPERTIES.marker]).toLowerCase() === ISSUE_MARKER) return;
    const allIssues = await this.all();
    const id = `${this.settings.idPrefix}-${this.settings.nextIssueNumber}`;
    this.settings.nextIssueNumber += 1;
    await this.persistSettings();
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      frontmatter[ISSUE_PROPERTIES.marker] = ISSUE_MARKER;
      frontmatter[ISSUE_PROPERTIES.id] = id;
      frontmatter[ISSUE_PROPERTIES.status] = defaults.status;
      frontmatter[ISSUE_PROPERTIES.priority] = 'none';
      frontmatter[ISSUE_PROPERTIES.order] = nextOrder(allIssues, defaults.status);
      frontmatter[ISSUE_PROPERTIES.contexts] = defaults.contexts;
      frontmatter[ISSUE_PROPERTIES.workspace] = defaults.workspace;
      frontmatter[ISSUE_PROPERTIES.agent] = defaults.agent;
      frontmatter[ISSUE_PROPERTIES.model] = defaults.model;
      frontmatter[ISSUE_PROPERTIES.effort] = defaults.effort;
      frontmatter[ISSUE_PROPERTIES.branch] ??= '';
      frontmatter[ISSUE_PROPERTIES.repository] ??= '';
      frontmatter[ISSUE_PROPERTIES.targetBranch] ??= '';
      frontmatter[ISSUE_PROPERTIES.worktree] ??= '';
      frontmatter[ISSUE_PROPERTIES.pullRequest] ??= '';
      frontmatter[ISSUE_PROPERTIES.pullRequestState] ??= '';
      frontmatter[ISSUE_PROPERTIES.profile] ??= this.settings.defaultProfile;
      frontmatter[ISSUE_PROPERTIES.needsAttention] ??= false;
      frontmatter[ISSUE_PROPERTIES.attentionReason] ??= '';
      frontmatter[ISSUE_PROPERTIES.attentionDetail] ??= '';
      frontmatter[ISSUE_PROPERTIES.parent] ??= '';
      frontmatter[ISSUE_PROPERTIES.related] ??= [];
      frontmatter[ISSUE_PROPERTIES.blockedBy] ??= [];
      frontmatter[ISSUE_PROPERTIES.blocks] ??= [];
      frontmatter[ISSUE_PROPERTIES.duplicates] ??= [];
      frontmatter[ISSUE_PROPERTIES.duplicateOf] ??= [];
      frontmatter[ISSUE_PROPERTIES.duplicatedBy] ??= [];
      frontmatter[ISSUE_PROPERTIES.blocked] ??= false;
      frontmatter[ISSUE_PROPERTIES.blockedCount] ??= 0;
      frontmatter[ISSUE_PROPERTIES.archived] ??= false;
      frontmatter[ISSUE_PROPERTIES.created] ??= now();
      frontmatter[ISSUE_PROPERTIES.modified] = now();
    });
    if (this.settings.injectAgentContext) {
      await this.ensureContextNote?.();
      await this.app.vault.process(file, (data) => setAgentContextProperty(data, this.settings.agentContextNote));
    }
  }

  async update(file: TFile, patch: Partial<Pick<IssueData, 'status' | 'priority' | 'order' | 'contexts' | 'workspace' | 'agent' | 'model' | 'effort' | 'session' | 'sessions' | 'branch' | 'repository' | 'targetBranch' | 'worktree' | 'pullRequest' | 'pullRequestState' | 'profile' | 'needsAttention' | 'attentionReason' | 'attentionDetail' | 'parent' | 'related' | 'blockedBy' | 'blocks' | 'duplicates' | 'duplicateOf' | 'duplicatedBy' | 'blocked' | 'blockedCount' | 'archived'>>): Promise<void> {
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      for (const [key, value] of Object.entries(patch)) {
        const property = ISSUE_PROPERTIES[key as keyof typeof ISSUE_PROPERTIES];
        if (property && value !== undefined) frontmatter[property] = value;
      }
      frontmatter[ISSUE_PROPERTIES.modified] = now();
    });
  }

  async updateTags(file: TFile, tags: string[]): Promise<void> {
    await this.app.fileManager.processFrontMatter(file, (frontmatter) => {
      frontmatter.tags = tags;
      frontmatter[ISSUE_PROPERTIES.modified] = now();
    });
  }

  async move(file: TFile, status: IssueStatus, orderedPaths: string[]): Promise<void> {
    for (let index = 0; index < orderedPaths.length; index += 1) {
      const target = this.app.vault.getAbstractFileByPath(orderedPaths[index]);
      if (!(target instanceof TFile)) continue;
      await this.update(target, { status: target.path === file.path ? status : undefined, order: (index + 1) * 1000 });
    }
  }

  private async ensureFolder(folder: string): Promise<void> {
    const normalized = normalizePath(folder);
    if (!(await this.app.vault.adapter.exists(normalized))) await this.app.vault.createFolder(normalized);
  }

  private async uniquePath(folder: string, title: string): Promise<string> {
    const normalizedFolder = normalizePath(folder);
    let suffix = 0;
    while (true) {
      const candidate = normalizePath(`${normalizedFolder}/${title}${suffix ? ` ${suffix + 1}` : ''}.md`);
      if (!this.app.vault.getAbstractFileByPath(candidate)) return candidate;
      suffix += 1;
    }
  }

  private renderNewIssue(id: string, input: NewIssueInput, order: number): string {
    const created = now();
    const frontmatter = [
      '---',
      `${ISSUE_PROPERTIES.marker}: ${ISSUE_MARKER}`,
      `${ISSUE_PROPERTIES.id}: ${yamlQuote(id)}`,
      `${ISSUE_PROPERTIES.status}: ${input.status}`,
      `${ISSUE_PROPERTIES.priority}: ${input.priority}`,
      `${ISSUE_PROPERTIES.order}: ${order}`,
      ...yamlList(ISSUE_PROPERTIES.contexts, input.contexts),
      ...yamlList('tags', input.tags),
      `${ISSUE_PROPERTIES.workspace}: ${yamlQuote(input.workspace)}`,
      `${ISSUE_PROPERTIES.agent}: ${input.agent}`,
      `${ISSUE_PROPERTIES.model}: ${yamlQuote(input.model)}`,
      `${ISSUE_PROPERTIES.effort}: ${input.effort}`,
      `${ISSUE_PROPERTIES.branch}: ''`,
      `${ISSUE_PROPERTIES.repository}: ''`,
      `${ISSUE_PROPERTIES.targetBranch}: ''`,
      `${ISSUE_PROPERTIES.worktree}: ''`,
      `${ISSUE_PROPERTIES.pullRequest}: ''`,
      `${ISSUE_PROPERTIES.pullRequestState}: ''`,
      `${ISSUE_PROPERTIES.profile}: ${yamlQuote(input.profile ?? this.settings.defaultProfile)}`,
      `${ISSUE_PROPERTIES.needsAttention}: false`,
      `${ISSUE_PROPERTIES.attentionReason}: ''`,
      `${ISSUE_PROPERTIES.attentionDetail}: ''`,
      input.parent ? `${ISSUE_PROPERTIES.parent}: ${yamlQuote(input.parent)}` : `${ISSUE_PROPERTIES.parent}: ''`,
      `${ISSUE_PROPERTIES.related}: []`,
      `${ISSUE_PROPERTIES.blockedBy}: []`,
      `${ISSUE_PROPERTIES.blocks}: []`,
      `${ISSUE_PROPERTIES.duplicates}: []`,
      `${ISSUE_PROPERTIES.duplicateOf}: []`,
      `${ISSUE_PROPERTIES.duplicatedBy}: []`,
      `${ISSUE_PROPERTIES.blocked}: false`,
      `${ISSUE_PROPERTIES.blockedCount}: 0`,
      `${ISSUE_PROPERTIES.archived}: false`,
      // Left blank on purpose: the card falls back to the note body until you or
      // an agent curates a short `vibe-description`. The full text lives in the body.
      `${ISSUE_PROPERTIES.description}: ''`,
      `${ISSUE_PROPERTIES.preview}: ''`,
      `${ISSUE_PROPERTIES.created}: ${yamlQuote(created)}`,
      `${ISSUE_PROPERTIES.modified}: ${yamlQuote(created)}`,
      '---',
      '',
      input.description.trim() || 'Describe the outcome, constraints, and evidence of done here.',
      ''
    ];
    const note = frontmatter.join('\n');
    return this.settings.injectAgentContext
      ? setAgentContextProperty(note, this.settings.agentContextNote)
      : note;
  }
}
