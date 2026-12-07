import { READONLY_REASONS, isIsland, islandReason } from '../shared/rules';
import type { NodeInfo } from '../shared/ipc';
import type { FNode, SaveOp } from '../shared/edits';

const XHTML = 'http://www.w3.org/1999/xhtml';
const COALESCE_MS = 1200;
const FORMAT_ELEMENTS = new Set(['b', 'strong', 'i', 'em', 'u']);
const NO_BREAK = 'pre, listing, textarea, xmp, plaintext';

export type Mode = 'view' | 'edit';
export type Format = 'bold' | 'italic' | 'underline';
export type FormatState = Record<Format, boolean>;

const FORMAT_TAGS: Record<Format, string[]> = { bold: ['b', 'strong'], italic: ['i', 'em'], underline: ['u'] };
const ADJECTIVE: Record<Format, string> = { bold: 'bold', italic: 'italic', underline: 'underlined' };

interface Pos {
  node: Text;
  offset: number;
}

/** Selection as character offsets across a block's editable text (each <br> counts as one). */
interface Span {
  start: number;
  end: number;
}

/** Exact state of a block: the child list of every element in its inline flow, and every text value. */
interface Snapshot {
  lists: [Node, Node[]][];
  texts: [Text, string][];
}

interface HistoryEntry {
  block: Element;
  before: Snapshot;
  after: Snapshot;
  selBefore: Span | null;
  selAfter: Span | null;
  kind: string;
  time: number;
}

interface ActiveBlock {
  el: Element;
  islands: { el: Element; prev: string | null }[];
  styleAttr: string | null;
  /** Last known-good state; anything else that appears in the DOM is rolled back. */
  state: Snapshot;
}

interface BlockInfo {
  el: Element;
  editable: boolean;
  islands: Element[];
  readOnlyReason: string | null;
}

interface OpResult {
  caret?: Pos;
  span?: Span;
}

type RangeLike = { startContainer: Node; startOffset: number; endContainer: Node; endOffset: number };

export interface EditorCallbacks {
  onDirtyChange(count: number): void;
  onStatus(message: string | null): void;
  onFlash(message: string): void;
  onFileDrop(file: File): void;
  onOpenExternal(url: string): void;
  onFormatState(state: FormatState | null): void;
}

const EDITOR_CSS = `
[data-tl-hover="edit"]{outline:1.5px solid rgba(0,113,227,.35)!important;outline-offset:3px!important;cursor:text!important}
[data-tl-hover="ro"]{outline:1.5px dashed rgba(120,120,120,.55)!important;outline-offset:3px!important;cursor:not-allowed!important}
[data-tl-active]{outline:2px solid rgba(0,113,227,.7)!important;outline-offset:3px!important;cursor:text!important}
[data-tl-active] *{cursor:text!important}
[data-tl-active] [contenteditable="false"]{cursor:default!important}
noscript{display:none!important}
`;

