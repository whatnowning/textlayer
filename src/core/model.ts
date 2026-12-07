import type { PNode } from './analyze';

/**
 * TextLayer's own document model: one node per parsed node, identified by a
 * stable key, with exact source offsets that are kept current across saves.
 *
 * Keys of nodes from the original file are decimal strings; nodes created in
 * the editor have keys starting with "n" (see `isCreatedKey`).
 */
export interface MNode {
  key: string;
  kind: 'document' | 'doctype' | 'element' | 'text' | 'comment';
  tag?: string;
  ns?: string;
  attrs?: { name: string; value: string; prefix?: string }[];
  /** Text value, comment data or doctype name. */
  value?: string;
  parent: MNode | null;
  children: MNode[];
  /** Template content (kept separate, like the DOM). */
  content?: MNode[];
  /** Source offsets; NaN when the parser created the node implicitly. */
  start: number;
  end: number;
  startTagEnd: number;
  endTagStart: number;
  hasStartTag: boolean;
  hasEndTag: boolean;
  /** Text only: whether the text can be edited, and why not. */
  editable?: boolean;
  reason?: string;
}

export const HTML_NS = 'http://www.w3.org/1999/xhtml';

export const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** Tags the editor may create, and (when bare) remove. */
export const FORMAT_TAGS = new Set(['b', 'strong', 'i', 'em', 'u']);

export const isCreatedKey = (key: string) => key.startsWith('n');

export function buildModel(doc: PNode): MNode {
  let next = 0;
  const convert = (p: PNode, parent: MNode | null): MNode => {
    const loc = p.sourceCodeLocation;
    const kind: MNode['kind'] =
      p.nodeName === '#document' || p.nodeName === '#document-fragment'
        ? 'document'
        : p.nodeName === '#documentType'
          ? 'doctype'
          : p.nodeName === '#text'
            ? 'text'
            : p.nodeName === '#comment'
              ? 'comment'
              : 'element';
    const n: MNode = {
      key: String(next++),
      kind,
      parent,
      children: [],
      start: loc?.startOffset ?? NaN,
      end: loc?.endOffset ?? NaN,
      startTagEnd: NaN,
      endTagStart: NaN,
      hasStartTag: false,
      hasEndTag: false,
    };
    if (kind === 'element') {
      n.tag = p.tagName;
      n.ns = p.namespaceURI;
      n.attrs = (p.attrs ?? []).map((a) => ({ name: a.name, value: a.value, prefix: a.prefix }));
      const st = loc?.startTag;
      const et = (loc as { endTag?: { startOffset: number; endOffset: number } } | null | undefined)?.endTag;
      n.hasStartTag = !!st;
      n.startTagEnd = st?.endOffset ?? NaN;
      n.hasEndTag = !!et;
      n.endTagStart = et ? et.startOffset : n.end;
    } else if (kind === 'text') {
      n.value = p.value ?? '';
    } else if (kind === 'comment') {
      n.value = p.data ?? '';
    } else if (kind === 'doctype') {
      n.value = p.name ?? '';
    }
    n.children = (p.childNodes ?? []).map((c) => convert(c, n));
    if (p.content) n.content = (p.content.childNodes ?? []).map((c) => convert(c, n));
    return n;
  };
  return convert(doc, null);
}

/** Pre-order list of every node, including template content. */
export function preorder(root: MNode): MNode[] {
  const out: MNode[] = [];
  const walk = (n: MNode) => {
    out.push(n);
    n.children.forEach(walk);
    n.content?.forEach(walk);
  };
  walk(root);
  return out;
}

export function cloneModel(root: MNode): MNode {
  const clone = (n: MNode, parent: MNode | null): MNode => {
    const c: MNode = { ...n, parent, attrs: n.attrs?.map((a) => ({ ...a })), children: [] };
    c.children = n.children.map((k) => clone(k, c));
    if (n.content) c.content = n.content.map((k) => clone(k, c));
    return c;
  };
  return clone(root, null);
}

/**
 * Canonical description of a document: elements with attributes, comments and
 * text. Adjacent text is merged and empty text skipped, because source code
 * cannot express the difference.
 */
export function signature(root: MNode): string {
  const out: string[] = [];
  let text = '';
  const flush = () => {
    if (text !== '') out.push('T' + JSON.stringify(text));
    text = '';
  };
  const walk = (n: MNode) => {
    switch (n.kind) {
      case 'text':
        text += n.value ?? '';
        return;
      case 'comment':
        flush();
        out.push('C' + JSON.stringify(n.value ?? ''));
        return;
      case 'doctype':
        flush();
        out.push('D' + JSON.stringify(n.value ?? ''));
        return;
      case 'element': {
        flush();
        const attrs = (n.attrs ?? []).map((a) => `${a.prefix ? a.prefix + ':' : ''}${a.name}=${JSON.stringify(a.value)}`).join(' ');
        out.push(`<${n.ns}|${n.tag} ${attrs}>`);
        n.children.forEach(walk);
        if (n.content) {
          flush();
          out.push('#content');
          n.content.forEach(walk);
        }
        flush();
        out.push('</>');
        return;
      }
      default:
        n.children.forEach(walk);
        flush();
    }
  };
  walk(root);
  return out.join('\n');
}

export function isInside(n: MNode, ancestor: MNode): boolean {
  for (let p: MNode | null = n; p; p = p.parent) if (p === ancestor) return true;
  return false;
}
