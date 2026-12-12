/**
 * Which assets are actually used, and which are not.
 *
 * The question the resource page could not answer: *is this file used by
 * anything?* Cocos answers it only through the asset database — an asset is
 * used when something else holds its `uuid`. So one pass over `assets/` is
 * enough: collect every `uuid` from the `.meta` files, then collect every
 * `"__uuid__"` that appears in the files that can carry one.
 *
 * **Why one pass and not one grep per asset.** 200 assets took 72 seconds with
 * a subprocess per asset; one in-process pass over the same tree takes 5 ms,
 * and 2000 assets take 193 ms. The whole thing is cheap enough to run on every
 * listing, which is what makes the badge trustworthy — a stale marker is worse
 * than no marker.
 *
 * **Three ways to be wrong, all handled here:**
 *
 * 1. **A `.meta` names its own asset.** Searching `assets/` for a uuid always
 *    finds `<asset>.meta`, which makes every asset look used. `.meta` files are
 *    therefore never scanned for references — only for definitions.
 * 2. **A script can load by path.** `resources.load('textures/hero/spriteFrame')`
 *    carries no uuid at all. Anything under `assets/resources/` is reported as
 *    {@link AssetUsageKind.pathOnly} rather than unused: the engine can load it
 *    at run time, and calling it an orphan would send the user to delete a file
 *    the game needs.
 * 3. **A binary file is not a reference.** Only the text formats that Cocos
 *    actually writes references into are read (see {@link REFERENCE_EXTS});
 *    images, audio and models are skipped, which is also where the speed comes
 *    from — 2000 images cost 0.1 MB of skipping instead of 2000 reads.
 *
 * **What this cannot see.** A reference built at run time from a string the
 * panel never sees (`'textures/' + name`), and a reference held by a script that
 * was never saved. Both are rare, and both produce the same symptom: a file
 * marked unused that is in fact loaded. The marker is a hint that sends the user
 * to look, not a verdict that deletes the file.
 *
 * @module dsh-cocos-workbench/workbench/asset-usage
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

import { ASSETS_DIR } from './assets.js'
import { WB_CODES } from './types.js'

/**
 * File extensions that can contain a `"__uuid__"` reference.
 *
 * `.meta` is deliberately absent — see the module comment. `.anim` and
 * `.material` are here because an animation clip and a material both point at
 * their own assets; `.prefab` because a prefab is a scene in everything but name.
 *
 * **`.ts` and `.js` are absent too, and that is not an oversight.** A script
 * never holds a `"__uuid__"`: its `@property` references live in the *scene* or
 * *prefab* JSON that uses the component, and its `resources.load('path')` calls
 * carry a path rather than a uuid. Scanning scripts would find nothing while
 * making a large `node_modules`-shaped tree slower to walk.
 */
const REFERENCE_EXTS = new Set([
  '.scene',
  '.prefab',
  '.anim',
  '.material',
  '.pmtl',
  '.effect',
  '.plist',
  '.atlas',
  '.fnt',
  '.json',
  '.txt',
  '.csv',
  '.xml',
])

/** How one asset is used. */
export type AssetUsageKind =
  /** Some file holds this uuid. */
  | 'used'
  /** No uuid holds it, but it sits under `assets/resources/` and can be loaded by path. */
  | 'pathOnly'
  /** Nothing refers to it and the engine cannot load it by path either. */
  | 'unused'

/** One asset's usage verdict. */
export interface AssetUsage {
  /** Path relative to the project root, POSIX separators, e.g. `assets/textures/hero.png`. */
  readonly path: string
  readonly kind: AssetUsageKind
  /** The asset's own uuid, from its `.meta`. */
  readonly uuid: string
  /** `importer` from the `.meta`, e.g. `image`, `prefab`, `typescript`. */
  readonly importer: string
  /**
   * How many distinct files hold this asset's uuid.
   *
   * `0` for an unused asset and for one that only `resources.load` reaches by
   * path — the count answers "how many places reference it", not "is it alive".
   */
  readonly usedBy: number
}

/** The `/assets/usage` payload. */
export interface AssetUsageReport {
  /** Every asset that has a `.meta`, keyed by path. The panel joins on this. */
  readonly assets: readonly AssetUsage[]
  /** True when the walk hit {@link MAX_SCAN_ENTRIES} and the answer is partial. */
  readonly truncated: boolean
  /** Milliseconds the scan took; shown in the panel so a slow project is explainable. */
  readonly tookMs: number
}

/** Entries one scan may look at before giving up and reporting a partial answer. */
export const MAX_SCAN_ENTRIES = 20000

