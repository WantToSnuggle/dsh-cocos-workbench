/**
 * MIME lookup for build output files.
 *
 * A Cocos web build is a SystemJS module graph, so the two extensions that
 * actually break a preview when mislabelled are `.js` (must be a JavaScript
 * MIME, or the browser refuses to execute the module) and `.wasm` (must be
 * `application/wasm`, or `WebAssembly.instantiateStreaming` falls back to a
 * slow array-buffer path — or fails outright on strict engines).
 *
 * The table is small and explicit on purpose: an extensionless or unknown file
 * gets `application/octet-stream`, which is always safe to download and never
 * accidentally executed.
 *
 * @module dsh-cocos-workbench/preview/mime
 */

/** Extension → content type. Keys are lowercase and include the leading dot. */
const TYPES: Readonly<Record<string, string>> = {
  // Documents
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.map': 'application/json; charset=utf-8',

  // Scripts. `.js` covers SystemJS bundles and plain scripts alike.
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',

  // Binary payloads a web build actually ships.
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.data': 'application/octet-stream',
  '.br': 'application/octet-stream',
  '.gz': 'application/gzip',

  // Images
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  // Windows 的「另存为」默认给 JPEG 写 .jfif，扩展名不同但字节就是 JPEG。
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',

  // Audio / video
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',

  // Fonts
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.eot': 'application/vnd.ms-fontobject',

  // Native / misc assets that appear in non-web builds and in asset bundles.
  '.zip': 'application/zip',
  '.pdf': 'application/pdf',
  '.cconb': 'application/octet-stream',
  '.ccon': 'application/json; charset=utf-8',
  '.scene': 'application/json; charset=utf-8',
  '.prefab': 'application/json; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.obj': 'text/plain; charset=utf-8',
  '.gltf': 'model/gltf+json',
  '.glb': 'model/gltf-binary',
}

/** Fallback for anything the table does not name. */
export const DEFAULT_MIME = 'application/octet-stream'

/**
 * Content type for a path or extension.
 *
 * @param pathOrExt — a file path (`/a/b/app.js`) or a bare extension (`.js`).
 */
export function contentTypeFor(pathOrExt: string): string {
  const dot = pathOrExt.lastIndexOf('.')
  if (dot < 0) return DEFAULT_MIME
  const ext = pathOrExt.slice(dot).toLowerCase()
  return TYPES[ext] ?? DEFAULT_MIME
}

/** `true` for types worth serving with a charset (they are text). */
export function isTextType(contentType: string): boolean {
  return contentType.startsWith('text/')
    || contentType.startsWith('application/json')
    || contentType.startsWith('application/xml')
    || contentType.startsWith('image/svg+xml')
    || contentType.startsWith('model/gltf+json')
}
