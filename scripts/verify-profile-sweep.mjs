/**
 * 后台壳 profile 泄漏回归。
 *
 * 背景：`%TEMP%\cw-headless-*` 每个约 60 MB，实测一天攒 100 个、5.1 GB，把用户内存和
 * 磁盘一起吃掉。两个原因：
 *   1. `HeadlessShell.stop()` 的删除定时器被 `unref()` 过，DSH 重启或插件卸载时它
 *      根本不执行，目录留在那儿谁也不认识。
 *   2. `AGENT_IDLE_MS` 定 60 秒，而一次 web-mobile 构建要 2 分 41 秒——构建还没完
 *      空闲计时就到了，后台壳被收掉，构建完 `act` 又开一个新浏览器、新 profile。
 *
 * 这里验的是修复后的行为，不是实现细节：
 *   - 陈旧目录会被 `sweepStaleProfiles()` 收掉
 *   - 新鲜目录、别的程序的目录、不是目录的东西都不许碰
 *   - 删除失败（被占用）不许抛
 *   - `AGENT_IDLE_MS` 必须比一次真实构建长
 *   - 正在被浏览器使用的 profile 一个字节都不许动（A10）
 *   - `stop()` 的清理定时器不许 unref
 *
 * 负控：
 *   - 把 `STALE_PROFILE_MS` 改成 0 → A2「新鲜目录不许删」必红
 *   - 把 `unref` 加回去 → A6 必红
 *   - 把 `AGENT_IDLE_MS` 改回 60_000 → A7 必红
 *   - 去掉 `isProfileFree` 那道判据 → A10 必红
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { HeadlessShell, sweepStaleProfiles } from '../lib/preview/headless.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  ok   ${name}`) }
  else { fail += 1; console.log(`  FAIL ${name}  ${detail === undefined ? '' : `→ ${detail}`}`) }
}

/** 造一个假的 profile 目录，`ageMs` 是它的 mtime 距今多久。 */
function fakeProfile(prefix, ageMs) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  writeFileSync(join(dir, 'Preferences'), '{}')
  const when = new Date(Date.now() - ageMs)
  utimesSync(dir, when, when)
  return dir
}

const HOUR = 60 * 60 * 1000
const made = []

try {
  // ---- A1：陈旧目录要被收掉 ----
  {
    const old = fakeProfile('cw-headless-', 3 * HOUR)
    made.push(old)
    const removed = sweepStaleProfiles()
    check('A1 陈旧 profile 被收掉', !existsSync(old) && removed >= 1, `removed=${removed} exists=${existsSync(old)}`)
  }

  // ---- A2：新鲜目录不许碰（可能正被别的 DSH 实例用着）----
  {
    const fresh = fakeProfile('cw-headless-', 1000)
    made.push(fresh)
    sweepStaleProfiles()
    check('A2 新鲜的 profile 不许删', existsSync(fresh), fresh)
  }

  // ---- A3：别的程序的临时目录不许碰 ----
  {
    const other = fakeProfile('other-app-', 3 * HOUR)
    made.push(other)
    sweepStaleProfiles()
    check('A3 前缀不匹配的目录不许删', existsSync(other), other)
  }

  // ---- A4：不是目录的东西不许删（防止误删同前缀的文件）----
  {
    const file = join(tmpdir(), `cw-headless-file-${process.pid}`)
    writeFileSync(file, 'x')
    const when = new Date(Date.now() - 3 * HOUR)
    utimesSync(file, when, when)
    made.push(file)
    let threw = false
    try { sweepStaleProfiles() } catch { threw = true }
    check('A4 同前缀的普通文件不抛异常且保留', !threw && existsSync(file), `threw=${threw} exists=${existsSync(file)}`)
    rmSync(file, { force: true })
  }

  // ---- A5：一个都没有时返回 0，不抛 ----
  {
    let threw = false
    let removed = -1
    try { removed = sweepStaleProfiles() } catch { threw = true }
    check('A5 没有可删的也不抛', !threw && removed >= 0, `threw=${threw} removed=${removed}`)
  }
} finally {
  for (const path of made) {
    try { rmSync(path, { recursive: true, force: true }) } catch { /* 已删 */ }
  }
}

// ---- A6：stop() 的清理定时器不许 unref ----
{
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../src/preview/headless.ts', import.meta.url), 'utf8'))
  const stopBody = /stop\(\): void \{([\s\S]*?)\n  \}/.exec(source)?.[1] ?? ''
  // 注释里就写着「这里不能 unref」，所以要先把注释剥掉再查代码。
  const code = stopBody.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  check('A6 stop() 里的清理定时器不许 unref', code !== '' && !code.includes('unref'), code.slice(-260))
}

