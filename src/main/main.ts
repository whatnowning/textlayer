import { BrowserWindow, Menu, app, dialog, ipcMain, session, shell, type MenuItemConstructorOptions } from 'electron';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { EditableDocument, UnsupportedDocumentError, encodeText } from '../core/document';
import type { Command, DocumentPayload, SaveOp, SaveResult } from '../shared/ipc';
import { ORIGIN, documentUrl, handleProtocol, registerSchemePrivileges, type ServedDocument } from './protocol';

const MAX_FILE_BYTES = 50 * 1024 * 1024;

interface OpenDocument extends ServedDocument {
  doc: EditableDocument;
  diskHash: string;
}

let win: BrowserWindow | null = null;
let current: OpenDocument | null = null;
let dirty = false;
let forceClose = false;
let quitting = false;
let pendingOpen: string | null = null;
const saveWaiters: ((ok: boolean) => void)[] = [];

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

registerSchemePrivileges();

// ---------------------------------------------------------------- documents

function payload(doc: OpenDocument, keepScroll = false): DocumentPayload {
  return {
    path: doc.path,
    name: basename(doc.path),
    renderUrl: documentUrl(doc.token, doc.path),
    nodes: doc.doc.nodes,
    warnings: doc.doc.warnings,
    encoding: { ...doc.doc.encoding },
    keepScroll,
  };
}

async function loadDocument(path: string, keepScroll = false): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) throw new UnsupportedDocumentError('That is not a file.');
    if (info.size > MAX_FILE_BYTES) throw new UnsupportedDocumentError('This file is larger than 50 MB.');
    const bytes = await readFile(path);
    const doc = EditableDocument.fromBytes(bytes);
    current = {
      doc,
      path,
      dir: dirname(path),
      token: randomBytes(12).toString('hex'),
      renderHtml: doc.renderHtml,
      diskHash: sha(bytes),
    };
    setDirty(false);
    app.addRecentDocument(path);
    if (win) {
      win.setTitle(basename(path));
      win.setRepresentedFilename(path);
      win.webContents.send('doc:loaded', payload(current, keepScroll));
    }
    return true;
  } catch (err) {
    const message = err instanceof UnsupportedDocumentError ? err.message : `Could not open the file: ${(err as Error).message}`;
    if (win) await dialog.showMessageBox(win, { type: 'warning', message: `Can't open “${basename(path)}”`, detail: message });
    return false;
  }
}

async function openPath(path: string) {
  if (!/\.(html?|xhtml)$/i.test(path)) {
    if (win) await dialog.showMessageBox(win, { type: 'info', message: 'TextLayer opens HTML documents (.html or .htm).' });
    return;
  }
  if (!(await confirmDiscard())) return;
  await loadDocument(path);
}

async function showOpenDialog() {
  if (!win) return;
  const res = await dialog.showOpenDialog(win, {
    properties: ['openFile'],
    filters: [{ name: 'HTML Documents', extensions: ['html', 'htm'] }],
  });
  if (!res.canceled && res.filePaths[0]) await openPath(res.filePaths[0]);
}

function setDirty(value: boolean) {
  dirty = value;
  win?.setDocumentEdited(value);
}

