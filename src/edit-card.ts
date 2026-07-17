import { RangeSetBuilder, StateEffect } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from '@codemirror/view';
import { TFile, editorInfoField, editorLivePreviewField } from 'obsidian';
import type ObsidianVibeKanbanPlugin from './main';
import { ISSUE_PROPERTIES } from './types';

/**
 * Live Preview rendering of the "pretty" card. Reading view gets the card from a
 * markdown post-processor, but the editor has no such hook — so for an issue note
 * in Live Preview we add a CodeMirror **block widget** at the top of the document
 * and hide the native Properties widget via CSS. It is scoped to Live Preview
 * (`editorLivePreviewField`), so **View source** (raw Source mode) still drops to
 * editable YAML + Markdown, and the reused `buildIssueCard` keeps the two modes
 * pixel-identical.
 */

/** Dispatched to an open editor to rebuild its card after an external
 *  (board/frontmatter) change that CodeMirror's own update cycle wouldn't see. */
export const refreshCardEffect = StateEffect.define<void>();

function cardSignature(plugin: ObsidianVibeKanbanPlugin, file: TFile): string {
  const fm = plugin.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
  const keys = [
    ISSUE_PROPERTIES.id, ISSUE_PROPERTIES.status, ISSUE_PROPERTIES.priority,
    ISSUE_PROPERTIES.workspace, ISSUE_PROPERTIES.agent, ISSUE_PROPERTIES.model,
    ISSUE_PROPERTIES.effort, ISSUE_PROPERTIES.contexts, ISSUE_PROPERTIES.created,
    ISSUE_PROPERTIES.modified, 'tags'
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

function buildDecorations(view: EditorView, plugin: ObsidianVibeKanbanPlugin): DecorationSet {
  const dbg = (stage: string, extra?: Record<string, unknown>): void => {
    (window as unknown as { __ovkEditDebug?: unknown }).__ovkEditDebug = { stage, ...extra };
  };
  if (!plugin.settings.renderedCardView) { dbg('setting-off'); return Decoration.none; }
  // Live Preview only — raw Source mode stays plain text (the "View source" escape).
  if (!view.state.field(editorLivePreviewField)) { dbg('not-live-preview'); return Decoration.none; }
  const file = view.state.field(editorInfoField)?.file;
  if (!(file instanceof TFile)) { dbg('no-file'); return Decoration.none; }
  const frontmatter = plugin.app.metadataCache.getFileCache(file)?.frontmatter as Record<string, unknown> | undefined;
  if (!plugin.isIssueFrontmatter(frontmatter)) { dbg('not-issue', { path: file.path, marker: frontmatter?.['vibe-kanban'] ?? null }); return Decoration.none; }
  dbg('rendered', { path: file.path });

  const builder = new RangeSetBuilder<Decoration>();
  builder.add(0, 0, Decoration.widget({
    widget: new IssueCardWidget(plugin, file.path, cardSignature(plugin, file)),
    block: true,
    side: -1
  }));
  return builder.finish();
}

export function issueCardEditorExtension(plugin: ObsidianVibeKanbanPlugin) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildDecorations(view, plugin);
      }

      update(update: ViewUpdate): void {
        const refreshed = update.transactions.some((tr) => tr.effects.some((effect) => effect.is(refreshCardEffect)));
        const modeChanged = update.state.field(editorLivePreviewField) !== update.startState.field(editorLivePreviewField);
        const fileChanged = update.state.field(editorInfoField)?.file?.path !== update.startState.field(editorInfoField)?.file?.path;
        if (update.docChanged || update.viewportChanged || refreshed || modeChanged || fileChanged) {
          this.decorations = buildDecorations(update.view, plugin);
        }
      }
    },
    { decorations: (value) => value.decorations }
  );
}
