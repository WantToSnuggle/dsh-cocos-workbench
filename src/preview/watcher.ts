/**
 * Asset-directory watcher for live preview.
 *
 * A single save in Cocos Creator produces a *burst*: on Windows, writing one
 * file emits about six events (`rename` + `change`, plus one for the containing
 * directory). Feeding those straight to a build would start five builds for one
 * keystroke — and the build manager only allows one at a time, so the extras
 * would queue and then run against a tree that already changed again. Everything
 * in this module exists to turn a burst into one build:
 *
 * 1. **Ignore what cannot affect a build.** `.meta` sidecars, dotfiles, and the
 *    `temp/` / `build/` subtrees (which the build itself writes into, so
 *    watching them would make every build trigger the next one).
 * 2. **Drop the directory events the burst is padded with.** `fs.watch` reports
 *    the *containing* directory as changed alongside the file. That event is not
 *    a content change — the children report themselves — and keeping it would
 *    defeat rule 1, because a `.meta`-only write would still deliver its parent
 *    directory. A directory that no longer exists is kept: that is a real
 *    deletion no child will report.
 * 3. **Debounce.** Events are collected for {@link DEFAULT_DEBOUNCE_MS} and
 *    flushed once. The window is capped so a long stream of saves still flushes
 *    instead of waiting for silence that never comes.
 * 4. **Pause during a build.** The integration layer pauses the watcher while a
 *    build runs; events that arrive meanwhile are recorded, and `resume()`
 *    delivers them as one merged batch. That is what makes "edit while building"
 *    end in exactly one follow-up build.
 *
 * The watcher deliberately knows nothing about builds. It calls `onChange` and
 * lets the integration layer decide; that keeps the debounce testable without a
 * Cocos engine and keeps the build policy in one place.
 *
 * @module dsh-cocos-workbench/preview/watcher
 */

import { statSync, watch } from 'node:fs'
import type { FSWatcher } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

/**
 * How long events are collected before one `onChange` is delivered.
 *
 * 400 ms is above the inter-event gap of a single save burst on this machine
 * (the whole burst lands inside ~20 ms) and below the point where a developer
 * notices the rebuild has not started yet.
 */
export const DEFAULT_DEBOUNCE_MS = 400

/**
 * Upper bound on one debounce window, as a multiple of the debounce interval.
 *
 * Without it, a save storm (an editor writing every keystroke, a formatter
 * running on each save) would keep pushing the trailing edge out and no build
 * would ever start. 5 × 400 ms = 2 s of continuous change still flushes.
 */
const MAX_WINDOW_FACTOR = 5

/** First delay before re-opening a watcher that failed, doubled per failure. */
const REOPEN_DELAY_MS = 1_000

/** Cap on the re-open backoff, so a permanently broken path still retries. */
const REOPEN_MAX_DELAY_MS = 30_000

/**
 * Directories whose contents are build output or scratch state, never sources.
 *
 * Matched as any path segment, so watching a project root instead of `assets/`
 * also filters `temp/asset-db` and `build/web-mobile`.
 */
const IGNORED_DIRECTORIES: ReadonlySet<string> = new Set(['temp', 'build'])

/** Raw event type `fs.watch` reports. */
export type WatchEventType = 'rename' | 'change'

/** One path that changed during a debounce window, after deduplication. */
export interface WatchEvent {
  /**
   * Path relative to the watched directory, with `/` separators.
   *
   * Always POSIX-style even on Windows: `fs.watch` reports `scripts\a.ts`, and a
   * consumer that later joins it into a URL or a log line should not have to
   * care which host produced it.
   */
  path: string
  /** Absolute path on disk, resolved against the watched directory. */
  absolutePath: string
  /** Every raw event type seen for this path inside the window, sorted. */
  types: WatchEventType[]
  /**
   * Whether the path still exists when the window flushed.
   *
   * `false` means it was deleted or renamed away. `fs.watch` cannot tell create
   * from delete — both arrive as `rename` — so this is the honest answer: the
   * consumer learns "it is gone" rather than a guessed verb.
   */
  exists: boolean
  /** Whether the path is a directory at flush time. */
  isDirectory: boolean
}

/** What the caller supplies. */
export interface AssetWatcherOptions {
  /** Absolute path to the directory to watch, normally `<project>/assets`. */
  assetsDir: string
  /** Collection window in ms. Defaults to {@link DEFAULT_DEBOUNCE_MS}. */
  debounceMs?: number
  /**
   * Called once per window with the merged, deduplicated, path-sorted events.
   *
   * An exception thrown here is reported through `onError` and swallowed: a
   * misbehaving consumer must not take the watcher (and with it the daemon)
   * down.
   */
  onChange: (events: WatchEvent[]) => void
  /** Receives watcher failures. Without it, failures are silent. */
  onError?: (error: Error) => void
}

