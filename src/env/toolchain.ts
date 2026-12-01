/**
 * `<cli>/static/tools` toolchain probe.
 *
 * The CLI downloads a set of native texture/lightmap/packaging tools into
 * `static/tools` on `npm run download-tools`. A checkout with a complete
 * `dist/` but an empty `static/tools` builds simple 3D projects and then fails
 * deep inside texture compression with a missing-executable error — the classic
 * half-installed state the design's failure-mode table calls out (§9).
 *
 * The essential set below is copied from `workflow/download-tools.js` in
 * cocos-cli 0.2.0-beta.2 (`essential: true` entries). It is a constant rather
 * than a probe of the CLI's source because the CLI does not export it, and
 * because the doctor report must stay useful when the checkout's `workflow/`
 * directory is absent (packaged CLI distributions ship only `dist/`).
 *
 * @module dsh-cocos-workbench/env/toolchain
 */

import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDirectory, isFile, readJsonFile, asRecord } from './fs-util.js'
import type { ToolchainCheck } from './types.js'

/** Essential tools per platform, from `workflow/download-tools.js`. */
const ESSENTIAL: Record<string, string[]> = {
  win32: [
    'PVRTexTool_win32',
    'mali_win32',
    'libwebp_win32',
    'astc-encoder',
    'lightmap-tools',
    'LightFX',
    'cmft',
    'cmake',
  ],
  darwin: [
    'PVRTexTool_darwin',
    'mali_darwin',
    'libwebp_darwin',
    'astc-encoder',
    'lightmap-tools',
    'LightFX',
    'cmft',
    'cmake',
  ],
  linux: [
    'PVRTexTool_linux',
    'mali_linux',
    'libwebp_linux',
    'astc-encoder',
    'lightmap-tools',
    'LightFX',
    'cmft',
    'cmake',
  ],
}

/** Non-essential tools worth mentioning when present. */
const OPTIONAL = ['unzip.exe', 'openSSLWin64', 'Python27-win32', 'xiaomi-pack-tools', 'quickgame-toolkit', 'huawei-rpk-tools', 'keystore']

/** The essential set for this platform (falls back to win32's, the strictest). */
export function essentialTools(): string[] {
  return ESSENTIAL[process.platform] ?? ESSENTIAL.win32 ?? []
}

/**
 * Whether one tool counts as installed.
 *
 * A file counts (`unzip.exe` is a bare file, and packaged builds have
 * historically shipped both shapes). A directory only counts when it is not
 * empty: `download-tools` creates the directory before it extracts, so an
 * interrupted run leaves a bare folder behind and must not read as complete.
 */
function toolPresent(path: string): boolean {
  if (isFile(path)) return true
  if (!isDirectory(path)) return false
  try {
    return readdirSync(path).length > 0
  } catch {
    return false
  }
}

/** Probe `<cliRoot>/static/tools`. */
export function resolveToolchain(cliRoot: string): ToolchainCheck {
  const root = join(cliRoot, 'static', 'tools')
  const manifestPath = join(root, 'manifest.json')
  const essential = essentialTools()
  const installed: string[] = []
  const missing: string[] = []
  const extras: string[] = []

  for (const tool of essential) {
    const path = join(root, tool)
    if (toolPresent(path)) installed.push(tool)
    else missing.push(tool)
  }
  for (const tool of OPTIONAL) {
    const path = join(root, tool)
    if (toolPresent(path)) extras.push(tool)
  }

  const manifestPresent = isFile(manifestPath)
  // A manifest that cannot be parsed means `download-tools` will re-download
  // everything, which is slow but harmless; report it as missing so the model
  // suggests a repair instead of a 20-minute silent re-fetch.
  let manifestValid = false
  if (manifestPresent) {
    const { value } = readJsonFile(manifestPath)
    manifestValid = asRecord(value) !== undefined
  }

  return {
    root,
    manifestPath,
    manifestPresent: manifestValid,
    installed,
    missing,
    essential,
    extras,
    complete: missing.length === 0 && manifestValid,
  }
}
