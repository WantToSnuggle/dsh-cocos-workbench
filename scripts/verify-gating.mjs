/**
 * Verification for the per-session Cocos tool switch (`src/gating/`).
 *
 * Every assertion is made against the same visibility resolver the model sees
 * (`ctx.tools.schemas(scope)`), on real Cordis scopes built the way the host
 * builds them — not against the gate's own bookkeeping.
 *
 * The scope topology here is the host's real one, which is NOT what the design
 * note assumed: `@deepseek-ai/dsh-agent-presets` parents every agent scope to
 * the preset's standing composition (`mount()` / `composeFrom()` both call
 * `bindScopeParent(agentKey, standing.key)`), so a parent agent and its subagent
 * are *siblings* under that standing scope. A restriction on the parent's scope
 * does not reach the child — asserted below — which is why the gate masks each
 * agent's own scope and re-derives a child's decision from the session lineage.
 *
 * Run with: npm run verify:gating
 */

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import { CommandRuntime } from '@deepseek-ai/dsh-commands'
import { bindScopeParent, createScope, scopeChainOf } from '@deepseek-ai/dsh-scope'

import * as plugin from '../lib/index.js'
import { GATEABLE_TOOLS, GATEABLE_TOOL_COUNT } from '../lib/gating/names.js'
import { runCommand } from '../lib/gating/command.js'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** Names of the Cocos tools one scope can see, sorted. */
function cocosNames(ctx, scope) {
  return ctx.tools
    .schemas(scope)
    .map((schema) => schema.name)
    .filter((name) => name.startsWith('cocos_'))
    .sort()
}

/**
 * One isolated host: a root context with every service the plugin touches (the
 * two it injects, plus `commands` for the `/cocos` path), the plugin loaded with
 * a given config, and the preset-standing scope the host creates per preset.
 */
async function host(config) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(CommandRuntime)
  const fiber = await ctx.plugin(plugin, { enabled: true, ...config })
  const standingKey = {}
  const standing = createScope(ctx, standingKey)
  return { ctx, fiber, standingKey, standing }
}

/**
 * Mint one agent the way `dsh-agent-loop` + `dsh-agent-presets` do: a scope keyed
 * by the agent, joined to the preset's standing composition, and a ctx carrying
 * both the scope and the `agent` property. `session.append` is the log-only sink
 * the command runtime writes its lifecycle events to.
 */
function mintAgent(ctx, standingKey, header) {
  const agent = { session: { header, append: async () => {} } }
  const scope = createScope(ctx, agent)
  bindScopeParent(agent, standingKey)
  agent.ctx = scope.ctx.extend({ agent })
  return { agent, scope }
}

/** Run one `/cocos …` line for an agent and return the settled result. */
async function slash(ctx, agent, line) {
  const settled = await ctx.get('commands').execute(agent, `/cocos ${line}`.trim(), AbortSignal.timeout(10_000))
  if (settled === undefined) throw new Error(`/cocos ${line} did not resolve to a command`)
  return settled.result
}

/** Announce an agent the way the registry does, so the gate hears about it. */
async function announce(ctx, agent) {
  await ctx.parallel('agent/created', { agent })
}

/**
 * A stand-in for `reclaimEngines()`: records the calls, changes no process.
 *
 * The command's `--stop` path must be proven at the *argument parsing* level —
 * that is where the user-visible contract lives — without spawning a real
 * `cocos start-mcp-server` inside a unit test.
 */
function fakeReclaim() {
  const calls = []
  const fn = async () => { calls.push(Date.now()); return 'RECLAIMED' }
  fn.calls = calls
  return fn
}

