/**
 * Cocos builder log reading and error extraction.
 *
 * A failing build writes thousands of lines; echoing them into the model's
 * context is useless. The builder does, however, put the actual reason on one
 * or two lines, so this module digs those out and leaves the rest on disk.
 *
 * Two line shapes are in use and both must be understood:
 *
 * ```text
 * [2026-11-17T09:35:21.595Z] [ERROR] Build parameter startScene("") validation failed, ...
 * [17:35:21.595] ERROR (7504): Build parameter startScene("") validation failed, ...
 * ```
 *
 * @module dsh-cocos-workbench/build/log
 */

import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { stripAnsi } from '../daemon/process-tree.js'

/** Severity of a single parsed builder log line. */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'unknown'

/** One meaningful line from a builder log. */
export interface LogEntry {
  /** Normalised severity. */
  level: LogLevel
  /** Message with the timestamp/level prefix removed. */
  message: string
  /** The original line, ANSI stripped. */
  raw: string
}

/** Result of scanning a builder log for the reason a build failed. */
export interface LogDiagnosis {
  /** The single most useful error line, or `undefined` when none was found. */
  errorLine?: string
  /** Up to a handful of supporting error lines (deduplicated). */
  errorLines: string[]
  /** Last progress percentage observed (0-100), when the log had one. */
  progress?: number
  /** How many lines the log holds. */
  lineCount: number
}

/** `<project>/temp/builder/log`, relative to a project root. */
export const LOG_DIR_SEGMENTS = ['temp', 'builder', 'log'] as const

const LEVEL_PATTERN = /^\[[^\]]*\]\s*\[?(TRACE|DEBUG|INFO|WARN(?:ING)?|ERROR|FATAL)\]?\s*(?:\(\d+\))?\s*:?\s*/i
const PROGRESS_PATTERN = /\[\s*[\u2588\u2591\u2592\u2593\s]+\]\s*(\d{1,3})\s*%/
const PROGRESS_TAIL_PATTERN = /\((\d{1,3})%\)\s*$/

const NOISE_PATTERNS: readonly RegExp[] = [
  // The closing summary repeats "it failed" without adding a reason.
  /^\u274c\s*Build failed for /i,
  /^Build failed!?$/i,
  // Progress bars and stage bookkeeping.
  /^\[\s*[\u2588\u2591\u2592\u2593\s]+\]\s*\d{1,3}\s*%/,
  /^build task\(.+\) in \d+!?$/i,
  // A parameter the builder repaired by falling back to its default is a
  // `WARN` that still says "validation failed" — it is not why a build failed.
  /will use default value/i,
]

const ROOT_CAUSE_PATTERNS: readonly RegExp[] = [
  /validation failed/i,
  /can not find asset/i,
  /cannot find asset/i,
  /is not a valid/i,
  /unsupported platform/i,
  /^Error:\s/i,
  /ENOENT|EACCES|EPERM|EEXIST/,
  /error\.check_options_failed/i,
  /is required/i,
]

function normaliseLevel(token: string | undefined): LogLevel {
  if (!token) return 'unknown'
  const value = token.toLowerCase()
  if (value.startsWith('warn')) return 'warn'
  if (value === 'debug' || value === 'trace') return 'debug'
  if (value === 'info') return 'info'
  if (value === 'error' || value === 'fatal') return 'error'
  return 'unknown'
}

/**
 * Parse one raw log line into a {@link LogEntry}.
 *
 * Lines without a recognisable prefix keep their text and are reported as
 * `unknown`, which is what the builder's raw `console.log` pass-through looks
 * like.
 */
export function parseLogLine(raw: string): LogEntry {
  const clean = stripAnsi(raw).replace(/\r$/, '')
  const match = LEVEL_PATTERN.exec(clean)
  if (!match) {
    return { level: 'unknown', message: clean.trim(), raw: clean }
  }
  const rest = clean.slice(match[0].length).trim()
  return { level: normaliseLevel(match[1]), message: rest, raw: clean }
}

/** Parse a whole log body. Blank lines are dropped. */
export function parseLog(text: string): LogEntry[] {
  const entries: LogEntry[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    entries.push(parseLogLine(line))
  }
  return entries
}

function isNoise(message: string): boolean {
  return NOISE_PATTERNS.some(pattern => pattern.test(message))
}

function rootCauseScore(message: string, index: number): number {
  let score = 0
  for (const [rank, pattern] of ROOT_CAUSE_PATTERNS.entries()) {
    if (pattern.test(message)) {
      // Earlier patterns are stronger signals.
      score += 100 - rank * 5
      break
    }
  }
  // Earlier lines are closer to the cause; the tail is fallout.
  score -= Math.min(index, 60)
  return score
}