/**
 * `importer` values that are not assets in the "file the user can use" sense.
 *
 * A directory has a `.meta` (it carries the folder's uuid), and so does a scene
 * — but a scene is the thing *holding* references, not a thing being referenced,
 * and marking every scene as unused would be noise on every project. Both are
 * skipped rather than reported.
 */
const NON_ASSET_IMPORTERS = new Set(['directory', 'scene'])

/** The `"__uuid__": "…"` form a serialized asset uses. */
const UUID_REFERENCE = /"__uuid__"\s*:\s*"([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g

/**
 * The `"__type__": "<compressed-uuid>"` form a **script component** uses.
 *
 * This is the one that gets missed. An asset reference is `"__uuid__"`, but a
 * component that comes from a user script is serialized as
 * `{"__type__": "24LYLrujtBd7EziWyOZBRd"}` — the script's uuid, compressed to
 * 22 characters. A scan that only looks for `"__uuid__"` therefore finds no
 * reference to any `.ts` file and marks every script unused, which is worse than
 * no marker at all: the user deletes the script and the scene breaks.
 *
 * A `"__type__"` that is a plain class name (`cc.Sprite`) does not match: the
 * pattern requires exactly the 22-character compressed shape.
 */
const COMPRESSED_TYPE_REFERENCE = /"__type__"\s*:\s*"([0-9a-zA-Z+/]{22})"/g

/** The base64 alphabet Cocos compresses uuids with. */
const UUID_B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * Expand a 22-character compressed uuid back to the dashed 36-character form.
 *
 * The scheme (verified against the engine's own `compressUUID` and against real
 * scene files): keep the first two hex digits, then encode every following three
 * hex digits as two base64 characters. `24LYLrujtBd7EziWyOZBRd` is
 * `242d82eb-ba3b-4177-b133-896c8e64145d`.
 *
 * Returns `undefined` for anything that is not a well-formed compressed uuid, so
 * a class name that happens to be 22 characters long cannot be mistaken for one.
 */
function decompressUuid(compressed: string): string | undefined {
  if (compressed.length !== 22) return undefined
  const head = compressed.slice(0, 2)
  if (!/^[0-9a-fA-F]{2}$/.test(head)) return undefined

  let hex = head
  for (let index = 2; index < 22; index += 2) {
    const high = UUID_B64.indexOf(compressed[index] as string)
    const low = UUID_B64.indexOf(compressed[index + 1] as string)
    if (high === -1 || low === -1) return undefined
    hex += ((high << 6) | low).toString(16).padStart(3, '0')
  }
  if (hex.length !== 32) return undefined
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join('-')
}

/** One file found while walking. */
interface Walked {
  /** Absolute path. */
  readonly full: string
  /** Path relative to the project root, POSIX separators. */
  readonly rel: string
  readonly ext: string
}

/**
 * Walk `assets/` once, collecting the `.meta` definitions and the files that can
 * hold a reference.
 *
 * Directories are walked recursively, unlike {@link listAssets}: the answer to
 * "is this used" needs the whole tree, and the panel asks for it once per load
 * rather than once per directory. The walk is bounded by {@link MAX_SCAN_ENTRIES}
 * so a pathological tree answers slowly instead of never.
 */
function walk(assetsReal: string, projectRoot: string): {
  metas: Walked[]
  sources: Walked[]
  truncated: boolean
} {
  const metas: Walked[] = []
  const sources: Walked[] = []
  let seen = 0
  let truncated = false

  /** Depth-first, iterative: a deep tree must not overflow the stack. */
  const stack: string[] = [assetsReal]
  while (stack.length > 0) {
    const dir = stack.pop() as string
    let dirents
    try {
      dirents = readdirSync(dir, { withFileTypes: true })
    } catch {
      // A directory that vanished or is unreadable mid-walk is skipped, not a 500:
      // the rest of the tree still has an answer.
      continue
    }
    for (const dirent of dirents) {
      if (seen >= MAX_SCAN_ENTRIES) {
        truncated = true
        break
      }
      seen += 1
      const full = join(dir, dirent.name)
      if (dirent.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!dirent.isFile()) continue

      const rel = relative(projectRoot, full).split(sep).join('/')
      if (dirent.name.endsWith('.meta')) {
        metas.push({ full, rel, ext: '.meta' })
        continue
      }
      const dot = dirent.name.lastIndexOf('.')
      const ext = dot > 0 ? dirent.name.slice(dot).toLowerCase() : ''
      if (REFERENCE_EXTS.has(ext)) sources.push({ full, rel, ext })
    }
    if (truncated) break
  }

  return { metas, sources, truncated }
}

