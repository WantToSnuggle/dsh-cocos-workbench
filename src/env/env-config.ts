/**
 * The profile-local override file, and the shadow rule that keeps it honest.
 *
 * `cocos_configure_env` has to make a new answer take effect in the same session,
 * but the durable answer lives in the loader's `cordis.patch.yml`, which is only
 * read when the profile is loaded. So the tool writes both: the patch row (the
 * durable copy) and `cocos-env.local.json` (the copy this process can read right
 * now). Writing the second one creates the obvious hazard — two files that can
 * disagree, with no way to tell which is newer.
 *
 * The `shadow` field removes the ambiguity without inventing a second source of
 * truth. When the tool writes the local file it records the patch row's values
 * *at that moment*. On read, the row is read again:
 *
 * - row still equals the shadow → nobody edited the patch, so the local file is
 *   simply the newer copy of the same decision; use it;
 * - row differs → a person edited the patch by hand. A hand edit is an explicit
 *   act, so it wins: the local file is deleted and the row is used.
 *
 * That is why the local file can be read *before* the row without lying about
 * precedence. It is never an independent opinion, only a fresher copy of the
 * row's own.
 *
 * @module dsh-cocos-workbench/env/env-config
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { localOverridesPath } from './profile.js'
import { readPatchRowPaths } from './patch-row.js'
import type { PatchRowPaths } from './patch-row.js'
import { asRecord, stringAt } from './fs-util.js'

/** The schema version this module writes and understands. */
const SCHEMA_VERSION = 1

/** The two path values the file may carry. */
export interface LocalOverrideValues {
  cliPath: string | null
  enginePath: string | null
}

/** The patch row's values at the time the local file was written. */
export interface LocalOverrideShadow {
  cliPath: string | null
  enginePath: string | null
}

/** What reading the local override produced. */
export type LocalOverrideStatus = 'absent' | 'usable' | 'discarded' | 'superseded'

/** The result of {@link readLocalOverrides}. */
export interface LocalOverrideRead {
  /** `usable` is the only status that contributes a candidate. */
  status: LocalOverrideStatus
  /** The file that was read, or would have been. */
  path: string | null
  /** Values to use; present only when {@link status} is `usable`. */
  values?: LocalOverrideValues
  /** Why the file was discarded or superseded, and what happened to it. */
  reason?: string
}

/** The patch row a local file is a mirror of. */
function shadowOf(row: PatchRowPaths): LocalOverrideShadow {
  return { cliPath: row.cliPath, enginePath: row.enginePath }
}

/** True when two shadows name the same values. */
function sameShadow(left: LocalOverrideShadow, right: LocalOverrideShadow): boolean {
  return left.cliPath === right.cliPath && left.enginePath === right.enginePath
}

/** Remove the local file, reporting whether it is gone. */
function drop(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // A file we cannot delete is still a file we must not use.
  }
}

/** Parse the on-disk document, or explain why it cannot be trusted. */
function parseDocument(text: string): { values: LocalOverrideValues; shadow: LocalOverrideShadow | null } | { error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch (error) {
    return { error: `it is not valid JSON (${error instanceof Error ? error.message : String(error)})` }
  }
  const record = asRecord(parsed)
  if (record === undefined) return { error: 'it is not a JSON object' }
  if (record.schemaVersion !== SCHEMA_VERSION) {
    return { error: `its schemaVersion is ${String(record.schemaVersion)}, not ${SCHEMA_VERSION}` }
  }
  const shadowRecord = asRecord(record.shadow)
  const shadow: LocalOverrideShadow | null = shadowRecord === undefined
    ? null
    : { cliPath: stringAt(shadowRecord, 'cliPath') ?? null, enginePath: stringAt(shadowRecord, 'enginePath') ?? null }
  return {
    values: {
      cliPath: stringAt(record, 'cliPath') ?? null,
      enginePath: stringAt(record, 'enginePath') ?? null,
    },
    shadow,
  }
}

/**
 * Read the profile-local override, applying the shadow rule.
 *
 * Never throws, and never lets an optional file block the probe chain: an
 * unreadable file, a broken document or a stale one all degrade to a status the
 * caller turns into a warning. `superseded` and `discarded` delete the file, so
 * the next call does not repeat the same decision.
 *
 * @param row — the patch row as read *now*; the caller reads it once and reuses
 *   it, so the shadow comparison and the probe use the same snapshot.
 */
