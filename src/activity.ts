/**
 * 工作区活动状态：哪些工作区现在有会话在跑。
 *
 * 手机壳的渐变描边在「本工作区有会话正在运行」时转起来，像跑马灯。判定的粒度是
 * **工作区**，不是会话也不是项目：同一个工作区可以同时开好几个会话，只要有一个在跑，
 * 这个工作区就是活动的；别的工作区的会话跑得再欢也不该让这一屏转起来。
 *
 * 数据来自宿主的 `agent/status` 事件（`idle` ⇄ `running`）。事件只给 agent，工作区要
 * 自己从会话头的 `cwd` 上取——这和 `gating/gate.ts` 里工具开关的判定是同一套口径，
 * 两边都按 `workspaceKey()` 归一化，否则同一台机器上的大小写、斜杠方向、结尾斜杠
 * 会让「面板认为的工作区」和「gate 认为的工作区」对不上。
 *
 * 子 agent 的会话头上带着与父相同的 `cwd`，所以父子天然落在同一个工作区里，不需要
 * 沿 lineage 复制状态。
 *
 * @module dsh-cocos-workbench/activity
 */

import { workspaceKey } from './gating/store.js'

/** 这个模块从 Cordis `Agent` 上读到的部分。 */
interface AgentLike {
  readonly status?: string
  readonly session?: {
    readonly header?: {
      readonly cwd?: string
    }
  }
}

/** 一个工作区的活动快照。 */
export interface WorkspaceActivity {
  /** 归一化后的工作区键；没有 `cwd` 的会话不进这里。 */
  readonly key: string
  /** 这个工作区里正在跑的会话数。 */
  readonly running: number
}

/** 活动状态的订阅者。 */
export type ActivityListener = (activity: WorkspaceActivity) => void

export interface ActivityTracker {
  /** 某个工作区现在有没有会话在跑。 */
  isRunning(key: string): boolean
  /** 一个工作区里正在跑的会话数。 */
  runningCount(key: string): number
  /**
   * 一个会话属于哪个工作区。
   *
   * 只有「这个插件见过、且它的会话头带 cwd」的会话才答得上来。壳连流时带的 `sid`
   * 就是会话 id，靠它把「这一屏是哪个工作区的」定下来。
   */
  workspaceOfSession(sessionId: string): string | undefined
  /**
   * 订阅活动变化。
   *
   * 只在「某个工作区的活动状态真的翻转」时回调，不是每次 `agent/status` 都回：
   * 一个工作区开着三个会话，第一个开始跑的时候翻一次，另外两个再开始跑不该再翻。
   * 返回退订函数。
   */
  subscribe(listener: ActivityListener): () => void
  /** 当前所有活动工作区的快照，供刚连上的壳一次性对齐。 */
  snapshot(): WorkspaceActivity[]
  dispose(): void
}

/** 从会话头上取工作区键；取不到就是 `undefined`，这种会话不参与判定。 */
function workspaceOf(agent: AgentLike): string | undefined {
  const cwd = agent.session?.header?.cwd
  if (typeof cwd !== 'string' || cwd === '') return undefined
  return workspaceKey(cwd)
}

/**
 * 建一个追踪器，并挂到宿主的 `agent/status` 事件上。
 *
 * @param ctx - 插件的 Cordis context。
 * @param options.warn - 警告出口；监听失败不该让插件起不来。
 * @param options.seed - 已知的 agent（宿主的注册表），用于补上插件加载前就已在跑的会话。
 */
