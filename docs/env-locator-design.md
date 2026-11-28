# 全局查找根 + 逐级向上查找 + 命中持久化：Env Locator 改造

> **已被取代（历史文档）。** 本文描述的自动走查机制——全局查找根、逐级向上查找、命中持久化到
> `<profile>/cocos-env.json`——已在后续版本**整段删除**。现行方案是「显式配置 + 固定安装根 +
> 两个 agent 工具（`cocos_find_env` / `cocos_configure_env`）」，见同目录的
> [env-install-guide-design.md](./env-install-guide-design.md)。本文保留作历史记录，其中的路径、
> 参数与判据都不再反映当前代码（例如 `searchRoots` / `searchDepth` / `rediscover` 三个参数已不存在）。

状态：**历史（as-built，删除前）**。本文按当时的代码修订；与当时实现不一致处以当时的代码为准。

- 实现位置：`src/env/search-roots.ts`（走查器）、`src/env/persist.ts`（记忆文件）、`src/env/profile.ts`（profile 目录）、`src/env/search-settings.ts`（进程级搜索默认值）、`src/env/cli.ts` / `src/env/engine.ts`（两级探测）、`src/env/resolver.ts`（编排 + 缓存键 + 文案）、`src/env/types.ts`、`src/env/fs-util.ts`、`src/tools/doctor-tools.ts`（诊断输出）
- 来源链：t1 诊断 → t2 设计 → 实现落地 → 本文按实现回写
- 约束：全文不含机器专属字面路径，示例统一用 `<WS>` / `<profile>` 占位

### 本次修订改掉的 6 处（旧稿与实现不符）

| # | 旧稿说法 | 实际实现 |
| --- | --- | --- |
| 1 | 写盘条件是「胜出候选 `phase === 'root-walk'`，或 persisted 记录指纹刷新」 | 写盘由探测返回的 `remember` 标志决定：`remember = rememberable(命中根)`，只认 `config` / `env` / `workspace` 三种根来源；指纹刷新与「删掉失效条目」另外置位（§4.3） |
| 2 | §4.6 / §5 对 `project` 命中是否写盘口径含糊 | `project` 命中**不写**，理由见 §4.3（记录按 profile 存，文件里没有「这是哪个项目」的字段） |
| 3 | Engine 的 `<cli>/../engine-src` 是一条独立直连候选 | 已降级为根走查的隐式根 `cli-parent`（`common-location:cli-parent`）。它先于 persisted 与根走查 return 会让配置的 `searchRoots` 对 Engine 一次都不走查（§5.2） |
| 4 | 预算「`maxVisitedDirectories` 上限 512 / `maxCandidates` 上限 2048」 | 只有默认值 96 / 256，代码没有硬钳（§3.3） |
| 5 | `cocos_doctor` 的 `message` 新增 search / persisted 两行 | 未实现：两段只在结构化 `value` 里（§6.3） |
| 6 | `fixes.ts` 五处写死 `name: dsh-cocos-workbench` | 已改为从 profile 读取行名（`effectiveProfileRow()`，§8） |

---

## 0. 先摆清楚：这次改造解决什么、不解决什么

t1 的实测把问题分成了三类，本设计只对第 3 类负责：

| # | 现象 | 归属 | 本设计是否处理 |
| --- | --- | --- | --- |
| 1 | profile 里装的是改名后的旧构建（`node_modules` 无 `dsh-cocos-workbench`，源码树无 `lib/`），插件根本没被加载 | 打包/安装 | **否**（见 §9） |
| 2 | profile 行写了 `hidden: true`，11 个 `cocos_*` 工具默认被 gate 屏蔽，需 `/cocos on` | 配置 | **否**（见 §9） |
| 3 | 探测链的两条结构性缺陷：(a) CLI 一 miss，Engine 的 cli-derived 候选既拿不到输入、也不留痕迹，`engine.attempts` 直接为空；(b) 上溯只有 4 层且起点是插件安装位置，registry 布局下跨不到工作区 | 定位逻辑 | **是**（本文全部内容） |

必须说清楚的一点：**本设计不会让「探测不到」自动消失**。只要插件没被加载，任何探测链都不跑。
本设计保证的是——一旦插件被加载，即使 profile 里一个字都没配，它也能从可配置的查找根里把
`cocos-cli-main` 与 `engine-src` 找出来，并把结果记住。

---

## 1. 现状（as-built 取证，作为阅读其余章节的锚点）

| 事实 | 证据 |
| --- | --- |
| `pluginRoot = resolve(fileURLToPath(import.meta.url), '..','..','..')` | `src/env/cli.ts:64-67`（`pluginRootFromModule`），`src/env/resolver.ts:169-171`（`defaultPluginRoot`） |
| 旧的上溯 4 层（`derivedSiblings()` / `MAX_WALK_UP = 4`）**已删除**，能力由走查器承担 | `src` 内已无 `derivedSiblings`；`MAX_WALK_UP` 只剩 Node 的 `src/env/node.ts:41` |
| CLI 每层尝试的目录名 | `CLI_DIR_NAMES = ['cocos-cli-main','cocos-cli']`（`src/env/cli.ts:125`） |
| Engine 每层尝试的目录名 | `ENGINE_DIR_NAMES = ['engine-src','cocos-engine']`（`src/env/engine.ts:109`） |
| CLI 接受判定：目录 且 `dist/cli.js` 是文件 | `src/env/resolver.ts:72`（`CLI_MARKER`），`src/env/cli.ts` 的 `acceptCliCheckout` |
| Engine 接受判定：目录 且 `package.json.version` 是字符串 | `src/env/resolver.ts:75`（`ENGINE_MARKER`），`src/env/engine.ts` 的 `acceptEngineRoot` |
| 单根层数默认 6，钳 1..16 | `src/env/search-roots.ts:42`、`:45-46`、`:61-67` |
| 走查预算默认 96 个目录 / 256 次判定 | `src/env/search-roots.ts:49`、`:52` |
| 缓存键 = 4 个 option + `searchRoots`/`searchDepth` + `pluginRoot` + persist 标记 + 18 个环境变量 | `src/env/resolver.ts:111-148` |
| `Config` 定位项：`projectPath` / `nodePath` / `cliPath` / `enginePath` / `searchRoots` / `searchDepth` / `rediscover` | `src/index.ts:49-102` |
| 配置注入：`configureEnvironmentDefaults` 转发 7 项，`configureSearchDefaults` 另装一份进程级默认值 | `src/index.ts:199-216` |
| daemon 自己调 `resolveCli`，**不传** searchRoots/searchDepth，靠 `searchDefaults()` 兜底 | `src/daemon/resolve.ts:51-72`（调用点在 `:64`） |
| doctor 把 node/cli/engine 的 attempts 摊平，显示上限 48 条 | `src/tools/doctor-tools.ts:55`、`:383-399` |
| README 已按新实现重写探测顺序与根走查 | `README.md:330-416` |

---

## 2. ① 全局查找根（Global Search Roots）

### 2.1 配置项

在 `Config`（`src/index.ts:49-102`）新增三项，命名与现有风格一致：

```ts
export interface Config {
  // …现有字段不变…

  /**
   * Directories to search for a cocos-cli checkout and an Engine SDK.
   *
   * Each root is walked upwards from the root itself (depth 0), one level per
   * directory… This is the escape hatch for the registry-install layout, where
   * this plugin lives under `<profile>/node_modules` and no sibling walk can reach
   * the workspace on another drive. A single string is accepted as one root.
   * `COCOS_SEARCH_ROOTS` (JSON array or `;`-separated) is appended after these.
   */
  searchRoots?: string | string[]
  /** How many directories one root walk visits, starting at the root. Defaults to 6, clamped to 1..16. */
  searchDepth?: number
  /** Forget the remembered location (`<profile>/cocos-env.json`) and walk the roots again. */
  rediscover?: boolean
}
```