export function readLocalOverrides(row: PatchRowPaths): LocalOverrideRead {
  const path = localOverridesPath()
  if (path === null) return { status: 'absent', path: null }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { status: 'absent', path }
    // A permissions or disk problem is not a reason to stop probing.
    return {
      status: 'absent',
      path,
      reason: `${path} could not be read (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  const parsed = parseDocument(text)
  if ('error' in parsed) {
    drop(path)
    return { status: 'discarded', path, reason: `${path} was deleted because ${parsed.error}` }
  }
  const current = shadowOf(row)
  if (parsed.shadow === null) {
    if (!row.exists) {
      return { status: 'usable', path, values: parsed.values }
    }
    drop(path)
    return {
      status: 'discarded',
      path,
      reason: `${path} was deleted because it was written when the profile had no plugin row, and now one exists`,
    }
  }
  if (sameShadow(parsed.shadow, current)) {
    return { status: 'usable', path, values: parsed.values }
  }
  drop(path)
  return {
    status: 'superseded',
    path,
    reason: `${path} was deleted because the plugin's patch row was edited by hand, so the row is now the newer answer`,
  }
}

/** What {@link writeLocalOverrides} produced. */
export interface LocalOverrideWrite {
  /** True when the file was written. */
  written: boolean
  /** The file that was written, or null when no profile is identifiable. */
  path: string | null
  /** Why the write did not happen; absent when it did. */
  reason?: string
}

/**
 * Replace the profile-local override with these values.
 *
 * Whole-file replacement, four-space JSON, trailing newline — the same shape the
 * workbench writes its own profile files in. `shadow` must be the patch row as
 * it reads *after* the patch write, otherwise the file would be born stale.
 */
export function writeLocalOverrides(
  values: LocalOverrideValues,
  shadow: LocalOverrideShadow | null,
): LocalOverrideWrite {
  const path = localOverridesPath()
  if (path === null) {
    return { written: false, path: null, reason: 'no DSH profile directory is identifiable, so there is nowhere to write the override' }
  }
  const document = {
    schemaVersion: SCHEMA_VERSION,
    cliPath: values.cliPath,
    enginePath: values.enginePath,
    shadow: shadow === null ? null : { cliPath: shadow.cliPath, enginePath: shadow.enginePath },
  }
  try {
    writeFileSync(path, `${JSON.stringify(document, null, 4)}\n`, 'utf8')
  } catch (error) {
    return {
      written: false,
      path,
      reason: `${path} could not be written (${error instanceof Error ? error.message : String(error)})`,
    }
  }
  return { written: true, path }
}

/** 写入之前的本地覆盖文件，供回滚用：`bytes === null` 表示当时没有这份文件。 */
export interface LocalOverrideSnapshot {
  path: string | null
  bytes: Buffer | null
}

/**
 * 记下本地覆盖文件现在的样子（原字节，不做任何解析或重排）。
 *
 * 文件不存在记成 `bytes: null`。其它读取错误（权限、磁盘）会抛出来：那种情况下并不知道
 * 原内容是什么，调用方必须在写入之前就失败，而不是把「读不了」当成「原本没有文件」，回滚时
 * 把一份真实存在的配置删掉。
 */
export function snapshotLocalOverrides(): LocalOverrideSnapshot {
  const path = localOverridesPath()
  if (path === null) return { path: null, bytes: null }
  try {
    return { path, bytes: readFileSync(path) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { path, bytes: null }
    throw error
  }
}

/**
 * 把本地覆盖文件恢复成快照里的样子：原先有文件就写回原字节，原先没有就删掉。
 *
 * 返回是否恢复成功；失败给出原因，调用方据此说明「回滚没做完」，而不是假装回滚了。
 */
export function restoreLocalOverrides(snapshot: LocalOverrideSnapshot): { restored: boolean; reason?: string } {
  if (snapshot.path === null) return { restored: true }
  try {
    if (snapshot.bytes === null) rmSync(snapshot.path, { force: true })
    else writeFileSync(snapshot.path, snapshot.bytes)
    return { restored: true }
  } catch (error) {
    return {
      restored: false,
      reason: `${snapshot.path} could not be restored (${error instanceof Error ? error.message : String(error)})`,
    }
  }
}
