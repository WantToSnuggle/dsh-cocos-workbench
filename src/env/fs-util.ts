/**
 * Filesystem + JSON helpers shared by the environment probes.
 *
 * Everything here is deliberately synchronous: the probes walk a handful of
 * candidate directories and the cost is dominated by the one spawned process
 * that verifies the Node binary, so an async walk would add complexity for no
 * measurable gain.
 *
 * @module dsh-cocos-workbench/env/fs-util
 */

import { readFileSync, statSync } from 'node:fs'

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
