/**
 * 安装提示词（`src/client.js` 的 `buildInstallPrompt`）的回归验证。
 *
 * 提示词只以文本形式存在于浏览器半的闭包里，没有导出。这里从源码里把
 * `buildInstallPrompt` 和它依赖的几个小函数原样切出来执行，渲染出 agent 实际会看到的
 * 文本，再逐条断言。
 *
 * 断言的依据是一次真实安装的复盘（`docs/cocos-install-session-review-plan.md`）：
 * - 被那次安装推翻的说法不能再出现（external 不是可选项、磁盘占用、config.local.json）；
 * - 踩过的坑必须写明（external 的取法、目录联接、cc-module、镜像与校验、环境陷阱）；
 * - 构建顺序必须是 引擎 → cc-module → CLI，external 要排在引擎构建之前。
 *
 * 最后一组是负控：把断言喂给明知有问题的文本，必须报失败，否则前面的 PASS 只是自证。
 *
 * 运行：npm run verify:install-prompt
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
 * 花括号计数要跳过字符串与注释：提示词正文里有 `{ action: "start" }` 这样的字面量。
 * 这些函数只用单引号字符串，没有模板字符串，所以不必处理反引号。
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

/** 从源码里切出一条单行的常量声明。 */
function extractConst(name) {
  const match = new RegExp(`const ${name} = [^\\n]+`).exec(source)
  if (match === null) throw new Error(`client.js 里找不到常量 ${name}`)
  return match[0]
}

// 组装出与浏览器半里同一个闭包的等价物。
const buildInstallPrompt = new Function(
  [
    extractConst('DEFAULT_INSTALL_ROOT'),
    extractFunction('driveOfPath'),
    extractConst('PREFERRED_INSTALL_DRIVE'),
    extractFunction('halfName'),
    extractFunction('installRootNote'),
    extractFunction('buildInstallPrompt'),
    'return buildInstallPrompt',
  ].join('\n'),
)()

const ROOT = 'D:/DSH-Data/cocos'
const text = buildInstallPrompt({
  installRoot: ROOT,
  drive: 'D',
  exists: false,
  enumerated: false,
  missing: ['cli', 'engine'],
})
const lineCount = text.split('\n').length

// 1. 能渲染，且长度合理。
check(
  '安装提示词能从 client.js 渲染出来',
  typeof text === 'string' && text.length > 3000,
  `${text.length} 字符 / ${lineCount} 行`,
)
check(
  '提示词长度不超过输入框能承受的量（8000 字符）',
  text.length <= 8000,
  `${text.length} 字符`,
)

// 2. 必须写明的事实（每条都对应复盘里的一次真实弯路）。
const REQUIRED = [
  ['external 是必需项', '5b. 给引擎补 native/external/emscripten（必需，不是可选项）'],
  ['external 的清单取法', 'git/trees/<external.tag>?recursive=1'],
  ['external 优先用 cocos_fetch 的子目录模式', 'cocos_fetch { tree: { repo: "cocos/cocos-engine-external"'],
  ['external 只下 emscripten 子目录', '不要下整个 cocos-engine-external 仓库'],
  ['下载后按 size 校验', '每个文件比对清单里的 size'],
  ['目录联接', '5c. 把引擎挂进 CLI'],
  ['联接用 junction', "'junction'"],
  ['联接的命令', 'symlinkSync'],
  ['cc-module 要先生成', 'npm run build:cc-module'],
  ['cc-module 依赖引擎声明', '必须排在 5d 之后'],
  ['virtual-cc.d.ts 是误导', '最后一项永远是 virtual-cc.d.ts'],
  ['不写 config.local.json', '## 步骤 6：不要写 config.local.json'],
  ['下载规则一节', '## 下载规则'],
  ['优先用 cocos_fetch', '有 cocos_fetch 工具就一律用它'],
  ['无工具时的镜像兜底', 'https://gh-proxy.com/'],
  ['镜像只认 archive 地址', '不认 codeload.github.com'],
  ['200 不代表完整', 'HTTP 200 不代表完整'],
  ['先切自动批准', '先请用户把会话权限切到自动批准'],
  // 0.1.0 起 `/cocos` 命令不存在了：看不到工具时要让用户去工作台开开关。
  ['看不到工具时让用户去工作台开开关', '打开对话右侧栏的「Cocos 工作台」，把最上面的「Cocos AI 工具」开关打开'],
  ['repo.json 优先', 'repo.json'],
  ['CLI 依赖用 --ignore-scripts', 'npm install --ignore-scripts'],
  ['环境坑：/tmp', '不要用 /tmp'],
  ['环境坑：npm exit 126', 'exit 126'],
  ['环境坑：系统 Node 25', '系统 Node 25'],
  ['先备份再改第三方源码', '先把原文件 cp 到 .staging/'],
  ['合并小命令', '约 4 秒固定开销'],
  ['daemon 冷启动', 'daemon.start-failed'],
  ['占用只统计一次', '占用空间只统计一次'],
  ['五个产物仍在', 'bin/.declarations/cc.editor.d.ts'],
  ['平台资产检查仍在', 'dist/core/builder/platforms/web-mobile/package.json'],
  // 工具链与 engine-sdk.json 是可选项：没有特别需求就跳过，不让 agent 默认去下载。
  ['两条 warning 是正常的', 'warning 里有两条是正常的'],
  ['static/tools 不全也在正常之列', 'static/tools 不全'],
  ['不自行下载', '不要自行下载'],
  ['点名跳过的两条命令', '跳过 npm run download-tools 和 npm run pack:engine-sdk'],
]
for (const [label, needle] of REQUIRED) {
  check(`写明了：${label}`, text.includes(needle), needle)
}

