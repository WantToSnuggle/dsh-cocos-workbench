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

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { runProcess } from '../env/process.js'
import { isDirectory, isFile } from '../env/fs-util.js'
import { DESIGN_INDEX_NAME, refreshIndex } from '../workbench/docs.js'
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

// ---------------------------------------------------------------------------
// `game-design/` 骨架。
// ---------------------------------------------------------------------------

/**
 * 设计文档目录名，项目根下、与 `assets/` 平级。
 *
 * 不放进 `assets/`：那里归 Cocos 资源库管，每个文件都要生成 `.meta`、被导入
 * `library/`、还可能被打进构建包。设计文档这三件事都不需要，放进去只是让引擎
 * 去跟踪一份它用不上的文件。
 */
export const DESIGN_DIR = 'game-design'

/** 新项目里预置的模板文档名。 */
export const DESIGN_TEMPLATE_NAME = '设计文档.md'

/**
 * 模板文档的内容。
 *
 * 刻意留成骨架而不是范文：用户点开就看到一个可以直接往上写的结构，而不是
 * 一段需要先删掉的示例文字。
 */
export const DESIGN_TEMPLATE_BODY = `# 设计文档

## 玩法

## 操作

## 数值

## 待办
`

/**
 * 给刚建好的项目补 `game-design/` 与一份模板文档。
 *
 * @returns 没建出来的东西（目录名或文件名）；全部成功时为空。
 *
 * 已存在的文件不覆盖：重建一个旧项目时，用户自己写的文档必须原样留着，
 * 所以模板只在文件不存在时才写。
 */
export function ensureDesignDocs(projectPath: string): string[] {
  const missing: string[] = []
  const dir = join(projectPath, DESIGN_DIR)
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return [DESIGN_DIR]
  }
  const template = join(dir, DESIGN_TEMPLATE_NAME)
  try {
    if (!existsSync(template)) writeFileSync(template, DESIGN_TEMPLATE_BODY, 'utf8')
  } catch {
    missing.push(DESIGN_TEMPLATE_NAME)
  }
  // 索引要等模板落盘之后再生成，否则新建的项目第一次打开时索引是空的，
  // 得等用户动一次文档才出现——那正是最需要它的时候。
  if (!refreshIndex(projectPath)) missing.push(DESIGN_INDEX_NAME)
  return missing
}

// ---------------------------------------------------------------------------
// `AGENTS.md`：给人和别的 AI 工具看的项目约定。
// ---------------------------------------------------------------------------

/**
 * 项目根下的协作说明文件名。
 *
 * 必须是复数 `AGENTS.md`：DSH、Cursor、Copilot、Claude Code 都只按这个精确
 * 文件名查找，单数 `AGENT.md` 谁都不会读，而且**不会报错**——文件明明在那儿，
 * 助手就是看不见。
 */
export const AGENTS_DOC_NAME = 'AGENTS.md'

/**
 * 项目约定文档的内容。
 *
 * 刻意不提任何 DSH 插件工具：这份文件是给「只有编辑器、没有插件」的助手
 * （Cursor、Copilot 之类）读的，写进 `cocos_build` 之类的工具名只会让它们
 * 以为自己能调用。同理也不写构建命令——那依赖本机引擎路径，写死必过期。
 *
 * 用数组拼接而不是模板字符串：正文里全是行内代码和围栏代码块，模板字符串
 * 每一处反引号都要转义，改一次错一次。
 */