function progressOf(message: string): number | undefined {
  const bar = PROGRESS_PATTERN.exec(message)
  if (bar) {
    const value = Number(bar[1])
    if (Number.isFinite(value) && value >= 0 && value <= 100) return value
  }
  const tail = PROGRESS_TAIL_PATTERN.exec(message)
  if (tail) {
    const value = Number(tail[1])
    if (Number.isFinite(value) && value >= 0 && value <= 100) return value
  }
  return undefined
}

/** Highest progress percentage mentioned in the log. */
export function lastProgress(entries: readonly LogEntry[]): number | undefined {
  let best: number | undefined
  for (const entry of entries) {
    const value = progressOf(entry.message)
    if (value === undefined) continue
    if (best === undefined || value > best) best = value
  }
  return best
}

/**
 * Pick the lines worth showing a human.
 *
 * Ordering rules, in priority order:
 * 1. `ERROR` lines that are not the closing "build failed" summary;
 * 2. lines matching a known root-cause shape, whatever their level;
 * 3. any remaining `ERROR` line.
 */
export function diagnose(entries: readonly LogEntry[]): LogDiagnosis {
  const candidates: { message: string; score: number; order: number }[] = []
  let order = 0

  for (const [index, entry] of entries.entries()) {
    if (!entry.message) continue
    const isError = entry.level === 'error'
    const isCause = ROOT_CAUSE_PATTERNS.some(pattern => pattern.test(entry.message))
    if (!isError && !isCause) continue
    if (isNoise(entry.message)) continue
    let score = rootCauseScore(entry.message, index)
    if (!isError) score -= 40
    candidates.push({ message: entry.message, score, order: order++ })
  }

  candidates.sort((left, right) => right.score - left.score || left.order - right.order)

  const seen = new Set<string>()
  const errorLines: string[] = []
  for (const candidate of candidates) {
    const key = candidate.message.trim()
    if (!key || seen.has(key)) continue
    seen.add(key)
    errorLines.push(key)
    if (errorLines.length >= 5) break
  }

  const diagnosis: LogDiagnosis = { errorLines, lineCount: entries.length }
  const progress = lastProgress(entries)
  if (progress !== undefined) diagnosis.progress = progress
  const [first] = errorLines
  if (first !== undefined) diagnosis.errorLine = first
  return diagnosis
}

/** Absolute path of `<project>/temp/builder/log`. */
export function logDirectoryOf(projectPath: string): string {
  return join(projectPath, ...LOG_DIR_SEGMENTS)
}

/**
 * Read a log file and diagnose it.
 *
 * Reading is capped: a runaway log must not be pulled into memory in full.
 */
export function readLogDiagnosis(
  logPath: string,
  options: { maxBytes?: number } = {},
): LogDiagnosis | undefined {
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
  let text: string
  try {
    const stat = statSync(logPath)
    if (!stat.isFile()) return undefined
    if (stat.size > maxBytes) {
      // Keep the tail: the failure reason lives at the end for long logs, and
      // the head only carries the parameter echo. Only those bytes are read —
      // reading the whole file first would defeat the cap on a runaway log.
      const fd = openSync(logPath, 'r')
      try {
        const buffer = Buffer.allocUnsafe(maxBytes)
        const read = readSync(fd, buffer, 0, maxBytes, stat.size - maxBytes)
        text = buffer.subarray(0, read).toString('utf8')
      } finally {
        closeSync(fd)
      }
    } else {
      text = readFileSync(logPath, 'utf8')
    }
  } catch {
    return undefined
  }
  return diagnose(parseLog(text))
}

/** Last `count` non-empty lines of a log file, used for transport failures. */
export function readLogTail(logPath: string, count = 20): string[] {
  let text: string
  try {
    text = readFileSync(logPath, 'utf8')
  } catch {
    return []
  }
  const lines = text.split(/\r?\n/).filter(line => line.trim())
  return lines.slice(-count).map(line => stripAnsi(line).trim())
}

/**
 * Find the newest builder log in `<project>/temp/builder/log`.
 *
 * `platform` narrows the search to `"<platform>-build-"` prefixed files when at
 * least one such file exists; otherwise the newest log of any name wins, because
 * a custom `taskName` renames the file.
 */
export function findLatestLog(projectPath: string, platform?: string): string | undefined {
  const directory = logDirectoryOf(projectPath)
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch {
    return undefined
  }
  const logs = names.filter(name => name.toLowerCase().endsWith('.log'))
  if (logs.length === 0) return undefined

  const scored = logs.map(name => {
    const full = join(directory, name)
    let mtimeMs = 0
    try {
      mtimeMs = statSync(full).mtimeMs
    } catch {
      mtimeMs = 0
    }
    const matchesPlatform = platform ? name.startsWith(`${platform}-`) : false
    return { full, mtimeMs, matchesPlatform }
  })

  const preferred = scored.filter(entry => entry.matchesPlatform)
  const pool = preferred.length > 0 ? preferred : scored
  pool.sort((left, right) => right.mtimeMs - left.mtimeMs)
  return pool[0]?.full
}
