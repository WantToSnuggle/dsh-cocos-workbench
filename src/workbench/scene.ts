/**
 * 场景节点树：把 `.scene` / `.prefab` 文件读成可以直接画的树。
 *
 * **为什么读文件而不是问 MCP。** `scene-query-current` 只返回一层子节点，
 * 连 `includeChildren: true` 也只给一层标识；一棵 60 个节点的树要 60 次往返，
 * 每次还要等 daemon 的握手。而场景文件本身就是一个 `__id__` 索引的数组：
 * 一次 `readFileSync` 加一次 `JSON.parse`，全树就出来了。
 *
 * **代价是看不到编辑器里未保存的改动。** 这不是缺陷，而是这一页的定位：
 * 它是 agent 改完之后的验收窗口，而 agent 改的正是文件。{@link SceneTree.mtimeMs}
 * 随每次读取返回，面板据此决定要不要提示「文件已变化，重新读取」。
 *
 * **这里没有写操作，也没有坐标。** 计划文档里写死了这条边界：不做编辑、
 * 不做 2D 坐标可视化、不做搜索。多一个功能就多一处和编辑器抢话语权的地方。
 *
 * @module dsh-cocos-workbench/workbench/scene
 */

import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve } from 'node:path'

import { ASSETS_DIR, assetsRootOf, isSafeAssetPath } from './assets.js'
import { WB_CODES, type WorkbenchCode } from './types.js'

/** 这一页能读成树的两种文件。 */
export const SCENE_EXTS: readonly string[] = ['.scene', '.prefab']

/**
 * 单个场景文件的大小上限。
 *
 * 真实场景是几十 KB 到几 MB（贴图走 `__uuid__`，不内嵌）。32 MB 不是正常
 * 用量的边界，而是「有人把一个二进制文件改名成 .scene」时的止损点：
 * 读进内存再 `JSON.parse` 之前就该拒绝。
 */
export const MAX_SCENE_BYTES = 32 * 1024 * 1024

/**
 * 一棵树最多展开多少个节点。
 *
 * 与 {@link MAX_SCENE_BYTES} 同一个道理：正常场景是几十到几百个节点，
 * 五千是病态文件的止损点。截断会通过 {@link SceneTree.truncated} 报出来，
 * 绝不静默少画几个节点。
 */
export const MAX_SCENE_NODES = 5000

/** 扫描 `assets/` 找场景时最多往下走几层。 */
const MAX_SCAN_DEPTH = 12

/** 一次扫描最多收多少个场景。 */
const MAX_SCENES = 500

// ---------------------------------------------------------------------------
// Shapes.
// ---------------------------------------------------------------------------

/** 挂在节点上的一个组件，只留面板画得出来的两个字段。 */
export interface SceneComponent {
  /** 序列化名，例如 `cc.Sprite`；脚本组件是一段压缩 uuid。 */
  readonly type: string
  /** `_enabled === false` 时为 false；缺省算启用。 */
  readonly enabled: boolean
}

/** 树上的一个节点。 */
export interface SceneTreeNode {
  readonly name: string
  /** `_active === false` 时为 false；面板据此降透明度。 */
  readonly active: boolean
  readonly components: readonly SceneComponent[]
  /**
   * 节点上第一个 `cc.Sprite` 用的图片，相对项目根的 POSIX 路径（`assets/…`）。
   *
   * 只有解析得出来才有这个字段——面板拿到它就去 `/assets/raw` 取缩略图，
   * 拿不到就画类型图标。缺省而不是空串：空串会让面板以为「有一张贴图但路径
   * 是空的」，于是画一个加载失败的破图。
   */
  readonly thumbnail?: string
  readonly children: readonly SceneTreeNode[]
}

/** `GET /scene/tree` 的载荷。 */
export interface SceneTree {
  /** 相对项目根、POSIX 分隔，例如 `assets/Main.scene`。 */
  readonly path: string
  /** `scene` 或 `prefab`，取自扩展名。 */
  readonly kind: 'scene' | 'prefab'
  /** 文件的修改时间；面板用它判断「文件变了」。 */
  readonly mtimeMs: number
  readonly sizeBytes: number
  /**
   * 根节点们。
   *
   * 用数组而不是单个根，是因为一个场景天然有多个根：`cc.Scene` 的
   * `_children` 里通常躺着 Main Camera 和 Canvas 两个并列节点，把其中一个
   * 编成假的根会让「层级与编辑器一致」这条验收过不去。
   */
  readonly roots: readonly SceneTreeNode[]
  /** 树里一共多少个节点（含根）；验收「与 cc.Node 数量一致」用它。 */
  readonly nodeCount: number
  /** 节点数撞到 {@link MAX_SCENE_NODES} 时为 true。 */
  readonly truncated: boolean
}

