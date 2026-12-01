/**
 * The `cocos create` scaffold step.
 *
 * The CLI writes exactly four things — `package.json`, `settings/v2/packages/`,
 * `library/` and `temp/` — and **no `assets/` directory**, so this step alone
 * never yields a buildable project. It is kept separate from the scene step
 * because the two fail for unrelated reasons: this one fails on a missing engine
 * or a dirty target directory, the scene step fails on the MCP server.
 *
 * Two CLI quirks are load-bearing here:
 *
 * 1. `--engine-path` is a **global** option (`dist/cli.js`), so it must precede
 *    the subcommand. Placed after `create`, commander treats it as an unknown
 *    subcommand option and Node fails with `bad option: --engine-path`.
 * 2. `-t` only recognises `2d`; every other spelling silently becomes `3d`
 *    (`options.type === '2d' ? '2d' : '3d'`), so the value is normalised here
 *    instead of letting the CLI guess.
 *
 * @module dsh-cocos-workbench/create/scaffold
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { runProcess } from '../env/process.js'
import { isDirectory, isFile } from '../env/fs-util.js'
import type { ProjectType, ScaffoldResult } from './types.js'

/** The `package.json` every Cocos project must carry. */
export function packageJsonOf(projectPath: string): string {
  return join(projectPath, 'package.json')
}

/**
 * Whether a directory is already a Cocos project.
 *
 * `package.json` is the CLI's own test (`dist/commands/base.js`), so matching it
 * keeps `cocos_create` and `cocos build` in agreement about what a project is.
 */
export function isCocosProject(projectPath: string): boolean {
  return isFile(packageJsonOf(projectPath))
}

/** Trim trailing blank lines and cap a captured stream to its last `limit` lines. */
function tailLines(text: string, limit = 12): string[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim() !== '')
  return lines.slice(Math.max(0, lines.length - limit))
}

/**
 * Lift the CLI's own error line out of its output.
 *
 * The CLI prints `Error: <message>` (and, on the project-exists path, a stack
 * trace) before the generic `✗ Failed to create project.` banner, so the first
 * `Error:` line is the actionable one.
 */
function failureReason(stdout: string, stderr: string): string | undefined {
  const combined = `${stderr}\n${stdout}`
  for (const line of combined.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (/^Error:\s+/i.test(trimmed)) return trimmed.replace(/^Error:\s+/i, '')
  }
  for (const line of combined.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('✗')) return trimmed.replace(/^✗\s*/, '')
  }
  const tail = tailLines(combined, 1)
  return tail.length > 0 ? tail[0] : undefined
}

/** Input for one scaffold run. */
export interface ScaffoldInput {
  projectPath: string
  type: ProjectType
  /** Node 24 binary; the caller resolved it through the Env Resolver. */
  nodePath: string
  /** Absolute path of the CLI's `dist/cli.js`. */
  cliPath: string
  /** Engine SDK root; passed through the global `--engine-path` when known. */
  enginePath?: string
  timeoutMs: number
  signal?: AbortSignal
}

/**
 * Run `node <cli> [--engine-path <engine>] create -j <project> -t <type>`.
 *
 * Arguments are always passed as an array — never a shell string — because both
 * the project path and the engine path can contain spaces and non-ASCII
 * characters (`E:\A08_AIGC\game\OpenCocos\...`).
 */
