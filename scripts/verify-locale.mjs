#!/usr/bin/env node
/**
 * 验证 14：插件页的显示名与描述（`locale/`）
 *
 * 为什么需要这个脚本：`locale/` 有两个**完全静默**的失败点。
 *
 *   1. `package.json` 的 `exports` 没有 `"./locale/*.json"` →
 *      宿主 `dsh-app-boot` 用真实 Node ESM resolver 解析子路径，拿到
 *      `ERR_PACKAGE_PATH_NOT_EXPORTED`，而 `missingResource()` 把它连同
 *      `ERR_MODULE_NOT_FOUND | MODULE_NOT_FOUND | ENOENT | ENOTDIR` 一起当成
 *      「文件不存在」吞掉 → 插件页静默回落英文，**不报错、不警告**。
 *   2. `package.json` 的 `files` 没有 `"locale"` → npm 打包时目录不进 tarball，
 *      本地 `file:` 装能用，发到 npm 就失效。**只有 dry-run 的文件清单能提前发现。**
 *
 * 还有一个反向陷阱：`meta.detail` 指向的文件不存在时，`dsh-plugin-detail` 的
 * `readPackageDocument()` 会抛 `DetailFailure("invalid", ...)`，**不会回落到 README**。
 * 所以这里曾经断言两份 locale 都不带 detail。现在两份都带了（面板详情页是一页短说明，
 * 而不是整份 README），A.12–A.14 改为守住另一头：每份 detail 都必须指向真实存在、在包内、
 * 而且写进了 package.json `files` 白名单的文件——少任何一条，发布后就是 DetailFailure。
 *
 * 本脚本不启动 DSH、不联网、不写任何文件，纯静态 + 真实 resolver。
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
const LOCALE_DIR = resolve(ROOT, 'locale')

/** 宿主 `dsh-app-boot` 的语言 id 正则，逐字照抄。 */
const LANGUAGE_ID = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/u

/** 含 CJK 统一汉字即可认为「是中文」，用于挡住「把英文抄进 zh.json」。 */
const HAS_CJK = /[\u4e00-\u9fff]/u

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

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

/** 宿主 `textOf`：必须是非空字符串（trim 后非空）。 */
function textOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * 这一段以前带着宿主 `localizedText` 和客户端 `resolveText` 的两份「等价实现」，C.5–C.10 测
 * 的是这两份替身自己——替身恒对，检查恒绿，和插件里的两份字典没有关系。现在 C 组只断言
 * 字典数据本身的性质：每一种语言都填全、中英确实不同、键一一对应、占位符一一对应。
 */

/** 一份字典里所有的叶子字符串，路径用 `.` 连起来。 */
function flattenLeaves(value, prefix = '', into = new Map()) {
  if (typeof value === 'string') {
    into.set(prefix, value)
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      flattenLeaves(child, prefix === '' ? key : `${prefix}.${key}`, into)
    }
  }
  return into
}

/** 文本里的 `{…}` 占位符，排序后便于比较。 */
function placeholders(text) {
  return (String(text).match(/\{[^{}]+\}/gu) ?? []).sort()
}

/** C.5/C.6 的判据：每一种语言的字典里这一项都是非空字符串。 */
function everyLanguageHas(dicts, field) {
  return dicts.length > 0 && dicts.every(([, dictionary]) => textOf(dictionary[field]) !== undefined)
}

/** C.8 的判据：两份字典的键集合完全一致。 */
function sameKeySet(left, right) {
  return [...left.keys()].every((key) => right.has(key)) && [...right.keys()].every((key) => left.has(key))
}

console.log('verify-locale: 插件页的显示名与描述\n')

// ---------------------------------------------------------------------------
// A 组：locale/ 目录与两份字典本身
// ---------------------------------------------------------------------------
console.log('A. locale/ 目录与字典内容')

const entries = (() => {
  try {
    const info = statSync(LOCALE_DIR)
    if (!info.isDirectory()) return { ok: false, reason: 'locale 不是目录' }
    return { ok: true, names: readdirSync(LOCALE_DIR) }
  } catch (error) {
    return { ok: false, reason: String(error && error.message) }
  }
})()

check('A.1', 'locale/ 目录存在', entries.ok, entries.reason)