/** 下拉框里的一项。 */
export interface SceneListEntry {
  /** 不含扩展名的文件名，例如 `Main`。 */
  readonly name: string
  /** 相对项目根、POSIX 分隔。 */
  readonly path: string
  /** 相对 `assets` 的目录，`''` 表示就在根下。 */
  readonly dir: string
  readonly mtimeMs: number
}

/** `GET /scene/list` 的载荷。 */
export interface SceneList {
  readonly root: string
  readonly scenes: readonly SceneListEntry[]
  /**
   * 面板该显示哪个场景，`null` 表示还没选过。
   *
   * 服务端决定而不是客户端决定：选中项按工作区记在
   * `project-selection.ts` 里，浏览器刷新会丢掉客户端自己存的那份，
   * 而这个记忆必须跨刷新存活（验收第 7 条）。
   *
   * 记着的场景已经不在了（改名、删除）时也返回 `null`——让面板退回
   * 列表第一个，而不是显示一个指向空文件的路径。
   */
  readonly selected: string | null
  /** 场景数撞到 {@link MAX_SCENES} 时为 true。 */
  readonly truncated: boolean
}

/**
 * 一次场景读取的拒绝。
 *
 * `code` 用的是 {@link WB_CODES} 里的既有成员，而不是新造的字符串：这样
 * `routes.ts` 那张 code→status 表仍然是唯一决定 400 / 404 / 413 的地方。
 * 复用而不是新增的理由见 {@link assertScenePath}：这里能失败的三种情形
 * （路径逃逸、名字不是场景、文件不存在）资源页已经各有一个码了。
 */
export class SceneError extends Error {
  readonly code: WorkbenchCode
  readonly hint: string | undefined

  constructor(code: WorkbenchCode, message: string, hint?: string) {
    super(message)
    this.name = 'SceneError'
    this.code = code
    this.hint = hint
  }
}

// ---------------------------------------------------------------------------
// Path gates.
// ---------------------------------------------------------------------------

/**
 * 把一个 `path` 参数校验成「`assets/` 之下的场景文件」，返回 POSIX 相对路径。
 *
 * 三道闸和 `assets.ts` 是同一套思路：先看写法（{@link isSafeAssetPath}
 * 拒绝 NUL、反斜杠、前导斜杠、盘符、`.` / `..` 段），再看扩展名，
 * 绝对路径的落点检查交给 {@link absoluteOf}（那边还要过 realpath）。
 *
 * 扩展名用 `assets.invalid-name` 而不是新造一个码：请求写错了（指着一个
 * 不是场景的文件），400，和「这个名字不能当文件名」在 HTTP 语义上是同一类。
 */
function assertScenePath(requested: string | undefined): string {
  const trimmed = (requested ?? '').trim()
  if (trimmed === '') {
    throw new SceneError(
      WB_CODES.assetsInvalidName,
      'No scene file was named.',
      'Pass ?path=assets/…​.scene — the value /scene/list returns for each scene.',
    )
  }
  if (!isSafeAssetPath(trimmed)) {
    throw new SceneError(
      WB_CODES.assetsOutsideProject,
      `"${trimmed}" is not a relative path inside ${ASSETS_DIR}/.`,
      'Pick a scene from the list; paths are relative to the project root.',
    )
  }
  const normalised = trimmed.replace(/\/+$/, '')
  const ext = extname(normalised).toLowerCase()
  if (!SCENE_EXTS.includes(ext)) {
    throw new SceneError(
      WB_CODES.assetsInvalidName,
      `"${ext === '' ? normalised : ext}" is not a scene or prefab file.`,
      `This page reads ${SCENE_EXTS.join(' and ')} files.`,
    )
  }
  return normalised
}

/**
 * 相对路径 → 绝对路径，并确认它（以及它解析后的真实位置）仍在 `assets/` 里。
 *
 * 基准是**项目根**，不是 `assets/`：这个模块里的相对路径一律带 `assets/`
 * 前缀（`/scene/list` 就是这么返回的），拿 `assets/` 当基准会拼成
 * `<项目>/assets/assets/Main.scene`。
 *
 * 解析两次是有意的：`resolve` 挡住 `../`，`realpathSync` 挡住「`assets/`
 * 里一个指向盘外的符号链接」。只做前者，一个 `link.scene` 就能把任意文件
 * 读进来。
 */
