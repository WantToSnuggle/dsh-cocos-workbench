/**
 * Verification for the install-root drive switch in dsh-cocos-workbench.
 *
 * The bug this guards: the preferred install root used to be spelled
 * `D:/DSH-Data/cocos` no matter what, so on a machine whose preferred drive does
 * not exist the path could never be created and the agent's `mkdir` failed. The
 * fix makes the drive a *question* — `pickInstallDrive(hasDriveRoot)` in
 * `src/env/install-root.ts` — and answers it by testing `D:/` first and then the
 * roots of `OTHER_DRIVES` in order, so the returned path always sits on a drive
 * that is actually there.
 *
 * ## Why most of this file injects instead of observing
 *
 * The machine this suite runs on **has** `D:/`, so `preferredPath()` will pick
 * the preferred drive here no matter how broken the switch is, and a test that
 * only observed the real host would pass on a hardcoded `'D'`. Deleting the real
 * drive is not an option (it holds the OS), so the two moving parts are
 * substituted instead:
 *
 *   - `pickInstallDrive` takes its probe as a parameter, which is the seam the
 *     production code grew for exactly this reason. Group A drives it with
 *     hand-written maps of "which drive roots exist", including the order and the
 *     number of calls.
 *   - `preferredPath`/`resolveInstallRoot` call the real `stat`, so group C
 *     replaces `fs.statSync` with a fully virtual directory tree
 *     (`withFakeDrives`) and lets the *real* production functions run against a
 *     machine that has no `D:/`. Nothing in `lib/env/install-root.js` is stubbed
 *     or re-implemented; only the filesystem it observes changes.
 *
 * ## Negative control (run it by hand when touching the fix)
 *
 * Make `preferredPath()` return the preferred drive unconditionally — e.g.
 * `const drive = PREFERRED_DRIVE` in place of `pickInstallDrive(driveRootExists)`
 * — rebuild, and re-run this script. It must go red: group C.1/C.2 assert that a
 * host with no `D:/` reports `C:\DSH-Data\cocos` with `enumerated: true`, which a
 * hardcoded drive cannot satisfy. Group D keeps a permanent, in-suite version of
 * that control so the suite cannot silently become self-confirming.
 *
 * Run with: node scripts/verify-install-root.mjs
 */
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  describeInstallRoot,
  installRootPath,
  OTHER_DRIVES,
  PREFERRED_DRIVE,
  pickInstallDrive,
  resetInstallRootCache,
  resolveInstallRoot,
} from '../lib/env/install-root.js'

/**
 * The real `statSync`, captured before anything patches it.
 *
 * `syncBuiltinESMExports()` rewrites the named ESM exports of `node:fs` from the
 * patched CJS object, so a live binding would follow the fake into the very
 * assertions that are supposed to describe the real host. A snapshot taken at
 * module load stays real.
 */
const REAL_STAT_SYNC = statSync

