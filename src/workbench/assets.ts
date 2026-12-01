/**
 * The `assets/` tree as the resource page reads it: one directory listing, one
 * guarded file read, and the three path checks that stand between an HTTP query
 * string and the user's disk.
 *
 * **Read-only, deliberately.** Renaming, deleting, moving and importing all stay
 * in the file system or the conversation (design §4 non-goal 1). A panel that can
 * delete a `.scene` is a panel that can lose an afternoon of work to one
 * mis-click, and the Cocos asset database is the only thing that can do those
 * operations *safely* — it rewrites `.meta` files and `library/` in step. This
 * module therefore has exactly two entry points: {@link listAssets} and
 * {@link readAsset}.
 *
 * **Why `.meta` is parsed here.** `<asset>.meta` is plain JSON carrying `uuid`,
 * `importer` and `imported`, so one `readFileSync` per file (well under a
 * millisecond) lets the panel say "this is a scene, uuid 8502…" without starting
 * the MCP daemon. That is the whole enhancement over a bare `readdir`: no new
 * dependency, no daemon, no round trip.
 *
 * **The three gates.** A single check is not enough on Windows, and each gate
 * catches a class the others cannot:
 *
 * 1. **Text** — a `..` segment, a backslash, a NUL byte, a drive letter or a
 *    leading separator is refused before anything touches the disk. Cheap, and
 *    it is the only gate that can refuse a path that does not exist yet.
 * 2. **Resolve** — `resolve(projectRoot, path)` must land inside
 *    `resolve(projectRoot, 'assets')`. This catches the traversal a text check
 *    misses (a `..` hidden behind an unusual separator, a path that only escapes
 *    after normalisation). **Both sides are resolved**: a root spelled with a
 *    trailing separator or mixed separators still names the same directory, and
 *    comparing un-normalised text would refuse files that are plainly inside
 *    (`src/preview/server.ts:96` fixed exactly this).
 * 3. **realpath** — for anything that exists, `realpathSync` and compare again.
 *    A symlink inside `assets/` pointing at `C:\Users` passes gate 2 (its
 *    *name* is inside) and fails only here.
 *
 * Every gate answers `assets.outside-project` and never a byte of content: the
 * caller learns that the path was refused, not whether it existed.
 *
 * @module dsh-cocos-workbench/workbench/assets
 */

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { contentTypeFor } from '../preview/mime.js'
import { WB_CODES, type WorkbenchCode } from './types.js'

/** The only directory this module will ever read from, relative to the project. */
export const ASSETS_DIR = 'assets'

/**
 * Entries one listing may return.
 *
 * A Cocos project's `assets/` is normally a few hundred files, so the cap is not
 * about normal use: it is the backstop that keeps a pathological tree (a
 * checked-in `node_modules`, a runaway importer) from turning one request into a
 * 40 MB JSON body the browser then has to parse. Truncation is reported, never
 * silent.
 */
export const MAX_ENTRIES = 2000

/** Largest file `/assets/raw` will serve. Matches the design's thumbnail budget. */
export const MAX_RAW_BYTES = 8 * 1024 * 1024

/**
 * Content type for `<asset>.meta`.
 *
 * A `.meta` file is JSON written by the asset database, but `.meta` is not an
 * extension the preview MIME table knows, so the shared rule would fall back to
 * `application/octet-stream`. Declared here because the fact belongs to the
 * asset database, not to the build output.
 */
const META_MIME = 'application/json; charset=utf-8'

/** The `.meta` fields the panel actually shows. */
export interface AssetMeta {
  readonly uuid: string
  readonly importer: string
  readonly imported: boolean
}

/** One row in the resource page's tree. */
export interface AssetEntry {
  /** Base name, e.g. `Main.scene`. */
  readonly name: string
  /** Path relative to the project root, POSIX separators, e.g. `assets/Main.scene`. */
  readonly path: string
  readonly kind: 'file' | 'dir'
  /** Bytes; files only — a directory's `st_size` is meaningless on Windows. */
  readonly size?: number
  readonly mtimeMs?: number
  /** Lowercase, with the dot, e.g. `.scene`; absent for directories and dotfiles. */
  readonly ext?: string
  /** Parsed sibling `<name>.meta`, when one exists and is well-formed. */
  readonly meta?: AssetMeta
}

