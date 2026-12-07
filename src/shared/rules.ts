// Element classification shared by the source analyzer (main process) and
// the editor (renderer). Both sides must agree on these rules.

/** Elements whose content is never editable. Text inside them is read-only. */
const ISLAND_REASONS: Record<string, string> = {
  script: 'Script content is never edited.',
  style: 'Style sheets are not editable text.',
  template: 'Template content is not rendered.',
  textarea: 'Form field content is read-only in TextLayer.',
  title: 'The document title is not part of the page body.',
  noscript: 'Fallback content for browsers without scripts is hidden.',
  xmp: 'Legacy raw-text elements are read-only.',
  plaintext: 'Legacy raw-text elements are read-only.',
  noembed: 'Legacy fallback content is read-only.',
  noframes: 'Legacy fallback content is read-only.',
  iframe: 'Embedded frames are not editable.',
  object: 'Embedded objects are not editable.',
  embed: 'Embedded objects are not editable.',
  canvas: 'Canvas content is drawn by scripts and cannot be edited.',
  video: 'Media elements are not editable.',
  audio: 'Media elements are not editable.',
  img: 'Images are not editable.',
  picture: 'Images are not editable.',
  svg: 'Text inside graphics (SVG) is read-only to protect the drawing.',
  math: 'Math formulas are read-only.',
  button: 'Button labels belong to an interactive control and are read-only.',
  select: 'Form controls are read-only.',
  option: 'Form controls are read-only.',
  optgroup: 'Form controls are read-only.',
  input: 'Form controls are read-only.',
  datalist: 'Form controls are read-only.',
  output: 'Form output is read-only.',
  meter: 'Form controls are read-only.',
  progress: 'Form controls are read-only.',
  map: 'Image maps are read-only.',
  head: 'Head content is not part of the page body.',
};

/** Phrasing elements that are transparent inside an editable text block. */
export const INLINE_TAGS = new Set([
  'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'code', 'data', 'del', 'dfn', 'em',
  'font', 'i', 'ins', 'kbd', 'label', 'mark', 'nobr', 'q', 'rb', 'rp', 'rt', 'ruby', 's', 'samp',
  'small', 'span', 'strike', 'strong', 'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr',
]);

/** Elements whose children the parser treats as raw text (no tags inside). */
export const RAW_TEXT_TAGS = new Set([
  'script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext',
]);

export function islandReason(tagName: string, namespaceIsHtml = true): string | null {
  if (!namespaceIsHtml) return ISLAND_REASONS.svg;
  return ISLAND_REASONS[tagName] ?? null;
}

export function isIsland(tagName: string, namespaceIsHtml = true): boolean {
  return islandReason(tagName, namespaceIsHtml) !== null;
}

export const READONLY_REASONS = {
  implied:
    'This text sits in an element the browser created implicitly (there is no tag for it in the source), so it cannot be mapped back safely.',
  mismatch:
    'This text comes from malformed or auto-corrected markup and cannot be mapped back to the source exactly.',
  duplicate: 'This element was duplicated by the HTML parser while repairing markup, so its source is ambiguous.',
  unmapped: 'This text could not be matched to the original source.',
} as const;