设计要点：
- **多根、有序**：`string[]` 的顺序即优先级；单字符串等价于单元素列表。
- 相对路径按**宿主进程的 cwd** 解析（`normalizeRootPath()`，`src/env/search-roots.ts:127-129`），记进 trace 的是解析后的绝对形式。
- 根**不存在**不报错：记一条 `reason: 'root directory not found'` 的 attempt 后跳过它的走查。

### 2.2 cordis.patch.yml 示例

```yaml
- id: cocos4
  config:
    enabled: true
    hidden: false            # 想默认可见就关掉；保持 true 则每会话 /cocos on
    searchRoots:
      - <path-to-your-cocos-workspace>      # 例：某个盘的 game/OpenCocos
      - <another-workspace-root>
    searchDepth: 6
    # cliPath / enginePath 仍然可以保留：它们是第 1 级覆盖，永远赢过查找根。
```

**两个必须写进 README 的坑**：
1. cordis 的 patch 语义是**按 id 整块替换 `config`，不做深合并**（见插件自带 `cordis.patch.yml:3-5`）。
   在 profile 行里加了 `searchRoots` 之后，原来那行里的 `cliPath`/`enginePath` 如果没一起写上就**消失了**。
   这不危险（查找根会接管），但会让人以为「我配过怎么没了」。
2. `name:` 必须等于 profile `node_modules` 里**实际装着的包名**。当时本机装的是改名后的
   `dsh-cocos4`，不是 `dsh-cocos-workbench`。所以修复片段默认只给 `- id:` 与 `config:` 子树（§8）。

### 2.3 环境变量（与配置项并存，不是二选一）

| 变量 | 语义 |
| --- | --- |
| `COCOS_SEARCH_ROOTS` | 有序根列表，**追加**在 `config.searchRoots` 之后。以 `[` 开头时按 JSON 数组解析（失败回落到分隔符形式）；否则按平台分隔符切分：**win32 `;`，其他 `:`**（`src/env/search-roots.ts:85-105`，分隔符在 `:103`）。JSON 形式是为 POSIX 路径里可能含 `:` 准备的。 |
| `COCOS_SEARCH_DEPTH` | **覆盖** `searchDepth`。非数字时进 `warnings`，文案：`COCOS_SEARCH_DEPTH="<v>" is not a number; the configured depth is used instead.` |

> 同一个非法值**只出现一条** warning。CLI 与 Engine 两次探测各自组装根列表、各自会产生这条 warning，`pushUnique()`（`src/env/resolver.ts:157-161`，注释在 `:150-156`）在合并时按文本去重：用户只有一个变量、一个问题，就只该看到一行。

两者都**进入缓存键**（`src/env/resolver.ts:136-137`）——和现有 `COCOS_CLI_PATH` 等变量一致：宿主进程里改了值，下次探测就重算。

> 注意：实现**不认逗号分隔**。`README.md:352` 目前写「`;` 或 `,` 分隔」，与代码不符，属于待修文档项。

### 2.4 有序根列表的组装

两段式：先 `configuredRoots()`（`src/env/search-roots.ts:138-178`）收集显式根，再由 `planRoots()`（`:214-276`）追加隐式根，最后 `dedupeRoots()`（`:181-191`）按路径去重。

| 序 | origin | 来源 | label |
| --- | --- | --- | --- |
| 1..n | `config` | `config.searchRoots` | `search-root[i:config]` |
| n+1.. | `env` | `COCOS_SEARCH_ROOTS` | `search-root[i:env]`（与 config 列表**独立编号**） |
| — | `workspace` | `COCOS_DEV_WORKSPACE` | `env.COCOS_DEV_WORKSPACE` |
| — | `project` | 本次解析的 `projectPath`（`ambient !== false` 才加） | `search-root[project]` |
| — | `plugin` | `dirname(resolve(pluginRoot))` | `plugin-sibling` |
| — | `cli-parent` | 已解析的 CLI checkout 的父目录（**engine 专用**） | `common-location:cli-parent` |
| — | `cwd` | `process.cwd()`（`ambient !== false`） | `search-root[cwd]` |
| — | `profile` | `profileDirectory().path`（`ambient !== false`） | `search-root[profile]` |

规则：
- **显式根永远在隐式根之前**；同一个根被多处命中时保留第一次出现的 origin/label。
- `plugin` 与 `cli-parent` **不受 `ambient` 影响**：前者只花一次 `dirname`，后者来自一次真实解析。
- `ambient = (options.pluginRoot === undefined)`（`src/env/resolver.ts:302`）：把 `pluginRoot` 钉死意味着「只看这里」，此时 project/cwd/profile 这些「机器恰好长这样」的根退出答案——这是隔离探测（测试、脚本、诊断）依赖的行为。
- 根不存在不报错，记 `ok:false, reason:'root directory not found'` 的 attempt 后跳过（`src/env/search-roots.ts:421-432`）。

### 2.5 为什么 Node 不用查找根

Node 的目标是「DSH 自带的那一个 Node 24」，它由安装布局唯一决定（`src/env/node.ts:27-41`），
而不是「工作区里某个 node.exe」。给 Node 加查找根等于给系统 Node 25 开后门，
而 `src/env/node.ts:4-9` 存在的唯一理由就是堵这个后门。**Node 探测保持原样，也不吃 searchRoots。**

---

## 3. ② 逐级向上查找的确切算法

### 3.1 统一走查器（`src/env/search-roots.ts`）

一个**同步**函数（与 `cli.ts`/`engine.ts` 一致；只有 Node 探测是 async），两个目标共用：

```ts
export interface WalkTarget {
  /** Directory names tried under every visited ancestor, in order. */
  names: readonly string[]
  /** The accept predicate the direct candidates use; one definition, two callers. */
  accept: (candidate: string) => { ok: boolean; reason?: string }
  /** Label for a candidate, given its root, level and the name that produced it. */
  labelFor: (root: SearchRoot, depth: number, name: string) => string
  /** Phase stamped on every attempt this walk records. Defaults to 'root-walk'. */
  phase?: ProbePhase
}

export interface WalkOptions {
  depth: number
  maxVisitedDirectories?: number   // 默认 96
  maxCandidates?: number           // 默认 256
  /** Candidates already probed by an earlier stage, skipped without a second stat. */
  skip?: ReadonlySet<string>
  signal?: AbortSignal
}

export interface WalkOutcome {
  winner: string | null
  root: SearchRoot | null
  depth: number
  attempts: Attempt[]
  trace: Omit<SearchTrace, 'roots'>
}
```

每层的目录名（`WalkTarget.names`）：

| 目标 | 每层尝试的目录名 | 依据 |
| --- | --- | --- |
| CLI | `cocos-cli-main`，`cocos-cli` | 前者是历史约定，后者与用户级约定同名（`src/env/cli.ts:125`） |
| Engine | `engine-src`，`cocos-engine` | 前者是历史约定，后者是官方仓库名（`src/env/engine.ts:109`） |

不加 `engine` 这种过泛的名字（`<workspace>/engine` 极易误命中）。**不做子目录递归扫描、不做 glob。**

### 3.2 走查循环（按实现，`src/env/search-roots.ts:400-512`）