/** The handle returned by {@link createAssetWatcher}. */
export interface AssetWatcher {
  /**
   * Stop delivering events until {@link resume}.
   *
   * Events keep being recorded, so the batch survives the pause; the pending
   * timer is dropped so a paused watcher cannot flush behind the caller's back.
   */
  pause(): void
  /** Deliver whatever accumulated during the pause as one immediate batch. */
  resume(): void
  /** Close the watcher and drop everything. Idempotent; no callback fires after. */
  dispose(): void
  /** `true` while a batch is waiting for its window (or for `resume()`). */
  readonly pending: boolean
}

/**
 * Should this relative path be ignored?
 *
 * Exported because the rules are worth testing directly, and because the
 * integration layer may want to apply the same filter to a manual refresh.
 *
 * @param relativePath — path relative to the watched directory, `/` or `\`.
 */
export function shouldIgnoreAssetPath(relativePath: string): boolean {
  if (relativePath === '') return true
  const segments = relativePath.replace(/\\/g, '/').split('/').filter((segment) => segment !== '')
  if (segments.length === 0) return true
  const name = segments[segments.length - 1] ?? ''
  // A dotfile, and anything inside a hidden directory (`.git`, `.vscode`).
  if (name.startsWith('.')) return true
  for (const segment of segments) {
    if (segment.startsWith('.')) return true
    if (IGNORED_DIRECTORIES.has(segment.toLowerCase())) return true
  }
  // The editor writes a sidecar next to every asset; it never carries content.
  return name.toLowerCase().endsWith('.meta')
}

/** Opens a directory watcher. Replaced in tests to simulate platform failures. */
export type WatchOpener = (directory: string, recursive: boolean) => FSWatcher

const defaultWatchOpener: WatchOpener = (directory, recursive) =>
  watch(directory, { recursive, persistent: true })

let watchOpener: WatchOpener = defaultWatchOpener

/**
 * Replace how watchers are opened, for tests.
 *
 * Production callers never need this; it exists so the recovery path can be
 * exercised without a directory that is genuinely unwatchable.
 */
export function setWatchOpener(next?: WatchOpener): void {
  watchOpener = next ?? defaultWatchOpener
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value))
}

/** `fs.watch` refuses `recursive` on some platforms with this code. */
function isRecursiveUnsupported(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM'
    || /recursive/i.test(error.message)
}

class FsAssetWatcher implements AssetWatcher {
  readonly #assetsDir: string
  readonly #debounceMs: number
  readonly #onChange: (events: WatchEvent[]) => void
  readonly #onError: ((error: Error) => void) | undefined

  #watcher: FSWatcher | undefined
  /** Deduplicated paths seen in the current window, with their raw event types. */
  #pending = new Map<string, Set<WatchEventType>>()
  #timer: NodeJS.Timeout | undefined
  /** Start of the current window; 0 when nothing is pending. */
  #windowStart = 0
  #paused = false
  #disposed = false
  #reopenTimer: NodeJS.Timeout | undefined
  #reopenDelay = REOPEN_DELAY_MS
  #recursive = true

  constructor(options: AssetWatcherOptions) {
    this.#assetsDir = resolve(options.assetsDir)
    this.#debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS)
    this.#onChange = options.onChange
    this.#onError = options.onError
    this.#open()
  }

  get pending(): boolean {
    return this.#pending.size > 0
  }

