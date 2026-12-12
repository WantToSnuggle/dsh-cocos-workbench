/**
 * The `assets/` tree as the resource page reads it: one directory listing, one
 * guarded file read, and the three path checks that stand between an HTTP query
 * string and the user's disk.
 *
 * **Writes are one operation: import.** {@link writeAsset} puts a new file into
 * an existing directory; renaming, deleting and moving stay in the file system
 * or the conversation (design §4 non-goal 1). A panel that can delete a `.scene`
 * is a panel that can lose an afternoon of work to one mis-click, and the Cocos
 * asset database is the only thing that can do those operations *safely* — it
 * rewrites `.meta` files and `library/` in step. Importing a *new* name cannot
 * damage an existing asset, which is why it is the one write that earns its
 * place here.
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

import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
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

// ---------------------------------------------------------------------------
// Writes.
// ---------------------------------------------------------------------------

/**
 * Largest single file `/assets/upload` will accept.
 *
 * Matches {@link MAX_RAW_BYTES} on purpose: a file the panel cannot serve back
 * as a thumbnail is a file it also should not have written, and keeping the two
 * numbers equal means "the panel can show everything it accepted".
 */
export const MAX_UPLOAD_BYTES = MAX_RAW_BYTES

/**
 * Characters NTFS refuses in a file name.
 *
 * The same class `docs.ts:190` uses. `\\` is in it because a backslash in a name
 * is a directory separator on Windows, which would silently place the file
 * somewhere the caller did not name.
 */
