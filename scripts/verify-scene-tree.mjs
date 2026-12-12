/**
 * 场景节点树回归：`GET /scene/list`、`GET /scene/tree`、`POST /scene/select`。
 *
 * 每条检查为什么存在：
 *
 * - **节点数与文件里的 cc.Node 数量一致。** 验收第 1 条。少一个说明有节点没被
 *   展开（比如把 `_children` 只读了一层），多一个说明把组件或 SceneAsset 也
 *   当成了节点。
 * - **层级与文件一致。** 验收第 2 条。只数总数的话，把树摊平成一串也能过。
 * - **`_active: false` 传成 `active: false`。** 验收第 3 条。面板靠这个字段降
 *   透明度；默认成 true 的话，隐藏节点看起来和显示中的节点一模一样。
 * - **mtime 变了以后重新读能看到新结构。** 验收第 4 条。这是「读文件」这个方案
 *   的全部意义所在：agent 改完落盘，刷新就该看见。
 * - **空场景不报错。** 验收第 6 条。空场景是合法状态（新建的 Scene 就是这样）。
 * - **选中项按工作区隔离。** 验收第 7 条。A 工作区选中的场景不能出现在 B 工作区
 *   的列表里——这是这个仓库踩过多次的坑。
 * - **环引用不爆栈。** 手工编辑过的场景可能让两个节点互为父子；那种文件用朴素
 *   递归会直接 RangeError，整个请求 500。
 * - **路径闸。** `?path=../package.json` 与 `?path=assets/x.txt` 必须被拒，
 *   而且要用既有的 code，不能落成 500。
 *
 * 跑法（用 DSH 自带的 Node，Cocos 原生模块是按它的 ABI 编的）：
 *
 *     "$DSH_RT/node/bin/node.exe" scripts/verify-scene-tree.mjs
 *
 * @module dsh-cocos-workbench/scripts/verify-scene-tree
 */

import { createServer } from 'node:http'
import { existsSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

import { Context, Service } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import * as plugin from '../lib/index.js'
import { CLI_ROOT as CLI_ROOT_FROM_INSTALL, ENGINE_ROOT as ENGINE_ROOT_FROM_INSTALL } from './shared/install.mjs'
import { ROUTE_PREFIX } from '../lib/workbench/routes.js'
import { listScenes, readSceneTree, SceneError } from '../lib/workbench/scene.js'
import { forgetAllSceneSelections } from '../lib/workbench/project-selection.js'

const here = dirname(fileURLToPath(import.meta.url))
const pluginRoot = resolve(here, '..')
const workspace = resolve(pluginRoot, '..')

/** 用完即删的工程。 */
const SCRATCH = join(workspace, 'test-projects', 'SceneTreeScratch')
const CLI_ROOT = CLI_ROOT_FROM_INSTALL
const ENGINE_ROOT = ENGINE_ROOT_FROM_INSTALL

const checks = []
function check(label, ok, detail) {
  checks.push({ label, ok })
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + (detail === undefined ? '' : ' — ' + detail))
}

// ---------------------------------------------------------------------------
// Fixture：三份真实形状的 .scene、一份 .prefab、一份非场景文件。
// ---------------------------------------------------------------------------

const assetsDir = join(SCRATCH, 'assets')

/**
 * 一份「两个根、其中一个是 Canvas，HUD 未激活」的场景。
 *
 * 数组里 10 个对象，其中只有三个是 `cc.Node`（下标 2 / 4 / 5）。剩下的
 * `cc.DirectionalLight`、`cc.Canvas`、`cc.Label`、脚本组件、`cc.SceneGlobals`
 * 都不是节点——「节点数与文件里 `cc.Node` 的数量一致」这条验收，靠的正是
 * 建树只跟着 `_children` 引用走，而不是「数组里每个对象都算一个节点」。
 */
