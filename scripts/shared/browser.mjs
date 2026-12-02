/**
 * 验证脚本共用的浏览器启动与进程树处理。
 *
 * 四份 `launchBrowser` 副本有同一个毛病：等不到 DevTools 地址时只 reject，不杀已经起来的
 * 浏览器；调用方变量还没赋值，`finally` 里的 kill 也跳过，于是留一个无头 Edge 和一份
 * `%TEMP%` 下的 profile。这里统一：超时、提前退出、spawn 失败三种情况都先把进程树杀掉再 reject。
 *
 * @module dsh-cocos-workbench/scripts/shared/browser
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** 等 DevTools 地址的默认时限。 */
const DEFAULT_LAUNCH_TIMEOUT_MS = 25_000

/**
 * 找一个 Chromium 系浏览器：环境变量指定、PATH、然后是常见的安装位置。
 *
 * @param {string} [overrideEnv='COCOS_LIVE_BROWSER'] - 存放可执行文件路径的环境变量名。
 * @returns {string | null} 找不到时是 null。
 */
export function findBrowser(overrideEnv = 'COCOS_LIVE_BROWSER') {
  const override = process.env[overrideEnv]
  if (override !== undefined && existsSync(override)) return override

  for (const command of ['msedge.exe', 'chrome.exe']) {
    try {
      const out = execFileSync('where', [command], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      const first = out.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '' && existsSync(line))
      if (first !== undefined) return first
    } catch {
      /* 不在 PATH 上 */
    }
  }

  const roots = [
    process.env['ProgramFiles(x86)'],
    process.env['ProgramFiles'],
    process.env['ProgramW6432'],
    process.env['LOCALAPPDATA'],
  ].filter((root) => typeof root === 'string' && root !== '')

  const layouts = [
    ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
    ['Google', 'Chrome', 'Application', 'chrome.exe'],
  ]

  for (const root of roots) {
    for (const layout of layouts) {
      const candidate = join(root, ...layout)
      if (existsSync(candidate)) return candidate
    }
  }
  return null
}

/** 可执行文件属于哪一家（`edge` / `chrome` / null）。 */
export function browserFamily(executable) {
  const name = String(executable).replace(/\\/g, '/').toLowerCase()
  if (name.endsWith('msedge.exe') || name.includes('/edge/')) return 'edge'
  if (name.endsWith('chrome.exe') || name.includes('/chrome/')) return 'chrome'
  return null
}

/**
 * 一个 `/json/version` 应答是不是 `family` 这一家的浏览器。
 * Cocos CLI 的场景 worker 也是 node.js，也开 DevTools 端点；连错端点等于在别人的进程里点来点去。
 *
 * @param {{Browser?: string}} info - `/json/version` 的 JSON。
 * @param {'edge' | 'chrome' | null} family
 */
export function endpointMatchesFamily(info, family) {
  const browser = typeof info?.Browser === 'string' ? info.Browser : ''
  if (family === 'edge') return /Edg\//.test(browser)
  if (family === 'chrome') return /Chrome\//.test(browser)
  // 不知道是哪一家时只要求不是 node.js。
  return browser !== '' && !/node\.js/i.test(browser)
}

/**
 * 轮询 `http://127.0.0.1:<port>/json/version`，等到能连上为止。
 *
 * @param {number} port
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<object | null>} 超时是 null。
 */
export async function cdpEndpoint(port, { timeoutMs = 20_000 } = {}) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
      if (response.ok) return await response.json()
    } catch {
      /* 还没起来 */
    }
    await new Promise((done) => setTimeout(done, 200))
  }
  return null
}

/** 杀掉一个进程树。Windows 用 `taskkill /T /F`，其它平台直接 SIGKILL；返回是否成功。 */
export function killTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL')
      return true
    } catch {
      return false
    }
  }
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/**
 * 启动浏览器（调试端口由它自己挑），等它在 stderr 上报出 DevTools 地址。
 *
 * 三种失败——超时、提前退出、spawn 失败——都先把进程树杀掉再 reject，调用方的 `finally`
 * 因此不必为一个还没赋值的变量兜底。
 *
 * @param {string} executable - 浏览器可执行文件。
 * @param {string} profileDir - 一次性的 user-data-dir。
 * @param {{timeoutMs?: number, windowSize?: string, headful?: boolean, extraArgs?: string[], args?: string[]}} [options]
 *   `args` 整体替换启动参数（自检用一个假"浏览器"走超时与退出两条路径时用）。
 * @returns {Promise<{child: import('node:child_process').ChildProcess, wsUrl: string}>}
 */
export function launchBrowser(executable, profileDir, options = {}) {
  const { timeoutMs = DEFAULT_LAUNCH_TIMEOUT_MS, windowSize = '1000,760', extraArgs = [] } = options
  const headful = options.headful === true || process.env.COCOS_LIVE_HEADFUL === '1'
  const args = options.args ?? [
    headful ? '--window-position=0,0' : '--headless=new',
    '--no-sandbox',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    `--window-size=${windowSize}`,
    ...extraArgs,
    'about:blank',
  ]

  const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  const stderr = []
  child.stderr.on('data', (chunk) => stderr.push(chunk.toString()))

  /** 失败时把 pid 一并带上，调用方和自检都能确认进程确实被收走了。 */
  const failure = (message) => Object.assign(new Error(message), { pid: child.pid })
  return new Promise((done, fail) => {
    let settled = false
    const timer = setTimeout(() => {
      // 超时：浏览器还在跑，只是没报出调试地址。先杀掉它，再交回错误。
      settle(() => {
        killTree(child.pid)
        fail(failure(`no DevTools endpoint within ${timeoutMs}ms: ${stderr.join('').slice(-600)}`))
      })
    }, timeoutMs)
    const poll = setInterval(() => {
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderr.join(''))
      if (match !== null) settle(() => done({ child, wsUrl: match[1] }))
    }, 150)
    /** 只结算一次；失败路径先把还在跑的浏览器杀掉，再交回结果。 */
    const settle = (deliver) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(poll)
      deliver()
    }
    // spawn 失败（可执行文件不存在之类）只发 error：不监听就是一个未处理异常，整个脚本连 finally 都走不到。
    child.once('error', (error) => {
      settle(() => fail(failure(`could not start the browser (${executable}): ${error instanceof Error ? error.message : String(error)}`)))
    })
    child.once('exit', (code) => {
      settle(() => {
        // 它已经退出了，进程树里可能还有它拉起的子进程（GPU、工具进程）。
        killTree(child.pid)
        fail(failure(`the browser exited with code ${code} before it opened a DevTools endpoint: ${stderr.join('').slice(-600)}`))
      })
    })
  })
}
