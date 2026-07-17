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
- Click a card to open its ordinary Markdown note, with normal modifier-key pane behavior—there is no in-board inspector.
- Reading view adds a compact issue header above the normal note body. **View source** switches back to plain YAML and Markdown.
- Dragging updates the configured frontmatter status property. Rank/order updates are deliberately enabled only when the Base explicitly sorts by that order property.
- **New issue** remains in the board header, and each column has a compact top-edge `+` action—no bottom-of-stack control to hunt for. Both use Obsidian’s native Base creation flow, so folder/template behavior stays inside the ecosystem. The view adds issue metadata and context defaults in the frontmatter processor.
- Record workspace, agent, model, and effort alongside the issue; the board still does not silently launch a CLI.

The former fenced `vibe-kanban` block and standalone board tab are intentionally not the primary UI anymore. Existing card notes and their YAML schema remain compatible.

## AI session dock (bring your own AI)

Vibe Kanban is deliberately **AI-agnostic** — it bundles no model. Its value is the context substrate and the agent-handoff protocol; the AI is whatever you plug in (a CLI like Claude Code or Codex today, an in-app copilot later). The card note is the contract between them.

- Every card has a small **AI** button (footer), the issue note's Reading-view header has an **AI session** button beside **View source**, and the Command Palette exposes **Open AI session for the active issue** (assignable in **Settings → Hotkeys**).
- All three reveal one **right-sidebar dock** loaded with that card — the seamless card ⇄ session switch. The dock shows the card's context strip, fire-and-forget **Set status** controls (for the "check the cards in review" loop), and the exact **context the AI receives**.
- That context is a deterministic brief (`buildIssuePrompt` in `core.ts`): identity, card facts, and a **protocol** section telling any agent it is working a Kanban card and to write back `vibe-status`, a one-line `vibe-description`, and a `vibe-preview`. **Copy agent prompt** puts it on the clipboard for a CLI; a future copilot can render into the same dock.

No AI runs from the board itself. Opening a session never launches a process or grants repository access — it only surfaces context. This keeps the runner an explicit, opt-in extension seam (the project brief marks the *engine* choice TBD) while the link between a card and its session is real today.

## Develop and validate

```bash
cd 'Projects/Obsidian Vibe Kanban/plugin'
npm install
npm run verify
```

`npm run verify` type-checks, runs the focused core behavior tests, and builds directly to `.obsidian/plugins/obsidian-vibe-kanban/`. Reload it in the running app with:

```bash
obsidian plugin:reload id=obsidian-vibe-kanban
```

## Related

- [[PROJECT - Obsidian Vibe Kanban]]
- [[Vibe Kanban (SOFTWARE)]]
- [[C - File first software]]