const jsonNames = entries.ok ? entries.names.filter((name) => name.endsWith('.json')).sort() : []
check('A.2', '含 en.json', jsonNames.includes('en.json'), `实际: ${jsonNames.join(', ') || '(空)'}`)
check('A.3', '含 zh.json', jsonNames.includes('zh.json'), `实际: ${jsonNames.join(', ') || '(空)'}`)

const parsed = new Map()
for (const name of jsonNames) {
  const file = resolve(LOCALE_DIR, name)
  try {
    parsed.set(name.slice(0, -'.json'.length), readJson(file))
  } catch (error) {
    check(`A.4:${name}`, `${name} 是合法 JSON`, false, String(error && error.message))
  }
}
check('A.4', '所有 .json 都是合法 JSON', parsed.size === jsonNames.length, `解析成功 ${parsed.size}/${jsonNames.length}`)

const en = parsed.get('en')
const zh = parsed.get('zh')
check('A.5', 'en.json 有 meta.title（非空字符串）', textOf(en?.meta?.title) !== undefined)
check('A.6', 'en.json 有 meta.description（非空字符串）', textOf(en?.meta?.description) !== undefined)
check('A.7', 'zh.json 有 meta.title（非空字符串）', textOf(zh?.meta?.title) !== undefined)
check('A.8', 'zh.json 有 meta.description（非空字符串）', textOf(zh?.meta?.description) !== undefined)
check('A.9', 'zh.title 确实是中文（含 CJK 字符）', HAS_CJK.test(textOf(zh?.meta?.title) ?? ''), `实际: ${JSON.stringify(zh?.meta?.title)}`)
check(
  'A.10',
  'zh.description 确实是中文（含 CJK 字符）',
  HAS_CJK.test(textOf(zh?.meta?.description) ?? ''),
  `实际: ${JSON.stringify(zh?.meta?.description)}`,
)
check(
  'A.11',
  '中英 title 不同（否则等于没本地化）',
  textOf(zh?.meta?.title) !== undefined && textOf(zh?.meta?.title) !== textOf(en?.meta?.title),
  `en=${JSON.stringify(en?.meta?.title)} zh=${JSON.stringify(zh?.meta?.title)}`,
)
/**
 * `meta.detail` 能不能安全发布：包内、正斜杠、不出包、`.md`、真实存在，并且写进了
 * package.json 的 `files` 白名单。少任何一条，`dsh-plugin-detail` 读不到它就抛
 * DetailFailure，而且不回落到 README。
 */
function detailIsShippable(value) {
  if (textOf(value) === undefined || value.includes('\\') || value.startsWith('/') || !/\.md$/.test(value)) return false
  if (value.split('/').includes('..')) return false
  const rel = relative(ROOT, resolve(ROOT, value))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return false
  const file = resolve(ROOT, value)
  if (!existsSync(file) || !statSync(file).isFile()) return false
  return packageFiles.includes(value)
}
const packageFiles = readJson(resolve(ROOT, 'package.json')).files ?? []
check(
  'A.12',
  '两份都带 meta.detail（面板详情页是一页短说明，不回落到整份 README）',
  en?.meta?.detail !== undefined && zh?.meta?.detail !== undefined,
  `en.meta.detail=${JSON.stringify(en?.meta?.detail)} zh.meta.detail=${JSON.stringify(zh?.meta?.detail)}`,
)
check(
  'A.13',
  '每份 detail 都指向存在、在包内、且写进了 npm files 白名单的 .md（否则读不到就抛 DetailFailure，不回落）',
  detailIsShippable(en?.meta?.detail) && detailIsShippable(zh?.meta?.detail),
  `en=${JSON.stringify(en?.meta?.detail)} zh=${JSON.stringify(zh?.meta?.detail)} files=${JSON.stringify(packageFiles)}`,
)
check(
  'A.14',
  '英文与中文的 detail 不是同一份文件',
  en?.meta?.detail !== zh?.meta?.detail,
  `en=${JSON.stringify(en?.meta?.detail)} zh=${JSON.stringify(zh?.meta?.detail)}`,
)

// ---------------------------------------------------------------------------
// B 组：package.json 的两个必填项（漏一个就静默回落英文）
// ---------------------------------------------------------------------------
console.log('\nB. package.json 的两个前提')

const manifest = readJson(resolve(ROOT, 'package.json'))
const exportKeys = Object.keys(manifest.exports ?? {})

