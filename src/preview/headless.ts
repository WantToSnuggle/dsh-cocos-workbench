/**
 * 后台壳：插件自己拉起的一个无头浏览器，加载**本插件自己的** `__device/` 工作台页。
 *
 * 为什么不直接用 DSH 面板里的那个壳：面板跑在 DSH 宿主的 Electron 里，窗口最小化或
 * 被别的窗口挡住时 Chromium 会节流渲染，rAF 一停壳就自报 `hidden`，游戏跟着暂停。
 * 这是宿主窗口的行为，插件改不了（asar 里 `webPreferences` 没有 `backgroundThrottling`，
 * 用的是默认值 true）。
 *
 * 所以后台试玩走同一条链路、同一张壳页、同一套上报，只是换一个不受宿主节流的载体：
 * 无头浏览器里 `document.visibilityState` 是 `visible`、rAF 满速（实测 63 帧/秒），
 * 壳照常 `POST /__device/agent` 上报，服务器这边一行判据都不用改。
 *
 * 地址上带 `headless=1`：壳不在 iframe 里，但它是正经的试玩载体，靠这一位自认工作台壳。
 *
 * @module dsh-cocos-workbench/preview/headless
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 从后台壳起来到它报到的等待上限。冷启动一个无头浏览器约 5–15 秒。 */
export const START_TIMEOUT_MS = 30_000

/** 等它报到的轮询间隔。 */
const POLL_MS = 250

/**
 * 后台壳的渲染视口（CSS 像素）。
 *
 * 壳页把手机按视口高度等比缩放，所以视口越大，游戏拿到的画布越大，截图才有细节。
 * 2400x1800 在横屏下给游戏约 608x1081 的 CSS 尺寸——再大就要多花渲染时间，
 * 而截图本身还有 1440 像素的边长上限。
 */
const RENDER_VIEWPORT = { width: 2400, height: 1800 } as const

/**
 * 后台壳的设备像素比。
 *
 * 2 是画质与开销的折中：画布位图按 CSS 尺寸乘 DPR，1081 高的 CSS 画布在 DPR 2 下
 * 是 2162 像素的位图，缩到截图上限 1440 仍有富余，等于把细节全留下来。
 */
const RENDER_SCALE = 2

/** 无头浏览器的常见安装位置，按优先级排。 */
const BROWSER_LAYOUTS: readonly (readonly string[])[] = [
  ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
  ['Google', 'Chrome', 'Application', 'chrome.exe'],
]

/** 后台壳 profile 目录的前缀，`mkdtempSync` 后面接 6 位随机字符。 */
const PROFILE_PREFIX = 'cw-headless-'

/**
 * 本进程是否已经扫过陈旧 profile。
 *
 * 必须放在模块级，不能放进 {@link HeadlessShell}：那个类是**每个** `PreviewServer`
 * 一个实例（manager 按 `项目+平台` 建服务器），放进实例就等于每换一个项目、每换一个
 * 平台都重新扫一次 `%TEMP%`。扫一次约 10 ms，但那是同步 IO，发生在起后台壳的关键
 * 路径上——扫的时机越少越好。
 */
let swept = false

/**
 * 陈旧 profile 的判定年龄。
 *
 * 单个 profile 约 60 MB，一个上午就能攒到几个 GB。留 2 小时是给「同时在跑的别的 DSH
 * 实例」让路——它们手里的目录 mtime 一直在动，不会被这里收走。
 */
const STALE_PROFILE_MS = 2 * 60 * 60 * 1000

/**
 * 探一下这个目录是不是正被某个进程用着。
 *
 * 为什么要单独探：`rmSync` 删到一半才 EPERM 是最坏的结果——它已经删掉一部分文件，
 * 剩下的又删不掉，运行中的浏览器 profile 就此残缺（实测 465 个条目删掉 5 个后 EPERM）。
 * Windows 上「目录被占用」表现为 rename 失败（EPERM/EBUSY），所以先改名探一次：
 * 能改回来就是没人用，改不动就跳过。
 *
 * rename 是原子操作，比「先读目录看有没有 lock 文件」可靠——Chromium 的锁文件在
 * 崩溃后不会被清理，拿它判活会漏掉真正需要收的目录。
 *
 * @returns 目录空闲（已改名并改回）时 true。
 */