// 3. 被实测推翻或已被取代的说法不能再出现。
const BANNED = [
  ['external 可选项（实测必需）', 'web-mobile 不需要它'],
  ['external 只剩一项（实测整目录不存在）', '会只剩 emscripten 一项'],
  ['磁盘 5.2 GB（zip 归档实测装完约 2.2 GB）', '两个 checkout 合计约 5.2 GB'],
  ['TypeScript 降级（联接后不需要）', 'typescript@5.4.5'],
  ['写 config.local.json（会让联接失效）', '{ "enginePath": "../engine-src" }'],
  ['codeload 直连作为唯一方式', '用 codeload 下载 zip：更快'],
  // `/cocos` 命令在 0.1.0 被移除（开关迁到了工作台）：让用户发它是一条死路。
  ['/cocos on（命令已移除，开关在工作台）', '/cocos on'],
  // 旧说法只把 engine-sdk.json 一条算作正常，会把 static/tools 的 warning 当成要修的问题。
  ['只有一条 warning 正常（已改为两条）', '只有 warning 里出现 engine-sdk.json 缺失是正常的'],
]
for (const [label, needle] of BANNED) {
  check(`不再出现：${label}`, !text.includes(needle), needle)
}

// 4. 顺序：步骤 5 的六个子步骤递增，external 在引擎构建之前，cc-module 在引擎构建之后、CLI 构建之前。
const at = (needle) => {
  const index = text.indexOf(needle)
  return index
}
const ORDER = [
  '5a. CLI 装依赖',
  '5b. 给引擎补 native/external/emscripten',
  '5c. 把引擎挂进 CLI',
  '5d. 引擎装依赖并构建',
  '5e. 在 cocos-cli-main 跑 npm run build:cc-module',
  '5f. 在 cocos-cli-main 跑 npm run build',
]
const positions = ORDER.map(at)
check(
  '步骤 5 的六个子步骤都存在',
  positions.every((index) => index >= 0),
  positions.join(', '),
)
check(
  '构建顺序是 CLI 依赖 → external → 联接 → 引擎 → cc-module → CLI',
  positions.every((index, i) => i === 0 || index > positions[i - 1]),
  ORDER.join(' → '),
)
check(
  '下载规则出现在步骤 2 之前',
  at('## 下载规则') >= 0 && at('## 下载规则') < at('## 步骤 2'),
)

// 5. 动态部分照常填充。
const both = text.includes('当前缺失：cocos-cli、Engine SDK')
check('缺失项按 CLI、引擎的顺序渲染', both)
check('安装根出现在提示词里', text.includes(`- 安装根：${ROOT}`))
const noneMissing = buildInstallPrompt({
  installRoot: ROOT,
  drive: 'D',
  exists: true,
  enumerated: false,
  missing: [],
})
check(
  '什么都不缺时提示本提示词可能不需要执行',
  noneMissing.includes('本提示词可能不需要执行'),
)
check(
  '安装根已存在时不再说"需要新建"',
  !noneMissing.includes('目前不存在，需要新建'),
)

// 6. 负控：同一套断言喂给明知有问题的文本，必须报失败。
const tampered = text.replace('（必需，不是可选项）', '').concat('\nweb-mobile 不需要它')
check(
  '负控：篡改后的文本过不了"必须写明"检查',
  !tampered.includes(REQUIRED[0][1]),
  `篡改后 contains=${tampered.includes(REQUIRED[0][1])}`,
)
check(
  '负控：篡改后的文本过不了"不再出现"检查',
  tampered.includes(BANNED[0][1]),
  `篡改后 contains=${tampered.includes(BANNED[0][1])}`,
)

// 汇总。
const failed = checks.filter((entry) => !entry.ok)
console.log('')
console.log(`${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.log('')
  for (const entry of failed) console.log(`FAILED: ${entry.label}${entry.detail ? ` — ${entry.detail}` : ''}`)
  process.exitCode = 1
}