export function installActivityTracker(
  ctx: { on?: (event: never, handler: never) => unknown; get?: (name: string) => unknown },
  options: { warn?: (message: string) => void; seed?: readonly unknown[] } = {},
): ActivityTracker {
  const warn = options.warn ?? (() => {})

  /** 每个工作区里正在跑的会话数。为 0 的条目直接删掉，不留空壳。 */
  const runningByWorkspace = new Map<string, number>()
  /**
   * 会话 id → 工作区键。
   *
   * 空闲（idle）的会话也留着：壳随时会连上来，那时要能立刻答出「这一屏属于哪个
   * 工作区」，否则刚打开面板的一瞬间描边会先停一下再转。会话被销毁（disposed）
   * 才删，不然这张表会一直长。
   */
  const workspaceBySession = new Map<string, string>()
  /**
   * 正在跑的会话。
   *
   * 去重必须看这个集合，不能看 `workspaceBySession`：那个映射在会话停下之后还留着，
   * 拿它判重会让「跑 → 停 → 再跑」的第二次开始被当成重复事件吞掉，描边就再也不转了。
   */
  const runningSessions = new Set<string>()
  const listeners = new Set<ActivityListener>()

  function sessionIdOf(agent: AgentLike): string | undefined {
    const id = (agent as { id?: unknown }).id
    return typeof id === 'string' && id !== '' ? id : undefined
  }

  function publish(key: string): void {
    const running = runningByWorkspace.get(key) ?? 0
    for (const listener of listeners) {
      try {
        listener({ key, running })
      } catch (error) {
        warn(`activity listener failed: ${String(error)}`)
      }
    }
  }

  /** 记下一个会话开始跑。 */
  function markRunning(agent: unknown): void {
    if (agent === null || typeof agent !== 'object') return
    const like = agent as AgentLike
    const key = workspaceOf(like)
    if (key === undefined) return
    const sessionId = sessionIdOf(like)
    if (sessionId === undefined) return
    // 同一个会话重复报 running（重连、重放）不能把计数抬高。
    if (runningSessions.has(sessionId)) {
      // 但它可能换了工作区（resume 到别的目录）：那样得先把旧的退掉。
      const previous = workspaceBySession.get(sessionId)
      if (previous !== undefined && previous !== key) {
        runningSessions.delete(sessionId)
        decrement(previous, sessionId, false)
        workspaceBySession.set(sessionId, key)
        runningSessions.add(sessionId)
        const before = runningByWorkspace.get(key) ?? 0
        runningByWorkspace.set(key, before + 1)
        if (before === 0) publish(key)
      }
      return
    }
    workspaceBySession.set(sessionId, key)
    runningSessions.add(sessionId)
    const before = runningByWorkspace.get(key) ?? 0
    runningByWorkspace.set(key, before + 1)
    if (before === 0) publish(key)
  }

  /** 记下一个会话停了；`remove` 为真时连映射一起清掉（agent 已销毁）。 */
  function decrement(key: string, sessionId: string, remove: boolean): void {
    runningSessions.delete(sessionId)
    const before = runningByWorkspace.get(key) ?? 0
    if (before <= 1) {
      runningByWorkspace.delete(key)
      if (before === 1) publish(key)
    } else {
      runningByWorkspace.set(key, before - 1)
    }
    if (remove) workspaceBySession.delete(sessionId)
  }

  /** 记下一个会话停了。 */
  function markIdle(agent: unknown): void {
    if (agent === null || typeof agent !== 'object') return
    const sessionId = sessionIdOf(agent as AgentLike)
    if (sessionId === undefined) return
    if (!runningSessions.has(sessionId)) return
    const key = workspaceBySession.get(sessionId)
    if (key === undefined) return
    decrement(key, sessionId, false)
  }

  /** 会话没了：不管它当时是什么状态，都把占着的计数退回去。 */
  function forget(agent: unknown): void {
    if (agent === null || typeof agent !== 'object') return
    const sessionId = sessionIdOf(agent as AgentLike)
    if (sessionId === undefined) return
    const key = workspaceBySession.get(sessionId)
    if (key === undefined) return
    decrement(key, sessionId, true)
  }

  /** 按 agent 当前的 `status` 对齐一次（补种子、兜底漏掉的事件）。 */
  function sync(agent: unknown): void {
    if (agent === null || typeof agent !== 'object') return
    const like = agent as AgentLike
    if (like.status === 'running') markRunning(like)
    else markIdle(like)
  }

  const disposers: Array<() => void> = []
  // 存到局部变量再判：直接对 `ctx.on` 做 `typeof` 收窄，后面每处调用仍会被
  // 当成可能为 undefined（可选属性的收窄不会穿过闭包）。
  const listen = ctx.on
  if (typeof listen === 'function') {
    const hook = (event: string, handler: (...args: any[]) => any): void => {
      try {
        const dispose = listen(event as never, handler as never)
        if (typeof dispose === 'function') disposers.push(dispose as () => void)
      } catch (error) {
        warn(`could not listen for ${event}: ${String(error)}`)
      }
    }
    // 宿主把 agent 融在 payload 上，所以读 `payload.agent`，payload 本身没有 scope。
    hook('agent/status', (payload: { agent?: unknown; status?: string }) => {
      if (payload?.status === 'running') markRunning(payload?.agent)
      else markIdle(payload?.agent)
    })
    hook('agent/created', (payload: { agent?: unknown }) => {
      sync(payload?.agent)
    })
    hook('agent/disposed', (payload: { agent?: unknown }) => {
      forget(payload?.agent)
    })
  }

  // 插件加载之前就已经在跑的会话不会再有 created 事件，只能问注册表要一次。
  const seed = options.seed
    ?? (() => {
      try {
        const registry = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        const listed = (registry as { list?: () => unknown } | undefined)?.list?.()
        return Array.isArray(listed) ? listed : []
      } catch {
        return []
      }
    })()
  for (const agent of seed) sync(agent)

  return {
    isRunning(key: string): boolean {
      return (runningByWorkspace.get(key) ?? 0) > 0
    },
    runningCount(key: string): number {
      return runningByWorkspace.get(key) ?? 0
    },
    workspaceOfSession(sessionId: string): string | undefined {
      return workspaceBySession.get(sessionId)
    },
    subscribe(listener: ActivityListener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    snapshot(): WorkspaceActivity[] {
      return [...runningByWorkspace].map(([key, running]) => ({ key, running }))
    },
    dispose(): void {
      for (const dispose of disposers.splice(0)) {
        try {
          dispose()
        } catch {
          // 已经没了的监听不需要收尾。
        }
      }
      listeners.clear()
      runningByWorkspace.clear()
      runningSessions.clear()
      workspaceBySession.clear()
    },
  }
}

/** 进程里唯一那个追踪器。 */
let active: ActivityTracker | undefined

/** 装上追踪器；重复调用会先拆掉旧的。 */
export function installActivity(
  ctx: Parameters<typeof installActivityTracker>[0],
  options?: Parameters<typeof installActivityTracker>[1],
): ActivityTracker {
  active?.dispose()
  active = installActivityTracker(ctx, options)
  return active
}

/** 当前装着的追踪器，插件没加载时是 `undefined`。 */
export function getActivity(): ActivityTracker | undefined {
  return active
}

/** 拆掉追踪器。 */
export function disposeActivity(): void {
  active?.dispose()
  active = undefined
}
