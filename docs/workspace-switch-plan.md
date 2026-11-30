# 工作区级工具开关：把 `/cocos` 迁到 Cocos 工作台

状态：**已实施（0.1.0），待重启宿主做真机确认**。文末「实施记录」写明探针结论、与原计划的差异、验证结果，以及没做的事。下面 §0–§12 是实施前的分析与计划原文，行号指基线 `0.0.4`。

- 基线版本：`0.0.4`
- 现状实现位置：`src/gating/`（gate + ledger + `/cocos` 命令）、`src/index.ts`、`src/prompt.ts`、`src/client.js`、`src/workbench/routes*.ts`
- 约束：全文不含机器专属字面路径，示例统一用 `<WS>`（工作区）/ `<profile>` 占位
- 行号均指基线 `0.0.4` 的源码

---

## 0. 结论先行

1. **可行，而且与现有架构吻合。** 现有 gate 已经是「全量注册 + 每个 agent scope 叠一层 `restrict`」，开关本身只是一个「决策来源」。本方案把决策来源从「会话内存（WeakMap）」换成「工作区持久记录」，遮挡机制一行不动。
2. **「默认关闭」不需要新机制。** `config.hidden` 已经存在，只是缺省值为 `false`；翻转缺省值即得默认关闭。
3. **「按工作区」的键有现成来源。** 宿主会话头上有 `cwd`（`@deepseek-ai/dsh-session` 的 `lib/types/types.d.ts:52`，`readonly cwd?: string`），工作台的项目选择器已经在用它（`src/workbench/routes-project.ts:137-197` 的 `resolveRoot`）。
4. **有一处设计定案需要你点头修订。** `scripts/verify-workbench.mjs:553-557` 断言「client bundle 永不碰 gate」，对应设计 §12「工作台入口与工具层互不影响」。工作台要承载开关，这条要放宽为「client 不 import gating 模块、入口不随开关消失」。
5. **这是一次破坏性变更。** 升级后所有工作区默认没有 13 个工具，必须先去工作台开一次。建议版本号升 `0.1.0`。
6. **动代码前先做 4 个探针**（§6）。最关键的一条：你实际用法下，两个工作区的会话 `header.cwd` 确实不同。这条不成立，整个「按工作区」就要换键。

---

## 1. 现状

### 1.1 开关现在怎么工作

| 部件 | 位置 | 做什么 |
|---|---|---|
| 工具注册 | `src/index.ts:233-268` | 13 个工具无条件全量注册，最后 `gate.markReady()` |
| gate | `src/gating/gate.ts:115-389` | 每个 agent 在 `agent.ctx` 上叠 `restrict({ deny: 13 个名字 })`；监听 `agent/created`、`agent/disposed`、`agent/pre-step`、`tools/change` |
| 决策 | `src/gating/gate.ts:142-190` | `decisionFor(agent)`：非子 agent 读自己的 ledger，没有记录就用 `config.hidden`；子 agent 沿 `parentSession` 上溯到父 |
| ledger | `src/gating/ledger.ts` | `WeakMap<agent, {mode}>`——**按会话、只在内存、重启即忘** |
| 命令 | `src/gating/command.ts` | `/cocos [status \| on \| off [--stop] \| reset]`，经 `ctx.inject(['commands'])` 子 fiber 注册；写 ledger 后 `gate.reapply()` |
| 提示 | `src/prompt.ts:255-266` | section 无条件注册，`text` 是 provider：`isHidden(scope) ? '' : 正文` |

缺省值：`config.hidden` 不写就是 `false`，即**默认可见**（`src/index.ts:173`、`README.md:293-307`）。

### 1.2 工作台现在怎么工作

| 部件 | 位置 | 做什么 |
|---|---|---|
| 入口与面板 | `src/client.js:2011-2085` | 右栏 tab（`sidebarRightTabs.register` + `slots.inject('sidebar.right.pane.tab')`），`keepMounted: true`，`inject: (sessionId) => ({ sid, t })` |
| Host 路由 | `src/workbench/routes.ts:661-702` | `/state`、`/project`、`/run`、`/settings`、`/assets`，统一经 `defineRoute`：DSH 访问校验 → 方法 → 回环 |
| 工作区解析 | `src/workbench/routes-project.ts:137-197` | `resolveRoot(ctx, sid)`：`sessions.get(sid)` → `workingDirectory.get(session)`（宿主从 `session.header.cwd` 投影）→ `defaultDirectory`（进程 cwd）→ 无。**模块私有，没有导出** |

