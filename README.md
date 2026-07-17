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

For reliable native creation, use a literal `file.inFolder("...")` Base filter for the project’s card folder. The view explicitly writes the current-note context because dynamic `this.*` filters cannot always be reverse-inferred by Bases when a new note is created.

## File model

New issues default to `Projects/Obsidian Vibe Kanban/Issues/`. They are standard notes with these portable properties:

- `vibe-kanban: issue`, `vibe-id`, `vibe-status`, `vibe-priority`, and `vibe-order`
- `vibe-contexts`, `tags`, and `vibe-workspace`
- `vibe-agent`, `vibe-model`, `vibe-effort`
- `vibe-parent`, `vibe-related`, `date created`, and `date modified`

The command palette can turn the active Markdown note into an issue. Nothing depends on an external service: disabling the plugin leaves every card readable and editable as normal Markdown.

## Interaction model

- Base toolbar controls provide the authoritative filter, search, sort, grouping, and multiple-view workflow.
- Click a card to open its ordinary Markdown note, with normal modifier-key pane behavior—there is no in-board inspector.
- Reading view adds a compact issue header above the normal note body. **View source** switches back to plain YAML and Markdown.
- Dragging updates the configured frontmatter status property. Rank/order updates are deliberately enabled only when the Base explicitly sorts by that order property.
- **New issue** remains in the board header, and each column has a compact top-edge `+` action—no bottom-of-stack control to hunt for. Both use Obsidian’s native Base creation flow, so folder/template behavior stays inside the ecosystem. The view adds issue metadata and context defaults in the frontmatter processor.
- Record workspace, agent, model, and effort alongside the issue; the board still does not silently launch a CLI.

The former fenced `vibe-kanban` block and standalone board tab are intentionally not the primary UI anymore. Existing card notes and their YAML schema remain compatible.

Agent execution is deliberately an extension seam, not a hidden side effect. The original project brief marks that integration TBD; the current plugin preserves all the planning context needed to add an explicit runner later.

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
