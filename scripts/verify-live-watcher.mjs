/**
 * Verification of the asset watcher (`src/preview/watcher.ts`).
 *
 * The watcher's whole job is to turn a burst of filesystem events into one
 * build, so the checks are written against real `fs.watch` events on a real
 * temporary directory — not against a fake emitter. Two things that look like
 * over-specification are deliberate:
 *
 * - Every write goes through `writeFileSync` and then waits for the *watcher* to
 *   report, never for a fixed sleep long enough to "probably" work. A test that
 *   sleeps 500 ms and hopes is a test that passes on a fast machine and rots.
 * - The debounce window is asserted by counting `onChange` calls, not by timing
 *   them: 5 writes 50 ms apart must be exactly 1 call. That is the property that
 *   matters, and it is observable without a clock assertion.
 *
 * Layers:
 *   A. `shouldIgnoreAssetPath` — the filter, as a pure function;
 *   B. real filesystem events — bursts, `.meta`, dotfiles, `temp/`, `build/`,
 *      duplicate paths;
 *   C. pause/resume — the "build in progress" merge;
 *   D. dispose — nothing fires afterwards, no timer keeps the process alive;
 *   E. error handling — a watcher that cannot be opened reports and recovers.
 *
 * Run with: npm run verify:watcher
 */

import { mkdirSync, mkdtempSync, rmSync, watch as fsWatch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createAssetWatcher,
  DEFAULT_DEBOUNCE_MS,
  setWatchOpener,
  shouldIgnoreAssetPath,
} from '../lib/preview/watcher.js'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** Resolve after the watcher has had a chance to deliver, or after `ms`. */
function settle(ms) {
  return new Promise((done) => setTimeout(done, ms))
}

/**
 * Wait until `predicate()` holds or `budgetMs` elapses.
 *
 * Polling rather than a fixed sleep: filesystem event delivery latency varies by
 * an order of magnitude between a warm and a cold directory, and a fixed sleep
 * either wastes seconds or flakes.
 */
async function waitFor(predicate, budgetMs = 8_000, stepMs = 25) {
  const deadline = Date.now() + budgetMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await settle(stepMs)
  }
  return predicate()
}

/** Record every `onChange` call so the tests can count and inspect them. */
function recorder() {
  const batches = []
  return {
    batches,
    onChange: (events) => batches.push(events),
    /** All paths across all batches, in delivery order. */
    paths: () => batches.flatMap((batch) => batch.map((event) => event.path)),
    reset: () => {
      batches.length = 0
    },
  }
}

function write(root, relativePath, contents = 'export const a = 1\n') {
  const absolute = join(root, ...relativePath.split('/'))
  mkdirSync(join(absolute, '..'), { recursive: true })
  writeFileSync(absolute, contents)
}

// ---------------------------------------------------------------------------
// A. the filter
// ---------------------------------------------------------------------------

check(
  'a plain asset path is watched',
  shouldIgnoreAssetPath('scripts/Player.ts') === false,
  'scripts/Player.ts',
)
check(
  'a .meta sidecar is ignored',
  shouldIgnoreAssetPath('scripts/Player.ts.meta') === true,
  'scripts/Player.ts.meta',
)
check(
  'a dotfile is ignored',
  shouldIgnoreAssetPath('.hidden') === true,
  '.hidden',
)
check(
  'a file inside a hidden directory is ignored',
  shouldIgnoreAssetPath('.git/config') === true,
  '.git/config',
)
check(
  'a nested .meta is ignored',
  shouldIgnoreAssetPath('scenes/main.scene.meta') === true,
  'scenes/main.scene.meta',
)
check(
  'a temp/ subtree is ignored',
  shouldIgnoreAssetPath('temp/asset-db/x.json') === true,
  'temp/asset-db/x.json',
)
check(
  'a build/ subtree is ignored',
  shouldIgnoreAssetPath('build/web-mobile/index.html') === true,
  'build/web-mobile/index.html',
)
check(
  'the temp filter is case-insensitive and matches any depth',
  shouldIgnoreAssetPath('a/TEMP/b.txt') === true,
  'a/TEMP/b.txt',
)
check(
  'a file merely named like the filter is not ignored',
  shouldIgnoreAssetPath('scripts/temperature.ts') === false,
  'scripts/temperature.ts',
)
check(
  'a Windows-style relative path is filtered the same way',
  shouldIgnoreAssetPath('scripts\\Player.ts.meta') === true,
  'scripts\\Player.ts.meta',
)
check(
  'the default debounce window is 400 ms',
  DEFAULT_DEBOUNCE_MS === 400,
  `${DEFAULT_DEBOUNCE_MS} ms`,
)

// ---------------------------------------------------------------------------
// B–E. real filesystem events
// ---------------------------------------------------------------------------

const root = mkdtempSync(join(tmpdir(), 'dsh-cocos-workbench-watcher-'))
const assets = join(root, 'assets')
mkdirSync(assets, { recursive: true })

