/**
 * Real-DSH boot verification for dsh-cocos-workbench.
 *
 * Unlike `verify-load.mjs` (which builds a bare Cordis context by hand), this
 * script boots an actual DeepSeek Harness plugin tree through
 * `@deepseek-ai/dsh-app-boot`'s `boot()`: the same Loader, the same
 * `cordis.patch.yml` composition, the same `dsh-base` bundle. It then asserts
 * that `cocos_ping` reached the live tool registry and dispatches it.
 *
 * Everything happens inside an isolated `DSH_HOME` under `.dsh-verify/home`, so
 * the user's `~/.dsh` profile is never touched. The temp home gets junctions to
 * the installed plugin packages, which is exactly the layout the real
 * `$DSH_HOME/profiles/node_modules` flat fallback uses.
 *
 * Run with: npm run verify:dsh
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { SWITCH_FILE_NAME, workspaceKey } from '../lib/gating/store.js'

// `dsh-scope` 用模块级 WeakMap 记 scope 关系：从本仓库的副本 import，造出来的 scope 在
// 宿主那份 `tools` 服务眼里就不是 scope，遮挡永远不生效。必须与宿主树同一份副本——
// 所以在定位到安装目录之后，从那里动态 import（见下方 `scopeModule`）。
let scopeModule = null

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')
const verifyRoot = join(packageRoot, '.dsh-verify')
// Per-process home: two concurrent `verify:dsh` runs (a teammate verifying the
// same checkout, a CI job next to a dev loop) would otherwise delete each
// other's profile mid-boot and fail with ENOENT on the profile package.json.
const runId = `${process.pid}-${Date.now().toString(36)}`
const home = join(verifyRoot, `home-${runId}`)
const profilesDir = join(home, 'profiles')
const profileName = 'cocos4-verify'
const profileDir = join(profilesDir, profileName)
const flatModules = join(profilesDir, 'node_modules')

/** 两个工作区：一个在盘上开着，一个没记录。只当字符串键用，不需要真的存在。 */
const WS_ON = join(verifyRoot, 'workspace-switched-on')
const WS_OFF = join(verifyRoot, 'workspace-untouched')

/** Where the running DSH installation keeps its plugin packages. */
const installedModules = resolve(process.env.DSH_PROFILES_MODULES
  ?? join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME, '.dsh'), 'profiles', 'node_modules'))

if (!existsSync(installedModules)) {
  console.error(`Cannot find installed plugin packages at ${installedModules}`)
  console.error('Set DSH_PROFILES_MODULES to the directory that holds @deepseek-ai/* and dsh-*.')
  process.exit(1)
}

// Redirect the Harness home *after* locating the installation: every `dsh-*`
// service resolves `$DSH_HOME` lazily (credentials, sessions, settings), so this
// keeps the whole boot inside `.dsh-verify/home` instead of reading or writing
// the user's real `~/.dsh`.
process.env.DSH_HOME = home

