#!/usr/bin/env node
/**
 * `src/activity.ts` 的回归：工作区活动追踪。
 *
 * 这一层决定手机壳的渐变描边转不转，判错的后果是「用户在别的项目里干活，这个
 * 面板的描边一直在转」或者「本工作区明明在跑却不动」。所以重点不是「能记下状态」，
 * 而是三条容易写错的语义：
 *
 *   1. 跨工作区隔离——别的目录里的会话不能点亮这一屏；
 *   2. 跑 → 停 → 再跑——第二次必须重新翻转（去重看错了集合就会永久吞掉）；
 *   3. 多会话计数——同一工作区开三个会话，只有第一次开始和最后一次结束才翻转。
 *
 * 用假的 ctx 直接驱动，不需要宿主：`installActivityTracker` 只依赖 `ctx.on` 和
 * `ctx.get('agents').list()` 两样东西。
 */

import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const pluginRoot = join(import.meta.dirname, '..')
const mod = await import(pathToFileURL(join(pluginRoot, 'lib', 'activity.js')).href)
const { installActivityTracker } = mod

let passed = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`PASS  ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.log(`FAIL  ${name} — ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 造一个假 agent。`cwd` 决定它属于哪个工作区。 */
function agent(id, cwd, status = 'idle') {
  return { id, status, session: { header: { cwd } } }
}

/** 造一个假 ctx，`on` 记下处理器，测试里直接触发。 */
function fakeCtx(seedAgents = []) {
  const handlers = new Map()
  const ctx = {
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {
        const current = handlers.get(event) ?? []
        handlers.set(event, current.filter((entry) => entry !== handler))
      }
    },
    get(name) {
      if (name !== 'agents') return undefined
      return { list: () => seedAgents }
    },
  }
  return {
    ctx,
    emit(event, payload) {
      for (const handler of handlers.get(event) ?? []) handler(payload)
    },
    handlerCount(event) {
      return (handlers.get(event) ?? []).length
    },
  }
}

const WS_A = 'e:/a08_aigc/game/opencocos/dsh-cocos-workbench'
const WS_B = 'e:/a08_aigc/game/other-project'

// ── 1. 跨工作区隔离 ────────────────────────────────────────────────
check('A1 别的工作区的会话跑起来，不影响本工作区', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  emit('agent/status', { agent: agent('s1', WS_B), status: 'running' })
  assert.equal(tracker.isRunning(WS_A), false, 'A 工作区不该被 B 的会话点亮')
  assert.equal(tracker.isRunning(WS_B), true, 'B 工作区应该亮起')
  tracker.dispose()
})

check('A2 两个工作区各自独立计数', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  emit('agent/status', { agent: agent('s2', WS_B), status: 'running' })
  assert.equal(tracker.runningCount(WS_A), 1)
  assert.equal(tracker.runningCount(WS_B), 1)
  emit('agent/status', { agent: agent('s1', WS_A), status: 'idle' })
  assert.equal(tracker.isRunning(WS_A), false, 'A 停了')
  assert.equal(tracker.isRunning(WS_B), true, 'B 还在跑')
  tracker.dispose()
})

// ── 2. 跑 → 停 → 再跑 ──────────────────────────────────────────────
check('A3 同一个会话停掉之后再跑，必须重新翻转（描边要能再次亮起）', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  const flips = []
  tracker.subscribe((activity) => flips.push(`${activity.key}:${activity.running}`))

  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  emit('agent/status', { agent: agent('s1', WS_A), status: 'idle' })
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })

  assert.deepEqual(flips, [`${WS_A}:1`, `${WS_A}:0`, `${WS_A}:1`], '应当是 亮→灭→亮 三次翻转')
  assert.equal(tracker.isRunning(WS_A), true, '最后应该是在跑')
  tracker.dispose()
})

