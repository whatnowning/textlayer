import type { FNode, SaveOp } from '../shared/edits';
import { INLINE_TAGS } from '../shared/rules';
import {
  buildRenderHtml,
  classifyTexts,
  collectWarnings,
  findBody,
  mappableElements,
  nodeInfos,
  parseModel,
  type DocumentWarnings,
  type NodeInfo,
} from './analyze';
import { HTML_NS, VOID_TAGS, cloneModel, preorder, signature, type MNode } from './model';
import { EditRejected, applyRewrite, applyTextEdit, type RewriteContext } from './rewrite';
import { scanUnits } from './textcodec';

export { EditRejected };

export class UnsupportedDocumentError extends Error {}

export interface EncodingInfo {
  label: string;
  bom: boolean;
  /** Charset declared in the document, if any. */
  declared: string | null;
  /** True when new non-ASCII text must be written as numeric references. */
  asciiOnly: boolean;
}

const UTF8_BOM = [0xef, 0xbb, 0xbf];

export function decodeBytes(bytes: Uint8Array): { text: string; encoding: EncodingInfo } {
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    throw new UnsupportedDocumentError('This file is UTF-16 encoded. TextLayer currently supports UTF-8 documents only.');
  }
  const bom = UTF8_BOM.every((b, i) => bytes[i] === b);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bom ? bytes.subarray(3) : bytes);
  } catch {
    throw new UnsupportedDocumentError(
      'This file is not valid UTF-8. TextLayer currently supports UTF-8 documents only, so it was not opened to avoid corrupting characters.',
    );
  }
  const m = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(text.slice(0, 2048));
  const declared = m ? m[1].toLowerCase() : null;
  const isUtf8Label = (l: string) => l === 'utf-8' || l === 'utf8' || l === 'unicode-1-1-utf-8';
  const asciiOnly = declared !== null && !isUtf8Label(declared);
  return { text, encoding: { label: 'UTF-8', bom, declared, asciiOnly } };
}

export function encodeText(text: string, encoding: EncodingInfo): Uint8Array {
  const body = new TextEncoder().encode(text);
  if (!encoding.bom) return body;
  const out = new Uint8Array(body.length + 3);
  out.set(UTF8_BOM, 0);
  out.set(body, 3);
  return out;
}

/** The markup to use for new line breaks: whichever `<br>` spelling the document uses most. */
export function detectBrMarkup(source: string): string {
  const counts = new Map<string, number>();
  for (const m of source.matchAll(/<br(\s*\/)?\s*>/gi)) {
    const form = m[1] ? (/\s/.test(m[1]) ? '<br />' : '<br/>') : '<br>';
    counts.set(form, (counts.get(form) ?? 0) + 1);
  }
  let best = '<br>';
  let max = counts.get('<br>') ?? 0;
  for (const [form, c] of counts) if (c > max) [best, max] = [form, c];
  return best;
}

export interface TextEntry {
  key: string;
  parentKey: string;
  index: number;
  value: string;
  start: number;
  end: number;
  editable: boolean;
  reason?: string;
}

export interface SavePlan {
  source: string;
  changed: boolean;
  commit(): void;
}

/**
 * A document opened for editing: the exact source plus a keyed model of every
 * node with its current source offsets.
 */
export class EditableDocument {
  readonly encoding: EncodingInfo;
  readonly renderHtml: string;
  readonly warnings: DocumentWarnings;
  readonly nodes: NodeInfo[];
  readonly brMarkup: string;
  private model: MNode;
  private current: string;

  constructor(source: string, encoding: EncodingInfo) {
    this.encoding = encoding;
    this.current = source;
    this.model = parseModel(source);
    const mappable = mappableElements(this.model, source);
    classifyTexts(this.model, source, mappable);
    this.renderHtml = buildRenderHtml(this.model, source, mappable);
    this.warnings = collectWarnings(this.model);
    this.nodes = nodeInfos(mappable);
    this.brMarkup = detectBrMarkup(source);
  }

  static fromBytes(bytes: Uint8Array): EditableDocument {
    const { text, encoding } = decodeBytes(bytes);
    return new EditableDocument(text, encoding);
  }

  get source(): string {
    return this.current;
  }

  /** Every text node inside the body, in document order. */
  get texts(): TextEntry[] {
    const body = findBody(this.model);
    if (!body) return [];
    return preorder(body)
      .filter((n) => n.kind === 'text')
      .map((n) => ({
        key: n.key,
        parentKey: n.parent!.key,
        index: n.parent!.children.indexOf(n),
        value: n.value ?? '',
        start: n.start,
        end: n.end,
        editable: !!n.editable,
        reason: n.reason,
      }));
  }

  /** Current inline content of a block in the edit format (inline elements open, everything else opaque). */
  describe(rootKey: string): FNode[] {
    const root = preorder(this.model).find((n) => n.key === rootKey);
    if (!root) throw new Error(`Unknown node ${rootKey}`);
    const conv = (n: MNode): FNode => {
      if (n.kind === 'text') return { t: 'text', key: n.key, value: n.value ?? '' };
      if (n.kind === 'element' && n.tag === 'br') return { t: 'br', key: n.key };
      if (n.kind === 'element' && n.ns === HTML_NS && INLINE_TAGS.has(n.tag!) && !VOID_TAGS.has(n.tag!)) {
        return { t: 'el', key: n.key, tag: n.tag!, children: n.children.map(conv) };
      }
      return { t: 'orig', key: n.key };
    };
    return root.children.map(conv);
  }

  /**
   * Compute and verify the new source for a set of edits. Nothing changes
   * until `commit()`. Accepts text edits as a `{ key: value }` map.
   */
  planSave(edits: SaveOp[] | Record<string, string>): SavePlan {
    const ops: SaveOp[] = Array.isArray(edits)
      ? edits
      : Object.entries(edits).map(([key, value]) => ({ type: 'text', key, value }));
    const draft = cloneModel(this.model);
    const ctx: RewriteContext = {
      model: draft,
      byKey: new Map(preorder(draft).map((n) => [n.key, n])),
      brMarkup: this.brMarkup,
      escape: { asciiOnly: this.encoding.asciiOnly },
    };
    let next = this.current;
    for (const op of ops) {
      if (op?.type === 'text') next = applyTextEdit(ctx, next, op.key, op.value);
      else if (op?.type === 'rewrite') next = applyRewrite(ctx, next, op.root, op.children);
      else throw new EditRejected('Unknown edit.');
    }
    const changed = next !== this.current;
    if (changed) this.verify(next, draft);
    return {
      source: next,
      changed,
      commit: () => {
        this.model = draft;
        this.current = next;
      },
    };
  }

  /** The patched source must parse into exactly the edited model, and every text must sit where the model says. */
  private verify(next: string, draft: MNode) {
    if (signature(parseModel(next)) !== signature(draft)) {
      throw new EditRejected('Safety check failed: these edits would change the document in an unexpected way, so nothing was saved.');
    }
    for (const n of preorder(draft)) {
      if (n.kind === 'text' && n.editable && scanUnits(next.slice(n.start, n.end)).decoded !== n.value) {
        throw new EditRejected('Safety check failed: text positions are inconsistent, so nothing was saved.');
      }
    }
  }
}
