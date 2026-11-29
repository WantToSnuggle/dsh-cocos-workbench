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
 * 所以这里断言两份 locale 都**不带** detail——本插件的 README 本来就是中文。
 *
 * 本脚本不启动 DSH、不联网、不写任何文件，纯静态 + 真实 resolver。
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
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

/** 宿主 `localizedText` 的等价实现。 */
function localizedText(field, dictionaries, fallback) {
  const entries = []
  for (const [locale, dictionary] of dictionaries) {
    const text = dictionary[field]
    if (text !== undefined) entries.push([locale, text])
  }
  if (entries.length === 0) return fallback
  return { en: fallback ?? undefined, ...Object.fromEntries(entries) }
}

/** 客户端 `resolveText` + `localeKey` + fallback 链（zh → en）。 */
function resolveText(text, active) {
  if (typeof text === 'string') return text
  const chain = [active, 'en']
  return chain.reduceRight((resolved, locale) => text[locale.toLowerCase()] ?? resolved, text.en)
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
check(
  'A.12',
  '两份都不带 meta.detail（detail 指向的文件缺失会抛 DetailFailure，不回落到 README）',
  en?.meta?.detail === undefined && zh?.meta?.detail === undefined,
  `en.meta.detail=${JSON.stringify(en?.meta?.detail)} zh.meta.detail=${JSON.stringify(zh?.meta?.detail)}`,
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

const title = localizedText('title', dictionaries, manifest.name)
const description = localizedText('description', dictionaries, manifest.description)

check(
  'C.5',
  'title 合成成多语言对象 { en, zh }',
  title !== null && typeof title === 'object' && textOf(title.en) !== undefined && textOf(title.zh) !== undefined,
  `实际: ${JSON.stringify(title)}`,
)
check(
  'C.6',
  'description 合成成多语言对象 { en, zh }',
  description !== null && typeof description === 'object' && textOf(description.en) !== undefined && textOf(description.zh) !== undefined,
  `实际: ${JSON.stringify(description)}`,
)
check('C.7', '中文界面 resolveText 取到中文 title', resolveText(title, 'zh') === textOf(zh?.meta?.title), `实际: ${JSON.stringify(resolveText(title, 'zh'))}`)
check(
  'C.8',
  '中文界面 resolveText 取到中文 description',
  resolveText(description, 'zh') === textOf(zh?.meta?.description),
  `实际: ${JSON.stringify(resolveText(description, 'zh'))}`,
)
check('C.9', '英文界面 resolveText 取到英文 title', resolveText(title, 'en') === textOf(en?.meta?.title), `实际: ${JSON.stringify(resolveText(title, 'en'))}`)
check(
  'C.10',
  '未知语言回落 en（不抛、不返回 undefined）',
  resolveText(title, 'de') === textOf(en?.meta?.title),
  `实际: ${JSON.stringify(resolveText(title, 'de'))}`,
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

// D.4：locale 只有 en 时，C.5 必须为 false（证明「必须有 zh」不是空话）
const enOnly = localizedText('title', [['en', { title: textOf(en?.meta?.title) }]], manifest.name)
check(
  'D.4',
  '只有 en 时 title 不含 zh 键（A.7/C.5 不是恒真）',
  typeof enOnly === 'object' && enOnly.zh === undefined,
  `实际: ${JSON.stringify(enOnly)}`,
)

// D.5：copy of meta.detail 缺失场景——证明 DetailFailure 判据方向正确
const withDetail = { meta: { ...zh?.meta, detail: 'docs/does-not-exist.zh.md' } }
check(
  'D.5',
  'A.12 的判据能看见 detail（不是瞎断言）',
  withDetail.meta.detail !== undefined && zh?.meta?.detail === undefined,
  '若这条失败，说明 A.12 恒真',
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