function absoluteOf(projectRoot: string, relativePath: string): { absolute: string; assetsRoot: string } {
  const assetsRoot = assetsRootOf(projectRoot)
  const absolute = resolve(resolve(projectRoot), relativePath)
  if (!inside(assetsRoot, absolute)) throw outside(relativePath)
  return { absolute, assetsRoot }
}

/** `candidate` 是否真的在 `root` 里面（两者都已 `resolve`）。 */
function inside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

function outside(requested: string): SceneError {
  return new SceneError(
    WB_CODES.assetsOutsideProject,
    `"${requested}" resolves outside ${ASSETS_DIR}/.`,
    'Pick a scene from the list; paths are relative to the project root.',
  )
}

/** 确认 `assets/` 存在，否则抛 `assets.not-found`（与资源页同一句话）。 */
function assertAssetsDir(projectRoot: string): string {
  const assetsRoot = assetsRootOf(projectRoot)
  let stats
  try {
    stats = statSync(assetsRoot)
  } catch {
    throw new SceneError(
      WB_CODES.assetsNotFound,
      `This project has no ${ASSETS_DIR}/ directory.`,
      'Create a Cocos project first, or check the selected project path.',
    )
  }
  if (!stats.isDirectory()) {
    throw new SceneError(
      WB_CODES.assetsNotFound,
      `${ASSETS_DIR} is not a directory.`,
      'Create a Cocos project first, or check the selected project path.',
    )
  }
  return assetsRoot
}

// ---------------------------------------------------------------------------
// GET /scene/list
// ---------------------------------------------------------------------------

/**
 * 列出 `assets/` 下所有 `.scene`。
 *
 * 只列 `.scene` 不列 `.prefab`：下拉框是「打开哪个场景」，而预制体不是
 * 场景，混进同一个列表只会让人以为它们能一起打开。`/scene/tree` 仍然接受
 * `.prefab`，第一期先让树能画它。
 *
 * 排序按完整相对路径的码点序：同一目录下相邻，跨目录也稳定，而且不依赖
 * 文件系统的枚举顺序（Windows 上那个顺序既不是字母序也不是创建序）。
 */
export function listScenes(options: { projectRoot: string; selected?: string | undefined }): SceneList {
  const assetsRoot = assertAssetsDir(resolve(options.projectRoot))
  const scenes: SceneListEntry[] = []
  let truncated = false

  const walk = (dir: string, dirRelative: string, depth: number): void => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      // 一个读不动的子目录不该让整份列表失败：用户要看的是别的场景。
      return
    }
    for (const entry of entries) {
      if (scenes.length >= MAX_SCENES) {
        truncated = true
        return
      }
      // 点开头的目录在 Cocos 里是编辑器自己的（.tmp 等），不进列表。
      if (entry.name.startsWith('.')) continue
      const childRelative = dirRelative === '' ? entry.name : `${dirRelative}/${entry.name}`
      if (entry.isDirectory()) {
        if (depth >= MAX_SCAN_DEPTH) continue
        walk(resolve(dir, entry.name), childRelative, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (extname(entry.name).toLowerCase() !== '.scene') continue

      let mtimeMs = 0
      try {
        mtimeMs = statSync(resolve(dir, entry.name)).mtimeMs
      } catch {
        // 枚举到 stat 之间被删掉：仍然列出来，mtime 记 0。
      }
      scenes.push({
        name: entry.name.slice(0, entry.name.length - '.scene'.length),
        path: `${ASSETS_DIR}/${childRelative}`,
        dir: dirRelative,
        mtimeMs,
      })
    }
  }

  walk(assetsRoot, '', 0)
  scenes.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))

  // 记着的场景还在列表里才作数：文件被删掉之后，返回一个不存在的路径会让
  // 面板打开一个空树，而用户以为那个场景还在。
  const remembered = options.selected
  const selected = remembered !== undefined && scenes.some(entry => entry.path === remembered)
    ? remembered
    : null

  return { root: assetsRoot, scenes, selected, truncated }
}

// ---------------------------------------------------------------------------
// GET /scene/tree
// ---------------------------------------------------------------------------

