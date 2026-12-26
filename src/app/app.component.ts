import {
  Component, signal, computed, ElementRef, inject, OnInit, OnDestroy, HostListener, viewChild,
  Injector, afterNextRender
} from '@angular/core';
import { TitlebarComponent } from './titlebar';
import { SettingsModalComponent, AppSettings, DEFAULT_SETTINGS } from './settings-modal.component';
import { CloseConfirmModalComponent } from './close-confirm-modal.component';
import { EditorComponent, TextRange } from './editor.component';
import { invoke } from '@tauri-apps/api/core';
import { save, open } from '@tauri-apps/plugin-dialog';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Store } from '@tauri-apps/plugin-store';
import { open as OpenShell } from '@tauri-apps/plugin-shell';
import { marked, Renderer } from 'marked';
import hljs from 'highlight.js/lib/common';

interface JournalTab {
  id: string;
  title: string;
  content: string;
  createdAt: Date;
  updatedAt: Date;
  wordCount: number;
  pinned: boolean;
  fileType: string;
  diskPath: string | null;
  fontSize: number;
  /** Has edits not yet written to diskPath (or never saved to disk). */
  dirty: boolean;
  /** Line ending and byte order mark of the file on disk; content always uses \n. */
  eol: '\n' | '\r\n';
  bom: boolean;
}

interface FileData { content: string; bom: boolean; converted: boolean; }

/** Documents above this length (in characters) are processed and autosaved less often. */
const LARGE_DOC = 1_000_000;
/** Above this length, a saved file's text is left out of the session and re-read from disk at startup. */
const SESSION_TEXT_LIMIT = 100_000;
/** Markdown blocks per preview chunk. */
const PREVIEW_CHUNK = 40;

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [TitlebarComponent, EditorComponent, SettingsModalComponent, CloseConfirmModalComponent],
  templateUrl: "./app.component.html",
  styleUrl: "./app.component.css"
})
export class AppComponent implements OnInit, OnDestroy {

  tabs = signal<JournalTab[]>([]);
  activeTabId = signal<string | null>(null);
  charCount = signal(0);
  lineCount = signal(1);
  activeColor = signal<string>('rgba(255,255,255,0.92)');
  editorMode = signal<'edit' | 'preview' | 'split'>('split'); // ← default split
  previewChunks = signal<string[]>([]);
  contextMenu = signal<{ x: number; y: number; editable: boolean; selected: string } | null>(null);
  /** Short message shown in the status bar, e.g. a failed save. */
  notice = signal<{ text: string; error: boolean } | null>(null);
  settingsOpen = signal(false);
  settings = signal<AppSettings>({ ...DEFAULT_SETTINGS });
  tabListDropdownOpen = signal(false);
  newFileMenuOpen = signal(false);

  // ── Close confirm modal ───────────────────────────────────────────────────
  closeConfirm = signal<{
    visible: boolean;
    tabId: string;
    tabTitle: string;
    hasDiskPath: boolean;
    hasContent: boolean;
  } | null>(null);

  // ── Find & Replace ────────────────────────────────────────────────────────
  findReplaceOpen = signal(false);
  findQuery = signal('');
  replaceQuery = signal('');
  findMatchCase = signal(false);
  findWholeWord = signal(false);
  findCount = signal(0);
  /** Zero-based index of the selected match, or -1. */
  findCurrentIndex = signal(-1);

  private editor = viewChild(EditorComponent);
  private store!: Store;
  private sessionLoaded = false;
  private saveTimer: any;
  private noticeTimer: any;
  private el = inject(ElementRef);
  private injector = inject(Injector);

  /** Run once the pending state changes are in the DOM. Angular batches renders, so setTimeout can be too early. */
  private afterRender(fn: () => void) { afterNextRender(fn, { injector: this.injector }); }

  // ── Computed ──────────────────────────────────────────────────────────────