```text
for root in roots:                          # 有序，命中即整体结束
  if !isDirectory(root.path):
      record attempt {label: labelFor(root, 0, names[0]), candidate: root.path,
                      ok:false, reason:'root directory not found', root, depth:0}
      continue
  dir = root.path
  for level in 0 ..< depth:                 # level = 0,1,…,depth-1
      if dir already in visitedDirs: duplicatesSkipped += 1; break   # 该链整条跳过
      if visitedDirectories >= maxVisitedDirectories: truncated = true; break
      visitedDirs.add(dir); visitedDirectories += 1
      for name in target.names:
          if candidatesChecked >= maxCandidates: truncated = true; break
          candidate = join(dir, name)
          if candidate in seenCandidates or candidate in options.skip:
              duplicatesSkipped += 1; continue
          seenCandidates.add(candidate); candidatesChecked += 1
          verdict = target.accept(candidate)          # 与直连候选完全同一判定
          record attempt {label: labelFor(root, level, name), candidate,
                          ok: verdict.ok, reason?, phase, root: root.path, depth: level}
          if verdict.ok: return {winner: candidate, root, depth: level, …}
      if truncated: break
      parent = dirname(dir)
      if parent === dir: break                    # 到卷根
      dir = parent
  if truncated: break                             # 预算耗尽即结束整个走查
```

要点：
- **起点是根自身（depth 0）**，不是插件位置。插件位置只是众多隐式根中的一个（origin=`plugin`）。
- **层数**：`searchDepth` 是「访问的目录个数」，depth ∈ [0, searchDepth)。默认 6，钳 1..16。
  例：根 `<WS>/test-projects/HelloCocos`、depth 6 依次访问 `HelloCocos` → `test-projects` →
  `<WS>`（d=2 命中 `cocos-cli-main`）→ 上一级 → … → 卷根。终点是**根所在卷的卷根**，不是别的盘。
- **接受判定不复制**：走查器只拿一个 `accept` 回调。**判定只有一处定义**，否则走查命中与直连命中会漂移。
- **命中即停**：每个目标独立走查、独立停止。CLI 命中不影响 Engine 是否继续走查（这正是缺陷 (a) 的解药）。
- **`skip` 集合**：前面阶段已经 stat 过的候选（`config.cliPath`、`COCOS_CLI_PATH`、`<cli>/packages/engine` …）
  不再重复判定，只记 `duplicatesSkipped`。
- **预算耗尽即整体结束**：`truncated` 一旦置位，当前根剩余层与后续根都不再走（`src/env/search-roots.ts:490-496`）。

### 3.3 预算（默认值，不是硬上限）

| 预算 | 默认 | 钳位 | 作用 |
| --- | --- | --- | --- |
| `depth` | 6 | 1..16（`clampSearchDepth`） | 单根层数 |
| `maxVisitedDirectories` | 96 | **无钳位**，只是默认值 | 跨根累计访问目录数 |
| `maxCandidates` | 256 | **无钳位**，只是默认值 | 跨根累计 `stat` 判定次数 |

调用方（`cli.ts` / `engine.ts`）目前都不传这两个预算，所以实际生效值就是 96 / 256。
超预算时 `trace.truncated = true`，doctor 的 `search.truncated` 会显示出来，而不是假装「全找过了」。

成本量级：一次判定 = 2 次 `statSync`（目录 + 标记文件）。默认预算下最坏 ~512 次 stat，
在本机是亚毫秒到个位数毫秒，远小于 Node 探测的一次进程启动（~120 ms）。

### 3.4 去重与跨盘符

- **根去重**：`pathKey()`（`src/env/fs-util.ts:78-81`）= `resolve` + 反斜杠转正斜杠 + 去尾分隔符 + win32 小写。
- **候选去重**：同 key 规则；重复的候选不再 stat，只 `duplicatesSkipped += 1`。
- **已访问目录去重**：`visitedDirs` 跨根共享。若根 B 在根 A 的祖先链上（常见：`project` 根在 `workspace` 根之下），
  从 B 起走会重复访问 A 已经走过的目录 → 遇到已访问目录直接 `break`（祖先链单调，断一处即可断整条），
  并记一次 `duplicatesSkipped`——否则 trace 会声称「什么都没跳过」。
- **跨盘符**：向上走查**被限制在根所在卷内**。`dirname('E:/') === 'E:/'`（win32）/ `dirname('/') === '/'`（POSIX），
  循环自然终止；**永远不会从 E: 走到 C:**。跨卷只通过「多根」实现——把另一个卷上的工作区列为根。
  明确**不做**：驱动器枚举、注册表扫描、开始菜单扫描、`where cocos`/`PATH` 查找
  （最后一条尤其重要：全局 `cocos` shim 绑的是系统 Node，正是 `README.md:183` 与 `README.md:1165`（`system-node` 一行）警告的陷阱）。
- **UNC 路径**按 `dirname` 语义自然收敛到共享根，无需特判。

### 3.5 与旧「上溯 4 层」的关系（向后兼容）

旧的 `derivedSiblings()` 与 `MAX_WALK_UP = 4` **已删除**（`src` 内只剩 Node 的 `src/env/node.ts:41`），
能力由走查器承担：`pluginRoot` 成为一个隐式根（origin=`plugin`）。
为保证日志/文档/测试里的标签不漂移，`legacyLabel()`（`src/env/search-roots.ts:521-537`）保留旧标签：

| 根 | depth | attempt.label |
| --- | --- | --- |
| `plugin` | 0 | `plugin-sibling` |
| `plugin` | ≥1 | `ancestor-sibling:<depth>` |
| `workspace` | 0 | `env.COCOS_DEV_WORKSPACE:<name>`（`name` 是被试的目录名） |
| `cli-parent` | 任意 | `common-location:cli-parent` |
| 其余 | 任意 | 根自己的 label（`search-root[i:config]` 等） |

副作用（可接受、已写进 README）：默认 depth 6 > 旧 4，插件根会多探 2 层祖先。多出的目录
（用户主目录、主目录的父级）只有 stat 未命中，无副作用。

---

## 4. ③ 命中后持久化

### 4.1 位置

`<profile>/cocos-env.json`（`ENV_RECORD_FILE`，`src/env/persist.ts:31`）。
profile 目录由 `src/env/profile.ts:30-42` 的唯一实现 `profileDirectory()` 决定：

1. `DSH_PROFILE_DIR` → `scope: 'profile'`
2. `DSH_HOME/profiles/<DSH_PROFILE>` → `'profile'`
3. `DSH_HOME` → `'home'`
4. 都没有 → `scope: 'none'`，**纯内存，不落盘**

`profilePatchPath()`（`src/env/profile.ts:53-56`）是它的薄封装，`src/env/fixes.ts` 与
`scripts/verify-doctor.mjs` 继续复用。

**不写**的地方：项目目录（会污染用户工程）、插件自己的 `node_modules`（升级即丢）、`cliPath` 指向的 checkout（不是我们的地盘）。

### 4.2 格式

```json
{
  "schemaVersion": 1,
  "updatedAt": "2026-11-28T02:57:38.000Z",
  "scope": "profile",
  "plugin": { "name": "dsh-cocos-workbench", "version": "0.0.1" },
  "entries": {
    "cli": {
      "path": "<WS>/cocos-cli-main",
      "source": "search-root",
      "root": "<WS>/test-projects/HelloCocos",
      "rootLabel": "search-root[0:config]",
      "depth": 2,
      "version": "0.2.0-beta.2",
      "validatedAt": "2026-11-28T02:57:38.000Z",
      "fingerprint": { "marker": "dist/cli.js", "mtimeMs": 1764200000000, "size": 128 }
    },
    "engine": {
      "path": "<WS>/engine-src",
      "source": "search-root",
      "root": "<WS>",
      "rootLabel": "search-root[0:config]",
      "depth": 0,
      "version": "4.0.0-beta.2",
      "validatedAt": "2026-11-28T02:57:38.000Z",
      "fingerprint": { "marker": "package.json", "mtimeMs": 1764200000000, "size": 2048 }
    }
  }
}
```

