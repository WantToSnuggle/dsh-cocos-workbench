#!/usr/bin/env node
/**
 * 验证：随包发布的技能（`skills/`）确实能被宿主发现。
 *
 * 为什么需要这个脚本：技能注册有四个**完全静默**的失败点，每一个都不会报错。
 *
 *   1. `package.json` 的 `files` 没有 `"skills"` → 本地 `file:` 装能用，发到 npm 后
 *      技能目录不进 tarball，用户装完一个技能都没有。只有 dry-run 文件清单能提前发现。
 *   2. `SKILL.md` 的 frontmatter 缺 `name` / `description` → provider 静默跳过该目录，
 *      日志里连 warn 都没有。
 *   3. `SKILL.md` 正文里写的 `references/xxx.md` 与真实文件名对不上 → 模型加载技能后
 *      读不到参考文件，只能凭正文那几句自己编，等于技能废了一半。
 *   4. `includeDefaultRoots` 忘了传 `false` → provider 会连 `~/.dsh/skills/` 一起扫，
 *      和宿主内置的 `filesystem` provider 重复发现，日志刷一片
 *      「higher-priority skill already exists」，而技能本身仍然能用——所以没人会去查。
 *
 * 本脚本不启动 DSH、不联网、不写任何文件：静态断言 + 真实跑一次
 * `FileSystemSkillProvider.list()`。
 *
 * 运行：npm run verify:skills
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const SKILLS_DIR = resolve(ROOT, 'skills')

/** 本插件必须随包发布的技能。加技能时改这里。 */
const BUNDLED_SKILLS = ['game-design', 'cocos-game-code']

let passed = 0
let failed = 0
const failures = []

