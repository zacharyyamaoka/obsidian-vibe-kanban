import { EditorState, RangeSetBuilder, StateEffect, StateField } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, WidgetType } from '@codemirror/view';
import { TFile, editorInfoField, editorLivePreviewField } from 'obsidian';
import type ObsidianVibeKanbanPlugin from './main';
import { agentContextCommentRange } from './core';
import { ISSUE_PROPERTIES } from './types';

/**
 * Live Preview rendering of the "pretty" card. Reading view gets the card from a
 * markdown post-processor, but the editor has no such hook — so for an issue note
 * in Live Preview we add a CodeMirror **block widget** at the top of the document
 * and hide the native Properties widget via CSS.
 *
 * The decorations come from a **StateField**, not a ViewPlugin: CodeMirror forbids
 * block decorations from plugins ("Block decorations may not be specified via
 * plugins") because it must know about layout-affecting decorations before it
 * computes the viewport — returning a block widget from a ViewPlugin throws and
 * the editor fails to open. It is scoped to Live Preview (`editorLivePreviewField`)
 * so **View source** (raw Source mode) still drops to editable YAML + Markdown,
 * and the reused `buildIssueCard` keeps the two modes pixel-identical.
 */

/** Dispatched to an open editor to rebuild its card after an external
 *  (board/frontmatter) change that the editor's own transactions wouldn't see. */
export const refreshCardEffect = StateEffect.define<null>();

function cardSignature(plugin: ObsidianVibeKanbanPlugin, file: TFile): string {
  const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
  const keys = [
    ISSUE_PROPERTIES.id, ISSUE_PROPERTIES.status, ISSUE_PROPERTIES.priority,
    ISSUE_PROPERTIES.workspace, ISSUE_PROPERTIES.agent, ISSUE_PROPERTIES.model,
    ISSUE_PROPERTIES.effort, ISSUE_PROPERTIES.contexts, ISSUE_PROPERTIES.created,
    ISSUE_PROPERTIES.modified, ISSUE_PROPERTIES.session, ISSUE_PROPERTIES.branch, 'tags'
  ];
  return keys.map((key) => JSON.stringify(fm?.[key] ?? null)).join('|');
}

class IssueCardWidget extends WidgetType {
  constructor(
    private readonly plugin: ObsidianVibeKanbanPlugin,
    private readonly filePath: string,
    private readonly signature: string
  ) {
    super();
  }

  eq(other: IssueCardWidget): boolean {
    return other.filePath === this.filePath && other.signature === this.signature;
  }

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'ovk-edit-card';
    // Atomic, non-editable island inside the contenteditable editor so clicks hit
    // the card's buttons instead of placing the caret.
    wrap.contentEditable = 'false';
    const file = this.plugin.app.vault.getAbstractFileByPath(this.filePath);
    if (!(file instanceof TFile)) return wrap;
    const frontmatter = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    const card = this.plugin.buildIssueCard(file, frontmatter, file.path, (button) => {
      // Toggle on the stable `.cm-editor` (view.dom), not the widget, so the
      // reveal survives widget re-renders; CSS keys the native widget off it.
      const shown = view.dom.classList.toggle('ovk-show-properties');
      button.setAttr('aria-pressed', shown ? 'true' : 'false');
      button.toggleClass('is-active', shown);
    });
    if (view.dom.classList.contains('ovk-show-properties')) {
      const button = card.querySelector<HTMLElement>('.ovk-render-top-actions .ovk-render-chip-button');
      button?.setAttr('aria-pressed', 'true');
      button?.addClass('is-active');
    }
    wrap.appendChild(card);
    return wrap;
  }

  ignoreEvent(): boolean {
    // Let button clicks behave as normal DOM events instead of moving the caret.
    return true;
  }
}

