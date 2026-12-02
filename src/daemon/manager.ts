/**
 * Per-project daemon manager for the Cocos MCP server.
 *
 * One `cocos start-mcp-server` child per project path. The manager owns the
 * whole lifecycle: port selection, spawn, `initialize` handshake polling,
 * health checks, request serialisation, one automatic restart, and process-tree
 * teardown.
 *
 * State machine (as specified):
 *
 * ```
 * idle → starting → ready → busy → ready → stopping → idle
 *                     ↓
 *                   failed (restartable once)
 * ```
 *
 * `busy` is not a separate flag: it is derived from the in-flight request count
 * so a crashed call cannot leave the daemon stuck in `busy`.
 *
 * @module dsh-cocos-workbench/daemon/manager
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { resolve as resolvePath } from 'node:path'
import { McpClient } from './client.js'
import { DaemonStartError, McpRpcError, McpTransportError } from './errors.js'
import { pickFreePort } from './port.js'
import { killOrphanedDescendants, killProcessTree, stripAnsi } from './process-tree.js'
import { resolveLaunchPaths } from './resolve.js'
import type { ResolveHints } from './resolve.js'
import { resolveNode } from '../env/node.js'
import type { DaemonState, DaemonStatus, McpToolInfo, McpToolOutcome } from './types.js'

/**
 * 启动前校验 Node ABI 的预算（执行候选 Node 和 DSH 自带运行时各读一次 `process.versions.modules`）。
 * 相对于动辄几十秒的冷启动，这一两百毫秒换来的是错配的 Node 在 spawn 之前就被拒绝。
 */
const NODE_PROBE_TIMEOUT_MS = 5_000

/**
 * Readiness budget for the handshake. 常见冷启动实测 30-40 s，但全新安装后的第一次启动
 * 实测要 60-100 s（引擎首次初始化更慢），60 s 的默认值会在那一次必然超时，
 * 所以放宽到 120 s：启动真的失败时多等一分钟才报错，换来首次安装不再误报。
 */
export const DEFAULT_STARTUP_TIMEOUT_MS = 120_000

/** Default per-tool-call timeout (builds override this with minutes). */
export const DEFAULT_CALL_TIMEOUT_MS = 120_000

/**
 * How long a successful readiness probe keeps the daemon "known healthy".
 *
 * The health probe used to be `tools/list`, which returns the full 105-tool
 * schema — a measured ~496 KB body. Probing that before *every* call would
 * double the cost of cheap calls. The probe is now the same cheap asset-database
 * read the readiness gate uses, but the idle window is kept: a daemon that has
 * been quiet for longer is re-checked before the next call, so a server that
 * died while idle is caught before the caller's work is dispatched to it.
 */
export const DEFAULT_HEALTH_IDLE_MS = 30_000

/**
 * Budget for the asset-database readiness probe, measured from the handshake.
 *
 * The handshake only proves the HTTP server is listening; it says nothing about
 * whether the project's asset database has been imported. Declaring `ready` on
 * the handshake alone is what let a cold daemon answer `builder-build` with
 * `Build parameter startScene("") validation failed` — the build reads the scene
 * list from the asset database, which was still empty at that moment.
 *
 * **The probe observes the import; it does not cause it** (measured, not assumed).
 * On a cold daemon the probe succeeded 0.02 s after the handshake on its first
 * attempt, i.e. by the time `initialize` is answered the import is already done:
 *
 *     spawn → handshake            27.23 s
 *     handshake → probe ok          0.02 s  (1 attempt)
 *     ready → first build done     16.58 s  (code 200)
 *
 * So the value of this probe is not that it triggers or accelerates anything —
 * it is that it redefines `ready` from "the HTTP server answered" to "the asset
 * database answers", which is the condition callers actually depend on. The
 * budget is generous (60 s) precisely because a slower machine or a larger
 * project may widen that gap; the retry loop, not the first attempt, is what
 * makes the gate correct.
 */
export const DEFAULT_READY_PROBE_TIMEOUT_MS = 60_000

/** Interval between readiness probes. */
export const READY_PROBE_INTERVAL_MS = 500