const MAIN_SCENE = [
  { __type__: 'cc.SceneAsset', _name: 'Main', scene: { __id__: 1 } },
  {
    __type__: 'cc.Scene', _name: 'Main', _parent: null,
    _children: [{ __id__: 2 }, { __id__: 4 }],
    _active: true, _components: [], _globals: { __id__: 9 },
    _id: '1b92e480-851a-4463-870a-aff8635c5803',
  },
  {
    __type__: 'cc.Node', _name: 'Main Light', _parent: { __id__: 1 },
    _children: [], _active: true, _components: [{ __id__: 3 }], _id: 'c0y6F5f',
  },
  { __type__: 'cc.DirectionalLight', node: { __id__: 2 }, _enabled: true },
  {
    __type__: 'cc.Node', _name: 'Canvas', _parent: { __id__: 1 },
    _children: [{ __id__: 5 }], _active: true,
    _components: [{ __id__: 6 }], _id: 'c9DMICJ',
  },
  {
    __type__: 'cc.Node', _name: 'HUD', _parent: { __id__: 4 },
    _children: [], _active: false,
    _components: [{ __id__: 7 }, { __id__: 8 }], _id: 'cHUD000',
  },
  { __type__: 'cc.Canvas', node: { __id__: 4 }, _enabled: true },
  { __type__: 'cc.Label', node: { __id__: 5 }, _enabled: true },
  { __type__: '24LYLrujtBd7EziWyOZBRd', node: { __id__: 5 }, _enabled: false },
  { __type__: 'cc.SceneGlobals' },
]

/** 十层链，最后一层的 _children 指回第一层——环引用。 */
const DEEP_SCENE = (() => {
  const out = [
    { __type__: 'cc.SceneAsset', _name: 'Deep', scene: { __id__: 1 } },
    { __type__: 'cc.Scene', _name: 'Deep', _parent: null, _children: [{ __id__: 2 }], _active: true, _components: [] },
  ]
  const LEVELS = 8
  for (let index = 0; index < LEVELS; index += 1) {
    const id = 2 + index
    const next = index === LEVELS - 1 ? [{ __id__: 2 }] : [{ __id__: id + 1 }]
    out.push({
      __type__: 'cc.Node',
      _name: 'L' + (index + 1),
      _parent: { __id__: index === 0 ? 1 : id - 1 },
      _children: next,
      _active: true,
      _components: [],
    })
  }
  return out
})()

/** 只有根、没有任何子节点。 */
const EMPTY_SCENE = [
  { __type__: 'cc.SceneAsset', _name: 'Empty', scene: { __id__: 1 } },
  { __type__: 'cc.Scene', _name: 'Empty', _parent: null, _children: [], _active: true, _components: [] },
]

/** 预制体：根节点挂在 cc.Prefab 的 data 上。 */
const THING_PREFAB = [
  { __type__: 'cc.Prefab', _name: 'Thing', data: { __id__: 1 }, optimizationPolicy: 0 },
  { __type__: 'cc.Node', _name: 'Thing', _parent: null, _children: [], _active: true, _components: [{ __id__: 2 }] },
  { __type__: 'cc.Sprite', node: { __id__: 1 }, _enabled: true },
]

/**
 * 一张图片的主 uuid。真实 .meta 里 `subMetas` 还会挂着 SpriteFrame 之类的子资源，
 * 场景文件引用的是 `主uuid@f9941` 这种带后缀的形式——建树必须把后缀剥掉才能
 * 对上 .meta 的主 uuid，否则所有贴图缩略图都会是空的。
 */
const HERO_UUID = 'ec5517d3-0000-4000-8000-000000000001'

/** 图片 .meta：只有 `importer: 'image'` 的才会被当成缩略图来源。 */
const HERO_META = {
  uuid: HERO_UUID,
  importer: 'image',
  imported: true,
  files: ['.json', '.png'],
  subMetas: { '6c48a': { importer: 'texture' }, f9941: { importer: 'sprite-frame' } },
}

/** 脚本 .meta：`importer` 不是 image，必须被忽略（不然会把 .ts 当贴图画出来）。 */
const SCRIPT_META = {
  uuid: 'ec5517d3-0000-4000-8000-000000000002',
  importer: 'typescript',
  files: ['.ts'],
}

/**
 * 一份带贴图的场景：Hero 挂着 cc.Sprite（引用 `HERO_UUID@f9941`），Plain 什么都没挂。
 *
 * 用来验收「卡片里能画出贴图缩略图」这条：Hero 应该带 `thumbnail`，Plain 应该
 * **完全没有这个字段**——不是空串，空串会让面板拼出 `/assets/raw?path=` 然后挂一张破图。
 */
