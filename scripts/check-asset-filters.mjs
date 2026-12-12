/**
 * 资源页筛选分档的纯逻辑单测。
 *
 * 为什么单独测这个函数：`assetKindOf` 决定一个文件归哪一档，而「全部 =
 * 各档之和」是筛选条上那几个数字能被信任的唯一前提。分档写错不会报错——
 * 只会让某个文件在「全部」里看得见、在每一档里都看不见，用户以为文件丢了。
 *
 * 从 `lib/client.js` 里把函数抠出来跑，而不是复制一份实现：复制的那份
 * 会跟真代码漂移，测过等于没测。
 *
 * @module dsh-cocos-workbench/scripts/check-asset-filters
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const source = readFileSync(join(root, 'lib', 'client.js'), 'utf8')

/** 把一段源码抠出来求值，返回它导出的东西。 */
function extract(startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  if (start === -1) throw new Error(`找不到起点：${startMarker}`)
  const end = source.indexOf(endMarker, start)
  if (end === -1) throw new Error(`找不到终点：${endMarker}`)
  return source.slice(start, end + endMarker.length)
}

// 终点要带上缩进：裸 `]` 会停在数组第一项里的 `.png']` 上，切出一个半截数组。
const filtersSrc = extract('const ASSET_FILTERS = [', '\n    ]')
const kindSrc = extract('function assetKindOf(entry) {', '\n    }')
const matchSrc = extract('function matchesFilter(entry, filterId, usage) {', '\n    }')

// eslint-disable-next-line no-new-func
const factory = new Function(`${filtersSrc}\n${kindSrc}\n${matchSrc}\nreturn { ASSET_FILTERS, assetKindOf, matchesFilter };`)
const { ASSET_FILTERS, assetKindOf, matchesFilter } = factory()

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** 造一个只带 ext 的 entry。 */
const e = ext => ({ kind: 'file', name: 'x' + ext, ext })

// --- 1. 每一档都能认出来 ------------------------------------------------
check('png 归图片', assetKindOf(e('.png')) === 'image')
check('JPG 大写也归图片', assetKindOf(e('.JPG')) === 'image')
check('.scene 归场景', assetKindOf(e('.scene')) === 'scene')
check('.prefab 归场景', assetKindOf(e('.prefab')) === 'scene')
check('.ts 归脚本', assetKindOf(e('.ts')) === 'script')
check('.json 归脚本', assetKindOf(e('.json')) === 'script')
// 新增的图片格式必须同时进两处：缩略图白名单和「图片」档的 exts。
// 只改一处的话，文件能显示缩略图却被归到「其他」，用户在图片档里找不到它。
for (const ext of ['.jfif', '.bmp', '.avif', '.svg', '.ico']) {
  check(ext + ' 归图片', assetKindOf(e(ext)) === 'image')
}
check('JFIF 大写也归图片', assetKindOf(e('.JFIF')) === 'image')

// --- 2. 认不出的必须落到 other，不能凭空消失 ----------------------------
check('.mp3 落到 other', assetKindOf(e('.mp3')) === 'other')
check('.ttf 落到 other', assetKindOf(e('.ttf')) === 'other')
check('没有 ext 落到 other', assetKindOf({ kind: 'file', name: 'noext' }) === 'other')
check('ext 是 undefined 落到 other', assetKindOf({ kind: 'file', name: 'x', ext: undefined }) === 'other')

// --- 3. 「全部 = 各档之和」这条恒等式 ----------------------------------
// 这是筛选条上那几个数字能被信任的全部依据。
const sample = ['.png', '.jpg', '.webp', '.gif', '.scene', '.prefab', '.ts', '.js', '.json', '.mp3', '.ttf', '.mat', '']
const buckets = { image: 0, scene: 0, script: 0, other: 0 }
for (const ext of sample) buckets[assetKindOf(e(ext))] += 1
const sum = buckets.image + buckets.scene + buckets.script + buckets.other
check('每个文件恰好落进一档', sum === sample.length, `${sum} vs ${sample.length}`)
check('各档数字非零（说明样本确实覆盖到了）',
  buckets.image > 0 && buckets.scene > 0 && buckets.script > 0 && buckets.other > 0,
  JSON.stringify(buckets))