function isProfileFree(dir: string): boolean {
  const probe = `${dir}.probe-${process.pid}`
  try {
    renameSync(dir, probe)
  } catch {
    // 改不动：正被占用。
    return false
  }
  try {
    renameSync(probe, dir)
    return true
  } catch {
    // 改名成功但改不回来：不该发生，保守当成「别碰」。
    return false
  }
}

/**
 * 收掉上次没收干净的 profile 目录。
 *
 * 为什么需要这一步：{@link HeadlessShell.stop} 里的删除是延迟 1.5 秒做的（浏览器退出
 * 要时间才放开文件句柄），而 DSH 重启或插件卸载时那个定时器不会等到点——进程就没了，
 * 目录留在 `%TEMP%` 里，谁也不认识它。实测一天能攒 100 个、5 GB。
 *
 * 两道判据，缺一不可：
 *   1. 顶层目录的 mtime 超过 {@link STALE_PROFILE_MS}；
 *   2. 目录确实没被占用（{@link isProfileFree}）。
 *
 * 只有第 1 条是不够的：Chromium 只在自己决定落盘时才更新顶层 mtime（实测 60 秒里
 * 只变了 4 次，间隔最长 25 秒），一旦浏览器卡住或挂起，mtime 可以停滞很久，而它
 * 仍然活着并在用这个 profile。只按 mtime 删，就会把一个正在用的目录删掉一半。
 *
 * 删除失败（被占用）静默跳过，留给下一次或系统清理。
 *
 * @returns 删掉的目录数，供调用方打日志。
 */
export function sweepStaleProfiles(): number {
  let entries: string[]
  try {
    entries = readdirSync(tmpdir())
  } catch {
    return 0
  }
  const now = Date.now()
  let removed = 0
  for (const name of entries) {
    if (!name.startsWith(PROFILE_PREFIX)) continue
    const dir = join(tmpdir(), name)
    let mtimeMs: number
    try {
      const stat = statSync(dir)
      // 只收目录：`rmSync(..., {recursive:true})` 对同前缀的普通文件一样会删掉。
      if (!stat.isDirectory()) continue
      mtimeMs = stat.mtimeMs
    } catch {
      continue
    }
    if (now - mtimeMs < STALE_PROFILE_MS) continue
    // 先确认没人用，再删。顺序不能反：反过来就是上面说的「删一半」。
    if (!isProfileFree(dir)) continue
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      removed += 1
    } catch {
      // 探过之后才被别人抢走：跳过，下次再说。
    }
  }
  return removed
}

/**
 * 找一个 Chromium 系浏览器。
 *
 * 只看环境变量与常见安装位置，不扫盘：这个函数会在 `cocos_game` 的路径上被调用，
 * 扫盘会把一次试玩拖成几十秒。
 *
 * @returns 可执行文件路径，找不到时是 `undefined`。
 */
