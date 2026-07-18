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
    ISSUE_PROPERTIES.modified, ISSUE_PROPERTIES.session, ISSUE_PROPERTIES.sessions,
    ISSUE_PROPERTIES.branch, 'tags'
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
 * Live Preview twin of the reading-view bottom launcher: a block widget pinned to
 * the END of the document so the "Start session" bar renders below the note body
 * (and above the editor's own "Linked mentions" footer), matching Reading view.
 */
class LauncherWidget extends WidgetType {
  private readonly layoutObservers = new WeakMap<HTMLElement, ResizeObserver>();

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

  toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'ovk-edit-launch';
    // Atomic, non-editable island so clicks hit the launcher's controls.
    wrap.contentEditable = 'false';
    const file = this.plugin.app.vault.getAbstractFileByPath(this.filePath);
    if (!(file instanceof TFile)) return wrap;
    const frontmatter = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
    wrap.appendChild(this.plugin.buildLauncherBlock(file, frontmatter));
    this.alignShortNoteLauncher(wrap, view);
    return wrap;
  }

  ignoreEvent(): boolean {
    return true;
  }

  /** A new issue is often just its frontmatter plus this launcher. CodeMirror
   * deliberately resets block-widget margins, so CSS cannot make the launcher sit
   * near the bottom of an otherwise empty viewport. Add only the spare viewport
   * height as a widget-local spacer; for a real/scrolling note it is zero. */
  private alignShortNoteLauncher(wrap: HTMLElement, view: EditorView): void {
    let scheduled = false;
    const align = (): void => {
      if (scheduled) return;
      scheduled = true;
      window.setTimeout(() => {
        scheduled = false;
        if (!wrap.isConnected) return;

        const scroller = view.scrollDOM;
        const previous = Number(wrap.dataset.ovkBottomSpacer ?? '0') || 0;
        const rect = wrap.getBoundingClientRect();
        // The previous spacer is part of both rect.bottom and scrollHeight. Remove
        // it conceptually before deciding whether the underlying note is short.
        const naturalBottom = rect.bottom - previous;
        const naturalScrollHeight = scroller.scrollHeight - previous;
        const shortNote = naturalScrollHeight <= scroller.clientHeight + 1;
        const next = shortNote
          ? Math.max(0, Math.round(scroller.getBoundingClientRect().bottom - naturalBottom - 28))
          : 0;

        if (Math.abs(next - previous) < 1) return;
        wrap.dataset.ovkBottomSpacer = String(next);
        if (next > 0) wrap.style.setProperty('margin-top', `${next}px`, 'important');
        else wrap.style.removeProperty('margin-top');
      }, 0);
    };

    const observer = new ResizeObserver(align);
    observer.observe(view.scrollDOM);
    observer.observe(wrap);
    this.layoutObservers.set(wrap, observer);
    align();
  }

  destroy(dom: HTMLElement): void {
    this.layoutObservers.get(dom)?.disconnect();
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
  // natively; Live Preview only dims them, so collapse the block here, *unconditionally*
  // (it never reveals on caret entry — drop to raw **Source** mode to read/edit it).
  //
  // This is a BLOCK replace over whole lines, NOT an inline one. An inline replace that
  // spans line breaks collapses the comment to a single point the caret can land on but
  // not leave — arrow keys go dead "just below the properties" — and it reflows/flashes
  // on edits. A block replace removes the lines from layout entirely, so the caret skips
  // cleanly past the hidden region and nothing flashes.
  const commentRange = agentContextCommentRange(state.doc.toString());
  if (commentRange) {
    const startLine = state.doc.lineAt(commentRange.from);
    const endLine = state.doc.lineAt(commentRange.to);
    const from = startLine.from;
    // End at the START of the line after the comment, so the whole block (including its
    // trailing newline) is covered on line boundaries and the visible body starts clean.
    const to = endLine.number < state.doc.lines
      ? state.doc.line(endLine.number + 1).from
      : state.doc.length;
    if (to > from) builder.add(from, to, Decoration.replace({ block: true }));
  }

  // The session launcher, pinned to the very end of the document so it renders at
  // the bottom of the note — the reading-view twin. Added LAST because the
  // RangeSetBuilder requires ascending positions and this sits at `doc.length`.
  const end = state.doc.length;
  builder.add(end, end, Decoration.widget({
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
      // The agent-context comment is hidden unconditionally, so the caret moving no
      // longer needs a rebuild — only a doc/frontmatter/mode/file change does.
      if (tr.docChanged || refreshed || modeChanged || fileChanged) {
        return buildDecorations(tr.state, plugin);
      }
      return decorations.map(tr.changes);
    },
    provide: (field) => EditorView.decorations.from(field)
  });
}
