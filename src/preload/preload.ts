import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { Command, DocumentPayload, TextLayerApi } from '../shared/ipc';

// The only surface the UI can use to talk to the main process. The document
// itself is rendered in a sandboxed iframe that never runs scripts, so it can
// never reach this bridge.
const api: TextLayerApi = {
  showOpenDialog: () => ipcRenderer.invoke('doc:open-dialog'),
  openFile: (file: File) => ipcRenderer.invoke('doc:open-path', webUtils.getPathForFile(file)),
  save: (ops, saveAs) => ipcRenderer.invoke('doc:save', ops, saveAs),
  setDirty: (dirty) => ipcRenderer.send('doc:dirty', dirty),
  openExternal: (url) => ipcRenderer.send('app:open-external', url),
  onDocument: (cb) => ipcRenderer.on('doc:loaded', (_e, doc: DocumentPayload) => cb(doc)),
  onCommand: (cb) => ipcRenderer.on('app:command', (_e, cmd: Command) => cb(cmd)),
  onNotice: (cb) => ipcRenderer.on('app:notice', (_e, msg: string) => cb(msg)),
};

contextBridge.exposeInMainWorld('textlayer', api);
