/**
 * `game-design/` 文档页回归。
 *
 * 验的是「用户能不能安全地读、写、建、删自己的设计文档」，不是实现细节：
 *   - 列表只认 `.md`，`.backup/` 与点开头的条目不许出现
 *   - 名字里的穿越、分隔符、盘符、`.`/`..`、无扩展名一律拒绝
 *   - 读写都限制在 `game-design/` 里（含符号链接那道）
 *   - 保存是原子的：旧内容先进 `.backup/`，写失败要能回滚
 *   - 新建不覆盖同名文件；删除会把内容留在 `.backup/`
 *   - 超过上限的文档拒绝读写，且**什么都没写**
 *   - `cocos_create` 的骨架建出目录与模板，且不覆盖已有文档
 *
 * 负控（改源码后跑，必须变红）：
 *   - `assertSafeName` 去掉 `..` 判断 → A3 必红
 *   - `resolveDocPath` 去掉 realpath 那道 → A6 必红
 *   - `writeDoc` 去掉 `backUp()` → A8 必红
 *   - `createDoc` 去掉 `wx` flag → A12 必红
 *   - `ensureGameDesignDir` 改成 `mkdirSync(..., {recursive:true})` 之外再写文件 → A17 必红
 *   - `extractHeadings` 去掉围栏判断 → A22 必红
 *   - `writeDoc` 去掉 `reindex()` → A23 必红
 *   - `refuseGenerated` 改成 `return` → A24 必红
 *   - `refreshIndex` 去掉「内容相同不写」判断 → A25 必红
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DESIGN_DIR,
  DESIGN_INDEX_NAME,
  DocsError,
  MAX_DOC_BYTES,
  assertSafeName,
  copyDoc,
  createDoc,
  designDirOf,
  ensureDesignDir,
  extractHeadings,
  listDocs,
  readDoc,
  refreshIndex,
  removeDoc,
  renameDoc,
  writeDoc,
} from '../lib/workbench/docs.js'
import { ensureGameDesignDir } from '../lib/create/scaffold.js'

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass += 1; console.log(`  ok   ${name}`) }
  else { fail += 1; console.log(`  FAIL ${name}  ${detail === undefined ? '' : `→ ${detail}`}`) }
}

/** 造一个只含 `game-design/` 的假项目。 */
function fakeProject() {
  const root = mkdtempSync(join(tmpdir(), 'cw-docs-'))
  mkdirSync(join(root, DESIGN_DIR), { recursive: true })
  return root
}

/** 建一份带内容的文档。`writeDoc` 只负责「保存已存在的」，首次落盘要走 create。 */
function seed(root, name, text) {
  createDoc(root, name)
  writeDoc(root, name, text)
}

/** 跑一段必须抛错的代码，返回抛出来的 code。 */
function codeOf(fn) {
  try {
    fn()
    return 'no-throw'
  } catch (error) {
    return error instanceof DocsError ? error.code : `other:${error && error.name}`
  }
}

const made = []