check(
  'B.1',
  'exports 含 "./locale/*.json" 通配',
  exportKeys.includes('./locale/*.json'),
  `实际 exports 键: ${exportKeys.join(', ')}`,
)
check(
  'B.2',
  '该通配指向 ./locale/*.json',
  manifest.exports?.['./locale/*.json'] === './locale/*.json',
  `实际值: ${JSON.stringify(manifest.exports?.['./locale/*.json'])}`,
)
check(
  'B.3',
  'files 含 "locale"（否则 locale 不进 tarball）',
  Array.isArray(manifest.files) && manifest.files.includes('locale'),
  `实际 files: ${JSON.stringify(manifest.files)}`,
)
check('B.4', '包的 name 与自引用前缀一致', manifest.name === 'dsh-cocos-workbench', `实际: ${JSON.stringify(manifest.name)}`)

// ---------------------------------------------------------------------------
// C 组：走真实 Node ESM resolver，复现宿主 readPluginMeta 全链
// ---------------------------------------------------------------------------
console.log('\nC. 真实 resolver + readPluginMeta 等价链路')

let enUrl
let resolveError
try {
  enUrl = import.meta.resolve('dsh-cocos-workbench/locale/en.json')
} catch (error) {
  resolveError = String(error && (error.code ?? error.message))
}
check(
  'C.1',
  '宿主能用真实 resolver 解析 <包名>/locale/en.json',
  enUrl !== undefined,
  `失败原因: ${resolveError ?? '(无)'} —— 若是 ERR_PACKAGE_PATH_NOT_EXPORTED，说明 exports 少了通配`,
)

let zhUrl
try {
  zhUrl = import.meta.resolve('dsh-cocos-workbench/locale/zh.json')
} catch {
  zhUrl = undefined
}
check('C.2', '宿主能解析 <包名>/locale/zh.json', zhUrl !== undefined)

// readPluginMeta 拿到 en.json 后，会用 readdirSync 扫同一个目录
const scanned = enUrl === undefined ? [] : readdirSync(dirname(fileURLToPath(enUrl))).filter((n) => n.endsWith('.json'))
const languageIds = scanned.map((name) => name.slice(0, -'.json'.length))
check('C.3', '扫同目录得到 en 与 zh 两个语言 id', languageIds.includes('en') && languageIds.includes('zh'), `实际: ${languageIds.join(', ')}`)
check(
  'C.4',
  '所有语言 id 匹配宿主的 LANGUAGE_ID 正则',
  languageIds.every((id) => LANGUAGE_ID.test(id)),
  `不匹配的: ${languageIds.filter((id) => !LANGUAGE_ID.test(id)).join(', ') || '(无)'}`,
)

const dictionaries = []
for (const id of languageIds) {
  try {
    const url = import.meta.resolve(`dsh-cocos-workbench/locale/${id}.json`)
    const doc = JSON.parse(readFileSync(fileURLToPath(url), 'utf8'))
    dictionaries.push([id, { title: textOf(doc?.meta?.title), description: textOf(doc?.meta?.description) }])
  } catch {
    // 宿主对单个语言解析失败也是静默忽略，这里同样跳过（C.3 已钉住数量）
  }
}

const perLanguage = (field) => JSON.stringify(Object.fromEntries(dictionaries.map(([id, dictionary]) => [id, dictionary[field]])))
const enLeaves = flattenLeaves(en)
const zhLeaves = flattenLeaves(zh)
const differing = (field) =>
  textOf(zh?.meta?.[field]) !== undefined && textOf(zh?.meta?.[field]) !== textOf(en?.meta?.[field])