// ---- A7：AGENT_IDLE_MS 必须比一次真实构建长 ----
{
  // 实测 web-mobile 构建 2 分 41 秒；留一倍余量，低于 5 分钟就算回归。
  const MIN_MS = 5 * 60_000
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../src/preview/server.ts', import.meta.url), 'utf8'))
  const raw = /const AGENT_IDLE_MS = ([0-9_*\s]+)/.exec(source)?.[1]
  const value = raw === undefined ? Number.NaN : Number(raw.replace(/_/g, '').split('*').reduce((a, b) => a * Number(b.trim()), 1))
  check('A7 AGENT_IDLE_MS 不短于 5 分钟', value >= MIN_MS, `${raw} → ${value}`)
}

// ---- A8：构建期间空闲计时不许收壳 ----
{
  const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../src/preview/server.ts', import.meta.url), 'utf8'))
  const armBody = /#armAgentSession\(owner: string, shellId: string\): void \{([\s\S]*?)\n  \}/.exec(source)?.[1] ?? ''
  check('A8 构建中续期而不是收尾', armBody.includes('#deviceBuilding'), armBody.slice(-320))
}

// ---- A9：真的起一个后台壳，stop() 之后 profile 目录要消失 ----
{
  const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('cw-headless-')))
  const shell = new HeadlessShell()
  const base = 'http://127.0.0.1:1/'
  // 预算 1ms：不等它报到，只要它把进程和 profile 建出来。
  await shell.start(base, 'sweep-test', () => false, 1)
  shell.stop()
  await new Promise((done) => setTimeout(done, 3000))
  const leaked = readdirSync(tmpdir())
    .filter((name) => name.startsWith('cw-headless-') && !before.has(name))
  check('A9 stop() 后不留下新的 profile 目录', leaked.length === 0, leaked.join(', '))
  for (const name of leaked) {
    try { rmSync(join(tmpdir(), name), { recursive: true, force: true }) } catch { /* 占用 */ }
  }
}

// ---- A10：正在被浏览器使用的 profile 一个字节都不许动 ----
//
// 这是这条回归存在的理由。sweep 原判据只看顶层 mtime，而 Chromium 只在自己决定落盘时
// 才更新它（实测 60 秒内只变 4 次，间隔最长 25 秒）；浏览器一卡住，mtime 就停在过去，
// 而它仍然活着并在用这个 profile。实测：把运行中的 profile 的 mtime 设成 3 小时前，
// `rmSync` 报 EPERM，但**已经删掉了 5 个条目**（465 → 460）——profile 就此残缺。
//
// 负控：去掉 `isProfileFree` 那道判据 → 本项必红（目录条目数会变少）。
{
  const { findBrowser, launchBrowser } = await import('./shared/browser.mjs')
  const executable = findBrowser()
  if (executable === undefined) {
    check('A10 运行中的 profile 不许删', false, '找不到浏览器，无法验证')
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'cw-headless-'))
    /** 数一遍目录里的条目，用来发现「删掉一部分」。 */
    const count = (target, depth = 0) => {
      let total = 0
      let entries
      try { entries = readdirSync(target, { withFileTypes: true }) } catch { return 0 }
      for (const entry of entries) {
        total += 1
        if (entry.isDirectory() && depth < 6) total += count(join(target, entry.name), depth + 1)
      }
      return total
    }
    let child
    try {
      ;({ child } = await launchBrowser(executable, dir, { headless: true }))
      // 等它把 profile 写起来，否则条目太少、删了也看不出来。
      await new Promise((done) => setTimeout(done, 3000))
      const before = count(dir)
      // 伪造「陈旧」：浏览器卡住时就是这样，mtime 停滞而进程还活着。
      const past = new Date(Date.now() - 3 * HOUR)
      utimesSync(dir, past, past)
      sweepStaleProfiles()
      const after = count(dir)
      // 判据是「不许删」，所以只要求条目数**不减少**。
      //
      // 原来写的是 `after === before`，会偶发报红：浏览器还活着，sweep 跑的那
      // 几十毫秒里它随时可能再落一个文件，`before=440 after=441` 就红了——那
      // 不是缺陷，正是「它还在用这个 profile」的证据。删掉条目才会让数字变小，
      // 所以 `after >= before` 才是这条回归真正要钉的性质。
      check(
        'A10 运行中的 profile 不许删',
        existsSync(dir) && after >= before,
        `before=${before} after=${after} exists=${existsSync(dir)}`,
      )
    } finally {
      try { child?.kill() } catch { /* 已退出 */ }
      await new Promise((done) => setTimeout(done, 2500))
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 占用 */ }
    }
  }
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
