import type { Command, DocumentPayload, TextLayerApi } from '../shared/ipc';
import { DocumentEditor, type Format, type FormatState, type Mode } from './editor';

declare global {
  interface Window {
    textlayer: TextLayerApi;
    /** Exposed for automated tests only. */
    __textlayer?: { editor: () => DocumentEditor | null; ready: () => boolean };
  }
}

const api = window.textlayer;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const frame = $<HTMLIFrameElement>('docFrame');
const docName = $('docName');
const editedBadge = $('edited');
const saveBtn = $<HTMLButtonElement>('saveBtn');
const statusEl = $('status');
const changesEl = $('changes');
const encodingEl = $('encoding');
const noticeChip = $<HTMLButtonElement>('noticeChip');
const noticePopover = $('noticePopover');
const dropOverlay = $('dropOverlay');
const modeButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.mode-switch button'));
const formatButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('.format-tools button'));

let editor: DocumentEditor | null = null;
let current: DocumentPayload | null = null;
let mode: Mode = 'edit';
let ready = false;
let saving = false;
let flashTimer = 0;
let hoverMessage: string | null = null;
let flashMessage: string | null = null;
const blockedHosts = new Set<string>();

// ------------------------------------------------------------- status

function defaultStatus() {
  if (!current) return 'No document';
  if (!editor) return 'Loading…';
  return mode === 'edit' ? 'Click highlighted text to edit  ·  ⇧↩ line break  ·  ⌘B ⌘I ⌘U format  ·  ⌘S save' : 'View mode  ·  ⌘E to edit';
}

function renderStatus() {
  statusEl.textContent = flashMessage ?? hoverMessage ?? defaultStatus();
  statusEl.classList.toggle('flash', !!(flashMessage ?? hoverMessage));
}

function flash(message: string) {
  flashMessage = message;
  renderStatus();
  clearTimeout(flashTimer);
  flashTimer = window.setTimeout(() => {
    flashMessage = null;
    renderStatus();
  }, 3500);
}

function renderDirty(count: number) {
  const dirty = count > 0;
  editedBadge.hidden = !dirty;
  saveBtn.classList.toggle('is-dirty', dirty);
  changesEl.textContent = current ? (dirty ? `${count} unsaved ${count === 1 ? 'change' : 'changes'}` : 'Saved') : '';
  changesEl.classList.toggle('dirty', dirty);
  api.setDirty(dirty);
}

function setMode(next: Mode) {
  mode = next;
  for (const b of modeButtons) b.setAttribute('aria-checked', String(b.dataset.mode === next));
  document.body.classList.toggle('view-mode', next === 'view');
  renderFormatState(null);
  editor?.setMode(next);
  hoverMessage = null;
  renderStatus();
}

function renderFormatState(state: FormatState | null) {
  for (const b of formatButtons) {
    b.disabled = !state;
    b.setAttribute('aria-pressed', String(!!state?.[b.dataset.format as Format]));
  }
}

// ------------------------------------------------------------- notices