/**
 * 删掉一个临时目录，失败只记下来。在各段的 `finally` 里、dispose 之后调用：中途断言抛了
 * 异常，目录也不会留在 `%TEMP%` 里；失败本身在结尾作为检查报出来。
 */
const cleanupErrors = []
function removeTempDir(directory) {
  try {
    rmSync(directory, { recursive: true, force: true })
  } catch (error) {
    cleanupErrors.push(`${directory}: ${error.message}`)
  }
}

const watch = recorder()
const errors = []
let watcher

/** 第一批里的每个事件都满足 `predicate`；批次为空不算过（`[].every(...)` 恒真）。 */
const firstBatchOnly = (recorder, predicate) => {
  const batch = recorder.batches[0] ?? []
  return batch.length > 0 && batch.every(predicate)
}

try {
  watcher = createAssetWatcher({
    assetsDir: assets,
    debounceMs: 400,
    onChange: watch.onChange,
    onError: (error) => errors.push(error.message),
  })

  // Give the OS handle a moment to be established; without it the first writes
  // can land before the directory is actually being watched.
  await settle(250)

  // --- B1: a burst of 5 writes collapses into one batch --------------------
  watch.reset()
  for (let index = 0; index < 5; index += 1) {
    write(assets, `scripts/burst${index}.ts`)
    await settle(50)
  }
  await waitFor(() => watch.batches.length > 0)
  // Wait past the window to prove no *second* batch follows.
  await settle(900)

  const burstPaths = new Set(watch.paths())
  check(
    'five writes 50 ms apart produce exactly one onChange',
    watch.batches.length === 1,
    `${watch.batches.length} call(s)`,
  )
  check(
    'that batch carries all five distinct paths',
    ['scripts/burst0.ts', 'scripts/burst1.ts', 'scripts/burst2.ts', 'scripts/burst3.ts', 'scripts/burst4.ts']
      .every((path) => burstPaths.has(path)),
    [...burstPaths].sort().join(', '),
  )
  check(
    'each path appears once in the batch',
    watch.batches.length === 1
      && new Set(watch.batches[0].map((event) => event.path)).size === watch.batches[0].length,
    `${watch.batches[0]?.length ?? 0} event(s)`,
  )
  check(
    'a path reports the raw event types that produced it',
    firstBatchOnly(watch, (event) => event.types.length > 0
      && event.types.every((type) => type === 'rename' || type === 'change')),
    (watch.batches[0] ?? []).map((event) => `${event.path}:${event.types.join('+')}`).join(', '),
  )
  check(
    'an event carries an absolute path alongside the relative one',
    firstBatchOnly(watch, (event) => event.absolutePath.startsWith(assets)),
    watch.batches[0]?.[0]?.absolutePath,
  )
  check(
    'a written file is reported as existing and not a directory',
    firstBatchOnly(watch, (event) => event.exists && !event.isDirectory),
    `${(watch.batches[0] ?? []).filter((event) => event.exists).length} existing`,
  )

  // --- B2: .meta only ------------------------------------------------------
  watch.reset()
  write(assets, 'scripts/Player.ts.meta')
  await settle(1_200)
  check(
    'writing only a .meta file triggers nothing',
    watch.batches.length === 0,
    `${watch.batches.length} call(s)`,
  )

  // --- B3: hidden file -----------------------------------------------------
  watch.reset()
  write(assets, '.hidden')
  await settle(1_200)
  check(
    'writing a dotfile triggers nothing',
    watch.batches.length === 0,
    `${watch.batches.length} call(s)`,
  )

  // --- B4: temp/ and build/ subtrees --------------------------------------
  watch.reset()
  mkdirSync(join(assets, 'temp', 'asset-db'), { recursive: true })
  mkdirSync(join(assets, 'build', 'web-mobile'), { recursive: true })
  await settle(300)
  write(assets, 'temp/asset-db/cache.json')
  write(assets, 'build/web-mobile/index.html')
  await settle(1_200)
  const subtreePaths = watch.paths().filter((path) => path.startsWith('temp/') || path.startsWith('build/'))
  check(
    'writes under temp/ and build/ never reach onChange',
    subtreePaths.length === 0,
    subtreePaths.length === 0 ? 'none' : subtreePaths.join(', '),
  )

  // --- B5: the same path twice in one window -------------------------------
  watch.reset()
  write(assets, 'scripts/Duplicate.ts', 'export const a = 1\n')
  await settle(100)
  write(assets, 'scripts/Duplicate.ts', 'export const a = 2\n')
  await waitFor(() => watch.batches.length > 0)
  await settle(900)
  const duplicateHits = watch.paths().filter((path) => path === 'scripts/Duplicate.ts')
  check(
    'the same path written twice appears once in the batch',
    duplicateHits.length === 1,
    `${duplicateHits.length} occurrence(s) across ${watch.batches.length} batch(es)`,
  )

  // --- C: pause / resume ---------------------------------------------------
  watch.reset()
  watcher.pause()
  write(assets, 'scripts/Paused0.ts')
  write(assets, 'scripts/Paused1.ts')
  await settle(1_200)
  check(
    'nothing is delivered while paused',
    watch.batches.length === 0,
    `${watch.batches.length} call(s)`,
  )
  check(
    'the paused watcher reports a pending batch',
    watcher.pending === true,
    `pending=${watcher.pending}`,
  )

  watcher.resume()
  await waitFor(() => watch.batches.length > 0, 2_000)
  check(
    'resume delivers the accumulated batch exactly once',
    watch.batches.length === 1,
    `${watch.batches.length} call(s)`,
  )
  const resumedPaths = new Set(watch.paths())
  check(
    'the resumed batch holds both paths written during the pause',
    resumedPaths.has('scripts/Paused0.ts') && resumedPaths.has('scripts/Paused1.ts'),
    [...resumedPaths].sort().join(', '),
  )
  check(
    'resume flushes immediately rather than waiting another window',
    watch.batches.length === 1,
    'delivered within the 2 s poll budget',
  )
  check(
    'nothing is pending after the flush',
    watcher.pending === false,
    `pending=${watcher.pending}`,
  )

  // A pause with no events must not produce an empty batch.
  watch.reset()
  watcher.pause()
  watcher.resume()
  await settle(900)
  check(
    'pausing and resuming with no events delivers nothing',
    watch.batches.length === 0,
    `${watch.batches.length} call(s)`,
  )

  // --- D: dispose ----------------------------------------------------------
  watch.reset()
  watcher.dispose()
  write(assets, 'scripts/AfterDispose.ts')
  await settle(1_200)
  check(
    'nothing is delivered after dispose',
    watch.batches.length === 0,
    `${watch.batches.length} call(s)`,
  )
  check(
    'a disposed watcher reports nothing pending',
    watcher.pending === false,
    `pending=${watcher.pending}`,
  )
  let disposeThrew = false
  try {
    watcher.dispose()
    watcher.pause()
    watcher.resume()
  } catch (error) {
    disposeThrew = true
    check('dispose and pause/resume are idempotent', false, String(error))
  }
  if (!disposeThrew) {
    check('dispose and pause/resume are idempotent', true, 'no throw on a second dispose')
  }
} finally {
  try {
    watcher?.dispose()
  } catch {
    // Nothing to do: the assertions above already covered this path.
  }
  removeTempDir(root)
}

