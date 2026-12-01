/**
 * The `cocos4` row of the profile's `cordis.patch.yml`, edited in place.
 *
 * Writing this row is how a configuration answer survives a reload: the loader
 * re-reads the patch file, hands `config.cliPath` / `config.enginePath` to the
 * plugin, and the next process starts with the new answer. The file is hand-
 * maintained YAML full of comments, so it is edited as *text*: find the row, find
 * the `config:` block inside it, replace or drop the two scalar lines, and leave
 * every other byte alone. A YAML round-trip would reflow the comments and the
 * quoting the user wrote, and a patch file that looks rewritten is a patch file
 * nobody trusts.
 *
 * @module dsh-cocos-workbench/env/patch-row
 */

import { copyFileSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { effectiveProfileRow, parsePatchRows, unquote } from './fixes.js'
import { profilePatchPath } from './profile.js'

/** The two path values the plugin reads out of its own patch row. */
export interface PatchRowPaths {
  /** True when the profile has a row for this plugin at all. */
  exists: boolean
  /** `config.cliPath`, or null when the row does not set one. */
  cliPath: string | null
  /** `config.enginePath`, or null when the row does not set one. */
  enginePath: string | null
  /** The patch file that was read, or null when no profile is identifiable. */
  path: string | null
}

/** The values a write may set (`string`), clear (`null`), or leave alone (`undefined`). */
export interface PatchRowUpdate {
  cliPath?: string | null
  enginePath?: string | null
}

/** What a write did, including the row as it reads back afterwards. */
export interface PatchRowWrite {
  /** True only when the file was rewritten and read back with the intended values. */
  written: boolean
  /** The patch file, or null when no profile is identifiable. */
  path: string | null
  /** Backup of the previous contents, when a write was attempted. */
  backupPath: string | null
  /** Why the write did not happen; absent when it did. */
  reason?: string
  /** The row as it reads back after the attempt. */
  row: PatchRowPaths
}

/** Matches the line that opens a row. */
const ROW_START = /^-\s*id:\s*(.+)$/
/** Matches a `key: value` line, capturing its indentation. */
const SCALAR = /^(\s+)([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/

/** A row's line range inside the patch file. */
interface RowBlock {
  /** Index of the `- id:` line. */
  start: number
  /** Index one past the last line that belongs to this row. */
  end: number
}

/** True when the line opens a new row or ends the list, so the current row stops. */
function closesRow(line: string): boolean {
  return /^-\s/.test(line) || /^[^\s#]/.test(line)
}

/** Locate this plugin's row by id, falling back to its name. */
function findRowBlock(lines: readonly string[], id: string, name: string | null): RowBlock | null {
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    const match = ROW_START.exec(lines[index] ?? '')
    if (match !== null && unquote(match[1] ?? '') === id) {
      start = index
      break
    }
  }
  if (start === -1 && name !== null) {
    for (let index = 0; index < lines.length; index += 1) {
      const match = /^\s*name:\s*(.+)$/.exec(lines[index] ?? '')
      if (match !== null && unquote(match[1] ?? '') === name) {
        // Step back to the `- id:` that opens this row, when there is one.
        let back = index
        while (back > 0 && !/^-\s/.test(lines[back] ?? '')) back -= 1
        start = /^-\s/.test(lines[back] ?? '') ? back : index
        break
      }
    }
  }
  if (start === -1) return null
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (closesRow(lines[index] ?? '')) {
      end = index
      break
    }
  }
  return { start, end }
}

/** Index and indentation of the row's `config:` line, when it has one. */
function findConfigLine(
  lines: readonly string[],
  block: RowBlock,
): { index: number; indent: number } | null {
  for (let index = block.start + 1; index < block.end; index += 1) {
    const match = /^(\s*)config:\s*$/.exec(lines[index] ?? '')
    if (match !== null) return { index, indent: (match[1] ?? '').length }
  }
  return null
}

/** Read one scalar of the row's `config:` block. */
function readScalar(
  lines: readonly string[],
  block: RowBlock,
  config: { index: number; indent: number } | null,
  key: string,
): string | null {
  if (config === null) return null
  for (let index = config.index + 1; index < block.end; index += 1) {
    const match = SCALAR.exec(lines[index] ?? '')
    if (match === null) continue
    if ((match[1] ?? '').length <= config.indent) continue
    if ((match[2] ?? '') !== key) continue
    const value = unquote(match[3] ?? '')
    return value === '' ? null : value
  }
  return null
}

/**
 * Read this plugin's patch row.
 *
 * Never throws: a missing profile, an unreadable file or a patch without a row
 * all read as "no row", which is exactly what the shadow rule needs to know.
 */
export function readPatchRowPaths(): PatchRowPaths {
  const path = profilePatchPath()
  if (path === null) return { exists: false, cliPath: null, enginePath: null, path: null }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return { exists: false, cliPath: null, enginePath: null, path }
  }
  const row = effectiveProfileRow()
  const lines = text.split(/\r?\n/)
  const block = findRowBlock(lines, row.id, row.name)
  if (block === null) return { exists: false, cliPath: null, enginePath: null, path }
  const config = findConfigLine(lines, block)
  return {
    exists: true,
    cliPath: readScalar(lines, block, config, 'cliPath'),
    enginePath: readScalar(lines, block, config, 'enginePath'),
    path,
  }
}

/** A timestamped backup name that does not collide with an earlier save. */
function freeBackupPath(file: string, now = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const base = `${file}.bak-${stamp}`
  let candidate = base
  for (let index = 2; index < 1000; index += 1) {
    try {
      readFileSync(candidate)
    } catch {
      return candidate
    }
    candidate = `${base}-${index}`
  }
  return candidate
}

/** Replace one scalar line, drop it, or insert it after the last config child. */
function applyScalar(
  lines: string[],
  block: RowBlock,
  config: { index: number; indent: number },
  key: string,
  value: string | null,
): void {
  for (let index = config.index + 1; index < block.end; index += 1) {
    const match = SCALAR.exec(lines[index] ?? '')
    if (match === null) continue
    if ((match[1] ?? '').length <= config.indent) continue
    if ((match[2] ?? '') !== key) continue
    if (value === null) {
      lines.splice(index, 1)
      block.end -= 1
    } else {
      lines[index] = `${match[1] ?? ''}${key}: ${value}`
    }
    return
  }
  if (value === null) return
  // No such line yet: append it after the last non-empty child of `config:`, so
  // the key lands inside the block the loader reads instead of after a comment.
  let insertAt = config.index + 1
  let indent = config.indent + 2
  for (let index = config.index + 1; index < block.end; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '') continue
    const match = SCALAR.exec(line)
    if (match !== null && (match[1] ?? '').length > config.indent) {
      insertAt = index + 1
      indent = (match[1] ?? '').length
    }
  }
  lines.splice(insertAt, 0, `${' '.repeat(indent)}${key}: ${value}`)
  block.end += 1
}