  activeTab = computed(() => this.tabs().find(t => t.id === this.activeTabId()) ?? null);
  fontSize = computed(() => this.activeTab()?.fontSize ?? 14);
  isMarkdown = computed(() => this.isMdFile(this.activeTab()?.fileType ?? ''));
  showEditor = computed(() => !this.isMarkdown() || this.editorMode() !== 'preview');
  showPreview = computed(() => this.isMarkdown() && this.editorMode() !== 'edit');
  editorDoc = computed(() => {
    const tab = this.activeTab()!;
    return {
      id: tab.id,
      content: tab.content,
      placeholder: this.isMdFile(tab.fileType) ? 'Write markdown…' : 'Start writing…',
    };
  });
  // Pinned tabs first, then unpinned — for the top tab bar
  orderedTabs = computed(() => [
    ...this.tabs().filter(t => t.pinned),
    ...this.tabs().filter(t => !t.pinned),
  ]);

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async ngOnInit() {
    this.setupMarked();
    this.registerCloseHandler();
    this.store = await Store.load('journal.json', { defaults: {}, autoSave: true });
    await this.loadSettings();
    await this.loadFromStorage();
    this.registerFileOpenListener();
    await this.checkPendingFile();
  }

  private async checkPendingFile() {
    try {
      const path = await invoke<string | null>('get_pending_file');
      if (path) await this.openFileFromPath(path);
    } catch (e) {
      console.error('checkPendingFile error:', e);
    }
  }

  /** Write the session to app storage before the window goes away, so no recent edit is lost. */
  private async registerCloseHandler() {
    await getCurrentWindow().onCloseRequested(async () => {
      if (!this.sessionLoaded) return;
      await this.saveToStorage();
      await this.store.save().catch(e => console.error('store save error:', e));
    });
  }

  ngOnDestroy() { this.flushPendingEdit(); clearTimeout(this.saveTimer); }

  // ── File open listener (CLI arg / single instance passthrough) ────────────

  private async registerFileOpenListener() {
    await listen<string>('open-file', async (event) => {
      const path = event.payload;
      if (!path) return;

      await this.openFileFromPath(path);
    });
  }

  // ── Tab management ────────────────────────────────────────────────────────

  toggleTabListDropdown() { this.tabListDropdownOpen.update(v => !v); this.newFileMenuOpen.set(false); }
  closeTabListDropdown() { this.tabListDropdownOpen.set(false); }
  toggleNewFileMenu() { this.newFileMenuOpen.update(v => !v); this.tabListDropdownOpen.set(false); }
  closeNewFileMenu() { this.newFileMenuOpen.set(false); }

  newTabOfType(type: 'txt' | 'md') {
    this.newFileMenuOpen.set(false);
    this.newTab(type);
  }

  setEditorMode(mode: 'edit' | 'preview' | 'split') {
    this.flushPendingEdit();
    if (mode === 'preview') this.closeFindReplace();
    this.editorMode.set(mode);
    this.renderMarkdown();
    if (mode !== 'preview') this.afterRender(() => this.editor()?.focus());
  }

  private createTab(fields: Partial<JournalTab>): JournalTab {
    return {
      id: crypto.randomUUID(), title: '', content: '',
      createdAt: new Date(), updatedAt: new Date(), wordCount: 0, pinned: false,
      fileType: 'txt', diskPath: null, fontSize: this.settings().fontSize,
      dirty: false, eol: '\n', bom: false,
      ...fields,
    };
  }

  newTab(fileType: 'txt' | 'md' = 'txt') {
    const tab = this.createTab({ fileType });
    this.tabs.update(t => [...t, tab]);
    if (fileType === 'md' && this.editorMode() === 'preview') this.editorMode.set('split');
    this.setActive(tab.id);
  }

  setActive(id: string) {
    this.flushPendingEdit();
    if (this.activeTabId() !== id) this.closeFindReplace();
    this.activeTabId.set(id);
    const tab = this.activeTab();
    if (!tab) return;
    this.updateStats(tab.content);
    this.renderMarkdown();
    this.afterRender(() => {
      const tabEl = this.el.nativeElement.querySelector(`.tab[data-id="${id}"]`);
      tabEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const preview = this.el.nativeElement.querySelector('.preview-pane');
      if (preview) preview.scrollTop = 0;
    });
  }

