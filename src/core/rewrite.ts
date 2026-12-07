import { isIsland } from '../shared/rules';
import type { FNode } from '../shared/edits';
import { FORMAT_TAGS, HTML_NS, VOID_TAGS, isCreatedKey, isInside, preorder, type MNode } from './model';
import { escapeText, rewriteRaw, scanUnits, type EscapeOptions } from './textcodec';

export class EditRejected extends Error {}

export interface RewriteContext {
  model: MNode;
  byKey: Map<string, MNode>;
  brMarkup: string;
  escape: EscapeOptions;
}

const NO_BREAK_CONTEXTS = new Set(['pre', 'listing', 'textarea', 'xmp', 'plaintext']);

// ---------------------------------------------------------------- offsets

const fin = (n: number) => Number.isFinite(n);

function shiftAll(n: MNode, d: number) {
  if (fin(n.start)) n.start += d;
  if (fin(n.end)) n.end += d;
  if (fin(n.startTagEnd)) n.startTagEnd += d;
  if (fin(n.endTagStart)) n.endTagStart += d;
}

/**
 * The source of `x` (and possibly its subtree) changed length by `d`.
 * Everything after it moves; it and its ancestors grow at their end.
 */
function shiftAround(model: MNode, x: MNode, d: number) {
  if (d === 0) return;
  const order = preorder(model);
  let j = order.indexOf(x) + 1;
  while (j < order.length && isInside(order[j], x)) j++;
  for (; j < order.length; j++) shiftAll(order[j], d);
  for (let p: MNode | null = x; p; p = p.parent) {
    if (fin(p.end)) p.end += d;
    if (fin(p.endTagStart)) p.endTagStart += d;
  }
}

// ---------------------------------------------------------------- text-only edit

export function applyTextEdit(ctx: RewriteContext, source: string, key: string, value: string): string {
  const x = ctx.byKey.get(key);
  if (!x) throw new EditRejected(`Unknown text ${key}.`);
  if (x.kind !== 'text') throw new EditRejected(`Node ${key} is not text.`);
  if (!x.editable) throw new EditRejected(`Text ${key} is read-only.`);
  if (typeof value !== 'string') throw new EditRejected('Edit values must be strings.');
  if (value === x.value) return source;
  const oldRaw = source.slice(x.start, x.end);
  const raw = rewriteRaw(oldRaw, value, ctx.escape);
  shiftAround(ctx.model, x, raw.length - oldRaw.length);
  x.value = value;
  return source.slice(0, x.start) + raw + source.slice(x.start + oldRaw.length);
}

// ---------------------------------------------------------------- block rewrite

interface Resolved {
  f: FNode;
  node: MNode;
  isNew: boolean;
  children: Resolved[];
}

type TokType = 'S' | 'E' | 'T' | 'O';

interface OrigToken {
  type: TokType;
  node: MNode;
  removed: boolean;
  gap: string;
}

interface FinalToken {
  type: TokType | 'NB';
  r: Resolved;
}

/**
 * Rewrite the inline content of `root` to match `children`, changing only:
 * text, newly created `<br>` / formatting tags, and removed formatting tags
 * (bare b/strong/i/em/u or ones TextLayer created) or created line breaks.
 * Every other byte of the block's source is reproduced exactly.
 */
