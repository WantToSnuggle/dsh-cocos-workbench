/**
 * 文档页「交给 agent」那三个函数的回归验证。
 *
 * 验的是「我选中一段设计文档、点一下按钮，agent 到底收到什么」：
 *   - 提示词把文件、小节、原文都写进正文（agent 拿不到屏幕上的选区）
 *   - 写作要求里那几条硬约束没被后续改动悄悄删掉（四问、[UNDECIDED]、不写场景树）
 *   - 引用块逐行加 `>`，空行也是——只加第一行会把后面甩出引用
 *   - 小节定位认整行标题，不把「第 3 关 #2」当成标题
 *
 * 函数只存在于浏览器半的闭包里，没有导出，所以照 `verify-install-prompt.mjs` 的做法
 * 从源码里原样切出来执行，断言渲染结果而不是源码字符串。
 *
 * 负控（改源码后跑，必须变红）：
 *   - `quoteBlock` 改成只给第一行加 `>` → 引用块那几条必红
 *   - `nearestHeading` 的正则去掉 `^` → 「小节定位」那条必红
 *   - `buildDocSupplementPrompt` 去掉「只改这一节」→ 必红
 *
 * 运行：npm run verify:docs-prompt
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(resolve(pluginRoot, 'src', 'client.js'), 'utf8')

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

/**
 * 从源码里切出一个函数的完整文本。
 *
 * 花括号计数要跳过字符串与注释：提示词正文里就带着 `[UNDECIDED: ...]` 和 `## 要求`。
 * 这几个函数只用单引号字符串，没有模板字符串，所以不必处理反引号。
 */
function extractFunction(name) {
  const head = source.indexOf(`function ${name}(`)
  if (head < 0) throw new Error(`client.js 里找不到函数 ${name}`)
  const start = source.indexOf('{', source.indexOf(')', head))
  let depth = 0
  let state = 'code'
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (state === 'code') {
      if (ch === "'") state = 'string'
      else if (ch === '/' && next === '/') state = 'line'
      else if (ch === '/' && next === '*') state = 'block'
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) return source.slice(head, i + 1)
      }
    } else if (state === 'string') {
      if (ch === '\\') i++
      else if (ch === "'") state = 'code'
    } else if (state === 'line') {
      if (ch === '\n') state = 'code'
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        i++
      }
    }
  }
  throw new Error(`函数 ${name} 没有闭合`)
}

// 组装出与浏览器半里同一个闭包的等价物。
const sandbox = new Function(
  [
    extractFunction('nearestHeading'),
    extractFunction('quoteBlock'),
    extractFunction('docLocation'),
    extractFunction('buildDesignDocPrompt'),
    extractFunction('buildDocSupplementPrompt'),
    extractFunction('buildDocQuotePrompt'),
    extractFunction('headingSlug'),
    extractFunction('headingIds'),
    'return { nearestHeading, quoteBlock, docLocation, buildDesignDocPrompt, buildDocSupplementPrompt, buildDocQuotePrompt, headingSlug, headingIds }',
  ].join('\n'),
)()
const { nearestHeading, quoteBlock, docLocation, buildDesignDocPrompt, buildDocSupplementPrompt, buildDocQuotePrompt, headingSlug, headingIds } = sandbox

// ---------------------------------------------------------------------------
// 1. 引用块
// ---------------------------------------------------------------------------

check(
  'quoteBlock 逐行加引用符号',
  quoteBlock('a\nb') === '> a\n> b',
  JSON.stringify(quoteBlock('a\nb')),
)
check(
  'quoteBlock 的空行也留一个 >，否则引用会断开',
  quoteBlock('a\n\nb') === '> a\n>\n> b',
  JSON.stringify(quoteBlock('a\n\nb')),
)
check(
  'quoteBlock 不改变原文里的空格与标点',
  quoteBlock(' 缩进一行 \n结尾') === '>  缩进一行 \n> 结尾',
  JSON.stringify(quoteBlock(' 缩进一行 \n结尾')),
)

// ---------------------------------------------------------------------------
// 2. 小节定位
// ---------------------------------------------------------------------------

const SAMPLE = '# 核心循环\n\n正文一。\n\n## 数值\n\n单局 90 秒。\n\n### 掉落\n\n三档。\n'

