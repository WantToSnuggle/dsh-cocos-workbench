/**
 * The one place that decides "is this folder a Cocos Creator project?", and the
 * bounded walk that finds such folders inside a workspace.
 *
 * Why this module exists at all: `GET /projects` (discovery) and `POST /project`
 * (validation) must agree. If discovery is looser than validation the panel
 * lists a candidate the user cannot select; if validation is looser than
 * discovery the user can set a project that the panel would never have offered.
 * Sharing one function makes that class of drift impossible rather than
 * merely unlikely.
 *
 * This is deliberately **not** `src/create/scaffold.ts`'s `isCocosProject()`,
 * which answers a different question — "does the target of `cocos_create`
 * already exist?" — and must keep accepting a half-written directory so a
 * re-run of the scaffold is not mistaken for a fresh project. The two look
 * similar and mean different things; only this one gates what the picker will
 * accept, and it is strict: a `package.json` alone is what an npm package has,
 * so the presence of a `creator.version` string is the actual signal.
 *
 * Reading and judging are kept as **two separate steps** on purpose. The
 * workspace root of this very repo has a plain `package.json` with no
 * `creator`; a helper that returned `ok: true` for "the JSON parsed" would be
 * read as "this is a project" by every caller, and the first one to dereference
 * `creator.version` would throw inside a scan that is documented never to throw.
 * {@link readPackageJson} therefore reports only what it observed, and
 * {@link creatorVerdict} is the sole judge.
 *
 * Everything here is read-only and synchronous. Synchronous is a considered
 * choice: the walk is bounded (depth 3, 50 entries, 5 s) and a route handler
 * awaiting an async walk per directory would add ordering hazards for no gain.
 *
 * @module dsh-cocos-workbench/workbench/project-scan
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * Directory names the walk never descends into.
 *
 * Each entry is a real cost, not a guess:
 * - `node_modules`, `.git` — huge and never a project root;
 * - `build`, `library`, `temp`, `dist` — Cocos output trees; a `package.json`
 *   can legitimately appear inside a copied template, and walking them turns a
 *   5 ms scan into a multi-second one;
 * - `.dsh`, `.dsh-verify`, `.qa-artifacts` — harness bookkeeping; `.dsh-verify`
 *   holds `empty-project/package.json` with a *valid* `creator.version`, so
 *   without this entry the picker would offer a fixture as a real project;
 * - `downloads`, `engine-src`, `cocos-cli-main` — the toolchain and its caches,
 *   which live next to the games in this workspace and are not games.
 *
 * Matched by exact name, case-sensitively: `Build/` (a user's own folder) is
 * not the Cocos `build/` output, and on Windows the filesystem would happily
 * conflate the two.
 */
const EXCLUDED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'build',
  'library',
  'temp',
  'dist',
  '.dsh',
  '.dsh-verify',
  '.qa-artifacts',
  'downloads',
  'engine-src',
  'cocos-cli-main',
])

/** One discoverable project, already projected to what the client draws. */
export interface ProjectCandidate {
  /** Absolute path to the project directory. */
  readonly path: string
  /** `package.json`'s `name`, or the directory name when it has none. */
  readonly name: string
  /** `creator.version` — the string that proves this is a Cocos project. */
  readonly version: string
  /** Whether an `assets/` directory exists (the panel marks these differently). */
  readonly hasAssets: boolean
  /** `package.json` mtime, in epoch milliseconds; the sort key. */
  readonly mtimeMs: number
}

/** Options for {@link scanWorkspaceProjects}; every bound is overridable for tests. */
export interface ScanOptions {
  /** How many directory levels below the root to descend. Default 3. */
  readonly maxDepth?: number
  /** Hard cap on returned candidates. Default 50. */
  readonly maxItems?: number
  /** Wall-clock budget for the whole walk. Default 5000 ms. */
  readonly timeoutMs?: number
}

/** The outcome of a walk: candidates plus whether the walk was cut short. */
export interface ScanResult {
  readonly projects: ProjectCandidate[]
  /** True when `maxItems` or the time budget stopped the walk early. */
  readonly truncated: boolean
  /** Why the walk produced nothing, when it produced nothing. */
  readonly reason?: string
}

/** The verdict from {@link isCocosProjectDir}. */
export interface ProjectVerdict {
  readonly ok: boolean
  /**
   * What was wrong, in a form the client can show verbatim as the hint. Always
   * names the missing or malformed thing (`package.json`, `creator`,
   * `creator.version`) — "invalid project" alone would send the user hunting.
   */
  readonly reason?: string
}

