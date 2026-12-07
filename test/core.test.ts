import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PARSE_OPTIONS, SCRIPT_DISABLED_TYPE, parseModel, type PNode } from '../src/core/analyze';
import { EditableDocument, UnsupportedDocumentError, decodeBytes, detectBrMarkup, encodeText } from '../src/core/document';
import { buildModel, preorder, signature, type MNode } from '../src/core/model';
import { escapeText, rewriteRaw, scanUnits } from '../src/core/textcodec';
import type { FNode, SaveOp } from '../src/shared/edits';
import { parse } from 'parse5';

const fixture = (name: string) => readFileSync(join(__dirname, 'fixtures', name));
const fixtureText = (name: string) => fixture(name).toString('utf8').replace(/^﻿/, '');
const open = (name: string) => EditableDocument.fromBytes(fixture(name));
const openSource = (src: string) => EditableDocument.fromBytes(new TextEncoder().encode(src));

function text(doc: EditableDocument, contains: string) {
  const t = doc.texts.find((e) => e.value.includes(contains));
  if (!t) throw new Error(`No text containing ${JSON.stringify(contains)}`);
  return t;
}

/** Save + reopen from bytes, like a real save to disk. */
function saveAndReopen(doc: EditableDocument, edits: SaveOp[] | Record<string, string>) {
  const plan = doc.planSave(edits);
  plan.commit();
  const bytes = encodeText(plan.source, doc.encoding);
  return { source: plan.source, bytes, reopened: EditableDocument.fromBytes(bytes) };
}

const markupOnly = (source: string) =>
  signature(parseModel(source))
    .split('\n')
    .filter((l) => !l.startsWith('T'))
    .join('\n');

// ------------------------------------------------------------- edit-shape helpers (mirror what the editor sends)

let seq = 0;
const nk = () => `n${++seq}`;

function findText(list: FNode[], contains: string): { list: FNode[]; i: number; node: Extract<FNode, { t: 'text' }> } | null {
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (f.t === 'text' && f.value.includes(contains)) return { list, i, node: f };
    if (f.t === 'el') {
      const r = findText(f.children, contains);
      if (r) return r;
    }
  }
  return null;
}

/** Split the text containing `marker` right after `marker` and put a new <br> there. */
function insertBreak(children: FNode[], marker: string) {
  const r = findText(children, marker)!;
  const at = r.node.value.indexOf(marker) + marker.length;
  const rest = r.node.value.slice(at);
  r.node.value = r.node.value.slice(0, at);
  r.list.splice(r.i + 1, 0, { t: 'br', key: nk() }, { t: 'text', key: nk(), value: rest });
}

/** Wrap the first occurrence of `word` inside its text node in a new <tag>. */
function wrap(children: FNode[], word: string, tag: string) {
  const r = findText(children, word)!;
  const v = r.node.value;
  const a = v.indexOf(word);
  const b = a + word.length;
  r.node.value = v.slice(0, a);
  const pieces: FNode[] = [{ t: 'el', key: nk(), tag, children: [{ t: 'text', key: nk(), value: word }] }];
  if (b < v.length) pieces.push({ t: 'text', key: nk(), value: v.slice(b) });
  r.list.splice(r.i + 1, 0, ...pieces);
}

function rewrite(doc: EditableDocument, contains: string, mutate: (children: FNode[]) => void): SaveOp[] {
  const root = text(doc, contains).parentKey;
  const children = doc.describe(root);
  mutate(children);
  return [{ type: 'rewrite', root, children }];
}

const fixtures = ['minimal-report.html', 'styled-report.html', 'inline-formatting.html', 'entities.html', 'malicious.html', 'board-report.html'];

// ===================================================================== codec