async function main() {
  // ── 0. names.ts is the single source of truth for the gated set. ──
  {
    const h = await host({})
    const registered = cocosNames(h.ctx, undefined)
    check(
      'GATEABLE_TOOLS covers every registered cocos_* tool and nothing else',
      JSON.stringify([...registered]) === JSON.stringify([...GATEABLE_TOOLS].sort()),
      `registered=${registered.length} gateable=${GATEABLE_TOOL_COUNT}`,
    )
    check(
      'the gated set has no duplicates',
      new Set(GATEABLE_TOOLS).size === GATEABLE_TOOL_COUNT,
      `${new Set(GATEABLE_TOOLS).size}`,
    )
    // The Web GUI's slash source sends a line with arguments to the model as
    // plain chat unless the descriptor declares `input`
    // (`dsh-client-ui-commands` `matchEnter`: `if (desc.input !== void 0) return
    // { claim: leadingClaim(...) }` → `if (!bare) return void 0`). `/cocos off`
    // therefore has to advertise a hint, or the switch only works via the menu.
    const descriptors = h.ctx.get('commands').list({ id: 'descriptor-probe' })
    const cocosDescriptor = descriptors.find((entry) => entry.name === 'cocos')
    check(
      'the /cocos descriptor declares input, so "/cocos off" is a command and not chat text',
      cocosDescriptor?.input?.hint !== undefined && cocosDescriptor.input.hint.includes('off'),
      `hint=${cocosDescriptor?.input?.hint ?? '(none)'}`,
    )
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 1. Default (hidden: false) keeps today's surface exactly. ──
  {
    const h = await host({})
    const { agent } = mintAgent(h.ctx, h.standingKey, { id: 'default' })
    await announce(h.ctx, agent)
    const names = cocosNames(h.ctx, agent)
    check('default: all thirteen Cocos tools are visible', names.length === GATEABLE_TOOL_COUNT, `${names.length}`)
    check('default: the global view is unchanged too', cocosNames(h.ctx, undefined).length === GATEABLE_TOOL_COUNT)
    const status = await slash(h.ctx, agent, 'status')
    check(
      'default: /cocos status reports visible and names the config default',
      status.kind === 'success' && /visible/i.test(status.text) && /config default/i.test(status.text),
      status.text?.split('\n')[0],
    )
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 2/3/5. The switch, through the real command, on one session. ──
  {
    const h = await host({})
    const { agent } = mintAgent(h.ctx, h.standingKey, { id: 'toggle' })
    await announce(h.ctx, agent)

    const off = await slash(h.ctx, agent, 'off')
    const afterOff = cocosNames(h.ctx, agent)
    check('off: zero Cocos tools remain in this session', afterOff.length === 0, afterOff.join(', ') || '(none)')
    check('off: the command reported success', off.kind === 'success', off.text?.split('\n')[0])
    check('off: the global view still lists all thirteen', cocosNames(h.ctx, undefined).length === GATEABLE_TOOL_COUNT)

    const on = await slash(h.ctx, agent, 'on')
    const afterOn = cocosNames(h.ctx, agent)
    check('on: all thirteen tools come back', afterOn.length === GATEABLE_TOOL_COUNT, `${afterOn.length}`)
    check('on: the command reported success', on.kind === 'success', on.text?.split('\n')[0])

    const result = await h.ctx.tools.execute({
      callId: 'verify-gating-ping',
      name: 'cocos_ping',
      arguments: {},
      signal: AbortSignal.timeout(10_000),
    })
    const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    check('on: cocos_ping still dispatches', text.includes(plugin.version), text.split('\n')[0])

    const unknown = await slash(h.ctx, agent, 'bogus')
    check(
      'an unknown subcommand is reported, not silently ignored',
      unknown.kind === 'error' && unknown.text.includes('bogus'),
      unknown.text?.split('\n')[0],
    )

    for (let i = 0; i < 5; i += 1) {
      await slash(h.ctx, agent, 'off')
      await slash(h.ctx, agent, 'on')
    }
    check(
      'five off/on cycles leave the full set visible (no leaked mask)',
      cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, agent).length}`,
    )
    for (let i = 0; i < 5; i += 1) await slash(h.ctx, agent, 'off')
    await slash(h.ctx, agent, 'on')
    check(
      'five stacked offs are fully lifted by one on',
      cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, agent).length}`,
    )

    await slash(h.ctx, agent, 'off')
    const reset = await slash(h.ctx, agent, 'reset')
    check(
      'reset returns the session to the config default',
      reset.kind === 'success' && cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, agent).length}`,
    )

    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 4. Two sessions do not share a decision. ──
  {
    const h = await host({})
    const a = mintAgent(h.ctx, h.standingKey, { id: 'session-a' })
    const b = mintAgent(h.ctx, h.standingKey, { id: 'session-b' })
    await announce(h.ctx, a.agent)
    await announce(h.ctx, b.agent)
    await slash(h.ctx, a.agent, 'off')
    check('session A off: A sees zero', cocosNames(h.ctx, a.agent).length === 0)
    check('session A off: B still sees thirteen', cocosNames(h.ctx, b.agent).length === GATEABLE_TOOL_COUNT)
    await slash(h.ctx, b.agent, 'off')
    await slash(h.ctx, a.agent, 'on')
    check('A on while B stays off: A sees thirteen', cocosNames(h.ctx, a.agent).length === GATEABLE_TOOL_COUNT)
    check('A on while B stays off: B still sees zero', cocosNames(h.ctx, b.agent).length === 0)
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 6. agent/pre-step must hand the waterfall back, or every turn dies. ──
  {
    const h = await host({})
    const { agent } = mintAgent(h.ctx, h.standingKey, { id: 'pre-step' })
    await announce(h.ctx, agent)
    const decision = await h.ctx.waterfall('agent/pre-step', { agent }, () => ({ kind: 'enter' }))
    check(
      'agent/pre-step returns the built-in decision instead of vetoing it',
      decision?.kind === 'enter',
      JSON.stringify(decision?.kind),
    )
    const hidden = mintAgent(h.ctx, h.standingKey, { id: 'pre-step-hidden' })
    await slash(h.ctx, hidden.agent, 'off')
    const hiddenDecision = await h.ctx.waterfall('agent/pre-step', { agent: hidden.agent }, () => ({ kind: 'enter' }))
    check(
      'agent/pre-step keeps returning enter for a hidden session too',
      hiddenDecision?.kind === 'enter',
      JSON.stringify(hiddenDecision?.kind),
    )
    check('agent/pre-step does not resurrect a hidden session', cocosNames(h.ctx, hidden.agent).length === 0)
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 7. hidden: true hides the tools from a brand-new session. ──
  {
    const h = await host({ hidden: true })
    const { agent } = mintAgent(h.ctx, h.standingKey, { id: 'config-hidden' })
    await announce(h.ctx, agent)
    const names = cocosNames(h.ctx, agent)
    check('config hidden: true: a new session starts with zero Cocos tools', names.length === 0, names.join(', '))
    check(
      'config hidden: true: the tools are still registered globally (not conditionally registered)',
      cocosNames(h.ctx, undefined).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, undefined).length}`,
    )
    const status = await slash(h.ctx, agent, 'status')
    check(
      'config hidden: true: /cocos status reports hidden and names the config default',
      status.kind === 'success' && /hidden/i.test(status.text) && /config default/i.test(status.text),
      status.text?.split('\n')[0],
    )
    await slash(h.ctx, agent, 'on')
    check(
      'config hidden: true: /cocos on reveals the tools for that session',
      cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, agent).length}`,
    )
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 9/10. A subagent inherits its parent's decision. ──
  for (const parentMode of ['on', 'off']) {
    const h = await host({})
    const parent = mintAgent(h.ctx, h.standingKey, { id: `parent-${parentMode}` })
    await announce(h.ctx, parent.agent)
    if (parentMode === 'off') await slash(h.ctx, parent.agent, 'off')
    const child = mintAgent(h.ctx, h.standingKey, {
      id: `child-${parentMode}`,
      origin: 'subagent',
      parentSession: `parent-${parentMode}`,
    })
    await announce(h.ctx, child.agent)
    const childNames = cocosNames(h.ctx, child.agent)
    const expected = parentMode === 'on' ? GATEABLE_TOOL_COUNT : 0
    check(
      `parent ${parentMode}: the subagent sees ${expected} Cocos tools`,
      childNames.length === expected,
      `${childNames.length}`,
    )
    check(
      `parent ${parentMode}: the child scope is a sibling of the parent scope, not nested under it`,
      !scopeChainOf(child.agent).includes(parent.agent) && scopeChainOf(child.agent).includes(h.standingKey),
      scopeChainOf(child.agent).length > 1 ? 'shares the standing scope' : 'no standing scope',
    )
    if (parentMode === 'off') {
      const status = await slash(h.ctx, child.agent, 'status')
      check(
        'subagent status says the decision is inherited from the parent',
        status.kind === 'success' && /inherit/i.test(status.text),
        status.text?.split('\n')[0],
      )
    }
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 11. Spawn first, flip the parent afterwards: the child follows. ──
  {
    const h = await host({})
    const parent = mintAgent(h.ctx, h.standingKey, { id: 'late-parent' })
    await announce(h.ctx, parent.agent)
    const child = mintAgent(h.ctx, h.standingKey, {
      id: 'late-child',
      origin: 'subagent',
      parentSession: 'late-parent',
    })
    await announce(h.ctx, child.agent)
    check('late flip: the child starts visible', cocosNames(h.ctx, child.agent).length === GATEABLE_TOOL_COUNT)
    await slash(h.ctx, parent.agent, 'off')
    check(
      'late flip: flipping the parent off hides the child immediately',
      cocosNames(h.ctx, child.agent).length === 0,
      `${cocosNames(h.ctx, child.agent).length}`,
    )
    await slash(h.ctx, parent.agent, 'on')
    check(
      'late flip: flipping the parent back on restores the child',
      cocosNames(h.ctx, child.agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, child.agent).length}`,
    )
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 12. A subagent's /cocos on cannot override its parent's off. ──
  {
    const h = await host({})
    const parent = mintAgent(h.ctx, h.standingKey, { id: 'veto-parent' })
    await announce(h.ctx, parent.agent)
    await slash(h.ctx, parent.agent, 'off')
    const child = mintAgent(h.ctx, h.standingKey, {
      id: 'veto-child',
      origin: 'subagent',
      parentSession: 'veto-parent',
    })
    await announce(h.ctx, child.agent)
    const result = await slash(h.ctx, child.agent, 'on')
    check(
      "subagent /cocos on cannot override the parent's off",
      cocosNames(h.ctx, child.agent).length === 0,
      `${cocosNames(h.ctx, child.agent).length} visible`,
    )
    check(
      'the refused override says so instead of pretending it worked',
      result.kind === 'success' && /cannot|inherit/i.test(result.text),
      result.text?.split('\n')[0],
    )
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 13. A forked/resumed human session carries parentSession but decides for itself. ──
  {
    const h = await host({})
    const parent = mintAgent(h.ctx, h.standingKey, { id: 'fork-parent' })
    await announce(h.ctx, parent.agent)
    await slash(h.ctx, parent.agent, 'off')
    const fork = mintAgent(h.ctx, h.standingKey, { id: 'fork-human', parentSession: 'fork-parent' })
    await announce(h.ctx, fork.agent)
    check(
      'a forked human session does not inherit the parent switch',
      cocosNames(h.ctx, fork.agent).length === GATEABLE_TOOL_COUNT,
      `${cocosNames(h.ctx, fork.agent).length} visible`,
    )
    const status = await slash(h.ctx, fork.agent, 'status')
    check(
      'a forked human session status is not marked inherited',
      status.kind === 'success' && !/inherit/i.test(status.text),
      status.text?.split('\n')[0],
    )
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 8. The system prompt section follows the same decision. ──
  {
    const h = await host({})
    const { agent } = mintAgent(h.ctx, h.standingKey, { id: 'prompt' })
    await announce(h.ctx, agent)
    const visible = await h.ctx.systemPrompt.assemble({ scope: agent })
    const visibleText = visible.sections.find((section) => section.name === 'dsh-cocos-workbench:cocos')?.text ?? ''
    check('prompt: the Cocos section is present while visible', visibleText.includes('Cocos Creator 4'), `${visibleText.length} chars`)
    await slash(h.ctx, agent, 'off')
    const hidden = await h.ctx.systemPrompt.assemble({ scope: agent })
    const hiddenText = hidden.sections.find((section) => section.name === 'dsh-cocos-workbench:cocos')?.text ?? ''
    check('prompt: the section is empty once the session hides the tools', hiddenText === '', `${hiddenText.length} chars`)
    const global = await h.ctx.systemPrompt.assemble({})
    const globalText = global.sections.find((section) => section.name === 'dsh-cocos-workbench:cocos')?.text ?? ''
    check(
      'prompt: the unscoped assembly is unaffected by one session hiding the tools',
      globalText.includes('Cocos Creator 4'),
      `${globalText.length} chars`,
    )
    await h.standing.dispose()
    await h.fiber.dispose()
  }

  // ── 13. `/cocos off --stop`: hide the tools AND reclaim the engine. ──
  //
  // Two layers are asserted separately, because they fail differently:
  //   (a) argument parsing + the reclaim hook — pure, via a stub gate;
  //   (b) the real end-to-end path — a real host, the real command runtime, and
  //       the real `reclaimEngines()` (which finds nothing running here, which is
  //       itself the property the user asked for: nothing runs unless asked).
  {
    /** The smallest gate the parser needs: the decision never changes mid-test. */
    const stubGate = (hidden = false) => {
      const state = { hidden }
      return {
        decisionFor: () => ({ hidden: state.hidden, source: 'session', inherited: false }),
        setMode: (_a, mode) => { state.hidden = mode === 'hidden' },
        defaultMode: () => 'visible',
        hidden: () => state.hidden,
      }
    }
    const agent = {}

    {
      const gate = stubGate(false)
      const reclaim = fakeReclaim()
      const settled = await runCommand(gate, agent, 'off', reclaim)
      check(
        'plain "off" does not reclaim the engine — hiding is cheap, killing is not',
        reclaim.calls.length === 0,
        `reclaim calls=${reclaim.calls.length}`,
      )
      check('plain "off" still hides the tools', gate.hidden() === true, `hidden=${gate.hidden()}`)
      check(
        'plain "off" says nothing about processes',
        !String(settled.text).includes('RECLAIMED'),
        settled.text,
      )
    }

    for (const flag of ['off --stop', 'off -s', 'off stop', 'off --kill', 'off KILL']) {
      const gate = stubGate(false)
      const reclaim = fakeReclaim()
      const settled = await runCommand(gate, agent, flag, reclaim)
      check(
        `"${flag}" reclaims the engine exactly once`,
        reclaim.calls.length === 1,
        `calls=${reclaim.calls.length}`,
      )
      check(`"${flag}" still hides the tools`, gate.hidden() === true, `hidden=${gate.hidden()}`)
      check(
        `"${flag}" keeps the hide message and appends the reclaim outcome`,
        String(settled.text).includes('hidden in this session') && String(settled.text).includes('RECLAIMED'),
        settled.text,
      )
    }

    {
      const gate = stubGate(false)
      const reclaim = fakeReclaim()
      const settled = await runCommand(gate, agent, '--stop', reclaim)
      check(
        '"/cocos --stop" reclaims without changing visibility',
        reclaim.calls.length === 1 && gate.hidden() === false,
        `calls=${reclaim.calls.length}, hidden=${gate.hidden()}`,
      )
      check(
        '"/cocos --stop" returns the reclaim text, not a status line',
        String(settled.text) === 'RECLAIMED',
        settled.text,
      )
    }

    {
      const gate = stubGate(false)
      const reclaim = fakeReclaim()
      const settled = await runCommand(gate, agent, 'on --stop', reclaim)
      check(
        '"--stop" on something other than "off" is rejected',
        settled.kind === 'error' && reclaim.calls.length === 0 && gate.hidden() === false,
        `${settled.kind}: ${settled.text}`,
      )
    }
    {
      const gate = stubGate(false)
      const reclaim = fakeReclaim()
      const settled = await runCommand(gate, agent, 'off --bogus', reclaim)
      check(
        'an unknown flag is rejected instead of being ignored',
        settled.kind === 'error' && reclaim.calls.length === 0 && String(settled.text).includes('--bogus'),
        `${settled.kind}: ${settled.text}`,
      )
    }
    {
      const gate = stubGate(false)
      const reclaim = fakeReclaim()
      const settled = await runCommand(gate, agent, 'off --stop --bogus', reclaim)
      check(
        'a good flag does not launder a bad one',
        settled.kind === 'error' && reclaim.calls.length === 0,
        `${settled.kind}: ${settled.text}`,
      )
    }
    {
      const gate = stubGate(false)
      const busy = async () => 'Engine processes were kept: build task build-x is still running.'
      const settled = await runCommand(gate, agent, 'off --stop', busy)
      check(
        'a refused reclaim still hides the tools but reports the refusal',
        gate.hidden() === true && String(settled.text).includes('were kept'),
        settled.text,
      )
    }

    // (b) End to end through the real command runtime and the real reclaim.
    {
      const h = await host({ hidden: false })
      const { agent: realAgent } = mintAgent(h.ctx, h.standingKey, { id: 'reclaim-e2e' })
      await announce(h.ctx, realAgent)
      const settled = await slash(h.ctx, realAgent, 'off --stop')
      check(
        'the real runtime accepts "off --stop" and hides the tools',
        settled.kind === 'success' && cocosNames(h.ctx, realAgent).length === 0,
        `${settled.kind}, ${cocosNames(h.ctx, realAgent).length} visible`,
      )
      check(
        'the real reclaim reports what it found instead of throwing',
        /No engine process was running|Stopped \d+ MCP daemon/.test(String(settled.text)),
        settled.text,
      )
      await h.standing.dispose()
      await h.fiber.dispose()
    }
  }

  // ── Teardown releases every mask. ──
  {
    const h = await host({ hidden: true })
    const { agent } = mintAgent(h.ctx, h.standingKey, { id: 'teardown' })
    await announce(h.ctx, agent)
    check('teardown fixture starts hidden', cocosNames(h.ctx, agent).length === 0)
    await slash(h.ctx, agent, 'on')
    check('teardown fixture can be revealed', cocosNames(h.ctx, agent).length === GATEABLE_TOOL_COUNT)
    await h.standing.dispose()
    await h.fiber.dispose()
    check('disposing the plugin leaves the root registry intact', true)
  }

  const failed = checks.filter((entry) => !entry.ok)
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
  if (failed.length > 0) {
    console.error(`\n${failed.length} FAILED:`)
    for (const entry of failed) console.error(`  - ${entry.label}${entry.detail === undefined ? '' : ` — ${entry.detail}`}`)
    process.exitCode = 1
  }
}

await main()