const FORBIDDEN_IN_FILE_NAME = /[<>:"/\\|?*\u0000-\u001f]/

/**
 * Windows device names, unusable as file names even with an extension
 * (`CON.png` is still `CON`). The same list as `docs.ts:196`.
 */
const RESERVED_FILE_NAMES = new Set([
  'con', 'prn', 'aux', 'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
])

/** Longest file name the route will write. NTFS allows 255; 128 leaves room. */
const MAX_FILE_NAME = 128

function invalidName(message: string): AssetsError {
  return new AssetsError(
    WB_CODES.assetsInvalidName,
    message,
    'Use a plain file name with an extension, with no slashes and none of < > : " | ? *.',
  )
}

/**
 * Validate one file name the route is about to write.
 *
 * A name is **one** path segment: the directory comes from the request's `path`
 * (already gated by {@link resolveInsideAssets}) and the name never gets to
 * steer it. Refusing `/` and `\\` here is what keeps that true.
 *
 * `.meta` is refused rather than merely discouraged. A `.meta` is written by the
 * Cocos asset database in step with `library/`, so a hand-placed one describes a
 * file that database has never imported — the asset then appears in the panel
 * and cannot be used by the engine. The user almost certainly meant to import
 * the asset itself, and letting them drop the sidecar file is a silent failure.
 */
export function assertSafeFileName(raw: string): string {
  const name = raw.trim()
  if (name === '') throw invalidName('A file name is required.')
  if (name.length > MAX_FILE_NAME) {
    throw invalidName(`"${name}" is longer than the ${MAX_FILE_NAME}-character limit.`)
  }
  if (FORBIDDEN_IN_FILE_NAME.test(name)) {
    throw invalidName(`"${name}" contains a character that is not allowed in a file name.`)
  }
  if (name === '.' || name === '..') throw invalidName(`"${name}" is not a file name.`)
  // A leading dot would make the file invisible on Unix and is how this project
  // spells its own bookkeeping (`.gitignore`, `.meta`), not how assets are named.
  if (name.startsWith('.')) throw invalidName(`"${name}" starts with a dot.`)
  // A trailing dot or space is silently stripped by Windows, so the file would
  // land under a different name than the one the response reports.
  if (name.endsWith('.') || name.endsWith(' ')) {
    throw invalidName(`"${name}" ends with a dot or a space, which Windows removes.`)
  }
  if (name.toLowerCase().endsWith('.meta')) {
    throw invalidName(`"${name}" is a .meta file; the Cocos asset database writes those itself.`)
  }
  const dot = name.lastIndexOf('.')
  if (dot <= 0) throw invalidName(`"${name}" has no extension.`)
  const stem = name.slice(0, dot).toLowerCase()
  if (RESERVED_FILE_NAMES.has(stem)) {
    throw invalidName(`"${name}" is a reserved device name on Windows and cannot be created.`)
  }
  return name
}

/** `name.png` → `name-1.png`, `name-2.png`, … for the first free one. */
function suffixed(name: string, attempt: number): string {
  const dot = name.lastIndexOf('.')
  return `${name.slice(0, dot)}-${attempt}${name.slice(dot)}`
}

/** One file this route wrote. */
export interface AssetWrite {
  /** Path relative to the project root, POSIX separators. */
  readonly path: string
  /** Name as written — differs from the requested one when a suffix was added. */
  readonly name: string
  /** True when a name collision forced a suffix. */
  readonly renamed: boolean
  readonly size: number
  /**
   * What the Cocos asset database made of the file, once it imported it.
   *
   * `undefined` means the import step did not run or did not answer — the file
   * is on disk but has no `.meta`, so nothing can reference it. That is a real
   * state the panel has to be able to show, which is why it is not an error:
   * refusing the upload outright would throw away bytes the user just chose.
   */
  readonly imported?: AssetImport
}

/** The identifiers Cocos assigned to a freshly written file. */
export interface AssetImport {
  /** Main asset UUID, e.g. `40a61830-d717-46dc-84f7-c68296f9cff2`. */
  readonly uuid?: string
  /** Importer name, e.g. `image`. */
  readonly importer?: string
  /**
   * Sub-asset UUIDs by type — `spriteFrame` is the one a `cc.Sprite` needs.
   *
   * An image is three assets at once (the file, a texture and a sprite frame);
   * a scene referencing a picture stores the *sprite frame* UUID with an
   * `@f9941` suffix, so handing out only the main UUID would be a dead end.
   */
  readonly subAssets?: Readonly<Record<string, string>>
}

/**
 * Write one file into a directory inside `assets/`.
 *
 * **The directory must already exist** and is gated exactly like a read: the
 * same three checks, so a write can never reach a place a read could not. Only
 * the file name is new, and {@link assertSafeFileName} keeps it one segment.
 *
 * A name collision is resolved by suffixing rather than overwriting. Overwriting
 * would destroy the previous asset and its `.meta` in one request, and the panel
 * offers no undo — a duplicate is recoverable, a replacement is not. The loop is
 * bounded because each attempt is a `wx` open: if all of them hit `EEXIST` the
 * directory genuinely holds that many copies, and reporting it beats spinning.
 *
 * @returns the name actually written, so the response can tell the user it was
 *   renamed instead of leaving them to notice.
 */
export function writeAsset(options: {
  projectRoot: string
  /** Directory relative to the project root, e.g. `assets/textures`. */
  path: string
  /** Requested file name, one segment. */
  name: string
  /** File contents, already decoded. */
  data: Buffer
}): AssetWrite {
  const projectRoot = resolve(options.projectRoot)
  // Gate 1–3 on the *directory*. `resolveInsideAssets` also refuses a path that
  // does not exist, which is exactly the requirement here: no implicit mkdir, so
  // a typo in `path` cannot invent a folder inside the user's project.
  const { assetsReal, absolute: dir } = resolveInsideAssets(projectRoot, options.path)

  const name = assertSafeFileName(options.name)
  if (options.data.length > MAX_UPLOAD_BYTES) {
    throw new AssetsError(
      WB_CODES.assetsTooLarge,
      `${name} is ${options.data.length} bytes; the limit is ${MAX_UPLOAD_BYTES} bytes.`,
      'Copy large files with the file system instead of the panel.',
    )
  }

  let written = name
  let target = join(dir, name)
  for (let attempt = 1; attempt <= 99; attempt += 1) {
    // `wx` is the whole concurrency story: the kernel answers EEXIST for a name
    // that exists, so two panels uploading `a.png` at once cannot both win.
    try {
      writeFileSync(target, options.data, { flag: 'wx' })
      return {
        path: toPosixPath(assetsReal, target),
        name: written,
        renamed: written !== name,
        size: options.data.length,
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST') {
        throw new AssetsError(
          WB_CODES.assetsWriteFailed,
          error instanceof Error ? error.message : String(error),
          'Check that the project folder is writable and not open in another program.',
        )
      }
      written = suffixed(name, attempt)
      target = join(dir, written)
    }
  }
  throw new AssetsError(
    WB_CODES.assetsWriteFailed,
    `${dir} already holds 99 copies of ${name}.`,
    'Delete some of them in the file system, then upload again.',
  )
}