/**
 * Write `cliPath` / `enginePath` into this plugin's patch row.
 *
 * `undefined` leaves a value alone, `null` removes the line, a string sets it.
 * The edit is textual and local: only the two scalar lines (and the `config:`
 * block they belong to) change. The write is atomic — a timestamped backup, a
 * temp file, a rename — and the row is read back afterwards; a mismatch restores
 * the backup and reports `written: false` rather than leaving a half-edited
 * patch behind.
 */
export function writePatchRowPaths(update: PatchRowUpdate): PatchRowWrite {
  const path = profilePatchPath()
  const before = readPatchRowPaths()
  if (path === null) {
    return {
      written: false,
      path: null,
      backupPath: null,
      reason: 'no DSH profile directory is identifiable, so there is no cordis.patch.yml to edit',
      row: before,
    }
  }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return {
      written: false,
      path,
      backupPath: null,
      reason: `${path} could not be read (${error instanceof Error ? error.message : String(error)})`,
      row: before,
    }
  }
  const row = effectiveProfileRow()
  // 按文件原有的行尾拼回去：CRLF 文件若统一成 LF，下面的「内容没变」短路永远不成立，
  // 同值调用也会整份重写并留一个 .bak。
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const block = findRowBlock(lines, row.id, row.name)
  if (block === null) {
    return {
      written: false,
      path,
      backupPath: null,
      reason: `${path} has no row with id ${row.id}${row.name === null ? '' : ` or name ${row.name}`}, so there is nothing to edit`,
      row: before,
    }
  }
  const config = findConfigLine(lines, block)
  if (config === null) {
    return {
      written: false,
      path,
      backupPath: null,
      reason: `the row with id ${row.id} in ${path} has no config: block to write into`,
      row: before,
    }
  }
  if (update.cliPath !== undefined) applyScalar(lines, block, config, 'cliPath', update.cliPath)
  if (update.enginePath !== undefined) applyScalar(lines, block, config, 'enginePath', update.enginePath)
  const next = lines.join(eol)
  if (next === text) {
    return { written: true, path, backupPath: null, row: before }
  }

  let backupPath: string | null = null
  try {
    backupPath = freeBackupPath(path)
    copyFileSync(path, backupPath)
    const temp = `${path}.tmp`
    try {
      writeFileSync(temp, next, 'utf8')
      renameSync(temp, path)
    } catch (error) {
      try {
        unlinkSync(temp)
      } catch {
        // The temp file may not exist; nothing to clean up.
      }
      throw error
    }
  } catch (error) {
    return {
      written: false,
      path,
      backupPath,
      reason: `${path} could not be written (${error instanceof Error ? error.message : String(error)})`,
      row: before,
    }
  }

  const after = readPatchRowPaths()
  const wantCli = update.cliPath === undefined ? before.cliPath : update.cliPath
  const wantEngine = update.enginePath === undefined ? before.enginePath : update.enginePath
  if (after.cliPath !== wantCli || after.enginePath !== wantEngine) {
    if (backupPath !== null) {
      try {
        copyFileSync(backupPath, path)
      } catch {
        // Reporting the mismatch matters more than the restore failing twice.
      }
    }
    return {
      written: false,
      path,
      backupPath,
      reason: `${path} did not read back with the requested paths, so the previous contents were restored`,
      row: readPatchRowPaths(),
    }
  }
  return { written: true, path, backupPath, row: after }
}

/**
 * Put a previous patch file back, after a later step of the same operation failed.
 *
 * The backup is the file this module wrote over, so copying it back restores the
 * exact bytes. Returns false when the restore could not be done — the caller
 * reports that instead of claiming a rollback it did not perform.
 */
export function restorePatchBackup(backupPath: string, path: string): boolean {
  try {
    copyFileSync(backupPath, path)
    return true
  } catch {
    return false
  }
}

/** The row identities a repair snippet or a writer should name, for callers that need them. */
export function patchRowIdentities(): Array<{ id: string | null; name: string | null }> {
  const path = profilePatchPath()
  if (path === null) return []
  try {
    return parsePatchRows(readFileSync(path, 'utf8'))
  } catch {
    return []
  }
}
