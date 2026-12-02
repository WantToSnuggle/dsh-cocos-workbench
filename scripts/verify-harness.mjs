/**
 * 验证脚本共享库（`scripts/shared/`）的自检。
 *
 * 这些库修的都是"脚本自己出毛病"的事：按路径子串强杀别人的 daemon、浏览器掉线后命令永远悬着、
 * 等不到调试地址时不杀已经起来的浏览器。它们被十几个脚本共用，出问题就是一片脚本一起出问题，
 * 所以单独有一份自检。
 *
 * 除了"超时路径会杀掉子进程"那一条（用一个假"浏览器"——当前的 node——起一个什么都不做的子进程），
 * 全部在内存里跑：不联网、不启动浏览器、不杀任何真实进程。
 *
 * 运行：npm run verify:harness
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cleanupDaemons, daemonsForProject as reexported } from './cleanup-daemons.mjs'
import { Cdp, redactSecrets } from './shared/cdp.mjs'
import { browserFamily, endpointMatchesFamily, launchBrowser } from './shared/browser.mjs'
import { daemonsForProject, daemonProjectOf, isAlive, splitCommandLine } from './shared/daemons.mjs'

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
}

// ---------------------------------------------------------------------------
// A. 命令行切分与项目路径
// ---------------------------------------------------------------------------

{
  // Node 在 Windows 上给带空格、以反斜杠结尾的参数加引号时，会把结尾的反斜杠写成两个
  // （下面这行 JS 字面量里的 `\\\\` 就是命令行里的两个反斜杠）。
  const line = 'node "C:\\Program Files\\nodejs\\node.exe" "C:\\cli\\dist\\cli.js" start-mcp-server -j "E:\\My Games\\HelloCocos\\\\" -p 9527'
  const args = splitCommandLine(line)
  check('带空格的参数被正确切开', args[1] === 'C:\\Program Files\\nodejs\\node.exe' && args[2] === 'C:\\cli\\dist\\cli.js', JSON.stringify(args.slice(0, 3)))
  check('以反斜杠结尾的加引号参数还原成一个反斜杠', args[5] === 'E:\\My Games\\HelloCocos\\', JSON.stringify(args[5]))
  check('不加引号的参数照原样', args[6] === '-p' && args[7] === '9527', JSON.stringify(args.slice(6)))
  check('引号外的空白只做分隔', splitCommandLine('  a   b\tc  ').join('|') === 'a|b|c', splitCommandLine('  a   b\tc  ').join('|'))
  check('2n+1 个反斜杠加引号是字面引号', splitCommandLine('a b\\"c')[1] === 'b"c', JSON.stringify(splitCommandLine('a b\\"c')))

  check('`-j` 形式取出项目路径', daemonProjectOf('node cli.js start-mcp-server -j D:\\Games\\A -p 1') === 'D:\\Games\\A')
  check('`--project=` 形式取出项目路径', daemonProjectOf('node cli.js start-mcp-server --project="D:\\Games\\A"') === 'D:\\Games\\A')
  check('`--project` 形式取出项目路径', daemonProjectOf('node cli.js --project D:\\Games\\A') === 'D:\\Games\\A')
  check('没有项目参数时是 undefined', daemonProjectOf('node cli.js start-mcp-server') === undefined)
  check('`--project=` 空值取出空串', daemonProjectOf('node cli.js --project=') === '')
}

// ---------------------------------------------------------------------------
// B. 按项目匹配 daemon：兄弟目录、空路径
// ---------------------------------------------------------------------------

const PROJECT = 'E:\\work\\HelloCocos'
const ROWS = [
  { pid: 101, ppid: 1, command: 'node cli.js start-mcp-server -j E:\\work\\HelloCocos -p 9527' },
  // 同前缀的兄弟项目：另一个会话的 daemon，不是我们的。
  { pid: 102, ppid: 1, command: 'node cli.js start-mcp-server -j "E:\\work\\HelloCocos2" -p 9528' },
  // 同一个项目的另一种写法：正斜杠、尾斜杠、大小写都不同。
  { pid: 103, ppid: 1, command: 'node cli.js start-mcp-server -j e:/WORK/hellococos/ -p 9529' },
  { pid: 104, ppid: 1, command: 'node cli.js start-mcp-server -j D:\\Other\\HelloCocos -p 9530' },
  { pid: 105, ppid: 1, command: 'node cli.js start-mcp-server' },
  { pid: 106, ppid: 1, command: 'node cli.js start-mcp-server --project= -p 9531' },
]
const pidsOf = (rows) => rows.map((row) => row.pid).sort((a, b) => a - b).join(',')

{
  const mine = daemonsForProject(PROJECT, ROWS)
  check('匹配到本项目路径的 daemon（分隔符、尾斜杠、大小写不敏感）', pidsOf(mine) === '101,103', pidsOf(mine))
  check('同前缀的兄弟项目不算命中', !mine.some((row) => row.pid === 102), pidsOf(mine))
  check('别处同名的项目不算命中', !mine.some((row) => row.pid === 104), pidsOf(mine))
  check('空路径什么都不匹配，而不是匹配一切', daemonsForProject('', ROWS).length === 0 && daemonsForProject('   ', ROWS).length === 0)
  check('undefined 路径什么都不匹配', daemonsForProject(undefined, ROWS).length === 0)
  check('命令行里项目为空的 daemon 不属于任何项目', daemonsForProject('E:\\work', ROWS).length === 0 && pidsOf(daemonsForProject('', ROWS)) === '')

  // cleanup-daemons.mjs 对外导出的必须是同一个匹配器，不能再留一份子串匹配的副本。
  check('cleanup-daemons 导出的 daemonsForProject 就是共享库那一份', reexported === daemonsForProject)
  check(
    '经 cleanup-daemons 匹配时同样不碰兄弟项目的 daemon',
    pidsOf(reexported(PROJECT, ROWS)) === '101,103',
    pidsOf(reexported(PROJECT, ROWS)),
  )
  // 注入一份进程列表：这条用例只看匹配，不去列进程，更不会真的去杀任何一个 pid。
  const nothing = cleanupDaemons({ projectPath: '', rows: ROWS })
  check('cleanupDaemons 对空项目路径什么都不做', nothing.killed.length === 0 && nothing.failed.length === 0 && nothing.remaining === 0, JSON.stringify(nothing))
}

// ---------------------------------------------------------------------------
// C. 进程存在性
// ---------------------------------------------------------------------------

{
  check('当前进程是活的', isAlive(process.pid) === true)
  check('0 与负数不是进程', isAlive(0) === false && isAlive(-1) === false)
  check('不存在的 pid 不算活', isAlive(2147483000) === false)
}

// ---------------------------------------------------------------------------
// D. CDP 客户端：掉线后的命令要结束，而不是永远悬着
// ---------------------------------------------------------------------------

class FakeSocket {
  constructor() {
    this.handlers = new Map()
    this.sent = []
  }

  addEventListener(type, listener) {
    const list = this.handlers.get(type) ?? []
    list.push(listener)
    this.handlers.set(type, list)
  }

  emit(type, event = {}) {
    for (const listener of this.handlers.get(type) ?? []) listener(event)
  }

  send(frame) {
    this.sent.push(frame)
  }

  close() {}
}

{
  const socket = new FakeSocket()
  const cdp = new Cdp(socket)
  const replied = cdp.send('X.show', { a: 1 })
  const frame = JSON.parse(socket.sent[0])
  socket.emit('message', { data: JSON.stringify({ id: frame.id, result: { ok: 1 } }) })
  check('有回话的命令正常完成', (await replied).ok === 1)

  const hanging = cdp.send('X.never')
  const observed = hanging.then(() => 'resolved', (error) => error.message)
  socket.emit('close')
  const message = await observed
  check('socket 关闭时，没回话的命令立即以错误结束', /closed before "X.never"/.test(message), message)
  check('命令结束后没有残留的 pending', cdp.pendingCount === 0, String(cdp.pendingCount))
  const after = await cdp.send('X.late').then(() => 'resolved', (error) => error.message)
  check('socket 关闭之后发的命令直接拒绝', /was not sent/.test(after), after)

  const errored = new FakeSocket()
  const cdp2 = new Cdp(errored)
  const rejected = cdp2.send('X.bad').then(() => 'resolved', (error) => error.message)
  const sent = JSON.parse(errored.sent[0])
  errored.emit('message', { data: JSON.stringify({ id: sent.id, error: { message: 'no such method' } }) })
  check('协议层错误原样抛给调用方', (await rejected) === 'no such method')

  const slow = new Cdp(new FakeSocket(), { commandTimeoutMs: 30 })
  const timedOut = await slow.send('X.slow').then(() => 'resolved', (error) => error.message)
  check('命令有超时，不会无限等', /timed out after 30ms/.test(timedOut), timedOut)
}

{
  // 不带 id 的消息是事件（控制台输出、页面异常、日志）。验收脚本的渲染探针靠它们判断页面是否真的跑起来了。
  const socket = new FakeSocket()
  const cdp = new Cdp(socket)
  const seen = []
  const stop = cdp.on('Runtime.consoleAPICalled', (params) => seen.push(`first:${params.type}`))
  cdp.on('Runtime.consoleAPICalled', (params) => seen.push(`second:${params.type}`))
  cdp.on('Log.entryAdded', (params) => seen.push(`log:${params.entry.level}`))
  socket.emit('message', { data: JSON.stringify({ method: 'Runtime.consoleAPICalled', params: { type: 'warning' } }) })
  socket.emit('message', { data: JSON.stringify({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: {} } }) })
  socket.emit('message', { data: JSON.stringify({ method: 'Log.entryAdded', params: { entry: { level: 'error' } } }) })
  socket.emit('message', { data: 'not json' })
  check('事件按方法名送到监听器，并带上 params', seen.join('|') === 'first:warning|second:warning|log:error', seen.join('|'))
  check('没人监听的方法被忽略，不抛错', seen.length === 3, String(seen.length))
  stop()
  socket.emit('message', { data: JSON.stringify({ method: 'Runtime.consoleAPICalled', params: { type: 'log' } }) })
  check('on() 返回的函数能取消订阅', seen.join('|') === 'first:warning|second:warning|log:error|second:log', seen.join('|'))
  const replied = cdp.send('X.after-events')
  socket.emit('message', { data: JSON.stringify({ id: JSON.parse(socket.sent[0]).id, result: { ok: 2 } }) })
  check('事件与应答混在一起时，命令仍然正常完成', (await replied).ok === 2)
}

{
  check('地址里的 token 被抹掉', redactSecrets('http://127.0.0.1:5350/?token=abc123#top') === 'http://127.0.0.1:5350/?token=***#top')
  check('设备页的 k 被抹掉，其余查询参数保留', redactSecrets('http://192.168.1.2:4000/__device/?k=deadbeef&next=1') === 'http://192.168.1.2:4000/__device/?k=***&next=1')
  check('不带令牌的文本原样返回', redactSecrets('nothing secret here') === 'nothing secret here')
}

// ---------------------------------------------------------------------------
// E. 浏览器：端点身份、失败路径
// ---------------------------------------------------------------------------

{
  check('按路径认出 Edge 与 Chrome', browserFamily('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe') === 'edge'
    && browserFamily('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe') === 'chrome'
    && browserFamily('C:\\nodejs\\node.exe') === null)
  check('Edge 的 /json/version 应答属于 Edge', endpointMatchesFamily({ Browser: 'Edg/131.0.2903.86' }, 'edge') === true)
  check('Chrome 的应答不冒充 Edge', endpointMatchesFamily({ Browser: 'Chrome/131.0.6778.86' }, 'edge') === false)
  check('node.js 的 DevTools 端点不属于任何浏览器', endpointMatchesFamily({ Browser: 'node.js/24.0' }, 'edge') === false
    && endpointMatchesFamily({ Browser: 'node.js/24.0' }, null) === false)
  check('不指定家族时，浏览器应答可以通过', endpointMatchesFamily({ Browser: 'Edg/131.0.0.0' }, null) === true)
}

{
  // 可执行文件不存在：spawn 失败必须变成一次拒绝，而不是未处理的 error 事件把进程带崩。
  const missing = await launchBrowser(join(tmpdir(), 'no-such-browser.exe'), join(tmpdir(), 'profile')).then(() => 'resolved', (error) => error.message)
  check('启动不存在的可执行文件时以错误结束', /could not start the browser/.test(missing), missing.slice(0, 160))
}

{
  // 用当前的 node 冒充"一直起不来"的浏览器：它永远报不出 DevTools 地址。
  // 超时路径必须杀掉它——否则就是又一个留在机器上的无头浏览器。
  const profile = mkdtempSync(join(tmpdir(), 'verify-harness-profile-'))
  try {
    const started = Date.now()
    const outcome = await launchBrowser(process.execPath, profile, {
      timeoutMs: 1200,
      args: ['-e', 'setTimeout(() => {}, 600000)'],
    }).then(() => ({ ok: true }), (error) => ({ ok: false, message: error.message, pid: error.pid }))
    check('等不到 DevTools 地址时以错误结束', outcome.ok === false && /no DevTools endpoint within 1200ms/.test(outcome.message), outcome.message?.slice(0, 160))
    await new Promise((done) => setTimeout(done, 1500))
    check('超时的子进程树被杀掉', outcome.pid !== undefined && isAlive(outcome.pid) === false, `pid=${String(outcome.pid)}`)
    check('没有为了一次失败白等很久', Date.now() - started < 8000, `${Date.now() - started}ms`)
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------

const failed = checks.filter((entry) => !entry.ok)
console.log('')
console.log(`${checks.length - failed.length}/${checks.length} checks passed`)
if (failed.length > 0) {
  console.log('')
  for (const entry of failed) console.log(`FAILED: ${entry.label}${entry.detail ? ` — ${entry.detail}` : ''}`)
  process.exitCode = 1
}
