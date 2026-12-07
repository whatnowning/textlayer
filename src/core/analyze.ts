import { parse } from 'parse5';
import { RAW_TEXT_TAGS, READONLY_REASONS, isIsland } from '../shared/rules';
import { HTML_NS, buildModel, preorder, type MNode } from './model';
import { scanUnits } from './textcodec';

// Minimal structural typing for parse5's default tree adapter.
export interface PNode {
  nodeName: string;
  tagName?: string;
  namespaceURI?: string;
  attrs?: { name: string; value: string; prefix?: string; namespace?: string }[];
  value?: string;
  data?: string;
  name?: string;
  childNodes?: PNode[];
  content?: PNode;
  parentNode?: PNode | null;
  sourceCodeLocation?: {
    startOffset: number;
    endOffset: number;
    startTag?: { startOffset: number; endOffset: number };
    endTag?: { startOffset: number; endOffset: number };
  } | null;
}

export interface DocumentWarnings {
  scripts: number;
  eventHandlers: number;
  remoteResources: string[];
}

/** A text or comment node the editor maps by (parent element key, child index). */
export interface NodeInfo {
  key: string;
  parentKey: string;
  index: number;
  kind: 'text' | 'comment';
  value: string;
  editable: boolean;
  reason?: string;
}

export const PARSE_OPTIONS = { sourceCodeLocationInfo: true, scriptingEnabled: false } as const;

export const SCRIPT_DISABLED_TYPE = 'text/x-textlayer-disabled';

export function parseModel(source: string): MNode {
  return buildModel(parse(source, PARSE_OPTIONS) as unknown as PNode);
}

export function findBody(root: MNode): MNode | null {
  const html = root.children.find((n) => n.tag === 'html');
  return html?.children.find((n) => n.tag === 'body') ?? null;
}

function insideIsland(node: MNode): boolean {
  for (let p = node.parent; p && p.kind === 'element'; p = p.parent) {
    if (isIsland(p.tag!, p.ns === HTML_NS)) return true;
    if (p.tag === 'body') break;
  }
  return false;
}

/** Elements in the body that can carry a `data-tl-id` hook: explicit, unambiguous start tags. */
export function mappableElements(model: MNode, source: string): Set<MNode> {
  const all = preorder(model);
  const owners = new Map<number, number>();
  for (const n of all) if (n.kind === 'element' && n.hasStartTag) owners.set(n.start, (owners.get(n.start) ?? 0) + 1);
  const body = findBody(model);
  const out = new Set<MNode>();
  if (!body) return out;
  const visit = (n: MNode) => {
    if (n.kind !== 'element') return;
    if (n.hasStartTag && owners.get(n.start) === 1) {
      const raw = source.slice(n.start + 1, n.start + 1 + n.tag!.length).toLowerCase();
      if (source[n.start] === '<' && raw === n.tag!.toLowerCase()) out.add(n);
    }
    if (n.ns === HTML_NS && RAW_TEXT_TAGS.has(n.tag!)) return;
    n.children.forEach(visit);
  };
  visit(body);
  return out;
}

/** Decide, for every text node in the body, whether it can be edited. */
export function classifyTexts(model: MNode, source: string, mappable: Set<MNode>) {
  for (const n of preorder(model)) {
    if (n.kind !== 'text') continue;
    n.editable = false;
    n.reason = undefined;
    const parent = n.parent!;
    if (parent.kind !== 'element' || !isInsideBody(n)) continue;
    if (parent.ns === HTML_NS && RAW_TEXT_TAGS.has(parent.tag!)) continue;
    if (insideIsland(n)) continue; // the renderer explains island text
    if (!parent.hasStartTag || Number.isNaN(n.start)) {
      n.reason = READONLY_REASONS.implied;
      continue;
    }
    if (!mappable.has(parent)) {
      n.reason = READONLY_REASONS.duplicate;
      continue;
    }
    if (scanUnits(source.slice(n.start, n.end)).decoded !== n.value) {
      n.reason = READONLY_REASONS.mismatch;
      continue;
    }
    n.editable = true;
  }
}

function isInsideBody(n: MNode) {
  for (let p = n.parent; p; p = p.parent) if (p.tag === 'body') return true;
  return false;
}

export function collectWarnings(model: MNode): DocumentWarnings {
  const warnings: DocumentWarnings = { scripts: 0, eventHandlers: 0, remoteResources: [] };
  for (const n of preorder(model)) {
    if (n.kind !== 'element') continue;
    for (const a of n.attrs ?? []) {
      if (/^on/i.test(a.name)) warnings.eventHandlers++;
      if (['src', 'href', 'srcset', 'poster', 'data'].includes(a.name) && /^\s*(https?:)?\/\//i.test(a.value)) {
        if (!(n.tag === 'a' && a.name === 'href')) warnings.remoteResources.push(a.value.trim());
      }
    }
    if (n.tag === 'style') {
      const css = n.children.map((c) => c.value ?? '').join('');
      for (const m of css.matchAll(/(?:@import\s+(?:url\()?|url\()\s*['"]?((?:https?:)?\/\/[^'")\s;]+)/gi)) {
        warnings.remoteResources.push(m[1]);
      }
    }
    if (n.tag === 'script' && n.ns === HTML_NS) warnings.scripts++;
  }
  return warnings;
}

/**
 * Render copy: the source with a `data-tl-id` hook on every mappable element
 * and every script disabled. Never saved.
 */
export function buildRenderHtml(model: MNode, source: string, mappable: Set<MNode>): string {
  const insertions: { at: number; text: string }[] = [];
  for (const n of preorder(model)) {
    if (n.kind !== 'element') continue;
    if (n.tag === 'script' && n.ns === HTML_NS && n.hasStartTag && source.slice(n.start, n.start + 7).toLowerCase() === '<script') {
      insertions.push({ at: n.start + 7, text: ` type="${SCRIPT_DISABLED_TYPE}"` });
    }
    if (mappable.has(n)) {
      insertions.push({ at: n.start + 1 + n.tag!.length, text: ` data-tl-id="${n.key}"` });
    }
  }
  insertions.sort((a, b) => b.at - a.at);
  let html = source;
  for (const ins of insertions) html = html.slice(0, ins.at) + ins.text + html.slice(ins.at);
  return html;
}

/** Text and comment children of hooked elements, for the editor to map positionally. */
export function nodeInfos(mappable: Set<MNode>): NodeInfo[] {
  const out: NodeInfo[] = [];
  for (const el of mappable) {
    el.children.forEach((c, index) => {
      if (c.kind === 'text' || c.kind === 'comment') {
        out.push({ key: c.key, parentKey: el.key, index, kind: c.kind, value: c.value ?? '', editable: !!c.editable, reason: c.reason });
      }
    });
  }
  return out;
}