字段语义（类型见 `src/env/types.ts:248-305`，解析见 `src/env/persist.ts:97-118`）：
- 必填：`path` / `source` / `validatedAt` / `fingerprint{marker,mtimeMs,size}`；缺任一项该条**整条丢弃**（不报错）。
- 可选：`root`（命中根**路径**）、`rootLabel`（当时的标签）、`depth`、`version`。
  `root` 存路径而不是标签：根被改名/重排后记录仍然有意义（理由见 `src/env/types.ts:263-269`）。
- `fingerprint.marker`：CLI 用 `dist/cli.js`，Engine 用 `package.json`；`mtimeMs`+`size` 是**廉价失效信号**。
- 指纹只用来**跳过查找**，永远不用来**跳过校验**：命中后仍跑一次 `accept`（目录 + 标记文件）。
  指纹不一致 → 原地重验；通过则刷新指纹并重写，不通过则丢弃该条。
- `version` 是**信息性**字段，从不用来跳过探测（`src/env/types.ts:275`）。

### 4.3 读写策略（**按实现**）

**写盘的判定不在 resolver，而在探测返回的 `remember` 标志。** 两个探测各自算：

```ts
// src/env/cli.ts:303-306 与 src/env/engine.ts:357-360（同一规则）
function rememberable(root: SearchRoot | null): boolean {
  if (root === null) return false
  return root.origin === 'config' || root.origin === 'env' || root.origin === 'workspace'
}
```

于是写盘条件是三者之一（`src/env/resolver.ts:418` 的 `shouldWrite`）：

1. **命中根是显式根**（`origin: 'config'` / `'env'`）或 `COCOS_DEV_WORKSPACE`（`'workspace'`）→ `remember = true`；
2. **persisted 记录仍有效但指纹变了** → 探测返回 `remember = true`（状态记 `refreshed`，只刷新指纹）；
3. **一条失效记录被删掉**（`nextEntries()` 返回的 `changed`，`src/env/resolver.ts:183-257`）。

**不写**的情形（穷举）：

| 命中来源 | 为什么不写 |
| --- | --- |
| `override`：`config.cliPath` / `COCOS_CLI_PATH` / `COCOS_CLI_HOME` / `config.enginePath` / `COCOS_ENGINE_PATH` | 用户显式指定，下次零成本重算；烤进 profile 级文件会把临时设置变成永久事实 |
| `project`：项目 `settings/cocos.config.json` 的 `engineSdk.path` | **记录按 profile 存，文件里没有字段标识它是为哪个项目命中的**；写进去就等于把项目 A 的命中当答案交给项目 B（B 明明有自己的 `engine-src` 也会被忽略）。重走一个项目根只是几次目录探测，比给出错误 checkout 便宜 |
| `cli-derived`：`<cli>/config.local.json`、`<cli>/packages/engine` | CLI 自己的地盘，下次解析 CLI 时秒级重算 |
| `convention`：`%USERPROFILE%\cocos-cli` 等 | 用户级约定，本身就是固定位置 |
| 隐式根 `plugin` / `cwd` / `profile` / `cli-parent` 命中 | ambient：下次免费重算；记录它们会让一次临时 `pluginRoot`（测试或编辑器的）看起来是永久的 |

其余读写规则：

- **原子写**：`writeFileSync(tmp)` + `renameSync`（`src/env/persist.ts:203-245`）；`rename` 因杀软/占用失败时降级为原地写，
  `persisted.written` 记 `'direct'`；都失败记 `'failed'` 并只进 `warnings`
  （文案：`The resolved locations could not be remembered in <file>: …; The next session will search again.`）。
  **写失败绝不让解析失败。**
- **内容相同不写**：`writeEnvRecord()` 比对后返回 `'unchanged'`。
- **读**：文件不存在 → `state: 'absent'`；JSON 坏 / 非对象 / `schemaVersion !== 1` → `state: 'invalid'` + `reason`，
  **不删、不修、不报错**，只加一条 warning
  `The remembered location file X was ignored: … It will be rewritten after the next successful search.`
- **插件版本变了不丢整份文件**：`readEnvRecord()` 仍返回 `state: 'ok'`，附
  `reason: 'upgraded record (written by plugin version X; its entries are re-probed)'`，然后逐条重验
  （理由见 `src/env/persist.ts:146-150`：条目反正要按当前 `accept` 重验，丢文件反而丢掉一个仍然有效的 checkout）。
- **persisted 是独立一级**，排在显式覆盖之后、根走查之前（§5）。它**仍然要过 `accept`**：
  CLI 侧要求 `acceptCliCheckout` 通过；Engine 侧要求 `validation.ok && verdict.ok && verdict.version !== undefined`。
- 命中 persisted 后，CLI 会把**未走查的配置根**记成 `skipped: true` 的 attempt
  （`skippedRootAttempts(configuration.entries, 'skipped: the remembered location answered first')`，`src/env/cli.ts:418-424`），
  这样 doctor 仍能回答「我配的 searchRoots 为什么没起作用」。
- 本轮没查过的记录不报告状态：`statusFor()`（`src/env/resolver.ts:566-580`）在 `probeStatus === null` 时返回 `null`
  （注释：残留的记录只是活下来了，不是一次 refresh）。

### 4.4 失效条件（穷举，按实现）

| # | 条件 | 处理 |
| --- | --- | --- |
| 1 | `path` 不再是目录，或标记文件消失 | 该条 `state: 'stale'` + warning，丢弃该条，继续常规链 |
| 2 | 指纹变化 且 重验失败 | 同上（丢弃） |
| 3 | 指纹变化 且 重验成功 | 保留，`state: 'refreshed'`，刷新指纹与 `validatedAt` 并写回 |
| 4 | `schemaVersion !== 1` | 整文件忽略（`state: 'invalid'`），下次成功探测后重写 |
| 5 | `plugin.version` 变化 | **不丢文件**，逐条重验（同 1/3） |
| 6 | 该条在本轮已被更早的阶段试过 | `state: 'stale'`，`reason: 'rejected by an earlier stage'` |
| 7 | `rediscover: true` | `state: 'ignored-override'`，`reason: 'rediscover requested'`，**记录保留不删** |
| 8 | 存在显式覆盖且它先命中 | persisted 阶段根本不执行，`persisted.cli/engine` 为 `null`（**不是** `'ignored-override'`），文件里的记录原样保留 |
| 9 | profile 变了 | 天然失效（另一个文件） |
| 10 | 磁盘上的 CLI/engine 被移动 | 命中 1，下一次成功走查会重写 |

### 4.5 手动 refresh

| 动作 | 语义 |
| --- | --- |
| `cocos_doctor { refresh: true }` | 绕过**进程内快照缓存**（`src/env/resolver.ts:282`）；持久化记录仍参与，但会重验指纹 |
| `cocos_doctor { rediscover: true }` 或配置 `rediscover: true` | **完全忽略持久化记录**，从查找根重走一遍，成功后覆盖写回；隐含 `refresh`。快照**不入缓存**（`src/env/resolver.ts:548-554`） |
| 删 `<profile>/cocos-env.json` | 永远安全的等价手段 |
| 改 `searchRoots` / `COCOS_SEARCH_ROOTS` / `COCOS_SEARCH_DEPTH` | 缓存键变化 → 自动重探 |
| 按次传 `searchRoots` / `searchDepth` / `rediscover`（`cocos_doctor` 参数） | 只影响这一次调用，不改 profile |

### 4.6 为什么值得持久化（诚实版）