check(
  'nearestHeading 取光标前最近的标题',
  nearestHeading(SAMPLE, SAMPLE.indexOf('三档')) === '### 掉落',
  JSON.stringify(nearestHeading(SAMPLE, SAMPLE.indexOf('三档'))),
)
check(
  'nearestHeading 在第一个标题之前返回空串',
  nearestHeading(SAMPLE, 2) === '',
  JSON.stringify(nearestHeading(SAMPLE, 2)),
)
check(
  'nearestHeading 不把行中间的 # 当成标题',
  nearestHeading('## 关卡\n\n改版记录 # 2026 年 12 月\n', 26) === '## 关卡',
  JSON.stringify(nearestHeading('## 关卡\n\n改版记录 # 2026 年 12 月\n', 26)),
)
check(
  'nearestHeading 越界的 caret 不抛错',
  nearestHeading('## 甲\n', 999) === '## 甲' && nearestHeading('## 甲\n', -5) === '',
  `${JSON.stringify(nearestHeading('## 甲\n', 999))} / ${JSON.stringify(nearestHeading('## 甲\n', -5))}`,
)

// ---------------------------------------------------------------------------
// 3. 文档落点
// ---------------------------------------------------------------------------

check(
  'docLocation 优先用后端给的绝对路径',
  docLocation({ path: 'D:/p/game-design/设计文档.md' }, '设计文档.md') === 'D:/p/game-design/设计文档.md',
  docLocation({ path: 'D:/p/game-design/设计文档.md' }, '设计文档.md'),
)
check(
  'docLocation 旧后端没有 path 时按约定拼',
  docLocation({ name: '设计文档.md' }, '设计文档.md') === 'game-design/设计文档.md',
  docLocation({ name: '设计文档.md' }, '设计文档.md'),
)
check(
  'docLocation 对 null 也不抛错',
  docLocation(null, '新文档.md') === 'game-design/新文档.md',
  docLocation(null, '新文档.md'),
)

// ---------------------------------------------------------------------------
// 4. 「帮我写设计文档」的提示词
// ---------------------------------------------------------------------------

const design = buildDesignDocPrompt({
  where: 'game-design/设计文档.md',
  docName: '设计文档.md',
  hasContent: false,
})

check(
  '设计文档提示词指向 game-design skill',
  design.includes('game-design skill'),
  design.slice(0, 60),
)
check(
  '设计文档提示词要求先问再写，且问题带默认答案',
  design.includes('一次问我 3-5 个问题') && design.includes('默认答案'),
  '',
)
check(
  '设计文档提示词保留四问',
  design.includes('决定了什么') && design.includes('为什么') && design.includes('拒绝了哪些替代方案') && design.includes('具体数字'),
  '',
)
check(
  '设计文档提示词要求未定项写成 [UNDECIDED]',
  design.includes('[UNDECIDED: 什么信息能定它]'),
  '',
)
check(
  '设计文档提示词要求写清不做什么',
  design.includes('明确不做什么'),
  '',
)
check(
  '设计文档提示词不许写实现',
  design.includes('不要写场景树') && design.includes('脚本清单') && design.includes('开发计划'),
  '',
)
check(
  '空文档时说的是「现在是空的」',
  design.includes('它现在是空的'),
  '',
)
check(
  '有内容时改口为「不要重写」',
  buildDesignDocPrompt({ where: 'w', docName: 'd.md', hasContent: true }).includes('不要重写'),
  '',
)
check(
  '设计文档提示词要求改原文件而不是新建',
  design.includes('直接改 设计文档.md'),
  '',
)
check(
  '设计文档提示词长度不超过输入框能承受的量（8000 字符）',
  design.length <= 8000,
  `${design.length} 字符`,
)

// ---------------------------------------------------------------------------
// 5. 「补充这一段」的提示词
// ---------------------------------------------------------------------------

const supplement = buildDocSupplementPrompt({
  where: 'D:/p/game-design/设计文档.md',
  heading: '## 数值',
  excerpt: '单局 90 秒。',
})

check(
  '补充提示词写明文件路径',
  supplement.includes('文件：D:/p/game-design/设计文档.md'),
  '',
)
check(
  '补充提示词写明所在小节',
  supplement.includes('所在小节：## 数值'),
  '',
)
check(
  '补充提示词把原文作为引用块带进去',
  supplement.includes('> 单局 90 秒。'),
  '',
)
check(
  '补充提示词限定只改这一节',
  supplement.includes('只改这一节'),
  '',
)
check(
  '补充提示词要求补推导过程',
  supplement.includes('推导过程'),
  '',
)
check(
  '补充提示词也保留 [UNDECIDED]',
  supplement.includes('[UNDECIDED: 什么信息能定它]'),
  '',
)
check(
  '没有小节时不写一行空的小节名',
  !buildDocSupplementPrompt({ where: 'w', heading: '', excerpt: 'x' }).includes('所在小节'),
  '',
)
check(
  '补充提示词长度不超过输入框能承受的量（8000 字符）',
  supplement.length <= 8000,
  `${supplement.length} 字符`,
)

// ---------------------------------------------------------------------------
// 5b. 「引用到对话」的提示词（右键菜单那一项）
// ---------------------------------------------------------------------------

