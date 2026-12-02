/**
 * `settings/v2/packages/project.json`: read it, validate a new design
 * resolution, and write it back without ever losing a field.
 *
 * The whole module exists because that file is *engine-owned*. `__version__`,
 * `script.preserveSymlinks` and everything else in it are written by Cocos
 * Creator itself, and a naive `{...old, general: {designResolution: next}}`
 * would silently drop every sibling of `designResolution` under `general`. The
 * write path here therefore does four things in a fixed order, and each one
 * exists for a specific failure that has already bitten somebody:
 *
 * 1. **Read and recognise before writing.** A `project.json` without
 *    `__version__` is not the file this code understands, so it is refused
 *    instead of being rewritten into something the editor can no longer open.
 * 2. **Validate before touching the disk.** An out-of-range width must cost the
 *    user an error message, not a corrupted project.
 * 3. **Back up before writing.** The backup is the user's only recovery path
 *    when a write is interrupted by a full disk or a killed process, so it is
 *    never deleted and never overwritten (the name carries a local timestamp
 *    plus a sequence number for same-second writes).
 * 4. **Write atomically, then verify.** `<file>.tmp` + `rename` means a reader
 *    never sees a half-written JSON document, and the post-write re-read means
 *    "saved" is only reported after the new bytes were actually parsed back.
 *
 * Anything that fails between step 3 and step 4 restores the backup and reports
 * `settings.write-failed` with the real error text.
 *
 * @module dsh-cocos-workbench/workbench/settings
 */

import {
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

import { asRecord, pruneBackups } from '../env/fs-util.js'
import { WB_CODES } from './types.js'
import { WorkbenchHttpError } from './routes.js'

/**
 * The settings file, relative to the project root.
 *
 * `v2` is the layout Cocos Creator 4 writes; there is no v1 fallback on purpose,
 * because a v1 project is not a project this plugin can build in the first
 * place (`cocos build` would fail long before the panel opened).
 */
export const SETTINGS_RELATIVE = 'settings/v2/packages/project.json'

/**
 * The smallest and largest accepted side length, in pixels.
 *
 * 320 is the narrowest phone width Cocos still ships a profile for, and 7680 is
 * 8K wide; outside that range a design resolution is a typo (a missing digit or
 * an extra zero), not a design decision.
 */
export const MIN_SIDE = 320
export const MAX_SIDE = 7680

/**
 * The default Cocos Creator writes into a fresh project.
 *
 * Used only to *display* a value when a `project.json` predates the field; the
 * write path never invents it.
 */
const FALLBACK_RESOLUTION = { width: 960, height: 640 } as const

/** A design resolution, in pixels. */
export interface DesignResolution {
  readonly width: number
  readonly height: number
}

/** The recognised contents of one `project.json`. */
export interface ProjectSettings {
  /** Absolute path of the file that was read. */
  readonly file: string
  /** `__version__`, the marker that this is a file we understand. */
  readonly version: string
  /** Current resolution, falling back to the Cocos default when absent. */
  readonly designResolution: DesignResolution
  /** True when the file itself carried `general.designResolution`. */
  readonly declared: boolean
  /** The parsed document, kept so the writer can merge into it. */
  readonly raw: Record<string, unknown>
}

/** The outcome of one successful write. */
export interface DesignResolutionWrite {
  readonly file: string
  readonly designResolution: DesignResolution
  /** Absolute path of the backup that now holds the previous bytes. */
  readonly backupPath: string
}

/** Absolute path of the settings file for a project. */
export function settingsFileOf(projectPath: string): string {
  return join(projectPath, SETTINGS_RELATIVE)
}

/**
 * Reject a settings path that does not sit inside the project it claims.
 *
 * The path is built with `join`, so today it always passes; the check is here
 * because the next person to add a `?file=` parameter should hit a compile-time
 * reminder rather than a directory-traversal hole.
 */
function assertInsideProject(projectPath: string, file: string): void {
  const rel = relative(resolve(projectPath), resolve(file))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new WorkbenchHttpError(
      WB_CODES.assetsOutsideProject,
      `Refusing to touch ${file}: it is outside the project root ${projectPath}.`,
      { hint: 'Only files inside the selected Cocos project can be read or written.', status: 400 },
    )
  }
}