check('A4 同一状态重复上报不会重复翻转', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  const flips = []
  tracker.subscribe((activity) => flips.push(`${activity.running}`))
  // 重连、重放事件：同一个会话连报三次 running。
  for (let index = 0; index < 3; index += 1) {
    emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  }
  assert.deepEqual(flips, ['1'], '只该翻转一次')
  assert.equal(tracker.runningCount(WS_A), 1, '计数不该被抬高')
  tracker.dispose()
})

// ── 3. 多会话计数 ──────────────────────────────────────────────────
check('A5 同一工作区三个会话，只有第一个开始和最后一个结束才翻转', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  const flips = []
  tracker.subscribe((activity) => flips.push(`${activity.running}`))

  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  emit('agent/status', { agent: agent('s2', WS_A), status: 'running' })
  emit('agent/status', { agent: agent('s3', WS_A), status: 'running' })
  assert.deepEqual(flips, ['1'], '后两个开始不该再翻转')

  emit('agent/status', { agent: agent('s1', WS_A), status: 'idle' })
  emit('agent/status', { agent: agent('s2', WS_A), status: 'idle' })
  assert.deepEqual(flips, ['1'], '还有 s3 在跑，不该翻转')
  assert.equal(tracker.runningCount(WS_A), 1)

  emit('agent/status', { agent: agent('s3', WS_A), status: 'idle' })
  assert.deepEqual(flips, ['1', '0'], '最后一个停下才翻转')
  tracker.dispose()
})

// ── 4. 会话销毁 ────────────────────────────────────────────────────
check('A6 会话在跑的时候被销毁，计数要退回去', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  assert.equal(tracker.isRunning(WS_A), true)
  emit('agent/disposed', { agent: agent('s1', WS_A) })
  assert.equal(tracker.isRunning(WS_A), false, '销毁后不该还亮着')
  assert.equal(tracker.runningCount(WS_A), 0)
  tracker.dispose()
})

check('A7 空闲会话被销毁不影响计数', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  emit('agent/status', { agent: agent('s2', WS_A), status: 'idle' })
  emit('agent/disposed', { agent: agent('s2', WS_A) })
  assert.equal(tracker.runningCount(WS_A), 1, 's1 还在跑')
  tracker.dispose()
})

// ── 5. 会话 → 工作区 ───────────────────────────────────────────────
check('A8 空闲的会话也要答得出所属工作区（壳随时会连上来）', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  emit('agent/status', { agent: agent('s1', WS_A), status: 'idle' })
  assert.equal(tracker.workspaceOfSession('s1'), WS_A, '停下之后映射还得留着')
  tracker.dispose()
})

check('A9 销毁之后就不该再认这个会话', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  // 先进表（跑一次再停），再销毁——只看 disposed 有没有把归属清掉。
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  emit('agent/status', { agent: agent('s1', WS_A), status: 'idle' })
  assert.equal(tracker.workspaceOfSession('s1'), WS_A)
  emit('agent/disposed', { agent: agent('s1', WS_A) })
  assert.equal(tracker.workspaceOfSession('s1'), undefined)
  tracker.dispose()
})

check('A9b 从没跑过的会话不进归属表（省内存，也不影响判定）', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  // 只报 idle：没有任何东西可记，壳连上来会得到「不属于任何工作区」，
  // 于是保持不转——这本来就是这个状态的正确表现。
  emit('agent/status', { agent: agent('s1', WS_A), status: 'idle' })
  assert.equal(tracker.workspaceOfSession('s1'), undefined)
  assert.equal(tracker.isRunning(WS_A), false)
  // 它一旦真的开始跑，归属就有了，翻转照常发生。
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  assert.equal(tracker.workspaceOfSession('s1'), WS_A)
  assert.equal(tracker.isRunning(WS_A), true)
  tracker.dispose()
})

