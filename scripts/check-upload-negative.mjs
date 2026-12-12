/**
 * `POST /assets/upload` 的负控：把每道防护逐个拆掉，对应的断言必须变红。
 *
 * 为什么必须跑：`verify-wb-assets.mjs` 全绿只能证明「现在没报错」，不能证明
 * 断言真的在测那道防护。断言写错了位置（在起点测滚动、在早退之前测
 * preventDefault）会永远成立，而日志里全是 PASS——本次审查已经在资源页原型上
 * 踩过一次，所以上传接口的每一道闸门都要有一条负控。
 *
 * 做法：读 `lib/workbench/assets.js`，把某一处防护用正则替换掉，写进临时副本，
 * 再用这个副本起服务。断言失败 = 负控成立。
 *
 * 用法：node scripts/check-upload-negative.mjs
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const ASSETS_JS = join(root, 'lib', 'workbench', 'assets.js')

/**
 * 每个用例：一处防护的源码正则、替换成的样子、以及拆掉之后哪条断言必须红。
 *
 * **只改 if 的条件，不整块替换。** 第一版用 `[\s\S]*?\}` 匹配整个 if 块，结果
 * 模板字符串里的 `${name}` 自带 `}`，非贪婪匹配停在半路，把抛错语句切成两半，
 * 报的是 SyntaxError 而不是「闸门失效」——负控脚本自己的 bug，和资源页原型那次
 * 正则转义错误是同一类。改条件就不会碰到字符串。
 *
 * `expect` 是 `verify-wb-assets.mjs` 里那条断言的文案。这里只重跑那条断言需要
 * 的那一个请求，不去跑整套脚本——负控要证明的是「这条断言依赖这段代码」，
 * 不是「整套脚本会挂」。
 */