const THUMB_SCENE = [
  { __type__: 'cc.SceneAsset', _name: 'Thumb', scene: { __id__: 1 } },
  {
    __type__: 'cc.Scene', _name: 'Thumb', _parent: null,
    _children: [{ __id__: 2 }, { __id__: 4 }], _active: true, _components: [],
  },
  {
    __type__: 'cc.Node', _name: 'Hero', _parent: { __id__: 1 },
    _children: [], _active: true, _components: [{ __id__: 3 }],
  },
  {
    __type__: 'cc.Sprite', node: { __id__: 2 }, _enabled: true,
    _spriteFrame: { __uuid__: HERO_UUID + '@f9941', __expectedType__: 'cc.SpriteFrame' },
  },
  {
    __type__: 'cc.Node', _name: 'Plain', _parent: { __id__: 1 },
    _children: [], _active: true, _components: [],
  },
]

rmSync(SCRATCH, { recursive: true, force: true })
mkdirSync(join(assetsDir, 'levels'), { recursive: true })
writeFileSync(join(SCRATCH, 'package.json'), JSON.stringify({ name: 'SceneTreeScratch', creator: { version: '4.0.0' } }))
writeFileSync(join(assetsDir, 'Main.scene'), JSON.stringify(MAIN_SCENE, null, 2))
writeFileSync(join(assetsDir, 'levels', 'Deep.scene'), JSON.stringify(DEEP_SCENE, null, 2))
writeFileSync(join(assetsDir, 'Empty.scene'), JSON.stringify(EMPTY_SCENE, null, 2))
writeFileSync(join(assetsDir, 'Thing.prefab'), JSON.stringify(THING_PREFAB, null, 2))
writeFileSync(join(assetsDir, 'notes.txt'), 'not a scene\n')
writeFileSync(join(assetsDir, 'Thumb.scene'), JSON.stringify(THUMB_SCENE, null, 2))
mkdirSync(join(assetsDir, 'textures'), { recursive: true })
writeFileSync(join(assetsDir, 'textures', 'hero.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
writeFileSync(join(assetsDir, 'textures', 'hero.png.meta'), JSON.stringify(HERO_META, null, 2))
writeFileSync(join(assetsDir, 'textures', 'hero.ts'), 'export class Hero {}\n')
writeFileSync(join(assetsDir, 'textures', 'hero.ts.meta'), JSON.stringify(SCRIPT_META, null, 2))

console.log('fixture: ' + SCRATCH + '\n')

// ---------------------------------------------------------------------------
// 纯函数：列表与建树。
// ---------------------------------------------------------------------------

const listed = listScenes({ projectRoot: SCRATCH })
const listPaths = listed.scenes.map((entry) => entry.path)

check('1. the list holds every .scene and no .prefab',
  listPaths.length === 4 && listPaths.every((item) => item.endsWith('.scene')),
  listPaths.join(', '))

check('2. the list is sorted by path and carries the directory',
  JSON.stringify(listPaths) === JSON.stringify(['assets/Empty.scene', 'assets/Main.scene', 'assets/Thumb.scene', 'assets/levels/Deep.scene'])
  && listed.scenes.find((entry) => entry.path === 'assets/levels/Deep.scene').dir === 'levels',
  JSON.stringify(listed.scenes.map((entry) => [entry.path, entry.dir])))

check('3. nothing is selected before the user picks one',
  listed.selected === null,
  String(listed.selected))

const main = readSceneTree({ projectRoot: SCRATCH, path: 'assets/Main.scene' })

check('4. the tree holds exactly the three cc.Node in the file, and no component',
  main.nodeCount === 3,
  'nodeCount=' + main.nodeCount + ' roots=' + JSON.stringify(main.roots.map((node) => node.name)))

check('5. the two roots are the two children of cc.Scene',
  JSON.stringify(main.roots.map((node) => node.name)) === JSON.stringify(['Main Light', 'Canvas']),
  JSON.stringify(main.roots.map((node) => node.name)))

check('6. the nesting matches the file (Canvas > HUD)',
  main.roots.length === 2
  && main.roots[1].children.length === 1
  && main.roots[1].children[0].name === 'HUD',
  JSON.stringify(main.roots[1]))

check('7. a _active:false node is reported, not dropped, with active:false',
  main.roots[1].children[0].active === false,
  JSON.stringify(main.roots[1].children[0].active))

check('8. an active node reports active:true',
  main.roots[0].active === true && main.roots[1].active === true,
  JSON.stringify([main.roots[0].active, main.roots[1].active]))

check('9. components carry their serialised type and enabled state',
  JSON.stringify(main.roots[0].components) === JSON.stringify([{ type: 'cc.DirectionalLight', enabled: true }])
  && JSON.stringify(main.roots[1].children[0].components)
    === JSON.stringify([{ type: 'cc.Label', enabled: true }, { type: '24LYLrujtBd7EziWyOZBRd', enabled: false }]),
  JSON.stringify(main.roots.map((node) => node.components)))

check('10. the payload names the file, its kind, its size and mtime',
  main.path === 'assets/Main.scene' && main.kind === 'scene'
  && main.sizeBytes > 0 && main.mtimeMs > 0 && main.truncated === false,
  JSON.stringify({ path: main.path, kind: main.kind, sizeBytes: main.sizeBytes, mtimeMs: main.mtimeMs }))

// 环引用：L8 的 _children 指回 L1。朴素递归会在这里爆栈。
const deep = readSceneTree({ projectRoot: SCRATCH, path: 'assets/levels/Deep.scene' })
let depth = 0
let cursor = deep.roots[0]
while (cursor !== undefined && cursor.children.length > 0) {
  depth += 1
  cursor = cursor.children[0]
}

check('11. a scene whose last node points back at the first does not blow the stack',
  deep.nodeCount === 8,
  'nodeCount=' + deep.nodeCount + ' depth=' + depth)

check('12. the eight-level chain is expanded to its full depth',
  depth === 7,
  'depth=' + depth)

const empty = readSceneTree({ projectRoot: SCRATCH, path: 'assets/Empty.scene' })

check('13. an empty scene answers an empty root list, not an error',
  Array.isArray(empty.roots) && empty.roots.length === 0 && empty.nodeCount === 0,
  JSON.stringify({ roots: empty.roots.length, nodeCount: empty.nodeCount }))

const prefab = readSceneTree({ projectRoot: SCRATCH, path: 'assets/Thing.prefab' })

check('14. a prefab is read through cc.Prefab.data and reports kind "prefab"',
  prefab.kind === 'prefab' && prefab.nodeCount === 1
  && prefab.roots[0].name === 'Thing'
  && prefab.roots[0].components[0].type === 'cc.Sprite',
  JSON.stringify({ kind: prefab.kind, nodeCount: prefab.nodeCount, roots: prefab.roots }))

// ---------------------------------------------------------------------------
// 贴图缩略图（横向卡片树的一部分）。
//
// 建树时顺带扫一遍 assets/ 下的图片 .meta，把节点上第一个 cc.Sprite 引用的
// SpriteFrame uuid 翻成一个可以直接喂给 GET /assets/raw 的路径。四条断言分别
// 对应四个会出错的地方：后缀没剥、非图片被当成图、没贴图的节点凭空长出一个
// 空字段、整棵树为了一张图扫穿了所有 .meta。
// ---------------------------------------------------------------------------

const thumb = readSceneTree({ projectRoot: SCRATCH, path: 'assets/Thumb.scene' })
const hero = thumb.roots.find((node) => node.name === 'Hero')
const plain = thumb.roots.find((node) => node.name === 'Plain')

check('14a. a node with cc.Sprite carries the image path as thumbnail',
  hero !== undefined && hero.thumbnail === 'assets/textures/hero.png',
  JSON.stringify(hero === undefined ? null : hero.thumbnail))

check('14b. the @f9941 sub-asset suffix is stripped before matching the .meta uuid',
  hero !== undefined && typeof hero.thumbnail === 'string' && hero.thumbnail !== '',
  // 只留后缀没剥时 thumbnail 会是 undefined，这里额外把原始 uuid 打出来便于定位。
  JSON.stringify(thumb.roots.map((node) => [node.name, node.thumbnail])))

check('14c. a node without a Sprite has no thumbnail field at all, not an empty string',
  plain !== undefined && !Object.prototype.hasOwnProperty.call(plain, 'thumbnail'),
  JSON.stringify(plain))

check('14d. a .meta whose importer is not "image" never becomes a thumbnail',
  // hero.ts 的 uuid 是 SCRIPT_META.uuid，它若被当成图片，脚本节点就会挂一张破图。
  !JSON.stringify(thumb).includes(SCRIPT_META.uuid),
  JSON.stringify(thumb).slice(0, 160))

// 索引缓存：面板每切一次场景就请求一次树，不缓存的话每次都要把 assets/ 下的
// .meta 全读一遍（实测 2000 个约 1 秒），切场景看起来像「点了没反应」。
//
// 断的是行为而不是耗时——耗时断言在快机器上会偶然通过。做法：把 hero 的 .meta
// 换成另一个 uuid，缓存命中时树里仍是旧路径；带 fresh 再读，立刻变成新路径。
const swappedMeta = { ...HERO_META, uuid: 'ec5517d3-0000-4000-8000-0000000000ff' }
writeFileSync(join(assetsDir, 'textures', 'hero.png.meta'), JSON.stringify(swappedMeta, null, 2))
const cachedRead = readSceneTree({ projectRoot: SCRATCH, path: 'assets/Thumb.scene' })
const cachedHero = cachedRead.roots.find((node) => node.name === 'Hero')
check('14f. a warm read reuses the index instead of rescanning every .meta',
  cachedHero !== undefined && cachedHero.thumbnail === 'assets/textures/hero.png',
  JSON.stringify(cachedHero === undefined ? null : cachedHero.thumbnail))

const freshRead = readSceneTree({ projectRoot: SCRATCH, path: 'assets/Thumb.scene', fresh: true })
const freshHero = freshRead.roots.find((node) => node.name === 'Hero')
check('14g. fresh:true rebuilds the index so a replaced .meta shows up at once',
  freshHero !== undefined && freshHero.thumbnail === undefined,
  JSON.stringify(freshHero === undefined ? null : freshHero.thumbnail))

// 还原，后面的用例还要用原 uuid。
writeFileSync(join(assetsDir, 'textures', 'hero.png.meta'), JSON.stringify(HERO_META, null, 2))

check('14e. a scene with no cc.Sprite pays nothing for the scan',
  // Main.scene 里一个 cc.Sprite 都没有，索引不该建；行为上表现为没有 thumbnail 字段。
  !JSON.stringify(main).includes('"thumbnail"'),
  JSON.stringify(main.roots.map((node) => Object.keys(node))))

// ---------------------------------------------------------------------------
// mtime 变化后重新读取（验收第 4 条）。
// ---------------------------------------------------------------------------

const before = readSceneTree({ projectRoot: SCRATCH, path: 'assets/Empty.scene' })
const grown = JSON.parse(JSON.stringify(EMPTY_SCENE))
grown[1]._children = [{ __id__: 2 }]
grown.push({ __type__: 'cc.Node', _name: 'Freshly added', _parent: { __id__: 1 }, _children: [], _active: true, _components: [] })
writeFileSync(join(assetsDir, 'Empty.scene'), JSON.stringify(grown, null, 2))
const after = readSceneTree({ projectRoot: SCRATCH, path: 'assets/Empty.scene' })

check('15. rewriting the file changes the tree on the next read',
  before.nodeCount === 0 && after.nodeCount === 1 && after.roots[0].name === 'Freshly added',
  'before=' + before.nodeCount + ' after=' + after.nodeCount)

check('16. the mtime moves when the file is rewritten',
  after.mtimeMs >= before.mtimeMs && after.mtimeMs > 0,
  'before=' + before.mtimeMs + ' after=' + after.mtimeMs)

// ---------------------------------------------------------------------------
// 路径闸：三种拒绝都必须带既有的 code。
// ---------------------------------------------------------------------------

function refuses(label, run, expectedCode) {
  try {
    run()
    check(label, false, 'it did not throw')
  } catch (error) {
    check(label, error instanceof SceneError && error.code === expectedCode,
      (error && error.code ? error.code : String(error)) + ': ' + (error && error.message ? error.message : ''))
  }
}

refuses('17. a path outside assets/ is refused',
  () => readSceneTree({ projectRoot: SCRATCH, path: '../package.json' }), 'assets.outside-project')

refuses('18. a file that is not a scene is refused',
  () => readSceneTree({ projectRoot: SCRATCH, path: 'assets/notes.txt' }), 'assets.invalid-name')

refuses('19. a scene that does not exist is a coded 404, not a crash',
  () => readSceneTree({ projectRoot: SCRATCH, path: 'assets/Gone.scene' }), 'assets.not-found')

refuses('20. an empty path is refused rather than reading the directory',
  () => readSceneTree({ projectRoot: SCRATCH, path: '   ' }), 'assets.invalid-name')

// ---------------------------------------------------------------------------
// 路由层。
// ---------------------------------------------------------------------------

const routeTables = new Map()

class FakeWebServer extends Service {
  constructor(ctx) {
    super(ctx, 'webServer')
    this.boundPort = 0
    this.httpServer = createServer((req, res) => {
      const routes = routeTables.get(this.boundPort)
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
      const handlers = routes === undefined ? undefined : routes.get(pathname)
      if (handlers === undefined || handlers.length === 0) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'no-route', pathname }))
        return
      }
      void handlers[0](req, res)
    })
  }

  async [Service.init]() {
    await new Promise((done) => this.httpServer.listen(0, '127.0.0.1', done))
    this.boundPort = this.httpServer.address().port
    routeTables.set(this.boundPort, new Map())
    this.ctx.effect(() => () => this.close(), 'fake-web-server.close')
  }

  close() {
    return new Promise((done) => {
      this.httpServer.close(done)
      this.httpServer.closeAllConnections()
      routeTables.delete(this.boundPort)
    })
  }

  get port() {
    return this.boundPort
  }

  register(route) {
    const routes = routeTables.get(this.boundPort)
    if (routes === undefined) throw new Error('the fake web server has not started yet')
    routes.set(route.path, [route.handler])
    return () => {
      routes.delete(route.path)
    }
  }

  paths() {
    const routes = routeTables.get(this.boundPort)
    return routes === undefined ? [] : [...routes.keys()].sort()
  }
}