  /** Move to the next (1) or previous (-1) tab, wrapping around. */
  private cycleTab(step: number) {
    const tabs = this.orderedTabs();
    if (tabs.length < 2) return;
    const i = tabs.findIndex(t => t.id === this.activeTabId());
    this.setActive(tabs[(i + step + tabs.length) % tabs.length].id);
  }

  closeTab(id: string, e?: Event) {
    e?.stopPropagation();
    this.flushPendingEdit();
    const tab = this.tabs().find(t => t.id === id);
    if (!tab) return;

    // Case 1: empty & never saved — close silently, nothing to lose
    if (!tab.content.trim() && !tab.diskPath) {
      this.doCloseTab(id);
      return;
    }

    // Case 2: file exists on disk AND no unsaved changes — close silently
    if (tab.diskPath && !tab.dirty) {
      this.doCloseTab(id);
      return;
    }

    // Case 3: has unsaved changes — show confirm modal
    this.closeConfirm.set({
      visible: true,
      tabId: id,
      tabTitle: tab.title || 'Untitled',
      hasDiskPath: !!tab.diskPath,
      hasContent: !!tab.content.trim(),
    });
  }

  // Called by confirm modal buttons
  async confirmSaveAndClose() {
    const c = this.closeConfirm();
    if (!c) return;
    this.closeConfirm.set(null);
    // Keep the tab open if the save was cancelled or failed.
    if (await this.saveToDisk(c.tabId)) this.doCloseTab(c.tabId);
  }

  confirmDiscardAndClose() {
    const c = this.closeConfirm();
    if (!c) return;
    this.closeConfirm.set(null);
    this.doCloseTab(c.tabId);
  }

  confirmCancelClose() {
    this.closeConfirm.set(null);
  }

  private doCloseTab(id: string) {
    const index = this.orderedTabs().findIndex(t => t.id === id);
    this.tabs.update(tabs => tabs.filter(t => t.id !== id));
    if (this.activeTabId() === id) {
      const remaining = this.orderedTabs();
      const next = remaining[Math.min(index, remaining.length - 1)];
      if (next) this.setActive(next.id);
      else { this.closeFindReplace(); this.activeTabId.set(null); }
    }
    // After the editor has switched documents, so it doesn't re-save the closed one.
    this.afterRender(() => this.editor()?.forget(id));
    this.saveToStorage();
  }

  togglePin() {
    const id = this.activeTabId();
    if (!id) return;
    this.tabs.update(tabs => tabs.map(t => t.id === id ? { ...t, pinned: !t.pinned } : t));
    this.saveToStorage();
  }

  // ── Font size ─────────────────────────────────────────────────────────────

  applyFontSize(delta: number) {
    const id = this.activeTabId();
    if (!id) return;
    const newSize = Math.min(48, Math.max(10, this.fontSize() + delta));
    this.tabs.update(tabs => tabs.map(t => t.id === id ? { ...t, fontSize: newSize } : t));
    this.scheduleSave();
  }

  // ── Context menu ──────────────────────────────────────────────────────────

  showContextMenu(e: MouseEvent) {
    e.preventDefault();
    const editable = !(e.target as HTMLElement).closest('.preview-pane');
    const selected = editable
      ? this.editor()?.selectedText() ?? ''
      : window.getSelection()?.toString() ?? '';
    this.contextMenu.set({
      // Keep the whole menu inside the window
      x: Math.max(4, Math.min(e.clientX, window.innerWidth - 196)),
      y: Math.max(4, Math.min(e.clientY, window.innerHeight - 230)),
      editable, selected,
    });
  }

  hideContextMenu() { this.contextMenu.set(null); }

