export interface VibeKanbanBaseTemplateInput {
  issueFolder: string;
  contextFile?: string;
}

/** Keeps generated board paths portable and safe to create inside an Obsidian vault. */
export function safeBoardName(value: string): string {
  const name = value
    .trim()
    .replace(/\.base$/i, '')
    .replace(/[\\/:*?"<>|#[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return name || 'Vibe Kanban board';
}

export function parentFolder(path: string): string {
  const separator = path.lastIndexOf('/');
  return separator === -1 ? '' : path.slice(0, separator);
}

export function joinVaultPath(...parts: string[]): string {
  return parts
    .flatMap((part) => part.split('/'))
    .map((part) => part.trim())
    .filter(Boolean)
    .join('/');
}

export function inlineBoardEmbed(baseLinktext: string): string {
  return `![[${baseLinktext}#Linked to this note]]`;
}

/**
 * Builds the text "Insert board in current note" drops into the editor. A board
 * embed on its own is invisible to Obsidian's outline / header navigation, so when
 * `heading` is a non-empty string we prepend an H1 above the embed. That heading
 * gives the board a stable anchor in the outline and makes it trivial to select,
 * rename, or delete the board as one unit. Pass null / '' (heading disabled in
 * settings) to insert only the embed, unchanged from before.
 */
export function inlineBoardInsertion(baseLinktext: string, heading: string | null): string {
  const embed = inlineBoardEmbed(baseLinktext);
  const title = heading?.trim();
  return title ? `# ${title}\n\n${embed}` : embed;
}

/**
 * Extract the folder a Base scopes its notes to, by reading the `file.inFolder(...)`
 * filter out of raw Base file text. Handles both the plain `file.inFolder("X")`
 * form and the YAML double-quoted `"file.inFolder(\"X\")"` form Obsidian writes.
 * Returns null when the Base has no folder filter (e.g. a link-only scope), so the
 * caller can fall back to another folder source. This is what lets a brand-new,
 * still-empty board create its first card in the right place without asking Bases.
 */
export function folderFromInFolderFilter(baseText: string): string | null {
  const match = baseText.match(/file\.inFolder\(\s*\\?["']([^"'\\]+)/);
  return match ? match[1] : null;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

/**
 * Generates an ordinary Obsidian Base. Bases stays responsible for the query;
 * the custom view only lays out this already-filtered result as Kanban columns.
 */
export function renderVibeKanbanBase(input: VibeKanbanBaseTemplateInput): string {
  const contextLine = input.contextFile ? `\n    contextFile: ${yamlString(input.contextFile)}` : '';
  const folderFilter = yamlString(`file.inFolder(${yamlString(input.issueFolder)})`);
  return `filters:
  and:
    - 'note["vibe-kanban"] == "issue"'
    - ${folderFilter}
views:
  - type: obsidian-vibe-kanban
    name: Kanban
    order:
      - file.name
      - vibe-id
      - vibe-priority
      - vibe-contexts
      - vibe-agent
      - vibe-effort
    sort:
      - property: vibe-order
        direction: ASC
    statusProperty: note.vibe-status
    orderProperty: note.vibe-order
    contextProperty: note.vibe-contexts${contextLine}
  - type: obsidian-vibe-kanban
    name: Linked to this note
    filters:
      and:
        - file.hasLink(this.file)
    order:
      - file.name
      - vibe-id
      - vibe-priority
      - vibe-contexts
      - vibe-agent
      - vibe-effort
    sort:
      - property: vibe-order
        direction: ASC
    statusProperty: note.vibe-status
    orderProperty: note.vibe-order
    contextProperty: note.vibe-contexts
    newCardContext: this.file.path
  - type: table
    name: Plain data
    order:
      - file.name
      - vibe-id
      - vibe-status
      - vibe-priority
      - vibe-contexts
      - vibe-agent
      - vibe-effort
    sort:
      - property: vibe-order
        direction: ASC
`;
}