### 1.3 现状与新需求的差距

| 需求 | 现状 | 差距 |
|---|---|---|
| 入口在工作台 | 只有 `/cocos` 命令 | client 没有开关 UI，Host 没有对应路由 |
| 默认关闭 | 默认可见 | 翻转 `hidden` 缺省值 |
| 状态按工作区持久 | 按会话、只在内存 | 换存储 + 换键 |
| 不污染会话上下文 | 可见时每步带约 9–10 KB schema + 28 行提示（`README.md:231`） | 默认关闭后，未开启的工作区不再带入 |

---

## 2. 需求拆解

- **R1 入口**：开关在右栏「Cocos 工作台」tab 内，不再靠对话命令。
- **R2 默认关闭**：没开过的工作区，13 个工具和 Cocos 提示段都不出现。
- **R3 按工作区记忆**：工作区 A 开过 → A 的所有会话（含新会话、重启后）可见；工作区 B 没开 → B 的会话没有工具；A、B 互不影响。
- **R4 目的**：不给不做 Cocos 的会话塞工具 schema 和提示。

---

## 3. 目标设计

### 3.1 决策链

```
有效可见性(agent) = store[ key(workspaceOf(agent)) ]  ??  config.hidden（缺省 true）

workspaceOf(agent) = agent.session.header.cwd
                   └ 没有（例如子 agent）→ 沿 parentSession 取父 agent 的 cwd
                                    └ 还没有 → 「无法确定工作区」→ 按隐藏处理（fail-closed）

key(path) = normalize → 统一斜杠 → 去尾斜杠 → 小写     （与 routes.ts:504-508 的 samePath 同规则）
```

### 3.2 数据流

```
┌─ 右栏 Cocos tab（client.js）───────────────────────────────────┐
│  [ Cocos AI 工具   ○ 关 / ● 开 ]   [ 停止引擎 ]                 │
└──────────────┬────────────────────────────────┬─────────────────┘
   GET /state?sid=<会话id>                 POST /tools { sid, enabled }
               │                                    │
┌──────────────▼────────────────────────────────────▼─────────────────┐
│ Host 路由（defineRoute：DSH 访问校验 → 方法 → 回环）                   │
│   sid → sessions.get(sid) → header.cwd → key                         │
│   读：store.lookup(key)             写：store.write(key, enabled)     │
│                                             │                        │
│                                             ▼                        │
│                                   gate.reapply()  ← 全量重算每个 agent│
└──────────────────────────────────────────────┬────────────────────────┘
                                               ▼
   agent/pre-step、tools/change ──► decisionFor(agent) ──► restrict / 撤销
   提示装配 ──► gate.isHidden(scope) ──► 正文 / 空串
```

### 3.3 持久化

文件：`<profile>/cocos-switch.json`。目录由 `src/env/profile.ts` 的 `profileDirectory()` 给出，与 `cocos-env.local.json` 同目录。

```json
{
  "version": 1,
  "workspaces": {
    "e:/work/game-a": true,
    "e:/work/game-b": false
  }
}
```

- 记录的是**显式布尔**；未记录 = 跟随 `config.hidden`。要能存 `false`，是为了让「默认可见」配置下也能表达「这个工作区关掉」。
- 写入沿用 `src/workbench/settings.ts:359-371` 的做法：`.tmp` + rename，写后回读校验。
- 宿主没有导出 `DSH_PROFILE_DIR` / `DSH_HOME`（`profileDirectory()` 返回 `scope: 'none'`）时退化为内存态并打一条 warning，与 `cocos_configure_env` 现有的降级一致。

### 3.4 Host 接口变化

`src/gating/types.ts`

```ts
export type GateSource = 'workspace' | 'config'      // 原 'session' 删除

export interface GateDecision {
  readonly hidden: boolean
  readonly source: GateSource
  /** 规范化后的工作区键；null 表示无法确定工作区。 */
  readonly workspace: string | null
}
```

`src/gating/gate.ts`

```ts
interface AgentLike {
  readonly ctx?: { get?: (name: string) => unknown; readonly tools?: unknown }
  readonly session?: {
    readonly header?: {
      readonly id?: string
      readonly origin?: string
      readonly parentSession?: string
      readonly cwd?: string          // 新增
    }
  }
}

interface Gate {
  applyToAgent(agent: unknown): void
  release(agent: unknown): void
  reapply(agent?: unknown): void
  decisionFor(agent: unknown): GateDecision
  isHidden(scope: unknown): boolean
  defaultMode(): GateMode
  markReady(): void
  dispose(): void
  // setMode(agent, mode) 删除：不再有「按会话记录」，写入只走 store + reapply()
}
```