配了 `searchRoots` 时走查本身只要几毫秒，持久化的收益有限。真正的价值在**没配根**的场景：
`COCOS_DEV_WORKSPACE` 或某个显式根命中过一次之后（注意隐式根与 project 根**不写盘**，见 §4.3），
下次宿主进程从别的目录起跑（桌面端常见）也不必重新碰运气。持久化把「一次偶然命中」变成「稳定事实」。

代价是可能把一个次优的 checkout 钉住——所以有 §4.4 的失效表、`rediscover` 和删文件三条退路。
反过来，正因为写盘范围被收窄到「显式根 + workspace」，**隐式根命中不会留下任何需要清理的痕迹**。

---

## 5. ④ 与现有配置层的优先级合并

原则一句话：**显式 > 推导 > 记忆 > 搜索 > 约定**。但 CLI 与 Engine 的「推导」档不同，
所以两者的阶段顺序**不完全对称**，下面分开写清楚。

### 5.1 CLI 的四阶段（`src/env/cli.ts:389-498`）

| 序 | 阶段 | 候选 | `phase` | `source` |
| --- | --- | --- | --- | --- |
| 1 | override | `config.cliPath`（`normalizeCliRoot`：接受 checkout 根或 `<root>/dist/cli.js`） | `override` | `config` |
| 1 | override | `env.COCOS_CLI_PATH` | `override` | `config` |
| 1 | override | `env.COCOS_CLI_HOME` | `override` | `config` |
| 2 | persisted | `cocos-env.json` 的 `entries.cli`（重验 `acceptCliCheckout`） | `persisted` | `search-root` |
| 3 | root-walk | 单次走查：显式根在前、隐式根在后（§2.4） | `root-walk` | 见下 |
| 4 | convention | `%USERPROFILE%\cocos-cli`、`$HOME/cocos-cli`、`%LOCALAPPDATA%\cocos-cli` | `convention` | `known-location` |

阶段 3 的 `source` 由 `cliSourceFor()`（`src/env/cli.ts:276-281`）决定：
根 `origin` 是 `plugin` 且 depth 0 → `plugin-sibling`；`plugin` 的更高层或 `workspace` → `workspace-sibling`；其余 → `search-root`。

**注意阶段 2 的位置**：记忆排在走查**之前**。理由是一次重验（1 次 `stat` 目录 + 1 次 `stat` 标记文件）
比走一遍 6 层 × N 个根便宜一个数量级；而记录本来就是在同一次走查里产生的。
用户配的 `searchRoots` 并没有被「忽略」——命中后会被记成 `skipped` attempt（§6）。

### 5.2 Engine 的五阶段（`src/env/engine.ts:412-625`）

| 序 | 阶段 | 候选 | `phase` | `source` |
| --- | --- | --- | --- | --- |
| 1 | direct | `config.enginePath` | `override` | `config` |
| 1 | direct | `env.COCOS_ENGINE_PATH` | `override` | `config` |
| 2 | direct | `<project>/settings/cocos.config.json` 的 `engineSdk.path`（回落到 `<project>/cocos.config.json`） | `project` | `project-settings` |
| 3 | direct | `<cli>/config.local.json` 的 `enginePath`（`resolve(cliRoot, value)`） | `cli-derived` | `cli-config-local` |
| 3 | direct | `<cli>/packages/engine` | `cli-derived` | `cli-packages` |
| 4 | persisted | `cocos-env.json` 的 `entries.engine`（重验 `acceptEngineRoot` + 必须有 version） | `persisted` | `search-root` |
| 5 | root-walk | 单次走查，**多一个隐式根** `cliParent` | `root-walk` | `common-locations` / `search-root` |

**与旧实现的差别（这是本次改造的核心修复）**：

- 旧的第 3 档有一条独立候选 `<cli>/../engine-src`，它在 persisted 与走查**之前**就 `return`，
  导致「CLI 解析成功时，用户配置的 `searchRoots` 对 Engine 一次都不走查」。
  现在它**不再是独立候选**，而是走查的一个隐式根（`origin: 'cli-parent'`，depth 0 即 `<cli>/../engine-src`）：
  同一个路径，但要等所有配置根走完之后才轮到（代码注释原文见 `src/env/engine.ts:455-458`）。
- 旧实现把第 3 档全部包在 `if (cliRoot !== null)` 里，CLI 一 miss 就**一条 attempt 都不产生**。
  现在无论 CLI 有没有，都会 push：有 `configLocalEnginePath` 就正常候选，没有就 push 一条
  `skipped: true` 的 attempt（候选串写成 `<cli>/config.local.json#enginePath` 这类**符号形式**，
  不伪造绝对路径），reason 是 `skipped: no cocos-cli checkout was resolved` 或
  `skipped: config.local.json names no enginePath`。

`engineSourceFor()`（`src/env/engine.ts:343-346`）：根 `origin` 是 `plugin` 或 `cli-parent` → `common-locations`；其余 → `search-root`。

### 5.3 项目级 `settings/cocos.config.json` 与 CLI 的 `config.local.json`

| 来源 | 谁读 | 作用域 | 是否写进 `cocos-env.json` | 备注 |
| --- | --- | --- | --- | --- |
| 插件配置 `enginePath` / `cliPath` | resolver | profile（跨项目） | **否** | 第 1 级，永远赢 |
| 环境变量 | resolver | 进程 | **否** | 与配置同级 |
| `<project>/settings/cocos.config.json` → `engineSdk.path` | `projectEngineCandidate()` | **单个项目** | **否**（§4.3 的核心论点） | 相对路径按 **project 根**解析 |
| `<cli>/config.local.json` → `enginePath` | `readConfigLocal()` | 该 CLI checkout | **否** | 相对路径按 **cliRoot** 解析 |
| `cocos-env.json` | resolver | profile | 是（仅显式根/workspace 命中） | Engine 第 4 级 / CLI 第 2 级 |
| `searchRoots` / `COCOS_SEARCH_ROOTS` | resolver | 进程或 profile | **是**（这两类根本身就是 `origin: config` / `'env'`，命中即写；同一走查里的 `project` 根命中仍不写） | Engine 第 5 级 / CLI 第 3 级 |

> 表里的「级」用 §5.2 的 Engine 编号（Engine 有 project 档，CLI 没有），所以同一档在 CLI 侧要减 2。

两条**必须写进文档的坑**：
1. 项目设置里的 `engineSdk.path` 是**项目自己的选择**，绝不能被 profile 级记忆覆盖——
   这正是 `project` 根不写盘的理由。项目设置本身仍是第 2 级，高于任何记忆。
2. `<cli>/config.local.json` 是 **CLI 的地盘**：它记录的是「这个 checkout 配的是哪个 engine」，
   所以它比 `cocos-env.json` 高一级。CLI 换了 checkout，engine 指针跟着换，不需要人工干预。

### 5.4 缓存键与失效

`cacheKey()`（`src/env/resolver.ts:111-148`）= `JSON.stringify` 的数组，含：

- 4 个 option：`projectPath` / `cliPath` / `enginePath` / `nodePath`
- 2 个搜索项：`searchRoots`（数组原样，标量原样）、`searchDepth`
- `pluginRoot`
- persist 标记：`persist === false ? 'read-only' : 'persist'`
- 18 个环境变量：`DSH_NODE_EXECUTABLE` / `DSH_INSTALL_DIR` / `DSH_RUNTIME_DIR` / `DSH_INSTALL_ROOT` /
  `COCOS_DSH_PREFIX` / `COCOS_CLI_HOME` / `COCOS_CLI_PATH` / `COCOS_ENGINE_PATH` /
  `COCOS_DEV_WORKSPACE` / `COCOS_SEARCH_ROOTS` / `COCOS_SEARCH_DEPTH` / `USERPROFILE` /
  `HOME` / `LOCALAPPDATA` / `ProgramFiles` / `DSH_PROFILE_DIR` / `DSH_HOME` / `DSH_PROFILE`