  async ctxCopy() {
    const text = this.contextMenu()?.selected;
    this.hideContextMenu();
    if (text) await navigator.clipboard.writeText(text);
  }

  async ctxCut() {
    const text = this.contextMenu()?.selected;
    this.hideContextMenu();
    if (!text) return;
    await navigator.clipboard.writeText(text);
    this.editor()?.insert('');
  }

  async ctxPaste() {
    this.hideContextMenu();
    try {
      this.editor()?.insert(await navigator.clipboard.readText());
    } catch {
      this.showNotice('Clipboard access was blocked. Use Ctrl+V instead.', true);
    }
  }

  ctxSelectAll() { this.hideContextMenu(); this.editor()?.selectAll(); }
  ctxUndo() { this.hideContextMenu(); this.editor()?.undo(); }
  ctxRedo() { this.hideContextMenu(); this.editor()?.redo(); }

  // ── File I/O ──────────────────────────────────────────────────────────────

  /** Save a tab to its file, asking for a path the first time. Returns false if nothing was written. */
  async saveToDisk(id = this.activeTabId()): Promise<boolean> {
    this.flushPendingEdit();
    const tab = this.tabs().find(t => t.id === id);
    if (!tab) return false;

    try {
      const path = tab.diskPath ?? await save({
        defaultPath: `${tab.title || 'untitled'}.${tab.fileType}`,
        filters: [
          { name: this.isMdFile(tab.fileType) ? 'Markdown' : 'Text', extensions: [tab.fileType] },
          { name: 'All Files', extensions: ['*'] },
        ],
      });
      if (!path) return false;

      const content = tab.eol === '\n' ? tab.content : tab.content.replace(/\n/g, tab.eol);
      await invoke('save_file', { path, content, bom: tab.bom });

      this.flushPendingEdit();
      this.tabs.update(tabs => tabs.map(t => t.id === tab.id ? {
        ...t,
        diskPath: path,
        ...(tab.diskPath ? {} : this.splitFileName(path)),
        // Still dirty if the user kept typing while the file was being written
        dirty: t.content !== tab.content,
      } : t));
      this.renderMarkdown();
      this.showNotice('Saved');
      await this.saveToStorage();
      return true;
    } catch (err) {
      console.error('Save failed:', err);
      this.showNotice(`Could not save: ${err}`, true);
      return false;
    }
  }

  private splitFileName(path: string): { title: string; fileType: string } {
    const name = path.split(/[\\/]/).pop() || 'untitled';
    const dot = name.lastIndexOf('.');
    return dot > 0
      ? { title: name.slice(0, dot), fileType: name.slice(dot + 1).toLowerCase() }
      : { title: name, fileType: 'txt' };
  }

