/**
 * Verification of `cocos_create` — the scaffold plus the scene that makes a
 * project buildable.
 *
 * The claim under test is not "the CLI exited 0" but "the result can be built",
 * so the first scenario ends with a real `cocos build` and inspects
 * `build/web-mobile/index.html`. The rest cover the paths that are easy to get
 * wrong:
 *
 *   A. a fresh 2d project — scaffold, initial scene, session default, and a real
 *      build that proves `buildable: true` is not an empty promise;
 *   B. the same call again — nothing is overwritten, the existing scene is
 *      reused, and the project stays buildable (this is the repair path for a
 *      project the CLI already scaffolded);
 *   C. `skipScene` — the tool must say plainly that the result is NOT buildable,
 *      then the plain call must finish the job;
 *   D. an unusable toolchain (a node whose ABI is not 137, discovered by
 *      measuring every `node` on PATH, forced through `nodePath`) — reported as
 *      a structured failure that points at `cocos_doctor`, never thrown;
 *   E. local validation — scene names the asset database cannot use are
 *      rejected before anything is spawned;
 *   F. a daemon that cannot come up — the scaffold still lands, but the result
 *      must say plainly that it is not buildable and name the way to boot the
 *      MCP server, instead of pretending the project is ready;
 *   G. 插件配置里的 enginePath 已失效——脚手架经 Env Resolver 兜底到可用的引擎，
 *      daemon 拿到的必须是同一个引擎，而不是那条失效路径。
 *
 * Run with: npm run verify:create
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL } from './shared/install.mjs'
import { getMcpService } from '../lib/mcp.js'
import { runProcess } from '../lib/env/process.js'
import { resolveLaunchFromEnvironment } from '../lib/env/resolver.js'
import { resolveNode } from '../lib/env/node.js'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}
/** 跳过的检查：不算通过，单独计数。 */
let skips = 0
function skip(label, why) {
  skips += 1
  console.log(`SKIP  ${label} — ${why}`)
}

/**
 * DSH 自带运行时的实测结果（不带任何覆盖）：下面「用的是自带 Node」（A 组）和「找一份 ABI 不同
 * 的坏 Node」（D 组）都以它为基准，不写死目录布局或 ABI 数字。
 */
const bundledResolution = (await resolveNode(undefined, 10_000)).resolution
const bundledNodePath = bundledResolution?.path ?? null

/** The real engine checkout on this machine. */
const ENGINE_ROOT = ENGINE_ROOT_FROM_INSTALL
/** A `web-mobile` build of a one-scene project measured 32.5 s here. */
const BUILD_TIMEOUT_MS = Number(process.env.COCOS_BUILD_TIMEOUT_MS ?? 600_000)

const scratch = mkdtempSync(join(tmpdir(), 'dsh-cocos-workbench-create-'))

/** `cocos_create` 给新项目预建的 `assets/` 骨架（与 `src/create/scaffold.ts` 保持一致）。 */
const SKELETON_COMMON = ['scripts', 'prefabs', 'textures', 'ui', 'audio', 'resources']
/** 仅 3d 项目预建的目录。 */
const SKELETON_3D_ONLY = ['models', 'materials']

/** Normalise a Windows or POSIX path for comparison. */
function samePath(left, right) {
  return String(left).replaceAll('\\', '/').toLowerCase() === String(right).replaceAll('\\', '/').toLowerCase()
}

/** Load the plugin into a fresh context (the resolver caches per process). */
async function loadPlugin(config) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const fiber = await ctx.plugin(plugin, { enabled: true, enginePath: ENGINE_ROOT, ...config })
  return { ctx, fiber }
}