新增 `src/gating/store.ts`

```ts
/** 路径 → 规范化键。 */
export function workspaceKey(path: string): string
/** 读一个工作区的显式记录；undefined = 未记录，跟随 config。 */
export function lookup(key: string): boolean | undefined
/** 写一个工作区的记录并落盘。 */
export function write(key: string, enabled: boolean): void
```

`src/index.ts`：`hidden: config.hidden !== false`（缺省隐藏）；`installWorkbenchRoutes(scoped, gate)` 多传一个 gate。

### 3.5 路由

| 路由 | 请求 | 响应 | 说明 |
|---|---|---|---|
| `GET /state?sid=` | 现有，新增可选 `sid` | 现有字段 + `tools` | `POST /project` 复用同一个 `statePayload()`，响应也带 `tools`；没带 `sid` 时 `workspace` 为 `null` |
| `POST /tools` | `{ sid?: string, enabled: boolean }` | 同 `/state` | 写 store → `gate.reapply()` → 返回新状态（省一次往返，沿用 `POST /project` 的做法） |
| `POST /engine/stop` | `{}` | `{ stopped: number, text: string }` | `reclaimEngines()` + `describeReclaim()`，取代 `/cocos off --stop` |

`tools` 字段：

```ts
interface WorkbenchToolsView {
  readonly enabled: boolean
  /** 规范化后的工作区键；null = 无法确定。 */
  readonly workspace: string | null
  readonly source: 'workspace' | 'config'
  /** `workspace` 为 null 时说明原因，面板原样显示。 */
  readonly reason?: string
}
```

新增错误码：`tools.no-workspace`（409：会话没有工作区，无法开启）、`tools.write-failed`（500）。按 `src/workbench/routes.ts:19-26` 的约定要同时加进 `WB_CODES`、`STATUS_BY_CODE`，以及能产生它的路由模块里的 `statusForCode()`。

路由组注册顺序（`routes.ts:670-676`）加一组 `['tools', registerToolsRoutes]`。

**为什么叫 `/tools` 而不叫 `/gate`**：`verify-workbench.mjs:555` 的正则是 `/isHidden|\bgating\b|\bgate\b|GOVERNED_TOOLS/`，client 里只要出现 `gate` 这个词就红。路由用 `/tools` 命名、client 不出现这几个词，这条断言可以原样保留——它真正守护的「client 不 import gating 模块」依然成立。

### 3.6 客户端

位置：`WorkbenchPage` 顶栏（`src/client.js:824-853`）下方、tabs 之上，新增一条常驻 bar `cw-tools-bar`，三个视图（参数 / 资源 / 预览）下都能看到。

| 状态 | 显示 |
|---|---|
| 关闭（默认） | 醒目卡片：「Cocos AI 工具未开启。开启后，本工作区的会话可以调用 13 个 `cocos_*` 工具。」+ [开启] |
| 开启 | 一行：「Cocos AI 工具已开启（本工作区）· 对正在进行的会话从下一步生效」+ [关闭] + [停止引擎] |
| 无法确定工作区 | 「无法确定本会话的工作区，暂不能开启。」+ 原因 |
| 请求失败 | 现有错误条 |

行为：

- `sid` 变化时重新 `GET /state?sid=`（`keepMounted` 的 tab 切换会话会换 `sid`）。
- 点击后用响应直接 `setState`，不二次拉取。
- `POST /tools` 进行中按钮 disabled。
- `sid` 失效（tab 保活、原会话已关）时的兜底由 §6 的 V3 决定：要么 Host 侧沿用 `routes-project.ts:213-244` `activeSessionWorkspace()` 的思路，要么直接回 `tools.no-workspace`。
- 文案加进 `COPY`（`src/client.js:62-66`），沿用现状「zh/en 同一份中文文案」，本次不做 i18n。

### 3.7 `/cocos` 命令与 `--stop`

- `src/gating/command.ts` 整个删除；`src/index.ts:177-178` 两行删除。
- `src/reclaim.ts` 保留，改由 `POST /engine/stop` 调用。`README.md:2237-2239` 的约定「回收回调必须延迟求值」——在路由 handler 里调用天然满足。
- `package.json` 的 `devDependencies.@deepseek-ai/dsh-commands`：命令删除后只有验证脚本还会用它，脚本改写完再评估是否移除。