export async function runScaffold(input: ScaffoldInput): Promise<ScaffoldResult> {
  const existed = isCocosProject(input.projectPath)
  if (existed) {
    return {
      ok: false,
      exitCode: null,
      existed: true,
      reason: `A Cocos project already exists at ${input.projectPath} (package.json is present). `
        + 'cocos_create never overwrites an existing project: pick another directory, or call '
        + 'cocos_scene_create to add a scene to this one.',
      durationMs: 0,
      output: [],
    }
  }

  const args = [input.cliPath]
  if (input.enginePath !== undefined && input.enginePath !== '') {
    args.push('--engine-path', input.enginePath)
  }
  args.push('create', '-j', input.projectPath, '-t', input.type)

  // The child runs with cwd = the parent directory, which keeps any incidental
  // output next to the project instead of inside the plugin checkout.
  //
  // That cwd must exist *before* spawn: when it does not, Node reports
  // `spawn <node.exe> ENOENT`, which reads like the executable is missing and
  // sends the reader hunting for a bad nodePath. Observed on a first run against
  // a fresh `projects/` folder that had never been created. Creating it here
  // makes `cocos_create { project: '…/newdir/game' }` work on a bare workspace.
  const parent = dirname(input.projectPath)
  let parentError: string | undefined
  try {
    mkdirSync(parent, { recursive: true })
  } catch (error) {
    parentError = error instanceof Error ? error.message : String(error)
  }
  if (parentError !== undefined || !isDirectory(parent)) {
    return {
      ok: false,
      exitCode: null,
      existed: false,
      durationMs: 0,
      output: [],
      reason: `Could not create the parent directory ${parent} for the new project`
        + `${parentError === undefined ? '' : `: ${parentError}`}. `
        + 'cocos_create needs a writable parent directory; passing the project path itself '
        + 'is not enough because the directory must be creatable by this process.',
    }
  }

  const run = await runProcess(input.nodePath, args, {
    cwd: parent,
    timeoutMs: input.timeoutMs,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    env: { ...process.env, DSH_COCOS4_CREATE: '1' },
  })

  const output = [...tailLines(run.stdout, 8), ...tailLines(run.stderr, 8)]
  const base: ScaffoldResult = {
    ok: false,
    exitCode: run.exitCode,
    existed: false,
    durationMs: run.durationMs,
    output,
  }

  if (run.spawnError !== undefined) {
    return { ...base, reason: `Could not start the cocos CLI: ${run.spawnError}` }
  }
  if (run.timedOut) {
    return { ...base, reason: `cocos create did not finish within ${input.timeoutMs} ms.` }
  }
  if (run.aborted) {
    return { ...base, reason: 'cocos create was cancelled.' }
  }

  // The CLI's exit code is authoritative, but it prints the success banner and
  // exits 0 only after writing the project, so cross-check the file it promises.
  const packageJson = packageJsonOf(input.projectPath)
  const written = isFile(packageJson)
  if (run.exitCode !== 0) {
    return {
      ...base,
      reason: failureReason(run.stdout, run.stderr)
        ?? `cocos create exited with code ${run.exitCode ?? 'null'}.`,
    }
  }
  if (!written) {
    return {
      ...base,
      reason: `cocos create reported success but ${packageJson} is missing.`,
    }
  }

  return { ...base, ok: true, packageJson }
}

// ---------------------------------------------------------------------------
// `assets/` 骨架。
// ---------------------------------------------------------------------------

/** 每个新项目 `assets/` 下预建的目录，按列出顺序。 */
export const ASSET_SKELETON_DIRS: readonly string[] = [
  'scripts',
  'prefabs',
  'textures',
  'ui',
  'audio',
  'resources',
]

/** 3d 项目额外预建的目录。 */
export const ASSET_SKELETON_DIRS_3D: readonly string[] = ['models', 'materials']

/** 某一类项目的完整骨架。 */
export function assetSkeletonDirs(type: ProjectType): readonly string[] {
  return type === '3d' ? [...ASSET_SKELETON_DIRS, ...ASSET_SKELETON_DIRS_3D] : ASSET_SKELETON_DIRS
}

/**
 * 给刚建好的项目补 `assets/` 骨架，返回没建出来的目录名（全部成功时为空）。
 *
 * `cocos create` 不建 `assets/`，场景步骤只在根下留一个 `.scene`；没有约定时，
 * 后续每个会话往里放素材都会自己起目录名。目录故意留空：场景步骤一启动资源库，
 * 它就会像对待拖进编辑器的文件夹一样给每个目录补 `.meta`。
 *
 * 不抛错：`assets/` 建不出来只是少了几个空目录，项目仍然可构建，调用方只需要知道缺了哪些。
 */
export function ensureAssetSkeleton(projectPath: string, type: ProjectType): string[] {
  const missing: string[] = []
  for (const dir of assetSkeletonDirs(type)) {
    try {
      mkdirSync(join(projectPath, 'assets', dir), { recursive: true })
    } catch {
      missing.push(dir)
    }
  }
  return missing
}