// --- 4. matchesFilter 的语义 -------------------------------------------
check('all 放行任何文件', matchesFilter(e('.mp3'), 'all') && matchesFilter(e('.png'), 'all'))
check('具体档只放行本档', matchesFilter(e('.png'), 'image') && !matchesFilter(e('.png'), 'script'))
check('other 档只收认不出的', matchesFilter(e('.mp3'), 'other') && !matchesFilter(e('.png'), 'other'))
// 「未使用」档不按扩展名筛，按引用状态筛：usage 里标了 unused 的才放行。
// usage 为 null（还没拉到引用数据）时必须全部放行还是全部拦下？答案是一个都不放行——
// 角标还没出来就说「这些都是未使用的」，用户会照着删掉正在用的文件。
const usageMap = { 'a.png': 'unused', 'b.png': 'used', 'c.png': 'pathOnly' }
check('未使用档只放行标了 unused 的',
  matchesFilter({ path: 'a.png', kind: 'file', name: 'a.png', ext: '.png' }, 'unused', usageMap) === true
  && matchesFilter({ path: 'b.png', kind: 'file', name: 'b.png', ext: '.png' }, 'unused', usageMap) === false)
check('引用数据未就绪时不放行任何文件',
  matchesFilter({ path: 'a.png', kind: 'file', name: 'a.png', ext: '.png' }, 'unused', null) === false)

// 「已使用」收 used + pathOnly：后者没有 uuid 引用，但在 resources/ 下随时可能被
// resources.load() 按路径加载，归到「未使用」会让人去删一张正在用的图。
check('已使用档收 used', matchesFilter({ path: 'b.png', kind: 'file', name: 'b.png', ext: '.png' }, 'used', usageMap) === true)
check('已使用档也收 pathOnly', matchesFilter({ path: 'c.png', kind: 'file', name: 'c.png', ext: '.png' }, 'used', usageMap) === true)
check('已使用档不收 unused', matchesFilter({ path: 'a.png', kind: 'file', name: 'a.png', ext: '.png' }, 'used', usageMap) === false)
check('已使用档在数据未就绪时不放行任何文件',
  matchesFilter({ path: 'b.png', kind: 'file', name: 'b.png', ext: '.png' }, 'used', null) === false)
// 两档互斥：任何一个文件不能既算已使用又算未使用，否则筛选条上的数字会互相矛盾。
const everyPath = Object.keys(usageMap)
check('已使用与未使用互斥',
  everyPath.every(p => {
    const node = { path: p, kind: 'file', name: p, ext: '.png' }
    return !(matchesFilter(node, 'used', usageMap) && matchesFilter(node, 'unused', usageMap))
  }))

// --- 5. 档位表的形状 ---------------------------------------------------
check('第一档是 all', ASSET_FILTERS[0].id === 'all')
// `other` 是扩展名分档的兜底，必须在「未使用」之前：后者按引用状态筛，
// 是正交的另一件事，排在它后面才不会被误当成扩展名档。
const ids = ASSET_FILTERS.map(f => f.id)
// `indexOf` 对不存在的 id 返回 -1，而 -1 < 任何下标都成立——只写大小比较
// 的话，「other 整条被删掉」这种最该抓的破坏反而全绿。必须先断言它存在。
check('other 档存在', ids.indexOf('other') !== -1, ids.join(','))
check('other 在 unused 之前', ids.indexOf('other') !== -1 && ids.indexOf('other') < ids.indexOf('unused'), ids.join(','))
check('unused 不参与扩展名分档', ASSET_FILTERS.find(f => f.id === 'unused').exts === null)
check('used 不参与扩展名分档', ASSET_FILTERS.find(f => f.id === 'used').exts === null)
// 两档按引用状态筛，都排在 `other` 之后：混在扩展名档中间会被当成扩展名档。
check('used 在 other 之后', ids.indexOf('used') !== -1 && ids.indexOf('used') > ids.indexOf('other'), ids.join(','))
check('每一档都有中文标签', ASSET_FILTERS.every(f => typeof f.label === 'string' && f.label.length > 0))

const failed = checks.filter(c => !c.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 条通过`)
if (failed.length > 0) process.exitCode = 1