**`rediscover` 故意不进键**（注释 `src/env/resolver.ts:121-123`）：它描述的是「要不要信缓存」，
而不是「探什么」。它通过 `bypassCache`（`:282`）生效，并且它的快照**不回填缓存**（`:548-554`）——
否则下一次同键的普通调用会把 `ignored-override` 读回来当成自己的结论。

**磁盘变化不失效**，只有三种途径：`refresh: true`、`rediscover: true`、改上面任一键值（含重启宿主进程）。

---

## 6. ⑤ 对 `attempts` 诊断输出的影响

### 6.1 类型扩展（`src/env/types.ts`）

```ts
// 新增：一条候选属于哪个阶段
export type ProbePhase = 'override' | 'persisted' | 'project' | 'cli-derived' | 'root-walk' | 'convention'

// 扩展：每条 attempt 现在能说清「谁、从哪、第几层」
export interface Attempt {
  label: string
  candidate: string
  ok: boolean
  reason?: string
  phase?: ProbePhase      // 新增
  root?: string           // 新增：走查根路径（不是标签）
  depth?: number          // 新增：该根之上第几层
  skipped?: boolean       // 新增：因为依赖缺失而**根本没探**
}

// 新增：走查根的来源（8 个值，含 cli-parent）
export type SearchRootOrigin =
  | 'config' | 'env' | 'workspace' | 'project' | 'plugin' | 'cwd' | 'profile' | 'cli-parent'

export interface SearchRoot { path: string; origin: SearchRootOrigin; label: string }

export interface SearchTrace {
  roots: SearchRoot[]
  depth: number
  visitedDirectories: number
  candidatesChecked: number
  duplicatesSkipped: number
  durationMs: number
  truncated: boolean
}

export interface PersistedFingerprint { marker: string; mtimeMs: number; size: number }
export interface PersistedEntry {
  path: string; source: string
  root?: string; rootLabel?: string; depth?: number; version?: string
  validatedAt: string; fingerprint: PersistedFingerprint
}
export interface PersistedEntryStatus {
  path: string
  state: 'absent' | 'used' | 'refreshed' | 'stale' | 'invalid' | 'ignored-override'
  reason?: string
}
export interface PersistedStatus {
  file: string | null
  scope: 'profile' | 'home' | 'none'
  written: boolean | 'direct'
  cli: PersistedEntryStatus | null
  engine: PersistedEntryStatus | null
}
```

另有：`CliSource` 加 `'search-root'`（原有 4 值保留），`EngineSource` 加 `'search-root'` 与 `'common-locations'`；
`EnvironmentSnapshot` 加 `search: SearchTrace` 与 `persisted: PersistedStatus`；
`ResolveEnvironmentOptions` 加 `searchRoots?` / `searchDepth?` / `rediscover?` / `persist?`。

### 6.2 attempts 不再可能为空（缺陷 (a) 的正面修复）

旧实现在 `cliRoot === null` 时把 Engine 的第 3 档整段跳过，`engine.attempts` 实测长度为 **0**，
doctor 只能给一句笼统的「先修 cliPath」。

现在 Engine 在 CLI 缺失时**主动产出两条 `skipped` attempt**：

```text
label: cli.packages.engine          candidate: <cli>/packages/engine      reason: skipped: no cocos-cli checkout was resolved
label: common-location:cli-parent   candidate: <cli>/../engine-src         reason: skipped: no cocos-cli checkout was resolved
```

`configLocalEnginePath` 缺失时再产出一条（候选 `<cli>/config.local.json#enginePath`，
reason `skipped: config.local.json names no enginePath` 或 `skipped: no cocos-cli checkout was resolved`）。

于是全 miss 时的错误文案能**逐条点名**（`src/env/resolver.ts:451-480`）：

```text
No Engine SDK was found. Cocos build and preview need a compiled engine; probed: <a> (<reason>) | <b> (<reason>).
The cocos-cli checkout was not found either, so 3 candidate(s) (cli.config.local.enginePath, cli.packages.engine,
common-location:cli-parent) could not be probed at all. Resolve cliPath first.
```

`skipped` 的语义被严格区分：`skipped: true` 的条目不进 `probed:` 列表（它们没有被判定过），
只出现在「could not be probed at all」里；有 CLI 但都没命中时，改成 `Not probed at all: …`。
修复建议（`src/env/fixes.ts:327`）同样按 `skipped` 过滤，不会把「没探过的候选」当成「探过且失败」。

### 6.3 `cocos_doctor` 的输出（`src/tools/doctor-tools.ts`）

- `probes`：`node.attempts + snapshot.cliAttempts + engine.attempts` 摊平，逐条带 `phase/root/depth/skipped`。
  显示上限 `PROBE_LIMIT = 48`（原 24），配合 `probesTotal` / `probesTruncated`。
- `search`：`{ roots, walked, depth, visited, candidates, truncated, rediscover, warnings }`。
  `roots` = 本次生效的配置根 ∪ 实际走查过的根（去重、配置根在前），所以**配置写错时也能看出来**；
  `walked` 为空说明更早的阶段先答了案。
- `persisted`：`{ file?, scope, written: 'no'|'yes'|'direct', cli?, engine? }`，`state` 取 §4.4 的六值。
- **`message` 文本里没有 search / persisted 两行**（旧稿说加了，实际没加）。
  理由：`message` 是给人看的短摘要，`probes` 已经能长到 48 行；结构化字段更适合机器读。
  需要「一眼看到根」的话，用 `value.search.roots`。
- 三个按次参数：`searchRoots`（string | string[]）、`searchDepth`（钳 1..16）、`rediscover`，
  只影响这一次调用，不改 profile。输出 schema 是 `additionalProperties: false`，新增字段必须同步声明。

### 6.4 工作台（未透传，诚实记录）

`WorkbenchState`（`src/workbench/routes.ts:544-574`）与 `SettingsReadOnly`
（`src/workbench/routes-settings.ts:115-146`）目前只挑 `engine/cli` 的 `version + path`
与 `node` 的 `version/abi`。`search` / `persisted` **没有**透传到面板——
旧稿说「加字段即可自动可见」是不成立的：两个投影函数都是显式挑选字段。
要做的话是另一处改动（见 §7 的 `未做` 行）。

---

## 7. ⑥ 改动面清单