export function applyRewrite(ctx: RewriteContext, source: string, rootKey: string, children: FNode[]): string {
  const R = ctx.byKey.get(rootKey);
  if (!R || R.kind !== 'element') throw new EditRejected(`Unknown block ${rootKey}.`);
  if (!R.hasStartTag || !fin(R.startTagEnd) || !fin(R.endTagStart) || VOID_TAGS.has(R.tag!) || isIsland(R.tag!, R.ns === HTML_NS)) {
    throw new EditRejected('This block cannot be edited.');
  }
  const contentStart = R.startTagEnd;
  const contentEnd = R.endTagStart;

  // 1. Resolve the requested shape against the model.
  const used = new Map<MNode, 'el' | 'text' | 'opaque'>();
  const created = new Map<string, MNode>();
  const breakForbidden = (() => {
    for (let p: MNode | null = R; p; p = p.parent) if (p.kind === 'element' && NO_BREAK_CONTEXTS.has(p.tag!)) return true;
    return false;
  })();

  const resolve = (f: FNode): Resolved => {
    if (!f || typeof f.key !== 'string') throw new EditRejected('Malformed edit.');
    const existing = ctx.byKey.get(f.key);
    if (existing) {
      if (existing === R || !isInside(existing, R)) throw new EditRejected('Edit refers to content outside its block.');
      if (used.has(existing)) throw new EditRejected('Edit uses a node twice.');
      switch (f.t) {
        case 'text':
          if (existing.kind !== 'text') throw new EditRejected('Type mismatch in edit.');
          if (typeof f.value !== 'string') throw new EditRejected('Malformed edit.');
          if (!existing.editable && f.value !== existing.value) throw new EditRejected('Edit changes read-only text.');
          used.set(existing, 'text');
          return { f, node: existing, isNew: false, children: [] };
        case 'el':
          if (existing.kind !== 'element' || VOID_TAGS.has(existing.tag!) || !fin(existing.startTagEnd) || !fin(existing.endTagStart)) {
            throw new EditRejected('Type mismatch in edit.');
          }
          used.set(existing, 'el');
          return { f, node: existing, isNew: false, children: (f.children ?? []).map(resolve) };
        case 'br':
          if (existing.tag !== 'br') throw new EditRejected('Type mismatch in edit.');
          used.set(existing, 'opaque');
          return { f, node: existing, isNew: false, children: [] };
        case 'orig':
          used.set(existing, 'opaque');
          return { f, node: existing, isNew: false, children: [] };
      }
      throw new EditRejected('Malformed edit.');
    }
    if (!isCreatedKey(f.key) || created.has(f.key)) throw new EditRejected('Edit refers to an unknown node.');
    const n: MNode = {
      key: f.key,
      kind: 'element',
      parent: null,
      children: [],
      start: NaN,
      end: NaN,
      startTagEnd: NaN,
      endTagStart: NaN,
      hasStartTag: true,
      hasEndTag: true,
    };
    created.set(f.key, n);
    switch (f.t) {
      case 'text':
        if (typeof f.value !== 'string') throw new EditRejected('Malformed edit.');
        Object.assign(n, { kind: 'text', value: f.value, editable: true, hasStartTag: false, hasEndTag: false });
        return { f, node: n, isNew: true, children: [] };
      case 'el':
        if (!FORMAT_TAGS.has(f.tag)) throw new EditRejected(`TextLayer cannot create <${String(f.tag)}> elements.`);
        Object.assign(n, { tag: f.tag, ns: HTML_NS, attrs: [] });
        return { f, node: n, isNew: true, children: (f.children ?? []).map(resolve) };
      case 'br':
        if (breakForbidden) throw new EditRejected('Line breaks are not allowed in preformatted text.');
        Object.assign(n, { tag: 'br', ns: HTML_NS, attrs: [], hasEndTag: false });
        return { f, node: n, isNew: true, children: [] };
    }
    throw new EditRejected('Malformed edit.');
  };
  const resolved = children.map(resolve);

  // 2. Original token stream of the block, with the source bytes between tokens.
  const orig: OrigToken[] = [];
  let pos = contentStart;
  const take = (type: TokType, node: MNode, start: number, end: number, removed: boolean) => {
    if (!fin(start) || !fin(end) || start < pos || end < start) throw new EditRejected('This block has unusual markup and cannot be restructured safely.');
    orig.push({ type, node, removed, gap: source.slice(pos, start) });
    pos = end;
  };
  const removable = (n: MNode) =>
    isCreatedKey(n.key) || (n.ns === HTML_NS && FORMAT_TAGS.has(n.tag!) && (n.attrs ?? []).length === 0);
  const walkOld = (n: MNode) => {
    const u = used.get(n);
    if (n.kind === 'text') {
      if (u === 'text') take('T', n, n.start, n.end, false);
      else if (u === 'opaque') take('O', n, n.start, n.end, false);
      else if (isCreatedKey(n.key)) take('T', n, n.start, n.end, true);
      else throw new EditRejected('Edit would delete original text nodes.');
      return;
    }
    if (n.kind === 'comment') {
      if (!u) throw new EditRejected('Edit would remove a comment.');
      take('O', n, n.start, n.end, false);
      return;
    }
    if (u === 'opaque') return take('O', n, n.start, n.end, false);
    if (u === 'el') {
      take('S', n, n.start, n.startTagEnd, false);
      n.children.forEach(walkOld);
      take('E', n, n.endTagStart, n.end, false);
      return;
    }
    // Not present in the new shape.
    if (VOID_TAGS.has(n.tag!)) {
      if (n.tag === 'br' && isCreatedKey(n.key)) return take('O', n, n.start, n.end, true);
      throw new EditRejected(n.tag === 'br' ? 'Line breaks from the original file cannot be removed.' : `Edit would remove a <${n.tag}> element.`);
    }
    if (!removable(n)) throw new EditRejected(`Edit would remove a <${n.tag}> element that has attributes.`);
    take('S', n, n.start, n.startTagEnd, true);
    n.children.forEach(walkOld);
    take('E', n, n.endTagStart, n.end, true);
  };
  R.children.forEach(walkOld);
  if (pos > contentEnd) throw new EditRejected('This block has unusual markup and cannot be restructured safely.');
  const trailing = source.slice(pos, contentEnd);

  // 3. Requested token stream.
  const fin2: FinalToken[] = [];
  const walkNew = (r: Resolved) => {
    if (r.f.t === 'el') {
      fin2.push({ type: 'S', r });
      r.children.forEach(walkNew);
      fin2.push({ type: 'E', r });
    } else if (r.f.t === 'text') fin2.push({ type: 'T', r });
    else if (r.f.t === 'br' && r.isNew) fin2.push({ type: 'NB', r });
    else fin2.push({ type: 'O', r });
  };
  resolved.forEach(walkNew);

  // 4. Existing tokens must appear in the same order: only insertions and removals are allowed.
  const keptOrig = orig.filter((t) => !t.removed);
  const keptNew = fin2.filter((t) => !t.r.isNew);
  if (keptOrig.length !== keptNew.length || keptOrig.some((t, i) => t.node !== keptNew[i].r.node || t.type !== keptNew[i].type)) {
    throw new EditRejected('Edit would reorder or restructure existing markup.');
  }

  // 5. Source for each text. A run of new text that follows an existing text
  // (e.g. the second half of a split) reuses that text's raw source so its
  // character references survive.
  const rawOf = new Map<Resolved, string>();
  const texts = fin2.filter((t) => t.type === 'T').map((t) => t.r);
  for (let i = 0; i < texts.length; ) {
    const head = texts[i];
    let j = i + 1;
    while (j < texts.length && texts[j].isNew) j++;
    const group = texts.slice(i, j);
    if (head.isNew) for (const g of group) rawOf.set(g, escapeText((g.f as { value: string }).value, ctx.escape));
    else groupRaws(source, group, ctx.escape).forEach((raw, k) => rawOf.set(group[k], raw));
    i = j;
  }

  // 6. Emit the new block content.
  const at = new Map<MNode, Partial<Pick<MNode, 'start' | 'end' | 'startTagEnd' | 'endTagStart'>>>();
  const opaqueMoves: { node: MNode; delta: number }[] = [];
  let out = '';
  const mark = (n: MNode, field: 'start' | 'end' | 'startTagEnd' | 'endTagStart') => {
    const m = at.get(n) ?? {};
    m[field] = contentStart + out.length;
    at.set(n, m);
  };
  let i = 0;
  const skipRemoved = () => {
    while (i < orig.length && orig[i].removed) out += orig[i++].gap;
  };
  for (const tok of fin2) {
    const n = tok.r.node;
    if (!tok.r.isNew) {
      skipRemoved();
      out += orig[i++].gap;
    }
    switch (tok.type) {
      case 'S':
        mark(n, 'start');
        out += tok.r.isNew ? `<${n.tag}>` : source.slice(n.start, n.startTagEnd);
        mark(n, 'startTagEnd');
        break;
      case 'E':
        mark(n, 'endTagStart');
        out += tok.r.isNew ? `</${n.tag}>` : source.slice(n.endTagStart, n.end);
        mark(n, 'end');
        break;
      case 'T':
        mark(n, 'start');
        out += rawOf.get(tok.r)!;
        mark(n, 'end');
        break;
      case 'NB':
        mark(n, 'start');
        mark(n, 'startTagEnd');
        out += ctx.brMarkup;
        mark(n, 'end');
        mark(n, 'endTagStart');
        break;
      case 'O':
        opaqueMoves.push({ node: n, delta: contentStart + out.length - n.start });
        mark(n, 'start');
        out += source.slice(n.start, n.end);
        mark(n, 'end');
        break;
    }
  }
  skipRemoved();
  if (i !== orig.length) throw new EditRejected('Internal error while rewriting block.');
  out += trailing;

  // 7. Update the model: shift everything outside the block, then rebuild the block.
  shiftAround(ctx.model, R, out.length - (contentEnd - contentStart));
  for (const { node, delta } of opaqueMoves) {
    for (const d of preorder(node)) if (d !== node) shiftAll(d, delta);
    if (node.kind === 'element') {
      if (fin(node.startTagEnd)) node.startTagEnd += delta;
      if (fin(node.endTagStart)) node.endTagStart += delta;
    }
  }
  for (const [n, m] of at) Object.assign(n, m);

  const oldSubtree = preorder(R).filter((n) => n !== R);
  const attach = (r: Resolved, parent: MNode): MNode => {
    const n = r.node;
    n.parent = parent;
    if (r.f.t === 'text') n.value = r.f.value;
    if (r.f.t === 'el') n.children = r.children.map((c) => attach(c, n));
    return n;
  };
  R.children = resolved.map((r) => attach(r, R));
  const nowIn = new Set(preorder(R));
  for (const n of oldSubtree) if (!nowIn.has(n)) ctx.byKey.delete(n.key);
  for (const n of created.values()) ctx.byKey.set(n.key, n);

  return source.slice(0, contentStart) + out + source.slice(contentEnd);
}