// ── 6. 工作区归一化 ────────────────────────────────────────────────
check('A10 同一路径的不同写法算同一个工作区（大小写、斜杠方向、结尾斜杠）', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  emit('agent/status', { agent: agent('s1', 'E:\\A08_AIGC\\game\\Other\\'), status: 'running' })
  assert.equal(tracker.isRunning('e:/a08_aigc/game/other'), true, '归一化之后应当命中')
  tracker.dispose()
})

// ── 7. 补种子 ──────────────────────────────────────────────────────
check('A11 插件加载前就在跑的会话，靠种子补上', () => {
  const { ctx } = fakeCtx([agent('s1', WS_A, 'running'), agent('s2', WS_B, 'idle')])
  const tracker = installActivityTracker(ctx)
  assert.equal(tracker.isRunning(WS_A), true, '种子里的 running 要认')
  assert.equal(tracker.isRunning(WS_B), false, '种子里的 idle 不算')
  tracker.dispose()
})

check('A12 种子里没有 cwd 的会话被忽略，不会把 undefined 当成工作区', () => {
  const { ctx } = fakeCtx([{ id: 's1', status: 'running' }])
  const tracker = installActivityTracker(ctx)
  assert.deepEqual(tracker.snapshot(), [], '没有 cwd 就不进表')
  tracker.dispose()
})

// ── 8. 换工作区 ────────────────────────────────────────────────────
check('A13 同一个会话换到别的工作区（resume 到别的目录），旧的要退掉', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  // 同一个 id 报了一个新的 cwd。
  emit('agent/status', { agent: agent('s1', WS_B), status: 'running' })
  assert.equal(tracker.isRunning(WS_A), false, '旧工作区要退掉')
  assert.equal(tracker.isRunning(WS_B), true, '新工作区要亮起')
  assert.equal(tracker.workspaceOfSession('s1'), WS_B)
  tracker.dispose()
})

// ── 9. dispose ─────────────────────────────────────────────────────
check('A14 dispose 之后不再响应事件，订阅者也被清掉', () => {
  const { ctx, emit } = fakeCtx()
  const tracker = installActivityTracker(ctx)
  let calls = 0
  tracker.subscribe(() => {
    calls += 1
  })
  tracker.dispose()
  emit('agent/status', { agent: agent('s1', WS_A), status: 'running' })
  assert.equal(calls, 0, 'dispose 之后不该再回调')
  assert.equal(tracker.isRunning(WS_A), false, 'dispose 之后不该再记状态')
})

check('A15 ctx 没有 on 时不抛异常（降级成永远不活动）', () => {
  const tracker = installActivityTracker({})
  assert.equal(tracker.isRunning(WS_A), false)
  tracker.dispose()
})

// ── 10. 源码约定 ───────────────────────────────────────────────────
check('A16 工作区键必须复用 gating/store 的 workspaceKey，不能自己写一套', () => {
  const source = readFileSync(join(pluginRoot, 'src', 'activity.ts'), 'utf8')
  assert.match(source, /import \{ workspaceKey \} from '\.\/gating\/store\.js'/, '应当 import 共享的 workspaceKey')
  // 自己写归一化就会和 gate 的口径分叉。
  assert.doesNotMatch(source, /toLowerCase\(\)/, '不该在 activity 里另写一遍归一化')
})

check('A17 壳监听 activity 事件，并按 running 切 data-running', () => {
  const source = readFileSync(join(pluginRoot, 'src', 'preview', 'device.ts'), 'utf8')
  assert.match(source, /"activity"/, 'SSE 监听列表里要有 activity')
  assert.match(source, /type === "activity"/, '要有处理分支')
  assert.match(source, /data-running/, '要按活动状态切属性')
})

console.log('')
if (failures.length > 0) {
  console.log(`${passed}/${passed + failures.length} checks passed, ${failures.length} failed`)
  for (const failure of failures) {
    console.log(`\n${failure.name}`)
    console.log(failure.error instanceof Error ? failure.error.stack : String(failure.error))
  }
  process.exitCode = 1
} else {
  console.log(`${passed}/${passed} checks passed`)
}