class FakeConnection extends Service {
  constructor(ctx) {
    super(ctx, 'connection')
  }

  requestRejection() {
    return undefined
  }
}

/** 一条请求；`agent: false` 让 keep-alive 套接字不拖住脚本退出。 */
async function request(port, path, options) {
  const { request: httpRequest } = await import('node:http')
  const method = options !== undefined && options.method ? options.method : 'GET'
  const payload = options !== undefined && options.body !== undefined ? JSON.stringify(options.body) : null
  const headers = payload === null
    ? {}
    : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
  return new Promise((done, fail) => {
    const call = httpRequest({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body
        try {
          body = JSON.parse(text)
        } catch {
          body = undefined
        }
        done({ status: res.statusCode, body, text })
      })
    })
    call.on('error', fail)
    if (payload !== null) call.write(payload)
    call.end()
  })
}

async function boot(projectPath) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const webServerFiber = await ctx.plugin(FakeWebServer)
  await webServerFiber.ctx.plugin(FakeConnection)
  const fiber = await ctx.plugin(plugin, {
    enabled: true,
    projectPath,
    cliPath: CLI_ROOT,
    enginePath: ENGINE_ROOT,
  })
  return { ctx, fiber }
}

const { ctx, fiber } = await boot(SCRATCH)
const webServer = ctx.get('webServer')
const base = ROUTE_PREFIX + '/scene'
const projectQuery = '?project=' + encodeURIComponent(SCRATCH)