/**
 * The readiness probe: one read-only call that answers two questions at once.
 *
 * 1. **Is the asset database readable?** `code === 200` and `data.imported ===
 *    true`. Before the database is imported the tool answers `code: 404` with
 *    "❌Asset can not be found: db://assets".
 * 2. **Is this server serving *my* project?** `data.file` is the absolute
 *    `<project>/assets` path of the database root. A daemon serving another
 *    project answers with that project's path, so comparing the two catches a
 *    misrouted or cross-session daemon.
 *
 * `db://assets` is the database root, so it exists even in a project whose
 * `assets/` directory is empty (verified: `file` is still the project's own
 * path). That makes it usable on a freshly scaffolded project, unlike a probe
 * that looks for a scene or a build config.
 *
 * Why `assets-query-asset-info` and not `builder-query-default-build-config`:
 * the latter never enumerates scenes — it clones the on-disk config, so its
 * `scenes` array stays empty forever (measured over 180 s). It cannot signal
 * readiness at all.
 */
const READY_PROBE_TOOL = 'assets-query-asset-info'

/** Arguments for {@link READY_PROBE_TOOL}. The parameter is `urlOrUUIDOrPath`. */
const READY_PROBE_ARGS = { urlOrUUIDOrPath: 'db://assets' } as const

/**
 * Uptime after which a crash gets a fresh restart budget.
 *
 * A server that ran fine for two minutes and then died is a new incident, not a
 * crash loop; one that dies immediately after `ready` is a loop.
 */
const HEALTHY_RESET_MS = 120_000

/** How many child stdout/stderr lines to retain for diagnostics. */
const LOG_TAIL_LINES = 80

/** Manager construction options. */
export interface DaemonOptions extends ResolveHints {
  /** Absolute project path; must contain `package.json`. */
  projectPath: string
  /**
   * Engine SDK root to force via the CLI's global `--engine-path`.
   *
   * Without this the spawned server would resolve the engine on its own
   * (`config.local.json` → `packages/engine`), which can differ from what the
   * Env Resolver picked from the plugin config or the project settings — the
   * two would then build against different engines.
   *
   * 这个值不会原样传给 CLI：{@link resolveLaunchPaths} 会先让它过一遍 Env Resolver 的
   * 引擎探测，已不存在的路径会被 `cocos_doctor` 报告的下一个候选取代。
   */
  enginePath?: string
  /** Preferred port; defaults to 9527 and falls back to a random free port. */
  preferredPort?: number
  /** Handshake budget in ms; defaults to {@link DEFAULT_STARTUP_TIMEOUT_MS}. */
  startupTimeoutMs?: number
  /** Default tool-call budget in ms. */
  callTimeoutMs?: number
  /** Automatic restarts allowed after a failure; defaults to 1. */
  maxRestarts?: number
  /** Idle window after which a call probes `tools/list` first. */
  healthIdleMs?: number
  /**
   * Budget for the asset-database readiness probe, in ms.
   *
   * Measured from the handshake answering. Set to `0` to trust the handshake
   * alone (only useful to reproduce the cold-start race in a test).
   */
  readyProbeTimeoutMs?: number
  /**
   * Test hook: replace the readiness probe.
   *
   * The real probe calls the live server; a test passes a stub to prove the
   * retry loop and the failure path without needing a slow machine. Return
   * `undefined` for "not ready yet".
   */
  readyProbe?: (client: McpClient) => Promise<string | undefined>
}

/** One running server: the child, its client and its port. */
interface Running {
  child: ChildProcess
  client: McpClient
  port: number
}

/** Options accepted by {@link CocosDaemon.call}. */
export interface DaemonCallOptions {
  /** Per-call timeout in ms. */
  timeoutMs?: number
  /** Caller cancellation. */
  signal?: AbortSignal
  /** Skip the pre-call health probe (used right after a successful handshake). */
  skipHealthCheck?: boolean
}

/**
 * Manages exactly one Cocos MCP server process for one project.
 *
 * Instances are created and disposed by {@link DaemonRegistry}; nothing here
 * knows about DSH. Call {@link CocosDaemon.stop} (or rely on the plugin's
 * `ctx.effect` disposer) to tear the process tree down.
 */
export class CocosDaemon {
  /** Absolute project path served by this daemon. */
  readonly projectPath: string
  readonly #options: DaemonOptions