/** Strip a UTF-8 BOM, which `JSON.parse` rejects. */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Read and recognise `<project>/settings/v2/packages/project.json`.
 *
 * @throws WorkbenchHttpError `settings.no-file` when the project has no such
 *   file (a fresh directory, or a project created by something other than
 *   `cocos create`), `settings.invalid` when it is unparsable or unrecognised.
 */
export function readProjectSettings(projectPath: string): ProjectSettings {
  const file = settingsFileOf(projectPath)
  assertInsideProject(projectPath, file)

  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new WorkbenchHttpError(
        WB_CODES.settingsNoFile,
        `No ${SETTINGS_RELATIVE.replace(/\\/g, '/')} in ${projectPath}.`,
        {
          hint: 'Create the project with `cocos_create` first: it writes the settings files Cocos Creator needs.',
          status: 409,
        },
      )
    }
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `Cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`,
      { hint: 'Check the file permissions and that the project directory still exists.', status: 400 },
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stripBom(text)) as unknown
  } catch (error) {
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      { hint: 'Fix or restore the file before saving settings from the panel.', status: 400 },
    )
  }

  const raw = asRecord(parsed)
  if (raw === undefined) {
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `${file} does not contain a JSON object.`,
      { hint: 'Restore the file from a backup (`project.json.bak-*`) or recreate the project.', status: 400 },
    )
  }

  const version = raw['__version__']
  if (typeof version !== 'string' || version.trim() === '') {
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `unrecognized project.json: missing __version__ in ${file}`,
      {
        hint: 'This file was not written by Cocos Creator, so the panel will not rewrite it. Restore a backup or recreate the project.',
        status: 400,
      },
    )
  }

  const general = asRecord(raw['general'])
  const resolution = asRecord(general?.['designResolution'])
  const declaredWidth = resolution?.['width']
  const declaredHeight = resolution?.['height']
  const declared = typeof declaredWidth === 'number' && typeof declaredHeight === 'number'

  return {
    file,
    version,
    declared,
    designResolution: declared
      ? { width: declaredWidth, height: declaredHeight }
      : { ...FALLBACK_RESOLUTION },
    raw,
  }
}

/** Render one rejected value the way the user typed it. */
function describeValue(value: unknown): string {
  if (typeof value === 'number') return String(value)
  if (value === undefined) return 'nothing'
  if (value === null) return 'null'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * Validate one side of the resolution.
 *
 * @returns the value as a number, so callers cannot accidentally keep using the
 *   `unknown` they passed in.
 */
function assertSide(name: 'width' | 'height', value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `designResolution.${name} must be a number; got ${describeValue(value)}. Allowed range: ${MIN_SIDE}-${MAX_SIDE}.`,
      { hint: `Send an integer between ${MIN_SIDE} and ${MAX_SIDE}.`, status: 400 },
    )
  }
  if (!Number.isInteger(value)) {
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `designResolution.${name} must be an integer; got ${describeValue(value)}. Allowed range: ${MIN_SIDE}-${MAX_SIDE}.`,
      { hint: 'A fractional design resolution is not something Cocos Creator can lay out; round it.', status: 400 },
    )
  }
  if (value < MIN_SIDE || value > MAX_SIDE) {
    throw new WorkbenchHttpError(
      WB_CODES.settingsInvalid,
      `designResolution.${name} is out of range: got ${value}, allowed ${MIN_SIDE}-${MAX_SIDE}.`,
      { hint: `Use a value between ${MIN_SIDE} and ${MAX_SIDE} pixels.`, status: 400 },
    )
  }
  return value
}

/**
 * Validate a caller-supplied resolution.
 *
 * @throws WorkbenchHttpError `settings.invalid` naming the offending value and
 *   the allowed range.
 */
export function validateResolution(input: { width?: unknown; height?: unknown }): DesignResolution {
  return {
    width: assertSide('width', input.width),
    height: assertSide('height', input.height),
  }
}