/** Read a `.meta`'s `uuid` and `importer`, or `undefined` when it is unusable. */
function readMetaDefinition(full: string): { uuid: string; importer: string } | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(full, 'utf8')) as unknown
  } catch {
    return undefined
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const uuid = record.uuid
  const importer = record.importer
  if (typeof uuid !== 'string' || uuid === '') return undefined
  if (typeof importer !== 'string' || importer === '') return undefined
  return { uuid, importer }
}

/**
 * Decide every asset's usage in one pass.
 *
 * The result is keyed by path so the panel can attach a badge to a card without
 * a second lookup; {@link AssetUsage.path} is the same string `/assets` returns
 * in {@link AssetEntry.path}.
 */
export function scanAssetUsage(options: { projectRoot: string }): AssetUsageReport {
  const started = Date.now()
  const projectRoot = resolve(options.projectRoot)
  const assetsReal = resolve(projectRoot, ASSETS_DIR)

  const { metas, sources, truncated } = walk(assetsReal, projectRoot)

  // Pass 1: every uuid that is *defined*. A `.meta` is a definition, never a use.
  const defined = new Map<string, { path: string; importer: string }>()
  for (const meta of metas) {
    const definition = readMetaDefinition(meta.full)
    if (definition === undefined) continue
    defined.set(definition.uuid.toLowerCase(), {
      path: meta.rel.replace(/\.meta$/, ''),
      importer: definition.importer,
    })
  }

  // Pass 2: every uuid that is *referenced*, and by which files. Binary files
  // never get here — the walk already dropped them, which is what keeps 2000
  // images at 0.1 MB.
  //
  // A `Set` of referrers rather than a counter: the panel asks "how many places
  // use this", and a file that mentions one uuid five times is still one place.
  // Counting occurrences would report 5 and send someone looking for four
  // references that do not exist.
  const referenced = new Map<string, Set<string>>()
  const noteReference = (uuid: string, file: string): void => {
    const holders = referenced.get(uuid)
    if (holders === undefined) referenced.set(uuid, new Set([file]))
    else holders.add(file)
  }
  for (const source of sources) {
    let text: string
    try {
      // A 400 MB `.json` is not a reference table; the size gate keeps one
      // pathological file from reading the whole thing into memory.
      if (statSync(source.full).size > 8 * 1024 * 1024) continue
      text = readFileSync(source.full, 'utf8')
    } catch {
      continue
    }
    // `lastIndex` is state on the regex object, and it is module-level, so a
    // file that throws mid-scan would leave it non-zero for the next one.
    UUID_REFERENCE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = UUID_REFERENCE.exec(text)) !== null) {
      noteReference((match[1] as string).toLowerCase(), source.rel)
    }
    // Script components are referenced by their compressed uuid; a scan that
    // only reads `"__uuid__"` marks every script unused (see the pattern's doc).
    COMPRESSED_TYPE_REFERENCE.lastIndex = 0
    while ((match = COMPRESSED_TYPE_REFERENCE.exec(text)) !== null) {
      const expanded = decompressUuid(match[1] as string)
      if (expanded !== undefined) noteReference(expanded, source.rel)
    }
  }

  const assets: AssetUsage[] = []
  for (const [uuid, definition] of defined) {
    if (NON_ASSET_IMPORTERS.has(definition.importer)) continue
    const holders = referenced.get(uuid)
    const kind: AssetUsageKind = holders !== undefined
      ? 'used'
      // `assets/resources/` is the one directory the engine loads by path at run
      // time. A file there with no uuid reference is not dead, it is waiting for
      // a `resources.load` that the scan cannot see.
      : definition.path.startsWith(`${ASSETS_DIR}/resources/`)
        ? 'pathOnly'
        : 'unused'
    assets.push({ path: definition.path, kind, uuid, importer: definition.importer, usedBy: holders?.size ?? 0 })
  }

  return { assets, truncated, tookMs: Date.now() - started }
}

/**
 * Throw the documented error when the project has no `assets/` directory.
 *
 * Same wording as the listing route, because a panel that says one thing for
 * `/assets` and another for `/assets/usage` reads as two different bugs.
 */
export function assertHasAssets(projectRoot: string): void {
  const assetsReal = resolve(projectRoot, ASSETS_DIR)
  let stats
  try {
    stats = statSync(assetsReal)
  } catch {
    throw new UsageError(
      WB_CODES.assetsNotFound,
      `This project has no ${ASSETS_DIR}/ directory.`,
      'Create a Cocos project first, or check the selected project path.',
    )
  }
  if (!stats.isDirectory()) {
    throw new UsageError(
      WB_CODES.assetsNotFound,
      `${ASSETS_DIR} is not a directory.`,
      'Create a Cocos project first, or check the selected project path.',
    )
  }
}

/** An asset-usage failure the HTTP layer can translate. */
export class UsageError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
  ) {
    super(message)
    this.name = 'UsageError'
  }
}