/** The `/assets` payload. */
export interface AssetsListing {
  /** Absolute project root. */
  readonly root: string
  /** Directory being listed, relative to the project root, POSIX separators. */
  readonly path: string
  /**
   * Parent directory relative to the project root, or `null` at `assets` itself.
   * Never climbs above `assets` — the page has no business showing `build/` or
   * the project's own `package.json`.
   */
  readonly parent: string | null
  readonly entries: readonly AssetEntry[]
  /** True when {@link MAX_ENTRIES} cut the listing short. */
  readonly truncated: boolean
}

/** The `/assets/raw` payload, already in memory. */
export interface AssetFile {
  readonly buffer: Buffer
  readonly contentType: string
  readonly size: number
  readonly mtimeMs: number
}

/**
 * A refusal the route layer can turn into an envelope.
 *
 * `code` is a {@link WB_CODES} value rather than a private string so the HTTP
 * status mapping in `routes.ts` stays the single place that decides 400 vs 404
 * vs 413. Nothing here writes a response.
 */
export class AssetsError extends Error {
  readonly code: WorkbenchCode
  readonly hint: string | undefined

  constructor(code: WorkbenchCode, message: string, hint?: string) {
    super(message)
    this.name = 'AssetsError'
    this.code = code
    this.hint = hint
  }
}

// ---------------------------------------------------------------------------
// Path safety.
// ---------------------------------------------------------------------------

/**
 * Lexically contain `candidate` inside `root`, with **both sides resolved**.
 *
 * Copied from `src/preview/server.ts:96` (not exported there, and exporting it
 * would make the preview server's private helper part of this module's API). The
 * separator boundary is explicit so `/root-evil` is not accepted for root
 * `/root` — a bare `startsWith` would treat them as nested.
 */
function isInside(root: string, candidate: string): boolean {
  const base = resolve(root)
  const target = resolve(candidate)
  if (target === base) return true
  const prefix = base.endsWith(sep) ? base : base + sep
  return target.startsWith(prefix)
}

/** `true` for a Windows drive prefix (`C:`), which no relative asset path has. */
const DRIVE_PREFIX = /^[A-Za-z]:/

/**
 * Gate 1: refuse anything that is not a plain relative path of ordinary names.
 *
 * A `.` or `..` segment is refused even when it would resolve to something
 * legal (`assets/.` *is* `assets`). Accepting one means the rule the panel
 * follows is "segments are names, except sometimes", and the exception is
 * exactly where a traversal slips through. One rule, no exceptions.
 */
function assertSafeText(raw: string): void {
  if (raw.includes('\0')) {
    throw outside('The path contains a NUL byte.')
  }
  if (raw.includes('\\')) {
    throw outside('Backslashes are not allowed in an asset path; use "/".')
  }
  if (raw.startsWith('/')) {
    throw outside('Asset paths are relative to the project root; absolute paths are not allowed.')
  }
  if (DRIVE_PREFIX.test(raw)) {
    throw outside('Asset paths are relative to the project root; a drive letter is not allowed.')
  }
  for (const segment of raw.split('/')) {
    if (segment === '..' || segment === '.') {
      throw outside('Path traversal is not allowed.')
    }
  }
}

function outside(message: string): AssetsError {
  return new AssetsError(
    WB_CODES.assetsOutsideProject,
    message,
    'Asset paths are relative to the project root and must stay inside assets/, for example "assets" or "assets/scripts".',
  )
}

function notFound(message: string, hint?: string): AssetsError {
  return new AssetsError(WB_CODES.assetsNotFound, message, hint)
}

/** Normalise an incoming `path` query value; the default is the `assets` root. */
function normaliseRequestPath(requested: string | undefined): string {
  const trimmed = (requested ?? '').trim()
  if (trimmed === '') return ASSETS_DIR
  // A trailing slash is the client being a URL, not a different directory.
  return trimmed.replace(/\/+$/, '')
}

/**
 * Resolve one request path to an absolute location, or throw.
 *
 * Returns the real path (gate 3 applied) so callers never read through the
 * pre-realpath name — reading the alias and checking the target would leave a
 * window in which the two differ.
 */