/**
 * Raw source for an existing text followed by new texts (its split-off parts
 * or newly typed text). Untouched character references are kept by rewriting
 * the combined text minimally and cutting it at unit boundaries.
 */
function groupRaws(source: string, group: Resolved[], escape: EscapeOptions): string[] {
  const head = group[0].node;
  const values = group.map((g) => (g.f as { value: string }).value);
  const oldRaw = source.slice(head.start, head.end);
  const fallback = () => [values[0] === head.value ? oldRaw : rewriteRaw(oldRaw, values[0], escape), ...values.slice(1).map((v) => escapeText(v, escape))];
  if (!head.editable) {
    if (values[0] !== head.value) throw new EditRejected('Edit changes read-only text.');
    return [oldRaw, ...values.slice(1).map((v) => escapeText(v, escape))];
  }
  if (group.length === 1) return fallback();
  const combined = values.join('');
  const raw = combined === head.value ? oldRaw : rewriteRaw(oldRaw, combined, escape);
  const { units } = scanUnits(raw);
  const rawAt = new Map<number, number>();
  for (const u of units) if (!rawAt.has(u.decStart)) rawAt.set(u.decStart, u.rawStart);
  rawAt.set(combined.length, raw.length);
  const pieces: string[] = [];
  let decPos = 0;
  let rawPos = 0;
  for (const v of values) {
    const endRaw = rawAt.get(decPos + v.length);
    if (endRaw === undefined) return fallback();
    pieces.push(raw.slice(rawPos, endRaw));
    decPos += v.length;
    rawPos = endRaw;
  }
  if (pieces.some((p, k) => scanUnits(p).decoded !== values[k])) return fallback();
  return pieces;
}
