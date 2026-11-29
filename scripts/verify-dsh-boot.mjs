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
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
const ctx = await boot(
  'dsh-cocos-workbench-verify',
  rootConfig,
  [...bundlePatches, ...overlayPatches],
  undefined,
  pathToFileURL(`${profilesDir}/`).href,
)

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

// --- 3d. The system-prompt section must reach the real assembly --------------
// The section is worthless if it never makes it into the prompt the model sees,
// and `verify:prompt` only proves it on a hand-built context. Here it is the
// prompt assembly of a real DSH boot, after a real `cocos_doctor` call — which
// is also the moment the engine line is supposed to stop saying "not probed".
const { renderPrompt } = await import('@deepseek-ai/dsh-system-prompt')
const assembly = await ctx.systemPrompt.assemble()
const promptText = renderPrompt(assembly)
check(
  'the Cocos section reached the real prompt assembly',
  assembly.sections.some((section) => section.name === 'dsh-cocos-workbench:cocos'),
  `${assembly.sections.length} sections`,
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
await ctx.fiber.dispose()
check('tree disposed cleanly', true)

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.error('FAILED:', failed.map((entry) => entry.label).join('; '))
  process.exitCode = 1
}

// Leave the checkout clean, but never turn cleanup into the reported failure:
// the assertions above are the verdict.
try {
  removeTree(home)
  rmSync(overlay, { force: true })
} catch (error) {
  console.warn(`(could not clean up ${verifyRoot}: ${error?.code ?? error})`)
}