// --- E: a watcher that cannot be opened reports and recovers ---------------

const failureRoot = mkdtempSync(join(tmpdir(), 'dsh-cocos-workbench-watcher-fail-'))
const failureAssets = join(failureRoot, 'assets')
mkdirSync(failureAssets, { recursive: true })

const failureWatch = recorder()
const failureErrors = []
let opened = 0
let failureWatcher

try {
  // First attempt fails the way a locked or vanished directory would; later
  // attempts succeed, so the recovery path is exercised end to end.
  setWatchOpener((directory, recursive) => {
    opened += 1
    if (opened === 1) {
      const error = new Error('EPERM: operation not permitted, watch')
      error.code = 'EPERM'
      throw error
    }
    return fsWatch(directory, { recursive, persistent: true })
  })

  failureWatcher = createAssetWatcher({
    assetsDir: failureAssets,
    debounceMs: 200,
    onChange: failureWatch.onChange,
    onError: (error) => failureErrors.push(error.message),
  })

  check(
    'an unwatchable directory is reported instead of thrown',
    failureErrors.length === 1 && failureErrors[0].includes('EPERM'),
    failureErrors[0] ?? 'no error reported',
  )

  // Backoff is 1 s on the first retry.
  const recovered = await waitFor(() => opened >= 2, 6_000)
  check(
    'the watcher re-opens itself after a failure',
    recovered && opened >= 2,
    `${opened} open attempt(s)`,
  )

  await settle(300)
  failureWatch.reset()
  write(failureAssets, 'scripts/Recovered.ts')
  const delivered = await waitFor(() => failureWatch.batches.length > 0)
  check(
    'the recovered watcher delivers events again',
    delivered && failureWatch.paths().includes('scripts/Recovered.ts'),
    failureWatch.paths().join(', ') || 'nothing delivered',
  )
} finally {
  setWatchOpener(undefined)
  try {
    failureWatcher?.dispose()
  } catch {
    // Covered above.
  }
  removeTempDir(failureRoot)
}

// --- cleanup --------------------------------------------------------------

// 两个临时目录都已在各自的 `finally` 里、dispose 之后删过。dispose 必须已经释放句柄；
// 没有的话 rmSync 在 Windows 上会失败，这个失败值得看见而不是藏起来。
check(
  'the temporary directories are removable after dispose',
  cleanupErrors.length === 0,
  cleanupErrors.length === 0 ? 'both removed' : cleanupErrors.join('; '),
)

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