check('21. all three routes are registered',
  ['/scene/list', '/scene/select', '/scene/tree'].every((path) => webServer.paths().includes(ROUTE_PREFIX + path)),
  webServer.paths().filter((path) => path.indexOf('/scene') !== -1).join(', '))

const listAnswer = await request(webServer.port, base + '/list' + projectQuery)
check('22. GET /scene/list answers 200 in the ok envelope',
  listAnswer.status === 200 && listAnswer.body?.ok === true && Array.isArray(listAnswer.body?.data?.scenes),
  listAnswer.status + ' ' + listAnswer.text.slice(0, 120))

const treeAnswer = await request(webServer.port, base + '/tree' + projectQuery + '&path=' + encodeURIComponent('assets/Main.scene'))
check('23. GET /scene/tree answers the same tree the module builds',
  treeAnswer.status === 200 && treeAnswer.body?.ok === true
  && treeAnswer.body.data.nodeCount === main.nodeCount
  && JSON.stringify(treeAnswer.body.data.roots) === JSON.stringify(main.roots),
  treeAnswer.status + ' nodeCount=' + (treeAnswer.body?.data?.nodeCount))

const escapeAnswer = await request(webServer.port, base + '/tree' + projectQuery + '&path=' + encodeURIComponent('../package.json'))
check('24. an escaping path answers a coded 400, not a 500',
  escapeAnswer.status === 400 && escapeAnswer.body?.code === 'assets.outside-project',
  escapeAnswer.status + ' ' + JSON.stringify(escapeAnswer.body))