const isWordChar = (c: string) => /[\p{L}\p{N}_'’-]/u.test(c);

/**
 * Turns the rendered document (inside a script-less sandboxed iframe) into an
 * editing surface. All input is intercepted and applied as explicit operations
 * on text nodes, `<br>`s and formatting elements; every node carries a key so
 * the core can map the result back to the original source on save.
 */
export class DocumentEditor {
  mode: Mode = 'edit';
  private readonly win: Window;
  private readonly doc: Document;
  private readonly cb: EditorCallbacks;

  private readonly keyOf = new WeakMap<Node, string>();
  private readonly created = new WeakSet<Node>();
  private readonly editableText = new WeakSet<Text>();
  private readonly infoOf = new WeakMap<Node, NodeInfo>();
  private seq = 0;
  private readonly preferredTag: Record<Format, string>;

  /** Block key -> description of its content as last saved. */
  private readonly baseline = new Map<string, string>();
  private readonly dirty = new Map<string, Element>();

  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private active: ActiveBlock | null = null;
  private hoverEl: Element | null = null;
  private composing = false;
  private observer: MutationObserver;
  private blockCache = new WeakMap<Element, BlockInfo>();
  private disposers: (() => void)[] = [];
  private pendingFlash: string | null = null;
  private formatTimer = 0;

  constructor(frame: HTMLIFrameElement, nodes: NodeInfo[], cb: EditorCallbacks) {
    this.win = frame.contentWindow!;
    this.doc = frame.contentDocument!;
    this.cb = cb;

    this.mapNodes(nodes);
    const count = (sel: string) => this.doc.querySelectorAll(sel).length;
    this.preferredTag = {
      bold: count('strong') > count('b') ? 'strong' : 'b',
      italic: count('em') > count('i') ? 'em' : 'i',
      underline: 'u',
    };

    const style = this.doc.createElement('style');
    style.textContent = EDITOR_CSS;
    (this.doc.head ?? this.doc.documentElement).appendChild(style);

    this.observer = new MutationObserver(() => {
      if (!this.composing) this.reconcile();
    });

    const on = <K extends keyof DocumentEventMap>(type: K, fn: (e: DocumentEventMap[K]) => void) => {
      const h = fn.bind(this) as EventListener;
      this.doc.addEventListener(type, h, { capture: true });
      this.disposers.push(() => this.doc.removeEventListener(type, h, { capture: true }));
    };
    on('mousemove', this.onMouseMove);
    on('mouseleave', () => this.setHover(null, null));
    on('mousedown', this.onMouseDown);
    on('click', this.onClick);
    on('beforeinput', this.onBeforeInput);
    on('keydown', this.onKeyDown);
    on('paste', this.onPaste);
    on('cut', this.onCut);
    on('dragstart', (e) => this.mode === 'edit' && e.preventDefault());
    on('dragover', (e) => e.preventDefault());
    on('drop', this.onDrop);
    on('submit', (e) => e.preventDefault());
    on('selectionchange', () => this.scheduleFormatState());
    on('compositionstart', () => (this.composing = true));
    on('compositionend', () => {
      this.composing = false;
      // Chromium applies the final composition text after this event. Timers must run on the
      // app window: the document frame has scripting disabled, so its own timers never fire.
      window.setTimeout(() => this.reconcile(), 0);
    });
    const onResize = () => (this.blockCache = new WeakMap());
    this.win.addEventListener('resize', onResize);
    this.disposers.push(() => this.win.removeEventListener('resize', onResize));
  }

  dispose() {
    this.deactivate();
    this.observer.disconnect();
    for (const d of this.disposers) d();
  }

  // ===================================================================== mapping

  private mapNodes(nodes: NodeInfo[]) {
    const elements = new Map<string, Element>();
    for (const el of Array.from(this.doc.querySelectorAll('[data-tl-id]'))) {
      const key = el.getAttribute('data-tl-id')!;
      el.removeAttribute('data-tl-id');
      if (elements.has(key)) continue;
      elements.set(key, el);
      this.keyOf.set(el, key);
    }
    for (const info of nodes) {
      const node = elements.get(info.parentKey)?.childNodes[info.index];
      if (!node) continue;
      const kindOk = info.kind === 'text' ? node.nodeType === Node.TEXT_NODE : node.nodeType === Node.COMMENT_NODE;
      if (!kindOk || (node as CharacterData).data !== info.value) continue;
      this.keyOf.set(node, info.key);
      this.infoOf.set(node, info);
      if (info.kind === 'text' && info.editable) this.editableText.add(node as Text);
    }
  }

  /** Register a node TextLayer created. */
  private adopt<T extends Node>(node: T): T {
    this.keyOf.set(node, `n${++this.seq}`);
    this.created.add(node);
    if (node.nodeType === Node.TEXT_NODE) this.editableText.add(node as unknown as Text);
    return node;
  }

  private createEl(tag: string): Element {
    return this.adopt(this.doc.createElement(tag));
  }

  // ===================================================================== dirty state / saving

  get dirtyCount() {
    return this.dirty.size;
  }

  private describe(parent: Node): FNode[] {
    const out: FNode[] = [];
    for (const c of Array.from(parent.childNodes)) {
      const key = this.keyOf.get(c);
      if (key === undefined) throw new Error('This block contains content TextLayer cannot map.');
      if (c.nodeType === Node.TEXT_NODE) out.push({ t: 'text', key, value: (c as Text).data });
      else if (c.nodeType === Node.ELEMENT_NODE) {
        const el = c as Element;
        if (el.localName === 'br' && this.isHtml(el)) out.push({ t: 'br', key });
        else if (this.isInlineFlow(el)) out.push({ t: 'el', key, tag: el.localName, children: this.describe(el) });
        else out.push({ t: 'orig', key });
      } else out.push({ t: 'orig', key });
    }
    return out;
  }

  private describeJson(block: Element) {
    return JSON.stringify(this.describe(block));
  }

  private rememberBaseline(block: Element) {
    const key = this.keyOf.get(block);
    if (key !== undefined && !this.baseline.has(key)) this.baseline.set(key, this.describeJson(block));
  }

  private updateDirty(block: Element) {
    const key = this.keyOf.get(block);
    if (key === undefined) return;
    if (this.describeJson(block) === this.baseline.get(key)) this.dirty.delete(key);
    else this.dirty.set(key, block);
    this.cb.onDirtyChange(this.dirty.size);
  }

  /** Edits to send to the core, plus what each block will look like once saved. */
  collectOps(): { ops: SaveOp[]; sent: Map<string, string> } {
    this.reconcile();
    const ops: SaveOp[] = [];
    const sent = new Map<string, string>();
    for (const [key, el] of this.dirty) {
      const children = this.describe(el);
      ops.push({ type: 'rewrite', root: key, children });
      sent.set(key, JSON.stringify(children));
    }
    return { ops, sent };
  }

  markSaved(sent: Map<string, string>) {
    for (const [key, json] of sent) {
      this.baseline.set(key, json);
      const el = this.dirty.get(key);
      if (el) this.updateDirty(el);
    }
    this.cb.onDirtyChange(this.dirty.size);
  }

  // ===================================================================== modes

  setMode(mode: Mode) {
    this.mode = mode;
    this.deactivate();
    this.setHover(null, null);
  }

  scrollY() {
    return this.win.scrollY;
  }
  scrollTo(y: number) {
    this.win.scrollTo(0, y);
  }

  // ===================================================================== blocks

  private isHtml(el: Element) {
    return el.namespaceURI === XHTML;
  }

  private islandOf(el: Element): Element | null {
    let found: Element | null = null;
    for (let e: Element | null = el; e && e !== this.doc.body; e = e.parentElement) {
      if (isIsland(e.localName, this.isHtml(e))) found = e;
    }
    return found;
  }

  private isInlineFlow(el: Element): boolean {
    if (isIsland(el.localName, this.isHtml(el))) return false;
    if (el.localName === 'br') return true;
    const d = this.win.getComputedStyle(el).display;
    return d === 'inline' || d === 'contents' || d.startsWith('ruby');
  }

  /** The nearest element that lays out its text as one block (paragraph, heading, cell…). */
  private blockElementFor(el: Element): Element {
    let b: Element = el;
    while (b.parentElement && b !== this.doc.body && this.isInlineFlow(b)) b = b.parentElement;
    return b;
  }

  private blockInfo(el: Element): BlockInfo {
    const cached = this.blockCache.get(el);
    if (cached) return cached;
    const islands: Element[] = [];
    let readOnlyReason: string | null = null;
    let hasEditableText = false;
    let unmapped = !this.keyOf.has(el);
    const walk = (parent: Node) => {
      for (const child of Array.from(parent.childNodes)) {
        if (!this.keyOf.has(child)) unmapped = true;
        if (child.nodeType === Node.TEXT_NODE) {
          const t = child as Text;
          const meaningful = t.data.trim() !== '';
          if (this.editableText.has(t)) hasEditableText ||= meaningful;
          else if (meaningful && !readOnlyReason) readOnlyReason = this.infoOf.get(t)?.reason ?? READONLY_REASONS.unmapped;
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          const c = child as Element;
          if (this.isInlineFlow(c)) walk(c);
          else islands.push(c);
        }
      }
    };
    walk(el);
    const editable = hasEditableText && !unmapped;
    const info: BlockInfo = {
      el,
      editable,
      islands,
      readOnlyReason: editable ? null : (readOnlyReason ?? (hasEditableText ? READONLY_REASONS.unmapped : null)),
    };
    this.blockCache.set(el, info);
    return info;
  }

  /** Editable text nodes and line breaks of a block, in document order. */
  private units(block: Element): (Text | Element)[] {
    const out: (Text | Element)[] = [];
    const walk = (p: Node) => {
      for (const c of Array.from(p.childNodes)) {
        if (c.nodeType === Node.TEXT_NODE) {
          if (this.editableText.has(c as Text)) out.push(c as Text);
        } else if (c.nodeType === Node.ELEMENT_NODE) {
          const e = c as Element;
          if (e.localName === 'br') out.push(e);
          else if (this.isInlineFlow(e)) walk(e);
        }
      }
    };
    walk(block);
    return out;
  }

  private segments(block: Element): Text[] {
    return this.units(block).filter((u): u is Text => u.nodeType === Node.TEXT_NODE);
  }

  private resolveTarget(target: EventTarget | null): { block: BlockInfo | null; readOnly: { el: Element; reason: string } | null } {
    if (!target || (target as Node).nodeType !== Node.ELEMENT_NODE) return { block: null, readOnly: null };
    let el = target as Element;
    const island = this.islandOf(el);
    if (island) {
      const reason = islandReason(island.localName, this.isHtml(island));
      if (island.textContent?.trim() && reason) return { block: null, readOnly: { el: island, reason } };
      el = island.parentElement ?? island;
    }
    if (el === this.doc.documentElement || el === this.doc.body) return { block: null, readOnly: null };
    const info = this.blockInfo(this.blockElementFor(el));
    if (info.editable) return { block: info, readOnly: null };
    if (info.readOnlyReason) return { block: null, readOnly: { el: info.el, reason: info.readOnlyReason } };
    return { block: null, readOnly: null };
  }

  // ===================================================================== pointer

  private setHover(el: Element | null, kind: 'edit' | 'ro' | null, reason?: string) {
    if (this.hoverEl && this.hoverEl !== el) this.hoverEl.removeAttribute('data-tl-hover');
    this.hoverEl = el;
    if (el && kind && el !== this.active?.el) el.setAttribute('data-tl-hover', kind);
    else el?.removeAttribute('data-tl-hover');
    this.cb.onStatus(kind === 'ro' ? reason ?? null : null);
  }

  private onMouseMove(e: MouseEvent) {
    if (this.mode !== 'edit') return;
    const { block, readOnly } = this.resolveTarget(e.target);
    if (block) this.setHover(block.el, 'edit');
    else if (readOnly) this.setHover(readOnly.el, 'ro', readOnly.reason);
    else this.setHover(null, null);
  }

  private pointerOverText(e: MouseEvent): boolean {
    const r = this.doc.caretRangeFromPoint(e.clientX, e.clientY);
    if (!r || r.startContainer.nodeType !== Node.TEXT_NODE) return false;
    const range = this.doc.createRange();
    range.selectNodeContents(r.startContainer);
    return Array.from(range.getClientRects()).some(
      (b) => e.clientX >= b.left - 1 && e.clientX <= b.right + 1 && e.clientY >= b.top - 1 && e.clientY <= b.bottom + 1,
    );
  }

  private onMouseDown(e: MouseEvent) {
    if (this.mode !== 'edit' || e.button !== 0) return;
    const { block } = this.resolveTarget(e.target);
    if (!block) {
      this.deactivate();
      return;
    }
    if ((e.target as Element).closest?.('summary') && !this.pointerOverText(e)) {
      this.deactivate();
      return; // let the click open/close the <details>
    }
    if (this.active?.el !== block.el) this.activate(block);
  }

  private onClick(e: MouseEvent) {
    const target = e.target as Element | null;
    const link = target?.closest?.('a[href]');
    if (link) {
      e.preventDefault();
      if (this.mode === 'view') this.followLink(link, e);
      return;
    }
    if (this.mode === 'edit' && this.active && target && this.active.el.contains(target) && target.closest('summary')) {
      e.preventDefault();
    }
  }

  private followLink(link: Element, e: MouseEvent) {
    const href = link.getAttribute('href') ?? '';
    if (href.startsWith('#')) {
      const id = decodeURIComponent(href.slice(1));
      const target = this.doc.getElementById(id) ?? this.doc.getElementsByName(id)[0] ?? (id === 'top' || id === '' ? this.doc.body : null);
      target?.scrollIntoView({ block: 'start' });
      return;
    }
    if (/^https?:\/\//i.test(href) && (e.metaKey || e.ctrlKey)) {
      this.cb.onOpenExternal(href);
      return;
    }
    this.cb.onFlash(/^https?:/i.test(href) ? 'Links are disabled here. ⌘-click to open in your browser.' : 'This link is disabled in TextLayer.');
  }

  private onDrop(e: DragEvent) {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) this.cb.onFileDrop(file);
  }

  // ===================================================================== activation

  private activate(block: BlockInfo) {
    this.deactivate();
    const el = block.el;
    this.rememberBaseline(el);
    const before = this.win.getComputedStyle(el);
    const wrap = before.overflowWrap;
    const lineBreak = before.getPropertyValue('line-break');
    const styleAttr = el.getAttribute('style');

    const islands = block.islands.map((i) => ({ el: i, prev: i.getAttribute('contenteditable') }));
    for (const i of islands) i.el.setAttribute('contenteditable', 'false');
    el.removeAttribute('data-tl-hover');
    el.setAttribute('data-tl-active', '');
    el.setAttribute('contenteditable', 'plaintext-only');

    // Chromium's built-in contenteditable style changes line breaking; keep the original layout.
    const after = this.win.getComputedStyle(el);
    const htmlEl = el as HTMLElement;
    if (after.overflowWrap !== wrap) htmlEl.style.setProperty('overflow-wrap', wrap, 'important');
    if (after.getPropertyValue('line-break') !== lineBreak) htmlEl.style.setProperty('line-break', lineBreak, 'important');

    this.active = { el, islands, styleAttr, state: this.snapshot(el) };
    this.observer.observe(el, { childList: true, subtree: true, characterData: true });
    this.scheduleFormatState();
  }

  deactivate() {
    const a = this.active;
    if (!a) return;
    this.reconcile();
    this.observer.disconnect();
    this.active = null;
    a.el.removeAttribute('contenteditable');
    a.el.removeAttribute('data-tl-active');
    if (a.styleAttr === null) a.el.removeAttribute('style');
    else a.el.setAttribute('style', a.styleAttr);
    for (const i of a.islands) {
      if (i.prev === null) i.el.removeAttribute('contenteditable');
      else i.el.setAttribute('contenteditable', i.prev);
    }
    if (this.doc.activeElement === a.el) (a.el as HTMLElement).blur();
    this.win.getSelection()?.removeAllRanges();
    this.blockCache = new WeakMap();
    this.cb.onFormatState(null);
  }

  // ===================================================================== snapshots

  private snapshot(block: Element): Snapshot {
    const lists: [Node, Node[]][] = [];
    const texts: [Text, string][] = [];
    const walk = (p: Node) => {
      const kids = Array.from(p.childNodes);
      lists.push([p, kids]);
      for (const c of kids) {
        if (c.nodeType === Node.TEXT_NODE) texts.push([c as Text, (c as Text).data]);
        else if (c.nodeType === Node.ELEMENT_NODE && (c as Element).localName !== 'br' && this.isInlineFlow(c as Element)) walk(c);
      }
    };
    walk(block);
    return { lists, texts };
  }

  private applySnapshot(s: Snapshot) {
    for (const [parent, kids] of s.lists) {
      const now = parent.childNodes;
      if (now.length !== kids.length || kids.some((k, i) => now[i] !== k)) (parent as Element).replaceChildren(...kids);
    }
    for (const [t, v] of s.texts) if (t.data !== v) t.data = v;
  }

  private sameStructure(a: Snapshot, b: Snapshot) {
    if (a.lists.length !== b.lists.length) return false;
    return a.lists.every(([p, kids], i) => {
      const [q, other] = b.lists[i];
      return q === p && other.length === kids.length && kids.every((k, j) => other[j] === k);
    });
  }

  private sameSnapshot(a: Snapshot, b: Snapshot) {
    return this.sameStructure(a, b) && a.texts.length === b.texts.length && a.texts.every(([t, v], i) => b.texts[i][0] === t && b.texts[i][1] === v);
  }

  // ===================================================================== positions

  /** Map a DOM point to a position inside one of the block's editable text nodes. */
  private toPos(block: Element, container: Node, offset: number): Pos | null {
    const segs = this.segments(block);
    if (!segs.length) return null;
    if (container.nodeType === Node.TEXT_NODE && segs.includes(container as Text)) {
      return { node: container as Text, offset: Math.min(offset, (container as Text).length) };
    }
    const point = this.doc.createRange();
    try {
      point.setStart(container, offset);
    } catch {
      return null;
    }
    for (const s of segs) if (point.comparePoint(s, 0) >= 0) return { node: s, offset: 0 };
    const last = segs[segs.length - 1];
    return { node: last, offset: last.length };
  }

  private spanOf(block: Element, range: RangeLike | null): Span | null {
    if (!range) return null;
    const units = this.units(block);
    const off = (c: Node, o: number) => {
      const p = this.toPos(block, c, o);
      if (!p) return 0;
      let n = 0;
      for (const u of units) {
        if (u === p.node) return n + p.offset;
        n += u.nodeType === Node.TEXT_NODE ? (u as Text).length : 1;
      }
      return n;
    };
    return { start: off(range.startContainer, range.startOffset), end: off(range.endContainer, range.endOffset) };
  }

  /** Inverse of `spanOf`. At a boundary between two texts, `preferEarlier` picks the end of the first. */
  private posAt(block: Element, offset: number, preferEarlier: boolean): Pos | null {
    let n = 0;
    let later: Pos | null = null;
    for (const u of this.units(block)) {
      if (u.nodeType !== Node.TEXT_NODE) {
        n += 1;
        continue;
      }
      const t = u as Text;
      if (offset >= n && offset <= n + t.length) {
        if (offset < n + t.length || preferEarlier) return { node: t, offset: offset - n };
        later ??= { node: t, offset: offset - n };
      } else if (offset < n) {
        return later && preferEarlier ? later : { node: t, offset: 0 };
      }
      n += t.length;
    }
    if (later) return later;
    const segs = this.segments(block);
    const last = segs[segs.length - 1];
    return last ? { node: last, offset: last.length } : null;
  }

  private setCaret(pos: Pos | null, end?: Pos | null) {
    if (!pos) return;
    const sel = this.win.getSelection();
    if (!sel) return;
    const r = this.doc.createRange();
    r.setStart(pos.node, Math.min(pos.offset, pos.node.length));
    if (end) r.setEnd(end.node, Math.min(end.offset, end.node.length));
    else r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
  }

  private setSpan(block: Element, span: Span | null) {
    if (!span) return;
    if (span.start === span.end) {
      this.setCaret(this.posAt(block, span.start, true));
      return;
    }
    this.setCaret(this.posAt(block, span.start, false), this.posAt(block, span.end, true));
  }

  private selectionRange(): Range | null {
    const sel = this.win.getSelection();
    return sel && sel.rangeCount ? sel.getRangeAt(0) : null;
  }

  private toRange(r: RangeLike): Range | null {
    const range = this.doc.createRange();
    try {
      range.setStart(r.startContainer, r.startOffset);
      range.setEnd(r.endContainer, r.endOffset);
    } catch {
      return null;
    }
    return range;
  }

  // ===================================================================== operations

  /**
   * Run a change on the active block as one undoable step. `fn` edits the DOM
   * and says where the selection should go; formatting is then normalized.
   */
  private mutate(kind: string, fn: () => OpResult | null): boolean {
    const a = this.active;
    if (!a) return false;
    this.reconcile();
    const block = a.el;
    const before = a.state;
    const selBefore = this.spanOf(block, this.selectionRange());
    const result = fn();
    if (!result) {
      this.applySnapshot(before);
      this.observer.takeRecords();
      this.flushFlash();
      return false;
    }
    const caret = result.caret ?? null;
    const caretSpan = caret ? this.spanOf(block, { startContainer: caret.node, startOffset: caret.offset, endContainer: caret.node, endOffset: caret.offset }) : null;
    this.normalize(block, caret);
    const after = this.snapshot(block);
    this.observer.takeRecords();
    this.blockCache = new WeakMap();
    if (this.sameSnapshot(before, after)) {
      this.flushFlash();
      return false;
    }
    a.state = after;
    if (caret && caret.node.isConnected && block.contains(caret.node)) this.setCaret(caret);
    else this.setSpan(block, result.span ?? caretSpan);
    const selAfter = this.spanOf(block, this.selectionRange());
    this.record({ block, before, after, selBefore, selAfter, kind, time: Date.now() });
    this.updateDirty(block);
    this.flushFlash();
    this.scheduleFormatState();
    return true;
  }

  private flushFlash() {
    if (this.pendingFlash) this.cb.onFlash(this.pendingFlash);
    this.pendingFlash = null;
  }

  /**
   * Delete the content of `range` inside the active block: text in editable
   * nodes and line breaks TextLayer created. Returns where the caret goes.
   */
  private removeRange(range: RangeLike): Pos | null {
    const block = this.active!.el;
    const start = this.toPos(block, range.startContainer, range.startOffset);
    const end = this.toPos(block, range.endContainer, range.endOffset);
    if (!start || !end) return null;
    const r = this.toRange(range);
    if (r && !r.collapsed) {
      for (const br of Array.from(block.querySelectorAll('br'))) {
        if (!r.intersectsNode(br)) continue;
        if (this.created.has(br)) br.remove();
        else this.pendingFlash = 'Line breaks from the original file are protected.';
      }
      if (this.active!.islands.some((i) => r.intersectsNode(i.el))) {
        this.pendingFlash ??= 'Embedded elements can’t be deleted — only text can be edited.';
      }
    }
    const segs = this.segments(block);
    let si = segs.indexOf(start.node);
    let ei = segs.indexOf(end.node);
    let so = start.offset;
    let eo = end.offset;
    if (si > ei || (si === ei && so > eo)) [si, ei, so, eo] = [ei, si, eo, so];
    if (si === ei) {
      const v = segs[si].data;
      if (so !== eo) segs[si].data = v.slice(0, so) + v.slice(eo);
    } else {
      segs[si].data = segs[si].data.slice(0, so);
      for (let k = si + 1; k < ei; k++) segs[k].data = '';
      segs[ei].data = segs[ei].data.slice(eo);
    }
    return { node: segs[si], offset: so };
  }

  private insertTextAt(pos: Pos, text: string): Pos {
    const v = pos.node.data;
    pos.node.data = v.slice(0, pos.offset) + text + v.slice(pos.offset);
    return { node: pos.node, offset: pos.offset + text.length };
  }

  private insertBreakAt(pos: Pos): Pos {
    const after = this.adopt(pos.node.splitText(pos.offset));
    after.before(this.createEl('br'));
    return { node: after, offset: 0 };
  }

  private breaksAllowed(): boolean {
    const a = this.active;
    if (!a) return false;
    if (a.el.closest(NO_BREAK)) return false;
    const r = this.selectionRange();
    return !(r && r.startContainer.parentElement?.closest(NO_BREAK));
  }

  private replaceText(range: RangeLike, rawText: string, kind: string) {
    const multiLine = /[\r\n]/.test(rawText);
    const lines = multiLine && this.breaksAllowed() ? rawText.split(/\r\n|\r|\n/) : [rawText.replace(/\r\n|\r|\n/g, ' ')];
    this.mutate(kind, () => {
      let pos = this.removeRange(range);
      if (!pos) {
        if (rawText) this.pendingFlash = 'There is no editable text at this position.';
        return null;
      }
      lines.forEach((line, i) => {
        if (i > 0) pos = this.insertBreakAt(pos!);
        pos = this.insertTextAt(pos!, line);
      });
      return { caret: pos };
    });
  }

  insertLineBreak() {
    if (!this.active) return;
    if (!this.breaksAllowed()) {
      this.cb.onFlash('Line breaks aren’t allowed in preformatted text.');
      return;
    }
    const range = this.selectionRange();
    if (!range) return;
    this.mutate('break', () => {
      const pos = this.removeRange(range);
      return pos ? { caret: this.insertBreakAt(pos) } : null;
    });
  }

  // ===================================================================== formatting

  private hasFormat(el: Element | null, f: Format): boolean {
    if (!el) return false;
    const cs = this.win.getComputedStyle(el);
    if (f === 'bold') return parseInt(cs.fontWeight, 10) >= 600;
    if (f === 'italic') return cs.fontStyle !== 'normal';
    for (let e: Element | null = el; e; e = e.parentElement) {
      if (this.win.getComputedStyle(e).textDecorationLine.includes('underline')) return true;
    }
    return false;
  }

  /** Editable text covered by the range, as (node, from, to) pieces. */
  private pieces(block: Element, range: Range): { node: Text; from: number; to: number }[] {
    const out: { node: Text; from: number; to: number }[] = [];
    for (const t of this.segments(block)) {
      if (!range.intersectsNode(t)) continue;
      const from = t === range.startContainer ? range.startOffset : 0;
      const to = t === range.endContainer ? range.endOffset : t.length;
      if (to > from) out.push({ node: t, from, to });
    }
    return out;
  }

  /** The word around a collapsed caret, if the caret is inside or next to one. */
  private wordRange(block: Element, range: Range): Range | null {
    const p = this.toPos(block, range.startContainer, range.startOffset);
    if (!p) return null;
    const v = p.node.data;
    let a = p.offset;
    let b = p.offset;
    while (a > 0 && isWordChar(v[a - 1])) a--;
    while (b < v.length && isWordChar(v[b])) b++;
    if (a === b) return null;
    const r = this.doc.createRange();
    r.setStart(p.node, a);
    r.setEnd(p.node, b);
    return r;
  }

  /** Split a text node so that exactly [from, to) is its own node, and return that node. */
  private isolate(p: { node: Text; from: number; to: number }): Text {
    let t = p.node;
    if (p.to < t.length) this.adopt(t.splitText(p.to));
    if (p.from > 0) t = this.adopt(t.splitText(p.from));
    return t;
  }

  private formattingAncestors(text: Node, block: Element, f: Format): Element[] {
    const out: Element[] = [];
    for (let e = text.parentElement; e && e !== block; e = e.parentElement) if (FORMAT_TAGS[f].includes(e.localName)) out.push(e);
    return out;
  }

  /** Why formatting can't be removed from this text, or null if it can. */
  private unformatBlocker(text: Text, block: Element, f: Format): string | null {
    const adj = ADJECTIVE[f];
    const css = `This text is ${adj} because of the document’s styling (for example a heading or a class), so TextLayer won’t change it.`;
    const tags = this.formattingAncestors(text, block, f);
    if (!tags.length) return css;
    for (const t of tags) {
      if (!this.created.has(t) && t.attributes.length > 0) {
        return `This ${adj} text comes from a tag with attributes (such as a class or style); removing it could change the design.`;
      }
    }
    const top = tags[tags.length - 1];
    for (let e = text.parentElement; e && e !== top; e = e.parentElement) {
      if (tags.includes(e)) continue;
      if (!FORMAT_ELEMENTS.has(e.localName) || (!this.created.has(e) && e.attributes.length > 0)) {
        return `This ${adj} text is inside a styled element, so its formatting can’t be removed here.`;
      }
    }
    if (this.hasFormat(top.parentElement, f)) return css;
    return null;
  }

  /** Move `node` (if inclusive) and everything after it inside `f` into a new copy of `f` placed after it. */
  private splitAfter(f: Element, node: Node, inclusive: boolean): Element {
    let carry: Node[] = inclusive ? [node] : [];
    let cur: Node = node;
    for (;;) {
      const parent = cur.parentNode as Element;
      const rest: Node[] = [];
      for (let s = cur.nextSibling; s; s = s.nextSibling) rest.push(s);
      const clone = this.createEl(parent.localName);
      clone.append(...carry, ...rest);
      if (parent === f) {
        f.after(clone);
        return clone;
      }
      carry = [clone];
      cur = parent;
    }
  }

  private hasContent(n: Node): boolean {
    if (n.nodeType === Node.TEXT_NODE) return (n as Text).length > 0;
    if (n.nodeType === Node.ELEMENT_NODE) {
      const e = n as Element;
      return !FORMAT_ELEMENTS.has(e.localName) || (e.textContent ?? '') !== '' || !!e.querySelector('*:not(b):not(strong):not(i):not(em):not(u)');
    }
    return true;
  }

  private contentAround(f: Element, node: Node, side: 'before' | 'after'): boolean {
    for (let cur: Node = node; cur !== f; cur = cur.parentNode!) {
      for (let s = side === 'after' ? cur.nextSibling : cur.previousSibling; s; s = side === 'after' ? s.nextSibling : s.previousSibling) {
        if (this.hasContent(s)) return true;
      }
    }
    return false;
  }

  private unwrap(el: Element) {
    el.replaceWith(...Array.from(el.childNodes));
  }

  toggleFormat(f: Format) {
    const a = this.active;
    if (this.mode !== 'edit' || !a) {
      this.cb.onFlash('Click into some text first.');
      return;
    }
    let range = this.selectionRange();
    if (!range || !a.el.contains(range.commonAncestorContainer)) return;
    if (range.collapsed) {
      const word = this.wordRange(a.el, range);
      if (!word) {
        this.cb.onFlash('Select some text to format.');
        return;
      }
      range = word;
    }
    const block = a.el;
    const pieces = this.pieces(block, range);
    if (!pieces.length) return;
    const span = this.spanOf(block, range) ?? undefined;
    const on = pieces.map((p) => this.hasFormat(p.node.parentElement, f));
    if (on.every(Boolean)) {
      for (const p of pieces) {
        const why = this.unformatBlocker(p.node, block, f);
        if (why) {
          this.cb.onFlash(why);
          return;
        }
      }
      this.mutate('format', () => {
        for (const p of pieces) {
          const mid = this.isolate(p);
          for (const tag of this.formattingAncestors(mid, block, f)) {
            if (this.contentAround(tag, mid, 'after')) this.splitAfter(tag, mid, false);
            const middle = this.contentAround(tag, mid, 'before') ? this.splitAfter(tag, mid, true) : tag;
            this.unwrap(middle);
          }
        }
        return { span };
      });
    } else {
      const tag = this.preferredTag[f];
      this.mutate('format', () => {
        pieces.forEach((p, i) => {
          if (on[i]) return;
          const mid = this.isolate(p);
          const el = this.createEl(tag);
          mid.before(el);
          el.appendChild(mid);
        });
        return { span };
      });
    }
  }

  /**
   * Tidy formatting TextLayer created: drop emptied tags and merge adjacent
   * identical ones (`<b>a</b><b>b</b>` → `<b>ab</b>`). Original markup is never touched.
   */
  private normalize(block: Element, caret: Pos | null) {
    const isCreatedFormat = (n: Node | null): n is Element =>
      !!n && n.nodeType === Node.ELEMENT_NODE && this.created.has(n) && FORMAT_ELEMENTS.has((n as Element).localName);
    const isEmptyCreatedText = (n: Node | null) =>
      !!n && n.nodeType === Node.TEXT_NODE && this.created.has(n) && (n as Text).length === 0 && n !== caret?.node;
    let changed = true;
    while (changed) {
      changed = false;
      for (const el of Array.from(block.querySelectorAll('b, strong, i, em, u'))) {
        if (!el.isConnected || !isCreatedFormat(el)) continue;
        const empty =
          (el.textContent ?? '') === '' && Array.from(el.querySelectorAll('*')).every((c) => FORMAT_ELEMENTS.has(c.localName));
        if (empty) {
          this.unwrap(el);
          changed = true;
          continue;
        }
        let next = el.nextSibling;
        const skipped: Node[] = [];
        while (isEmptyCreatedText(next)) {
          skipped.push(next!);
          next = next!.nextSibling;
        }
        if (isCreatedFormat(next) && next.localName === el.localName) {
          const last = el.lastChild;
          const first = next.firstChild;
          for (const s of skipped) (s as ChildNode).remove();
          el.append(...Array.from(next.childNodes));
          next.remove();
          if (last?.nodeType === Node.TEXT_NODE && first?.nodeType === Node.TEXT_NODE && this.created.has(first)) {
            const lt = last as Text;
            if (caret && caret.node === first) {
              caret.node = lt;
              caret.offset += lt.length;
            }
            lt.data += (first as Text).data;
            (first as ChildNode).remove();
          }
          changed = true;
        }
      }
    }
  }

  formatState(): FormatState | null {
    const a = this.active;
    const range = this.selectionRange();
    if (!a || !range || !a.el.contains(range.commonAncestorContainer)) return null;
    const nodes: Node[] = range.collapsed ? [range.startContainer] : this.pieces(a.el, range).map((p) => p.node);
    if (!nodes.length) return { bold: false, italic: false, underline: false };
    const el = (n: Node) => (n.nodeType === Node.ELEMENT_NODE ? (n as Element) : n.parentElement);
    const all = (f: Format) => nodes.every((n) => this.hasFormat(el(n), f));
    return { bold: all('bold'), italic: all('italic'), underline: all('underline') };
  }

  private scheduleFormatState() {
    window.clearTimeout(this.formatTimer);
    this.formatTimer = window.setTimeout(() => this.cb.onFormatState(this.formatState()), 30);
  }

  // ===================================================================== input

  private onKeyDown(e: KeyboardEvent) {
    const mod = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (mod && !e.altKey && key === 'z') {
      e.preventDefault();
      if (e.shiftKey) this.redo();
      else this.undo();
      return;
    }
    if (mod && key === 'y') {
      e.preventDefault();
      this.redo();
      return;
    }
    if (!this.active) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      this.deactivate();
      return;
    }
    if (mod && !e.altKey && !e.shiftKey && (key === 'b' || key === 'i' || key === 'u')) {
      e.preventDefault();
      this.toggleFormat(key === 'b' ? 'bold' : key === 'i' ? 'italic' : 'underline');
    }
  }

  private onBeforeInput(e: InputEvent) {
    const t = e.inputType;
    if (!this.active) {
      e.preventDefault();
      return;
    }
    if (t === 'insertCompositionText' || t === 'deleteCompositionText' || t === 'insertFromComposition') return;
    e.preventDefault();
    switch (t) {
      case 'historyUndo':
        return this.undo();
      case 'historyRedo':
        return this.redo();
      case 'insertParagraph':
      case 'insertLineBreak':
        return this.insertLineBreak();
      case 'formatBold':
        return this.toggleFormat('bold');
      case 'formatItalic':
        return this.toggleFormat('italic');
      case 'formatUnderline':
        return this.toggleFormat('underline');
      case 'insertFromDrop':
      case 'deleteByDrag':
        return;
    }
    if (t.startsWith('format')) return this.cb.onFlash('Only bold, italic and underline are supported.');

    let text: string;
    if (t.startsWith('insert')) text = e.data ?? e.dataTransfer?.getData('text/plain') ?? '';
    else if (t.startsWith('delete')) text = '';
    else return;

    let range: StaticRange | Range | null = e.getTargetRanges()[0] ?? this.selectionRange();
    if (!range) return;
    if (t.startsWith('delete') && range.collapsed) range = this.deletionRange(t);
    if (!range || (t.startsWith('delete') && range.collapsed)) return;
    this.replaceText(range, text, t.startsWith('delete') ? 'delete' : 'insert');
  }

  /** Range a collapsed delete would remove, computed by extending the selection like the browser does. */
  private deletionRange(inputType: string): Range | null {
    const sel = this.win.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const backward = inputType.includes('Backward');
    const granularity = inputType.includes('Word') ? 'word' : inputType.includes('Line') ? 'lineboundary' : 'character';
    const anchor = sel.getRangeAt(0).cloneRange();
    sel.modify('extend', backward ? 'backward' : 'forward', granularity);
    const extended = sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
    sel.removeAllRanges();
    sel.addRange(anchor);
    return extended;
  }

  private onPaste(e: ClipboardEvent) {
    if (!this.active) return;
    e.preventDefault();
    const range = this.selectionRange();
    if (range) this.replaceText(range, e.clipboardData?.getData('text/plain') ?? '', 'paste');
  }

  private onCut(e: ClipboardEvent) {
    if (!this.active) return;
    e.preventDefault();
    const range = this.selectionRange();
    if (!range || range.collapsed) return;
    e.clipboardData?.setData('text/plain', range.toString());
    this.replaceText(range, '', 'cut');
  }

  // ===================================================================== reconcile

  /**
   * Safety net for input we cannot intercept (IME composition, platform text
   * services). Plain text changes to editable nodes are kept as an undoable
   * step; anything else is rolled back to the last known state.
   */
  private reconcile() {
    const a = this.active;
    if (!a || this.composing) return;
    this.observer.takeRecords();
    const now = this.snapshot(a.el);
    if (this.sameSnapshot(now, a.state)) return;
    let restored = !this.sameStructure(now, a.state);
    if (!restored) {
      now.texts.forEach(([t, v], i) => {
        if (v !== a.state.texts[i][1] && !this.editableText.has(t)) restored = true;
      });
    }
    if (restored) {
      this.applySnapshot(a.state);
      this.observer.takeRecords();
      this.cb.onFlash('That change would have altered the document structure, so it was undone.');
      return;
    }
    const before = a.state;
    a.state = now;
    this.record({ block: a.el, before, after: now, selBefore: null, selAfter: this.spanOf(a.el, this.selectionRange()), kind: 'compose', time: Date.now() });
    this.updateDirty(a.el);
  }

  // ===================================================================== history

  private record(entry: HistoryEntry) {
    const last = this.undoStack[this.undoStack.length - 1];
    const typing = entry.kind === 'insert' || entry.kind === 'delete';
    const canMerge =
      typing &&
      !!last &&
      last.block === entry.block &&
      last.kind === entry.kind &&
      entry.time - last.time < COALESCE_MS &&
      !!last.selAfter &&
      !!entry.selBefore &&
      (entry.kind === 'delete' || (last.selAfter.start === entry.selBefore.start && entry.selBefore.start === entry.selBefore.end));
    if (canMerge) {
      last.after = entry.after;
      last.selAfter = entry.selAfter;
      last.time = entry.time;
    } else {
      this.undoStack.push(entry);
      if (this.undoStack.length > 500) this.undoStack.shift();
    }
    this.redoStack = [];
  }

  undo() {
    if (this.composing) return;
    this.reconcile();
    const entry = this.undoStack.pop();
    if (!entry) return this.cb.onFlash('Nothing to undo.');
    this.redoStack.push(entry);
    this.restore(entry, 'before');
  }

  redo() {
    if (this.composing) return;
    const entry = this.redoStack.pop();
    if (!entry) return this.cb.onFlash('Nothing to redo.');
    this.undoStack.push(entry);
    this.restore(entry, 'after');
  }

  private restore(entry: HistoryEntry, which: 'before' | 'after') {
    const block = entry.block;
    if (this.mode === 'edit' && this.active?.el !== block) this.activate({ ...this.blockInfo(block), editable: true });
    this.applySnapshot(which === 'before' ? entry.before : entry.after);
    this.observer.takeRecords();
    this.blockCache = new WeakMap();
    if (this.active?.el === block) {
      this.active.state = this.snapshot(block);
      (block as HTMLElement).focus({ preventScroll: true });
      this.setSpan(block, which === 'before' ? entry.selBefore ?? entry.selAfter : entry.selAfter);
    }
    const rect = block.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > this.win.innerHeight) block.scrollIntoView({ block: 'center' });
    this.updateDirty(block);
    this.scheduleFormatState();
  }
}
