/**
 * Small filesystem helpers for the build layer.
 *
 * @module dsh-cocos-workbench/build/fs
 */

import { lstatSync, readdirSync } from 'node:fs'
import { isAbsolute, join, sep } from 'node:path'

/** Recursive size of a directory, with a hard cap on the walk. */
export interface DirectorySize {
  /** Total size in bytes of every regular file counted. */
  bytes: number
  /** How many regular files were counted. */
  files: number
  /** True when the walk stopped early because a cap was hit. */
  truncated: boolean
}

/** Options for {@link directorySize}. */
export interface DirectorySizeOptions {
  /** Stop after this many entries (default 20 000). */
  maxEntries?: number
  /** Stop descending past this depth (default 12). */
  maxDepth?: number
}

/**
 * Walk `root` and sum file sizes.
 *
 * Never throws: a permission error or a vanished directory simply stops that
 * branch of the walk, because this only feeds a human-readable size hint.
 */
export function directorySize(root: string, options: DirectorySizeOptions = {}): DirectorySize {
  const maxEntries = options.maxEntries ?? 20_000
  const maxDepth = options.maxDepth ?? 12

  let bytes = 0
  let files = 0
  let entries = 0
  let truncated = false

  const stack: { path: string; depth: number }[] = [{ path: root, depth: 0 }]

  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) break
    if (current.depth > maxDepth) {
      truncated = true
      continue
    }
    let names: string[]
    try {
      names = readdirSync(current.path)
    } catch {
      continue
    }
    for (const name of names) {
      if (entries >= maxEntries) {
        truncated = true
        break
      }
      entries += 1
      const full = join(current.path, name)
      let stat
      try {
        stat = lstatSync(full)
      } catch {
        continue
      }
      if (stat.isSymbolicLink()) continue
      if (stat.isDirectory()) {
        stack.push({ path: full, depth: current.depth + 1 })
        continue
      }
      if (stat.isFile()) {
        bytes += stat.size
        files += 1
      }
    }
    if (truncated) break
  }

  return { bytes, files, truncated }
}

/** `1234` → `1.2 kB`; `45 000 000` → `42.9 MB`. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown size'
  if (bytes < 1024) return `${bytes} B`
  const units = ['kB', 'MB', 'GB', 'TB'] as const
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = value >= 100 ? 0 : 1
  return `${value.toFixed(digits)} ${units[unit]}`
}

/** `161000` → `2m41s`; `23` → `23ms`. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown'
  if (ms < 1000) return `${Math.round(ms)}ms`
  const totalSeconds = ms / 1000
  if (totalSeconds < 60) {
    const digits = totalSeconds >= 10 ? 0 : 1
    return `${totalSeconds.toFixed(digits)}s`
  }
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = Math.round(totalSeconds - minutes * 60)
  if (minutes < 60) return `${minutes}m${String(seconds).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h${String(minutes % 60).padStart(2, '0')}m`
}

/**
 * Turn a builder output address into a path on disk.
 *
 * The builder reports `dest` as a project-protocol URL (`project://build/web-mobile`),
 * so it needs the project root to become a real directory. Absolute paths pass
 * through untouched; anything else is reported as unknown.
 */
export function resolveProjectUrl(projectPath: string, dest: string | undefined): string | undefined {
  if (!dest) return undefined
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(dest)
  if (!match) {
    return isAbsolute(dest) ? dest : undefined
  }
  const protocol = match[1]
  const rest = match[2] ?? ''
  if (protocol !== 'project') return undefined
  return join(projectPath, rest.replace(/\//g, sep))
}