/** `YYYYMMDD-HHmmss` in local time, for the backup name. */
function localStamp(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

/**
 * A backup path that does not exist yet.
 *
 * Two saves in the same second must not overwrite each other's backup: the
 * second one is the state the user may want to return to after the first.
 */
function freeBackupPath(file: string, now: Date = new Date()): string {
  const base = `${file}.bak-${localStamp(now)}`
  if (!existsSync(base)) return base
  for (let sequence = 2; sequence < 1000; sequence += 1) {
    const candidate = `${base}-${sequence}`
    if (!existsSync(candidate)) return candidate
  }
  throw new Error(`cannot find a free backup name next to ${file} (1000 saves in one second?)`)
}

/**
 * Merge a new resolution into the parsed document without dropping anything.
 *
 * Exported because the merge rule is the single most fragile line in this module
 * and deserves a direct unit assertion.
 */
export function mergeResolution(
  raw: Record<string, unknown>,
  next: DesignResolution,
): Record<string, unknown> {
  const general = asRecord(raw['general']) ?? {}
  const current = asRecord(general['designResolution']) ?? {}
  return {
    ...raw,
    general: {
      ...general,
      designResolution: {
        ...current,
        width: next.width,
        height: next.height,
      },
    },
  }
}

/**
 * Serialize the document the panel writes: four-space indent, trailing newline.
 *
 * Four spaces because that is what Cocos Creator itself uses for this file
 * (`safeOutputJSON(file, data, { spaces: 4 })` in the CLI). The bytes matter
 * more than the diff here: this file is engine-owned, so the next time the real
 * editor saves it, it rewrites the whole document with its own width. Matching
 * that width means a panel save shows up as a one-line change instead of a
 * whole-file rewrite, which keeps the backups and any hand review readable.
 */
function serialize(document: Record<string, unknown>): string {
  return `${JSON.stringify(document, null, 4)}\n`
}

/**
 * Write a new design resolution, with backup and rollback.
 *
 * @throws WorkbenchHttpError `settings.no-file` / `settings.invalid` from the
 *   read step, `settings.write-failed` when the write itself fails (the previous
 *   bytes are restored first).
 */
export function writeDesignResolution(
  projectPath: string,
  next: DesignResolution,
): DesignResolutionWrite {
  const current = readProjectSettings(projectPath)
  const document = mergeResolution(current.raw, next)
  const text = serialize(document)
  const file = current.file

  let backupPath: string
  try {
    backupPath = freeBackupPath(file)
    copyFileSync(file, backupPath)
  } catch (error) {
    throw new WorkbenchHttpError(
      WB_CODES.settingsWriteFailed,
      `Could not back up ${file} before writing: ${error instanceof Error ? error.message : String(error)}`,
      {
        hint: 'Nothing was changed. Check free disk space and file permissions, then save again.',
        status: 500,
      },
    )
  }

  const temp = `${file}.tmp`
  try {
    writeFileSync(temp, text, 'utf8')
    // `rename` is atomic on both NTFS and POSIX: a concurrent reader sees either
    // the old document or the new one, never a truncated one.
    renameSync(temp, file)
  } catch (error) {
    try {
      if (existsSync(temp)) unlinkSync(temp)
    } catch {
      // The stale .tmp is cosmetic; the rollback below is what matters.
    }
    restoreFrom(backupPath, file)
    throw new WorkbenchHttpError(
      WB_CODES.settingsWriteFailed,
      `Could not write ${file}: ${error instanceof Error ? error.message : String(error)}`,
      {
        hint: `The original file was restored from ${backupPath}.`,
        status: 500,
      },
    )
  }

  // Re-read: "saved" must mean the bytes on disk parse back to what we asked
  // for, not that `writeFileSync` returned.
  const verified = readProjectSettings(projectPath)
  if (verified.designResolution.width !== next.width || verified.designResolution.height !== next.height) {
    restoreFrom(backupPath, file)
    throw new WorkbenchHttpError(
      WB_CODES.settingsWriteFailed,
      `Wrote ${file} but reading it back returned ${verified.designResolution.width}x${verified.designResolution.height} instead of ${next.width}x${next.height}.`,
      {
        hint: `The original file was restored from ${backupPath}.`,
        status: 500,
      },
    )
  }

  // 保存与回读都成功之后才清理旧备份：上面两条失败路径都还要靠刚做的那一份回滚。
  pruneBackups(file)
  return { file, designResolution: next, backupPath }
}

/**
 * Put the backup back in place.
 *
 * Failure here is reported by the caller's message, which already carries the
 * backup path, so a user can still copy it back by hand.
 */
function restoreFrom(backupPath: string, file: string): void {
  try {
    copyFileSync(backupPath, file)
  } catch {
    // Nothing more can be done from inside the request; the hint names the file.
  }
}