  #state: DaemonState = 'idle'
  #stateSince = Date.now()
  #running: Running | undefined
  #starting: Promise<Running> | undefined
  #stopping: Promise<void> | undefined
  /** 每次 stop() 自增；一次启动据此判断自己是否已经被 stop() 取消。 */
  #generation = 0
  #restarts = 0
  #lastError: string | undefined
  #inflight = 0
  #logTail: string[] = []
  /** Epoch ms of the last successful server contact (`tools/list`). */
  #lastContact = 0
  /** Epoch ms when the current server reached `ready`. */
  #readySince = 0
  /** Spawn→handshake duration of the current/last start, in ms. */
  #handshakeMs: number | undefined
  /** Handshake→readiness duration of the current/last start, in ms. */
  #readyProbeMs: number | undefined
  /** Probes the current/last start needed before the database was readable. */
  #readyProbeAttempts = 0
  /** Serialises calls so a single-flight server never sees overlapping requests. */
  #callChain: Promise<unknown> = Promise.resolve()

  constructor(options: DaemonOptions) {
    this.projectPath = options.projectPath
    this.#options = options
  }

  /** Current lifecycle state. */
  get state(): DaemonState {
    return this.#state
  }

  /** Port the server listens on, once started. */
  get port(): number | undefined {
    return this.#running?.port
  }

  /** MCP endpoint URL, once started. */
  get url(): string | undefined {
    return this.#running?.client.url
  }

