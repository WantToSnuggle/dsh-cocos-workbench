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
import { pruneBackups } from './fs-util.js'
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
interface ConfigLine {
  /** Index of the `config:` line. */
  index: number
  /** Indentation of `config:` itself. */
  indent: number
  /**
   * Indentation of its *direct children*. Only lines at exactly this depth belong to
   * `config:`: a deeper `cliPath:` is somebody else's key, and a shallower one is a
   * key of the row.
   */
  childIndent: number
}

function findConfigLine(lines: readonly string[], block: RowBlock): ConfigLine | null {
  for (let index = block.start + 1; index < block.end; index += 1) {
    const match = /^(\s*)config:\s*$/.exec(lines[index] ?? '')
    if (match === null) continue
    const indent = (match[1] ?? '').length
    let childIndent = indent + 2
    for (let scan = index + 1; scan < block.end; scan += 1) {
      const text = (lines[scan] ?? '').trim()
      const depth = leadingWhitespace(lines[scan] ?? '')
      if (text === '' || text.startsWith('#')) continue
      if (depth <= indent) break
      childIndent = depth
      break
    }
    return { index, indent, childIndent }
  }
  return null
}

/** How much whitespace a line starts with. */
function leadingWhitespace(line: string): number {
  return line.length - line.trimStart().length
}

/**
 * The direct children of `config:`, in order. Blank lines and comments are not
 * children; the first real line back at `config:`'s own depth or shallower ends the block.
 */
function* configChildren(
  lines: readonly string[],
  block: RowBlock,
  config: ConfigLine,
): Generator<{ index: number; indent: number; key: string; raw: string }> {
  for (let index = config.index + 1; index < block.end; index += 1) {
    const line = lines[index] ?? ''
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    if (leadingWhitespace(line) <= config.indent) return
    const match = SCALAR.exec(line)
    if (match === null || leadingWhitespace(line) !== config.childIndent) continue
    yield { index, indent: config.childIndent, key: match[2] ?? '', raw: match[3] ?? '' }
  }
}

/**
 * Write a path as a YAML scalar.
 *
 * 路径里有 YAML 的特殊字符（`#`、引号、`: `，或以 `[` `&` 这类指示符开头）时原样写出去，
 * loader 读到的就是另一个值——而本模块自己的宽松读取器读回来还是原样，于是回读校验
 * 也发现不了。所以这种值一律写成单引号标量（里面只有一条规则：单引号写两遍）。普通
 * 路径保持原样，不给用户的文件平白加引号。
 */
function formatScalar(value: string): string {
  const plainSafe = /^[A-Za-z0-9_./\\-]/.test(value) && !/['"#]|: |\s$/.test(value)
  return plainSafe ? value : `'${value.replaceAll("'", "''")}'`
}

/** Read one scalar of the row's `config:` block. */
function readScalar(lines: readonly string[], block: RowBlock, config: ConfigLine, key: string): string | null {
  for (const child of configChildren(lines, block, config)) {
    if (child.key !== key) continue
    const value = unquote(child.raw)
    return value === '' ? null : value
  }
  return null
}

/**
 * Read this plugin's patch row out of the file's text.
 *
 * Split from {@link readPatchRowPaths} so a writer can read the text it is *about*
 * to write, and refuse an edit that does not read back before a byte lands on disk.
 */
function rowPathsFrom(text: string, path: string | null): PatchRowPaths {
  const row = effectiveProfileRow()
  const lines = text.split(/\r?\n/)
  const block = findRowBlock(lines, row.id, row.name)
  if (block === null) return { exists: false, cliPath: null, enginePath: null, path }
  const config = findConfigLine(lines, block)
  return {
    exists: true,
    cliPath: config === null ? null : readScalar(lines, block, config, 'cliPath'),
    enginePath: config === null ? null : readScalar(lines, block, config, 'enginePath'),
    path,
  }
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
  return rowPathsFrom(text, path)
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

/** Replace one scalar line, drop it, or insert it after the last child of `config:`. */
function applyScalar(
  lines: string[],
  block: RowBlock,
  config: ConfigLine,
  key: string,
  value: string | null,
): void {
  for (const child of configChildren(lines, block, config)) {
    if (child.key !== key) continue
    if (value === null) {
      lines.splice(child.index, 1)
      block.end -= 1
    } else {
      lines[child.index] = `${' '.repeat(child.indent)}${key}: ${formatScalar(value)}`
    }
    return
  }
  if (value === null) return
  // No such line yet: append it after the last line that belongs to `config:`'s
  // children — the whole subtree, not just the last `key: value` line, or a new
  // sibling would land between a nested key and its own children.
  let insertAt = config.index + 1
  for (let index = config.index + 1; index < block.end; index += 1) {
    const line = lines[index] ?? ''
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    if (leadingWhitespace(line) <= config.indent) break
    insertAt = index + 1
  }
  lines.splice(insertAt, 0, `${' '.repeat(config.childIndent)}${key}: ${formatScalar(value)}`)
  block.end += 1
}

/**
 * Write `cliPath` / `enginePath` into this plugin's patch row.
 *
 * `undefined` leaves a value alone, `null` removes the line, a string sets it.
 * The edit is textual and local: only the two scalar lines (and the `config:`
 * block they belong to) change. A value with YAML syntax in it is written as a
 * single-quoted scalar (see {@link formatScalar}). The edited text is read back
 * *before* anything is written, so an edit that would not read back is refused
 * without touching the file. The write is atomic — a timestamped backup, a
 * temp file, a rename — and the row is read back again afterwards; a mismatch
 * restores the backup and reports `written: false` rather than leaving a
 * half-edited patch behind.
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

  // 写之前先把「将要写出的文本」读一遍。读不回想要的两条路径，说明这次编辑会产出一行连
  // 自己都读不对的内容：一个字节都不落盘，比写完再恢复少了一个「写到一半进程没了」的窗口。
  const planned = rowPathsFrom(next, path)
  const wantCli = update.cliPath === undefined ? before.cliPath : update.cliPath
  const wantEngine = update.enginePath === undefined ? before.enginePath : update.enginePath
  if (planned.cliPath !== wantCli || planned.enginePath !== wantEngine) {
    return {
      written: false,
      path,
      backupPath: null,
      reason: `${path}: the edit would read back as cliPath=${planned.cliPath ?? '(unset)'} and `
        + `enginePath=${planned.enginePath ?? '(unset)'} instead of the requested values, so nothing was written`,
      row: before,
    }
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
  // 写入与回读都成功之后才清理旧备份：上面两条失败路径都还要靠刚做的那一份恢复。
  pruneBackups(path)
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