/**
 * 读一个场景 / 预制体文件，展开成树。
 *
 * 场景文件是一个数组，每个元素用 `{"__id__": n}` 指向数组下标；节点之间、
 * 节点与组件之间都靠这个索引相连。所以「建树」就是「从根出发按索引走一遍」，
 * 而不是递归解析 JSON。
 */
export function readSceneTree(options: {
  projectRoot: string
  path: string | undefined
  /**
   * 跳过缩略图索引缓存，重建一次。
   *
   * 缓存有 {@link THUMBNAIL_TTL_MS} 的过期时间，正常浏览够用；但「重新读取」
   * 按钮的语义是「磁盘上现在是什么样就给我什么」，用户刚换了一张贴图、点它
   * 却还是旧图，这个按钮就失去了意义。
   */
  fresh?: boolean
}): SceneTree {
  const relativePath = assertScenePath(options.path)
  const projectRoot = resolve(options.projectRoot)
  const { absolute, assetsRoot } = absoluteOf(projectRoot, relativePath)

  let stats
  try {
    stats = statSync(absolute)
  } catch {
    throw new SceneError(
      WB_CODES.assetsNotFound,
      `Not found: ${relativePath}`,
      'Reload the scene list; the file may have been renamed or deleted.',
    )
  }
  if (!stats.isFile()) {
    throw new SceneError(
      WB_CODES.assetsNotFound,
      `Not a file: ${relativePath}`,
      'Pass the path of a .scene or .prefab file.',
    )
  }
  if (stats.size > MAX_SCENE_BYTES) {
    throw new SceneError(
      WB_CODES.assetsTooLarge,
      `${relativePath} is ${stats.size} bytes; this page reads at most ${MAX_SCENE_BYTES}.`,
      'This is almost certainly not a scene file. Check the file, then reload the list.',
    )
  }

  // realpath 之后再比一次：`assets/` 里可能有一个指向盘外的符号链接。
  let real: string
  let realRoot: string
  try {
    real = realpathSync(absolute)
    realRoot = realpathSync(assetsRoot)
  } catch {
    throw new SceneError(
      WB_CODES.assetsNotFound,
      `Not found: ${relativePath}`,
      'Reload the scene list; the file may have been renamed or deleted.',
    )
  }
  if (!inside(realRoot, real)) throw outside(relativePath)

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(real, 'utf8'))
  } catch (error) {
    throw new SceneError(
      WB_CODES.assetsInvalidName,
      `${relativePath} is not readable JSON: ${error instanceof Error ? error.message : String(error)}`,
      'Open it in the editor once so Cocos can rewrite it, then reload.',
    )
  }
  if (!Array.isArray(parsed)) {
    throw new SceneError(
      WB_CODES.assetsInvalidName,
      `${relativePath} is not a Cocos scene: the top level is not an array.`,
      'This file may be from an older engine version, or not a scene at all.',
    )
  }

  const nodes = parsed as readonly unknown[]
  const counter = { count: 0, truncated: false }
  const seen = new Set<number>()
  const roots: SceneTreeNode[] = []
  // 缩略图索引按需建：整个场景一个 Sprite 都没有时，没必要扫一遍 .meta。
  const hasSprite = nodes.some(value => {
    const record = asRecord(value)
    return record !== null && record.__type__ === 'cc.Sprite'
  })
  const thumbnails = hasSprite
    ? (options.fresh === true ? rebuildThumbnailIndex(realRoot) : thumbnailIndexOf(realRoot))
    : new Map<string, string>()
  for (const id of rootsOf(nodes)) {
    const node = buildNode(nodes, id, seen, counter, thumbnails)
    if (node !== null) roots.push(node)
  }

  return {
    path: relativePath,
    kind: extname(relativePath).toLowerCase() === '.prefab' ? 'prefab' : 'scene',
    mtimeMs: stats.mtimeMs,
    sizeBytes: stats.size,
    roots,
    nodeCount: counter.count,
    truncated: counter.truncated,
  }
}

/**
 * 找出「根」的那些节点下标。
 *
 * 三种情况，按可信度排：
 *
 * 1. `cc.Scene` / `cc.Prefab` 的 `_children`——真实场景文件就是这一种；
 * 2. `cc.Prefab` 的 `data.__id__`——预制体根节点挂在这个字段上；
 * 3. 兜底：所有 `_parent` 为空的 `cc.Node`。前两条都落空时（旧格式、
 *    手工编辑过的文件）至少还能把树画出来，而不是报「这个场景是空的」。
 */