/** Write next to the original, then atomically replace it, keeping its permissions. */
async function writeAtomic(path: string, bytes: Uint8Array) {
  const tmp = join(dirname(path), `.${basename(path)}.textlayer-${randomBytes(4).toString('hex')}.tmp`);
  let mode: number | undefined;
  try {
    mode = (await stat(path)).mode;
  } catch {
    /* new file */
  }
  try {
    await writeFile(tmp, bytes, { flag: 'wx' });
    if (mode !== undefined) await chmod(tmp, mode & 0o7777);
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

async function save(ops: SaveOp[], saveAs: boolean): Promise<SaveResult> {
  if (!current || !win) return { ok: false, error: 'No document is open.' };
  const doc = current;
  try {
    const plan = doc.doc.planSave(ops);
    let target = doc.path;

    if (saveAs) {
      const res = await dialog.showSaveDialog(win, {
        defaultPath: doc.path.replace(/(\.html?)$/i, ' copy$1'),
        filters: [{ name: 'HTML Document', extensions: ['html'] }],
      });
      if (res.canceled || !res.filePath) return { ok: false, canceled: true };
      target = res.filePath;
    } else {
      // Don't silently overwrite changes another app made since we opened the file.
      const onDisk = await readFile(doc.path).catch(() => null);
      if (onDisk && sha(onDisk) !== doc.diskHash) {
        const choice = await dialog.showMessageBox(win, {
          type: 'warning',
          message: `“${basename(doc.path)}” was changed by another application.`,
          detail: 'Saving will replace those changes with this version.',
          buttons: ['Cancel', 'Overwrite'],
          defaultId: 0,
          cancelId: 0,
        });
        if (choice.response !== 1) return { ok: false, canceled: true };
      }
      if (!plan.changed && onDisk) return { ok: true, reloaded: false, path: doc.path };
    }

    const bytes = encodeText(plan.source, doc.doc.encoding);
    await writeAtomic(target, bytes);

    if (saveAs && target !== doc.path) {
      await loadDocument(target, true);
      return { ok: true, reloaded: true, path: target };
    }
    plan.commit();
    doc.diskHash = sha(bytes);
    return { ok: true, reloaded: false, path: target };
  } catch (err) {
    const message = (err as Error).message;
    await dialog.showMessageBox(win, { type: 'error', message: 'The document was not saved.', detail: message });
    return { ok: false, error: message };
  }
}

/** Ask the renderer to save (it owns the edit state). Resolves true on success. */
function requestSave(): Promise<boolean> {
  return new Promise((resolve) => {
    saveWaiters.push(resolve);
    win?.webContents.send('app:command', 'save' satisfies Command);
  });
}

/** Resolve to true if it's OK to discard the current document. */
async function confirmDiscard(): Promise<boolean> {
  if (!dirty || !current || !win) return true;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    message: `Do you want to save the changes you made to “${basename(current.path)}”?`,
    detail: "Your changes will be lost if you don't save them.",
    buttons: ['Save', 'Cancel', "Don't Save"],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 1) return false;
  if (response === 2) return true;
  return requestSave();
}

// ------------------------------------------------------------------- window

function send(cmd: Command) {
  win?.webContents.send('app:command', cmd);
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [{ role: 'appMenu' as const }] : []),
    {
      label: 'File',
      submenu: [
        { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => (win ? void showOpenDialog() : createWindow()) },
        { role: 'recentDocuments', submenu: [{ role: 'clearRecentDocuments' }] },
        { type: 'separator' },
        { label: 'Close Window', accelerator: 'CmdOrCtrl+W', click: () => win?.close() },
        { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => send('save') },
        { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('saveAs') },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        // Undo/redo are handled by TextLayer's own history (the renderer listens for the keys),
        // so the shortcuts are displayed but not registered with the system.
        { label: 'Undo', accelerator: 'CmdOrCtrl+Z', registerAccelerator: false, click: () => send('undo') },
        { label: 'Redo', accelerator: 'CmdOrCtrl+Shift+Z', registerAccelerator: false, click: () => send('redo') },
        { type: 'separator' },
        // Formatting shortcuts are also handled by the renderer, like undo/redo.
        { label: 'Bold', accelerator: 'CmdOrCtrl+B', registerAccelerator: false, click: () => send('bold') },
        { label: 'Italic', accelerator: 'CmdOrCtrl+I', registerAccelerator: false, click: () => send('italic') },
        { label: 'Underline', accelerator: 'CmdOrCtrl+U', registerAccelerator: false, click: () => send('underline') },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { label: 'Toggle Edit Mode', accelerator: 'CmdOrCtrl+E', click: () => send('toggleMode') },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ role: 'toggleDevTools' as const }]),
      ],
    },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  forceClose = false;
  win = new BrowserWindow({
    width: 1280,
    height: 880,
    minWidth: 640,
    minHeight: 420,
    show: false,
    title: 'TextLayer',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 17 },
    backgroundColor: '#f5f5f4',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      spellcheck: true,
      navigateOnDragDrop: false,
    },
  });

  const wc = win.webContents;
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.on('will-frame-navigate', (e) => {
    if (e.isMainFrame) return e.preventDefault();
    // The document frame may load only the current document (or jump to a fragment within it).
    const allowed = current ? documentUrl(current.token, current.path) : null;
    if (!allowed || e.url.split('#')[0] !== allowed) e.preventDefault();
  });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('context-menu', (_e, params) => {
    const items: MenuItemConstructorOptions[] = [];
    for (const s of params.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
    if (items.length) items.push({ type: 'separator' });
    if (params.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' });
    else if (params.selectionText) items.push({ role: 'copy' });
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win! });
  });

  win.on('close', (e) => {
    if (forceClose || !dirty) return;
    e.preventDefault();
    void confirmDiscard().then((ok) => {
      if (ok) {
        forceClose = true;
        win?.close();
      } else {
        quitting = false;
      }
    });
  });
  win.on('closed', () => {
    win = null;
    current = null;
    dirty = false;
    if (quitting || process.platform !== 'darwin') app.quit();
  });

  wc.once('did-finish-load', () => {
    win?.show();
    if (pendingOpen) {
      const p = pendingOpen;
      pendingOpen = null;
      void loadDocument(p);
    }
  });
  void win.loadURL(`${ORIGIN}/index.html`);
}