describe('text codec', () => {
  it('decodes character references exactly like the parser', () => {
    const { decoded } = scanUnits('Caf&eacute; &amp; &copy 2026 &#x1F600; AT&T &NotEqualTilde; &#128;');
    expect(decoded).toBe('Café & © 2026 😀 AT&T ≂̸ €');
  });

  it('escapes markup-significant characters', () => {
    expect(escapeText('<b>Tom & Jerry</b>')).toBe('&lt;b&gt;Tom &amp; Jerry&lt;/b&gt;');
    expect(escapeText('naïve — 😀', { asciiOnly: true })).toBe('na&#xEF;ve &#x2014; &#x1F600;');
  });

  it('rewrites only the changed span and keeps untouched entities', () => {
    expect(rewriteRaw('Caf&eacute; &amp; Bar&nbsp;&mdash; menu', 'Café & Pub — menu')).toBe('Caf&eacute; &amp; Pub&nbsp;&mdash; menu');
    expect(rewriteRaw('A&amp;B', 'A&C')).toBe('A&amp;C');
  });

  it('never lets new text combine with a bare ampersand into an entity', () => {
    expect(scanUnits(rewriteRaw('AT& T', 'AT&amp; T')).decoded).toBe('AT&amp; T');
  });

  it('handles surrogate pairs without splitting them', () => {
    expect(scanUnits(rewriteRaw('x &#x1F600; y', 'x 😁 y')).decoded).toBe('x 😁 y');
    expect(rewriteRaw('x 😀 y', 'x 😁 y')).toBe('x 😁 y');
  });

  it('detects the document’s line-break style', () => {
    expect(detectBrMarkup('<p>a</p>')).toBe('<br>');
    expect(detectBrMarkup('a<br/>b<br/>c<br>')).toBe('<br/>');
    expect(detectBrMarkup('a<br />b')).toBe('<br />');
  });
});

// ===================================================================== every fixture

describe.each(fixtures)('%s', (name) => {
  it('maps every editable text node to its exact source slice', () => {
    const doc = open(name);
    const editable = doc.texts.filter((t) => t.editable);
    expect(editable.length).toBeGreaterThan(0);
    for (const t of editable) expect(scanUnits(doc.source.slice(t.start, t.end)).decoded).toBe(t.value);
  });

  it('render copy has the same structure and its hooks point at the right nodes', () => {
    const doc = open(name);
    const render = buildModel(parse(doc.renderHtml, PARSE_OPTIONS) as unknown as PNode);
    const byHook = new Map<string, MNode>();
    for (const n of preorder(render)) {
      const hook = n.attrs?.find((a) => a.name === 'data-tl-id');
      if (hook) byHook.set(hook.value, n);
      if (n.attrs) n.attrs = n.attrs.filter((a) => a.name !== 'data-tl-id' && !(n.tag === 'script' && a.name === 'type'));
    }
    for (const info of doc.nodes) expect(byHook.get(info.parentKey)!.children[info.index].value).toBe(info.value);
    const original = parseModel(doc.source);
    for (const n of preorder(original)) if (n.tag === 'script' && n.attrs) n.attrs = n.attrs.filter((a) => a.name !== 'type');
    expect(signature(render)).toBe(signature(original));
  });

  it('saving with no edits reproduces the file byte for byte', () => {
    const doc = open(name);
    const plan = doc.planSave({});
    expect(plan.changed).toBe(false);
    expect(Buffer.from(encodeText(plan.source, doc.encoding)).equals(fixture(name))).toBe(true);
  });

  it('rewriting every block with an unchanged shape reproduces the file byte for byte', () => {
    const doc = open(name);
    const roots = [...new Set(doc.texts.filter((t) => t.editable && t.value.trim()).map((t) => t.parentKey))];
    const ops: SaveOp[] = roots.map((root) => ({ type: 'rewrite', root, children: doc.describe(root) }));
    const plan = doc.planSave(ops);
    expect(plan.source).toBe(doc.source);
  });

  it('edits every editable text node and survives save/reopen', () => {
    const doc = open(name);
    const edits: Record<string, string> = {};
    for (const t of doc.texts) if (t.editable && t.value.trim()) edits[t.key] = `${t.value} [edited ${t.key}]`;
    const { reopened, source } = saveAndReopen(doc, edits);
    const after = reopened.texts;
    const before = doc.texts;
    expect(after.map((t) => t.value)).toEqual(before.map((t) => t.value));
    expect(markupOnly(source)).toBe(markupOnly(fixtureText(name)));
  });
});