function rootsOf(nodes: readonly unknown[]): number[] {
  for (const value of nodes) {
    const record = asRecord(value)
    if (record === null) continue
    if (record.__type__ === 'cc.Scene' || record.__type__ === 'cc.Prefab') {
      const children = idsOf(record._children)
      if (children.length > 0) return children
      const data = idOf(record.data)
      if (data !== null) return [data]
    }
  }

  const orphans: number[] = []
  for (let index = 0; index < nodes.length; index += 1) {
    const record = asRecord(nodes[index])
    if (record === null || record.__type__ !== 'cc.Node') continue
    if (idOf(record._parent) === null) orphans.push(index)
  }
  return orphans
}

/**
 * 把一个节点下标展开成树。
 *
 * `seen` 是必需的：手工编辑过的场景可能让两个节点互为父子，那种文件用
 * 递归展开会直接爆栈。碰到重复下标就当叶子处理，比让整个请求 500 好。
 */
function buildNode(
  nodes: readonly unknown[],
  id: number,
  seen: Set<number>,
  counter: { count: number; truncated: boolean },
  thumbnails: Map<string, string>,
): SceneTreeNode | null {
  if (seen.has(id)) return null
  if (counter.count >= MAX_SCENE_NODES) {
    counter.truncated = true
    return null
  }
  const record = asRecord(nodes[id])
  if (record === null) return null

  seen.add(id)
  counter.count += 1

  const children: SceneTreeNode[] = []
  for (const childId of idsOf(record._children)) {
    const child = buildNode(nodes, childId, seen, counter, thumbnails)
    if (child !== null) children.push(child)
  }

  const frameUuid = spriteFrameUuidOf(nodes, record)
  const thumbnail = frameUuid === null ? undefined : thumbnails.get(frameUuid)

  return {
    name: typeof record._name === 'string' && record._name !== '' ? record._name : '(unnamed)',
    active: record._active !== false,
    components: componentsOf(nodes, record),
    ...(thumbnail === undefined ? {} : { thumbnail }),
    children,
  }
}

// ---------------------------------------------------------------------------
// Thumbnails.
// ---------------------------------------------------------------------------

/**
 * 一次缩略图解析最多读多少个 `.meta`。
 *
 * 几千个资源的项目里全扫一遍是几十毫秒，可以接受；但一个塞满素材的仓库
 * （几万个文件）不该因为打开一个场景就卡住。撞到上限就只是「有些缩略图
 * 没解析出来」，树本身照样画得完整——所以这里不报错，静默降级。
 */
const MAX_META_SCAN = 4000

/**
 * 场景里引用的贴图，落到 `assets/` 下哪个文件。
 *
 * 场景存的是 `{"__uuid__": "…@f9941"}`——那个后缀是图片导入后产生的
 * **SpriteFrame 子资源**，不是主资源的 uuid，直接拿去比 `.meta` 永远不命中。
 * 所以查表前先剥掉 `@…` 拿主 uuid。没有硬编码 `f9941`：Cocos 换一种子资源
 * 命名，硬编码就会静默失效，而剥后缀不依赖那个常量。
 *
 * 只收 `importer === 'image'` 的 meta：`.prefab`、`.ts` 也有 uuid，混进来
 * 会让一个 Sprite 莫名其妙显示成脚本图标。
 */
/**
 * 缩略图索引的缓存。
 *
 * 建一次索引要把 `assets/` 下所有 `.meta` 读一遍并 JSON.parse——实测 2000 个
 * 约 1.0 秒。而面板每切一次场景就请求一次树，不缓存的话每切一次都要等一秒，
 * 看起来像「点了没反应」。
 *
 * 缓存键是 `assets/` 的**真实路径**（同一个进程可能先后服务多个项目）；
 * {@link THUMBNAIL_TTL_MS} 之后过期重建，这样新导入的贴图最多十秒就能显示。
 * 用 TTL 而不是 mtime 指纹：指纹要 stat 每一个 `.meta`，那和重建一样贵。
 */
const THUMBNAIL_TTL_MS = 10_000
/** 一个进程同时记住几个项目的索引；超出时丢最早的。 */
const MAX_THUMBNAIL_CACHE = 8
const thumbnailCache = new Map<string, { index: Map<string, string>; at: number }>()