const DEFAULT_MAX_DEPTH = 3
const DEFAULT_MAX_ITEMS = 50
const DEFAULT_TIMEOUT_MS = 5000

/** What a read of `<dir>/package.json` actually observed. */
interface PackageRead {
  /** The parsed JSON object, present only when it was a JSON object. */
  readonly parsed?: Record<string, unknown>
  /** `package.json` mtime in epoch ms, present only when the file was read. */
  readonly mtimeMs?: number
  /** Why no object could be produced; absent on success. */
  readonly reason?: string
}

/**
 * Read and parse `<dir>/package.json`. **Judges nothing.**
 *
 * A caller that treats "parsed" as "is a project" will offer the user every npm
 * package in the tree, which is the exact failure the design names; the split
 * exists so that mistake has to be made explicitly (via {@link creatorVerdict})
 * rather than by reading a success flag.
 */
function readPackageJson(dir: string): PackageRead {
  const file = join(dir, 'package.json')

  let mtimeMs: number
  try {
    const stat = statSync(file)
    if (!stat.isFile()) return { reason: 'package.json is not a file' }
    mtimeMs = stat.mtimeMs
  } catch {
    return { reason: 'no package.json' }
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch {
    return { reason: 'invalid package.json' }
  }

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { reason: 'invalid package.json: not a JSON object' }
  }

  return { parsed: raw as Record<string, unknown>, mtimeMs }
}

/**
 * Decide whether a parsed `package.json` belongs to a Cocos project.
 *
 * The check is `creator` is an object with a non-empty string `version`, which
 * is true of every real Cocos 4 project (the one in this repo carries
 * `creator: { version: "4.0.0" }`) and false of an ordinary npm package. Kept
 * separate from the read so both the scan and the validator share exactly this
 * rule and neither can drift.
 */
function creatorVerdict(parsed: Record<string, unknown>): ProjectVerdict & { version?: string } {
  const creator = parsed.creator
  if (creator === null || typeof creator !== 'object' || Array.isArray(creator)) {
    return { ok: false, reason: 'not a Cocos project (no creator object)' }
  }

  const version = (creator as Record<string, unknown>).version
  if (typeof version !== 'string' || version.trim() === '') {
    return { ok: false, reason: 'not a Cocos project (no creator.version string)' }
  }

  // `"unknow"` is Cocos Creator's own placeholder (spelled that way by the
  // engine, not a typo here) for a `package.json` it scaffolded but never
  // opened as a project. This repo carries exactly that value, and without this
  // check it lists itself as a Cocos project and then shows an empty `assets/`.
  if (version.trim().toLowerCase() === 'unknow') {
    return { ok: false, reason: 'not a Cocos project (creator.version is the "unknow" placeholder)' }
  }

  return { ok: true, version }
}

/**
 * Decide whether `dir` is a Cocos Creator project.
 *
 * Strict on purpose, and the strictness is the feature: every npm package has a
 * `package.json`, so "the file exists" would offer the user their own
 * `node_modules` neighbours as projects.
 *
 * Never throws. A directory that cannot be read is simply not a project.
 */
export function isCocosProjectDir(dir: string): ProjectVerdict {
  const read = readPackageJson(dir)
  if (read.parsed === undefined) return { ok: false, reason: read.reason ?? 'no package.json' }

  const verdict = creatorVerdict(read.parsed)
  return verdict.ok ? { ok: true } : { ok: false, reason: verdict.reason }
}

/**
 * Build a candidate from one read, or `null` when the folder is not a project.
 *
 * The single read is shared between the judgement and the projection so the
 * scan cannot observe two different versions of the same file.
 */
function candidateOf(dir: string, read: PackageRead): ProjectCandidate | null {
  if (read.parsed === undefined) return null

  const verdict = creatorVerdict(read.parsed)
  if (!verdict.ok || verdict.version === undefined) return null

  const rawName = read.parsed.name
  const name = typeof rawName === 'string' && rawName.trim() !== '' ? rawName : basename(dir)

  let hasAssets = false
  try {
    hasAssets = statSync(join(dir, 'assets')).isDirectory()
  } catch {
    hasAssets = false
  }

  return {
    path: dir,
    name,
    version: verdict.version,
    hasAssets,
    mtimeMs: read.mtimeMs ?? Date.now(),
  }
}