| 文件 | 类型 | 改动 |
| --- | --- | --- |
| `src/env/search-roots.ts` | **新增** | `configuredRoots` / `parseSearchRootsValue` / `clampSearchDepth` / `normalizeRootPath` / `planRoots` / `dedupeRoots` / `walkSearchRoots` / `legacyLabel` / `skippedRootAttempts` / `createTrace` / `absorbTrace` / `mergeTraces`，以及 4 个常量 |
| `src/env/persist.ts` | **新增** | 记录文件的读/写/校验：`readEnvRecord` / `writeEnvRecord` / `buildEnvRecord` / `buildPersistedEntry` / `validatePersistedEntry` / `envRecordPath` / `readPluginIdentity` / `parseEntry`，`ENV_RECORD_FILE` / `ENV_RECORD_SCHEMA_VERSION` |
| `src/env/profile.ts` | **新增** | `profileDirectory()` / `profilePatchPath()`（从 `fixes.ts` 抽出，两个消费者共用） |
| `src/env/search-settings.ts` | **新增** | 进程级搜索默认值：`configureSearchDefaults` / `searchDefaults` / `resetSearchDefaults`（daemon 在工具之前自己调 `resolveCli`，所以配置要能脱离 resolver 的 defaults 送达） |
| `src/env/types.ts` | 修改 | §6.1 的全部类型；`Attempt` 加 4 个可选字段；两个 `*Source` 加值；`Snapshot` 加 `search`/`persisted`；options 加 4 项 |
| `src/env/cli.ts` | 修改 | 四阶段重排；`overrideCandidates` / `cliSourceFor` / `rememberable` / `conventionCandidates` / `probeDirect` / `toAttempt` / `outcomeFor` / `toResolution`；`CLI_DIR_NAMES`；错误文案带 `trace.roots`；删除 `derivedSiblings` / `MAX_WALK_UP` |
| `src/env/engine.ts` | 修改 | direct 阶段产出 `skipped` attempt；**删除** `<cli>/../engine-src` 独立候选；persisted 阶段；走查传 `cliParent`；`engineSourceFor` / `rememberable`；`ENGINE_DIR_NAMES` |
| `src/env/resolver.ts` | 修改 | `cacheKey` 加搜索项与两个新环境变量；记录读取与 warning；`nextEntries` / `statusFor`；写回与 `persisted` 组装；`search: mergeTraces(...)`；engine 全 miss 文案；`bypassCache` 含 `rediscover`；rediscover 快照不回填 |
| `src/env/fs-util.ts` | 修改 | `pathKey()` / `statSignature()` / `stringAt()` 等共用小工具 |
| `src/env/fixes.ts` | 修改 | `effectiveProfileRow` / `rowHeader` / `rowNameNote`（§8）；复用 `profile.ts` |
| `src/index.ts` | 修改 | `Config` 加 `searchRoots` / `searchDepth` / `rediscover`（含 JSDoc）；`apply` 转发到 `configureEnvironmentDefaults` 与 `configureSearchDefaults` |
| `src/daemon/resolve.ts` | 修改 | 委托 `resolveCli`（不再自带顺序），靠 `searchDefaults()` 兜底；失败文案带 `tried` |
| `src/tools/doctor-tools.ts` | 修改 | `PROBE_LIMIT 24 → 48`；`ProbeView` / `PersistedView` / `SearchView`；`searchView` / `toPersistedView`；`buildValue` 输出 `search`/`persisted`；三个新参数 + 输出 schema |
| `scripts/verify-doctor.mjs` | 修改 | 场景 13-18：写盘/冷启动复用/`rediscover`/换根恢复/doctor 回显/按次覆盖/`cli-parent` 不得抢在配置根前/`rediscover` 绕过缓存 |
| `README.md` | 修改 | 探测顺序表、环境变量表、优先级表、根走查示例与预算、「命中之后会被记住」整节 |
| `cordis.patch.yml` | **不改** | 只作为文档示例出现（§2.2） |
| `src/workbench/routes.ts` / `routes-settings.ts` | **未做** | 把 `search`/`persisted` 透传到面板；本设计只记录为后续项 |

---

## 8. 附带修复：修复片段里的行名（`src/env/fixes.ts`）

旧稿说「`fixes.ts` 有五处写死 `name: dsh-cocos-workbench`（:138 / :162 / :186 / :227 / :255），建议三条改法」。
**这件事已经落地**，现在描述的是实现。

### 8.1 问题

修复建议要往用户的 `<profile>/cordis.patch.yml` 里粘一段 YAML。loader 要求行里的 `name:`
等于**实际安装的包名**。当时本机装的是改名后的 `dsh-cocos4`，写死本包 `package.json` 的 `name`
会让用户粘进去就被拒（`no such package`）。

### 8.2 实现（四个符号）

| 符号 | 位置 | 作用 |
| --- | --- | --- |
| `parsePatchRows(text)` | `src/env/fixes.ts:107-124` | 从 patch 文件里抽 `- id:` 与其后首个 `name:`。**不做完整 YAML 解析**：手改过的 patch 文件正是严格解析器会整份拒绝的输入，而这里只需要两个标量 |
| `effectiveProfileRow()` | `:135-153` | 先找 `name === 'dsh-cocos-workbench'`，否则找以 `dsh-cocos` 开头的；命中 → `{id, name, derived:true}`；读不到/读失败 → `{id:'cocos4', name:null, derived:false}` |
| `rowHeader(row)` | `:162-166` | `name === null` 时只给 `- id: <id>`，否则给 `- id:` + `  name:` 两行 |
| `rowNameNote(row, hint)` | `:173-178` | `derived` 时返回 `undefined`（没什么可说的）；否则提示用户填**实际安装的包名**，并明说 `dsh-cocos-workbench` 只对未改名的安装正确 |

`name: null` 的设计取舍（注释 `:74-82` 原文）：本包自己的 `name` **不是安全猜测**——
片段省掉一行是不完整，编一行是加载时被拒。两害相权，选「省掉 + 明确提示」。

五个调用点各自取一次 `effectiveProfileRow()` 再拼 `rowHeader()`：
`:234`（缺 Node）、`:257`（ABI 不符）、`:284`（缺 CLI，同时给 `cliPath`+`enginePath`）、
`:327`（缺 Engine）、`:372`（engine 源文件缺失）。

### 8.3 顺带记录：**没有**「配查找根」的修复建议

旧稿的改动面表里有一行「`fixes.ts` 新增『配查找根』的 guidance fix」。**未实现**。
现状：`src/env/fixes.ts` 全文没有 `searchRoots` 相关片段，只有 `:33` 一句注释提到 `cocos-env.json`。
理由（事后看是对的）：全 miss 时的错误文案（§6.2）已经把 `searchRoots` / `COCOS_SEARCH_ROOTS`
提示写在 `resolver` 的错误里，再在 fixes 里给一段 YAML 是重复；而且查找根**不是**缺 CLI/缺 Engine 的
必答项——配 `cliPath` 往往更直接。

---

## 9. 本设计**不**覆盖的两件事（必须与定位逻辑分开）

| # | 现象 | 证据 | 为什么不在本设计内 |
| --- | --- | --- | --- |
| 1 | 插件根本没被加载 | profile 的 `node_modules` 只有改名后的旧构建；源码树没有 `lib/` | 属**打包/发布**问题：源码没编译、包名不一致。探测链再完美也不会跑，因为入口没被 require |
| 2 | 11 个 `cocos_*` 工具默认不可见 | profile 行 `hidden: true` | 属**配置意图**问题。`hidden` 是显式选择（省 token），不是缺陷；要可见就 `/cocos on` 或改 `hidden: false` |

两条都不是「定位方案」能修的，写在这里是为了让后来者不再把「探测不到」全部归给探测链。

`hidden: true` 与本次改造有一个**交互点**值得记住：`searchRoots` / `searchDepth` / `rediscover`
是插件配置项，改它们要动 profile 行；而 `cocos_doctor` 的三个同名**按次参数**（§6.3）不需要改 profile，
在工具被 gate 屏蔽时反而是唯一可用的调试入口（前提是已 `/cocos on`）。

---

## 10. 实施顺序与验收基线

### 10.1 落地顺序（P1 → P4，即实际提交顺序）

| 步 | 内容 | 验收点 |
| --- | --- | --- |
| P1 | `search-roots.ts`（走查器 + 根组装）+ `types.ts` 的 `SearchRoot`/`SearchTrace`/`Attempt` 扩展 | 纯函数可单测：多根有序、去重、跨盘不越界、预算 `truncated` |
| P2 | `cli.ts` / `engine.ts` 接走查器；删除 `derivedSiblings` / `MAX_WALK_UP`；Engine 的 `<cli>/../engine-src` 降级为 `cli-parent` 隐式根；`skipped` attempt | 全 miss 时 `engine.attempts` 不再为空；配 `searchRoots` 时 Engine 会走查 |
| P3 | `persist.ts` + `profile.ts` + `search-settings.ts`；resolver 读写与 `nextEntries`/`statusFor` | 冷启动第二次复用记录；删文件后重走；写失败只 warning |
| P4 | `doctor-tools.ts` 的 `search`/`persisted` 输出与三个按次参数；`index.ts` 的 Config；`fixes.ts` 行名；README | `cocos_doctor` 能回显根、走查量、记录状态 |