/** Call one tool the way the agent loop would. */
async function runTool(ctx, name, args, timeoutMs = 600_000) {
  const startedAt = Date.now()
  const result = await ctx.tools.execute({
    callId: `verify-create-${Math.random().toString(36).slice(2, 8)}`,
    name,
    arguments: args,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
  return { result, text, value: result.value, durationMs: Date.now() - startedAt }
}

/** Read a JSON file, tolerating a BOM. */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
}

/** Every `node` executable on PATH, deduplicated, in discovery order. */
async function nodeCandidatesOnPath() {
  const found = []
  const add = (value) => {
    const path = String(value ?? '').trim()
    if (path === '') return
    if (found.some((existing) => existing.toLowerCase() === path.toLowerCase())) return
    found.push(path)
  }

  // `where node` on Windows, `which -a node` elsewhere: the platform's own
  // resolution rules (PATHEXT, shims) without hard-coding a location.
  const lister = process.platform === 'win32' ? 'where' : 'which'
  const listerArgs = process.platform === 'win32' ? ['node'] : ['-a', 'node']
  const listed = await runProcess(lister, listerArgs, { timeoutMs: 20_000 })
  for (const line of listed.stdout.split(/\r?\n/)) add(line)

  // Direct PATH scan as a fallback, so the result does not depend on `where` /
  // `which` existing. Only real executables are kept: a `.cmd` shim is not a
  // node we can spawn.
  const extensions = process.platform === 'win32' ? ['.exe'] : ['']
  const separator = process.platform === 'win32' ? ';' : ':'
  for (const dir of String(process.env.PATH ?? '').split(separator)) {
    if (dir === '') continue
    for (const extension of extensions) {
      const candidate = join(dir, `node${extension}`)
      if (existsSync(candidate)) add(candidate)
    }
  }

  // The host itself is a candidate too: on a wrong-ABI host it is the one we
  // want, and it is always spawnable.
  add(process.execPath)
  return found
}

/**
 * Find a node whose module ABI is *not* `expectedAbi`, by measuring each
 * candidate instead of assuming anything about the host.
 *
 * This is what the toolchain scenario needs: a node that cannot load Cocos
 * native modules, to force through `nodePath`. Using `process.execPath` as the
 * "bad" node was wrong — under the DSH-bundled Node 24 (ABI 137, the plugin's
 * real runtime) it is the *good* one, so every assertion below was silently
 * skipped on exactly the runtime that ships.
 */
async function findNodeWithOtherAbi(expectedAbi) {
  const measured = []
  for (const path of await nodeCandidatesOnPath()) {
    const probe = await runProcess(path, ['-e', 'process.stdout.write(process.versions.modules)'], {
      timeoutMs: 20_000,
    })
    const abi = probe.stdout.trim()
    if (!/^\d+$/.test(abi)) {
      measured.push(`${path} -> unreadable (${probe.spawnError ?? `exit ${probe.exitCode}`})`)
      continue
    }
    if (abi !== expectedAbi) {
      console.log(`bad node: ${path} reports ABI ${abi} (expected ${expectedAbi})`)
      return { path, abi, measured }
    }
    measured.push(`${path} -> ABI ${abi}`)
  }
  console.log(`no ABI-mismatched node found. measured: ${measured.join(', ') || 'none'}`)
  return undefined
}

try {
  // ── A. A fresh project, then a real build ────────────────────────────────
  const freshProject = join(scratch, 'FreshGame')
  const { ctx, fiber } = await loadPlugin({})
  try {
    const created = await runTool(ctx, 'cocos_create', {
      project: freshProject,
      type: '2d',
      sceneName: 'Main',
      templateType: '2d',
    })
    console.log(`\n--- cocos_create (fresh) ---\n${created.text}\n`)

    check('fresh: the call succeeds', created.value?.ok === true, `ok=${created.value?.ok}`)
    check('fresh: the tool reports no error result', created.result.isError === false)
    check('fresh: buildable is true', created.value?.buildable === true)
    check('fresh: created is true for a new directory', created.value?.created === true)
    check(
      'fresh: the project path is echoed absolutely',
      samePath(created.value?.projectPath, freshProject),
      created.value?.projectPath,
    )
    check('fresh: the project type is 2d', created.value?.type === '2d', created.value?.type)
    check(
      'fresh: the scene URL is the asset-database URL',
      created.value?.sceneUrl === 'db://assets/Main.scene',
      created.value?.sceneUrl,
    )
    check(
      'fresh: the scene UUID matches the .meta file',
      typeof created.value?.sceneUuid === 'string'
        && created.value.sceneUuid.length === 36
        && readJson(join(freshProject, 'assets', 'Main.scene.meta')).uuid === created.value.sceneUuid,
      created.value?.sceneUuid,
    )
    check(
      'fresh: the .scene file exists on disk',
      existsSync(join(freshProject, 'assets', 'Main.scene')),
    )
    check(
      'fresh: sceneFile points at that file',
      samePath(created.value?.sceneFile, join(freshProject, 'assets', 'Main.scene')),
      created.value?.sceneFile,
    )
    const missingDirs = SKELETON_COMMON.filter((dir) => !existsSync(join(freshProject, 'assets', dir)))
    check(
      'fresh: the assets/ skeleton exists',
      missingDirs.length === 0,
      missingDirs.length === 0 ? SKELETON_COMMON.join(', ') : `missing: ${missingDirs.join(', ')}`,
    )
    check(
      'fresh: a 2d project does not get the 3d-only folders',
      !SKELETON_3D_ONLY.some((dir) => existsSync(join(freshProject, 'assets', dir))),
    )
    // 场景步骤启动资源库后，空目录也要被导入：资源页靠 .meta 显示 uuid，没有就是没导入。
    const unimported = SKELETON_COMMON.filter((dir) => !existsSync(join(freshProject, 'assets', `${dir}.meta`)))
    check(
      'fresh: the asset database imported every skeleton folder',
      unimported.length === 0,
      unimported.length === 0 ? 'every folder has a .meta' : `no .meta: ${unimported.join(', ')}`,
    )
    check(
      'fresh: the summary states the assets layout',
      created.text.includes('assets layout:') && SKELETON_COMMON.every((dir) => created.text.includes(dir)),
      created.text.split('\n').find((line) => line.startsWith('assets layout:'))?.slice(0, 160),
    )
    // 设计文档目录与 assets/ 平级、不在里面：放在 assets/ 里会被资源库接管，每个 .md
    // 都会生成 .meta，还可能被打进构建包。目录里必须是空的——模板由用户/助手访谈后写。
    const designDir = join(freshProject, 'game-design')
    const designEntries = existsSync(designDir) ? readdirSync(designDir) : ['MISSING']
    check(
      'fresh: the design-doc folder sits beside assets/ and stays empty',
      existsSync(designDir)
        && designEntries.length === 0
        && !existsSync(join(freshProject, 'assets', 'game-design')),
      `dir=${existsSync(designDir)} entries=${JSON.stringify(designEntries)}`,
    )
    check(
      'fresh: the summary names the design-doc folder',
      created.text.includes('design docs:') && created.text.includes('game-design'),
      created.text.split('\n').find((line) => line.startsWith('design docs:'))?.slice(0, 160),
    )
    check(
      'fresh: the CLI wrote package.json',
      existsSync(join(freshProject, 'package.json'))
        && readJson(join(freshProject, 'package.json')).type === '2d',
    )
    check(
      'fresh: the project became the session default',
      samePath(getMcpService().defaultProjectPath, freshProject),
      getMcpService().defaultProjectPath,
    )
    check(
      'fresh: the bundled Node 24 was used, not the system Node',
      // 基准由解析器实测（DSH 自带运行时、不带头衔覆盖），不写死目录布局：布局换了或者换台
      // 机器装在别处，`primary-runtime` 这个子串就什么也证明不了。
      typeof bundledNodePath === 'string'
        && typeof created.value?.nodePath === 'string'
        && samePath(created.value.nodePath, bundledNodePath),
      `${created.value?.nodePath} vs bundled ${bundledNodePath}`,
    )
    check(
      'fresh: the engine override was handed to the CLI',
      samePath(created.value?.enginePath, ENGINE_ROOT),
      created.value?.enginePath,
    )
    check(
      'fresh: the summary names the next step',
      created.text.includes('session default') && created.text.includes('cocos_build'),
    )
    check(
      'fresh: the scene is reported as opened',
      created.value?.sceneOpened === true,
      `sceneOpened=${created.value?.sceneOpened}${created.value?.sceneOpenReason === undefined ? '' : ` (${created.value.sceneOpenReason})`}`,
    )
    check(
      'fresh: the summary says the scene is open',
      created.text.includes('scene opened: yes'),
      created.text.split('\\n').find((line) => line.startsWith('scene opened:')),
    )

    // The whole point of opening: the very next documented step must work
    // without the caller discovering `scene-open` for itself. Before this was
    // fixed, both calls below failed with "the scene is not opened".
    const current = await runTool(ctx, 'cocos_scene_query', { target: 'current' }, 300_000)
    check(
      'fresh: cocos_scene_query sees the open scene right after create',
      current.value?.ok === true && !current.text.includes('No scene is currently open'),
      current.text.split('\\n')[0],
    )
    const node = await runTool(
      ctx,
      'cocos_scene_node',
      { action: 'create', nodeType: 'Label', name: 'HelloLabel', path: 'Canvas' },
      300_000,
    )
    console.log(`\\n--- cocos_scene_node right after create ---\\n${node.text.slice(0, 400)}\\n`)
    check(
      'fresh: a node can be created right after create, with no manual scene-open',
      node.value?.ok === true && !node.text.includes('the scene is not opened'),
      node.text.split('\\n')[0],
    )

    // The whole point of the tool: the result can be built.
    const launch = await resolveLaunchFromEnvironment()
    const built = await runProcess(
      launch.nodePath,
      [launch.cliPath, 'build', '-j', freshProject, '-p', 'web-mobile'],
      {
        cwd: freshProject,
        timeoutMs: BUILD_TIMEOUT_MS,
        env: { ...process.env, DSH_COCOS4_BUILD: '1' },
      },
    )
    check(
      'fresh: `cocos build` succeeds on the result',
      built.exitCode === 0,
      `exit=${built.exitCode} ${built.timedOut ? '(timed out)' : ''}`.trim(),
    )
    const buildRoot = join(freshProject, 'build', 'web-mobile')
    check(
      'fresh: the build produced index.html',
      existsSync(join(buildRoot, 'index.html')),
      existsSync(buildRoot) ? readdirSync(buildRoot).slice(0, 8).join(', ') : 'no build directory',
    )
    check(
      'fresh: a startScene warning is only a fallback notice',
      // With a scene present the builder still warns about the empty default
      // and then falls back to the first scene; that notice must never read as
      // a failure.
      built.exitCode === 0
      && !/ERROR\s+Build parameter startScene/.test(`${built.stdout}\n${built.stderr}`),
      built.stderr.split(/\r?\n/).find((line) => line.includes('startScene'))?.slice(0, 120),
    )

    // ── B. The same call again: repair, never overwrite ───────────────────
    // 已有项目不补骨架：修旧项目时不能动别人的布局。先删掉一个骨架目录，重复调用后它必须仍然不在。
    rmSync(join(freshProject, 'assets', 'ui'), { recursive: true, force: true })
    const again = await runTool(ctx, 'cocos_create', { project: freshProject, type: '2d' })
    console.log(`\n--- cocos_create (repeat) ---\n${again.text}\n`)
    check('repeat: the call still succeeds', again.value?.ok === true, `ok=${again.value?.ok}`)
    check('repeat: created is false', again.value?.created === false)
    check('repeat: the project is still buildable', again.value?.buildable === true)
    check(
      'repeat: it says the existing project was kept',
      (again.value?.warnings ?? []).some((warning) => warning.includes('already held a Cocos project')),
      (again.value?.warnings ?? [])[0]?.slice(0, 90),
    )
    check(
      'repeat: the existing scene is reused, not duplicated',
      (again.value?.warnings ?? []).some((warning) => warning.includes('already existed')),
      (again.value?.warnings ?? []).find((warning) => warning.includes('already existed'))?.slice(0, 90),
    )
    check(
      'repeat: the reused scene is opened as well',
      again.value?.sceneOpened === true,
      `sceneOpened=${again.value?.sceneOpened}`,
    )
    check(
      'repeat: the scene file was not rewritten',
      existsSync(join(freshProject, 'assets', 'Main.scene'))
        && readJson(join(freshProject, 'assets', 'Main.scene.meta')).uuid === created.value?.sceneUuid,
    )
    check(
      'repeat: an existing project is not given missing skeleton folders',
      !existsSync(join(freshProject, 'assets', 'ui')),
    )

    // ── C. skipScene, then the plain call ────────────────────────────────
    const scaffoldOnly = join(scratch, 'ScaffoldOnly')
    const skipped = await runTool(ctx, 'cocos_create', {
      project: scaffoldOnly,
      type: '3d',
      skipScene: true,
    })
    check('skipScene: the scaffold itself succeeds', existsSync(join(scaffoldOnly, 'package.json')))
    check(
      'skipScene: buildable is false',
      skipped.value?.buildable === false && skipped.value?.ok === false,
      `ok=${skipped.value?.ok} buildable=${skipped.value?.buildable}`,
    )
    check(
      'skipScene: the reason names the real build failure',
      skipped.text.includes('startScene("") validation failed') && skipped.text.includes('exit code 34'),
    )
    check(
      'skipScene: no scene was created',
      !existsSync(join(scaffoldOnly, 'assets', 'Main.scene')),
    )
    const skeleton3d = [...SKELETON_COMMON, ...SKELETON_3D_ONLY]
    const missing3d = skeleton3d.filter((dir) => !existsSync(join(scaffoldOnly, 'assets', dir)))
    check(
      'skipScene: the 3d skeleton is there even without a scene',
      missing3d.length === 0,
      missing3d.length === 0 ? skeleton3d.join(', ') : `missing: ${missing3d.join(', ')}`,
    )
    check(
      'skipScene: the summary states the assets layout, 3d-only folders included',
      skipped.text.includes('assets layout:') && skipped.text.includes('models') && skipped.text.includes('materials'),
      skipped.text.split('\n').find((line) => line.startsWith('assets layout:'))?.slice(0, 160),
    )
    check(
      'skipScene: it does not pretend a scene is open',
      skipped.value?.sceneOpened === false,
      `sceneOpened=${skipped.value?.sceneOpened}`,
    )
    check(
      'skipScene: the summary says there is nothing to open',
      skipped.text.includes('scene opened: no') && skipped.text.includes('nothing to open'),
      skipped.text.split('\\n').find((line) => line.startsWith('scene opened:')),
    )
    check(
      'skipScene: it is still the session default so a retry needs no path',
      samePath(getMcpService().defaultProjectPath, scaffoldOnly),
      getMcpService().defaultProjectPath,
    )

    const repaired = await runTool(ctx, 'cocos_create', { project: scaffoldOnly, type: '3d' })
    check(
      'repair: the plain call finishes the scaffolded project',
      repaired.value?.ok === true && repaired.value?.buildable === true,
      `ok=${repaired.value?.ok} buildable=${repaired.value?.buildable}`,
    )
    check(
      'repair: created is false because the project already existed',
      repaired.value?.created === false,
    )
    check(
      'repair: the 3d scene landed on disk',
      existsSync(join(scaffoldOnly, 'assets', 'Main.scene')),
    )
    check(
      'repair: the repaired scene is open',
      repaired.value?.sceneOpened === true,
      `sceneOpened=${repaired.value?.sceneOpened}`,
    )

    // ── E. Local validation (needs no daemon) ────────────────────────────
    const badExtension = await runTool(ctx, 'cocos_create', {
      project: join(scratch, 'NeverMade'),
      sceneName: 'Main.scene',
    }, 30_000)
    check(
      'validation: a name carrying ".scene" is rejected locally',
      badExtension.text.includes('without the ".scene" extension')
        && !existsSync(join(scratch, 'NeverMade')),
      badExtension.text.split('\n')[0],
    )

    const badChars = await runTool(ctx, 'cocos_create', {
      project: join(scratch, 'NeverMade2'),
      sceneName: 'Main/Level',
    }, 30_000)
    check(
      'validation: a path separator in the name is rejected locally',
      badChars.text.includes('cannot use') && !existsSync(join(scratch, 'NeverMade2')),
      badChars.text.split('\n')[0],
    )
    check(
      'validation: local rejections are structured failures, not errors',
      badChars.result.isError === false && badChars.value?.buildable === false,
    )
  } finally {
    await fiber.dispose()
  }

  // ── C2. A project whose parent directory does not exist yet ──────────────
  // Regression: the scaffold step runs the CLI with `cwd` = the project's parent
  // directory. When that directory had never been created, Node reported
  // `spawn <node.exe> ENOENT` — indistinguishable from a missing engine, and the
  // one message that sends the reader hunting for a bad nodePath. Observed once
  // on the very first real create against a fresh `projects/` folder.
  // The tool must create the parent itself and succeed.
  {
    const deepParent = join(scratch, 'fresh-parent')
    const deepProject = join(deepParent, 'DeepGame')
    check(
      'deep-parent: the parent does not exist before the call',
      !existsSync(deepParent),
      deepParent,
    )
    const deepCtx = await loadPlugin({})
    try {
      const deep = await runTool(deepCtx.ctx, 'cocos_create', {
        project: deepProject,
        type: '3d',
        sceneName: 'Main',
      }, 180_000)
      console.log(`\n--- cocos_create (missing parent directory) ---\n${deep.text}\n`)
      check('deep-parent: the call succeeds', deep.value?.ok === true, `ok=${deep.value?.ok}`)
      check(
        'deep-parent: the reported reason is not a spawn failure',
        !String(deep.text).includes('ENOENT'),
        String(deep.text).split('\n')[0],
      )
      check(
        'deep-parent: the parent directory now exists',
        existsSync(deepParent),
        deepParent,
      )
      check(
        'deep-parent: the project was scaffolded inside it',
        readJson(join(deepProject, 'package.json')).name !== undefined,
      )
      check('deep-parent: buildable is true', deep.value?.buildable === true)
    } finally {
      await deepCtx.fiber.dispose()
    }
  }

  // ── D. An unusable toolchain is reported, never thrown ─────────────────
  // A node whose module ABI is not the bundled runtime's cannot load Cocos native
  // modules, so forcing one through `nodePath` must stop the tool before it spawns
  // anything. The reference ABI and the bad node are both *discovered by
  // measurement*, not assumed: under the DSH-bundled Node 24 — the plugin's real
  // runtime — execPath is the good one, and treating it as the bad one skipped
  // this whole scenario on the very runtime that ships.
  const badNode = bundledResolution === null ? undefined : await findNodeWithOtherAbi(bundledResolution.abi)
  if (badNode === undefined) {
    // 跳过不是通过：单独计数，摘要里如实列出。
    skip('toolchain: an unusable node is reported, not thrown', `no node with an ABI other than ${bundledResolution?.abi ?? 'unknown'} exists on this machine`)
  } else {
    const broken = await loadPlugin({ nodePath: badNode.path })
    try {
      const noToolchain = join(scratch, 'NoToolchain')
      const failed = await runTool(broken.ctx, 'cocos_create', { project: noToolchain }, 60_000)
      console.log(`\n--- cocos_create (unusable toolchain) ---\n${failed.text}\n`)
      check(
        'toolchain: the call fails in a structured way',
        failed.value?.ok === false && failed.value?.buildable === false,
        `ok=${failed.value?.ok}`,
      )
      check('toolchain: it does not throw', failed.result.isError === false)
      check(
        'toolchain: the reason names the ABI mismatch',
        /NODE_MODULE_VERSION|ABI/.test(failed.text),
        failed.text.split('\n').find((line) => line.includes('NODE_MODULE_VERSION'))?.slice(0, 140),
      )
      check(
        'toolchain: it points at cocos_doctor',
        failed.text.includes('cocos_doctor'),
      )
      check(
        'toolchain: nothing was created',
        !existsSync(join(noToolchain, 'package.json')),
      )
    } finally {
      await broken.fiber.dispose()
    }
  }

  // ── F. A daemon that cannot come up is reported, not hidden ────────────
  // `startupTimeoutMs: 1` makes the MCP initialize handshake impossible, which
  // is the exact shape of "the scaffold worked but nothing can build yet". The
  // tool must keep the scaffold, refuse to claim `buildable`, and point at the
  // two commands that fix it — never throw, never pretend.
  const noDaemonProject = join(scratch, 'NoDaemon')
  const noDaemon = await loadPlugin({ startupTimeoutMs: 1 })
  try {
    const stranded = await runTool(noDaemon.ctx, 'cocos_create', {
      project: noDaemonProject,
      type: '2d',
    }, 120_000)
    console.log(`\\n--- cocos_create (daemon cannot start) ---\\n${stranded.text}\\n`)
    check(
      'no-daemon: the scaffold still lands',
      existsSync(join(noDaemonProject, 'package.json')),
    )
    check(
      'no-daemon: the result is a structured failure, not a ready project',
      stranded.value?.ok === false && stranded.value?.buildable === false,
      `ok=${stranded.value?.ok} buildable=${stranded.value?.buildable}`,
    )
    check('no-daemon: it does not throw', stranded.result.isError === false)
    check(
      'no-daemon: the reason names the daemon, not the CLI',
      /daemon|MCP server/i.test(stranded.value?.reason ?? ''),
      stranded.value?.reason?.slice(0, 140),
    )
    check(
      'no-daemon: it says how to boot the MCP server',
      stranded.text.includes('cocos_mcp_status') && stranded.text.includes('action: "start"'),
    )
    check(
      'no-daemon: it keeps cocos_doctor as the environment fallback',
      stranded.text.includes('cocos_doctor'),
    )
    check(
      'no-daemon: the project is still the session default so a retry needs no path',
      samePath(getMcpService().defaultProjectPath, noDaemonProject),
      getMcpService().defaultProjectPath,
    )
  } finally {
    await noDaemon.fiber.dispose()
  }

  // ── G. A stale enginePath in the plugin config ──────────────────────────
  // 回归：cordis.patch.yml 里的 enginePath 指向一个已经搬走的目录时，脚手架步骤经
  // Env Resolver 兜底到了可用的引擎，daemon 却把失效路径原样拼进了 `--engine-path`。
  // 结果是 cocos_create 报 `daemon.start-failed … Cannot use Engine SDK at …`、
  // `buildable: false`，而 cocos_doctor 同时说 "Environment OK"。
  {
    const staleEngine = join(scratch, 'moved-away', 'engine-src')
    const staleProject = join(scratch, 'StaleEngineGame')
    const stale = await loadPlugin({ enginePath: staleEngine })
    try {
      const created = await runTool(stale.ctx, 'cocos_create', {
        project: staleProject,
        type: '2d',
        sceneName: 'Main',
      }, 300_000)
      console.log(`\n--- cocos_create (stale config enginePath) ---\n${created.text}\n`)
      check(
        'stale-engine: the call succeeds although config.enginePath does not exist',
        created.value?.ok === true && created.value?.buildable === true,
        `ok=${created.value?.ok} buildable=${created.value?.buildable} reason=${created.value?.reason?.slice(0, 160)}`,
      )
      check(
        'stale-engine: the scene is opened',
        created.value?.sceneOpened === true,
        `sceneOpened=${created.value?.sceneOpened}`,
      )
      check(
        'stale-engine: the reported engine is a real one, not the stale path',
        typeof created.value?.enginePath === 'string'
          && !samePath(created.value.enginePath, staleEngine)
          && existsSync(join(created.value.enginePath, 'package.json')),
        created.value?.enginePath,
      )
      check(
        'stale-engine: the stale path was never created',
        !existsSync(staleEngine),
      )
    } finally {
      await stale.fiber.dispose()
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed${skips === 0 ? '' : `, ${skips} skipped`}`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