  pause(): void {
    if (this.#disposed) return
    this.#paused = true
    this.#clearTimer()
  }

  resume(): void {
    if (this.#disposed) return
    this.#paused = false
    // Deliver immediately: the caller resumed because it is ready to build, and
    // making it wait another debounce interval would add latency to every build.
    if (this.#pending.size > 0) this.#flush()
  }

  dispose(): void {
    if (this.#disposed) return
    this.#disposed = true
    this.#clearTimer()
    if (this.#reopenTimer !== undefined) {
      clearTimeout(this.#reopenTimer)
      this.#reopenTimer = undefined
    }
    this.#pending.clear()
    this.#windowStart = 0
    this.#closeWatcher()
  }

  #open(): void {
    if (this.#disposed) return
    let watcher: FSWatcher
    try {
      watcher = watchOpener(this.#assetsDir, this.#recursive)
    } catch (error) {
      const failure = asError(error)
      // Some platforms cannot watch recursively. Degrade to the top level and say
      // so out loud — silently missing nested changes is worse than a warning.
      if (this.#recursive && isRecursiveUnsupported(failure)) {
        this.#recursive = false
        this.#report(new Error(
          `fs.watch cannot watch ${this.#assetsDir} recursively on this platform `
          + `(${failure.message}); only the top level is watched from now on.`,
        ))
        this.#open()
        return
      }
      this.#report(failure)
      this.#scheduleReopen()
      return
    }

    this.#watcher = watcher
    watcher.on('error', (error: unknown) => {
      this.#report(asError(error))
      this.#closeWatcher()
      this.#scheduleReopen()
    })
    // `fs.watch` emits 'change' with (eventType, filename); filename is null when
    // the platform cannot attribute the change, which we cannot act on.
    watcher.on('change', (eventType: string, filename: string | null) => {
      this.#handle(eventType === 'rename' ? 'rename' : 'change', filename)
    })
    this.#reopenDelay = REOPEN_DELAY_MS
  }

  #scheduleReopen(): void {
    if (this.#disposed || this.#reopenTimer !== undefined) return
    const delay = this.#reopenDelay
    this.#reopenDelay = Math.min(this.#reopenDelay * 2, REOPEN_MAX_DELAY_MS)
    this.#reopenTimer = setTimeout(() => {
      this.#reopenTimer = undefined
      this.#open()
    }, delay)
  }

  #closeWatcher(): void {
    const watcher = this.#watcher
    this.#watcher = undefined
    if (watcher === undefined) return
    try {
      watcher.close()
    } catch {
      // Closing an already-dead watcher is not an error worth reporting.
    }
  }

  #handle(type: WatchEventType, filename: string | null): void {
    if (this.#disposed) return
    if (filename === null || filename === '') return
    const relativePath = this.#relativeOf(filename)
    if (relativePath === undefined) return
    if (shouldIgnoreAssetPath(relativePath)) return

    const seen = this.#pending.get(relativePath)
    if (seen === undefined) this.#pending.set(relativePath, new Set([type]))
    else seen.add(type)

    // While paused the batch is only recorded; `resume()` delivers it.
    if (this.#paused) return
    this.#schedule()
  }

  /** Normalise an `fs.watch` filename to a POSIX path inside the watched root. */
  #relativeOf(filename: string): string | undefined {
    const absolute = isAbsolute(filename) ? filename : resolve(this.#assetsDir, filename)
    const rel = relative(this.#assetsDir, absolute)
    if (rel === '') return undefined
    if (isAbsolute(rel)) return undefined
    if (rel === '..' || rel.startsWith('..\\') || rel.startsWith('../')) return undefined
    return rel.replace(/\\/g, '/')
  }

  #schedule(): void {
    if (this.#disposed || this.#paused) return
    const now = Date.now()
    if (this.#windowStart === 0) this.#windowStart = now
    const deadline = Math.min(
      now + this.#debounceMs,
      this.#windowStart + this.#debounceMs * MAX_WINDOW_FACTOR,
    )
    const delay = Math.max(0, deadline - now)
    this.#clearTimer()
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.#flush()
    }, delay)
  }

  #clearTimer(): void {
    if (this.#timer === undefined) return
    clearTimeout(this.#timer)
    this.#timer = undefined
  }

  #flush(): void {
    this.#clearTimer()
    if (this.#disposed) return
    if (this.#pending.size === 0) return

    const snapshot = this.#pending
    this.#pending = new Map()
    this.#windowStart = 0

    const events: WatchEvent[] = []
    for (const [path, types] of snapshot) {
      const absolutePath = join(this.#assetsDir, ...path.split('/'))
      let exists = false
      let isDirectory = false
      try {
        const stats = statSync(absolutePath)
        exists = true
        isDirectory = stats.isDirectory()
      } catch {
        // Gone between the event and the flush — that is the `exists: false` case.
        exists = false
      }
      // A directory that still exists carries no content change of its own: its
      // children report themselves. Windows emits one of these for every burst
      // (`fs.watch` reports the containing directory as `change`), and keeping it
      // would make a `.meta`-only write look like a real change, because the
      // sidecar is filtered but its parent directory event is not. A directory
      // that is *gone* is kept: that is a real deletion and no child will report
      // it.
      if (exists && isDirectory) continue
      events.push({ path, absolutePath, types: [...types].sort(), exists, isDirectory })
    }
    if (events.length === 0) return
    events.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))

    try {
      this.#onChange(events)
    } catch (error) {
      this.#report(asError(error))
    }
  }

  #report(error: Error): void {
    const onError = this.#onError
    if (onError === undefined) return
    try {
      onError(error)
    } catch {
      // An error handler that throws must not take the watcher down either.
    }
  }
}

/**
 * Watch an asset directory and deliver merged change batches.
 *
 * Never throws: an unwatchable directory (missing, permissions) is reported
 * through `onError` and retried with backoff, because the assets directory of a
 * freshly scaffolded project may not exist yet when the preview starts.
 */
export function createAssetWatcher(options: AssetWatcherOptions): AssetWatcher {
  return new FsAssetWatcher(options)
}