---

## 4. 现状 → 目标

| 维度 | 现在（0.0.4） | 目标 |
|---|---|---|
| 入口 | `/cocos on \| off \| reset \| status` | 右栏 Cocos tab 内的开关 |
| 作用域 | 会话（WeakMap，内存） | 工作区（规范化 cwd，持久） |
| 默认 | 可见 | 隐藏 |
| 重启后 | 回到默认 | 记住 |
| 同工作区的另一个会话 | 不受影响 | 下一步同步（`reapply()` 全量重算） |
| 子 agent | 沿 lineage 继承父的 ledger | 同一工作区天然一致；lineage 只用来补 cwd |
| 杀引擎 | `/cocos off --stop` | 工作台 [停止引擎] 按钮，与开关分离 |
| 提示段 | 随工具同步 | 不变 |

---

## 5. 需要你确认的决策

| # | 决策 | 推荐 | 备选 | 推荐理由 |
|---|---|---|---|---|
| D1 | 开关状态存哪 | `<profile>/cocos-switch.json`（profile 级文件，按工作区路径分键） | `<WS>/.dsh/cocos-workbench.json`（写进工作区） | 不往用户项目里写文件（项目里的 `package.json`、`settings/` 是引擎拥有的，已有教训）；与 `cocos-env.local.json` 同目录同机制。代价：换机器 / 换 profile 不跟随 |
| D2 | `/cocos` 去留 | 彻底移除 | 保留为兼容别名，改读写 store | 「移到」的字面意思；两个入口就是两处要同步的语义 |
| D3 | 关闭开关是否顺带杀引擎 | 不杀；工作台单独给 [停止引擎] | 关闭即杀 | 沿用现有分离：隐藏便宜随时切，杀进程贵（下次 20–30 s 冷启动，`README.md:276-277`） |
| D4 | 默认值翻转的兼容 | 翻转 `hidden` 缺省为 `true`，版本升 `0.1.0` | 新增 `defaultVisible` 键、废弃 `hidden` | 不新增配置键；显式写了 `hidden: false` 的用户行为不变（全局可见，开关初始显示「开」） |
| D5 | 修订设计 §12 的断言 | 接受：`verify-workbench.mjs` §10.10 放宽为「client 不 import gating、入口不随开关消失」 | 放弃 R1，开关留在命令行 | 「工作台入口不随开关消失」的原意保留；只是「client 不碰 gate」放宽为「client 只经 HTTP 路由读写」 |
| D6 | 同工作区多窗口的 UI 同步 | 最终一致：`sid` 变化 / 窗口聚焦时刷新 | 2 s 轮询 `/state` | 开关是低频操作，轮询白耗请求；工具表本身由 `reapply()` 同步到位，UI 滞后只是显示问题 |
| D7 | 没有工作台的宿主（无 `webServer`）怎么开 | 文档写明用 `hidden: false`，不另做入口 | 无 `webServer` 时才注册 `/cocos` | 你用的是 Web GUI，主路径不受影响；为边缘宿主保留命令会让 D2 失去意义。**这一条请特别确认** |

---

## 6. 未验证假设与前置探针

以下都是**未在宿主上验证**的假设。动代码前先跑探针，结论写回本节。

| # | 假设 | 为什么关键 | 探针 |
|---|---|---|---|
| V1 | 你实际用法下，两个工作区的会话 `header.cwd` 不同 | 这是「按工作区」的键。若所有 Web GUI 会话的 cwd 都是 `dsh-web` 进程目录，开关会退化成全局 | 临时在 `/state` 响应里带出 `sessions.list()` 各会话的 `header.cwd`；在两个不同目录各开一个会话，对比 |
| V2 | 子 agent 的 session header 带 `cwd`，或能沿 lineage 取到父的 | 决定 `workspaceOf()` 是否需要 lineage 回退 | 主会话里 spawn 一个子 agent，打印子 agent 的 `session.header` |
| V3 | `keepMounted` 的 tab 切换会话时 `sid` 会更新；陈旧 `sid` 的表现 | 决定开关读取的兜底 | 开两个会话，来回切右栏 tab，观察 `props.sid` 与 `sessions.get(sid)` |
| V4 | 宿主导出了 `DSH_PROFILE_DIR` 或 `DSH_HOME` | 决定持久化能否落盘 | 在路由响应里带出 `profileDirectory()` |

