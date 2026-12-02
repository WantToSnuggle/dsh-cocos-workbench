/**
 * Filesystem + JSON helpers shared by the environment probes.
 *
 * Everything here is deliberately synchronous: the probes read a handful of
 * candidate files and the cost is dominated by the one spawned process that
 * verifies the Node binary, so async IO would add complexity for no measurable
 * gain.
 *
 * @module dsh-cocos-workbench/env/fs-util
 */

import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/** 每个文件保留多少份时间戳备份。 */
export const BACKUPS_KEPT = 5

/**
 * 删除 `file` 较旧的时间戳备份（`<file>.bak-<时间戳>`），只留最近 `keep` 份。
 *
 * 每次保存都留一份备份，不清理的话目录会一直变长。备份名以时间戳结尾，按名字排序就是按时间
 * 排序（同一秒的第 n 份带 `-n` 后缀，排在后面）。删不掉的备份跳过：它不影响这次保存。
 */
export function pruneBackups(file: string, keep = BACKUPS_KEPT): void {
  const directory = dirname(file)
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return
  }
  const prefix = `${basename(file)}.bak-`
  const backups = entries.filter((name) => name.startsWith(prefix)).sort()
  for (const name of backups.slice(0, Math.max(0, backups.length - keep))) {
    try {
      rmSync(join(directory, name), { force: true })
    } catch {
      /* 留给下次保存再清 */
    }
  }
}

/** True when `path` exists and is a regular file. */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/** True when `path` exists and is a directory. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** Read and parse a JSON file; returns `undefined` instead of throwing. */
export function readJsonFile(path: string): { value?: unknown; error?: string } {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  // Some Cocos files are written with a UTF-8 BOM; `JSON.parse` rejects it.
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
  try {
    return { value: JSON.parse(text) as unknown }
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

/** Narrow an unknown value to a plain object. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** Read a nested string property, e.g. `['engineSdk', 'path']`. */
export function stringAt(value: unknown, ...keys: string[]): string | undefined {
  let cursor: unknown = value
  for (const key of keys) {
    const record = asRecord(cursor)
    if (record === undefined) return undefined
    cursor = record[key]
  }
  return typeof cursor === 'string' && cursor.length > 0 ? cursor : undefined
}
