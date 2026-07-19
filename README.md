---
familiarity: Created by AI
---

# Obsidian Vibe Kanban

An Obsidian-native, file-first project board inspired by the interaction model of [[Vibe Kanban (SOFTWARE)]]. Every card is an ordinary Markdown note; the board is a view over YAML properties and wiki-links, not a separate database.

## Use it

The installed plugin ID is `obsidian-vibe-kanban`. Create or open an Obsidian Base, then choose **Vibe Kanban** from the Base layout menu. The plugin does not run a second query layer: the Base itself owns filters, formulas, sort, limit, and visible properties.

The project’s working example is [[Obsidian Vibe Kanban.base]]:

- **Kanban** is the full project-card folder view.
- **Linked to this note** adds the native Bases `file.hasLink(this.file)` filter, so the same Base can be embedded as a local queue.
- **Plain data** is the normal table escape hatch over the same Markdown notes.

Embed a selected Base view in any note with normal Obsidian syntax:

````markdown
![[My Project Kanban.base#Linked to this note]]
````

### Fast board commands

- **Obsidian Vibe Kanban: Create new board…** opens a short setup dialog for the Base and card folders, then opens the new Base in a separate Obsidian window on desktop.
- **Obsidian Vibe Kanban: Insert board in current note** creates or reuses `Kanban cards.base` and `Kanban cards/` beside the current note, then inserts its `Linked to this note` embed at the cursor. New cards link back to that note, so the inline board is automatically local to its page.

Both commands are available in the Command Palette and can be assigned in **Settings → Hotkeys**. They intentionally do not claim global defaults, so they cannot steal an existing shortcut.

For reliable native creation, use a literal `file.inFolder("...")` Base filter for the project’s card folder. The view explicitly writes the current-note context because dynamic `this.*` filters cannot always be reverse-inferred by Bases when a new note is created.

## File model

New issues default to `Projects/Obsidian Vibe Kanban/Issues/`. They are standard notes with these portable properties:

- `vibe-kanban: issue`, `vibe-id`, `vibe-status`, `vibe-priority`, and `vibe-order`
- `vibe-contexts`, `tags`, and `vibe-workspace`
- `vibe-agent`, `vibe-model`, `vibe-effort`
- `vibe-parent`, `vibe-related`, `vibe-description`, `vibe-preview`, `date created`, and `date modified`

The command palette can turn the active Markdown note into an issue. Nothing depends on an external service: disabling the plugin leaves every card readable and editable as normal Markdown.

## Card content preview

Each card carries a compact, representative preview of its work — the “white box” view — so the board is scannable without opening every note. The card keeps the essentials small: priority marker, id, title, a short description, tags, and the agent/effort footer. The preview is one extra row:

- **Image** → a thumbnail. If the note embeds or links an image (`![[shot.png]]`), the card shows it.
- **File** → a labelled chip. Otherwise the first attached non-note file (`build.log`, `report.json`, a PDF) shows as an icon + filename.
- **Nothing** → the card stays exactly as small as before. No attachment, no preview block.

Detection order, highest priority first:

1. `vibe-preview` — an explicit override in frontmatter, e.g. `vibe-preview: "[[result.png]]"`.
2. An embedded image in the body.
3. A linked image in the body.
4. Any other attached file.

Other notes (`.md`) and Bases (`.base`) are never used as a preview — they are the card, not its content.

`vibe-description` is the card’s short summary line. Leave it blank and the card falls back to the note’s first body line; you (or an agent, when it finishes work) can fill in a curated one-liner. Both properties are seeded blank on new cards so they show up in the note’s properties for editing.

## Interaction model

- Base toolbar controls provide the authoritative filter, search, sort, grouping, and multiple-view workflow.
- **Single-click selects** a card (so you can drag or act on it) without navigating; **double-click opens** its ordinary Markdown note in the same window, so the back arrow returns you to the board; **Ctrl/Cmd-click opens** it in a separate window. There is no in-board inspector.
- **Rendered card ("pretty mode").** In Reading view an issue note draws a clean, Vibe Kanban-style card in place of the raw property list: an ID chip (click to copy a `[[wikilink]]`), status/priority/workspace/agent pills, clickable contexts and `#tags`, an **AI session** panel, and a *Created/Updated* footer — then the normal note body. Nothing is hidden: the **Properties** button re-reveals Obsidian's native, editable property list inline, and **View source** opens plain YAML + Markdown. Live Preview and Source are untouched. Turn the whole thing off with **Settings → Obsidian Vibe Kanban → Rendered card view**.
- The card's AI panel surfaces any linked `(CHAT)` transcript as a chip (quick jump to the associated chat) and a **Continue chat** button that opens the AI dock — a placeholder seam until the native AI view lands.
- Dragging updates the configured frontmatter status property. Rank/order updates are deliberately enabled only when the Base explicitly sorts by that order property.
- **New issue** remains in the board header, and each column has a compact top-edge `+` action—no bottom-of-stack control to hunt for. Creating a card writes a clean issue note directly into the Base’s folder (resolved from existing cards, or the Base’s `file.inFolder(...)` scope for an empty board) and opens it — no centered “new note” popover. By default it opens in the same window; toggle **Settings → Obsidian Vibe Kanban → Open new cards in a new window** to open each new card in its own window instead.
- Record workspace, agent, model, and effort alongside the issue; the board still does not silently launch a CLI.

The former fenced `vibe-kanban` block and standalone board tab are intentionally not the primary UI anymore. Existing card notes and their YAML schema remain compatible.


## Upstream workbench, triage, and durable runners

The 2026-07 upstream port adds two first-class navigation surfaces without changing the file-first model:

- **Workbench** — open from a rendered issue, board-card action, or **Open workbench for the active issue**. Its five tabs are **Overview**, **Changes**, **Processes**, **Relations**, and **Pull request**.
- **Workspace triage** — open from the left-ribbon panel icon or **Open global workspace triage**. It groups every active card across projects into needs-attention, blocked, working, review, and active queues.

Workbench capabilities include repository/target-branch discovery, real isolated Git worktrees, read-only status/conflicts, changed-file and normalized agent-task telemetry, structured diffs, local inline review comments, searchable process logs, sub-issue progress and typed relationships, and `gh`-backed PR/review-comment flows. Git or forge writes always show the exact command and require confirmation; the plugin never synthesizes force-push, reset, clean, branch deletion, or worktree removal.

Claude Code and Codex turns use the same detached worker boundary in bypass or supervised mode. The card stores the provider-native Claude session/Codex thread separately from its transcript ID, so UI restarts preserve context, queued follow-ups, approvals, cancellation, selected models, and terminal attention state. Completed turns can raise local notices, desktop notifications, and sound according to Settings; quiet mode suppresses only those side effects, not durable card state.

Additional portable issue properties include `vibe-repository`, `vibe-target-branch`, `vibe-worktree`, `vibe-pull-request`, `vibe-needs-attention`, `vibe-attention-reason`, `vibe-blocked-by`, `vibe-blocks`, duplicate relationships, Base-filterable blocked/count projections, `vibe-profile`, and `vibe-archived`. Reusable agent profiles and prompt tags live in plugin settings; image attachments remain separate from the existing `[[` / `@` note-context workflow.

## Hidden agent context (copy a card, say "implement this")

A common workflow is to copy a card's file path and tell a CLI agent — Claude Code or Codex — *"implement this: `<path>`"*. The agent reads the raw note off disk, so the plugin writes a **hidden pointer** into every card: the `vibe-agent-context` **frontmatter property**, whose value is wrapped in an Obsidian `%%…%%` comment. It lives in the frontmatter — not the note body — so editing (or aggressively deleting) the body can't remove it, yet it stays out of the way (the rendered card only shows whitelisted fields) and is plain text a CLI agent sees. Rather than repeat the full instructions on every card, the pointer names **one editable protocol note** — the "kanban context prompt" — so you change how every agent works in a single place.

- **The protocol note.** `Settings → Obsidian Vibe Kanban → Agent context note` (default `Projects/Obsidian Vibe Kanban/Kanban Agent Context.md`) is created automatically the first time a card needs it. It tells an agent to: **move the card to In progress** (`vibe-status: in-progress`), do the work, **append an `AI Response` summary** to the bottom of the card (a dated `--- … ---` block, leaving room for you to reply below), then **move it to In review** (`vibe-status: review`). Edit that note to change the protocol — every card follows it.
- **On each card.** New cards (the modal *New issue*, a board's **+** quick-add, and *Make the active note an issue*) get the `vibe-agent-context` property automatically. It is skipped from excerpts/previews, so it never becomes the card's summary line. Toggle it with **Settings → Obsidian Vibe Kanban → Inject agent context into cards**.
- **Backfill and migrate.** The Command Palette has **Add agent context to all issue cards** (adds the property to existing cards that lack it, and migrates any legacy body `%%…%%` comment into the property — idempotent) and **Open the agent context note** (creates it if missing). In the rendered "pretty mode" card, a small **Protocol** link beside *AI session* opens the same note.

Implementation: pure, unit-tested helpers in `core.ts` (`hiddenAgentContext`, `insertAgentContextIntoNote`, `hasAgentContext`, `defaultAgentContextBody`); injection at every card-creation seam in `issue-store.ts` / `bases-board.ts`; note creation and commands in `main.ts`.

## AI sessions (manage and resume)

Vibe Kanban's headline job is **managing AI sessions** and letting you **seamlessly return** to the one for a card. That is inherently coupled to the specific AI — you resume a Claude Code session differently from a Codex one — so each agent has a small first-class adapter (`agent-session.ts`) behind one *start / resume* verb. Several agents coexist; no single model is bundled or hard-wired.

- **The card owns a resumable session.** The first time you start a Claude Code session from a card, a session id is generated and stored in `vibe-session`, and the agent is launched with `claude --session-id <id>`. After that, **Resume session** always reopens that exact conversation with `claude --resume <id>` in the card's `vibe-workspace`. Codex resumes with `codex resume <id>` (or `--last`).
- **One button, three places.** Every card has a small **AI** button (footer), the issue note's Reading-view header has an **AI session** button, and the Command Palette has **Open AI session for the active issue** and **Resume (or start) the active issue's AI session** (assignable in **Settings → Hotkeys**). The dock's primary action is **Resume session** (or **Start session** when the card is not yet bound).
- **The dock** shows the card's context strip (status · agent/model/effort · workspace · a session chip when bound), fire-and-forget **Set status** controls (the "check the cards in review" loop), and the exact **context the AI receives** — a deterministic brief (`buildIssuePrompt` in `core.ts`) whose **protocol** section tells the agent to write back `vibe-status`, a one-line `vibe-description`, and a `vibe-preview`. **Copy prompt** is the fallback for a cloud/other agent.
- **How the session opens.** On desktop the interactive session runs in a terminal at the workspace (Linux default: `gnome-terminal`; set a `{cmd}`/`{cwd}` template under **Settings → Obsidian Vibe Kanban → Terminal command** for another terminal or platform). If a terminal can't be spawned, the exact `cd <workspace> && claude --resume <id>` command is copied to the clipboard — never a dead end.

Starting a session launches a process in the card's workspace (that is the point); resuming never starts a second one. The **engine** stays bring-your-own — the plugin drives your installed CLI rather than embedding a model — but the *link* between a card and its live, resumable session is real: verified end-to-end (start-by-id then resume-by-id round-trips against a real Claude Code session on disk).

## Chat context (`[[` / `@`)

The agent chat borrows obsidian-copilot's side-integrations and Cursor's context UX so adding a note as context is a keystroke, not a detour.

- **`[[` or `@` in the composer** opens a fuzzy **note picker** (recency-first when empty, best-basename-match as you type). `↑`/`↓` move, `Enter`/`Tab` accept, `Esc` dismisses. Accepting inserts a real `[[wikilink]]`.
- **Context chips.** An accepted note is pinned as a removable chip above the composer. **+ Add context** opens a full fuzzy picker over every note; **Current note** attaches whatever is open in the main pane; the command **Add current note to agent context** does the same (bind a hotkey in **Settings → Hotkeys**).
- **What the agent gets.** On send, each attached note is handed to the agent by absolute path (so a filesystem-capable CLI reads it from any working directory), announced **once** (a check marks it sent), and any `[[links]]` you type inline in a message count as context too. Notes you `[[`-link when starting a new session are recorded as the card's `vibe-contexts`.
- **Rendering.** Both your messages and the agent's render as Markdown, so `[[wikilinks]]` are clickable in the panel. Pure logic (trigger detection, ranking, link extraction, context-block assembly) lives in `core.ts`; the picker is `mention-suggest.ts`.

## Develop and validate

```bash
git clone https://github.com/zacharyyamaoka/obsidian-vibe-kanban.git
cd obsidian-vibe-kanban
npm install

# Point the build at your vault's plugin dir (once per machine):
echo '/path/to/your/vault/.obsidian/plugins/obsidian-vibe-kanban' > .ovk-install-dir

npm run verify
```

`npm run verify` type-checks, runs the focused core behavior tests, and builds the
plugin to the deploy target. The target is resolved in this order (see `esbuild.config.mjs`):

1. `OVK_INSTALL_DIR` env var — an isolated test vault (used by the `/headless-obsidian` workflow).
2. the git-ignored `.ovk-install-dir` file — your live vault's `.obsidian/plugins/obsidian-vibe-kanban/`.
3. `./dist` — safe default for a fresh clone or CI.

After a build, reload it in the running app with:

```bash
obsidian plugin:reload id=obsidian-vibe-kanban
```

## Related

- [[PROJECT - Obsidian Vibe Kanban]]
- [[Vibe Kanban (SOFTWARE)]]
- [[C - File first software]]