export const AGENTS_DOC_BODY = [
  '# 项目约定',
  '',
  'Cocos Creator 4 项目。以下是任何人或 AI 在这个项目里动手前必须先知道的事。',
  '',
  '## 先读这里',
  '',
  '- `game-design/设计文档.md` —— 玩法、操作、数值。改玩法前先看，改完同步更新。',
  '- `assets/` —— Cocos 资源库，目录结构和文件名都受引擎管理。',
  '',
  '## 不要碰这些目录',
  '',
  '`library/` `temp/` `build/` `profiles/` `local/` 由编辑器生成或维护。手改会在下次打开时',
  '被覆盖；`library/` 改坏了编辑器要重建全部索引。这些目录已写进 `.gitignore`，不该入库。',
  '',
  '## 硬约束一：构建不查类型',
  '',
  'Cocos 构建器用 Babel 转译，**不做类型检查**。类型写错、方法名拼错、组件没挂上，',
  '构建一律成功，产物照样打进去，只有运行时才炸。',
  '',
  '实测过：一个故意写 `const x: number = \'not a number\'` 加 `this.doesNotExist()` 的组件，',
  '构建日志写着 `✓ No assets-related TypeScript errors found!`，产物里错误调用原样保留。',
  '',
  '所以写完代码必须自己跑类型检查，不能以「构建通过」作为完成的证据。',
  '',
  '## 硬约束二：脚本三处名字必须一致',
  '',
  '`@ccclass(\'X\')` 的字符串、`export class X`、文件名 `X.ts`，三者必须完全一致。',
  '不一致时不一定立刻报错，但组件会挂不上，且**没有任何错误提示**。',
  '',
  '## 硬约束三：@property 不加就不生效',
  '',
  '字段不加 `@property` 装饰器，在编辑器属性检查器里看不见、存不进场景、运行时永远',
  '是默认值。这类问题肉眼看不出来。',
  '',
  '## 硬约束四：生命周期方法名',
  '',
  '`onLoad` / `start` / `update` / `onDestroy` 必须小写且拼对。写成 `Start()` 不报错，',
  '但永远不会执行。',
  '',
  '## 资源加载',
  '',
  '`resources.load` 的路径**不带扩展名**，且只有 `assets/resources/` 下的文件能这样加载：',
  '',
  '```ts',
  "resources.load('textures/hero/spriteFrame', SpriteFrame, (err, sf) => { /* ... */ });",
  '```',
  '',
  '## 不要手工编辑场景和预制体',
  '',
  '`*.scene` 和 `*.prefab` 是 JSON，里面靠 UUID 互相引用。手工改极易断引用，而且断了之后',
  '编辑器不报错，只是场景里少了个东西。改场景请在编辑器里操作。',
  '',
  '## 类型检查怎么跑',
  '',
  '编辑器生成的 `temp/tsconfig.cocos.json` 有 bug：`types` 写的是 `./temp/declarations/cc`，',
  '但文件就在同目录，相对解析变成 `temp/temp/...`，直接跑必然报 `TS2688`。',
  '',
  '不要改那个文件（编辑器会重写）。另建 `temp/tsconfig.probe.json`：',
  '',
  '```json',
  '{',
  '  "compilerOptions": {',
  '    "target": "ES2015",',
  '    "module": "ES2015",',
  '    "strict": true,',
  '    "strictNullChecks": false,',
  '    "noImplicitAny": false,',
  '    "strictPropertyInitialization": false,',
  '    "types": ["cc", "jsb", "cc.custom-macro", "cc.env"],',
  '    "typeRoots": ["./declarations"],',
  '    "skipLibCheck": true,',
  '    "experimentalDecorators": true,',
  '    "isolatedModules": true,',
  '    "moduleResolution": "node",',
  '    "noEmit": true',
  '  },',
  '  "include": ["../assets/**/*"],',
  '  "exclude": ["../node_modules", "../library", "../local", "../build", "../profiles"]',
  '}',
  '```',
  '',
  '```bash',
  'npx tsc --noEmit -p temp/tsconfig.probe.json',
  '```',
  '',
  '**只认退出码**：0 = 通过，2 = 有错。没有错误时 tsc 一行都不打印，不要误判成命令没执行。',
  '',
  '`skipLibCheck` 是必须的——引擎自带的 `cc.d.ts` 与新版 TypeScript 不兼容，不开会淹在',
  '几十条引擎自身的报错里。',
  '',
  '## 验证的边界',
  '',
  '只写代码的话，到这里为止：类型检查能保证类型对，**不能保证跑起来对**。',
  '',
  '运行时行为（组件有没有挂上、`start()` 有没有执行、点了有没有反应）无法靠读代码或跑',
  '类型检查确认，必须在 Cocos Creator 编辑器里打开项目预览才能看到。',
  '',
  '所以交付时必须说清楚自己验证到哪一步：**类型检查通过不等于功能可用**。需要用户在',
  '编辑器里确认的事，要明确列出来，不要用「已完成」「可以用了」掩盖没验证的部分。',
  '',
].join('\n')

