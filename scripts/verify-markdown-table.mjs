/**
 * 文档预览的 GFM 表格渲染回归。
 *
 * 背景：`renderMarkdown` 是自研的（不引 markdown 库），原先只认标题/段落/引用/
 * 列表/代码块/分隔线，表格整段被当成普通段落——`| 关卡 | 步数 |` 连着竖线原样
 * 吐出来，看着就是一坨没排版的字。这里验的是补上表格之后的解析行为。
 *
 * 断言的是渲染出来的元素树，不是源码字符串：函数在浏览器半的闭包里没有导出，
 * 所以照 `verify-docs-prompt.mjs` 的做法从源码切出来，配一个假的 `h()` 执行。
 *
 * 负控（改源码后跑，必须变红）：
 *   - `isTableStart` 去掉「列数要相等」那条 → 「列数不匹配不算表格」必红
 *   - `isTableStart` 去掉分隔行判定 → 「单根竖线不算表格」必红
 *   - `splitTableRow` 不处理 `\|` → 「单元格里的转义竖线」必红
 *   - `renderMarkdown` 的段落循环去掉 `isTableStart` 判断 → 「表格紧跟在段落后面」必红
 *
 * 运行：npm run verify:markdown-table
 */

import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const source = readFileSync(resolve(pluginRoot, 'src', 'client.js'), 'utf8')

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

/**
 * 从源码里切出一个函数的完整文本。
 *
 * 花括号计数跳过字符串、注释和**正则字面量**。
 *
 * 正则必须单独识别：`raw.replace(/\\/g, '/')` 里那个正则含一个反斜杠，
 * 不认正则的话会被当成「字符串开始」，于是后面所有的引号配对全部错位，
 * 花括号计数提前归零、函数被截断成半截——报出来是一个语焉不详的
 * `SyntaxError: Unexpected token ')'`，离真正的原因隔了十万八千里。
 *
 * 判定「`/` 是正则开头还是除号」用的是前一个有效字符：`)`、`]`、标识符、
 * 数字之后的 `/` 是除号，其余（`(`、`,`、`=`、`:`、`return` 之后等）是正则。
 */