const CASES = [
  {
    name: '.meta 拒绝被拆掉',
    find: /if \(name\.toLowerCase\(\)\.endsWith\('\.meta'\)\)/,
    replace: 'if (false)',
    // 拆掉后 hero.png.meta 会被写进去，断言必须从 PASS 变 FAIL。
    probe: { name: 'hero.png.meta', expect: 'assets.invalid-name' },
  },
  {
    name: '设备名拒绝被拆掉',
    find: /if \(RESERVED_FILE_NAMES\.has\(stem\)\)/,
    replace: 'if (false)',
    probe: { name: 'con.png', expect: 'assets.invalid-name' },
  },
  {
    name: '无扩展名拒绝被拆掉',
    // 必须带上 `throw invalidName`：产物里 `extensionOf` 也有一个
    // `if (dot <= 0) return undefined`，而且排在前面。只匹配条件会改到那个，
    // 守卫原封不动，负控就会「假成立」（本次实测：13 条里就这一条假通过）。
    find: /if \(dot <= 0\)\s+throw invalidName\(/,
    replace: 'if (false) throw invalidName(',
    probe: { name: 'noext', expect: 'assets.invalid-name' },
  },
  {
    name: '点开头拒绝被拆掉',
    find: /if \(name\.startsWith\('\.'\)\)/,
    replace: 'if (false)',
    probe: { name: '.hidden.png', expect: 'assets.invalid-name' },
  },
  {
    name: '非法字符拒绝被拆掉',
    // 拆掉后得到的是 `assets.write-failed` 而不是「写成功」：NTFS 自己也拒绝
    // `a\b.png`。断言照样变红（它期望 `assets.invalid-name`），所以这条负控成立
    // ——但要读准它在证明什么：证明的是「400 invalid-name 这句话来自这段代码」，
    // 不是「没有这段代码文件就会落地」。没有它，用户看到的会是一个 500 的
    // errno 字符串，而不是一句能照着改的提示。
    find: /if \(FORBIDDEN_IN_FILE_NAME\.test\(name\)\)/,
    replace: 'if (false)',
    probe: { name: 'a\\b.png', expect: 'assets.invalid-name' },
  },
  {
    name: '重名加后缀被拆掉（改成覆盖）',
    // 去掉 `wx`，writeFileSync 就会覆盖同名文件——这是最危险的一种回归。
    find: /\{ flag: 'wx' \}/,
    replace: '{}',
    probe: { duplicate: 'hero.png', expectOriginal: 'unchanged' },
  },
  {
    name: '大小限制被拆掉',
    find: /if \(options\.data\.length > MAX_UPLOAD_BYTES\)/,
    replace: 'if (false)',
    probe: { oversized: true, expect: 'assets.too-large' },
  },
]

// ---------------------------------------------------------------------------
// 一套最小启动装置：和 verify-wb-assets.mjs 同形，但只起一个上传路由。
// ---------------------------------------------------------------------------

const tmp = mkdtempSync(join(tmpdir(), 'dsh-upload-neg-'))
const SCRATCH = join(tmp, 'proj')
const { mkdirSync } = await import('node:fs')
mkdirSync(join(SCRATCH, 'assets'), { recursive: true })
writeFileSync(join(SCRATCH, 'package.json'), JSON.stringify({ name: 'NegScratch' }))
writeFileSync(join(SCRATCH, 'assets', 'hero.png'), Buffer.from('ORIGINAL'))

const results = []
function check(label, ok, detail) {
  results.push({ label, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

/**
 * 用一份被改坏的 `assets.js` 起一个独立进程，做一次写入，回传响应。
 *
 * 独立进程而不是当前进程里的 import：`assets.js` 已经被别的 import 缓存了，
 * 改文件再 import 拿到的还是旧的（ESM 没有 reload）。子进程 + 临时模块路径是
 * 唯一能保证「跑的是被改坏的那份」的办法。
 *
 * 副本必须落在 `lib/workbench/` **同一层**，不能放子目录、不能放系统临时目录：
 * 产物里有一句 `import { contentTypeFor } from '../preview/mime.js'`，只有和
 * `assets.js` 同层时 `../preview/mime.js` 才解析得到；放子目录会变成
 * `lib/workbench/preview/mime.js`，直接 ERR_MODULE_NOT_FOUND，用例根本没跑。
 * 用完立刻删，否则下一次构建会把它当成源码。
 */
async function runCase(mutatedSource, name, mode) {
  const moduleDir = mkdtempSync(join(root, 'lib', 'workbench', '.neg-'))
  const copyDir = join(root, 'lib', 'workbench')
  const tag = basename(moduleDir).replace('.neg-', '')
  const modulePath = join(copyDir, `.assets-neg-${tag}.mjs`)
  writeFileSync(modulePath, mutatedSource)
  const driver = join(copyDir, `.drive-neg-${tag}.mjs`)
  writeFileSync(driver, `
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { writeAsset } from './${basename(modulePath)}'

const [scratch, name, mode] = process.argv.slice(2)
const data = mode === 'oversized'
  ? Buffer.alloc(8 * 1024 * 1024 + 1024, 0x62)
  : Buffer.from('NEW BYTES')

let out
try {
  out = { ok: true, data: writeAsset({ projectRoot: scratch, path: 'assets', name, data }) }
} catch (error) {
  out = { ok: false, code: error.code ?? 'unknown', message: error.message }
}
let heroText = ''
try { heroText = readFileSync(join(scratch, 'assets', 'hero.png'), 'utf8') } catch {}
process.stdout.write(JSON.stringify({ out, files: readdirSync(join(scratch, 'assets')).sort(), heroText }))
`)
  const { spawnSync } = await import('node:child_process')
  const run = spawnSync(process.execPath, [driver, SCRATCH, name, mode], { encoding: 'utf8' })
  // 两份副本都在 lib/ 下，必须自己收：留着会让下一次构建把它们当成源码。
  rmSync(modulePath, { force: true })
  rmSync(driver, { force: true })
  rmSync(moduleDir, { recursive: true, force: true })
  if (run.status !== 0) throw new Error(`driver 退出 ${run.status}: ${run.stderr}`)
  return JSON.parse(run.stdout)
}

const ORIGINAL = readFileSync(ASSETS_JS, 'utf8')
let mutated = 0
for (const testCase of CASES) {
  if (!testCase.find.test(ORIGINAL)) {
    check(`负控「${testCase.name}」的正则能命中源码`, false, String(testCase.find))
    continue
  }
  mutated += 1
  const broken = ORIGINAL.replace(testCase.find, testCase.replace)
  if (broken === ORIGINAL) {
    check(`负控「${testCase.name}」真的改动了源码`, false, '替换后与原文相同')
    continue
  }

  // 每个用例跑在干净的副本上：上一个用例可能已经写进了文件。
  const caseDir = join(tmp, `case-${mutated}`)
  mkdirSync(join(caseDir, 'assets'), { recursive: true })
  writeFileSync(join(caseDir, 'package.json'), JSON.stringify({ name: 'NegScratch' }))
  writeFileSync(join(caseDir, 'assets', 'hero.png'), Buffer.from('ORIGINAL'))

  const probe = testCase.probe
  let result
  try {
    result = await runCase(
      broken,
      probe.name ?? probe.duplicate ?? 'x.png',
      probe.oversized === true ? 'oversized' : 'normal',
    )
  } catch (error) {
    check(`负控「${testCase.name}」能跑起来`, false, String(error?.message ?? error))
    continue
  }

  if (probe.duplicate !== undefined) {
    // 覆盖场景：拆掉 wx 之后，原文件必须被改写——这正是断言要抓的东西。
    const overwritten = result.heroText !== 'ORIGINAL'
    check(`负控「${testCase.name}」使原文件被覆盖`, overwritten, `hero.png = ${JSON.stringify(result.heroText)}`)
    continue
  }

  const gotCode = result.out.ok === false ? result.out.code : 'WROTE-A-FILE'
  check(`负控「${testCase.name}」使断言变红`, gotCode !== probe.expect,
    `拆掉后得到 ${gotCode}，断言期望 ${probe.expect}`)
  // 再确认「拆掉之后确实写进了文件」：如果连文件都没写，说明是别的地方先拒了，
  // 这条负控并没有证明它想证明的那段代码。
  if (probe.oversized !== true) {
    check(`负控「${testCase.name}」确实绕过了那道闸`, result.files.length > 1,
      result.files.join(', '))
  }
}

// 阳性对照：没被改坏的源码必须照常拒绝，否则上面的「变红」可能来自环境本身。
const control = await runCase(ORIGINAL, 'hero.png.meta', 'normal')
check('阳性对照：未改动时 .meta 仍被拒', control.out.ok === false && control.out.code === 'assets.invalid-name',
  JSON.stringify(control.out))

const failed = results.filter((entry) => !entry.ok)
console.log(`\n${results.length - failed.length}/${results.length} 条负控成立`)
rmSync(tmp, { recursive: true, force: true })
if (failed.length > 0) {
  for (const entry of failed) console.log(`  未成立: ${entry.label}`)
  process.exitCode = 1
}