const whole = buildDocQuotePrompt({
  where: 'D:/p/game-design/战斗设计.md',
  docName: '战斗设计.md',
  heading: '',
  body: '## 连招\n\n三段。',
})

check(
  '引用提示词写明文档路径',
  whole.includes('D:/p/game-design/战斗设计.md'),
  '',
)
check(
  '引用提示词把全文作为引用块带进去',
  whole.includes('> ## 连招') && whole.includes('> 三段。'),
  '',
)
check(
  '引用提示词不要求重写，先指出未定与缺依据的地方',
  whole.includes('还没定') && whole.includes('缺依据') && whole.includes('不要直接重写'),
  '',
)
check(
  '引用提示词不误用「只改这一节」——那是选中片段时的话',
  !whole.includes('只改这一节'),
  '',
)
check(
  '空文档时提示词不出现空的引用块',
  !buildDocQuotePrompt({ where: 'w', docName: 'd.md', heading: '', body: '   ' }).includes('>'),
  '',
)
check(
  '带小节时路径里带上小节名',
  buildDocQuotePrompt({ where: 'w/x.md', docName: 'x.md', heading: '## 数值', body: 'y' }).includes('→ ## 数值'),
  '',
)
check(
  '引用提示词长度不超过输入框能承受的量（8000 字符）',
  whole.length <= 8000,
  `${whole.length} 字符`,
)

// 整份文档可能很长：引用块会跟着长。这是刻意的——agent 要看到原文，路径
// 只能让它多花一次读文件的时间。但超过上限时要能截断，否则输入框塞不进去。
{
  const huge = 'x'.repeat(20000)
  const clipped = buildDocQuotePrompt({ where: 'w', docName: 'd.md', heading: '', body: huge })
  check(
    '超长正文被截断到 8000 字符以内，且注明截断',
    clipped.length <= 8000 && clipped.includes('已截断'),
    `${clipped.length} 字符`,
  )
}

// ---------------------------------------------------------------------------
// 5c. 前端镜像的 slug 规则必须与后端一致
// ---------------------------------------------------------------------------
//
// 这是防漂移的闸。规则只有一份权威实现（`src/workbench/docs.ts` 的
// `slugifyHeading` / `extractHeadings`），浏览器半拿不到它，只能镜像一份。
// 两边只要差一个字符，索引里的 `文件.md#小节` 就会落到文件开头而不是那一节——
// 而且不会报错，只是「点了没反应」。
//
// 所以这里把同一组样例同时喂给两边，逐条比对。后端那侧直接 import 编译产物。

const docsModule = await import('../lib/workbench/docs.js')

const SLUG_CASES = [
  '## 核心循环',
  '## Hello, World!',
  '## 数值 与 平衡',
  '## 第一关：起步',
  '## a/b\\c',
  '## 「引号」《书名》',
  '## 123 数字开头',
  '## 带*强调*和`代码`',
  '##   前后空格   ',
  '## 全角，标点。都要去掉！？',
  '## snake_case 和 kebab-case',
  '## 100% 完成度',
]
for (const line of SLUG_CASES) {
  const front = headingIds('# 占位\n' + line)[1]
  const back = docsModule.extractHeadings('# 占位\n' + line)[1].slug
  check(`slug 一致：${line.trim()}`, front === back, `前端=${JSON.stringify(front)} 后端=${JSON.stringify(back)}`)
}

// 重复标题的编号规则也要一致：两处都按出现顺序加 `-2`、`-3`。
{
  const md = '# T\n\n## 甲\n\n## 甲\n\n## 甲\n'
  const front = headingIds(md)
  const back = docsModule.extractHeadings(md).map((heading) => heading.slug)
  check(
    '重复标题的编号两边一致',
    JSON.stringify(front) === JSON.stringify(back) && front[2] === '甲-2' && front[3] === '甲-3',
    `前端=${JSON.stringify(front)} 后端=${JSON.stringify(back)}`,
  )
}

// 围栏代码块里的 `#` 两边都不许当标题。
{
  const md = '# T\n\n```sh\n# 注释\n```\n\n~~~\n## 也不算\n~~~\n\n## 真的\n'
  const front = headingIds(md)
  const back = docsModule.extractHeadings(md).map((heading) => heading.slug)
  check(
    '代码块里的 # 两边都跳过',
    JSON.stringify(front) === JSON.stringify(back) && front.length === 2,
    `前端=${JSON.stringify(front)} 后端=${JSON.stringify(back)}`,
  )
}

