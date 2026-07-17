/**
 * Project discovery and detection — pure string logic, deliberately free of any
 * Obsidian import so it can be unit-tested in the Node harness.
 *
 * The load-bearing principle from the design note: *every AI session needs a
 * project and an associated Kanban card.* A "project" here is an immediate
 * subfolder of the vault's projects root (default `Projects/`), e.g.
 * `Projects/Obsidian Vibe Kanban`. Each project usually has a `PROJECT - <name>`
 * hub note used as the card's context link so link-scoped project boards pick the
 * new card up, and its cards live in a `Kanban cards` subfolder so folder-scoped
 * boards do too.
 */

export interface ProjectRef {
  /** Display name = the project folder's own name, e.g. "Obsidian Vibe Kanban". */
  name: string;
  /** Vault-relative project folder, e.g. "Projects/Obsidian Vibe Kanban". */
  folder: string;
  /** Hub note basename for a `[[wikilink]]` context, or null when none exists. */
  hub: string | null;
  /** Where new cards for this project are written, e.g. "…/Kanban cards". */
  cardFolder: string;
}

export interface DiscoverProjectsInput {
  /** Every folder path in the vault. */
  folders: string[];
  /** Every markdown file path in the vault (used to find hub notes). */
  files: string[];
  /** Projects root, e.g. "Projects". */
  root: string;
  /** Card subfolder name placed inside each project, e.g. "Kanban cards". */
  cardSubfolder: string;
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+|\/+$/g, '');
}

function parentOf(path: string): string {
  const separator = path.lastIndexOf('/');
  return separator === -1 ? '' : path.slice(0, separator);
}

function basenameOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name.replace(/\.md$/i, '');
}

/** True when `child` is the folder itself or lives somewhere inside it. */
export function isInsideFolder(child: string, folder: string): boolean {
  if (!folder) return true;
  return child === folder || child.startsWith(`${folder}/`);
}

/**
 * The canonical hub note for a project, or null. Prefers an exact
 * `PROJECT - <name>` match, then any un-versioned `PROJECT - …` (skips `(vN)`
 * snapshots), then the shortest remaining `PROJECT - …` for stability.
 */
export function pickHub(projectName: string, hubBasenames: string[]): string | null {
  const hubs = hubBasenames.filter((base) => /^project\s*-\s*/i.test(base));
  if (!hubs.length) return null;
  const exact = hubs.find((base) => base.toLowerCase() === `project - ${projectName.toLowerCase()}`);
  if (exact) return exact;
  const unversioned = hubs.filter((base) => !/\(v\d+\)\s*$/i.test(base));
  const pool = unversioned.length ? unversioned : hubs;
  return pool.slice().sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
}

/**
 * Discover projects: the immediate subfolders of `root`. Each carries its hub note
 * (if any) and the folder its cards are written to. Sorted by name.
 */
export function discoverProjects(input: DiscoverProjectsInput): ProjectRef[] {
  const root = trimSlashes(input.root) || 'Projects';
  const prefix = `${root}/`;
  const cardSubfolder = trimSlashes(input.cardSubfolder) || 'Kanban cards';

  const projectFolders = input.folders
    .map(trimSlashes)
    .filter((folder) => folder.startsWith(prefix) && !folder.slice(prefix.length).includes('/'))
    .filter((folder, index, all) => all.indexOf(folder) === index);

  return projectFolders
    .map((folder) => {
      const name = folder.slice(prefix.length);
      const hubBasenames = input.files
        .filter((file) => parentOf(trimSlashes(file)) === folder)
        .map(basenameOf);
      return {
        name,
        folder,
        hub: pickHub(name, hubBasenames),
        cardFolder: `${folder}/${cardSubfolder}`
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The project whose folder contains `activePath` (deepest folder wins). This is
 * how an active note inside a project folder auto-assigns its project — the
 * "if you are inside of a project folder it automatically assigns that project"
 * rule. Returns null when the note is outside every project.
 */
export function detectProjectForPath(
  activePath: string | null | undefined,
  projects: ProjectRef[]
): ProjectRef | null {
  if (!activePath) return null;
  const path = trimSlashes(activePath);
  let best: ProjectRef | null = null;
  for (const project of projects) {
    if (isInsideFolder(path, project.folder) && (!best || project.folder.length > best.folder.length)) {
      best = project;
    }
  }
  return best;
}

/** The `[[wikilink]]` context to stamp on a card so the project board links it. */
export function projectContextLink(project: ProjectRef): string | null {
  return project.hub ? `[[${project.hub}]]` : null;
}