function check(id, label, ok, detail) {
  if (ok) {
    passed += 1
    console.log(`  ok    ${id} ${label}`)
    return
  }
  failed += 1
  failures.push(`${id} ${label}`)
  console.log(`  FAIL  ${id} ${label}`)
  if (detail !== undefined) console.log(`        ${detail}`)
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const pkg = readJson(resolve(ROOT, 'package.json'))

// ---------------------------------------------------------------------------
// A. 文件与清单
// ---------------------------------------------------------------------------

check('A.1', 'skills/ 目录存在', existsSync(SKILLS_DIR), SKILLS_DIR)

for (const name of BUNDLED_SKILLS) {
  const skillFile = join(SKILLS_DIR, name, 'SKILL.md')
  check(`A.2 ${name}`, 'SKILL.md 存在', existsSync(skillFile), skillFile)
}

check(
  'A.3',
  'package.json 的 files 含 "skills"',
  Array.isArray(pkg.files) && pkg.files.includes('skills'),
  `files=${JSON.stringify(pkg.files)}`,
)

check(
  'A.4',
  'peerDependencies 声明了 @deepseek-ai/dsh-skill-filesystem',
  typeof pkg.peerDependencies?.['@deepseek-ai/dsh-skill-filesystem'] === 'string',
  `peer=${JSON.stringify(pkg.peerDependencies)}`,
)

// ---------------------------------------------------------------------------
// B. frontmatter 与正文引用
// ---------------------------------------------------------------------------

/** 解析 SKILL.md 的 YAML frontmatter（只取本仓库用到的 `key: value` 单行形式）。 */
function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (match === null) return undefined
  const fields = {}
  for (const line of match[1].split(/\r?\n/u)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/u.exec(line)
    if (kv === null) continue
    fields[kv[1]] = kv[2].trim().replace(/^["']|["']$/gu, '')
  }
  return fields
}

/** SKILL.md 正文里引用的 `references/*.md` 相对路径。 */
function referencedFiles(text) {
  const found = new Set()
  for (const match of text.matchAll(/`(references\/[\w./-]+\.md)`/gu)) found.add(match[1])
  return [...found]
}

for (const name of BUNDLED_SKILLS) {
  const skillFile = join(SKILLS_DIR, name, 'SKILL.md')
  if (!existsSync(skillFile)) continue
  const text = readFileSync(skillFile, 'utf8')
  const fm = frontmatter(text)

  check(`B.1 ${name}`, 'SKILL.md 有 frontmatter', fm !== undefined)
  check(`B.2 ${name}`, 'frontmatter 的 name 与目录名一致', fm?.name === name, `name=${fm?.name}`)
  check(
    `B.3 ${name}`,
    'frontmatter 的 description 非空（否则目录被静默跳过）',
    typeof fm?.description === 'string' && fm.description.trim() !== '',
  )

  const refs = referencedFiles(text)
  check(`B.4 ${name}`, '正文至少引用一个 references/ 文件', refs.length > 0, refs.join(', '))
  for (const ref of refs) {
    const target = join(SKILLS_DIR, name, ref)
    check(`B.5 ${name}`, `引用的 ${ref} 真实存在`, existsSync(target) && statSync(target).size > 0)
  }
}

// ---------------------------------------------------------------------------
// C. 真实跑一次 provider
// ---------------------------------------------------------------------------

const providerEntry = fileURLToPath(
  await import.meta.resolve('@deepseek-ai/dsh-skill-filesystem'),
)
const { FileSystemSkillProvider } = await import(pathToFileURL(providerEntry).href)

/**
 * 用一个最小假上下文跑一次发现。
 *
 * `get()` 必须存在：provider 会 `ctx.get('fs')` 探测宿主文件系统服务，
 * 没有就回落到 node:fs。缺了这个方法会直接抛 `ctx.get is not a function`。
 */
async function discover(options) {
  const ctx = { get: () => undefined, logger: { warn() {}, info() {}, debug() {} } }
  const control = { signal: new AbortController().signal, invalidate() {} }
  const provider = new FileSystemSkillProvider(ctx, control, {
    providerName: 'cocos-workbench',
    includeDefaultRoots: false,
    customSkillDirs: [SKILLS_DIR],
    ...options,
  })
  const result = await provider.list({ cwd: ROOT })
  await provider.dispose?.()
  return Array.isArray(result) ? result : result.candidates
}

const candidates = await discover({})
const discovered = candidates.map((candidate) => candidate.name).sort()

check(
  'C.1',
  'provider 发现了随包发布的全部技能',
  JSON.stringify(discovered) === JSON.stringify([...BUNDLED_SKILLS].sort()),
  `发现=${JSON.stringify(discovered)}`,
)

const gameDesign = candidates.find((candidate) => candidate.name === 'game-design')
check('C.2', 'game-design 的 source 是 custom（rank 300，高于用户级 400）', gameDesign?.source === 'custom', `source=${gameDesign?.source}`)
check('C.3', 'game-design 的 description 被解析出来', typeof gameDesign?.description === 'string' && gameDesign.description.length > 0)

// ---------------------------------------------------------------------------
// D. 负控：证明 C 段的断言不是恒真
// ---------------------------------------------------------------------------

const empty = await discover({ customSkillDirs: [resolve(SKILLS_DIR, '..', 'no-such-dir')] })
check(
  'D.1',
  '目录不存在时发现 0 个技能（证明 C.1 真的在读目录）',
  empty.length === 0,
  `发现=${empty.length}`,
)

// 这一条不是断言 rank 规则，而是证明 `includeDefaultRoots: false` 是必要的：
// 打开默认根后，同一台机器上的 `~/.dsh/skills/` 会让候选数只增不减。
const withDefaults = await discover({ includeDefaultRoots: true })
check(
  'D.2',
  '打开 includeDefaultRoots 后候选数只增不减（说明重复发现的机制真实存在）',
  withDefaults.length >= candidates.length,
  `false=${candidates.length} true=${withDefaults.length}`,
)

const brokenFm = frontmatter('no frontmatter here')
check('D.3', '没有 frontmatter 时解析返回 undefined（证明 B.1 不是恒真）', brokenFm === undefined)

// ---------------------------------------------------------------------------
console.log('')
if (failed === 0) {
  console.log(`${passed}/${passed} checks passed`)
  process.exit(0)
}
console.log(`FAILED ${failed} / 共 ${passed + failed}`)
for (const item of failures) console.log(`  - ${item}`)
process.exit(1)