  /** Snapshot for tool output and diagnostics. */
  status(): DaemonStatus {
    const running = this.#running
    const status: DaemonStatus = {
      projectPath: this.projectPath,
      state: this.#state,
      restarts: this.#restarts,
      inflight: this.#inflight,
      stateSince: this.#stateSince,
      logTail: [...this.#logTail],
      readyProbeAttempts: this.#readyProbeAttempts,
    }
    if (this.#handshakeMs !== undefined) status.handshakeMs = this.#handshakeMs
    if (this.#readyProbeMs !== undefined) status.readyProbeMs = this.#readyProbeMs
    if (running !== undefined) {
      status.port = running.port
      status.url = running.client.url
      const pid = running.child.pid
      if (pid !== undefined) status.pid = pid
    }
    if (this.#lastError !== undefined) status.lastError = this.#lastError
    return status
  }

  /**
   * Ensure the server is running and return a ready client.
   *
   * Concurrent callers share one startup attempt. A `failed` daemon is started
   * again only while the restart budget lasts.
   *
   * @param reason — short label recorded in diagnostics ("tool call", "restart").
   */
  async ensureRunning(reason = 'call'): Promise<McpClient> {
    for (;;) {
      if (this.#running !== undefined && (this.#state === 'ready' || this.#state === 'busy')) {
        return this.#running.client
      }
      if (this.#starting !== undefined) return (await this.#starting).client
      const stopping = this.#stopping
      if (stopping === undefined) break
      // 正在停止时先等它停完。否则旧进程的收尾（清空 #running、状态置 idle）会落在新进程
      // 启动之后，把新进程的句柄清掉：那个进程从此没人停得掉，下一次调用还会再拉一个。
      try {
        await stopping
      } catch {
        // 停止失败也要继续启动，下面会拉起一个新进程。
      }
    }

    if (this.#state === 'failed') {
      const budget = this.#options.maxRestarts ?? 1
      if (this.#restarts >= budget) {
        throw new DaemonStartError(
          `The Cocos MCP server for this project failed and the restart budget (${budget}) is exhausted. `
          + `Last error: ${this.#lastError ?? 'unknown'}. Fix the underlying problem, then call `
          + 'cocos_mcp_status with restart=true.',
          { projectPath: this.projectPath, restarts: this.#restarts, logTail: this.#logTail.slice(-20) },
        )
      }
      this.#restarts += 1
    }

    const attempt = this.#start(reason)
    this.#starting = attempt
    try {
      return (await attempt).client
    } finally {
      this.#starting = undefined
    }
  }

  /**
   * Call one MCP tool on this project's server.
   *
   * `busy` is entered for the duration of the call. JSON-RPC errors (including
   * zod argument-validation failures) are rethrown unchanged so the model sees
   * the server's own wording.
   *
   * @param name — MCP tool name.
   * @param args — tool arguments.
   * @param options — timeout, cancellation, health-probe opt-out.
   */
  async call(
    name: string,
    args: Record<string, unknown> = {},
    options: DaemonCallOptions = {},
  ): Promise<McpToolOutcome> {
    const run = async (): Promise<McpToolOutcome> => {
      const client = await this.ensureRunning(`tool call ${name}`)
      if (options.skipHealthCheck !== true) await this.#maybeHealthCheck(client)
      this.#inflight += 1
      this.#setState('busy')
      try {
        const outcome = await client.callTool(name, args, {
          timeoutMs: options.timeoutMs ?? this.#options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
        this.#lastContact = Date.now()
        return outcome
      } catch (error) {
        // A transport failure means the process is gone: mark failed so the next
        // call can use the restart budget, but let the caller see the real error.
        // 只针对仍是当前实例的 client：被 stop() 杀掉的是旧进程，它的失败不该把
        // 刚重启的新实例（或用户主动停掉后的 idle）改判成 failed。
        if (error instanceof McpTransportError && this.#running?.client === client) this.#fail(error.message)
        throw error
      } finally {
        // stop() 会把计数直接归零，之后这次在途调用再减一次就是负数，状态会卡在 busy。
        this.#inflight = Math.max(0, this.#inflight - 1)
        if (this.#state === 'busy' && this.#inflight === 0) this.#setState('ready')
      }
    }

    // Serialise: the server keeps per-project editor state, so overlapping
    // requests would interleave scene mutations.
    const result = this.#callChain.then(run, run)
    this.#callChain = result.catch(() => undefined)
    return result
  }

  /** `tools/list` through the daemon; also the documented health check. */
  async listTools(force = false): Promise<McpToolInfo[]> {
    const client = await this.ensureRunning('tools/list')
    const tools = await client.listTools(force)
    this.#lastContact = Date.now()
    return tools
  }

  /**
   * Probe the daemon when it has been idle past the freshness window.
   *
   * Uses the same read-only asset-database probe as the readiness check rather
   * than `tools/list`: the latter returns the full 105-tool schema (~496 KB) and
   * would dominate the cost of a cheap call. The probe still proves the server is
   * alive *and* that it is still serving this project.
   *
   * @param client — the running client.
   */
  async #maybeHealthCheck(client: McpClient): Promise<void> {
    const idleMs = Date.now() - this.#lastContact
    if (this.#lastContact !== 0 && idleMs < (this.#options.healthIdleMs ?? DEFAULT_HEALTH_IDLE_MS)) return
    const probe = this.#options.readyProbe ?? ((target: McpClient) => this.#probeAssetDb(target))
    let failure: string | undefined
    try {
      failure = await probe(client)
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
    }
    if (failure === undefined) {
      this.#lastContact = Date.now()
      return
    }
    this.#fail(`health check failed: ${failure}`)
    throw new DaemonStartError(
      `The Cocos MCP server for this project stopped answering (${failure}). `
      + 'It will be restarted on the next call if the restart budget allows.',
      { projectPath: this.projectPath, url: client.url, logTail: this.#logTail.slice(-20) },
    )
  }

  /**
   * Public health check with the readiness semantics.
   *
   * Runs the same probe the daemon uses to decide `ready`, so `cocos_mcp_status`
   * and the readiness gate cannot disagree about what "healthy" means.
   */
  async checkReady(): Promise<DaemonStatus> {
    const client = await this.ensureRunning('health check')
    const probe = this.#options.readyProbe ?? ((target: McpClient) => this.#probeAssetDb(target))
    const failure = await probe(client)
    if (failure !== undefined) {
      this.#fail(`health check failed: ${failure}`)
      throw new DaemonStartError(
        `The Cocos MCP server for this project is not ready (${failure}).`,
        { projectPath: this.projectPath, url: client.url, logTail: this.#logTail.slice(-20) },
      )
    }
    this.#lastContact = Date.now()
    return this.status()
  }

  /** Spawn the child, poll the handshake, probe readiness, and go `ready`. */
  async #start(reason: string): Promise<Running> {
    const generation = this.#generation
    this.#setState('starting')
    this.#logTail = []
    this.#readyProbeAttempts = 0
    this.#readyProbeMs = undefined
    this.#handshakeMs = undefined

    let running: Running | undefined
    try {
      const paths = resolveLaunchPaths(this.#options)
      const nodePath = await this.#verifiedNodePath()
      const port = await pickFreePort(this.#options.preferredPort)
      const url = `http://127.0.0.1:${port}/mcp`

      // Arguments are passed as an array, never assembled into a command
      // string: project and engine paths routinely contain spaces and CJK
      // characters, and shell quoting is the classic way to break them.
      const args = [paths.cliPath, 'start-mcp-server', '-j', this.projectPath, '-p', String(port)]
      if (paths.enginePath !== undefined) args.push('--engine-path', paths.enginePath)
      const spawnedAt = Date.now()
      const child = spawn(nodePath, args, {
        cwd: this.projectPath,
        windowsHide: true,
        // `detached` on POSIX lets us kill the whole process group; Windows uses taskkill /T.
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, DSH_COCOS4_MCP: '1' },
      })

      this.#attachLogs(child, spawnedAt)

      const client = new McpClient(url, this.#options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS)
      running = { child, client, port }
      this.#running = running

      // 选端口期间来了 stop()：那次 stop 看到的还没有进程，直接返回了，这里补上，不把它拉起来。
      if (generation !== this.#generation) {
        throw new DaemonStartError('The start was cancelled by a stop().', { projectPath: this.projectPath })
      }

      await this.#waitForHandshake(child, client, url, reason)
      this.#handshakeMs = Date.now() - spawnedAt

      // The handshake only proves the HTTP server is listening. Wait until the
      // asset database is actually readable before declaring the daemon ready;
      // see READY_PROBE_* for why and what the probe checks.
      await this.#waitForAssetDb(client, url)
    } catch (error) {
      this.#running = undefined
      if (running !== undefined) await killProcessTree(running.child)
      const message = error instanceof Error ? error.message : String(error)
      // 被 stop() 打断的启动不算失败：状态已由 stop() 置为 idle，下一次启动也不该占用重启预算。
      if (generation === this.#generation) this.#fail(message)
      if (error instanceof DaemonStartError) throw error
      throw new DaemonStartError(message, { projectPath: this.projectPath }, error)
    }

    this.#readySince = Date.now()
    this.#lastContact = Date.now()
    this.#setState('ready')
    return running
  }

  /**
   * 启动前校验 ABI：实际要 spawn 的那个 Node 必须先执行一遍，读到的 `NODE_MODULE_VERSION` 要和
   * DSH 自带运行时一致，否则拒绝启动。
   *
   * 以前这里只看二进制在不在。`nodePath` 一旦指向系统 Node，要等约 20 秒的冷启动之后才会看到
   * 一句和 Node 版本毫无关系的原生模块崩溃（`NODE_MODULE_VERSION 137 vs 141`）。探测走 Env
   * Resolver，和 `cocos_doctor` / `cocos_create` 同一套候选顺序，所以三者不会各说各话。
   *
   * 解析器找不到任何可当基准的 DSH 运行时（`abiMatch === null`）时同样拒绝：没有基准就无从确认
   * ABI。这种环境里 `nodePath` 虽然是操作者显式给的，但「二进制能跑」和「原生模块加载得了」是
   * 两回事，放过去就是把一句冷启动之后的崩溃留给用户。
   *
   * @throws {DaemonStartError} 没有可用的 Node，或 ABI 与 DSH 自带运行时不一致，或找不到基准。
   */
  async #verifiedNodePath(): Promise<string> {
    const outcome = await resolveNode(this.#options.nodePath, NODE_PROBE_TIMEOUT_MS)
    const resolution = outcome.resolution
    if (resolution === null) {
      throw new DaemonStartError(outcome.error ?? 'Cannot find a usable Node runtime for the Cocos MCP server.', {
        projectPath: this.projectPath,
      })
    }
    if (resolution.abiMatch === null) {
      throw new DaemonStartError(
        'The Cocos MCP server was not started: no DSH-bundled Node runtime was found to serve as the ABI baseline, '
        + `so the ABI of ${resolution.path} (${resolution.abi ?? 'unknown'}) cannot be confirmed. `
        + 'Cocos native modules are built for the DSH-bundled Node 24 runtime. Run inside DSH, or set '
        + 'DSH_RUNTIME_DIR (or DSH_INSTALL_DIR) so its bundled Node can be located.',
        {
          projectPath: this.projectPath,
          nodePath: resolution.path,
          abi: resolution.abi,
        },
      )
    }
    if (resolution.abiMatch === false) {
      throw new DaemonStartError(
        `The Cocos MCP server was not started: Node at ${resolution.path} reports ABI ${resolution.abi}, `
        + `but Cocos native modules are built for ABI ${resolution.expectedAbi ?? 'the DSH-bundled runtime'}. `
        + 'Leave `nodePath` unset, or point it at the DSH-bundled Node 24 runtime.',
        {
          projectPath: this.projectPath,
          nodePath: resolution.path,
          abi: resolution.abi,
          expectedAbi: resolution.expectedAbi,
        },
      )
    }
    return resolution.path
  }

  /**
   * Poll the readiness probe until the asset database is readable.
   *
   * This closes the cold-start race: a freshly spawned server answers
   * `initialize` while the asset database is still importing, so the first real
   * call (`builder-build`, `scene-create`) would read a half-imported database —
   * observed as `Build parameter startScene("") validation failed` 5.6 s into a
   * build on a cold daemon, then succeeding on the second attempt 30 s later.
   *
   * The probe is a plain read-only tool call, so it neither triggers nor speeds
   * up the import; it only *observes* it. Its value is redefining "ready" from
   * "the HTTP server answered" to "the asset database answers", which is the
   * condition callers actually depend on.
   *
   * A budget of `0` skips the probe entirely (test hook).
   *
   * @param client — the client whose server just handshaked.
   * @param url — endpoint URL, for diagnostics.
   */
  async #waitForAssetDb(client: McpClient, url: string): Promise<void> {
    const budget = this.#options.readyProbeTimeoutMs ?? DEFAULT_READY_PROBE_TIMEOUT_MS
    if (budget <= 0) return

    const probe = this.#options.readyProbe ?? ((target: McpClient) => this.#probeAssetDb(target))
    const deadline = Date.now() + budget
    const probingStarted = Date.now()
    let lastError: string | undefined

    for (;;) {
      this.#readyProbeAttempts += 1
      let failure: string | undefined
      try {
        failure = await probe(client)
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
      }
      if (failure === undefined) {
        this.#readyProbeMs = Date.now() - probingStarted
        return
      }
      lastError = failure
      if (Date.now() >= deadline) break
      await new Promise<void>((resolve) => setTimeout(resolve, READY_PROBE_INTERVAL_MS).unref())
    }

    throw new DaemonStartError(
      `The Cocos MCP server for this project answered the handshake but its asset database did not become `
      + `readable within ${Math.round(budget / 1000)}s (${this.#readyProbeAttempts} probe(s)). `
      + `Last probe error: ${lastError ?? 'unknown'}. A call issued now would read a half-imported `
      + 'database, so the daemon is reported as failed instead. Check the server log for import errors.',
      {
        projectPath: this.projectPath,
        url,
        readyProbeAttempts: this.#readyProbeAttempts,
        logTail: this.#logTail.slice(-40),
      },
    )
  }

  /**
   * The default readiness probe: read the asset-database root.
   *
   * Returns `undefined` when the database is ready, or a human-readable reason
   * when it is not. Two independent conditions must hold:
   *
   * 1. the call succeeds and reports `imported: true`;
   * 2. the reported `file` is *this* project's `assets` directory.
   *
   * Condition 2 is what catches a daemon serving a different project: it would
   * answer 200 with another project's path. Comparing paths keeps a misrouted
   * daemon from silently mutating the wrong project.
   */
  async #probeAssetDb(client: McpClient): Promise<string | undefined> {
    const outcome = await client.callTool(READY_PROBE_TOOL, { ...READY_PROBE_ARGS })
    if (!outcome.ok) {
      return `asset database not readable yet (code ${String(outcome.code)}: ${outcome.reason ?? outcome.text.slice(0, 200)})`
    }
    const data = outcome.data
    if (typeof data !== 'object' || data === null) {
      return `${READY_PROBE_TOOL} returned no asset information`
    }
    const record = data as { imported?: unknown; file?: unknown }
    if (record.imported !== true) {
      return 'the asset database root is not imported yet'
    }
    if (typeof record.file !== 'string') {
      return `${READY_PROBE_TOOL} did not report the database path`
    }
    const reported = resolvePath(record.file).toLowerCase()
    const expected = resolvePath(this.projectPath, 'assets').toLowerCase()
    if (reported !== expected) {
      return `this server serves a different project (its asset database is ${record.file}, expected ${expected})`
    }
    return undefined
  }

  /**
   * Poll `initialize` until the server answers or the budget expires.
   *
   * The cold start spends its time in engine init and scene-worker startup
   * (measured 30-40 s), so a single long request would race the OS connect
   * timeout; short polls with a fixed interval are more predictable.
   */
  async #waitForHandshake(
    child: ChildProcess,
    client: McpClient,
    url: string,
    reason: string,
  ): Promise<void> {
    const timeoutMs = this.#options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    let lastError: unknown

    // 进程没了要立刻知道，不能等正在进行的这一次 initialize 轮询自己超时（最长 15 秒）。
    // spawn 失败（可执行文件跑不起来、工作目录不存在）只有 `error`，不一定有 `exit`：以前
    // 只盯 `exit`，这种情况要空转到启动预算耗尽，最后报的还是「initialize 没应答」，操作系统
    // 的真实原因被盖掉。
    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      rejectGone(new DaemonStartError(
        `The Cocos MCP server exited before it was ready (code ${String(code)}, `
        + `signal ${String(signal)}). Last output: ${this.#logTail.slice(-8).join(' | ') || '(none)'}`,
        { projectPath: this.projectPath, url, exitCode: code, logTail: this.#logTail.slice(-40) },
      ))
    }
    const onError = (error: Error): void => {
      rejectGone(new DaemonStartError(
        `The Cocos MCP server could not be spawned: ${error.message} (working directory ${this.projectPath}). `
        + 'Check that the project directory exists and that the configured `nodePath` is an executable.',
        { projectPath: this.projectPath, url, spawnError: error.message, logTail: this.#logTail.slice(-40) },
      ))
    }
    let rejectGone: (error: DaemonStartError) => void = () => undefined
    const gone = new Promise<never>((_resolve, reject) => { rejectGone = reject })
    // 握手成功之后进程才退出时，没人再等 `gone`；先接住，免得变成 unhandledRejection。
    gone.catch(() => undefined)
    child.once('exit', onExit)
    child.once('error', onError)

    try {
      while (Date.now() < deadline) {
        try {
          await Promise.race([
            client.initialize(Math.min(15_000, Math.max(1_000, deadline - Date.now()))),
            gone,
          ])
          return
        } catch (error) {
          // The process itself is gone: that is the reason, not a refused connection.
          if (error instanceof DaemonStartError) throw error
          lastError = error
          // A refused connection is expected while the engine boots; keep polling.
          await new Promise<void>((resolve) => setTimeout(resolve, 750).unref())
        }
      }
      throw new DaemonStartError(
        `The Cocos MCP server for this project did not answer initialize within ${Math.round(timeoutMs / 1000)}s `
        + `(${reason}). Last error: ${lastError instanceof Error ? lastError.message : String(lastError)}. `
        + 'Cold start normally takes 30-40s (the first start after a fresh install takes 60-100s); if it keeps '
        + 'timing out, check that the engine SDK is built and that the CLI runs under Node 24.',
        { projectPath: this.projectPath, url, timeoutMs, logTail: this.#logTail.slice(-40) },
      )
    } finally {
      child.off('exit', onExit)
      child.off('error', onError)
    }
  }

  /** Buffer the child's output, keeping only the last {@link LOG_TAIL_LINES} lines. */
  #attachLogs(child: ChildProcess, spawnedAt: number): void {
    const push = (chunk: Buffer): void => {
      const lines = stripAnsi(chunk.toString('utf8')).split(/\r?\n/)
      for (const line of lines) {
        const trimmed = line.trimEnd()
        if (trimmed === '') continue
        this.#logTail.push(trimmed)
      }
      if (this.#logTail.length > LOG_TAIL_LINES) {
        this.#logTail.splice(0, this.#logTail.length - LOG_TAIL_LINES)
      }
    }
    child.stdout?.on('data', push)
    child.stderr?.on('data', push)
    child.once('error', (error) => {
      this.#lastError = `spawn failed: ${error.message}`
    })
    child.once('exit', (code, signal) => {
      // #fail() 是异步杀进程的，被丢弃的旧进程晚到的 exit 不能影响已经换过的新实例。
      if (this.#running?.child !== child) return
      // Unexpected exit while serving: the process is gone, so future calls must restart.
      if (this.#state === 'ready' || this.#state === 'busy' || this.#state === 'starting') {
        this.#fail(`the MCP server exited unexpectedly (code ${String(code)}, signal ${String(signal)})`)
      }
      // 父进程一退出，`taskkill /T` 就找不到它的子树了：按 ParentProcessId 把它留下的子孙收掉。
      // 正常 stop() 走的是 taskkill /T，这里多半一个都找不到，代价只是一次 WMI 查询。
      void this.#reapOrphans(child.pid, spawnedAt)
    })
  }

  /** daemon 退出后收掉它留下的子孙；结果只记进日志尾巴，不影响状态机，也不抛。 */
  async #reapOrphans(pid: number | undefined, spawnedAt: number): Promise<void> {
    if (pid === undefined) return
    try {
      const reaped = await killOrphanedDescendants(pid, spawnedAt)
      if (reaped.killed.length > 0) {
        this.#logTail.push(`[daemon] reaped ${reaped.killed.length} orphaned process(es) left by pid ${pid}: ${reaped.killed.join(', ')}`)
      }
      for (const failure of reaped.failed) this.#logTail.push(`[daemon] ${failure}`)
    } catch (error) {
      this.#logTail.push(`[daemon] could not reap the processes left by pid ${pid}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Transition to `failed`, recording the reason and refunding a long uptime's budget. */
  #fail(message: string): void {
    this.#lastError = message
    const running = this.#running
    this.#running = undefined
    // 调用超时或被取消也会走到这里，但进程还活着、还在跑那次构建：不杀掉它，下一次调用
    // 就会在同一个项目上再拉起一个编辑器，两个实例抢同一份 temp/ 和 library/。
    if (running !== undefined && running.child.exitCode === null && running.child.signalCode === null) {
      void killProcessTree(running.child)
    }
    // A server that served fine for a while and then died is a fresh incident.
    if (this.#readySince !== 0 && Date.now() - this.#readySince > HEALTHY_RESET_MS) {
      this.#restarts = 0
    }
    this.#readySince = 0
    this.#setState('failed')
  }

  /** Set the state and its timestamp. */
  #setState(state: DaemonState): void {
    if (this.#state === state) return
    this.#state = state
    this.#stateSince = Date.now()
  }

  /**
   * Stop the server and kill the process tree.
   *
   * Idempotent: concurrent callers await the same teardown. On Windows the kill
   * uses `taskkill /T /F` because the CLI leaves a scene worker behind otherwise.
   */
  async stop(): Promise<void> {
    this.#generation += 1
    const inProgress = this.#stopping
    if (inProgress !== undefined) return inProgress

    const running = this.#running
    if (running === undefined) {
      this.#setState('idle')
      return
    }

    this.#setState('stopping')
    const teardown = (async (): Promise<void> => {
      try {
        await killProcessTree(running.child)
      } finally {
        this.#running = undefined
        this.#inflight = 0
        this.#readySince = 0
        this.#lastContact = 0
        this.#setState('idle')
        this.#stopping = undefined
      }
    })()
    this.#stopping = teardown
    return teardown
  }

  /** Restart unconditionally, resetting the restart budget. */
  async restart(): Promise<DaemonStatus> {
    await this.stop()
    this.#restarts = 0
    this.#lastError = undefined
    await this.ensureRunning('restart')
    return this.status()
  }
}

/**
 * 注册表的键：分隔符、尾斜杠、大小写都不影响身份（与 `gating/store.ts` 的
 * `workspaceKey` 同一条规则），相对路径按进程 cwd 补全。
 *
 * 不规范化的后果是同一个项目起两个 `start-mcp-server`：`cocos_create` 回填的是
 * `E:\x\MyGame`，模型按示例传 `e:/x/MyGame/` 时就多出一个 daemon，
 * `cocos_mcp_status` 还报 "0 daemon(s) known"。
 */
function registryKey(projectPath: string): string {
  return resolvePath(projectPath).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * Registry of daemons keyed by absolute project path.
 *
 * The plugin holds one registry; tools resolve their daemon from the project
 * path in their arguments, so several projects can be served in one session.
 */
export class DaemonRegistry {
  readonly #daemons = new Map<string, CocosDaemon>()
  readonly #defaults: Omit<DaemonOptions, 'projectPath'>

  constructor(defaults: Omit<DaemonOptions, 'projectPath'> = {}) {
    this.#defaults = defaults
  }

  /** Get or create the daemon for a project path. */
  get(projectPath: string, overrides: Partial<Omit<DaemonOptions, 'projectPath'>> = {}): CocosDaemon {
    const key = registryKey(projectPath)
    const existing = this.#daemons.get(key)
    if (existing !== undefined) return existing
    const daemon = new CocosDaemon({ ...this.#defaults, ...overrides, projectPath })
    this.#daemons.set(key, daemon)
    return daemon
  }

  /** The daemon registered for a project path, when one exists; creates nothing. */
  find(projectPath: string): CocosDaemon | undefined {
    return this.#daemons.get(registryKey(projectPath))
  }

  /** Every daemon this registry created. */
  entries(): CocosDaemon[] {
    return [...this.#daemons.values()]
  }

  /** Snapshot of every known daemon. */
  statuses(): DaemonStatus[] {
    return this.entries().map((daemon) => daemon.status())
  }

  /** Stop every daemon, tolerating individual failures. */
  async stopAll(): Promise<void> {
    const all = this.entries()
    this.#daemons.clear()
    await Promise.all(all.map(async (daemon) => {
      try {
        await daemon.stop()
      } catch {
        // Teardown must not throw during plugin disposal.
      }
    }))
  }
}

export { McpRpcError }