V1 不成立时的退路：客户端用 `uiWorkspace` 取当前工作区随请求发送，Host 以它为键（需校验是绝对路径且存在）；或者把键换成「当前选中的 Cocos 项目」。

---

## 7. 实施步骤

每一步都有验证判据，做完一步跑一次。顺序刻意安排成**先改语义、后改入口**：第 1–2 步做完就已经满足 R2 / R3 / R4，第 3 步才动 UI。验证脚本的改写跟着各自的步骤走，不留中间态的红灯。

| 步 | 做什么 | 改动文件 | 验证判据 |
|---|---|---|---|
| 0 | 跑 V1–V4 探针，结论写回 §6 | 无（临时日志） | 四条假设各有「成立 / 不成立」的实测输出 |
| 1 | 新增 store；gate 决策改读 store；删 `ledger.ts`、`command.ts`；翻转 `hidden` 缺省；同步改写 `verify-gating.mjs` | `src/gating/store.ts`（新）、`gate.ts`、`types.ts`、`command.ts`（删）、`ledger.ts`（删）、`index.ts`、`scripts/verify-gating.mjs` | `npm run typecheck` 绿；`npm run verify:gating` 全绿 |
| 2 | `/state` 加 `tools` 字段与 `?sid`；新增 `POST /tools`、`POST /engine/stop`；`gate` 传入路由；`verify-reclaim.mjs` 改走新路由 | `src/workbench/routes.ts`、`routes-tools.ts`（新）、`types.ts`、`index.ts`、`scripts/verify-reclaim.mjs`、`scripts/verify-workbench.mjs` | `verify:reclaim`、`verify:workbench` 全绿；`curl` 三条路由：未授权被 `requestRejection` 拦、错方法 405、非回环 403 |
| 3 | client 加开关 bar | `src/client.js`、`scripts/verify-workbench.mjs` | `verify:workbench` §10.10 仍绿；新增 UI 断言：关闭态有「开启」按钮 → 点击 → `/state` 的 `tools.enabled === true` → 同工作区另一会话的工具表出现 13 个 |
| 4 | 文档、locale、版本 | `README.md`、`locale/*.json`、`package.json` | `verify:locale` 绿；`npm run verify` 全绿 |

### 7.1 `verify-gating.mjs` 改写清单（现 71 条）