function resolveInsideAssets(projectRoot: string, requested: string | undefined): {
  assetsRoot: string
  assetsReal: string
  absolute: string
} {
  const relativePath = normaliseRequestPath(requested)
  assertSafeText(relativePath)

  const root = resolve(projectRoot)
  const assetsRoot = resolve(root, ASSETS_DIR)
  const candidate = resolve(root, relativePath)

  // Gate 2.
  if (!isInside(assetsRoot, candidate)) {
    throw outside(`"${relativePath}" resolves outside ${ASSETS_DIR}/.`)
  }

  let assetsReal: string
  try {
    assetsReal = realpathSync(assetsRoot)
  } catch {
    throw notFound(
      `This project has no ${ASSETS_DIR}/ directory.`,
      'Create a Cocos project first, or check the selected project path.',
    )
  }

  // Gate 3. Only meaningful for something that exists; a missing path is a 404,
  // not a refusal, so the caller can tell "wrong place" from "not there".
  if (!existsSync(candidate)) {
    throw notFound(`Not found: ${relativePath}`)
  }
  let real: string
  try {
    real = realpathSync(candidate)
  } catch {
    throw notFound(`Not found: ${relativePath}`)
  }
  if (!isInside(assetsReal, real)) {
    throw outside(`"${relativePath}" escapes ${ASSETS_DIR}/ through a link.`)
  }

  return { assetsRoot, assetsReal, absolute: real }
}

// ---------------------------------------------------------------------------
// `.meta` parsing.
// ---------------------------------------------------------------------------

/**
 * Read `<dir>/<name>.meta`, or `undefined` when it is missing or malformed.
 *
 * A broken `.meta` is **not** an error: the panel still has a file to show, and
 * refusing the whole listing because one importer wrote a truncated file would
 * hide every sibling. The three fields are validated individually because
 * `uuid` alone is enough to be useful, but a half-read meta object would render
 * `undefined` in the panel.
 */
function readMeta(dir: string, name: string): AssetMeta | undefined {
  const metaPath = join(dir, `${name}.meta`)
  if (!existsSync(metaPath)) return undefined

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown
  } catch {
    return undefined
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined

  const record = raw as Record<string, unknown>
  const uuid = record.uuid
  const importer = record.importer
  const imported = record.imported
  if (typeof uuid !== 'string' || uuid === '') return undefined
  if (typeof importer !== 'string' || importer === '') return undefined

  return { uuid, importer, imported: imported === true }
}

// ---------------------------------------------------------------------------
// Listing.
// ---------------------------------------------------------------------------

/** Lowercase extension with the dot, or `undefined` for a dotfile / no extension. */
function extensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return undefined
  return name.slice(dot).toLowerCase()
}

/**
 * An absolute path under the real `assets/` directory → `assets/…` with `/` separators.
 *
 * Relative to `assetsReal`, not sliced off the project root: `absolute` is a
 * `realpathSync` result, so a project reached through a junction (OneDrive
 * redirects `Documents`) does not start with the root's own text, and slicing
 * produced paths that began mid-directory (`ive/Documents/game/assets/…`).
 */
function toPosixPath(assetsReal: string, absolute: string): string {
  const under = relative(assetsReal, absolute).split(sep).join('/')
  return under === '' ? ASSETS_DIR : `${ASSETS_DIR}/${under}`
}

/** Directories before files, then by name; stable and locale-aware. */
function compareEntries(a: AssetEntry, b: AssetEntry): number {
  if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
  return a.name.localeCompare(b.name, 'zh-CN')
}

/**
 * List one directory inside `assets/`.
 *
 * `readdir` is not recursive: the panel expands one level at a time, so a deep
 * tree costs nothing until the user opens it, and a huge sibling directory never
 * delays the first paint.
 *
 * A symlink is followed only when its target is inside `assets/`. One that
 * points elsewhere is **skipped**, not reported: an entry the panel cannot open
 * is worse than an entry that is not there, and failing the whole listing
 * because a user has a stray link would make the page unusable.
 */