/**
 * Find Cocos projects below `root`, newest first.
 *
 * Bounded four ways, each for a reason the design records:
 * - **depth** so a `drives/` mount or a vendored tree cannot turn the panel into
 *   a filesystem crawl;
 * - **excluded names** so output and toolchain trees are not walked at all;
 * - **`maxItems`** so a pathological workspace returns a usable list;
 * - **`timeoutMs`** so a slow disk answers "here is what I found so far"
 *   instead of hanging the panel.
 *
 * `root` itself is checked first and, when it is a project, pinned to the front
 * of the list: the session's workspace *is* the folder the user opened, so its
 * own project is the most likely intent even if a child was touched more
 * recently.
 *
 * Never throws. An unreadable root, or an unreadable subdirectory, is skipped —
 * a permission error on one folder must not cost the user the other twenty.
 */
export function scanWorkspaceProjects(root: string, opts: ScanOptions = {}): ScanResult {
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxItems = opts.maxItems ?? DEFAULT_MAX_ITEMS
  const deadline = Date.now() + (opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)

  const projects: ProjectCandidate[] = []
  let truncated = false

  /** True once a bound has been hit; the walk then unwinds without adding. */
  const exhausted = (): boolean => {
    if (projects.length >= maxItems) {
      truncated = true
      return true
    }
    if (Date.now() >= deadline) {
      truncated = true
      return true
    }
    return false
  }

  const rootRead = readPackageJson(root)
  const rootCandidate = candidateOf(root, rootRead)
  if (rootCandidate !== null) {
    projects.push(rootCandidate)
    if (exhausted()) return { projects, truncated }
  } else if (rootRead.reason === 'no package.json') {
    // Distinguish "this folder is not a project" (normal — most workspaces are
    // not) from "this folder is not there" (worth telling the user).
    let rootExists = false
    try {
      rootExists = statSync(root).isDirectory()
    } catch {
      rootExists = false
    }
    if (!rootExists) {
      return { projects: [], truncated: false, reason: `workspace root is not a readable directory: ${root}` }
    }
  }

  /**
   * Walk one directory's children.
   *
   * Iterative rather than recursive-with-closures so the deadline is consulted
   * at every directory boundary, not only at the leaves; `depth` counts levels
   * *below* `root`, so a project directly inside `root` is depth 1 and
   * `maxDepth = 3` admits `a/b/project`.
   */
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]

  while (queue.length > 0) {
    if (exhausted()) break
    const current = queue.shift()
    if (current === undefined) break
    if (current.depth >= maxDepth) continue

    let entries
    try {
      entries = readdirSync(current.dir, { withFileTypes: true })
    } catch {
      // Permission denied, vanished directory, or a file where a directory was
      // expected: skip this one and keep the rest.
      continue
    }

    // Sorted so the walk order is deterministic; the final list is sorted by
    // mtime anyway, but a stable visit order makes `maxItems` truncation
    // reproducible instead of filesystem-dependent.
    entries.sort((left, right) => left.name.localeCompare(right.name))

    for (const entry of entries) {
      if (exhausted()) break
      if (!entry.isDirectory()) continue
      if (EXCLUDED_DIRS.has(entry.name)) continue

      const dir = join(current.dir, entry.name)
      const depth = current.depth + 1
      const read = readPackageJson(dir)
      const candidate = candidateOf(dir, read)
      if (candidate !== null) {
        projects.push(candidate)
        // A project root is not descended into: its `assets/` may contain
        // another `package.json` (an imported plugin), and offering that as a
        // sibling project would be wrong.
        continue
      }
      queue.push({ dir, depth })
    }
  }

  // The root, when it is a project, stays first; everything else is newest
  // first so the project the user last touched is the easiest to click.
  const rootIsProject = projects[0]?.path === root
  const head = rootIsProject ? projects.slice(0, 1) : []
  const tail = (rootIsProject ? projects.slice(1) : projects.slice())
    .sort((left, right) => right.mtimeMs - left.mtimeMs)

  const ordered = [...head, ...tail].slice(0, maxItems)
  if (ordered.length < projects.length) truncated = true

  const result: ScanResult = { projects: ordered, truncated }
  if (ordered.length === 0) {
    return {
      projects: ordered,
      truncated,
      // The skipped names are generated from `EXCLUDED_DIRS` rather than typed
      // out: the previous hand-written list named four of the twelve, so the
      // hint told the user the scan looked in places it never looked.
      reason: `no Cocos project found under ${root} (searched ${maxDepth} levels, skipping `
        + `${[...EXCLUDED_DIRS].join('/')}); use the folder picker to choose one directly`,
    }
  }
  return result
}