| 组 | 现在断言 | 处理 |
|---|---|---|
| 0 | `names.ts` 是单一真相 | 保留 |
| 1 | 默认可见 | **反转**：默认隐藏，`source === 'config'` |
| 2/3/5 | 经 `/cocos` 开关单会话 | 改为经 store 写入：开启后该 agent 工具表 13 个、提示段非空 |
| 4 | 两个会话不共享决策 | 改为：**两个工作区**不共享；新增**同工作区两个会话**共享 |
| 6 | `agent/pre-step` 交回 waterfall | 保留 |
| 7 | `hidden: true` 时新会话隐藏 | 改为 `hidden: false`（显式可见）时未记录的工作区可见 |
| 8 | 提示段跟随决策 | 保留 |
| 9/10 | 子 agent 继承父决策 | 保留（fixture 给子 agent 配与父相同的 `cwd`） |
| 11 | 先 spawn 后翻父，子跟随 | 保留 |
| 12 | 子 agent `/cocos on` 不能绕过父 | 删除（无命令；子 agent 与父同工作区，天然一致） |
| 13 | fork / resume 会话自己决定 | 改为：fork 出的会话带相同 `cwd` → 跟随同一工作区 |
| 13′ | `--stop` 参数解析（6 条） | 删除，逻辑随 `command.ts` 走 |
| 新增 | 持久化往返 | 写入 → 新建 gate 实例读同一 profile → 决策不变 |
| 新增 | 无 cwd 的 agent | `hidden: true`、`workspace: null`、不抛 |
| 新增 | 路径键归一 | `E:\A\`、`e:/a`、`e:/a/` 落到同一个键 |

fixture 要点：agent 的 `session.header` 加 `cwd`；`DSH_PROFILE_DIR` 指向临时目录，每个用例隔离。

### 7.2 其它脚本

- `verify-reclaim.mjs`（15 条）：第 3、4 步的触发从 `/cocos off`、`/cocos off --stop` 改为「关闭开关」、`POST /engine/stop`，断言不变（关开关不杀、停止引擎杀、再调重新拉起）。
- `verify-workbench.mjs`：§10.10 断言本体保留；补一条「`sidebarRightTabs.register` 的调用不依赖 `tools` 状态」；状态表若枚举了 `/state` 的键，要加 `tools`。
- `verify-prompt.mjs`、`verify-load.mjs`：Grep 显示不依赖命令，预计不用动，跑一遍确认。

---

## 8. 影响面

| 文件 | 改动 |
|---|---|
| `src/gating/store.ts` | 新增 |
| `src/gating/gate.ts` | `decisionFor` 改读 store；`AgentLike` 加 `cwd`；删 `setMode`、`ownMode` |
| `src/gating/types.ts` | `GateSource`、`GateDecision` |
| `src/gating/ledger.ts` | 删除 |
| `src/gating/command.ts` | 删除 |
| `src/index.ts` | `hidden` 缺省；传 gate 给路由；删命令注册 |
| `src/workbench/routes.ts` | `statePayload(sid)` 加 `tools`；注册 `tools` 路由组；`STATUS_BY_CODE` |
| `src/workbench/routes-tools.ts` | 新增 |
| `src/workbench/types.ts` | `WorkbenchToolsView`、`WB_CODES` 两个新码 |
| `src/client.js` | `COPY` 新文案；`cw-tools-bar` 样式；开关组件 |
| `scripts/verify-gating.mjs`、`verify-reclaim.mjs`、`verify-workbench.mjs` | 见 §7 |
| `README.md` | 第 12–24 行状态段；229–335「会话级开关」→「工作区级开关」；1020–1038 工作台与开关的关系表；2206–2242 设计约定；2554–2567 排障表；477–495 目录树；668、676 验证清单 |
| `locale/zh.json`、`locale/en.json` | 描述补一句「需在工作台开启」 |
| `package.json` | 版本 `0.1.0`；评估移除 `@deepseek-ai/dsh-commands` |

不动的：13 个工具的注册点、`names.ts`、`prompt.ts`、`reclaim.ts`、`applying` 重入保护、`agent/pre-step` 的 `return next()`。

---

## 9. 验收标准

1. 全新 profile 安装后，任意工作区的会话里 `cocos_*` 工具数为 0，系统提示里没有 Cocos 段。
2. 在工作区 A 的工作台点「开启」→ A 正在进行的会话下一步出现 13 个工具；重启 DSH 后仍是开启。
3. 工作区 B 的会话仍然是 0 个。
4. 在 A 点「关闭」→ A 的会话下一步回到 0 个。
5. 输入 `/cocos on` 被当作普通聊天文本，不再是命令。
6. `npm run verify` 与 `npm run verify:all` 全绿。

---

## 10. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| V1 不成立（cwd 不区分工作区） | 整个方案换键 | 第 0 步先验证；退路见 §6 末 |
| 升级后工具「消失」 | 用户以为插件坏了 | 版本升 `0.1.0` + README 顶部迁移说明；工作台关闭态是醒目卡片，不是一个小图标 |
| 工作台是会话级 tab，没会话就打不开 | 无法在会话外预先开启 | 接受：开一个会话 → 右栏开工作台 → 开启，之后该工作区所有会话生效 |
| `keepMounted` 的陈旧 `sid` | 读到错误的工作区或 409 | V3 验证后决定兜底 |
| 同一目录经符号链接 / 网络盘映射出现两个键 | 需要开两次 | 已知限制，文档写明 |
| profile 目录不可写 | 退化为内存态 | warning 日志 + 面板提示 |
| 无 `webServer` 的宿主没有开关入口 | 工具永远隐藏 | D7 |

---

## 11. 备选与退路

- **方案 B（最小改动）**：只做第 0–2 步，保留 `/cocos`（改读写 store），不碰 client。满足 R2 / R3 / R4，不满足 R1。如果第 0 步发现 V1 / V3 有硬伤，先落 B，UI 另议。
- **方案 C**：开关粒度用「当前选中的 Cocos 项目」而不是工作区。更贴近「这个项目要做 Cocos」，但项目可以是工作区的子目录，且没选项目时无法开启。不推荐，除非你明确想按项目管。

---

## 12. 明确不做

- 不改「全量注册 + `restrict`」的遮挡方式，不用 `guard()`。
- 不做按会话的临时覆盖：开关只属于工作区。
- 不做多根工作区。
- 不做 client 的 i18n。
- 顺带发现、本次不处理：`gate.ts:124`、`types.ts:31`、`routes.ts` 多处注释仍写「eleven」，实际是 13 个。

---

## 13. 实施记录（2026-11-30）

### 13.1 探针结论

| # | 假设 | 结论 | 证据 |
|---|---|---|---|
| V1 | 不同工作区的会话 `header.cwd` 不同 | **成立** | 本机 19 个工作区目录、942 个会话头，没有一条缺 `cwd`；每个目录对应唯一的工作区路径 |
| V2 | 子 agent 带 `cwd` 且与父一致 | **成立** | 414 个子 agent 全部带 `cwd`，与父逐个比对 0 个不一致 |
| V3 | `keepMounted` 的 tab 切换会话时 `sid` 会更新 | **未验证**（需要真机 GUI）。路由侧已按最坏情况处理：`sid` 解析不出就回 409，不退回默认目录 | — |
| V4 | 宿主能给出一件事：`profileContext.dir` 优先于环境变量，且有对照文件证明没读环境变量那条路径的文件 | **成立**，但前提比计划里写的更具体 | `boot()` 自己不提供 `profileContext`，是 launcher 经 `prepare` 挂上去的；`DSH_PROFILE_DIR` / `DSH_PROFILE` 是宿主注入到 *shell 调用*的环境，主进程里不一定有（`ctx.shellEnv.collect`）。`verify:dsh` 在真实 Loader 下用两份互为对照的记录文件钉住了「先问宿主、再看环境变量」 |

顺带实测到的一件事，直接决定了键的写法：同一个工作区的会话头里盘符既有 `E:\` 也有 `e:\`（91 条对 9 条）。不折叠大小写就是两个键。

### 13.2 与原计划的差异

| # | 计划 | 实际 | 为什么 |
|---|---|---|---|
| 1 | 解析不出工作区的 agent 一律按隐藏处理（fail-closed） | 跟随 `config.hidden` | 与「未记录的工作区跟随配置」是同一条规则，不另开特例。缺省配置下两者行为相同；差别只在 `hidden: false`——那正是给没有工作台的宿主留的出口，连工作区都解析不出的会话也该可见 |
| 2 | 目录取自 `profileDirectory()`（环境变量） | 先 `ctx.get('profileContext').dir`，再退回环境变量 | 见 V4 |
| 3 | 新增两个错误码：`tools.no-workspace`、`tools.write-failed` | 只新增 `tools.no-workspace` | 写盘失败时内存已经生效、开关已经重算，回 500 会让面板以为没生效。改成 `persisted: false` + 面板提示「只在本次运行中有效」 |
| 4 | `/state` 的 `tools` 字段含 `enabled` / `workspace` / `source` / `reason` | 多了 `cwd`（原始路径，给面板显示）与 `persisted` | 规范化后的键是小写的，原样给用户看会以为路径被改了 |
| 5 | 共享一个 `workspaceOfSession()`，`resolveRoot` 也改用它 | `resolveRoot` 没动；开关路由自己读 `session.header.cwd` | `resolveRoot` 给项目列表用，需要「退回默认目录」的兜底；开关恰恰不能退回。两者语义相反，合并会让其中一个变错 |
| 6 | 验证脚本改写清单见 §7.1 | 基本按清单落地；`verify-reclaim` 的触发改为 `POST /tools` 与 `POST /engine/stop` | — |

### 13.3 验证结果

都用 DSH 自带的 Node 24 跑（Cocos 原生模块的 ABI）。**「干净副本」= HEAD + 本次改动的文件**，用来隔离同一工作区里另一个会话的在途改动（见 13.4）。

| 脚本 | 结果 | 在哪跑的 | 说明 |
|---|---|---|---|
| `verify:gating` | 75 / 75 | 干净副本 | 原计划 71 条；命令相关断言删除，新增持久化、键归一、路由、降级 |
| `verify:dsh` | 22 / 22 | 干净副本 | 真实 Loader、真实 `tools` 服务下遮挡生效；记录取自 `profileContext.dir` |
| `verify:blank-panel` | 67 / 67 | 干净副本 | 含新增 I 组 16 条（开关 UI 与交互） |
| `verify:prompt` | 41 / 41 | 干净副本 | 加载插件时改传 `hidden: false`（它测的是文案） |
| `verify:load` | 40 / 40 | 干净副本 | |
| `verify:locale` | 31 / 31 | 共享工作区 | |
| `verify:install-root` | 33 / 33 | 共享工作区 | |
| `verify:project-picker` | 145 / 145 | 共享工作区 | GUI 组按惯例 SKIP |
| `verify:wb-assets` | 83 / 83 | 共享工作区 | |
| `verify:workbench` | 99 / 101 | 共享工作区 | 新增的 `tools` 路由组、§10.10 全过；2 条失败是脚本假设引擎在 `<workspace>/engine-src`，本机在固定安装根 |
| `verify:wb-settings` | 80 / 82 | 共享工作区 | 同上，2 条路径假设 |
| `verify:doctor` | 89 / 96 | 共享工作区 | 7 条全是固定安装根的路径假设 |
| `verify:create` | 未完成（exit 13） | 共享工作区 | 引擎路径不存在导致顶层 await 悬空；走的是全局执行路径，不经过开关 |
| `verify:wb-run` | 未完成 | 共享工作区 | `Cannot use Engine SDK at <workspace>/engine-src: ENOENT` |
| `verify:reclaim` | **未运行** | — | 改写完毕，但需要真实引擎，本机路径不满足 |

### 13.4 同一工作区里的并发改动

实施期间，另一个会话在同一个工作区里做「让 agent 安装环境」的优化，改动了这些**不属于本次改动**的文件：`src/gating/names.ts`（加了第 14 个工具名）、`src/tools/fetch-tools.ts`、`src/client.js` 的安装提示词区域（旧文件 1222 行之后）、`package.json` 的 scripts、`scripts/verify-install-prompt.mjs`、`scripts/verify-fetch.mjs`、`docs/cocos-install-session-review-plan.md`。

它带来的一个直接后果：`GATEABLE_TOOLS` 有 14 个名字而 `src/index.ts` 只注册了 13 个时，`tools.restrict()` 会因为未注册名抛错，**所有遮挡都失效**（`verify:gating` 在共享工作区里掉到 36/75）。这是 README 早就写明的约束，不是开关本身的问题——那边把新工具注册上就会恢复。所以在共享工作区里跑出来的红灯，要以 13.3 的「干净副本」结果为准。

### 13.5 没做的事

- **真机 GUI 验证。** 没做。替换已装包必须重启宿主，而宿主正被用户使用；另起一个带 GUI 的实例要动用用户的 profile 与凭据。这两件都没有授权，所以停在这里。面板的渲染与交互是在 `verify-blank-panel` 的真实 bundle + React stub 下验证的（I 组 16 条），**布局、配色、`window` 焦点监听在真实宿主里的表现没有看过**。
- **V3**（`keepMounted` 的 `sid` 行为）同样只能真机验证。
- 没有提交、没有推送、没有发布、没有改用户的 profile。

### 13.6 重启宿主后的自检步骤

1. `npm run build`，按 README「重新安装」重装插件，**重启 DSH**。
2. 随便进一个会话，问模型「你有哪些 `cocos_` 开头的工具」——应该是 0 个。
3. 打开对话右侧栏 → 「开始」面板 → 点「Cocos 工作台」guide 卡片。
4. 顶栏下面应该有一条淡琥珀色的「Cocos AI 工具 · 未开启」卡片，下面写着工作区路径。
5. 点开关。卡片应该变成一行「已开启」，并多出「停止引擎」按钮。
6. 回到对话再问一次——应该有 13 个工具。
7. 重启 DSH，再进同一个工作区的会话——工具还在；换一个工作区的会话——没有。

### 13.7 UX 自审（技能第 5 步；没有另起子代理，自己审的）

| 维度 | 结论 |
|---|---|---|
| 可发现性 | 默认关闭后「工具去哪了」是最大的困惑来源，所以关闭态做成有底色的卡片而不是一个小图标，文案直接说「开启后……可以调用 13 个 cocos_* 工具」。代价是它常驻占一行；开启后底色去掉、收成一行。**真机上这个卡片在右栏的窄宽度下会不会挤，没有看过。** |
| 主流程 | 开 → 下一步可见 → 关 → 下一步隐藏，各一次点击，没有确认弹窗（操作可逆、便宜）。「停止引擎」是独立按钮，误点代价是 20–30 秒冷启动，按钮文案与悬浮提示都写明了。 |
| 反馈 | 点击后按钮禁用、用 Host 的答复直接重画，不再拉一次 `/state`；失败时错误条显示 Host 的 code、原因与下一步，开关保持原状；写不进磁盘时卡片上直接说明「重启后需要重新开启」。 |
| 视觉一致 | 沿用面板现有的做法：中性半透明灰 + `currentColor` + 已有的琥珀 / 绿色状态色，没有引入新的主题变量。**明暗两套主题下的实际观感没有看过。** |