export function findBrowserExecutable(): string | undefined {
  const override = process.env['COCOS_WORKBENCH_BROWSER']
  if (override !== undefined && override !== '' && existsSync(override)) return override

  const roots = [
    process.env['ProgramFiles(x86)'],
    process.env['ProgramFiles'],
    process.env['ProgramW6432'],
    process.env['LOCALAPPDATA'],
  ]
  for (const root of roots) {
    if (root === undefined || root === '') continue
    for (const layout of BROWSER_LAYOUTS) {
      const candidate = join(root, ...layout)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/** 连子进程一起收掉：Windows 上只 kill 主进程会留下渲染进程。 */
function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (pid === undefined) return
  try {
    child.kill()
  } catch {
    // 已经退出了。
  }
  if (process.platform !== 'win32') return
  try {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => { /* 已退出 */ })
  } catch {
    // taskkill 不在 PATH 上：主进程已经 kill 过，剩下的交给系统回收。
  }
}

/**
 * 一个后台壳的生命周期。
 *
 * 一次只留一个：试玩本来就是全局唯一的（一屏只有一双鼠标），多开只会抢同一个触点。
 */
export class HeadlessShell {
  #child: ChildProcess | undefined
  #owner: string | undefined
  #profileDir: string | undefined
  #startedAt = 0

  /** 后台壳是不是正跑着。 */
  get running(): boolean {
    return this.#child !== undefined
  }

  /** 它属于哪个会话；没跑时是 `undefined`。 */
  get owner(): string | undefined {
    return this.#owner
  }

  /** 起来多久了（毫秒）；没跑时是 0。用来区分「还在冷启动」和「起来了一直不报到」。 */
  get ageMs(): number {
    return this.#child === undefined ? 0 : Date.now() - this.#startedAt
  }

  /**
   * 起来一个后台壳并等它报到。
   *
   * @param baseUrl - 预览服务器的根地址（以 `/` 结尾）。
   * @param owner - 会话 id，写进地址让壳自报家门。
   * @param isReady - 问服务器「这个会话的壳报到了吗」，由调用方提供，避免这里反向依赖 server。
   * @param budgetMs - 最多等多久；调用方有自己的超时预算时传进来，别把它的 deadline 顶穿。
   * @param signal - 调用方被取消时立刻放弃等待。
   * @param orientation - 面板现在的方向，照抄给它：同一份游戏在两处必须同一套排布。
   * @returns 报到成功是 `true`；找不到浏览器、进程起不来、超时都是 `false`。
   */
  async start(
    baseUrl: string,
    owner: string,
    isReady: () => boolean,
    budgetMs = START_TIMEOUT_MS,
    signal?: AbortSignal,
    orientation: 'landscape' | 'portrait' = 'landscape',
  ): Promise<boolean> {
    if (this.#child !== undefined && this.#owner === owner) return isReady()
    // 别的会话正在后台跑：不抢占。试玩虽然是全局唯一的，但一次 run/act 不能把
    // 别人正在进行的后台试玩连浏览器一起杀掉——那是两个会话互相踩，比等一会儿更糟。
    if (this.#child !== undefined) return false
    this.stop()

    const executable = findBrowserExecutable()
    if (executable === undefined) return false

    // 顺手收掉上次遗留的 profile：只在本进程第一次起后台壳时做，扫一次目录约几十毫秒。
    if (!swept) {
      swept = true
      sweepStaleProfiles()
    }

    let profileDir: string
    try {
      profileDir = mkdtempSync(join(tmpdir(), PROFILE_PREFIX))
    } catch {
      return false
    }

    const url = `${baseUrl}__device/?sid=${encodeURIComponent(owner)}&headless=1`
      + (orientation === 'portrait' ? '&orientation=portrait' : '')
    let child: ChildProcess
    try {
      child = spawn(executable, [
        '--headless=new',
        '--no-sandbox',
        '--enable-unsafe-swiftshader',
        '--use-angle=swiftshader',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        // 这三条才是「后台也能跑」的关键：不节流定时器、不降级渲染进程、不被遮挡就停。
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        // 视口与 DPR 决定截图的像素数：壳页把手机按视口高度缩放，默认 756x441 的视口
        // 只给游戏 166x295 个像素，截图再怎么裁也就这么点。给一个大视口 + DPR 2，
        // 画布位图跟着翻倍，截图才有细节可看。
        `--window-size=${RENDER_VIEWPORT.width},${RENDER_VIEWPORT.height}`,
        `--force-device-scale-factor=${RENDER_SCALE}`,
        '--mute-audio',
        `--user-data-dir=${profileDir}`,
        url,
      ], { stdio: 'ignore' })
    } catch {
      try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* 占用中 */ }
      return false
    }

    this.#child = child
    this.#owner = owner
    this.#profileDir = profileDir
    this.#startedAt = Date.now()

    // 进程自己退了就别再等：报到的永远等不到。
    let exited = false
    child.once('exit', () => { exited = true })
    child.once('error', () => { exited = true })

    const deadline = Date.now() + Math.max(1000, budgetMs)
    while (Date.now() < deadline) {
      if (isReady()) return true
      if (exited || signal?.aborted === true) break
      await new Promise((done) => {
        const timer = setTimeout(done, POLL_MS)
        timer.unref?.()
      })
    }

    this.stop()
    return false
  }

  /** 收掉后台壳与它的一次性 profile。可重复调用。 */
  stop(): void {
    const child = this.#child
    const profileDir = this.#profileDir
    this.#child = undefined
    this.#owner = undefined
    this.#profileDir = undefined
    if (child !== undefined) killTree(child)
    if (profileDir === undefined) return
    // 浏览器退出要一点时间才放开目录，所以延迟删。
    //
    // 这里**不能** unref：unref 过的定时器在 DSH 重启、插件卸载时根本不会跑到，
    // 每个被中断的会话都留下一个 60 MB 的 profile 目录（实测一天 100 个、5 GB）。
    // 留一个 1.5 秒的引用让进程多活一会儿，比漏一个目录划算；真被占用时
    // sweepStaleProfiles 会在下次启动时收掉。
    setTimeout(() => {
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        // 还被占用：留给 sweepStaleProfiles。
      }
    }, 1500)
  }
}
