/**
 * Publish the browser half: `src/client.js` → `lib/client.js`.
 *
 * A copy, not a build. The client is a prebuilt module-system bundle that the
 * DSH Web shell loads with `window.__ModuleLoader__.load({ id, factory })`; it
 * is already the artifact, so there is nothing to transpile or bundle.
 *
 * Why `tsc` never touches it: `tsconfig.json`'s `include` lists TypeScript
 * sources only, so a `.js` file is not in that set. `src/client.js` exists so the source sits
 * beside the Host half; this script is what puts it in the published `lib/`.
 *
 * Why not a symlink or a re-export shim: the shell fetches this file over HTTP
 * from the profile's `node_modules`, and on Windows a symlink into a pnpm store
 * is the first thing to break. A byte-identical copy is the boring answer that
 * keeps working.
 *
 * Run: `node scripts/build-client.mjs` (part of `npm run build`).
 *
 * @module dsh-cocos-workbench/scripts/build-client
 */

import { copyFile, mkdir, stat } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

/** This file's directory (`<package>/scripts`). */
const here = dirname(fileURLToPath(import.meta.url))

/** Package root. */
const root = dirname(here)

/** Source bundle. */
const source = join(root, 'src', 'client.js')

/** Published bundle. */
const target = join(root, 'lib', 'client.js')

/** `lib/` itself; created when a clean checkout has never run tsc. */
const targetDir = dirname(target)

/**
 * Copy the bundle and report both ends.
 *
 * A missing `src/client.js` is a real failure (the package would publish without
 * a browser half), so it exits non-zero rather than warning: `npm run build`
 * must not succeed while `lib/client.js` is stale or absent.
 */
async function main() {
  const before = await stat(source).catch(() => null)
  if (before === null) {
    console.error(`build-client: ${relative(root, source)} does not exist.`)
    process.exitCode = 1
    return
  }

  await mkdir(targetDir, { recursive: true })
  await copyFile(source, target)

  const after = await stat(target)
  console.log(
    `build-client: ${relative(root, source)} → ${relative(root, target)} `
    + `(${after.size} bytes, source ${before.size} bytes)`,
  )
  if (after.size !== before.size) {
    console.error('build-client: copied size differs from the source.')
    process.exitCode = 1
  }
}

await main()