try {
  // ---- A1：列表只认 .md，点开头的与 .backup/ 不许出现 ----
  {
    const root = fakeProject()
    made.push(root)
    const dir = join(root, DESIGN_DIR)
    writeFileSync(join(dir, 'a.md'), '# A\n')
    writeFileSync(join(dir, 'b.MD'), '# B\n')
    writeFileSync(join(dir, 'notes.txt'), 'no\n')
    writeFileSync(join(dir, '.hidden.md'), 'no\n')
    mkdirSync(join(dir, '.backup'), { recursive: true })
    writeFileSync(join(dir, '.backup', 'a.md.bak-20260101-000000'), 'old\n')
    mkdirSync(join(dir, 'folder.md'), { recursive: true })
    const listing = listDocs(root)
    const names = listing.entries.map((entry) => entry.name)
    check(
      'A1 只列 .md 文件，跳过点开头、.backup/ 与目录',
      listing.exists === true
      && names.length === 2
      && names.includes('a.md')
      && names.includes('b.MD'),
      `names=${JSON.stringify(names)}`,
    )
  }

  // ---- A2：没有目录时是 exists:false，不是报错 ----
  {
    const root = mkdtempSync(join(tmpdir(), 'cw-docs-'))
    made.push(root)
    const listing = listDocs(root)
    check('A2 没有 game-design/ 时返回 exists:false', listing.exists === false && listing.entries.length === 0,
      `exists=${listing.exists}`)
  }

  // ---- A3：名字里的穿越与非法字符一律拒绝 ----
  {
    const bad = ['../x.md', 'a/b.md', 'a\\b.md', 'C:/x.md', '/x.md', '..', '.', '', '   ', 'x.txt', '.md', '.hidden.md', 'a\u0000b.md', 'con.md', 'NUL.md']
    const rejected = bad.filter((name) => codeOf(() => assertSafeName(name)) === 'docs.invalid-name')
    check('A3 非法文件名全部拒绝', rejected.length === bad.length,
      `被拒 ${rejected.length}/${bad.length}；漏了 ${JSON.stringify(bad.filter((n) => !rejected.includes(n)))}`)
  }

  // ---- A4：合法名字照常通过 ----
  {
    const good = ['设计文档.md', 'a.md', 'A-B_1.md', 'notes.v2.md', '中文 空格.md']
    const passed = good.filter((name) => {
      try { assertSafeName(name); return true } catch { return false }
    })
    check('A4 合法文件名通过', passed.length === good.length,
      `通过 ${passed.length}/${good.length}`)
  }

  // ---- A5：读写都落在 game-design/ 里 ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'x.md', 'hello\n')
    const onDisk = readFileSync(join(root, DESIGN_DIR, 'x.md'), 'utf8')
    const back = readDoc(root, 'x.md')
    check('A5 写入落在 game-design/，读回来一致', onDisk === 'hello\n' && back.content === 'hello\n',
      `disk=${JSON.stringify(onDisk)} read=${JSON.stringify(back.content)}`)
  }

  // ---- A6：符号链接指向外面时必须拒绝 ----
  {
    const root = fakeProject()
    made.push(root)
    const outside = mkdtempSync(join(tmpdir(), 'cw-outside-'))
    made.push(outside)
    writeFileSync(join(outside, 'secret.md'), 'secret\n')
    let linked = false
    try {
      symlinkSync(join(outside, 'secret.md'), join(root, DESIGN_DIR, 'link.md'))
      linked = true
    } catch {
      // Windows 上没有创建符号链接的权限时跳过这一条，不谎报通过。
    }
    if (linked) {
      const code = codeOf(() => readDoc(root, 'link.md'))
      check('A6 指向 game-design/ 外的符号链接被拒绝', code === 'docs.outside-project', `code=${code}`)
    } else {
      console.log('  skip A6（本机无法创建符号链接）')
    }
  }

  // ---- A7：不存在的文档是 not-found，不是 outside ----
  {
    const root = fakeProject()
    made.push(root)
    const code = codeOf(() => readDoc(root, 'missing.md'))
    check('A7 不存在的文档回 docs.not-found', code === 'docs.not-found', `code=${code}`)
  }

  // ---- A8：保存前把旧内容备份进 .backup/ ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'd.md', 'first\n')
    const written = writeDoc(root, 'd.md', 'second\n')
    const backup = written.backupPath
    const backupText = backup !== null && existsSync(backup) ? readFileSync(backup, 'utf8') : 'MISSING'
    check(
      'A8 覆盖前备份旧内容',
      backupText === 'first\n' && readDoc(root, 'd.md').content === 'second\n',
      `backup=${JSON.stringify(backupText)} now=${JSON.stringify(readDoc(root, 'd.md').content)}`,
    )
  }

  // ---- A9：超过上限的写入被拒绝，且文件一个字节都没变 ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'big.md', 'keep\n')
    const huge = 'x'.repeat(MAX_DOC_BYTES + 10)
    const code = codeOf(() => writeDoc(root, 'big.md', huge))
    const after = readDoc(root, 'big.md').content
    check('A9 超限写入被拒且文件未变', code === 'docs.too-large' && after === 'keep\n',
      `code=${code} after=${JSON.stringify(after.slice(0, 20))}`)
  }

  // ---- A10：超过上限的读取也被拒绝 ----
  {
    const root = fakeProject()
    made.push(root)
    writeFileSync(join(root, DESIGN_DIR, 'huge.md'), 'x'.repeat(MAX_DOC_BYTES + 10))
    const code = codeOf(() => readDoc(root, 'huge.md'))
    check('A10 超限读取回 docs.too-large', code === 'docs.too-large', `code=${code}`)
  }

  // ---- A11：新建文档 ----
  {
    const root = fakeProject()
    made.push(root)
    const created = createDoc(root, 'new.md')
    const text = readFileSync(join(root, DESIGN_DIR, 'new.md'), 'utf8')
    check('A11 新建文档为空文件', created.name === 'new.md' && text === '', `text=${JSON.stringify(text)}`)
  }

  // ---- A12：同名新建不许覆盖 ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'taken.md', 'original\n')
    const code = codeOf(() => createDoc(root, 'taken.md'))
    const after = readDoc(root, 'taken.md').content
    check('A12 同名新建被拒且原文件未变', code === 'docs.exists' && after === 'original\n',
      `code=${code} after=${JSON.stringify(after)}`)
  }

  // ---- A13：没有目录时新建会顺带建出来 ----
  {
    const root = mkdtempSync(join(tmpdir(), 'cw-docs-'))
    made.push(root)
    createDoc(root, 'first.md')
    check('A13 没有目录时新建会建出目录', existsSync(designDirOf(root)), `dir=${designDirOf(root)}`)
  }

  // ---- A14：删除把内容留在 .backup/ ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'gone.md', 'remember me\n')
    const removed = removeDoc(root, 'gone.md')
    const stillThere = existsSync(join(root, DESIGN_DIR, 'gone.md'))
    const saved = existsSync(removed.backupPath) ? readFileSync(removed.backupPath, 'utf8') : 'MISSING'
    check(
      'A14 删除后原文件消失、内容留在 .backup/',
      !stillThere && saved === 'remember me\n',
      `exists=${stillThere} backup=${JSON.stringify(saved)}`,
    )
  }

  // ---- A15：删除不存在的文档是 not-found ----
  {
    const root = fakeProject()
    made.push(root)
    const code = codeOf(() => removeDoc(root, 'nothing.md'))
    check('A15 删除不存在的文档回 docs.not-found', code === 'docs.not-found', `code=${code}`)
  }

  // ---- A16：备份超过 10 份时只留最新的 ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'many.md', 'v0\n')
    for (let index = 1; index <= 14; index += 1) writeDoc(root, 'many.md', `v${index}\n`)
    const backupDir = join(root, DESIGN_DIR, '.backup')
    // 目录不存在时给空列表而不是让整个脚本崩掉：负控下这条要报 FAIL，不是抛异常。
    const backups = (existsSync(backupDir) ? readdirSync(backupDir) : []).filter((name) => name.startsWith('many.md.bak-'))
    check('A16 备份只保留 10 份', backups.length === 10, `backups=${backups.length}`)
  }

  // ---- A17：`ensureGameDesignDir` 只建空目录，不预置任何文档 ----
  {
    const root = mkdtempSync(join(tmpdir(), 'cw-docs-'))
    made.push(root)
    const missing = ensureGameDesignDir(root)
    const entries = existsSync(designDirOf(root)) ? readdirSync(designDirOf(root)) : ['MISSING']
    check(
      'A17 新项目骨架只建出空目录，不放模板文档',
      missing.length === 0 && existsSync(designDirOf(root)) && entries.length === 0,
      `missing=${JSON.stringify(missing)} entries=${JSON.stringify(entries)}`,
    )
  }

  // ---- A18：骨架不许覆盖已有文档 ----
  {
    const root = mkdtempSync(join(tmpdir(), 'cw-docs-'))
    made.push(root)
    // 直接落盘，不走 createDoc —— 否则索引.md 也是文件，会干扰「目录里只有这一份」的断言。
    mkdirSync(join(root, DESIGN_DIR), { recursive: true })
    writeFileSync(join(root, DESIGN_DIR, '我写的.md'), '# 我自己写的\n', 'utf8')
    ensureGameDesignDir(root)
    const after = readFileSync(join(root, DESIGN_DIR, '我写的.md'), 'utf8')
    const names = readdirSync(designDirOf(root))
    check(
      'A18 骨架不覆盖也不挪动已有文档',
      after === '# 我自己写的\n' && names.length === 1 && names[0] === '我写的.md',
      `after=${JSON.stringify(after)} names=${JSON.stringify(names)}`,
    )
  }

  // ---- A19：`ensureDesignDir` 只建目录，不写文件 ----
  {
    const root = mkdtempSync(join(tmpdir(), 'cw-docs-'))
    made.push(root)
    const ok = ensureDesignDir(root)
    const entries = existsSync(designDirOf(root)) ? readdirSync(designDirOf(root)) : ['MISSING']
    check('A19 ensureDesignDir 只建空目录', ok === true && entries.length === 0, `entries=${JSON.stringify(entries)}`)
  }

  // ---- A20：中文名端到端可用 ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, '设计文档.md', '# 标题\n\n正文。\n')
    const back = readDoc(root, '设计文档.md')
    const listed = listDocs(root).entries.map((entry) => entry.name)
    check(
      'A20 中文文件名可写可读可列',
      back.content === '# 标题\n\n正文。\n' && listed.includes('设计文档.md'),
      `listed=${JSON.stringify(listed)}`,
    )
  }

  // ---- A21：`readDoc` 带回绝对路径 ----
  //
  // 文档页要把「这段引用出自哪个文件」告诉 agent。前端自己拿 project + 'game-design'
  // 拼一遍也能拼出来，但那意味着路径规则有两份，改了目录名就只剩一份是对的。
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'quoted.md', '正文\n')
    const back = readDoc(root, 'quoted.md')
    const expected = join(designDirOf(root), 'quoted.md')
    check('A21 readDoc 带回绝对路径', back.path === expected, `path=${JSON.stringify(back.path)}`)
  }

  // ---- A21b：`readDoc` 带回标题清单 ----
  //
  // 前端的 `文件.md#小节` 引用全靠这一份。让它自己再算一遍 slug 就会有两份规则，
  // 而两份规则只要差一个字符，读者点进去就落在文件开头而不是那一节。
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'sections.md', '# 标题\n\n## 甲\n\n### 乙\n')
    const back = readDoc(root, 'sections.md')
    const slugs = back.headings.map((heading) => heading.slug)
    check(
      'A21b readDoc 带回标题与 slug',
      slugs.length === 3 && slugs[0] === '标题' && slugs[1] === '甲' && slugs[2] === '乙',
      `slugs=${JSON.stringify(slugs)}`,
    )
  }

  // ---- A22：标题抽取与 slug ----
  //
  // slug 是「章节可寻址」的根：索引里的链接、前端插入引用时的 fragment、用户手动
  // 在地址栏敲的锚点，三者必须是同一个字符串，所以它只能由标题文本决定。
  {
    const md = [
      '# 设计文档',
      '',
      '## 核心循环',
      '',
      '```sh',
      '# 这不是标题',
      '```',
      '',
      '### 数值',
      '## 核心循环',
      '## Hello, World!',
      '',
    ].join('\n')
    const headings = extractHeadings(md)
    const seen = headings.map((heading) => `${heading.level}:${heading.text}:${heading.slug}`)
    check(
      'A22 抽标题、跳过代码块、重复加序号',
      headings.length === 5
      && seen[0] === '1:设计文档:设计文档'
      && seen[1] === '2:核心循环:核心循环'
      && seen[2] === '3:数值:数值'
      && seen[3] === '2:核心循环:核心循环-2'
      && seen[4] === '2:Hello, World!:hello-world',
      `headings=${JSON.stringify(seen)}`,
    )
  }

  // ---- A23：保存后索引自动出现，且链接指向真实文件 ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, '战斗设计.md', '# 战斗设计\n\n## 连招\n\n## 数值\n')
    const indexPath = join(designDirOf(root), DESIGN_INDEX_NAME)
    const body = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : 'MISSING'
    check(
      'A23 保存后索引含文档与小节链接',
      body.includes('## 战斗设计.md')
      && body.includes('[连招](战斗设计.md#连招)')
      && body.includes('[数值](战斗设计.md#数值)'),
      `body=${JSON.stringify(body.slice(0, 160))}`,
    )
  }

  // ---- A24：索引是派生文件，写/删/改名/复制都要被拒 ----
  //
  // 允许写它的后果不是「多一段文字」，而是用户改完、下一次保存任何别的文档就被
  // 静默覆盖掉。宁可当场报错。
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'x.md', '# X\n')
    const codes = [
      codeOf(() => writeDoc(root, DESIGN_INDEX_NAME, '手改\n')),
      codeOf(() => removeDoc(root, DESIGN_INDEX_NAME)),
      codeOf(() => renameDoc(root, DESIGN_INDEX_NAME, '别的.md')),
      codeOf(() => createDoc(root, DESIGN_INDEX_NAME)),
      codeOf(() => copyDoc(root, 'x.md', DESIGN_INDEX_NAME)),
    ]
    check(
      'A24 索引的写/删/改名/新建/复制全部被拒',
      codes.every((code) => code === 'docs.index-generated'),
      `codes=${JSON.stringify(codes)}`,
    )
  }

  // ---- A25：索引内容没变时不重写 ----
  //
  // 每次保存都动一次 mtime，索引里「最后修改」那一列就会对着自己撒谎。
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'x.md', '# X\n')
    const indexPath = join(designDirOf(root), DESIGN_INDEX_NAME)
    const before = statSync(indexPath).mtimeMs
    // 两次 stat 之间必须真的隔开一点时间：保存与刷新在同一次调用里发生时，
    // 两次读取会落在同一毫秒内，那样即使真的重写了也看不出来——这条用例
    // 会永远绿，等于没测。
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30)
    const again = refreshIndex(root)
    const after = statSync(indexPath).mtimeMs
    check('A25 内容未变时不重写索引', again === true && before === after, `before=${before} after=${after}`)
  }

  // ---- A26：改名后索引跟着改 ----
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'old.md', '# Old\n\n## 小节\n')
    renameDoc(root, 'old.md', 'new.md')
    const body = readFileSync(join(designDirOf(root), DESIGN_INDEX_NAME), 'utf8')
    check(
      'A26 改名后索引不再提旧名',
      body.includes('## new.md') && body.includes('(new.md#小节)') && !body.includes('old.md'),
      `body=${JSON.stringify(body.slice(0, 200))}`,
    )
  }

  // ---- A27：索引不把自己列进去 ----
  //
  // 它自己是 .md，listDocs 会返回它；不过滤的话索引里就会出现一条「索引.md」
  // 指向自己，每次保存再多一层。
  {
    const root = fakeProject()
    made.push(root)
    seed(root, 'x.md', '# X\n')
    const body = readFileSync(join(designDirOf(root), DESIGN_INDEX_NAME), 'utf8')
    check('A27 索引不列自己', !body.includes(`## ${DESIGN_INDEX_NAME}`), `body=${JSON.stringify(body.slice(0, 160))}`)
  }
} finally {
  for (const root of made) {
    try { rmSync(root, { recursive: true, force: true }) } catch { /* 占用 */ }
  }
}

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'}  ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