/**
 * The session launcher as a block widget at the very END of the document, so in
 * Live Preview the "Start / Resume session" control sits below the note body —
 * exactly where Zach asked for it ("at the bottom of this page"). Shares the same
 * signature so it rebuilds when the session id / branch / effort change.
 */
class LauncherWidget extends WidgetType {
  constructor(
    private readonly plugin: ObsidianVibeKanbanPlugin,
    private readonly filePath: string,
    private readonly signature: string
  ) {
    super();
  }

  eq(other: LauncherWidget): boolean {
    return other.filePath === this.filePath && other.signature === this.signature;
  }

  toDOM(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'ovk-edit-launch';
    wrap.contentEditable = 'false';
    const file = this.plugin.app.vault.getAbstractFileByPath(this.filePath);
    if (!(file instanceof TFile)) return wrap;
    const frontmatter = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    wrap.appendChild(this.plugin.buildLauncherBlock(file, frontmatter));
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorations(state: EditorState, plugin: ObsidianVibeKanbanPlugin): DecorationSet {
  if (!plugin.settings.renderedCardView) return Decoration.none;
  // Live Preview only — raw Source mode stays plain text (the "View source" escape).
  if (!state.field(editorLivePreviewField)) return Decoration.none;
  const file = state.field(editorInfoField)?.file;
  if (!(file instanceof TFile)) return Decoration.none;
  const frontmatter = plugin.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
  if (!plugin.isIssueFrontmatter(frontmatter)) return Decoration.none;

  const signature = cardSignature(plugin, file);
  const builder = new RangeSetBuilder<Decoration>();
  builder.add(0, 0, Decoration.widget({
    widget: new IssueCardWidget(plugin, file.path, signature),
    block: true,
    side: -1
  }));

  // Hide the injected agent-context `%%…%%` pointer. It has to stay in the file — a
  // CLI agent (Claude Code / Codex) reads it off disk as "the note is the prompt" —
  // but the human should never see it in the card. Reading view drops `%%` comments
  // natively; Live Preview only dims them, so collapse the block here. Reveal it while
  // the caret is inside so it stays editable inline (View source shows it raw anyway).
  const docText = state.doc.toString();
  const commentRange = agentContextCommentRange(docText);
  if (commentRange) {
    const caret = state.selection.main;
    const caretInside = caret.from <= commentRange.to && caret.to >= commentRange.from;
    if (!caretInside) {
      // Swallow the blank line(s) after the closing `%%` so the body starts clean.
      let to = commentRange.to;
      while (to < docText.length && docText[to] === '\n') to += 1;
      builder.add(commentRange.from, to, Decoration.replace({}));
    }
  }

  // Launcher at document end (added last so ranges stay in ascending order).
  builder.add(state.doc.length, state.doc.length, Decoration.widget({
    widget: new LauncherWidget(plugin, file.path, signature),
    block: true,
    side: 1
  }));
  return builder.finish();
}

export function issueCardEditorExtension(plugin: ObsidianVibeKanbanPlugin): StateField<DecorationSet> {
  return StateField.define<DecorationSet>({
    create(state) {
      return buildDecorations(state, plugin);
    },
    update(decorations, tr) {
      const refreshed = tr.effects.some((effect) => effect.is(refreshCardEffect));
      const modeChanged = tr.startState.field(editorLivePreviewField) !== tr.state.field(editorLivePreviewField);
      const fileChanged = tr.startState.field(editorInfoField)?.file?.path !== tr.state.field(editorInfoField)?.file?.path;
      // `tr.selection` → the caret moved: rebuild so the agent-context comment reveals
      // when the caret enters it and re-hides when it leaves (the widgets' `eq` keeps
      // their DOM, so this only re-toggles the hide decoration — no card re-render).
      if (tr.docChanged || tr.selection || refreshed || modeChanged || fileChanged) {
        return buildDecorations(tr.state, plugin);
      }
      return decorations.map(tr.changes);
    },
    provide: (field) => EditorView.decorations.from(field)
  });
}