/** 取（必要时重建）某个 `assets/` 的缩略图索引。 */
function thumbnailIndexOf(assetsRoot: string): Map<string, string> {
  const now = Date.now()
  const cached = thumbnailCache.get(assetsRoot)
  if (cached !== undefined && now - cached.at < THUMBNAIL_TTL_MS) return cached.index
  return rebuildThumbnailIndex(assetsRoot)
}

/** 无条件重建并写回缓存。 */
function rebuildThumbnailIndex(assetsRoot: string): Map<string, string> {
  const now = Date.now()
  const index = buildThumbnailIndex(assetsRoot)
  // 先删再加，让这个键在 Map 的插入顺序里排到最后（即「最近用过」）。
  thumbnailCache.delete(assetsRoot)
  thumbnailCache.set(assetsRoot, { index, at: now })
  if (thumbnailCache.size > MAX_THUMBNAIL_CACHE) {
    const oldest = thumbnailCache.keys().next()
    if (!oldest.done) thumbnailCache.delete(oldest.value)
  }
  return index
}

function buildThumbnailIndex(assetsRoot: string): Map<string, string> {
  const index = new Map<string, string>()
  let visited = 0

  const walk = (dir: string, relativeDir: string, depth: number): void => {
    if (visited >= MAX_META_SCAN) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= MAX_META_SCAN) return
      if (entry.name.startsWith('.')) continue
      const childRelative = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) {
        if (depth >= MAX_SCAN_DEPTH) continue
        walk(resolve(dir, entry.name), childRelative, depth + 1)
        continue
      }
      if (!entry.isFile()) continue
      if (extname(entry.name).toLowerCase() !== '.meta') continue

      visited += 1
      const uuid = readImageMeta(resolve(dir, entry.name))
      if (uuid === null) continue
      // `textures/a.png.meta` → `assets/textures/a.png`
      const assetRelative = childRelative.slice(0, childRelative.length - '.meta'.length)
      index.set(uuid, `${ASSETS_DIR}/${assetRelative}`)
    }
  }

  walk(assetsRoot, '', 0)
  return index
}

/** 读一个 `.meta`，是图片就返回它的主 uuid，否则 `null`。 */
function readImageMeta(metaPath: string): string | null {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown
  } catch {
    return null
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (record.importer !== 'image') return null
  const uuid = record.uuid
  if (typeof uuid !== 'string' || uuid === '') return null
  return uuid
}

/**
 * 节点上第一个 `cc.Sprite` 用的贴图 uuid（已剥掉子资源后缀）。
 *
 * 取第一个而不是全部：一张卡片只放得下一张图，列一串没有意义。
 */
function spriteFrameUuidOf(nodes: readonly unknown[], node: Record<string, unknown>): string | null {
  for (const id of idsOf(node._components)) {
    const component = asRecord(nodes[id])
    if (component === null || component.__type__ !== 'cc.Sprite') continue
    const frame = asRecord(component._spriteFrame)
    if (frame === null) continue
    const uuid = frame.__uuid__
    if (typeof uuid !== 'string' || uuid === '') continue
    // 剥掉 `@f9941` 这类子资源后缀，只留主 uuid。
    return uuid.split('@')[0] ?? null
  }
  return null
}

/** 读一个节点的 `_components`，只留类型名与启用状态。 */
function componentsOf(nodes: readonly unknown[], node: Record<string, unknown>): SceneComponent[] {
  const out: SceneComponent[] = []
  for (const id of idsOf(node._components)) {
    const record = asRecord(nodes[id])
    if (record === null) continue
    const type = typeof record.__type__ === 'string' && record.__type__ !== '' ? record.__type__ : '(unknown)'
    out.push({ type, enabled: record._enabled !== false })
  }
  return out
}

// ---------------------------------------------------------------------------
// Small readers.
// ---------------------------------------------------------------------------

/** `unknown` → 普通对象；数组和 `null` 都不算。 */
function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

/** 读一个 `{"__id__": n}` 引用，没有就返回 `null`。 */
function idOf(value: unknown): number | null {
  const record = asRecord(value)
  if (record === null) return null
  const id = record.__id__
  return typeof id === 'number' && Number.isInteger(id) && id >= 0 ? id : null
}

/** 读一个 `[{"__id__": n}, …]` 引用数组；不是数组就返回空。 */
function idsOf(value: unknown): number[] {
  if (!Array.isArray(value)) return []
  const out: number[] = []
  for (const item of value) {
    const id = idOf(item)
    if (id !== null) out.push(id)
  }
  return out
}
