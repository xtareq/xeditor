import {
  Component, ElementRef, NgZone, OnDestroy, effect, inject, input, output, untracked, viewChild
} from '@angular/core';
import { Compartment, EditorState, Extension, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, keymap, placeholder
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentLess, indentMore, redo, undo } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';

export interface EditorDoc { id: string; content: string; placeholder: string; }
export interface TextRange { from: number; to: number; }

// ── Find highlighting ───────────────────────────────────────────────────────
// Only the visible lines are searched and decorated, so this costs the same on any file size.

const setFindRegex = StateEffect.define<RegExp | null>();
const findRegex = StateField.define<RegExp | null>({
  create: () => null,
  update: (value, tr) => tr.effects.reduce((v, e) => e.is(setFindRegex) ? e.value : v, value),
});

const matchMark = Decoration.mark({ class: 'fr-match' });
const currentMark = Decoration.mark({ class: 'fr-match fr-match-current' });

const findHighlighter = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) { this.decorations = this.build(view); }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged || u.selectionSet
      || u.startState.field(findRegex) !== u.state.field(findRegex)) {
      this.decorations = this.build(u.view);
    }
  }
  private build(view: EditorView): DecorationSet {
    const regex = view.state.field(findRegex);
    if (!regex) return Decoration.none;
    const { doc, selection } = view.state;
    const marks = [];
    let done = 0;
    for (const range of view.visibleRanges) {
      const from = Math.max(done, doc.lineAt(range.from).from);
      const to = doc.lineAt(range.to).to;
      if (from >= to) continue;
      for (const m of doc.sliceString(from, to).matchAll(regex)) {
        const start = from + m.index;
        const end = start + m[0].length;
        const current = selection.main.from === start && selection.main.to === end;
        marks.push((current ? currentMark : matchMark).range(start, end));
      }
      done = to;
    }
    return Decoration.set(marks);
  }
}, { decorations: v => v.decorations });

/**
 * Plain-text editor backed by CodeMirror. Only the lines on screen exist in the DOM,
 * which keeps scrolling and typing fast on very large files. Each document keeps its
 * own undo history, selection and scroll position while its tab is open.
 */
@Component({
  selector: 'app-editor',
  standalone: true,
  template: `<div #host class="host"></div>`,
  styles: [`
    :host { display: block; min-width: 0; min-height: 0; }
    .host { height: 100%; }
  `],
})
export class EditorComponent implements OnDestroy {
  doc = input.required<EditorDoc>();
  fontSize = input(14);
  color = input('');
  mono = input(true);
  /** Fires on every document change; read the content with text(). */
  edited = output<void>();

  private host = viewChild.required<ElementRef<HTMLElement>>('host');
  private zone = inject(NgZone);
  private view: EditorView | null = null;
  private currentId: string | null = null;
  private sessions = new Map<string, { state: EditorState; scroll: StateEffect<unknown> }>();
  private look = new Compartment();

  constructor() {
    effect(() => {
      const doc = this.doc();
      this.host();
      if (doc.id !== this.currentId) untracked(() => this.show(doc));
    });
    effect(() => {
      const theme = this.theme();
      this.view?.dispatch({ effects: this.look.reconfigure(theme) });
    });
  }

  ngOnDestroy() { this.view?.destroy(); }

  // ── Document access ───────────────────────────────────────────────────────

  text(): string { return this.view?.state.doc.toString() ?? ''; }
  length(): number { return this.view?.state.doc.length ?? 0; }
  lineCount(): number { return this.view?.state.doc.lines ?? 1; }
  focus() { this.view?.focus(); }

  /** Drop the saved history and scroll position of a closed tab. */
  forget(id: string) { this.sessions.delete(id); }

  // ── Editing commands ──────────────────────────────────────────────────────

  undo() { if (this.view) { undo(this.view); this.focus(); } }
  redo() { if (this.view) { redo(this.view); this.focus(); } }

  selectAll() {
    this.view?.dispatch({ selection: { anchor: 0, head: this.length() } });
    this.focus();
  }

  selection(): TextRange {
    const main = this.view?.state.selection.main;
    return { from: main?.from ?? 0, to: main?.to ?? 0 };
  }

  selectedText(): string {
    const { from, to } = this.selection();
    return this.view?.state.sliceDoc(from, to) ?? '';
  }

  insert(text: string) {
    if (!this.view) return;
    this.view.dispatch(this.view.state.replaceSelection(text), { scrollIntoView: true, userEvent: 'input' });
    this.focus();
  }

  /** Replace one range and leave the cursor after the inserted text. */
  insertAt(range: TextRange, insert: string) {
    this.view?.dispatch({
      changes: { ...range, insert },
      selection: { anchor: range.from + insert.length },
      userEvent: 'input.replace',
    });
  }

  replace(changes: (TextRange & { insert: string })[]) {
    this.view?.dispatch({ changes, userEvent: 'input.replace' });
  }

  // ── Find ──────────────────────────────────────────────────────────────────

  highlight(regex: RegExp | null) {
    this.view?.dispatch({ effects: setFindRegex.of(regex) });
  }

  reveal(range: TextRange) {
    this.view?.dispatch({
      selection: { anchor: range.from, head: range.to },
      effects: EditorView.scrollIntoView(range.from, { y: 'center' }),
    });
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private show(doc: EditorDoc) {
    // Outside Angular: the editor's own scroll/mouse handling must not trigger change detection.
    this.zone.runOutsideAngular(() => {
      if (this.view && this.currentId) {
        this.sessions.set(this.currentId, { state: this.view.state, scroll: this.view.scrollSnapshot() });
      }
      this.currentId = doc.id;
      const session = this.sessions.get(doc.id);
      const state = session?.state ?? EditorState.create({ doc: doc.content, extensions: this.extensions(doc) });
      if (this.view) this.view.setState(state);
      else this.view = new EditorView({ state, parent: this.host().nativeElement });

      const effects: StateEffect<unknown>[] = [this.look.reconfigure(this.theme()), setFindRegex.of(null)];
      if (session) effects.push(session.scroll);
      this.view.dispatch({ effects });
      this.view.focus();
    });
  }

  private theme(): Extension {
    return EditorView.theme({
      '&': { fontSize: `${this.fontSize()}px`, color: this.color() },
      '.cm-scroller': { fontFamily: this.mono() ? 'var(--font-mono)' : 'var(--font-ui)' },
    });
  }

  private extensions(doc: EditorDoc): Extension {
    return [
      history(),
      keymap.of([
        {
          key: 'Tab',
          run: v => {
            if (!v.state.selection.main.empty) return indentMore(v);
            v.dispatch(v.state.replaceSelection('    '), { scrollIntoView: true, userEvent: 'input' });
            return true;
          },
          shift: indentLess,
        },
        ...historyKeymap,
        ...defaultKeymap,
      ]),
      EditorState.tabSize.of(4),
      indentUnit.of('    '),
      EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': 'Editor' }),
      placeholder(doc.placeholder),
      findRegex,
      findHighlighter,
      this.look.of([]),
      EditorView.updateListener.of(u => {
        if (u.docChanged) this.zone.run(() => this.edited.emit());
      }),
    ];
  }
}