function extractFunction(name) {
  const head = source.indexOf(`function ${name}(`)
  if (head < 0) throw new Error(`client.js 里找不到函数 ${name}`)
  const start = source.indexOf('{', source.indexOf(')', head))
  let depth = 0
  let state = 'code'
  /** 上一个非空白字符，用来判断 `/` 是正则还是除号。 */
  let prev = ''
  /** 正则字面量里的字符类 `[...]` 内，`/` 不结束正则。 */
  let inClass = false
  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (state === 'code') {
      if (ch === "'") state = 'string'
      else if (ch === '"') state = 'double'
      else if (ch === '/' && next === '/') state = 'line'
      else if (ch === '/' && next === '*') state = 'block'
      else if (ch === '/' && !/[)\]A-Za-z0-9_$]/.test(prev)) {
        state = 'regex'
        inClass = false
        continue
      } else if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) return source.slice(head, i + 1)
      }
      if (ch.trim() !== '') prev = ch
    } else if (state === 'string') {
      if (ch === '\\') i++
      else if (ch === "'") state = 'code'
    } else if (state === 'double') {
      if (ch === '\\') i++
      else if (ch === '"') state = 'code'
    } else if (state === 'regex') {
      if (ch === '\\') i++
      else if (ch === '[') inClass = true
      else if (ch === ']') inClass = false
      else if (ch === '/' && !inClass) {
        state = 'code'
        prev = '/'
      }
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

/** 假的 createElement：把树建成普通对象，方便按 tag 查找。 */
function makeH() {
  return function h(tag, props) {
    const children = []
    for (let i = 2; i < arguments.length; i++) {
      const value = arguments[i]
      if (Array.isArray(value)) children.push(...value)
      else if (value !== null && value !== undefined && value !== false) children.push(value)
    }
    return { tag, props: props || {}, children }
  }
}

const sandbox = new Function(
  'h',
  [
    'const MARKDOWN_MAX_CHARS = 20000',
    'const MARKDOWN_MAX_DEPTH = 8',
    // 图片：`docBlocks` 用 IMAGE_LINE 判「这一行是独占一行的图片」，
    // 漏抽就是 `ReferenceError: IMAGE_LINE is not defined`。这几个都是
    // client.js 里的模块级 const，extractFunction 抽不到，只能照抄一份。
    "const IMAGE_LINE = /^\\s*!\\[[^\\]\\n]*\\]\\([^)\\n]*\\)\\s*$/",
    'const ROUTE_PREFIX = "/plugins/dsh-cocos-workbench"',
    extractFunction('parseImageLine'),
    extractFunction('resolveDocImageUrl'),
    extractFunction('isSafeMarkdownUrl'),
    extractFunction('renderInline'),
    extractFunction('isMarkdownBlockStart'),
    // 标题锚点：`renderBlock` 渲染 heading 时会调它算 id，漏抽就是
    // `ReferenceError: headingSlug is not defined`（整份文档渲染当场炸）。
    extractFunction('headingSlug'),
    extractFunction('splitTableRow'),
    extractFunction('isTableDelimiterRow'),
    extractFunction('isTableStart'),
    extractFunction('tableAlign'),
    // 渲染拆成了「切块 → 逐块渲染」两层：`renderMarkdown` 只负责包一层
    // `.cw-md`，真正干活的是 `docBlocks` + `renderBlock` +
    // `renderMarkdownBlocks`。三个都得抽，否则 `renderMarkdown` 里那次调用
    // 会撞上未定义的名字。
    extractFunction('docBlocks'),
    extractFunction('renderBlock'),
    extractFunction('renderMarkdownBlocks'),
    extractFunction('renderMarkdown'),
    'return { renderMarkdown, renderMarkdownBlocks, docBlocks, splitTableRow, isTableDelimiterRow, isTableStart, tableAlign, resolveDocImageUrl, ROUTE_PREFIX }',
  ].join('\n'),
)(makeH())

const { renderMarkdown, splitTableRow, isTableDelimiterRow, isTableStart, tableAlign, resolveDocImageUrl, ROUTE_PREFIX } = sandbox

/** 深度优先找第一个满足条件的节点。 */
function find(node, predicate) {
  if (node === null || typeof node !== 'object') return null
  if (predicate(node)) return node
  for (const child of node.children) {
    const hit = find(child, predicate)
    if (hit !== null) return hit
  }
  return null
}

/** 找全部满足条件的节点。 */
function findAll(node, predicate, out = []) {
  if (node === null || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  for (const child of node.children) findAll(child, predicate, out)
  return out
}

/** 节点里的纯文本（叶子是字符串）。 */
function textOf(node) {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return node.children.map(textOf).join('')
}

const isTag = tag => node => node !== null && typeof node === 'object' && node.tag === tag

// ---------------------------------------------------------------------------
// 1. 拆行
// ---------------------------------------------------------------------------

check(
  'splitTableRow 去掉首尾竖线',
  JSON.stringify(splitTableRow('| a | b |')) === JSON.stringify(['a', 'b']),
  JSON.stringify(splitTableRow('| a | b |')),
)
check(
  'splitTableRow 允许不写首尾竖线',
  JSON.stringify(splitTableRow('a | b')) === JSON.stringify(['a', 'b']),
  JSON.stringify(splitTableRow('a | b')),
)
check(
  'splitTableRow 保留空单元格（中间连续两根竖线）',
  JSON.stringify(splitTableRow('| a || c |')) === JSON.stringify(['a', '', 'c']),
  JSON.stringify(splitTableRow('| a || c |')),
)
check(
  'splitTableRow 把 \\| 还原成字面竖线，不多切一刀',
  JSON.stringify(splitTableRow('| a \\| b | c |')) === JSON.stringify(['a | b', 'c']),
  JSON.stringify(splitTableRow('| a \\| b | c |')),
)

// ---------------------------------------------------------------------------
// 2. 表格识别
// ---------------------------------------------------------------------------

check(
  '分隔行认 ---、:---、---:、:---: 四种写法',
  isTableDelimiterRow('| --- | :--- | ---: | :---: |'),
  '四种对齐',
)
check(
  '分隔行不认普通文字',
  !isTableDelimiterRow('| 关卡 | 步数 |'),
  '| 关卡 | 步数 |',
)
check(
  'tableAlign 解析四种对齐',
  tableAlign('---') === null
    && tableAlign(':---') === 'left'
    && tableAlign('---:') === 'right'
    && tableAlign(':---:') === 'center',
  [tableAlign('---'), tableAlign(':---'), tableAlign('---:'), tableAlign(':---:')].join('/'),
)
check(
  '单根竖线不算表格（缺分隔行）',
  !isTableStart(['| 只是随手写的一根竖线 |', '下一行是正文'], 0),
  '缺分隔行',
)
check(
  '列数不匹配不算表格',
  !isTableStart(['| a | b | c |', '| --- | --- |'], 0),
  '3 列表头 / 2 列分隔',
)
check(
  '完整的表头 + 分隔行算表格',
  isTableStart(['| 关卡 | 步数 |', '| --- | --- |'], 0),
  '2 列',
)

// ---------------------------------------------------------------------------
// 3. 渲染
// ---------------------------------------------------------------------------

const SIMPLE = [
  '| 关卡 | 步数 | 掉落 |',
  '| :--- | ---: | :---: |',
  '| 1 | 12 | 金币 |',
  '| 2 | 18 | 碎片 |',
].join('\n')

const simpleTree = renderMarkdown(SIMPLE)
check('简单表格渲染出 table', find(simpleTree, isTag('table')) !== null)
check(
  '简单表格有 thead 与 tbody',
  find(simpleTree, isTag('thead')) !== null && find(simpleTree, isTag('tbody')) !== null,
)
check(
  '表头三格文字正确',
  findAll(find(simpleTree, isTag('thead')), isTag('th')).map(textOf).join(',') === '关卡,步数,掉落',
  findAll(find(simpleTree, isTag('thead')), isTag('th')).map(textOf).join(','),
)
check(
  '数据行数正确（2 行）',
  findAll(find(simpleTree, isTag('tbody')), isTag('tr')).length === 2,
  String(findAll(find(simpleTree, isTag('tbody')), isTag('tr')).length),
)
check(
  '表格外面包了可横向滚动的容器',
  find(simpleTree, node => node.props && node.props.className === 'cw-md-table-wrap') !== null,
)
check(
  '对齐标记落到 style.textAlign 上',
  (() => {
    const ths = findAll(find(simpleTree, isTag('thead')), isTag('th'))
    const tds = findAll(find(simpleTree, isTag('tbody')), isTag('td')).slice(0, 3)
    // 表头行是 `| :--- | ---: | :---: |`：左 / 右 / 居中。
    return ths[0].props.style.textAlign === 'left'
      && tds[0].props.style.textAlign === 'left'
      && tds[1].props.style.textAlign === 'right'
      && tds[2].props.style.textAlign === 'center'
  })(),
  '第 1 列 left / 第 2 列 right / 第 3 列 center',
)
check(
  '没写对齐标记的列 style 为 null（走 CSS 默认左对齐）',
  (() => {
    const tree = renderMarkdown(['| a |', '| --- |', '| 1 |'].join('\n'))
    const td = findAll(find(tree, isTag('tbody')), isTag('td'))[0]
    return td.props.style === null
  })(),
  '--- 无冒号',
)

const RAGGED = ['| a | b | c |', '| --- | --- | --- |', '| 1 |', '| 1 | 2 | 3 | 4 |'].join('\n')
const raggedTree = renderMarkdown(RAGGED)
check(
  '某行少写单元格时补空，列不会整体错位',
  (() => {
    const rows = findAll(find(raggedTree, isTag('tbody')), isTag('tr'))
    return rows.length === 2
      && rows[0].children.length === 3
      && textOf(rows[0].children[1]) === ''
      && rows[0].children.length === 3
  })(),
  '3 列表头 / 数据行 1 格',
)
check(
  '某行多写单元格时按表头截断',
  findAll(find(raggedTree, isTag('tbody')), isTag('tr'))[1].children.length === 3,
  String(findAll(find(raggedTree, isTag('tbody')), isTag('tr'))[1].children.length),
)

const INLINE = ['| 列 |', '| --- |', '| **粗** 和 `code` |'].join('\n')
const inlineTree = renderMarkdown(INLINE)
check(
  '单元格里的行内标记照常解析',
  find(inlineTree, isTag('strong')) !== null && find(inlineTree, isTag('code')) !== null,
)

const HEADER_ONLY = ['| 只有表头 |', '| --- |'].join('\n')
check(
  '只有表头没有数据行时不产出空 tbody',
  find(renderMarkdown(HEADER_ONLY), isTag('table')) !== null
    && find(renderMarkdown(HEADER_ONLY), isTag('tbody')) === null,
)

// ---------------------------------------------------------------------------
// 4. 与其它块的边界
// ---------------------------------------------------------------------------

const AFTER_PARAGRAPH = ['前面是一段正文。', '', '| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n')
check(
  '表格紧跟在段落后面（中间空行）能识别',
  find(renderMarkdown(AFTER_PARAGRAPH), isTag('table')) !== null,
)
check(
  '表格前面那段正文仍然是段落',
  (() => {
    const ps = findAll(renderMarkdown(AFTER_PARAGRAPH), isTag('p'))
    return ps.length === 1 && textOf(ps[0]) === '前面是一段正文。'
  })(),
)

const NO_BLANK_LINE = ['正文一行。', '| a | b |', '| --- | --- |', '| 1 | 2 |'].join('\n')
check(
  '表格紧贴上一段（无空行）时也能断开',
  find(renderMarkdown(NO_BLANK_LINE), isTag('table')) !== null,
  '段落循环要认 isTableStart',
)

const TABLE_THEN_HEADING = ['| a |', '| --- |', '| 1 |', '', '## 下一节'].join('\n')
check(
  '表格后面跟标题，标题不被吞进表格',
  find(renderMarkdown(TABLE_THEN_HEADING), isTag('table')) !== null
    && find(renderMarkdown(TABLE_THEN_HEADING), isTag('h2')) !== null,
)

const PIPE_IN_PARAGRAPH = ['正文里写 a | b 不算表格。'].join('\n')
check(
  '段落里的竖线不误判成表格',
  find(renderMarkdown(PIPE_IN_PARAGRAPH), isTag('table')) === null,
)

// ---------------------------------------------------------------------------
// 5. 不炸
// ---------------------------------------------------------------------------

check(
  '畸形表格不抛异常（只有分隔行）',
  (() => {
    try {
      renderMarkdown('| --- | --- |')
      return true
    } catch (error) {
      return false
    }
  })(),
)
check(
  '空表格行不抛异常',
  (() => {
    try {
      renderMarkdown('|  |  |\n| --- | --- |\n|  |  |')
      return true
    } catch (error) {
      return false
    }
  })(),
)
check(
  '超长表格不抛异常',
  (() => {
    const rows = ['| a | b |', '| --- | --- |']
    for (let i = 0; i < 200; i++) rows.push(`| ${i} | ${i * 2} |`)
    try {
      // MARKDOWN_MAX_CHARS 是 20000，200 行远没到上限；这里验的是行数全渲染出来。
      // tr 数 = thead 的 1 行 + tbody 的 200 行 = 201（分隔行不是数据行）。
      const tree = renderMarkdown(rows.join('\n'))
      return findAll(tree, isTag('tr')).length === 201
    } catch (error) {
      return false
    }
  })(),
  '201 行（表头 1 + 数据 200）',
)
check(
  '超过 MARKDOWN_MAX_CHARS 的表格被截断而不是抛错',
  (() => {
    const rows = ['| a | b |', '| --- | --- |']
    for (let i = 0; i < 3000; i++) rows.push(`| ${i} | ${i * 2} |`)
    try {
      const tree = renderMarkdown(rows.join('\n'))
      return find(tree, isTag('table')) !== null
    } catch (error) {
      return false
    }
  })(),
  '6000+ 行',
)

// ---------------------------------------------------------------------------
// 图片：独占一行的 `![](path)` 必须渲染成 <img>，且路径按来源分流。
// ---------------------------------------------------------------------------

check(
  '独占一行的图片渲染成 img，不是段落也不是链接',
  (() => {
    const tree = renderMarkdown('![hero](../assets/textures/hero.png)')
    const img = find(tree, isTag('img'))
    if (img === null) return false
    // 关键：不能同时还是个链接。`!` 分支若排在 `[` 之后，
    // 这里会拿到一个 <a> 而不是 <img>。
    return find(tree, isTag('a')) === null && img.props.src !== undefined
  })(),
  '![hero](...)',
)

check(
  '图片在 figure 里（独占段落），不在 p 里',
  (() => {
    const tree = renderMarkdown('![hero](images/a.png)')
    return find(tree, isTag('figure')) !== null && find(tree, isTag('p')) === null
  })(),
  'GDDKit 约定：图片独占段落才能正确导出 PDF',
)

check(
  'alt 从方括号里取',
  (() => {
    const img = find(renderMarkdown('![战斗循环](images/a.png)'), isTag('img'))
    return img !== null && img.props.alt === '战斗循环'
  })(),
  '中文 alt',
)

check(
  '正文里的图片（不独占一行）仍走行内分支',
  (() => {
    const tree = renderMarkdown('前文 ![x](images/a.png) 后文')
    const img = find(tree, isTag('img'))
    // 行内图片必须在段落里，且前后文字都还在。
    return img !== null && find(tree, isTag('p')) !== null
  })(),
  '行内 ![]() 不该吞掉整段',
)

check(
  '同一行两个图片不会贪心成一个',
  (() => {
    const tree = renderMarkdown('![a](x.png) ![b](y.png)')
    return findAll(tree, isTag('img')).length === 2
  })(),
  'IMAGE_LINE 用 [^\\]\\n]* 而不是 .*',
)

check(
  '没有图片的普通段落不受影响',
  (() => {
    const tree = renderMarkdown('这一段没有图片，但有 [链接](https://example.com)。')
    return find(tree, isTag('img')) === null && find(tree, isTag('a')) !== null
  })(),
  '负控：别把链接也当图片',
)

check(
  'resolveDocImageUrl：assets 路径走 /assets/raw',
  (() => {
    const url = resolveDocImageUrl('../assets/textures/hero.png', 'P')
    return url !== null && url.indexOf('/assets/raw') >= 0 && url.indexOf('path=assets%2Ftextures%2Fhero.png') >= 0
  })(),
  '../assets/ → assets/raw',
)

check(
  'resolveDocImageUrl：本地图走 /docs/image',
  (() => {
    const url = resolveDocImageUrl('images/hero.png', 'P')
    return url !== null && url.indexOf('/docs/image') >= 0
  })(),
  'images/ → docs/image',
)

check(
  'resolveDocImageUrl：http 与 data 原样放行',
  (() => {
    return resolveDocImageUrl('https://x.test/a.png', 'P') === 'https://x.test/a.png'
      && resolveDocImageUrl('data:image/png;base64,AA', 'P') === 'data:image/png;base64,AA'
  })(),
  '外链不代理',
)

check(
  'resolveDocImageUrl：空路径返回 null',
  (() => resolveDocImageUrl('   ', 'P') === null && resolveDocImageUrl(undefined, 'P') === null)(),
  '不产出 `src=""`（浏览器会去请求当前页）',
)

check(
  '所有生成的 URL 都带 ROUTE_PREFIX',
  (() => {
    // 少了前缀会打到宿主根路径，得到一个和面板无关的 404——前端看起来
    // 就是「图加载不出来」，但和图片本身毫无关系。
    const urls = [
      resolveDocImageUrl('images/a.png', 'P'),
      resolveDocImageUrl('../assets/a.png', 'P'),
      resolveDocImageUrl('assets/a.png', 'P'),
    ]
    return urls.every(url => url === null || url.indexOf(ROUTE_PREFIX + '/') === 0)
  })(),
  '三个分支都不能漏前缀',
)

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

const failed = checks.filter(item => !item.ok)
console.log('')
if (failed.length === 0) {
  console.log(`PASS  ${checks.length} passed, 0 failed`)
  process.exit(0)
}
console.log(`FAIL  ${checks.length - failed.length} passed, ${failed.length} failed`)
for (const item of failed) console.log(`  - ${item.label}`)
process.exit(1)