/**
 * 给刚建好的项目写 `AGENTS.md`。
 *
 * @returns 没写出来的文件名；成功时为空。
 *
 * 已存在的文件不覆盖：用户可能已经自己写过约定，重建项目时必须原样留着。
 */
export function ensureAgentsDoc(projectPath: string): string[] {
  const target = join(projectPath, AGENTS_DOC_NAME)
  try {
    if (!existsSync(target)) writeFileSync(target, AGENTS_DOC_BODY, 'utf8')
  } catch {
    return [AGENTS_DOC_NAME]
  }
  return []
}

// ---------------------------------------------------------------------------
// `.gitignore` 与 git 仓库。
// ---------------------------------------------------------------------------

/** 项目根下的忽略规则文件名。 */
export const GITIGNORE_NAME = '.gitignore'

/**
 * 新项目的忽略规则。
 *
 * 只列 Cocos 自己生成、或明显不该入库的东西：`library/` 是资源库索引（可由
 * `assets/` 重建），`temp/` 是编辑器缓存，`build/` 是构建产物，`profiles/`
 * 是编辑器窗口布局之类的本机状态，`local/` 是本地配置。`assets/` 与
 * `settings/` 必须入库，否则换机器 clone 下来项目是空的。
 */
export const GITIGNORE_BODY = [
  '# Cocos Creator 生成或维护的目录，可由 assets/ 重建',
  'library/',
  'temp/',
  'local/',
  'build/',
  'profiles/',
  '',
  '# 依赖',
  'node_modules/',
  '',
  '# 编辑器与系统文件',
  '.DS_Store',
  'Thumbs.db',
  '*.log',
  '',
].join('\n')

/**
 * 给刚建好的项目写 `.gitignore`。
 *
 * @returns 没写出来的文件名；成功时为空。
 *
 * 已存在的文件不覆盖，理由同 {@link ensureAgentsDoc}。
 */
export function ensureGitignore(projectPath: string): string[] {
  const target = join(projectPath, GITIGNORE_NAME)
  try {
    if (!existsSync(target)) writeFileSync(target, GITIGNORE_BODY, 'utf8')
  } catch {
    return [GITIGNORE_NAME]
  }
  return []
}

/** `git init` 的预算：本机实测远低于 1 秒，5 秒足够判定卡死。 */
export const GIT_INIT_TIMEOUT_MS = 5_000

/**
 * 在项目根初始化 git 仓库。
 *
 * 已有的 `.git` 不动：重建旧项目时不能覆盖用户自己的仓库（那里可能有提交历史）。
 *
 * @returns 失败原因；成功或无需操作时为空。
 *
 * 不抛错：git 没装、PATH 里没有、或项目目录只读，都只是「这个项目没有版本控制」，
 * 项目本身仍然可构建。调用方把它记成一条 warning 就够了。
 */
export async function ensureGitRepo(projectPath: string): Promise<string | undefined> {
  if (existsSync(join(projectPath, '.git'))) return undefined
  let run
  try {
    run = await runProcess('git', ['init'], { cwd: projectPath, timeoutMs: GIT_INIT_TIMEOUT_MS })
  } catch (error) {
    return `git init could not run: ${error instanceof Error ? error.message : String(error)}`
  }
  if (run.spawnError !== undefined) {
    return `git is not available (${run.spawnError}); the project was created without version control`
  }
  if (run.timedOut) return `git init timed out after ${GIT_INIT_TIMEOUT_MS} ms`
  if (run.exitCode !== 0) {
    const detail = [...tailLines(run.stdout, 3), ...tailLines(run.stderr, 3)].join(' ').trim()
    return `git init failed with exit code ${run.exitCode}${detail === '' ? '' : `: ${detail}`}`
  }
  return undefined
}