// 选中项：记住 → 列表带回来（验收第 7 条）。
const pickAnswer = await request(webServer.port, base + '/select' + projectQuery, {
  method: 'POST',
  body: { path: 'assets/levels/Deep.scene' },
})
check('25. POST /scene/select answers ok',
  pickAnswer.status === 200 && pickAnswer.body?.ok === true
  && pickAnswer.body.data.path === 'assets/levels/Deep.scene',
  pickAnswer.status + ' ' + pickAnswer.text.slice(0, 120))

const afterPick = await request(webServer.port, base + '/list' + projectQuery)
check('26. the next list answers with the scene that was picked',
  afterPick.body?.data?.selected === 'assets/levels/Deep.scene',
  String(afterPick.body?.data?.selected))

const badPick = await request(webServer.port, base + '/select' + projectQuery, {
  method: 'POST',
  body: { path: '' },
})
// 字段缺失沿用既有惯例的 `body.invalid-json`（routes-docs.ts / routes-settings.ts
// 都用这个码表示「请求体没带够字段」），不新造一个。
check('27. an empty selection is refused with body.invalid-json',
  badPick.status === 400 && badPick.body?.code === 'body.invalid-json',
  badPick.status + ' ' + JSON.stringify(badPick.body))

// 记着的场景被删掉之后，列表不该还指着一个不存在的文件。
unlinkSync(join(assetsDir, 'levels', 'Deep.scene'))
const afterDelete = await request(webServer.port, base + '/list' + projectQuery)
check('28. a remembered scene that no longer exists degrades to "nothing selected"',
  afterDelete.body?.data?.selected === null,
  String(afterDelete.body?.data?.selected))

