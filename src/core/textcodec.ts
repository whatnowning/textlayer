import { parseFragment } from 'parse5';

/**
 * A "unit" is the smallest piece of raw source text that maps to a fixed piece
 * of decoded text: a single character, a surrogate pair, a CRLF pair, or a
 * character reference such as `&amp;` / `&#x1F600;` / `&copy`.
 *
 * Units let us rewrite only the changed part of a text node and leave every
 * untouched character reference exactly as the author wrote it.
 */
export interface Unit {
  rawStart: number;
  rawEnd: number;
  decStart: number;
  decEnd: number;
}

const refCache = new Map<string, string>();

/** Decode a character reference exactly as the HTML parser would in text content. */
function decodeRef(ref: string): string {
  let out = refCache.get(ref);
  if (out === undefined) {
    out = decodeTextWithParser(ref);
    refCache.set(ref, out);
  }
  return out;
}

/** Decode raw text-content source using the spec-compliant parser. */
export function decodeTextWithParser(raw: string): string {
  const frag = parseFragment(raw);
  let s = '';
  for (const n of frag.childNodes) {
    if (n.nodeName === '#text') s += (n as { value: string }).value;
    else return '\u0000<non-text>';
  }
  return s;
}

const isAlnum = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

/**
 * Split raw text-node source into units and decode it.
 * Returns null when the raw text cannot be represented as independent units.
 */
export function scanUnits(raw: string): { units: Unit[]; decoded: string } {
  const units: Unit[] = [];
  let decoded = '';
  let i = 0;
  while (i < raw.length) {
    const c = raw.charCodeAt(i);
    let end = i + 1;
    let dec: string;
    if (c === 38 /* & */) {
      let j = i + 1;
      if (raw.charCodeAt(j) === 35 /* # */) j++;
      while (j < raw.length && isAlnum(raw.charCodeAt(j))) j++;
      if (raw.charCodeAt(j) === 59 /* ; */) j++;
      end = j;
      dec = end === i + 1 ? '&' : decodeRef(raw.slice(i, end));
    } else if (c === 13 /* \r */) {
      if (raw.charCodeAt(i + 1) === 10) end = i + 2;
      dec = '\n';
    } else if (c === 0) {
      dec = ''; // the tree builder drops NUL characters in body text
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < raw.length) {
      const d = raw.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) end = i + 2;
      dec = raw.slice(i, end);
    } else {
      dec = raw[i];
    }
    units.push({ rawStart: i, rawEnd: end, decStart: decoded.length, decEnd: decoded.length + dec.length });
    decoded += dec;
    i = end;
  }
  return { units, decoded };
}

export interface EscapeOptions {
  /** Encode every non-ASCII character as a numeric reference (for non-UTF-8 documents). */
  asciiOnly?: boolean;
}

/** Escape a decoded string for use as HTML text content. */
export function escapeText(value: string, opts: EscapeOptions = {}): string {
  let out = '';
  for (const ch of value) {
    if (ch === '&') out += '&amp;';
    else if (ch === '<') out += '&lt;';
    else if (ch === '>') out += '&gt;';
    else if (ch === ' ') out += '&nbsp;';
    else if (opts.asciiOnly && ch.codePointAt(0)! > 0x7e) out += `&#x${ch.codePointAt(0)!.toString(16).toUpperCase()};`;
    else out += ch;
  }
  return out;
}

/**
 * Produce new raw source for a text node whose decoded value changes from
 * `oldValue` to `newValue`, rewriting only the smallest span of units that
 * covers the change. Falls back to escaping the whole value if the minimal
 * rewrite would not decode back to `newValue` (e.g. a bare `&` followed by
 * newly typed letters would otherwise form an entity).
 */
export function rewriteRaw(raw: string, newValue: string, opts: EscapeOptions = {}): string {
  const { units, decoded: oldValue } = scanUnits(raw);
  if (oldValue === newValue) return raw;

  const minLen = Math.min(oldValue.length, newValue.length);
  let p = 0;
  while (p < minLen && oldValue.charCodeAt(p) === newValue.charCodeAt(p)) p++;
  let s = 0;
  while (s < minLen - p && oldValue.charCodeAt(oldValue.length - 1 - s) === newValue.charCodeAt(newValue.length - 1 - s)) s++;

  // Expand the changed range [p, oldEnd) outward to unit boundaries.
  const oldEnd = oldValue.length - s;
  const bounds = units.map((u) => [u.decStart, u.rawStart] as const);
  bounds.push([oldValue.length, raw.length]);
  let decStart = 0, rawStart = 0;
  for (const [d, r] of bounds) if (d <= p) { decStart = d; rawStart = r; }
  let decEnd = oldValue.length, rawEnd = raw.length;
  for (let k = bounds.length - 1; k >= 0; k--) {
    const [d, r] = bounds[k];
    if (d >= oldEnd) { decEnd = d; rawEnd = r; }
  }
  if (rawEnd < rawStart) { rawEnd = rawStart; decEnd = decStart; }

  const middle = newValue.slice(decStart, newValue.length - (oldValue.length - decEnd));
  const candidate = raw.slice(0, rawStart) + escapeText(middle, opts) + raw.slice(rawEnd);
  if (scanUnits(candidate).decoded === newValue && decodeTextWithParser(candidate) === newValue) return candidate;

  const full = escapeText(newValue, opts);
  if (decodeTextWithParser(full) === newValue || newValue === '') return full;
  throw new Error('Unable to encode text safely.');
}