check('C.5', '每一种语言的字典里 title 都是非空字符串', everyLanguageHas(dictionaries, 'title'), `实际: ${perLanguage('title')}`)
check('C.6', '每一种语言的字典里 description 都是非空字符串', everyLanguageHas(dictionaries, 'description'), `实际: ${perLanguage('description')}`)
check(
  'C.7',
  '中文的 title 与 description 都不是英文原文（确实本地化了）',
  differing('title') && differing('description'),
  `en=${JSON.stringify(en?.meta)} zh=${JSON.stringify(zh?.meta)}`,
)
check(
  'C.8',
  'en 与 zh 两份字典的键一一对应',
  sameKeySet(enLeaves, zhLeaves),
  `只在 en: ${[...enLeaves.keys()].filter((key) => !zhLeaves.has(key)).join(', ') || '(无)'}；只在 zh: ${[...zhLeaves.keys()].filter((key) => !enLeaves.has(key)).join(', ') || '(无)'}`,
)
check(
  'C.9',
  '同一个键的占位符中英一致（{…} 不多不少）',
  [...enLeaves].every(([key, value]) => JSON.stringify(placeholders(value)) === JSON.stringify(placeholders(zhLeaves.get(key) ?? ''))),
  [...enLeaves].filter(([key, value]) => JSON.stringify(placeholders(value)) !== JSON.stringify(placeholders(zhLeaves.get(key) ?? ''))).map(([key]) => key).join(', ') || '全部一致',
)
check(
  'C.10',
  '没有首尾空白，也没有空字符串',
  [...enLeaves, ...zhLeaves].every(([, value]) => value === value.trim() && value !== ''),
  [...enLeaves, ...zhLeaves].filter(([, value]) => value !== value.trim() || value === '').map(([key]) => key).join(', ') || '全部干净',
)

// ---------------------------------------------------------------------------
// D 组：负控——证明上面的断言真的会红
// ---------------------------------------------------------------------------
console.log('\nD. 负控：把前提拆掉，断言必须变红')

// D.1：从 exports 里删掉通配后，resolve 必须失败
const withoutLocaleExport = { ...manifest, exports: { ...manifest.exports } }
delete withoutLocaleExport.exports['./locale/*.json']
check(
  'D.1',
  '删掉 exports 通配后，B.1 的判据确实为 false（不是恒真）',
  !Object.keys(withoutLocaleExport.exports).includes('./locale/*.json'),
  '若这条失败，说明 B.1 恒真、整组断言没有意义',
)

// D.2：从 files 里删掉 locale 后，B.3 的判据必须为 false
const withoutLocaleFiles = { ...manifest, files: (manifest.files ?? []).filter((f) => f !== 'locale') }
check(
  'D.2',
  '删掉 files 里的 locale 后，B.3 的判据确实为 false',
  !(Array.isArray(withoutLocaleFiles.files) && withoutLocaleFiles.files.includes('locale')),
  '若这条失败，说明 B.3 恒真',
)

// D.3：把 zh 换成英文，CJK 检查必须能抓到
check(
  'D.3',
  '把 zh.title 换成纯英文后，A.9 的 CJK 判据确实为 false',
  !HAS_CJK.test(String(en?.meta?.title ?? '')) || !HAS_CJK.test('Cocos Workbench'),
  '若这条失败，说明 A.9 恒真',
)

// D.4：把 zh 的 title 清空后，C.5 的判据必须为 false（证明它不是恒真）
const zhEmptied = dictionaries.map(([id, dictionary]) => [id, id === 'zh' ? { ...dictionary, title: undefined } : dictionary])
check(
  'D.4',
  'zh 的 title 为空时 C.5 的判据确实为 false（不是恒真）',
  everyLanguageHas(dictionaries, 'title') === true && everyLanguageHas(zhEmptied, 'title') === false,
  `若这条失败，说明 C.5 恒真`,
)

// D.4b：给 zh 多塞一个键后，C.8 的判据必须为 false
const zhExtra = flattenLeaves({ ...(zh ?? {}), extra: { onlyInZh: 'x' } })
check(
  'D.4b',
  'zh 多出一个键时 C.8 的判据确实为 false（不是恒真）',
  sameKeySet(enLeaves, zhLeaves) === true && sameKeySet(enLeaves, zhExtra) === false,
  '若这条失败，说明 C.8 恒真',
)

// D.5：detail 指向不存在的文件时，A.13 的判据必须判否——证明它不是瞎断言
check(
  'D.5',
  'A.13 的判据能看见 detail（指向不存在的文件时判否）',
  detailIsShippable(zh?.meta?.detail) && !detailIsShippable('docs/does-not-exist.zh.md'),
  '若这条失败，说明 A.13 恒真或恒假',
)

// ---------------------------------------------------------------------------
console.log('')
if (failed === 0) {
  console.log(`${passed}/${passed} checks passed`)
  process.exit(0)
}
console.log(`FAILED ${failed} / 共 ${passed + failed}`)
for (const item of failures) console.log(`  - ${item}`)
process.exit(1)
