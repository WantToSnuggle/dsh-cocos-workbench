/**
 * `check-asset-filters.mjs` 的负向验证：把实现改坏，断言必须变红。
 *
 * 只证明「测试通过」是不够的——一个永远为真的断言也「通过」。这里逐条把
 * 分档逻辑改错，确认对应的断言真的会失败，才说明那些 PASS 有内容。
 *
 * 做法：把 `lib/client.js` 的源码抠出来、替换掉关键片段、写进临时副本再跑
 * 一遍 `check-asset-filters.mjs`。临时副本必须和 `lib/client.js` 同层，因为
 * 脚本按 `join(root, 'lib', 'client.js')` 读文件。
 *
 * @module dsh-cocos-workbench/scripts/check-asset-filters-negative
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const libClient = join(root, 'lib', 'client.js')
const original = readFileSync(libClient, 'utf8')

/** 改坏 → 跑测试 → 必须失败 → 还原。 */
const cases = [
  {
    name: 'other 档不再兜底（认不出的返回 undefined）',
    // 把最后那句 `return 'other'` 换成返回 undefined：认不出的文件既不进
    // 任何具体档、也不进 other，于是从每一档里都消失。
    find: /return 'other'\n    \}/,
    replace: "return undefined\n    }",
  },
  {
    name: '大小写不敏感被拆掉',
    find: /const ext = typeof entry\.ext === 'string' \? entry\.ext\.toLowerCase\(\) : ''/,
    replace: "const ext = typeof entry.ext === 'string' ? entry.ext : ''",
  },
  {
    // 这条替换原先是想拆掉 `assetKindOf` 里的 `filter.id === 'other'` 判断，
    // 结果断言全绿——因为 other 的 exts 本来就是 null，`exts === null` 那道
    // 闸照样让它跳过，拆掉一个判断等于什么都没改。负控用例自己写错了。
    // 换成直接让 matchesFilter 不做过滤：它才是「筛选真的在筛」的那一处。
    name: 'matchesFilter 不再过滤（什么都放行）',
    find: /return filterId === 'all' \|\| assetKindOf\(entry\) === filterId/,
    replace: 'return true',
  },
  {
    name: 'matchesFilter 的 all 短路被拆掉',
    find: /return filterId === 'all' \|\| assetKindOf\(entry\) === filterId/,
    replace: 'return assetKindOf(entry) === filterId',
  },
  {
    name: '档位表丢掉 other',
    find: /\{ id: 'other', label: '其他', exts: null \},/,
    replace: '',
  },
]

const results = []
for (const item of cases) {
  const broken = original.replace(item.find, item.replace)
  if (broken === original) {
    results.push({ name: item.name, ok: false, why: '替换没有生效（正则没命中）' })
    continue
  }
  const backup = join(root, 'lib', `.client-neg-${Date.now()}.js`)
  // 临时副本替换 lib/client.js 本体：脚本固定读那个路径。
  copyFileSync(libClient, backup)
  writeFileSync(libClient, broken)
  let failed = false
  try {
    const run = spawnSync(process.execPath, [join(here, 'check-asset-filters.mjs')], { encoding: 'utf8' })
    failed = run.status !== 0
  } finally {
    writeFileSync(libClient, original)
    unlinkSync(backup)
  }
  results.push({ name: item.name, ok: failed, why: failed ? '断言变红（负控成立）' : '断言仍然全绿（负控失败）' })
}

// 阳性对照：原样不动时必须全绿。没有这条，前面那些「变红」可能只是脚本本来就跑不通。
const control = spawnSync(process.execPath, [join(here, 'check-asset-filters.mjs')], { encoding: 'utf8' })
const controlOk = control.status === 0

let bad = 0
for (const r of results) {
  if (!r.ok) bad += 1
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name} — ${r.why}`)
}
console.log(`${controlOk ? 'PASS' : 'FAIL'}  阳性对照：未改动时 18 条全绿 — ${controlOk ? '成立' : '失败'}`)
console.log(`\n${results.length - bad}/${results.length} 条负控成立`)
if (bad > 0 || !controlOk) process.exitCode = 1