// ===================================================================== text edits (v1 behaviour)

describe('source preservation', () => {
  it('a single word change touches only that word in the file', () => {
    const doc = open('minimal-report.html');
    const t = text(doc, 'Revenue grew steadily');
    const { source } = saveAndReopen(doc, { [t.key]: 'Revenue grew rapidly across all regions.' });
    expect(source).toBe(fixtureText('minimal-report.html').replace('steadily', 'rapidly'));
  });

  it('preserves nested inline tags when editing text inside and around them', () => {
    const doc = open('inline-formatting.html');
    const { source } = saveAndReopen(doc, {
      [text(doc, 'bold words').key]: 'strong words',
      [text(doc, 'This sentence has').key]: 'This line has ',
      [text(doc, 'bold italic').key]: 'very bold italic',
    });
    expect(source).toContain('<p>This line has <strong>strong words</strong>, some <em>italic words</em>, and <b><i>very bold italic</i></b> text.</p>');
  });

  it('keeps inline elements when their text is emptied, and allows refilling later', () => {
    const doc = open('inline-formatting.html');
    const bold = text(doc, 'bold words');
    let { source } = saveAndReopen(doc, { [bold.key]: '' });
    expect(source).toContain('<strong></strong>');
    const plan = doc.planSave({ [bold.key]: 'restored' });
    plan.commit();
    source = plan.source;
    expect(source).toBe(fixtureText('inline-formatting.html').replace('bold words', 'restored'));
  });

  it('escapes user-typed markup so it stays text', () => {
    const doc = open('minimal-report.html');
    const evil = '<script>alert(1)</script> & <b>not bold</b>';
    const { source, reopened } = saveAndReopen(doc, { [text(doc, 'Customer retention').key]: evil });
    expect(source).toContain('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;b&gt;not bold&lt;/b&gt;');
    expect(reopened.texts.find((e) => e.value === evil)).toBeTruthy();
    expect(reopened.warnings.scripts).toBe(0);
  });

  it('preserves entities, CRLF line endings and the UTF-8 BOM', () => {
    const doc = open('entities.html');
    expect(doc.encoding.bom).toBe(true);
    const h1 = text(doc, 'Caf');
    expect(h1.value).toBe('Café & Bar — “Menu”');
    const para = text(doc, 'Multi-line');
    const { bytes, source } = saveAndReopen(doc, {
      [h1.key]: 'Café & Bistro — “Menu”',
      [para.key]: para.value.replace('paragraph', 'section'),
    });
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    expect(source).toContain('<h1>Caf&eacute; &amp; Bistro&nbsp;&mdash; &ldquo;Menu&rdquo;</h1>');
    expect(source).toContain('Multi-line\r\nsection text\r\nwith CRLF.');
  });

  it('writes non-ASCII as numeric references when the file declares a legacy charset', () => {
    const doc = openSource('<!doctype html><meta charset="windows-1252"><p>Hello world</p>');
    expect(doc.encoding.asciiOnly).toBe(true);
    expect(doc.planSave({ [text(doc, 'Hello').key]: 'Héllo — world' }).source).toContain('<p>H&#xE9;llo &#x2014; world</p>');
  });

  it('applies many edits across the (fictional) board report with minimal diffs', () => {
    const doc = open('board-report.html');
    const { source } = saveAndReopen(doc, {
      [text(doc, 'US Expansion').key]: 'US Market Entry',
      [text(doc, 'Defer a dedicated US expansion.').key]: 'Pause a dedicated US expansion.',
      [doc.texts.find((t) => t.value === 'Kestrel Rides')!.key]: 'Kestrel Rides (US)',
    });
    expect(source).toBe(
      fixtureText('board-report.html')
        .replace('<h1>US Expansion</h1>', '<h1>US Market Entry</h1>')
        .replace('<h2>Defer a dedicated', '<h2>Pause a dedicated')
        .replace('<tr><td>Kestrel Rides</td>', '<tr><td>Kestrel Rides (US)</td>'),
    );
  });
});