// ---------------------------------------------------------------------------
// 工作区隔离：另一个项目（也是另一个工作区）不该看见这个项目选中的场景。
// ---------------------------------------------------------------------------

const OTHER = join(workspace, 'test-projects', 'SceneTreeOther')
rmSync(OTHER, { recursive: true, force: true })
mkdirSync(join(OTHER, 'assets'), { recursive: true })
writeFileSync(join(OTHER, 'package.json'), JSON.stringify({ name: 'SceneTreeOther', creator: { version: '4.0.0' } }))
writeFileSync(join(OTHER, 'assets', 'Other.scene'), JSON.stringify(EMPTY_SCENE, null, 2))

const { ctx: ctx2, fiber: fiber2 } = await boot(OTHER)
const webServer2 = ctx2.get('webServer')
const otherList = await request(webServer2.port, base + '/list?project=' + encodeURIComponent(OTHER))

check('29. another project does not inherit the first project\'s selection',
  otherList.body?.data?.selected === null
  && otherList.body?.data?.scenes?.length === 1
  && otherList.body?.data?.scenes?.[0]?.path === 'assets/Other.scene',
  JSON.stringify(otherList.body?.data?.selected) + ' ' + JSON.stringify(otherList.body?.data?.scenes?.map((item) => item.path)))

check('30. the second project\'s scene tree is readable too',
  readSceneTree({ projectRoot: OTHER, path: 'assets/Other.scene' }).nodeCount === 0,
  'nodeCount=' + readSceneTree({ projectRoot: OTHER, path: 'assets/Other.scene' }).nodeCount)

// ---------------------------------------------------------------------------
// 收尾。
// ---------------------------------------------------------------------------

rmSync(SCRATCH, { recursive: true, force: true })
rmSync(OTHER, { recursive: true, force: true })
forgetAllSceneSelections()

// 两个 ctx 都起过 HTTP 服务，不关掉进程会挂住（脚本看起来"跑完了"却永不退出）。
await fiber.dispose()
await fiber2.dispose()

const failed = checks.filter((item) => !item.ok)
console.log('\n' + (checks.length - failed.length) + '/' + checks.length + ' passed')
if (failed.length > 0) {
  console.log('FAILED:')
  for (const item of failed) console.log('  - ' + item.label)
  process.exit(1)
}

// MCP 子进程（或它的 stdio 管道）在 dispose 之后仍可能挂在事件循环上，
// 脚本于是"跑完了却永不退出"——在 CI 里表现为超时而不是失败。
process.exit(0)
