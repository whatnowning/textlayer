import { protocol } from 'electron';
import { readFile } from 'node:fs/promises';
import { extname, join, relative, resolve, sep, isAbsolute } from 'node:path';

export const SCHEME = 'textlayer';
export const ORIGIN = `${SCHEME}://app`;

const APP_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "frame-src 'self'",
  "connect-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

// Imported documents may style themselves and load local images and fonts,
// but can never run scripts, make network requests, embed frames or submit forms.
export const DOCUMENT_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const ASSET_TYPES: Record<string, string> = {
  '.css': 'text/css',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
};

const APP_FILES: Record<string, string> = {
  '/': 'index.html',
  '/index.html': 'index.html',
  '/renderer.js': 'renderer.js',
  '/styles.css': 'styles.css',
};

export interface ServedDocument {
  token: string;
  path: string;
  dir: string;
  renderHtml: string;
}

/** URL under which the render copy of `path` is served. Mirrors the absolute path so `../` asset URLs resolve. */
export function documentUrl(token: string, path: string): string {
  const segments = resolve(path).split(sep).filter(Boolean).map(encodeURIComponent);
  return `${ORIGIN}/fs/${token}/${segments.join('/')}`;
}

export function registerSchemePrivileges() {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false } },
  ]);
}

const text = (status: number, body: string) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

export function handleProtocol(rendererDir: string, getDocument: () => ServedDocument | null) {
  protocol.handle(SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== 'app' || request.method !== 'GET') return text(403, 'Forbidden');

    const appFile = APP_FILES[url.pathname];
    if (appFile) {
      const ext = extname(appFile);
      const type = ext === '.html' ? 'text/html; charset=utf-8' : ext === '.js' ? 'text/javascript' : 'text/css';
      return new Response(await readFile(join(rendererDir, appFile)), {
        headers: { 'content-type': type, 'content-security-policy': APP_CSP, 'cache-control': 'no-store' },
      });
    }

    const m = /^\/fs\/([a-f0-9]+)\/(.*)$/.exec(url.pathname);
    const doc = getDocument();
    if (!m || !doc || m[1] !== doc.token) return text(404, 'Not found');

    let filePath: string;
    try {
      filePath = sep + m[2].split('/').map(decodeURIComponent).join(sep);
    } catch {
      return text(400, 'Bad path');
    }

    if (resolve(filePath) === resolve(doc.path)) {
      return new Response(doc.renderHtml, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy': DOCUMENT_CSP,
          'cache-control': 'no-store',
        },
      });
    }

    // Local assets: only from the document's own folder (and below), and only passive types.
    const rel = relative(doc.dir, resolve(filePath));
    const type = ASSET_TYPES[extname(filePath).toLowerCase()];
    if (!type || rel.startsWith('..') || isAbsolute(rel)) return text(403, 'Asset blocked');
    try {
      return new Response(await readFile(filePath), {
        headers: { 'content-type': type, 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; sandbox" },
      });
    } catch {
      return text(404, 'Not found');
    }
  });
}
