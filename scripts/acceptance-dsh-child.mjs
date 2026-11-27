/**
 * Helper for `scripts/verify-acceptance.mjs` criterion 7 ("no Cocos process
 * survives DSH exit").
 *
 * It boots a **real** DeepSeek Harness tree (the same `boot()` path the `dsh`
 * launcher uses), starts the Cocos MCP daemon and the preview server through the
 * live tool registry, reports the OS pids/ports on stdout, and then either
 *
 *   --mode graceful : disposes the tree (what quitting DSH does) and exits 0;
 *   --mode hold     : stays alive until the parent kills it (hard exit).
 *
 * The parent asserts that no `node.exe` running `start-mcp-server` and no
 * listener on the reported ports survive.
 *
 * Not meant to be run by hand; see `scripts/verify-acceptance.mjs`.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')

/** Minimal argv parsing: every option is `--name value`. */
function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) continue
    out[token.slice(2)] = argv[index + 1]
    index += 1
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
const mode = args.mode ?? 'graceful'
const project = args.project
const platform = args.platform ?? 'web-mobile'
const home = resolve(args.home)
const overlay = resolve(args.overlay ?? join(home, 'overlay.yml'))
const profilesDir = join(home, 'profiles')
const profileName = 'cocos4-acceptance'
const profileDir = join(profilesDir, profileName)
const flatModules = join(profilesDir, 'node_modules')

if (!project) {
  console.error('missing --project')
  process.exit(2)
}

/** Where the running DSH installation keeps its plugin packages. */
const installedModules = resolve(process.env.DSH_PROFILES_MODULES
  ?? join(process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? process.env.HOME, '.dsh'), 'profiles', 'node_modules'))

if (!existsSync(installedModules)) {
  console.error(`Cannot find installed plugin packages at ${installedModules}`)
  process.exit(2)
}

// Redirect the Harness home *after* locating the installation (same order as
// scripts/verify-dsh-boot.mjs).
process.env.DSH_HOME = home

const { boot, loadOverlayPatches } = await import(
  pathToFileURL(join(installedModules, '@deepseek-ai', 'dsh-app-boot', 'lib', 'index.js')).href
)

/** Delete a tree that holds junctions (rmSync fails with EPERM on Windows). */
function removeTree(target) {
  if (!existsSync(target)) return
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const child = join(target, entry.name)
    if (lstatSync(child).isSymbolicLink()) unlinkSync(child)
    else if (entry.isDirectory()) removeTree(child)
    else unlinkSync(child)
  }
  rmdirSync(target)
}

function linkPackage(from, to) {
  try {
    symlinkSync(from, to, 'junction')
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error
  }
}

removeTree(home)
mkdirSync(flatModules, { recursive: true })
mkdirSync(profileDir, { recursive: true })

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
linkPackage(packageRoot, join(flatModules, 'dsh-cocos-workbench'))

writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({
  name: `dsh-profile-${profileName}`,
  private: true,
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
}, null, 2)}\n`)
const rootConfig = join(profileDir, 'cordis.yml')
writeFileSync(rootConfig, '[]\n')
mkdirSync(dirname(overlay), { recursive: true })
writeFileSync(overlay, [
  '# Acceptance overlay: mounts dsh-cocos-workbench into a headless profile.',
  '- insert:',
  '    - id: cocos4',
  "      name: 'dsh-cocos-workbench'",
  '',
].join('\n'))

const bundlePatches = loadOverlayPatches(
  'dsh-cocos-workbench-acceptance',
  join(installedModules, '@deepseek-ai', 'dsh-base', 'cordis.patch.yml'),
)
const overlayPatches = loadOverlayPatches('dsh-cocos-workbench-acceptance', overlay)

const ctx = await boot(
  'dsh-cocos-workbench-acceptance',
  rootConfig,
  [...bundlePatches, ...overlayPatches],
  undefined,
  pathToFileURL(`${profilesDir}/`).href,
)

async function runTool(name, toolArgs, timeoutMs) {
  const result = await ctx.tools.execute({
    callId: `acceptance-${Math.random().toString(36).slice(2, 8)}`,
    name,
    arguments: toolArgs,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = result.content.map((block) => (block.type === 'text' ? block.text : `[${block.type}]`)).join('\n')
  return { value: JSON.parse(JSON.stringify(result.value ?? {})), text, isError: result.isError === true }
}

const entry = [...ctx.loader.entries()].find((item) => item.options.id === 'cocos4')
if (entry?.fiber?.state !== 2) {
  console.log(`CHILD_ERROR plugin entry state ${String(entry?.fiber?.state)}`)
  process.exit(3)
}

const daemon = await runTool('cocos_mcp_status', { project, action: 'start' }, 180_000)
const preview = await runTool('cocos_preview', { project, platform, action: 'start' }, 60_000)

const daemonRow = (daemon.value?.daemons ?? [])[0] ?? {}
console.log(`CHILD_RESULT ${JSON.stringify({
  dshPid: process.pid,
  daemon: {
    ok: daemon.value?.ok === true,
    pid: daemonRow.pid ?? null,
    port: daemonRow.port ?? null,
    state: daemonRow.state ?? null,
    message: daemon.text.split('\n')[0] ?? null,
  },
  preview: {
    ok: preview.value?.ok === true,
    port: preview.value?.port ?? null,
    url: preview.value?.url ?? null,
    root: preview.value?.root ?? null,
    message: preview.text.split('\n')[0] ?? null,
  },
})}`)

if (mode === 'hold') {
  console.log('CHILD_HOLDING')
  // Keep the event loop alive; the parent terminates this process.
  setInterval(() => {}, 1_000)
} else {
  await ctx.fiber.dispose()
  console.log('CHILD_DISPOSED')
  try {
    removeTree(home)
  } catch (error) {
    console.log(`CHILD_CLEANUP_WARN ${error?.code ?? error}`)
  }
  process.exit(0)
}