// ===================================================================== phase 1: line breaks

describe('line breaks', () => {
  it('inserts <br> at the exact source position', () => {
    const doc = open('minimal-report.html');
    const { source, reopened } = saveAndReopen(doc, rewrite(doc, 'Revenue grew', (c) => insertBreak(c, 'steadily ')));
    expect(source).toBe(fixtureText('minimal-report.html').replace('steadily across', 'steadily <br>across'));
    expect(reopened.texts.some((t) => t.value === 'across all regions.')).toBe(true);
  });

  it('matches the document’s self-closing <br/> style', () => {
    const src = '<!doctype html><p>a<br/>b</p><p>Hello world</p>';
    const doc = openSource(src);
    expect(doc.planSave(rewrite(doc, 'Hello', (c) => insertBreak(c, 'Hello'))).source).toBe(src.replace('Hello world', 'Hello<br/> world'));
  });

  it('keeps entities on both sides of an inserted break intact', () => {
    const doc = open('entities.html');
    const { source } = saveAndReopen(doc, rewrite(doc, 'Caf', (c) => insertBreak(c, 'Café & ')));
    expect(source).toBe(fixtureText('entities.html').replace('<h1>Caf&eacute; &amp; Bar', '<h1>Caf&eacute; &amp; <br>Bar'));
  });

  it('works in CRLF files without touching line endings', () => {
    const doc = open('entities.html');
    const { source } = saveAndReopen(doc, rewrite(doc, 'Multi-line', (c) => insertBreak(c, 'paragraph text')));
    expect(source).toBe(fixtureText('entities.html').replace('paragraph text\r\nwith', 'paragraph text<br>\r\nwith'));
  });

  it('multi-line paste: several breaks and new text in one block', () => {
    const doc = open('minimal-report.html');
    const ops = rewrite(doc, 'Customer retention', (c) => {
      const r = findText(c, 'Customer retention')!;
      r.list.push({ t: 'br', key: nk() }, { t: 'text', key: nk(), value: 'Line two & more' }, { t: 'br', key: nk() }, { t: 'text', key: nk(), value: 'Line three' });
    });
    const { source } = saveAndReopen(doc, ops);
    expect(source).toBe(
      fixtureText('minimal-report.html').replace('above target.</p>', 'above target.<br>Line two &amp; more<br>Line three</p>'),
    );
  });

  it('a break added and saved can be removed again in a later save', () => {
    const doc = open('minimal-report.html');
    const ops = rewrite(doc, 'Revenue grew', (c) => insertBreak(c, 'steadily '));
    saveAndReopen(doc, ops);
    const root = (ops[0] as { root: string }).root;
    const children = doc.describe(root).filter((f) => f.t !== 'br');
    const { source } = saveAndReopen(doc, [{ type: 'rewrite', root, children }]);
    expect(source).toBe(fixtureText('minimal-report.html'));
  });

  it('refuses to remove line breaks that were in the original file', () => {
    const doc = open('inline-formatting.html');
    const ops = rewrite(doc, 'Line one', (c) => c.splice(c.findIndex((f) => f.t === 'br'), 1));
    expect(() => doc.planSave(ops)).toThrow(/original file/);
  });

  it('refuses line breaks inside <pre>', () => {
    const doc = open('entities.html');
    expect(() => doc.planSave(rewrite(doc, 'preformatted', (c) => insertBreak(c, 'preformatted')))).toThrow(/preformatted/);
  });
});