### 10.2 回归基线（**任何改动都不得打破**）

在 profile 里同时配好 `cliPath` 与 `enginePath` 的机器上：

```text
resolveEnvironment({ refresh: true }) →
  ok: true
  errors: []
  cli.source:    'config'      cli.version:    '0.2.0-beta.2'
  engine.source: 'config'      engine.version: '4.0.0-beta.2'
  requiredFilesPass: true
  toolchain.complete: true
  warnings: [仅 engine-sdk.json 缺失导致的 revision = null 一条]
```

这条基线是「新增的搜索能力不得干扰显式配置」的唯一可执行证据。它同时验证了：
显式覆盖仍在第 1 级、`persisted` 阶段不会在覆盖命中后执行、走查阶段被完全跳过。

### 10.3 `scripts/verify-doctor.mjs` 的场景（13-18 为本改造新增）

脚本用 `// ── <编号>. <标题>` 的分节注释组织，下表按**标题**定位（行号随实现演进而漂移，标题不漂）。

| 场景 | 分节标题 | 断言 |
| --- | --- | --- |
| 13 | `13. Global search roots: walk, remember, reuse` | 配 `searchRoots` → 走查命中 → 写盘 → 第二次冷启动复用 |
| 14 | `14. A remembered checkout that disappeared falls back to the walk` | 记录里的 checkout 被删 → 回落到走查 |
| 15 | `15. The doctor exposes the same facts` | `cocos_doctor` 回显 `search` / `persisted` 同一批事实 |
| 16 | `16. Per-call search overrides` | 按次 `searchRoots` / `searchDepth` / `rediscover` 覆盖配置 |
| 17 | `17. The CLI's parent is a walk root, not a stage of its own` | CLI 的父目录是**走查根**，不是独立阶段（配了 `searchRoots` 时不得抢先） |
| 18 | ``18. `rediscover` also has to bypass the snapshot cache`` | `rediscover` 必须绕过**快照缓存**，而不只是绕过记录 |

另有两条既存场景与本改造直接相关：`11. The resolver explains an empty engine probe list`（缺陷 (a) 的回归）
与 `9b. The snippet names the row that actually exists`（§8 的回归）。

> 想核对具体行号时用 `grep -n "── 1[3-8]\." scripts/verify-doctor.mjs` 现场取，不要在文档里钉死数字。

### 10.4 仍待处理的文档项

1. `README.md` 有三处把 `COCOS_SEARCH_ROOTS` 写成「`;` 或 `,` 分隔」：`:352`、`:1657`（表格行），
   实现只认 **win32 `;` / 其他 `:`**（`src/env/search-roots.ts:103`），不认逗号。
   同一处还写「优先级更高」，方向也是反的：`configuredRoots()`（`src/env/search-roots.ts:148-163`）
   先 push `config.searchRoots` 再 push 环境变量，所以**插件配置的根排在前面、优先级更高**，
   环境变量是**追加**。属 README 文案待修，不影响代码（本文 §2.3 按实现写）。
2. `src/index.ts:82` 的 JSDoc 写 `COCOS_SEARCH_ROOTS` 是「JSON array or `;`-separated」，同样漏了
   POSIX 的 `:` 分隔符。本文 §2.1 引用该 JSDoc 时按原文照录（它是现状的一部分），正确行为以 §2.3 为准。

---

## 11. 风险与取舍

| # | 风险 | 现状与对策 |
| --- | --- | --- |
| 1 | **模块级可变默认值是进程全局状态**：`configureEnvironmentDefaults` / `configureSearchDefaults` 一旦写入就影响后续所有调用 | 这是刻意设计（daemon 在工具之前自己调 `resolveCli`，拿不到调用方参数）。代价是测试必须显式 `resetSearchDefaults()` 并复原 environment defaults——`scripts/verify-doctor.mjs` 场景 17 开头那段注释（`Earlier scenarios load the plugin with …`）就是踩过这个坑后加的 |
| 2 | 记忆可能把**次优 checkout** 钉住 | 三条退路：`rediscover: true`、删 `cocos-env.json`、改任一缓存键。且写盘范围已收窄到「显式根 + workspace」，隐式根命中不留痕迹 |
| 3 | 走查预算耗尽（`truncated: true`）时是**静默少找** | `SearchTrace.truncated` 与 `search.truncated` 直接暴露在 doctor；默认 6 层 / 96 目录 / 256 判定对真实工作区足够（工作区深度通常 ≤ 4） |
| 4 | **跨盘只能靠多个根** | `dirname` 在卷根自收敛（`parent === dir` 即停），永不跨卷——这是刻意的：枚举驱动器既慢又不该由一个构建插件做。跨盘请配多个 `searchRoots` |
| 5 | profile 目录**不可写**（只读挂载、权限） | 原子写失败降级原地写（`'direct'`），再失败记 `'failed'` 且**只进 warning**；解析结果不受影响（注释：只读 profile 不该让 doctor 挂掉） |
| 6 | `cli-parent` 仍是「插件兄弟」的另一种形式 | 它现在排在**所有配置根之后**（这是本次的核心修复），但当用户一个根都没配时，它依然是第一顺位的隐式根之一。真实布局下这正是想要的（checkout 与 engine 相邻），所以不额外限制 |
| 7 | `ambient = false`（钉死 `pluginRoot`）时隐式根全部退出 | 隔离探测（测试、脚本、假布局）依赖这个行为：机器恰好长什么样不该污染假设布局的答案。代价是「从任意 cwd 跑」的场景需要显式配根 |

### 取舍总结

- **宁可多走几层，也不写死路径**：全文没有机器专属字面路径，所有根都从配置、环境变量或真实的模块位置推导。
- **宁可少记，也不错记**：写盘只发生在「下次无法廉价复现」的命中上（显式根 + workspace），
  override / project / cli-derived / 隐式根一律不写。
- **宁可不修，也要说清**：全 miss 时的文案必须逐条点名探过什么、什么根本没探（`skipped`），
  而不是给一句「先修 cliPath」。

---

## 附：本文涉及的文件

| 文件 | 角色 |
| --- | --- |
| `src/env/search-roots.ts` | 根组装 + 统一走查器（新增） |
| `src/env/persist.ts` | `cocos-env.json` 的读/写/校验（新增） |
| `src/env/profile.ts` | profile 目录与 `cordis.patch.yml` 路径（新增） |
| `src/env/search-settings.ts` | 进程级搜索默认值（新增） |
| `src/env/cli.ts` / `src/env/engine.ts` | 两级的阶段顺序与接受判定 |
| `src/env/resolver.ts` | 编排、缓存键、写回、全部文案 |
| `src/env/types.ts` | 类型扩展（§6.1） |
| `src/env/fixes.ts` | 修复片段的行名（§8） |
| `src/tools/doctor-tools.ts` | `cocos_doctor` 的 `search` / `persisted` / `probes` 输出 |
| `src/index.ts` | `Config` 与默认值注入 |
| `scripts/verify-doctor.mjs` | 场景 13-18 |
| `README.md` | 用户文档（探测顺序、环境变量、优先级、根走查、记忆） |

---

*本文按 as-built 修订，与实现不一致处以代码为准。修订前的 6 处过时说法见文首表格。*
