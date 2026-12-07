/**
 * `cocos_create` 落盘的三个项目文件：`AGENTS.md`、`.gitignore`、git 仓库。
 *
 * 验的是「新建的项目拿到手就能被别的助手正确读、被 git 正确跟踪」，不是实现细节：
 *   - `AGENTS.md` 必须叫这个名字（单数 `AGENT.md` 没有任何工具会读）
 *   - 正文必须真的含那几条硬约束，空文件等于没写
 *   - 已存在的文件一律不覆盖：重建旧项目时那是用户自己的内容
 *   - `.gitignore` 必须挡住 `library/` `temp/` 这类生成目录，且不能挡住 `assets/`
 *   - git init 幂等：已有 `.git` 不重跑，不产生新提交
 *   - git 不可用时不抛错，只回一条能读懂的原因
 *
 * 负控（改源码后跑，必须变红）：
 *   - `ensureAgentsDoc` 去掉 `existsSync` 判断 → S2 必红
 *   - `AGENTS_DOC_BODY` 删掉「构建不查类型」那段 → S1 必红
 *   - `ensureGitignore` 去掉 `library/` → S3 必红
 *   - `ensureGitRepo` 去掉 `.git` 判断 → S5 必红
 *   - `ensureGitRepo` 把 spawnError 改成抛错 → S7 必红
 *
 * Run with: npm run verify:scaffold
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  AGENTS_DOC_BODY,
  AGENTS_DOC_NAME,
  GITIGNORE_BODY,
  GITIGNORE_NAME,
  ensureAgentsDoc,
  ensureGitRepo,
  ensureGitignore,
} from '../lib/create/scaffold.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  ok   ${name}`) }
  else { fail += 1; console.log(`  FAIL ${name}  ${detail === undefined ? '' : `→ ${detail}`}`) }
}

const made = []
function tempProject() {
  const root = mkdtempSync(join(tmpdir(), 'cw-scaffold-'))
  made.push(root)
  return root
}

try {
  // ---- S1：AGENTS.md 建得出来，且正文含硬约束 ----
  //
  // 只断言「文件存在」是不够的：一个空文件同样存在，而空文件对读它的助手
  // 没有任何约束力，等于这个功能没做。
  {
    const root = tempProject()
    const missing = ensureAgentsDoc(root)
    const target = join(root, AGENTS_DOC_NAME)
    const body = existsSync(target) ? readFileSync(target, 'utf8') : ''
    check(
      'S1 AGENTS.md 建出且含硬约束',
      missing.length === 0
        && AGENTS_DOC_NAME === 'AGENTS.md'
        && body.includes('构建不查类型')
        && body.includes('@ccclass')
        && body.includes('tsconfig.probe.json'),
      `missing=${JSON.stringify(missing)} bytes=${body.length}`,
    )
  }

  // ---- S2：已有的 AGENTS.md 不被覆盖 ----
  //
  // 这是重建旧项目的场景：用户可能已经写了自己的约定，覆盖掉是数据丢失。
  {
    const root = tempProject()
    const target = join(root, AGENTS_DOC_NAME)
    writeFileSync(target, '# 我自己写的\n', 'utf8')
    const missing = ensureAgentsDoc(root)
    const after = readFileSync(target, 'utf8')
    check('S2 已有 AGENTS.md 不覆盖', missing.length === 0 && after === '# 我自己写的\n', `after=${JSON.stringify(after)}`)
  }

  // ---- S3：.gitignore 挡住生成目录，但放过 assets/ 与 settings/ ----
  //
  // 两边都验：漏挡会把 library/ 收进仓库（几十 MB 且每次打开都变），
  // 挡多了则 clone 下来项目是空的，比漏挡更严重。
  //
  // 按**生效的规则行**判断，不做子串匹配：注释里那句「可由 assets/ 重建」
  // 含 assets/ 字样，子串匹配会把正确实现判成失败（已实测踩到）。
  {
    const root = tempProject()
    const missing = ensureGitignore(root)
    const body = existsSync(join(root, GITIGNORE_NAME)) ? readFileSync(join(root, GITIGNORE_NAME), 'utf8') : ''
    const rules = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '' && !line.startsWith('#'))
    const blocks = ['library/', 'temp/', 'local/', 'build/', 'profiles/', 'node_modules/']
    const leaks = ['assets/', 'settings/']
    check(
      'S3 .gitignore 挡生成目录、放过 assets/',
      missing.length === 0
        && blocks.every((entry) => rules.includes(entry))
        && leaks.every((entry) => !rules.includes(entry)),
      `missing=${JSON.stringify(missing)} rules=${JSON.stringify(rules)}`,
    )
  }

  // ---- S4：已有的 .gitignore 不被覆盖 ----
  {
    const root = tempProject()
    const target = join(root, GITIGNORE_NAME)
    writeFileSync(target, 'mine\n', 'utf8')
    const missing = ensureGitignore(root)
    const after = readFileSync(target, 'utf8')
    check('S4 已有 .gitignore 不覆盖', missing.length === 0 && after === 'mine\n', `after=${JSON.stringify(after)}`)
  }

  // ---- S5：git init 真的建出仓库 ----
  {
    const root = tempProject()
    const error = await ensureGitRepo(root)
    check(
      'S5 git init 建出 .git',
      error === undefined && existsSync(join(root, '.git')),
      `error=${JSON.stringify(error)} exists=${existsSync(join(root, '.git'))}`,
    )
  }

  // ---- S6：已有仓库不重跑 ----
  //
  // 判据不能用「HEAD 还在」：`git init` 对已有仓库本身是幂等的，重跑也不动 HEAD，
  // 那样测不出有没有跳过（已实测：删掉判断后 S6 依然绿）。
  //
  // 用 worktree / submodule 形态——`.git` 是**文件**而不是目录。这种项目真实存在，
  // 而 `git init` 在它上面直接 `fatal: gitfile does not point to a valid repository`
  // （exit 128）。跳过判断生效时不报错，被删掉时必然拿到错误串。
  {
    const root = tempProject()
    const marker = 'gitdir: ../elsewhere/.git/worktrees/probe\n'
    writeFileSync(join(root, '.git'), marker, 'utf8')
    const error = await ensureGitRepo(root)
    const after = readFileSync(join(root, '.git'), 'utf8')
    check(
      'S6 已有 .git 不重新初始化',
      error === undefined && after === marker,
      `error=${JSON.stringify(error)} after=${JSON.stringify(after)}`,
    )
  }

  // ---- S7：git 不可用时报错而不是抛异常 ----
  //
  // 没装 git 的机器上项目照样要建得出来。把 PATH 清空让 `git` 找不到，
  // 函数必须返回原因；抛异常会让整个 cocos_create 失败。
  //
  // 判据要能区分「找不到 git」和「git 跑了但报错」：只断言「有错误串」时，
  // 任何失败路径都能通过，包括本不该走的那条。这里要求命中的是 spawn 失败分支。
  {
    const root = tempProject()
    const savedPath = process.env.PATH
    const savedPathExt = process.env.PATHEXT
    process.env.PATH = ''
    delete process.env.PATHEXT
    let error
    let threw
    try {
      error = await ensureGitRepo(root)
    } catch (caught) {
      threw = caught
    } finally {
      process.env.PATH = savedPath
      if (savedPathExt !== undefined) process.env.PATHEXT = savedPathExt
    }
    check(
      'S7 git 不可用返回原因而不抛错',
      threw === undefined && typeof error === 'string' && error.includes('git is not available'),
      `threw=${threw === undefined ? 'no' : String(threw)} error=${JSON.stringify(error)}`,
    )
  }

  // ---- S8：正文不是空壳 ----
  //
  // 两个常量都从源码导出，这里只查它们没有被清空或塞成一行占位符。
  {
    check(
      'S8 两个正文常量都有实质内容',
      AGENTS_DOC_BODY.length > 1000 && GITIGNORE_BODY.length > 50,
      `agents=${AGENTS_DOC_BODY.length} gitignore=${GITIGNORE_BODY.length}`,
    )
  }
} finally {
  for (const root of made) {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* 占用 */ }
  }
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