// ---------------------------------------------------------------------- app

app.on('open-file', (e, path) => {
  e.preventDefault();
  if (win && !win.webContents.isLoading()) void openPath(path);
  else {
    pendingOpen = path;
    if (app.isReady() && !win) createWindow();
  }
});

app.on('web-contents-created', (_e, contents) => {
  contents.on('will-attach-webview', (e) => e.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.on('before-quit', (e) => {
  quitting = true;
  if (win && dirty && !forceClose) {
    e.preventDefault();
    win.close();
  }
});

app.whenReady().then(() => {
  // Block every network request. The app and documents load only from textlayer://.
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, cb) => {
    const ok = /^(textlayer|data|blob|devtools|chrome-extension):/.test(details.url);
    if (!ok && win && details.resourceType !== 'mainFrame') {
      win.webContents.send('app:notice', `Blocked network request to ${new URL(details.url).host || details.url}`);
    }
    cb({ cancel: !ok });
  });
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);

  handleProtocol(join(__dirname, 'renderer'), () => current);

  ipcMain.handle('doc:open-dialog', (e) => (e.sender === win?.webContents ? showOpenDialog() : undefined));
  ipcMain.handle('doc:open-path', (e, path: unknown) =>
    e.sender === win?.webContents && typeof path === 'string' && path ? openPath(path) : undefined,
  );
  ipcMain.handle('doc:save', async (e, ops: unknown, saveAs: unknown) => {
    if (e.sender !== win?.webContents || !Array.isArray(ops)) return { ok: false, error: 'Invalid request' };
    const res = await save(ops as SaveOp[], saveAs === true);
    for (const w of saveWaiters.splice(0)) w(res.ok);
    return res;
  });
  ipcMain.on('doc:dirty', (e, value: unknown) => {
    if (e.sender === win?.webContents) setDirty(value === true);
  });
  ipcMain.on('app:open-external', (e, url: unknown) => {
    if (e.sender === win?.webContents && typeof url === 'string' && /^https?:\/\//i.test(url)) void shell.openExternal(url);
  });

  buildMenu();
  const argPath = process.argv.slice(1).find((a) => /\.html?$/i.test(a) && !a.startsWith('-'));
  if (argPath && !pendingOpen) pendingOpen = argPath;
  createWindow();

  app.on('activate', () => {
    if (!win) createWindow();
  });
});