function renderNotices() {
  if (!current) {
    noticeChip.hidden = true;
    return;
  }
  const w = current.warnings;
  const parts: string[] = [];
  let html = '';
  if (w.scripts || w.eventHandlers) {
    parts.push('Scripts off');
    html += `<h2>Scripts are disabled</h2><p>This document contains ${w.scripts} script${w.scripts === 1 ? '' : 's'}${
      w.eventHandlers ? ` and ${w.eventHandlers} inline event handler${w.eventHandlers === 1 ? '' : 's'}` : ''
    }. TextLayer never runs them. Content that scripts would create (charts, interactive widgets) is not shown and cannot be edited. Scripts are kept unchanged in the saved file.</p>`;
  }
  const remote = [...new Set([...w.remoteResources, ...blockedHosts])];
  if (remote.length) {
    parts.push('Remote content blocked');
    html += `<h2>Remote resources are blocked</h2><p>TextLayer works offline and does not load anything from the internet, so web fonts, remote images or stylesheets may look different here than in a browser. Your file still references them.</p><ul>${remote
      .slice(0, 12)
      .map((r) => `<li>${escapeHtml(r)}</li>`)
      .join('')}${remote.length > 12 ? `<li>…and ${remote.length - 12} more</li>` : ''}</ul>`;
  }
  if (current.encoding.asciiOnly) {
    parts.push(`Charset: ${current.encoding.declared}`);
    html += `<h2>Legacy character set</h2><p>The document declares “${escapeHtml(current.encoding.declared ?? '')}”. New non-ASCII characters you type are saved as HTML character references so they display correctly.</p>`;
  }
  noticeChip.hidden = parts.length === 0;
  noticeChip.textContent = parts.join(' · ');
  noticePopover.innerHTML = html;
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

noticeChip.addEventListener('click', (e) => {
  e.stopPropagation();
  noticePopover.hidden = !noticePopover.hidden;
});
document.addEventListener('click', (e) => {
  if (!noticePopover.contains(e.target as Node)) noticePopover.hidden = true;
});

// ------------------------------------------------------------- documents

function loadDocument(doc: DocumentPayload) {
  const scroll = doc.keepScroll && editor ? editor.scrollY() : 0;
  editor?.dispose();
  editor = null;
  ready = false;
  current = doc;
  blockedHosts.clear();
  document.body.classList.remove('no-doc');
  $('empty').hidden = true;
  frame.hidden = false;
  docName.textContent = doc.name;
  docName.title = doc.path;
  encodingEl.textContent = doc.encoding.bom ? 'UTF-8 (BOM)' : 'UTF-8';
  saveBtn.disabled = false;
  renderNotices();
  renderDirty(0);
  renderStatus();

  frame.onload = () => {
    if (current !== doc || !frame.contentDocument) return;
    editor = new DocumentEditor(frame, doc.nodes, {
      onDirtyChange: renderDirty,
      onStatus: (m) => {
        hoverMessage = m;
        renderStatus();
      },
      onFlash: flash,
      onFileDrop: (f) => void api.openFile(f),
      onOpenExternal: (url) => api.openExternal(url),
      onFormatState: renderFormatState,
    });
    editor.setMode(mode);
    if (scroll) editor.scrollTo(scroll);
    ready = true;
    renderStatus();
  };
  frame.src = doc.renderUrl;
}

async function save(saveAs: boolean) {
  if (!current || saving) {
    if (!current) await api.save([], saveAs); // still answers a pending close request
    return;
  }
  saving = true;
  try {
    let collected: ReturnType<DocumentEditor['collectOps']> = { ops: [], sent: new Map() };
    try {
      if (editor) collected = editor.collectOps();
    } catch (err) {
      flash(`Not saved: ${(err as Error).message}`);
      return;
    }
    const res = await api.save(collected.ops, saveAs);
    if (res.ok) {
      if (!res.reloaded) editor?.markSaved(collected.sent);
      flash(saveAs ? `Saved as ${res.path.split('/').pop()}` : 'Saved');
    } else if (res.error) {
      flash(`Not saved: ${res.error}`);
    }
  } finally {
    saving = false;
  }
}

function run(cmd: Command) {
  switch (cmd) {
    case 'open':
      return void api.showOpenDialog();
    case 'save':
      return void save(false);
    case 'saveAs':
      return current ? void save(true) : undefined;
    case 'undo':
      return editor?.undo();
    case 'redo':
      return editor?.redo();
    case 'bold':
    case 'italic':
    case 'underline':
      return editor?.toggleFormat(cmd);
    case 'toggleMode':
      return current ? setMode(mode === 'edit' ? 'view' : 'edit') : undefined;
  }
}

api.onDocument(loadDocument);
api.onCommand(run);
api.onNotice((m) => {
  const host = /request to (.+)$/.exec(m)?.[1];
  if (host && !blockedHosts.has(host)) {
    blockedHosts.add(host);
    renderNotices();
  }
});

// ------------------------------------------------------------- chrome UI

$('openBtn').addEventListener('click', () => run('open'));
$('emptyOpenBtn').addEventListener('click', () => run('open'));
saveBtn.addEventListener('click', () => run('save'));
for (const b of modeButtons) b.addEventListener('click', () => setMode(b.dataset.mode as Mode));
for (const b of formatButtons) {
  // Keep focus and selection inside the document while clicking.
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', () => editor?.toggleFormat(b.dataset.format as Format));
}

document.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;
  const key = e.key.toLowerCase();
  if (mod && key === 'z') {
    e.preventDefault();
    run(e.shiftKey ? 'redo' : 'undo');
  } else if (mod && !e.shiftKey && !e.altKey && (key === 'b' || key === 'i' || key === 'u')) {
    e.preventDefault();
    run(key === 'b' ? 'bold' : key === 'i' ? 'italic' : 'underline');
  }
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (e.dataTransfer?.types.includes('Files')) {
    dragDepth++;
    dropOverlay.hidden = false;
  }
});
window.addEventListener('dragleave', () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    dropOverlay.hidden = true;
  }
});
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  const file = e.dataTransfer?.files?.[0];
  if (file) void api.openFile(file);
});

window.__textlayer = { editor: () => editor, ready: () => ready };
renderStatus();