// ===================================================================== phase 2: formatting

describe('formatting', () => {
  it('wraps a word in a new tag and nothing else changes', () => {
    const doc = open('minimal-report.html');
    const { source, reopened } = saveAndReopen(doc, rewrite(doc, 'Revenue grew', (c) => wrap(c, 'steadily', 'strong')));
    expect(source).toBe(fixtureText('minimal-report.html').replace('grew steadily across', 'grew <strong>steadily</strong> across'));
    const root = reopened.texts.find((t) => t.value === 'steadily')!;
    expect(reopened.describe(text(reopened, 'Revenue').parentKey).some((f) => f.t === 'el' && f.tag === 'strong' && f.key === root.parentKey)).toBe(true);
  });

  it('wraps each piece separately when a selection crosses an existing <strong>', () => {
    const doc = open('inline-formatting.html');
    const ops = rewrite(doc, 'This sentence', (c) => {
      wrap(c, 'has ', 'b');
      wrap(c, 'bold', 'b');
    });
    const { source } = saveAndReopen(doc, ops);
    expect(source).toBe(
      fixtureText('inline-formatting.html').replace(
        'This sentence has <strong>bold words</strong>',
        'This sentence <b>has </b><strong><b>bold</b> words</strong>',
      ),
    );
  });

  it('wraps across <span class> boundaries without misnesting', () => {
    const doc = open('styled-report.html');
    const ops = rewrite(doc, 'Figures are', (c) => {
      wrap(c, 'are ', 'em');
      wrap(c, 'unaudited', 'em');
    });
    const { source } = saveAndReopen(doc, ops);
    expect(source).toBe(
      fixtureText('styled-report.html').replace(
        'Figures are <span class="note">unaudited <span',
        'Figures <em>are </em><span class="note"><em>unaudited</em> <span',
      ),
    );
  });

  it('keeps entities next to an inserted tag', () => {
    const doc = open('entities.html');
    const { source } = saveAndReopen(doc, rewrite(doc, 'Caf', (c) => wrap(c, 'Bar', 'b')));
    expect(source).toBe(fixtureText('entities.html').replace('&amp; Bar&nbsp;&mdash;', '&amp; <b>Bar</b>&nbsp;&mdash;'));
  });

  it('formatting in a CRLF file keeps every line ending', () => {
    const doc = open('entities.html');
    const { source } = saveAndReopen(doc, rewrite(doc, 'Multi-line', (c) => wrap(c, 'paragraph', 'u')));
    expect(source).toBe(fixtureText('entities.html').replace('Multi-line\r\nparagraph', 'Multi-line\r\n<u>paragraph</u>'));
  });

  it('a merged tag spanning former pieces is written once; removing an emptied created tag restores the file', () => {
    const doc = open('minimal-report.html');
    const root = text(doc, 'Revenue grew').parentKey;
    const t = text(doc, 'Revenue grew');
    // "grew " + "steadily" as two pieces merged into one <b> (what the editor does after two adjacent bolds).
    const merged: FNode[] = [
      { t: 'text', key: t.key, value: 'Revenue ' },
      { t: 'el', key: nk(), tag: 'b', children: [{ t: 'text', key: nk(), value: 'grew ' }, { t: 'text', key: nk(), value: 'steadily' }] },
      { t: 'text', key: nk(), value: ' across all regions.' },
    ];
    let { source } = saveAndReopen(doc, [{ type: 'rewrite', root, children: merged }]);
    expect(source).toBe(fixtureText('minimal-report.html').replace('Revenue grew steadily across', 'Revenue <b>grew steadily</b> across'));
    // Delete the bold text entirely; the empty created <b> is dropped.
    const children = doc.describe(root).filter((f) => f.t !== 'el');
    (children[0] as { value: string }).value = 'Revenue ';
    ({ source } = saveAndReopen(doc, [{ type: 'rewrite', root, children }]));
    expect(source).toBe(fixtureText('minimal-report.html').replace('Revenue grew steadily across', 'Revenue  across'));
  });

  it('removes a bare original <strong> entirely', () => {
    const doc = open('inline-formatting.html');
    const ops = rewrite(doc, 'This sentence', (c) => {
      const i = c.findIndex((f) => f.t === 'el' && f.tag === 'strong');
      c.splice(i, 1, ...(c[i] as { children: FNode[] }).children);
    });
    const { source } = saveAndReopen(doc, ops);
    expect(source).toBe(fixtureText('inline-formatting.html').replace('<strong>bold words</strong>', 'bold words'));
  });

  it('removes formatting from part of an original tag by splitting it cleanly', () => {
    const doc = open('inline-formatting.html');
    const ops = rewrite(doc, 'This sentence', (c) => {
      const i = c.findIndex((f) => f.t === 'el' && f.tag === 'strong');
      const strong = c[i] as Extract<FNode, { t: 'el' }>;
      const inner = strong.children[0] as Extract<FNode, { t: 'text' }>; // "bold words"
      // Un-bold "bold": the original text node moves out, " words" stays bold in a new <strong>.
      c.splice(i, 1, { t: 'text', key: inner.key, value: 'bold' }, { t: 'el', key: nk(), tag: 'strong', children: [{ t: 'text', key: nk(), value: ' words' }] });
    });
    const { source } = saveAndReopen(doc, ops);
    expect(source).toBe(fixtureText('inline-formatting.html').replace('<strong>bold words</strong>', 'bold<strong> words</strong>'));
  });

  it('refuses to remove tags that have attributes', () => {
    const doc = openSource('<!doctype html><p>A <b class="hl">key</b> point</p>');
    const ops = rewrite(doc, 'A ', (c) => {
      const i = c.findIndex((f) => f.t === 'el');
      c.splice(i, 1, ...(c[i] as { children: FNode[] }).children);
    });
    expect(() => doc.planSave(ops)).toThrow(/attributes/);
  });

  it('refuses to remove structural or styled elements such as <span class>', () => {
    const doc = open('styled-report.html');
    const ops = rewrite(doc, 'Figures are', (c) => {
      const i = c.findIndex((f) => f.t === 'el' && f.tag === 'span');
      c.splice(i, 1, ...(c[i] as { children: FNode[] }).children);
    });
    expect(() => doc.planSave(ops)).toThrow(/attributes/);
  });

  it('refuses to create anything other than b/strong/i/em/u', () => {
    const doc = open('minimal-report.html');
    expect(() => doc.planSave(rewrite(doc, 'Revenue grew', (c) => wrap(c, 'steadily', 'script')))).toThrow(/cannot create/);
  });

  it('refuses reordering and dropping original text', () => {
    const doc = open('inline-formatting.html');
    expect(() => doc.planSave(rewrite(doc, 'This sentence', (c) => c.reverse()))).toThrow(/reorder|restructure/);
    expect(() => doc.planSave(rewrite(doc, 'This sentence', (c) => c.splice(0, 1)))).toThrow(/delete original text/);
  });

  it('formatting + breaks on the board report: only the expected tags appear, and it reopens cleanly', () => {
    const doc = open('board-report.html');
    const ops = [
      ...rewrite(doc, 'The appropriate distinction', (c) => {
        wrap(c, 'appropriate', 'strong');
        insertBreak(c, 'Management can');
      }),
      ...rewrite(doc, 'Kestrel Rides', (c) => wrap(c, 'Rides', 'em')),
    ];
    const { source, reopened } = saveAndReopen(doc, ops);
    expect(source).toBe(
      fixtureText('board-report.html')
        .replace('The appropriate distinction', 'The <strong>appropriate</strong> distinction')
        .replace('Management can protect', 'Management can<br> protect')
        .replace('<tr><td>Kestrel Rides</td>', '<tr><td>Kestrel <em>Rides</em></td>'),
    );
    expect(reopened.texts.find((t) => t.value === 'appropriate')?.editable).toBe(true);
    expect(markupOnly(reopened.source)).toBe(markupOnly(source));
  });

  it('several successive saves in one session keep offsets exact', () => {
    const doc = open('inline-formatting.html');
    saveAndReopen(doc, rewrite(doc, 'This sentence', (c) => wrap(c, 'sentence', 'u')));
    saveAndReopen(doc, rewrite(doc, 'Line one', (c) => insertBreak(c, 'Line')));
    saveAndReopen(doc, { [text(doc, 'italic words').key]: 'slanted words' });
    const { source } = saveAndReopen(doc, rewrite(doc, 'link to the docs', (c) => wrap(c, 'docs', 'b')));
    expect(source).toBe(
      fixtureText('inline-formatting.html')
        .replace('This sentence has', 'This <u>sentence</u> has')
        .replace('Line one<br>', 'Line<br> one<br>')
        .replace('italic words', 'slanted words')
        .replace('link to the docs', 'link to the <b>docs</b>'),
    );
  });
});