export function listAssets(options: { projectRoot: string; path?: string | undefined }): AssetsListing {
  const projectRoot = resolve(options.projectRoot)
  const { assetsReal, absolute } = resolveInsideAssets(projectRoot, options.path)

  let dirStat
  try {
    dirStat = statSync(absolute)
  } catch {
    throw notFound(`Not found: ${normaliseRequestPath(options.path)}`)
  }
  if (!dirStat.isDirectory()) {
    throw notFound(
      `Not a directory: ${normaliseRequestPath(options.path)}`,
      'Use /assets/raw to fetch a file.',
    )
  }

  const current = toPosixPath(assetsReal, absolute)
  const assetsPath = toPosixPath(assetsReal, assetsReal)
  const parent = current === assetsPath ? null : parentOf(current, assetsPath)

  const dirents = readdirSync(absolute, { withFileTypes: true })
  const entries: AssetEntry[] = []
  let truncated = false

  for (const dirent of dirents) {
    const name = dirent.name
    // `.meta` files are the asset database's bookkeeping, not assets: showing
    // them would double every row and invite the user to open one as a scene.
    if (name.endsWith('.meta')) continue

    if (entries.length >= MAX_ENTRIES) {
      truncated = true
      break
    }

    const full = join(absolute, name)

    // A link is only followed when its target is inside `assets/`; anything else
    // is dropped from the listing rather than failing it (see the doc comment).
    let stats
    if (dirent.isSymbolicLink()) {
      let real: string
      try {
        real = realpathSync(full)
      } catch {
        continue
      }
      if (!isInside(assetsReal, real)) continue
      try {
        stats = statSync(real)
      } catch {
        continue
      }
    } else {
      // `withFileTypes` already answered the kind; only the timestamps and size
      // need a stat, and a file that vanished mid-walk is skipped, not a 500.
      try {
        stats = lstatSync(full)
      } catch {
        continue
      }
    }

    const kind: 'file' | 'dir' | undefined = stats.isDirectory()
      ? 'dir'
      : stats.isFile() ? 'file' : undefined
    if (kind === undefined) continue

    const ext = kind === 'file' ? extensionOf(name) : undefined
    const meta = readMeta(absolute, name)
    entries.push({
      name,
      path: toPosixPath(assetsReal, full),
      kind,
      ...(kind === 'file' ? { size: stats.size } : {}),
      mtimeMs: stats.mtimeMs,
      ...(ext === undefined ? {} : { ext }),
      ...(meta === undefined ? {} : { meta }),
    })
  }

  entries.sort(compareEntries)
  return { root: projectRoot, path: current, parent, entries, truncated }
}

/** Parent of `current`, clamped at `assetsPath`. */
function parentOf(current: string, assetsPath: string): string {
  const cut = current.lastIndexOf('/')
  if (cut <= 0) return assetsPath
  const parent = current.slice(0, cut)
  return parent.length < assetsPath.length ? assetsPath : parent
}

// ---------------------------------------------------------------------------
// Raw file reads.
// ---------------------------------------------------------------------------

/**
 * Read one file inside `assets/` for `/assets/raw`.
 *
 * The size check happens on the `stat` before the read: a route that reads 400
 * MB into memory and then decides it is too large has already lost. The
 * `contentType` comes from the shared preview table so a `.png` thumbnail and a
 * `.png` in the build output are labelled by one rule.
 *
 * `.meta` is the one exception. A Cocos `.meta` file *is* JSON — the asset
 * database writes it — but its extension is `.meta`, which the preview table
 * does not know, so the shared rule would label it `application/octet-stream`
 * and the panel would download it instead of showing it. The override lives
 * here rather than in `preview/mime.ts` because it is a fact about the asset
 * database, not about the build output the preview server serves.
 */
export function readAsset(options: { projectRoot: string; path?: string | undefined }): AssetFile {
  const projectRoot = resolve(options.projectRoot)
  const requested = normaliseRequestPath(options.path)
  const { absolute } = resolveInsideAssets(projectRoot, requested)

  let stats
  try {
    stats = statSync(absolute)
  } catch {
    throw notFound(`Not found: ${requested}`)
  }
  if (!stats.isFile()) {
    throw notFound(
      `Not a file: ${requested}`,
      'List directories with /assets instead.',
    )
  }
  if (stats.size > MAX_RAW_BYTES) {
    throw new AssetsError(
      WB_CODES.assetsTooLarge,
      `${requested} is ${stats.size} bytes; the limit is ${MAX_RAW_BYTES} bytes.`,
      'Open large files from the file system instead of the panel.',
    )
  }

  return {
    buffer: readFileSync(absolute),
    contentType: requested.toLowerCase().endsWith('.meta')
      ? META_MIME
      : contentTypeFor(requested),
    size: stats.size,
    mtimeMs: stats.mtimeMs,
  }
}

/** Absolute location of the `assets` directory, for callers that need to stat it. */
export function assetsRootOf(projectRoot: string): string {
  return resolve(resolve(projectRoot), ASSETS_DIR)
}

/** `true` when `path` is spelled as a relative path the module would accept. */
export function isSafeAssetPath(requested: string): boolean {
  try {
    assertSafeText(normaliseRequestPath(requested))
    return !isAbsolute(normaliseRequestPath(requested))
  } catch {
    return false
  }
}
