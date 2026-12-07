// Types shared across the main process, preload bridge and renderer.
import type { SaveOp } from './edits';

export type { SaveOp };

/** A text or comment node, mapped by its parent element's key and child index. */
export interface NodeInfo {
  key: string;
  parentKey: string;
  index: number;
  kind: 'text' | 'comment';
  value: string;
  editable: boolean;
  reason?: string;
}

export interface DocumentPayload {
  path: string;
  name: string;
  renderUrl: string;
  nodes: NodeInfo[];
  warnings: { scripts: number; eventHandlers: number; remoteResources: string[] };
  encoding: { label: string; bom: boolean; declared: string | null; asciiOnly: boolean };
  /** True when this payload re-opens the same content (e.g. after Save As). */
  keepScroll?: boolean;
}

export type SaveResult =
  | { ok: true; reloaded: boolean; path: string }
  | { ok: false; canceled?: boolean; error?: string };

export type Command = 'open' | 'save' | 'saveAs' | 'undo' | 'redo' | 'toggleMode' | 'close' | 'bold' | 'italic' | 'underline';

/** API exposed to the renderer by the preload script via contextBridge. */
export interface TextLayerApi {
  showOpenDialog(): Promise<void>;
  openFile(file: File): Promise<void>;
  save(ops: SaveOp[], saveAs: boolean): Promise<SaveResult>;
  setDirty(dirty: boolean): void;
  openExternal(url: string): void;
  onDocument(cb: (doc: DocumentPayload) => void): void;
  onCommand(cb: (cmd: Command) => void): void;
  onNotice(cb: (message: string) => void): void;
}