// ===================================================================== read-only + untrusted

describe('read-only behavior', () => {
  it('marks text in implied elements as read-only with an explanation', () => {
    const doc = openSource('<h1>Title</h1>Loose body text');
    expect(text(doc, 'Title').editable).toBe(true);
    expect(text(doc, 'Loose').editable).toBe(false);
    expect(text(doc, 'Loose').reason).toMatch(/implicitly/);
  });

  it('marks text inside buttons and SVG as not editable', () => {
    const doc = open('styled-report.html');
    expect(text(doc, 'Download CSV').editable).toBe(false);
    expect(text(doc, 'Chart label').editable).toBe(false);
    expect(() => doc.planSave({ [text(doc, 'Download CSV').key]: 'x' })).toThrow(/read-only/);
  });

  it('refuses edits to unknown keys', () => {
    expect(() => open('minimal-report.html').planSave({ 99999: 'x' })).toThrow(/Unknown/);
  });

  it('marks parser-repaired (misnested) markup as read-only rather than guessing', () => {
    const doc = openSource('<p>one <b>two <i>three</b> four</i> five</p>');
    expect(text(doc, 'four').editable).toBe(false);
    expect(text(doc, 'one').editable).toBe(true);
  });
});

describe('untrusted documents', () => {
  it('disables every script element in the render copy and reports risks', () => {
    const doc = open('malicious.html');
    expect(doc.warnings.scripts).toBe(3);
    expect(doc.warnings.eventHandlers).toBe(2);
    expect(doc.warnings.remoteResources).toEqual(
      expect.arrayContaining(['https://example.com/remote.js', 'https://example.com/remote.css', 'https://example.com/import.css', 'https://example.com/tracker.gif']),
    );
    const scripts = doc.renderHtml.match(/<script[^>]*>/g)!;
    expect(scripts).toHaveLength(3);
    for (const s of scripts) expect(s).toContain(`type="${SCRIPT_DISABLED_TYPE}"`);
  });

  it('saving leaves the original scripts in the file untouched', () => {
    const doc = open('malicious.html');
    const { source } = saveAndReopen(doc, { [text(doc, 'Harmless').key]: 'Edited heading' });
    expect(source).toBe(fixtureText('malicious.html').replace('Harmless looking report', 'Edited heading'));
  });
});

describe('encoding', () => {
  it('rejects non-UTF-8 bytes instead of corrupting them', () => {
    expect(() => decodeBytes(new Uint8Array([0x3c, 0x70, 0x3e, 0xe9, 0x3c]))).toThrow(UnsupportedDocumentError);
    expect(() => decodeBytes(new Uint8Array([0xff, 0xfe, 0x3c, 0x00]))).toThrow(/UTF-16/);
  });
});