const checks = []
function check(label, ok, detail, bucket) {
  const into = bucket === undefined ? checks : bucket
  into.push({ label, ok: ok === true, detail })
  if (bucket === undefined) console.log(`${ok === true ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

const skips = []
function skip(label, reason) {
  skips.push({ label, reason })
  console.log(`SKIP  ${label} — ${reason}`)
}

const normalizePath = (value) => String(value).replace(/\\/gu, '/').replace(/\/+$/u, '').toLowerCase()
const samePath = (left, right) => normalizePath(left) === normalizePath(right)
const letterOf = (value) => {
  const match = /^([A-Za-z]):/u.exec(String(value))
  return match === null ? null : match[1].toUpperCase()
}
const isRealDirectory = (path) => {
  try {
    return REAL_STAT_SYNC(path).isDirectory()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// A. The pure rule, driven by injected probes.
// ---------------------------------------------------------------------------

{
  console.log('\nA. pickInstallDrive: which drive root answers, and in what order')
  const only = (...letters) => (letter) => letters.includes(letter)

  check('A.1 the preferred drive wins whenever its root exists',
    pickInstallDrive(only(PREFERRED_DRIVE)) === PREFERRED_DRIVE,
    `D-present -> ${pickInstallDrive(only(PREFERRED_DRIVE))}`)

  check('A.2 with no preferred drive root the answer moves to the first other drive',
    pickInstallDrive(only('C')) === 'C',
    `only C present -> ${pickInstallDrive(only('C'))}`)

  check('A.3 two candidate drives resolve to the earlier one in OTHER_DRIVES order',
    pickInstallDrive(only('C', 'E')) === 'C',
    `C and E present -> ${pickInstallDrive(only('C', 'E'))}`)

  check('A.4 a missing earlier drive is skipped, not guessed',
    pickInstallDrive(only('E')) === 'E',
    `only E present -> ${pickInstallDrive(only('E'))}`)

  check('A.5 with no drive root at all the preferred drive is kept (the pre-fix path)',
    pickInstallDrive(() => false) === PREFERRED_DRIVE,
    `nothing present -> ${pickInstallDrive(() => false)}`)

  const calls = []
  const picked = pickInstallDrive((letter) => { calls.push(letter); return letter === 'H' })
  const expectedOrder = [PREFERRED_DRIVE, ...OTHER_DRIVES.slice(0, OTHER_DRIVES.indexOf('H') + 1)]
  check('A.6 the preferred drive is asked first and only once',
    calls[0] === PREFERRED_DRIVE && calls.filter((letter) => letter === PREFERRED_DRIVE).length === 1,
    `calls=${calls.join(',')}`)
  check('A.7 probing stops at the first hit and follows OTHER_DRIVES order',
    picked === 'H' && JSON.stringify(calls) === JSON.stringify(expectedOrder),
    `calls=${calls.join(',')} expected=${expectedOrder.join(',')}`)

  const shortCalls = []
  pickInstallDrive((letter) => { shortCalls.push(letter); return true })
  check('A.8 a present preferred drive short-circuits: nothing else is probed',
    shortCalls.length === 1 && shortCalls[0] === PREFERRED_DRIVE,
    `calls=${shortCalls.join(',')}`)

  check('A.9 the candidate list excludes the preferred drive and the floppy letters',
    PREFERRED_DRIVE === 'D'
    && !OTHER_DRIVES.includes(PREFERRED_DRIVE)
    && !OTHER_DRIVES.includes('A')
    && !OTHER_DRIVES.includes('B')
    && OTHER_DRIVES.length === 23,
    `preferred=${PREFERRED_DRIVE} candidates=${OTHER_DRIVES.length}`)

  const lastCalls = []
  const last = pickInstallDrive((letter) => { lastCalls.push(letter); return letter === 'Z' })
  check('A.10 the walk reaches the last candidate when that is the only drive left',
    last === 'Z' && lastCalls[lastCalls.length - 1] === 'Z' && lastCalls.length === OTHER_DRIVES.length + 1,
    `picked=${last} calls=${lastCalls.length}`)
}

// ---------------------------------------------------------------------------
// B. The real host: nothing about the normal answer may move.
// ---------------------------------------------------------------------------

{
  console.log('\nB. the real host: the preferred answer is unchanged')
  const savedDataRoot = process.env.DSH_DATA_ROOT
  delete process.env.DSH_DATA_ROOT
  resetInstallRootCache()
  try {
    const described = describeInstallRoot()
    const preferredDExists = isRealDirectory(`${PREFERRED_DRIVE}:/`)

    if (process.platform !== 'win32') {
      skip('B.1 the drive switch is Windows-only', `platform=${process.platform}`)
    } else if (preferredDExists) {
      check('B.1 with the preferred drive root present the path stays on it and nothing is enumerated',
        described.drive === PREFERRED_DRIVE
        && described.enumerated === false
        && described.scope === 'drive'
        && samePath(described.path, `${PREFERRED_DRIVE}:/DSH-Data/cocos`),
        JSON.stringify(described))
    } else {
      // The other arm of the same rule: this host has no D:/, so the answer must be
      // the first existing other drive and must say so.
      const expected = OTHER_DRIVES.find((letter) => isRealDirectory(`${letter}:/`)) ?? PREFERRED_DRIVE
      check('B.1 with no preferred drive root the path names the first existing drive instead',
        described.drive === expected
        && described.enumerated === (expected !== PREFERRED_DRIVE)
        && samePath(described.path, `${expected}:/DSH-Data/cocos`),
        JSON.stringify(described))
    }

    check('B.2 installRootPath() is exactly the path describeInstallRoot() reports',
      installRootPath() === described.path,
      `${installRootPath()} vs ${described.path}`)

    check('B.3 exists is a real stat of that path, not a constant',
      described.exists === isRealDirectory(described.path),
      `exists=${described.exists} stat=${isRealDirectory(described.path)}`)

    check('B.4 drive is read back off the path it describes',
      described.drive === letterOf(described.path),
      `drive=${described.drive} path=${described.path}`)

    const scratch = mkdtempSync(join(tmpdir(), 'dsh-cocos-install-root-'))
    try {
      // Naming the root through the environment must take the cheap branch: the
      // env scope never tests a drive root, because the answer cannot move.
      process.env.DSH_DATA_ROOT = join(scratch, 'no-layout')
      resetInstallRootCache()

      const insideEnvCalls = []
      fs.statSync = (target, ...rest) => {
        insideEnvCalls.push(String(target))
        return REAL_STAT_SYNC(target, ...rest)
      }
      syncBuiltinESMExports()
      let envRoot
      try {
        envRoot = describeInstallRoot()
      } finally {
        fs.statSync = REAL_STAT_SYNC
        syncBuiltinESMExports()
      }
      const driveRootProbes = insideEnvCalls.filter((target) => /^[A-Za-z]:[\\/]?$/u.test(target))

      check('B.5 an env-named root takes the env scope and never enumerates drives',
        envRoot.scope === 'env'
        && envRoot.enumerated === false
        && samePath(envRoot.path, join(scratch, 'no-layout', 'DSH-Data', 'cocos')),
        JSON.stringify(envRoot))
      check('B.6 that branch does not even stat a drive root',
        insideEnvCalls.length > 0 && driveRootProbes.length === 0,
        `stats=${insideEnvCalls.length} driveRoots=${driveRootProbes.join(',') || 'none'}`)

      const layout = join(scratch, 'layout')
      mkdirSync(join(layout, 'cocos-cli-main'), { recursive: true })
      process.env.DSH_DATA_ROOT = layout
      resetInstallRootCache()
      const layoutRoot = describeInstallRoot()
      check('B.7 an env root that already holds the CLI wins over the documented shape',
        layoutRoot.scope === 'env' && samePath(layoutRoot.path, layout),
        JSON.stringify(layoutRoot))
    } finally {
      // 这一段故意在「没有 DSH_DATA_ROOT」的前提下跑（见本节开头），收尾只回到那个前提，真正的
      // 还原本节最外层的 finally 做。以前这里直接还原成进脚本时的值：在 DSH 的 shell 里跑时
      // 环境里带着这个变量，B.8 就在带着变量的状态下读，和上面删掉变量时算的 `described` 对不上。
      delete process.env.DSH_DATA_ROOT
      resetInstallRootCache()
      rmSync(scratch, { recursive: true, force: true })
    }

    check('B.8 dropping DSH_DATA_ROOT puts the answer back on the preferred path',
      samePath(describeInstallRoot().path, described.path),
      `${describeInstallRoot().path} vs ${described.path}`)
  } finally {
    if (savedDataRoot === undefined) delete process.env.DSH_DATA_ROOT
    else process.env.DSH_DATA_ROOT = savedDataRoot
    resetInstallRootCache()
  }
}

// ---------------------------------------------------------------------------
// C. The real functions against a machine that has no D:.
// ---------------------------------------------------------------------------

/** A virtual directory entry: `isDirectory()` is all the probes call. */
const VIRTUAL_DIR = { isDirectory: () => true, isFile: () => false }

/**
 * Run `run()` with `fs.statSync` answering from a virtual tree.
 *
 * Only the listed paths exist, and they are the only paths that exist: nothing
 * falls through to the real filesystem. That is deliberate — `C:/` is real here,
 * so a fallback would let a broken expectation borrow the host's answer.
 *
 * @param entries — paths that must read as existing directories.
 * @param run — synchronous body; the fake is removed again in `finally`.
 */
function withFakeDrives(entries, run) {
  const present = new Set(entries.map(normalizePath))
  const fake = (target) => {
    if (present.has(normalizePath(target))) return VIRTUAL_DIR
    const error = new Error(`ENOENT: no such file or directory, stat '${String(target)}'`)
    error.code = 'ENOENT'
    throw error
  }
  fs.statSync = fake
  syncBuiltinESMExports()
  try {
    return run()
  } finally {
    fs.statSync = REAL_STAT_SYNC
    syncBuiltinESMExports()
  }
}

{
  console.log('\nC. the same functions on a host without the preferred drive')
  const savedDataRoot = process.env.DSH_DATA_ROOT
  delete process.env.DSH_DATA_ROOT
  resetInstallRootCache()
  const observed = []
  try {
    // C.1/C.2: no D:/, C:/ present, and no install on any drive yet.
    const switched = withFakeDrives([`C:/`], () => {
      resetInstallRootCache()
      return { described: describeInstallRoot(), path: installRootPath(), resolved: resolveInstallRoot() }
    })
    observed.push(switched.described, switched.resolved)

    check('C.1 the path moves to the first drive that exists and is marked enumerated',
      switched.described.drive === 'C'
      && switched.described.enumerated === true
      && switched.described.scope === 'drive'
      && samePath(switched.described.path, 'C:/DSH-Data/cocos'),
      JSON.stringify(switched.described))
    check('C.2 the path-only accessor agrees with the described one',
      samePath(switched.path, switched.described.path),
      `${switched.path} vs ${switched.described.path}`)
    check('C.3 the switched directory is reported missing, so the agent knows to create it',
      switched.described.exists === false,
      JSON.stringify(switched.described))

    // C.4/C.5: the switch picks a drive to create on; the resolver separately
    // looks for an install that already exists somewhere else. Both matter, and
    // they can disagree — which is the reason `enumerated` cannot mean "moved".
    const foundElsewhere = withFakeDrives(['C:/', 'E:/', 'E:/DSH-Data/cocos'], () => {
      resetInstallRootCache()
      return { described: describeInstallRoot(), resolved: resolveInstallRoot() }
    })
    observed.push(foundElsewhere.described, foundElsewhere.resolved)

    check('C.4 the preferred path is the drive to create on, not a drive with an existing root',
      foundElsewhere.described.drive === 'C'
      && samePath(foundElsewhere.described.path, 'C:/DSH-Data/cocos'),
      JSON.stringify(foundElsewhere.described))
    check('C.5 the resolver still finds an install root that already exists on another drive',
      foundElsewhere.resolved.exists === true
      && foundElsewhere.resolved.drive === 'E'
      && samePath(foundElsewhere.resolved.path, 'E:/DSH-Data/cocos')
      && foundElsewhere.resolved.enumerated === true,
      JSON.stringify(foundElsewhere.resolved))

    // C.6: every drive root is gone. The preferred path is kept (a path has to be
    // named), but the resolver says the drives were consulted — that is the
    // `all-miss` branch the client words separately from "the drive moved".
    const allMissing = withFakeDrives([], () => {
      resetInstallRootCache()
      return { described: describeInstallRoot(), resolved: resolveInstallRoot() }
    })
    observed.push(allMissing.described, allMissing.resolved)

    check('C.6 with no drive root at all the preferred path is kept, unmarked',
      allMissing.described.drive === PREFERRED_DRIVE
      && allMissing.described.enumerated === false
      && samePath(allMissing.described.path, `${PREFERRED_DRIVE}:/DSH-Data/cocos`),
      JSON.stringify(allMissing.described))
    check('C.7 the resolver still reports that the drives were consulted in that case',
      allMissing.resolved.enumerated === true
      && allMissing.resolved.exists === false
      && allMissing.resolved.drive === PREFERRED_DRIVE,
      JSON.stringify(allMissing.resolved))

    // C.8: the untouched control — a host with the preferred drive behaves like
    // the old code, which is what keeps this a fix rather than a behaviour change.
    const untouched = withFakeDrives([`${PREFERRED_DRIVE}:/`], () => {
      resetInstallRootCache()
      return { described: describeInstallRoot(), resolved: resolveInstallRoot() }
    })
    observed.push(untouched.described, untouched.resolved)

    check('C.8 with the preferred drive present nothing switches and nothing is enumerated',
      untouched.described.drive === PREFERRED_DRIVE
      && untouched.described.enumerated === false
      && samePath(untouched.described.path, `${PREFERRED_DRIVE}:/DSH-Data/cocos`)
      && untouched.resolved.enumerated === true,
      `${JSON.stringify(untouched.described)} / ${JSON.stringify(untouched.resolved)}`)

    check('C.9 every answer keeps drive and path in agreement',
      observed.every((entry) => entry.drive === letterOf(entry.path)),
      observed.map((entry) => `${entry.drive}:${entry.path}`).join(' | '))

    check('C.10 the memoized resolver answer is the same object on a second call',
      withFakeDrives([`C:/`], () => {
        resetInstallRootCache()
        const first = resolveInstallRoot()
        return first === resolveInstallRoot()
      }),
      'resolveInstallRoot() identity')
  } finally {
    if (savedDataRoot === undefined) delete process.env.DSH_DATA_ROOT
    else process.env.DSH_DATA_ROOT = savedDataRoot
    resetInstallRootCache()
  }
}

// ---------------------------------------------------------------------------
// D. Negative controls: the assertions above must be able to fail.
// ---------------------------------------------------------------------------

{
  console.log('\nD. negative controls')
  const bucket = []
  check('D.1 the collector records a false predicate as a failure', 1 === 2, 'sandboxed', bucket)
  check('D.1b the collector would have recorded a true predicate as a pass', 1 === 1, 'sandboxed', bucket)
  check('D.1 the same assertion that passed above fails when its predicate is false',
    bucket.length === 2 && bucket[0].ok === false && bucket[1].ok === true,
    bucket.map((entry) => `${entry.ok}`).join(','))

  // The pre-fix shape, restated inside the suite: a probe that always says "the
  // preferred drive is here" pins the answer to D no matter what else exists. If
  // `preferredPath()` ever goes back to that, group C cannot hold.
  const pinnedCalls = []
  const pinned = pickInstallDrive((letter) => { pinnedCalls.push(letter); return true })
  check('D.2 a probe pinned to the preferred drive can only ever answer D',
    pinned === PREFERRED_DRIVE && pinnedCalls.length === 1,
    `picked=${pinned} calls=${pinnedCalls.join(',')}`)

  const savedDataRoot = process.env.DSH_DATA_ROOT
  delete process.env.DSH_DATA_ROOT
  // D.5 要在同一个前提下读（没有 DSH_DATA_ROOT）：在 DSH 的 shell 里跑时环境带着这个变量，
  // 还原之后再读得到的是 env 分支，`scope !== 'env'` 就误红。
  let restored
  try {
    const withoutPreferred = withFakeDrives([`C:/`], () => {
      resetInstallRootCache()
      return describeInstallRoot()
    })
    const withPreferred = withFakeDrives([`${PREFERRED_DRIVE}:/`], () => {
      resetInstallRootCache()
      return describeInstallRoot()
    })
    check('D.3 the same call answers differently on the two hosts (the switch is measured, not assumed)',
      withoutPreferred.drive === 'C' && withPreferred.drive === PREFERRED_DRIVE,
      `${withoutPreferred.drive} vs ${withPreferred.drive}`)

    // The exact predicate a hardcoded-drive regression would satisfy. Asserting it
    // is false is what makes "the path moved" a real claim.
    check('D.4 the pre-fix outcome (D: kept on a host without D:) is not what happens',
      samePath(withoutPreferred.path, `${PREFERRED_DRIVE}:/DSH-Data/cocos`) === false
      && withoutPreferred.enumerated === true,
      JSON.stringify(withoutPreferred))

    resetInstallRootCache()
    restored = describeInstallRoot()
  } finally {
    if (savedDataRoot === undefined) delete process.env.DSH_DATA_ROOT
    else process.env.DSH_DATA_ROOT = savedDataRoot
    resetInstallRootCache()
  }

  check('D.5 removing the fake restores the real host answer',
    restored.drive === letterOf(restored.path)
    && restored.scope !== 'env'
    && isRealDirectory(restored.path) === restored.exists,
    JSON.stringify(restored))
}

// ---------------------------------------------------------------------------
// Summary.
// ---------------------------------------------------------------------------

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  for (const entry of failed) console.log(`  FAILED: ${entry.label}`)
  process.exitCode = 1
}
if (skips.length > 0) {
  console.log(`${skips.length} check(s) SKIPPED — not counted as passed:`)
  for (const entry of skips) console.log(`  SKIP: ${entry.label} — ${entry.reason}`)
}