// ---------------------------------------------------------------------------
// 6. hook 顺序：DocsPage 里的 hook 不能排在提前 return 之后
// ---------------------------------------------------------------------------
//
// 这条来自一次真实的线上报错：`React.useRef` + `useEffect` 被写在三个提前 return
// 之后，没选项目时 hook 数量与选了项目时不一致，切到文档页直接炸 React #310。
// 渲染器测不出这个（测试桩不做 hook 计数），所以只能静态查。

/** 切出一个函数的函数体（含最外层花括号），跳过字符串与注释。 */
function functionBodyOf(name) {
  const head = source.indexOf(`function ${name}(`)
  if (head < 0) throw new Error(`client.js 里找不到函数 ${name}`)
  const start = source.indexOf('{', source.indexOf(')', head))
  let depth = 0
  let state = 'code'
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (state === 'code') {
      if (ch === "'") state = 'string'
      else if (ch === '"') state = 'double'
      else if (ch === '`') state = 'template'
      else if (ch === '/' && next === '/') state = 'line'
      else if (ch === '/' && next === '*') state = 'block'
      else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) return source.slice(start, i + 1)
      }
    } else if (state === 'string') {
      if (ch === '\\') i++
      else if (ch === "'") state = 'code'
    } else if (state === 'double') {
      if (ch === '\\') i++
      else if (ch === '"') state = 'code'
    } else if (state === 'template') {
      if (ch === '\\') i++
      else if (ch === '`') state = 'code'
    } else if (state === 'line') {
      if (ch === '\n') state = 'code'
    } else if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        i++
      }
    }
  }
  throw new Error(`函数 ${name} 没有闭合`)
}

{
  const body = functionBodyOf('DocsPage')
  const lines = body.split('\n')
  // 「提前 return」= 组件体里渲染 JSX 的 `return h(...)`，缩进 6 格（直接返回）或 8 格
  // （在 if 块里）。不能只认 6 格：那样只会命中最后那个正常 return，永远查不出问题。
  // `useCallback` 里的 `return` 都是裸 return 或 `return undefined`，不会误伤。
  const firstReturn = lines.findIndex((line) => /^\s{6,}return h\(/.test(line))
  const hooks = []
  lines.forEach((line, index) => {
    const match = /\b(useState|useEffect|useCallback|useMemo|useRef|React\.use[A-Za-z]+)\s*\(/.exec(line)
    if (match !== null) hooks.push({ name: match[1], index })
  })

  check('DocsPage 里能找到 hook 调用', hooks.length > 10, `${hooks.length} 个`)
  check('DocsPage 里能找到提前 return', firstReturn > 0, `第 ${firstReturn} 行`)
  const late = hooks.filter((hook) => hook.index > firstReturn)
  check(
    'DocsPage 的 hook 全部排在提前 return 之前（否则切页会炸 React #310）',
    late.length === 0,
    late.map((hook) => `${hook.name}@${hook.index} > return@${firstReturn}`).join(', '),
  )
  // `useRef` 没有在文件顶部解构，只能写成 `React.useRef`。写成裸名在运行时是
  // ReferenceError，而且只在真的走到那行时才炸——比 #310 更难查。
  const bare = hooks.filter((hook) => /^use[A-Za-z]+$/.test(hook.name)
    && !['useState', 'useEffect', 'useCallback', 'useMemo'].includes(hook.name))
  check(
    'DocsPage 没有用未解构的 hook 名（useRef 要写 React.useRef）',
    bare.length === 0,
    bare.map((hook) => hook.name).join(', '),
  )
}

// ---------------------------------------------------------------------------
// 7. 负控：把断言喂给明知不合格的文本，必须报失败
// ---------------------------------------------------------------------------

const negative = [
  ['缺 [UNDECIDED] 的提示词', design.replaceAll('[UNDECIDED: 什么信息能定它]', ''), ['[UNDECIDED: 什么信息能定它]']],
  ['缺「不做什么」的提示词', design.replaceAll('明确不做什么', '写清范围'), ['明确不做什么']],
  ['缺小节名的补充提示词', supplement.replaceAll('所在小节：## 数值', ''), ['所在小节：## 数值']],
  ['只给第一行加引用的文本', '> a\nb', ['> a\n> b']],
]
for (const [label, text, needles] of negative) {
  const stillPasses = needles.every((needle) => text.includes(needle))
  check(`负控：${label}必须被判不合格`, !stillPasses, stillPasses ? '断言没抓到问题' : '')
}
check(
  '负控：只加第一行的引用必须与正确引用不相等',
  ('> a\nb') !== quoteBlock('a\nb'),
  '',
)

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

const failed = checks.filter((entry) => !entry.ok)
console.log(`\n${failed.length === 0 ? 'PASS' : 'FAIL'}  ${checks.length - failed.length} passed, ${failed.length} failed`)
process.exit(failed.length === 0 ? 0 : 1)