// `dsh-app-boot` is not a plugin dependency: the skeleton must not require the
// whole Harness at install time. Resolve it from the DSH installation instead.
const { boot, loadOverlayPatches } = await import(
  pathToFileURL(join(installedModules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')).href
)

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

// --- 1. Build the isolated DSH home -----------------------------------------
/**
 * Delete a directory tree that contains junctions.
 *
 * `rmSync(..., {recursive: true})` fails with `EPERM` on Windows as soon as the
 * tree holds a directory junction — Node tries to recurse *through* the link
 * instead of unlinking it, so a second `npm run verify:dsh` on the same
 * checkout dies before booting anything. Walking the tree and `unlink`ing
 * symlinks first is what actually removes them.
 */
function removeTree(target) {
  if (!existsSync(target)) return
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const child = join(target, entry.name)
    if (lstatSync(child).isSymbolicLink()) {
      unlinkSync(child)
    } else if (entry.isDirectory()) {
      removeTree(child)
    } else {
      unlinkSync(child)
    }
  }
  rmdirSync(target)
}

removeTree(home)
mkdirSync(flatModules, { recursive: true })
mkdirSync(profileDir, { recursive: true })
mkdirSync(verifyRoot, { recursive: true })

/** Junction one package directory into the temp home's flat fallback. */
function linkPackage(from, to) {
  try {
    symlinkSync(from, to, 'junction')
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
}

for (const entry of readdirSync(installedModules, { withFileTypes: true })) {
  if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
  const source = join(installedModules, entry.name)
  if (entry.name.startsWith('@')) {
    const scopeDir = join(flatModules, entry.name)
    mkdirSync(scopeDir, { recursive: true })
    for (const scoped of readdirSync(source)) linkPackage(join(source, scoped), join(scopeDir, scoped))
  } else {
    linkPackage(source, join(flatModules, entry.name))
  }
}

// The plugin under test, linked from its source tree (a `file:` install does
// the same through pnpm).
linkPackage(packageRoot, join(flatModules, 'dsh-cocos-workbench'))

writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
  name: `dsh-profile-${profileName}`,
  private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
}, null, 2)}\n`)

// The Loader needs a real include root to anchor `baseUrl`; `dsh` rewrites this
// file to `[]` on every boot for the same reason.
const rootConfig = join(profileDir, 'cordis.yml')
writeFileSync(rootConfig, '[]\n')

const overlay = join(verifyRoot, `cocos4-overlay-${runId}.yml`)
writeFileSync(overlay, [
  '# Verification overlay: mounts dsh-cocos-workbench into a headless profile.',
  '- insert:',
  '    - id: cocos4',
  "      name: 'dsh-cocos-workbench'",
  '',
].join('\n'))

// 开关记录，在 boot 之前写好：store 在第一次用到时读一次文件，所以它必须在第一个 agent
// 出现之前就在盘上。两份文件，互相是对方的对照：
//
//   <profileDir>/cocos-switch.json  —— WS_ON 开着。store 问的是宿主的 `profileContext.dir`，
//                                       读到的应该是这一份。
//   <home>/cocos-switch.json        —— WS_OFF 开着。进程里只有 `DSH_HOME`、没有
//                                       `DSH_PROFILE`，环境变量那条回落路径指向的正是这里。
//
// 于是 WS_ON 可见、WS_OFF 不可见，两件事一起才证明 store 先问宿主、而不是先看环境变量；
// 走错了路，WS_OFF 会跟着亮起来。
writeFileSync(join(profileDir, SWITCH_FILE_NAME),
  `${JSON.stringify({ version: 1, workspaces: { [workspaceKey(WS_ON)]: true } }, null, 2)}\n`)
writeFileSync(join(home, SWITCH_FILE_NAME),
  `${JSON.stringify({ version: 1, workspaces: { [workspaceKey(WS_OFF)]: true } }, null, 2)}\n`)

// --- 2. Boot the real tree --------------------------------------------------
// `boot()` takes the *patch* layers, not the composed entries: the root
// `cordis.yml` is an empty entry list and every row arrives as a patch. The
// real launcher passes `[...bundlePatches, ...profilePatches, ...overlays]`
// (see `allPatches` in dsh/lib/profile-boot-*.js); reproducing that order here
// is what makes `dsh-base`'s `tools`/`system-prompt` rows actually mount, and
// therefore what lets a plugin injecting `tools` activate.
const bundlePatches = loadOverlayPatches(
  'dsh-cocos-workbench-verify',
  join(installedModules, '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'),
)
const overlayPatches = loadOverlayPatches('dsh-cocos-workbench-verify', overlay)

console.log(`booting dsh-base (${bundlePatches.length} patch steps) + dsh-cocos-workbench from ${home}\n`)
// `boot()` 自己不提供 `profileContext`：那是调用它的 launcher 经 `prepare` 挂上去的
// （实测：第 4 个参数传 `undefined` 时 `ctx.get('profileContext')` 是 undefined）。真实的
// `dsh` 启动器提供它，所以这里照 launcher 的做法挂一份，形状取宿主文档里的三个字段。
const ctx = await boot(
  'dsh-cocos-workbench-verify',
  rootConfig,
  [...bundlePatches, ...overlayPatches],
  (bootCtx) => {
    if (typeof bootCtx.provide === 'function') bootCtx.provide('profileContext')
    bootCtx.set('profileContext', { name: profileName, dir: profileDir, installAnchor: installedModules })
  },
  pathToFileURL(`${profilesDir}/`).href,
)

// 从这里到结尾都在 try/finally 里：任何一步抛了，树都要释放、临时 home 都要清掉，不能把
// `.dsh-verify/` 和一个还挂着的插件树留给下一次运行。
try {
  const pluginEntry = [...ctx.loader.entries()].find((entry) => entry.options.id === 'cocos4')
  check('loader created the cocos4 entry', pluginEntry !== undefined)
  check('cocos4 entry activated', pluginEntry?.fiber?.state === 2, `fiber state ${String(pluginEntry?.fiber?.state)}`)

  // --- 3. The tool must be live in the registry -------------------------------
  const definition = ctx.tools.get('cocos_ping')
  check('cocos_ping registered on the live registry', definition !== undefined)
  check('cocos_ping is in the model-facing schema list', ctx.tools.schemas().some((s) => s.name === 'cocos_ping'))

  const version = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version
  const result = await ctx.tools.execute({
    callId: 'verify-dsh-1',
    name: 'cocos_ping',
    arguments: {},
    signal: AbortSignal.timeout(15_000),
  })
  const text = result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
  console.log(`\n--- cocos_ping result ---\n${text}\n`)
  check('cocos_ping reports the package version', text.includes(version), text.split('\n')[0])

  // --- 3b. `cocos_doctor` must be live through the real loader too ------------
  check('cocos_doctor is in the model-facing schema list', ctx.tools.schemas().some((s) => s.name === 'cocos_doctor'))
  const doctorResult = await ctx.tools.execute({
    callId: 'verify-dsh-2',
    name: 'cocos_doctor',
    arguments: {},
    signal: AbortSignal.timeout(180_000),
  })
  const doctorText = doctorResult.content
    .map((block) => (block.type === 'text' ? block.text : `[${block.type}]`))
    .join('\n')
  console.log(`\n--- cocos_doctor result ---\n${doctorText}\n`)
  check('cocos_doctor runs under the real loader', doctorResult.isError === false, doctorText.split('\n')[0])
  check(
    'cocos_doctor selects the bundled Node 24 (ABI 137)',
    doctorResult.value?.nodeAbi === '137',
    `abi=${doctorResult.value?.nodeAbi} at ${doctorResult.value?.nodePath}`,
  )
  check(
    'cocos_doctor reports the environment verdict',
    typeof doctorResult.value?.ok === 'boolean'
    && Array.isArray(doctorResult.value?.requiredFiles)
    && Array.isArray(doctorResult.value?.fixes),
    `ok=${doctorResult.value?.ok} files=${doctorResult.value?.requiredFiles?.length}`,
  )

  // --- 3c. `cocos_create` must be reachable through the real loader -----------
  // A full create would take minutes here (scaffold + cold MCP + a build), so the
  // loader-level check is the surface plus one locally rejected call: that proves
  // the tool is dispatched by the live registry without touching the disk.
  check('cocos_create is in the model-facing schema list', ctx.tools.schemas().some((s) => s.name === 'cocos_create'))
  const createResult = await ctx.tools.execute({
    callId: 'verify-dsh-3',
    name: 'cocos_create',
    arguments: { project: join(packageRoot, '.dsh-verify', 'never-created'), sceneName: 'Main.scene' },
    signal: AbortSignal.timeout(30_000),
  })
  const createText = createResult.content
    .map((block) => (block.type === 'text' ? block.text : `[${block.type}]`))
    .join('\\n')
  check('cocos_create runs under the real loader', createResult.isError === false, createText.split('\\n')[0])
  check(
    'cocos_create rejects an unusable scene name before spawning anything',
    createText.includes('without the ".scene" extension') && createResult.value?.buildable === false,
    `buildable=${createResult.value?.buildable}`,
  )

  // --- 3d. 工作区级工具开关：真实 Loader、真实 profileContext ------------------
  // 记录写在 `profileDir` 下（boot 之前），而进程里没有 `DSH_PROFILE_DIR`。开关能生效，
  // 就说明 store 是从宿主的 `profileContext.dir` 找到 profile 目录的。
  const profileContext = ctx.get('profileContext')
  console.log(`\n--- environment seen by the plugin ---`)
  console.log(`DSH_HOME=${String(process.env.DSH_HOME)}  DSH_PROFILE=${String(process.env.DSH_PROFILE)}  `
    + `DSH_PROFILE_DIR=${String(process.env.DSH_PROFILE_DIR)}`)
  console.log(`profileContext=${profileContext === undefined ? '(absent)' : JSON.stringify({ name: profileContext.name, dir: profileContext.dir })}`)
  console.log(`plugin config=${JSON.stringify(pluginEntry?.options?.config)}\n`)
  check(
    'the tree exposes profileContext with an absolute dir',
    profileContext !== undefined && typeof profileContext.dir === 'string' && isAbsolute(profileContext.dir),
    `dir=${String(profileContext?.dir)} name=${String(profileContext?.name)}`,
  )

  /** 以 agent 为键的 scope，与 `dsh-agent-loop` 的做法一致。 */
  function mintAgent(header) {
    const agent = { session: { header, append: async () => {} } }
    const scope = scopeModule.createScope(ctx, agent)
    scopeModule.bindScopeParent(agent, standingKey)
    agent.ctx = scope.ctx.extend({ agent })
    return agent
  }
  scopeModule = await import(pathToFileURL(join(installedModules, '@deepseek-ai', 'dsh-scope', 'lib', 'index.js')).href)
  const standingKey = {}
  const standing = scopeModule.createScope(ctx, standingKey)
  const cocosToolsOf = (agent) => ctx.tools.schemas(agent).map((schema) => schema.name)
    .filter((name) => name.startsWith('cocos_'))

  const switchedOn = mintAgent({ id: 'verify-ws-on', cwd: WS_ON })
  const untouched = mintAgent({ id: 'verify-ws-off', cwd: WS_OFF })
  await ctx.parallel('agent/created', { agent: switchedOn })
  await ctx.parallel('agent/created', { agent: untouched })
  check(
    'a workspace switched on in <profileContext.dir>/cocos-switch.json sees all fifteen tools',
    cocosToolsOf(switchedOn).length === 15,
    `${cocosToolsOf(switchedOn).length}`,
  )
  check(
    'the file on the environment-variable fallback path is not read (WS_OFF stays hidden)',
    cocosToolsOf(untouched).length === 0,
    cocosToolsOf(untouched).join(',') || '(none)',
  )
  check(
    'the global registry is unaffected by either switch',
    ctx.tools.schemas().filter((schema) => schema.name.startsWith('cocos_')).length === 15,
  )
  await standing.dispose()

  // --- 3e. The system-prompt section must reach the real assembly --------------
  // The section is worthless if it never makes it into the prompt the model sees,
  // and `verify:prompt` only proves it on a hand-built context. Here it is the
  // prompt assembly of a real DSH boot, after a real `cocos_doctor` call — which
  // is also the moment the engine line is supposed to stop saying "not probed".
  //
  // 装配要带一个**开关开着**的会话 scope：没有会话就没有工作区可查，不带 scope 的
  // 装配跟随缺省（隐藏），那一段会是空串。
  const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
  /** 本插件那一段的正文；被遮挡时是空串（section 本身无条件注册，所以不能只看它在不在）。 */
  const cocosSectionText = (anAssembly) =>
    anAssembly.sections.find((section) => section.name === 'dsh-cocos-workbench:cocos')?.text ?? ''
  const unscoped = await ctx.systemPrompt.assemble()
  check(
    'the unscoped assembly follows the default: the Cocos section is empty',
    cocosSectionText(unscoped) === '',
    `${cocosSectionText(unscoped).length} chars in ${unscoped.sections.length} sections`,
  )
  const assembly = await ctx.systemPrompt.assemble({ scope: switchedOn })
  const promptText = renderPrompt(assembly)
  check(
    'the Cocos section reached the real prompt assembly for a switched-on session',
    cocosSectionText(assembly).includes('Cocos Creator 4'),
    `${cocosSectionText(assembly).length} chars in ${assembly.sections.length} sections`,
  )
  check(
    'the assembled prompt carries the six-step pipeline',
    promptText.includes('cocos_doctor') && promptText.includes('cocos_configure_env')
    && promptText.includes('cocos_create') && promptText.includes('cocos_scene_create')
    && promptText.includes('cocos_build') && promptText.includes('cocos_preview'),
  )
  check(
    'the assembled prompt does not enumerate the MCP catalogue',
    !promptText.includes('scene-create-node-by-type') && !promptText.includes('scene-add-component'),
  )
  check(
    'the engine line follows the doctor call',
    promptText.includes('4.0.0-beta.2') || promptText.includes('engine-src'),
    promptText.split('\n').find((line) => line.startsWith('Project:')),
  )

  // --- 4. Teardown ------------------------------------------------------------
  // 「干净」要有证据：释放后，本插件的工具从注册表里消失（释放前上面数过是 15 个）。以前
  // 这里是一条恒真的检查。先只放本插件这一根 fiber——`tools` 服务是树里别的插件提供的，整棵
  // 树一放它自己也没了，就数不出任何东西。
  await pluginEntry.fiber.dispose()
  const leftover = ctx.tools.schemas().filter((schema) => schema.name.startsWith('cocos_'))
  check('unloading the plugin unregisters its tools', leftover.length === 0, `${leftover.length} cocos tool(s) still registered`)
  await ctx.fiber.dispose()
  check('tree disposed cleanly', true, 'the whole tree disposed without throwing')
} catch (error) {
  check('the boot script ran to the end', false, error instanceof Error ? error.stack ?? error.message : String(error))
  try {
    await ctx.fiber.dispose()
  } catch (second) {
    console.error('could not dispose the tree:', second instanceof Error ? second.message : String(second))
  }
} finally {
  // Leave the checkout clean, but never turn cleanup into the reported failure:
  // the assertions above are the verdict.
  try {
    removeTree(home)
    rmSync(overlay, { force: true })
  } catch (error) {
    console.warn(`(could not clean up ${verifyRoot}: ${error?.code ?? error})`)
  }
}

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}