  async openFile() {
    try {
      const path = await open({
        filters: [
          { name: 'All Editable Files', extensions: ['txt', 'md', 'markdown', 'json', 'yaml', 'yml', 'toml', 'csv', 'html', 'css', 'js', 'ts', 'rs', 'py', 'java', 'c', 'cpp', 'h', 'xml', 'svg', 'sh', 'env', 'ini', 'log'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      }) as string | null;

      if (!path) return;
      await this.openFileFromPath(path);
    } catch (err) {
      console.error('Open failed:', err);
    }
  }

  // Shared open logic used by both openFile() and registerFileOpenListener()
  private async openFileFromPath(path: string) {
    const existing = this.tabs().find(t => t.diskPath === path);
    if (existing) { this.setActive(existing.id); return; }
    try {
      const file = await invoke<FileData>('read_file', { path });
      const { title, fileType } = this.splitFileName(path);
      const tab = this.createTab({ title, fileType, ...this.fromFile(file, path) });

      this.tabs.update(t => [tab, ...t]);
      if (this.isMdFile(fileType)) this.editorMode.set('split');
      this.setActive(tab.id);
      if (file.converted) this.showNotice('Not a UTF-8 file: opened as a copy. The original is unchanged.', true);
      await this.saveToStorage();
    } catch (err) {
      console.error('Failed to open file:', err);
      this.showNotice(`Could not open file: ${err}`, true);
    }
  }

  /** Tab fields that come from a file's contents. */
  private fromFile(file: FileData, path: string): Partial<JournalTab> {
    const content = this.normalizeEol(file.content);
    return {
      content,
      wordCount: this.countWords(content),
      // A file in another encoding opens as an unsaved copy, so Ctrl+S can't damage the original
      diskPath: file.converted ? null : path,
      dirty: file.converted,
      eol: file.content.includes('\r\n') ? '\r\n' : '\n',
      bom: file.bom,
    };
  }

  private normalizeEol(text: string): string {
    return text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
  }

  isMdFile(ext: string): boolean {
    return ext === 'md' || ext === 'markdown';
  }

  // ── Editor ────────────────────────────────────────────────────────────────

  onPreviewClick(e: MouseEvent) {
    const target = (e.target as HTMLElement).closest('a');
    if (!target) return;

    const href = target.getAttribute('href');
    if (!href) return;

    e.preventDefault();
    e.stopPropagation();

    if (href.startsWith('http://') || href.startsWith('https://')) {
      OpenShell(href).catch(err => this.showNotice(`Could not open link: ${err}`, true));
    }
  }

  // Copying the text out, counting words and rendering markdown all scale with document
  // size, so they are debounced instead of running on every keystroke.
  private pendingEditId: string | null = null;
  private editTimer: any;

  onEdited() {
    const id = this.activeTabId();
    const editor = this.editor();
    if (!id || !editor) return;
    this.pendingEditId = id;
    if (!this.activeTab()?.dirty) {
      this.tabs.update(tabs => tabs.map(t => t.id === id ? { ...t, dirty: true } : t));
    }
    const length = editor.length();
    const delay = length > LARGE_DOC || (this.showPreview() && length > 50_000) ? 600 : 200;
    clearTimeout(this.editTimer);
    this.editTimer = setTimeout(() => this.flushPendingEdit(), delay);
  }

  /** Commit debounced editor content into the tab state. Call before reading tab.content. */
  private flushPendingEdit() {
    clearTimeout(this.editTimer);
    const id = this.pendingEditId;
    const editor = this.editor();
    if (!id || !editor) return;
    this.pendingEditId = null;

    const content = editor.text();
    this.tabs.update(tabs => tabs.map(t =>
      t.id === id ? { ...t, content, wordCount: this.countWords(content), updatedAt: new Date(), dirty: true } : t
    ));
    this.updateStats(content);
    this.renderMarkdown();
    if (this.findReplaceOpen()) this.refreshFindCount();
    this.scheduleSave();
  }

  updateTitle(title: string) {
    const id = this.activeTabId();
    if (!id) return;
    this.tabs.update(tabs => tabs.map(t => t.id === id ? { ...t, title, updatedAt: new Date() } : t));
    this.scheduleSave();
  }

  @HostListener('document:keydown', ['$event'])
  onGlobalKeyDown(e: KeyboardEvent) {
    if (this.closeConfirm() || this.settingsOpen()) return;
    if (e.key === 'Escape') {
      if (this.contextMenu()) this.hideContextMenu();
      else if (this.findReplaceOpen()) this.closeFindReplace();
      return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;

    const actions: Record<string, () => unknown> = {
      s: () => this.saveToDisk(),
      o: () => this.openFile(),
      n: () => this.newTab(),
      w: () => { const id = this.activeTabId(); if (id) this.closeTab(id); },
      f: () => this.openFindReplace(false),
      h: () => this.openFindReplace(true),
      g: () => e.shiftKey ? this.findPrev() : this.findNext(),
      tab: () => this.cycleTab(e.shiftKey ? -1 : 1),
      '=': () => this.applyFontSize(1),
      '+': () => this.applyFontSize(1),
      '-': () => this.applyFontSize(-1),
    };
    const action = actions[e.key.toLowerCase()];
    if (action) { e.preventDefault(); action(); }
  }

  @HostListener('document:click', ['$event'])
  onDocClick(e: MouseEvent) {
    const target = e.target as HTMLElement;
    if (!target.closest('.ctx-menu')) this.hideContextMenu();
    if (!target.closest('.dropdown-wrap')) { this.closeTabListDropdown(); this.closeNewFileMenu(); }
  }

  @HostListener('document:contextmenu', ['$event'])
  onDocRightClick(e: MouseEvent) {
    if ((e.target as HTMLElement).closest('.editor-body') && !(e.target as HTMLElement).closest('.find-bar')) {
      this.showContextMenu(e);
    }
  }

  // ── Markdown renderer ─────────────────────────────────────────────────────

  private setupMarked() {
    const renderer = new Renderer();
    renderer.code = ({ text, lang }: { text: string; lang?: string }) => {
      const validLang = lang && hljs.getLanguage(lang) ? lang : '';
      // highlightAuto tries every language — only affordable on small blocks.
      // Very large blocks are shown unhighlighted to keep the preview responsive.
      const highlighted =
        validLang && text.length < 50_000 ? hljs.highlight(text, { language: validLang }).value
        : !validLang && text.length < 2_000 ? hljs.highlightAuto(text).value
        : this.escapeHtml(text);
      return `<pre class="md-pre" data-lang="${validLang || ''}"><code class="hljs">${highlighted}</code></pre>`;
    };
    marked.use({ renderer, breaks: true, gfm: true });
  }

  private previewCache = new Map<string, string>();
  private previewLinks = '';
  private lastRendered: { id: string; content: string } | null = null;

  renderMarkdown() {
    const tab = this.activeTab();
    if (!tab || !this.showPreview()) return;
    // Skip re-parsing when nothing changed (opening a tab triggers several renders).
    if (this.lastRendered?.id === tab.id && this.lastRendered.content === tab.content) return;
    this.lastRendered = { id: tab.id, content: tab.content };

    // Rendered in chunks: unchanged ones are reused while typing, and the browser can skip
    // layout for off-screen ones (see .md-body section in styles.css).
    const tokens = marked.lexer(tab.content);
    const links = JSON.stringify(tokens.links);
    const reusable = links === this.previewLinks ? this.previewCache : new Map<string, string>();
    const cache = new Map<string, string>();
    const chunks: string[] = [];
    for (let i = 0; i < tokens.length; i += PREVIEW_CHUNK) {
      const chunk = tokens.slice(i, i + PREVIEW_CHUNK);
      const source = chunk.map(t => t.raw).join('');
      const html = reusable.get(source) ?? (marked.parser(chunk) as string);
      cache.set(source, html);
      chunks.push(html);
    }
    this.previewLinks = links;
    this.previewCache = cache;
    this.previewChunks.set(chunks);
  }

  private escapeHtml(s: string): string {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // ── Private helpers ───────────────────────────────────────────────────────

  private updateStats(text: string) {
    let newlines = 0;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) newlines++;
    this.charCount.set(text.length - newlines);
    this.lineCount.set(newlines + 1);
  }

  private countWords(text: string): number {
    let count = 0;
    for (const words = /\S+/g; words.test(text);) count++;
    return count;
  }

  private showNotice(text: string, error = false) {
    clearTimeout(this.noticeTimer);
    this.notice.set({ text, error });
    this.noticeTimer = setTimeout(() => this.notice.set(null), error ? 8000 : 2000);
  }

  private scheduleSave() {
    clearTimeout(this.saveTimer);
    if (!this.settings().autosave) return; // manual save only
    // Autosave serializes every tab, so back off when there is a lot of text.
    const large = this.tabs().reduce((sum, t) => sum + t.content.length, 0) > LARGE_DOC;
    const delay = Math.max(this.settings().autosaveDelay, large ? 3000 : 0);
    this.saveTimer = setTimeout(() => this.saveToStorage(), delay);
  }

  // ── Persistence (Tauri Store) ─────────────────────────────────────────────

  private async saveToStorage() {
    if (!this.sessionLoaded) return; // never overwrite a session that hasn't been read yet
    this.flushPendingEdit();
    clearTimeout(this.saveTimer);
    try {
      await this.store.set('tabs', JSON.stringify(this.tabs().map(t =>
        t.diskPath && !t.dirty && t.content.length > SESSION_TEXT_LIMIT ? { ...t, content: null } : t
      )));
      await this.store.set('active', this.activeTabId() ?? '');
    } catch (e) { console.error('saveToStorage error:', e); }
  }

  /** Rebuild a tab from the session. Returns null if its text was left on disk and can't be read. */
  private async restoreTab(t: any): Promise<JournalTab | null> {
    const saved: Partial<JournalTab> = {
      ...t,
      createdAt: new Date(t.createdAt),
      updatedAt: new Date(t.updatedAt),
      fileType: t.fileType ?? 'txt',
    };
    if (t.content === null) {
      try {
        const file = await invoke<FileData>('read_file', { path: t.diskPath });
        return this.createTab({ ...saved, ...this.fromFile(file, t.diskPath) });
      } catch (err) {
        this.showNotice(`Could not reopen ${t.diskPath}: ${err}`, true);
        return null;
      }
    }
    return this.createTab({
      ...saved,
      content: this.normalizeEol(t.content ?? ''),
      // Sessions from older versions didn't track this; assume unsaved so closing asks first
      dirty: t.dirty ?? true,
      eol: t.eol ?? (t.content?.includes('\r\n') ? '\r\n' : '\n'),
    });
  }

  private async loadFromStorage() {
    const raw = await this.store.get<string>('tabs');
    try {
      if (raw) {
        const restored = await Promise.all(JSON.parse(raw).map((t: any) => this.restoreTab(t)));
        const parsed = restored.filter((t): t is JournalTab => t !== null);
        this.tabs.set(parsed);

        const activeId = await this.store.get<string>('active');
        const target = parsed.find(t => t.id === activeId) ?? parsed[0];
        if (target) this.setActive(target.id);
      }
    } catch (e) {
      console.error('loadFromStorage error:', e);
      await this.store.set('tabs-backup', raw); // keep the unreadable session instead of overwriting it
    }
    this.sessionLoaded = true;
  }

  // ── Find & Replace ────────────────────────────────────────────────────────

  openFindReplace(focusReplace = false) {
    if (!this.activeTab()) return;
    if (!this.showEditor()) this.setEditorMode('split');
    this.findReplaceOpen.set(true);
    this.afterRender(() => {
      // Pre-fill with the current selection, unless it spans lines
      const selected = this.editor()?.selectedText() ?? '';
      if (selected && !selected.includes('\n')) this.findQuery.set(selected);
      const input: HTMLInputElement | null = this.el.nativeElement.querySelector(
        focusReplace ? '.replace-input' : '.find-input'
      );
      if (input && !focusReplace) input.value = this.findQuery();
      input?.focus();
      input?.select();
      this.runFind();
    });
  }

  closeFindReplace() {
    if (!this.findReplaceOpen()) return;
    this.findReplaceOpen.set(false);
    this.editor()?.highlight(null);
    this.editor()?.focus();
  }

  onFindQueryChange(val: string) {
    this.findQuery.set(val);
    this.runFind();
  }

  toggleMatchCase() {
    this.findMatchCase.update(v => !v);
    this.runFind();
  }

  toggleWholeWord() {
    this.findWholeWord.update(v => !v);
    this.runFind();
  }

  private findRegex(): RegExp | null {
    const query = this.findQuery();
    if (!query) return null;
    let pattern = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Lookarounds rather than \b, so queries that start or end with punctuation still match
    if (this.findWholeWord()) pattern = `(?<![\\p{L}\\p{N}_])${pattern}(?![\\p{L}\\p{N}_])`;
    try {
      return new RegExp(pattern, this.findMatchCase() ? 'gu' : 'giu');
    } catch { return null; }
  }

  private matches(): TextRange[] {
    const regex = this.findRegex();
    const text = this.editor()?.text();
    if (!regex || !text) return [];
    return Array.from(text.matchAll(regex), m => ({ from: m.index, to: m.index + m[0].length }));
  }

  /** Highlight all matches and jump to the first one at or after the cursor. */
  runFind() {
    this.editor()?.highlight(this.findRegex());
    this.stepFind(1, true);
  }

  findNext() { this.stepFind(1); }
  findPrev() { this.stepFind(-1); }

  private stepFind(direction: 1 | -1, includeCurrent = false) {
    const editor = this.editor();
    if (!editor || !this.findReplaceOpen()) return;
    const matches = this.matches();
    this.findCount.set(matches.length);
    if (!matches.length) { this.findCurrentIndex.set(-1); return; }

    const sel = editor.selection();
    let index: number;
    if (direction === 1) {
      const start = includeCurrent ? sel.from : sel.to;
      index = matches.findIndex(m => m.from >= start);
      if (index < 0) index = 0;
    } else {
      const after = matches.findIndex(m => m.to > sel.from);
      index = (after < 0 ? matches.length : after) - 1;
      if (index < 0) index = matches.length - 1;
    }
    this.findCurrentIndex.set(index);
    editor.reveal(matches[index]);
  }

  /** Update the counter after an edit without moving the cursor. */
  private refreshFindCount() {
    const matches = this.matches();
    const sel = this.editor()?.selection();
    this.findCount.set(matches.length);
    this.findCurrentIndex.set(matches.findIndex(m => m.from === sel?.from && m.to === sel?.to));
  }

  replaceOne() {
    const editor = this.editor();
    if (!editor) return;
    const sel = editor.selection();
    // Only replace when a match is selected; otherwise just move to the next one
    if (this.matches().some(m => m.from === sel.from && m.to === sel.to)) {
      editor.insertAt(sel, this.replaceQuery());
    }
    this.findNext();
  }

  replaceAll() {
    const insert = this.replaceQuery();
    const matches = this.matches();
    if (!matches.length) return;
    this.editor()?.replace(matches.map(m => ({ ...m, insert })));
    this.flushPendingEdit();
    this.showNotice(`Replaced ${matches.length} ${matches.length === 1 ? 'match' : 'matches'}`);
  }

  // ── Settings ──────────────────────────────────────────────────────────────

  openSettings() { this.settingsOpen.set(true); }
  closeSettings() { this.settingsOpen.set(false); }

  onSettingsSaved(s: AppSettings) {
    this.settings.set(s);
    this.saveSettings(s);
    this.applySettings(s);
    const id = this.activeTabId();
    if (id && s.fontSize !== this.fontSize()) {
      this.tabs.update(tabs => tabs.map(t => t.id === id ? { ...t, fontSize: s.fontSize } : t));
      this.scheduleSave();
    }
  }

  private applySettings(s: AppSettings) {
    this.activeColor.set(s.fontColor);
    // The stored key is named "transprency", but it has always been applied as opacity.
    document.body.style.background = `rgba(17, 16, 22, ${s.transprency / 100})`;
  }

  private async saveSettings(s: AppSettings) {
    try {
      await this.store.set('settings', JSON.stringify(s));
    } catch (e) { console.error('saveSettings error:', e); }
  }

  private async loadSettings() {
    try {
      const raw = await this.store.get<string>('settings');
      if (raw) this.settings.set({ ...DEFAULT_SETTINGS, ...JSON.parse(raw) });
    } catch (e) { console.error('loadSettings error:', e); }
    this.applySettings(this.settings());
  }

  // ── Date helpers ──────────────────────────────────────────────────────────

  formatRelative(date: Date): string {
    const diff = Date.now() - date.getTime();
    const mins = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    if (hours < 24) return `${hours}h ago`;
    if (days < 7) return `${days}d ago`;
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
}
