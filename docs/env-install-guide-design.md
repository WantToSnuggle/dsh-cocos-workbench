# 废弃自动搜索 + 固定安装根 + agent 安装引导

状态：**设计（proposed）**。本轮只出文档，不改任何源码；实现任务照本文执行，落地后以代码为准回写本文。

- 来源链：t1 诊断 → t2/t13 全局查找根方案（已实现）→ 用户决策「放弃自动搜索、改问 agent」→ 本文
- 用户原话（决策依据）：
  - 「用户把源码装在别处就发现不了，但是可以问agent，把地址设置成可配置的，让agent找到并配置就好了。」
  - 「主打一个一切交给agent」
- 三条不可再讨论的决策：
  - **A** 废弃自动逐级上溯查找；探测不到时在面板「已探测到的环境」区块显示按钮「让 agent 安装环境」。
  - **B** 点击后把提示词注入当前会话输入框，**不自动发送**，留给用户确认。
  - **C** 安装根固定 `<DRIVE>:\DSH-Data\cocos\`：优先 `D:`，无 D 盘则按盘符顺序检测其它盘的同名目录。
- 约束：全文不含机器专属字面路径；示例统一用 `<WS>` / `<profile>` / `<DRIVE>` 占位。

---

## 0. 一句话说清这次改什么

把「插件自己到处找」换成「插件只看两个地方，找不到就请 agent 装到固定位置」：

```
① 显式配置 cliPath / enginePath        ← 唯一权威，用户和 agent 都往这里写
② 固定安装根 <DRIVE>:\DSH-Data\cocos\  ← 产品级约定，两个目录名写死
③ 都没有 → 面板出按钮 → 注入提示词 → agent 装 + 写配置 + 复验
```

三件事同时发生：

| # | 变化 | 收益 |
| --- | --- | --- |
| 1 | 删掉走查器、记忆文件、搜索配置项（约 1150 行源码 + 48 处 README） | 探测链从「五阶段 + 预算 + 去重 + 跨盘」缩成「四到五个同步阶段、无预算、无目录遍历」 |
| 2 | 新增固定安装根 | 新机器装完即用，不需要任何配置；用户也不用回答「源码在哪」 |
| 3 | 新增 `cocos_find_env` / `cocos_configure_env` 两个 agent 工具 | 「装在别处」不再是无解：agent 能校验路径、能写配置、能一轮拿到复验结果 |

**这次改造不会让「探测不到」自动消失**——只要插件没被加载，任何探测链都不跑（见 §9）。
它保证的是：插件一旦加载，要么从显式配置/固定根直接命中，要么给出一句 agent 能照做的指令。

---

## 1. 移除面（删什么、为什么删）

### 1.1 为什么删而不是留

t2/t13 的走查器是能用的（t17 验证 pass），但它解决的是「插件不知道源码在哪、又不想让用户填」的问题。
用户给出的答案是反的：**别猜，问 agent**。走查器的全部价值因此被两个更简单的东西取代——

- 固定安装根覆盖「新机器从零装」这个绝大多数场景（一条约定，零配置）；
- `cocos_configure_env` 覆盖「装在任意位置」这个长尾（一次工具调用，一轮复验）。

继续留着走查器只有坏处：它会在配置为空时花 96 次目录探测去猜一个大概率猜不中的位置，
猜中时把结果写进 `<profile>/cocos-env.json`，下次启动拿这条记录当答案——本机现存的那份记录
（`entries.engine.path` 指向一个已被删掉的临时目录）就是「记忆会钉住坏路径」的现成证据。

### 1.2 删除清单（源码）

| 文件 | 处理 | 内容 |
| --- | --- | --- |
| `src/env/search-roots.ts` | **整文件删除**（537 行） | `DEFAULT_SEARCH_DEPTH` / `MIN` / `MAX_SEARCH_DEPTH` / `DEFAULT_MAX_VISITED_DIRECTORIES` / `DEFAULT_MAX_CANDIDATES` / `clampSearchDepth` / `parseSearchDepth` / `parseSearchRootsValue` / `ConfiguredRoots` / `normalizeRootPath` / `configuredRoots` / `dedupeRoots` / `planRoots` / `skippedRootAttempts` / `WalkTarget` / `WalkOptions` / `WalkOutcome` / `createTrace` / `absorbTrace` / `mergeTraces` / `walkSearchRoots` / `legacyLabel`（22 个导出） |
| `src/env/persist.ts` | **整文件删除**（315 行） | `ENV_RECORD_FILE` / `ENV_RECORD_SCHEMA_VERSION` / `EnvRecord*` / `readPluginIdentity` / `envRecordPath` / `parseEntry` / `readEnvRecord` / `buildEnvRecord` / `writeEnvRecord` / `ResolvedLocation` / `buildPersistedEntry` / `PersistedValidation` / `validatePersistedEntry`（16 个导出） |
| `src/env/search-settings.ts` | **整文件删除**（67 行） | `SearchSettings` / `configureSearchDefaults` / `searchDefaults` / `resetSearchDefaults` |
| `src/env/profile.ts` | **保留，改注释** | `profileDirectory()` / `profilePatchPath()` 仍是写配置的定位依据。`:44-52` 那段「唯一能写配置的地方就是 cordis.patch.yml」的叙事要改（见 §1.5） |
| `src/env/types.ts` | 删类型 | `ProbePhase`（`:206`，六值）删 `'root-walk'` 与 `'persisted'`，剩 `'override' \| 'project' \| 'cli-derived' \| 'convention'` 再加 `'fixed-root'` 与 `'local-override'`（共 6 值，见 §1.6）；`SearchRootOrigin`（`:209-217`）/ `SearchRoot`（`:220`）/ `SearchTrace`（`:230`）/ `PersistedFingerprint`（`:248`）/ `PersistedEntry`（`:258`）/ `PersistedEntryStatus`（`:284`）/ `PersistedStatus`（`:294`）全删；`Attempt`（`:20-35`）去掉 `root` / `depth`（`skipped` 保留，它服务于「依赖 CLI 的候选没被探测」这一仍存在的事实）；`CliSource`（`:41`）与 `EngineSource`（`:44-50`）各去掉 `'search-root'`、加 `'fixed-root'`；`EnvironmentSnapshot`（`:308`）去掉 `search` / `persisted` 两段、加 `installRoot`；`ResolveEnvironmentOptions` 去掉 `searchRoots` / `searchDepth` / `rediscover` / `persist` |
| `src/env/cli.ts` | 删阶段 + 加一阶段 | 删阶段 2（remembered）与阶段 3（walk）整段；新增阶段 1.5（`readLocalOverrides`，见 §1.6）与阶段 3'（固定根，见 §2）；`skippedRootAttempts` / `legacyLabel` / `walkOptions` / `rememberable` 删除；`cliSourceFor` 从「按 root.origin 分三种」简化为 `fixed-root` / `local-override` 两个判断；`CLI_DIR_NAMES` 删除（固定根只认一个名字，见 §3） |
| `src/env/engine.ts` | 删阶段 | 同上；`engineSourceFor` 简化；`ENGINE_DIR_NAMES` 删除 |
| `src/env/resolver.ts` | 删编排 | `cacheKey` 去掉 `searchRoots` / `searchDepth` / `persist` 标记（保留 `pluginRoot`）；`nextEntries` / `bypassCache`（`rediscover` 分支）/ `ambient` / `consultRecord` / `shouldWrite` / `statusFor` 删除；`mergeTraces` 调用删除 |
| `src/index.ts` | 删配置项 | `Config` 去掉 `searchRoots`（`:84`）/ `searchDepth`（`:89`）/ `rediscover`（`:95`）；`apply` 去掉 `configureSearchDefaults(...)` 整块（`:211-216`）与 `configureEnvironmentDefaults` 里对应的三项（`:204-206`） |
| `src/tools/doctor-tools.ts` | 删参数与输出段 | 参数 `searchRoots`（`:501-508`）/ `searchDepth`（`:509-514`）/ `rediscover`（`:515-520`）；输出 `search`（`:662-695`）/ `persisted`（`:696-734`）；`SearchOverrides`（`:168-172`）/ `SearchView`（`:148-160`）/ `PersistedView`（`:114-120`）/ `toPersistedView`（`:133-145`）/ `searchView`（`:183-219`）；`buildValue` 里对应两行（`:431-432`）；`execute` 里 `overrides` 组装（`:745-754`）；工具描述里「The search for the CLI and the engine can be retried per call with …」（`:475-477`） |
| `src/env/fixes.ts` | 改语义 | 见 §1.4：`command` 从「给人看的 YAML 片段」改为「agent 可执行指令」 |

### 1.3 删除清单（配置、文档、验证）

| 位置 | 处理 |
| --- | --- |
| 环境变量 `COCOS_SEARCH_ROOTS` / `COCOS_SEARCH_DEPTH` | 从 `resolver.ts` 的 18 个环境变量清单里删除（剩 16 个），README 两张表删行。同时**新增** `DSH_DATA_ROOT`（`resolveInstallRoot()` 读它，见 §2.2）——净结果 17 个，否则改了 `DSH_DATA_ROOT` 会命中旧快照 |
| `<profile>/cocos-env.json` | 读写代码删除后，启动时若文件仍存在：**读取一次以提示迁移**（把里面的 `entries.*.path` 打印到 `warnings`，提示用户/agent 用 `cocos_configure_env` 固化），然后**删除该文件**。只做一次，删掉后不再提示 |
| `README.md` 48 处（`grep -c 'COCOS_SEARCH_ROOTS\|searchRoots\|searchDepth\|cocos-env\.json\|根走查\|命中之后' README.md` = 48） | `:30` `cocos_doctor` 描述、`:338-340` 探测顺序表（CLI 与 Engine 两行）、`:342-354` 环境变量表（`:352`/`:353` 两行删，且 `:352` 本来就写错两处：分隔符与「优先级更高」）、`:363-374` 优先级表六档、`:376-416` 「根走查怎么走」+「命中之后会被记住」两整节、`:429`、`:458-459` 文件树、`:622`/`:625` 验证说明、`:716-734` 六个场景描述、`:1571`、`:1601-1645` 「不想写死路径：用 searchRoots」整节、`:1672-1678` 环境变量与热生效、`:2100-2105` 设计约束、`:2349` 故障表行 |
| `scripts/verify-doctor.mjs` | 删除 6 个整节：`:572` 场景 13、`:699` 场景 14、`:782` 场景 16、`:906` 场景 17、`:1014` 场景 18、`:1069` 场景 19；改写 `:535` 场景 11（空 attempts 的成因变了）与 `:741` 场景 15（不再有 search/persisted 两段） |
| `scripts/verify-load.mjs` | 删掉 `searchRoots` 的 `string \| string[]` 联合断言（`README:622` 记的那条） |
| `src/gating/names.ts` | `GATEABLE_TOOLS` 从 11 项变 13 项（新增 `COCOS_FIND_ENV` / `COCOS_CONFIGURE_ENV`），`GATEABLE_TOOL_COUNT` 自动跟随；文件头 `eleven` 措辞改掉 |
| 全仓字面 `eleven`（实测 25 处） | `src/index.ts:55/257/288/295`（4）、`src/gating/names.ts:2`、`src/gating/types.ts:31`、`src/gating/gate.ts:124`、`src/gating/command.ts:35`、`src/workbench/routes.ts:16/593`（2）、`scripts/verify-gating.mjs:137/159/163/220/223`（5 处断言名）、`scripts/verify-workbench.mjs:15/29/778`（3）—— 全部改 `thirteen` / 13 |
| 全仓字面 `11`（工具计数，实测 20 处，均在 README） | `README.md:224/230/231/234/272/278/280/281/441/680/681/685/686/896/933/1741/1841/1920/1924/2351` —— 逐条改 13 |
| 硬编码计数（必须与字面量一起改） | `scripts/verify-workbench.mjs:778`（`toolNames.length === 11`）与 `:888`（`...length === 11`）；`scripts/verify-gating.mjs` 的其余断言走 `GATEABLE_TOOL_COUNT` 自动跟随，不用动 |

> **注意**：`verify-workbench.mjs` 有**两处**硬编码 11（`:778` 与 `:888`，后者在 `allFailed` 分支里）。
> `verify-gating.mjs` 有 5 处字面 `eleven` 只出现在断言**名字**里（比较值用 `GATEABLE_TOOL_COUNT`，自动跟随），
> 名字不改不影响通过，但会与 README 的说法不一致。改工具数时：`GATEABLE_TOOLS` 一改，
> 「名字一致」那条断言立刻失败并指出注册表多出的两个名字——这是它该做的事，不是 bug。

### 1.4 `fixes.ts`：从「给人看的 YAML」改成「给 agent 的指令」

现状（实测 `src/env/fixes.ts:285-307`、`:335-366`、`:373-392`）三段文案都是同一个形状：

```text
Open <profile>/cordis.patch.yml and set cliPath (and enginePath) on the entry with id: cocos4:

- id: cocos4
  name: dsh-cocos-workbench
  config:
    enabled: true
    cliPath: <cocos-cli checkout>
    enginePath: <Engine SDK root>
```

这是「让人去编辑 YAML」。新方案下它应该是「让 agent 调一个工具」，改法：

```ts
// src/env/types.ts
export interface FixSuggestion {
  problem: string
  cwd: string
  command: string          // 保留：人读的一行摘要（不再是多行 YAML）
  argv?: string[]
  note?: string
  /** 新增：agent 可执行指令；存在时优先于 command。 */
  agentAction?: {
    tool: 'cocos_configure_env'
    args: { cliPath?: string | null; enginePath?: string | null }
    /** 一句话说明这条指令会改哪个文件的哪一行。 */
    effect: string
  }
}
```

三段文案改成：

| 现状位置 | 新 `command`（人读） | 新 `agentAction.args` |
| --- | --- | --- |
| `:285-307` 无 CLI | `cocos_configure_env { cliPath: "<checkout root>" }` | `{ cliPath: '<checkout root>' }` |
| `:335-366` 有 CLI 无引擎 | `cocos_configure_env { enginePath: "<engine root>" }` | `{ enginePath: '<engine root>' }` |
| `:373-392` 引擎缺源文件 | 同上（先重装引擎，再指过去） | `{ enginePath: '<engine root>' }` |

`rowHeader()` / `rowNameNote()` / `parsePatchRows()` / `effectiveProfileRow()` **保留**——
`cocos_configure_env` 写 patch 行时仍要「读出现存行名再写」，否则会写出一个 loader 拒绝的 `name:`。
它们从「给用户看的片段」变成「写盘时的定位器」，正好是同一份逻辑的第二种用法。

### 1.5 agent 有哪些写入通道（评估）

任务要求回答：`cliPath`/`enginePath` 到底写到哪儿，写入后怎么立刻生效。四个候选逐个看：

| 落点 | 热生效 | 升级/重装是否覆盖 | 进程外 agent 可写 | 结论 |
| --- | --- | --- | --- | --- |
| ① profile `cordis.patch.yml` 的 `cocos4` 行 `config:` | **否**。改文件不会重跑 `apply`，`fixes.ts:299` 自己就写着「editing the file alone does not re-run apply」 | 不会被插件升级覆盖（是用户文件），但插件管理器会重写这个块（`<profile>/.plugin-manager/` 存在） | 是（纯文本） | **采用（持久路径）** |
| ② 插件自己目录下的配置文件 | 否（要 reload） | **会**（`npm install` 覆盖整个包目录） | 是 | 不采用 |
| ③ 环境变量 `COCOS_CLI_PATH` / `COCOS_ENGINE_PATH` | 否（`apply` 时读一次） | 不涉及 | **否**：读的是宿主进程自己的环境，agent 在子进程里 export 改不了宿主 | 不采用（只作为人工兜底） |
| ④ 宿主 `settings` 服务（`settings.mutate` / `settings.describe`） | 是（可 `effect` 订阅） | 不覆盖（存在 profile 的 settings 存储里） | 是 | **不采用（本轮）**，理由见下 |

④ 的具体障碍（实测）：

- `settings.mutate(ns, ops, expectedRevision?)` 写的是**本插件自己的命名空间**，不是 loader 行 `cocos4` 的 `config`。
  loader 把 `config` 作为 `apply(ctx, config)` 的入参传进来，settings 里的值不会回灌给 `config`——
  除非插件自己在每次探测前读一次 settings 覆盖它，那等于自建第二真相源。
- `apply` 期间 `settings` 尚未挂载（`dsh-free-search/lib/index.js:2658` 的原话：「apply 期间 settings 尚未挂载，直接取会永远拿不到」），
  要用 `sctx.effect(() => sctx.settings.configure(...))` 包一层。
- 本机 profile 里**没有** `settings/` 子目录，桌面 profile 是否提供这个服务未经验证。
- 本插件目前**零** `ctx.settings` 引用（`grep 'ctx\.settings|settings\.mutate|settings\.describe' src` 命中 0），
  引入它等于新增一个宿主依赖面，而收益只是「省一次 reload」——②③④ 都不如一个新文件直接。

**最终落点：两处写入，一次提交。**

```
<profile>/cocos-env.local.json      ← 主写入：热生效，插件每次探测前同步读
<profile>/cordis.patch.yml          ← 次写入：持久生效，重启后仍是答案
```

- **为什么需要 `cocos-env.local.json`**：patch.yml 改了不 reload 就不生效（实测文案在 `fixes.ts:299`）。
  agent 装完环境、写完配置、立刻调 `cocos_doctor` 复验——这条链路里没有「让用户重启」这一步，
  所以必须有一个「改了就生效」的落点。它是一个**插件自有**的机器级文件，与 `cordis.patch.yml` 同目录，
  不随插件升级丢失，也不依赖宿主任何服务。
- **为什么还要写 patch.yml**：`cocos-env.local.json` 只有插件自己读。用户下次打开
  `cordis.patch.yml` 看不到答案，会以为没配置；重装插件/重建 profile 时 local 文件可能一起没了。
  写进 patch 行才是「这份配置属于这个 profile」的持久表达。
- **优先级**（写进 §5.5 的工具契约，也写进 README）：

  ```
  1. 工具调用参数（per-call cliPath / enginePath）
  2. 环境变量 COCOS_CLI_PATH / COCOS_CLI_HOME / COCOS_ENGINE_PATH
  3. <profile>/cocos-env.local.json   —— 仅当它的 shadow 指纹仍与 patch 行一致
  4. profile patch 行的 config.cliPath / config.enginePath
  5. 项目 settings/cocos.config.json 的 engineSdk.path            （仅 Engine）
  6. 固定安装根 <DRIVE>:\DSH-Data\cocos\{cocos-cli-main,engine-src}
  7. <cliRoot>/config.local.json 的 enginePath                     （仅 Engine）
  8. 用户级约定 <home>/cocos-cli                                   （仅 CLI）
  ```

  **为什么 5 排在 6 前面（项目 settings 先于固定安装根）**：这两级都是「猜一个位置」，但猜的依据不同。
  项目 `settings/cocos.config.json` 里的 `engineSdk.path` 是**用户在这个项目里明确声明过的引擎**——
  项目级事实，具体到这一个工程；固定安装根是**机器级的产品约定**——「按我们的建议装在哪」。
  声明比约定更具体，所以声明赢。固定根只在两种情况下出场：项目没声明（新建项目、老项目没有这个字段），
  或声明了但那个路径已经失效（`acceptEngineRoot` 拒绝）。反过来排会让一个全局约定盖住项目的显式选择，
  用户改了 `engineSdk.path` 却不生效，最难排查。

  这条顺序与实现一致：`src/env/engine.ts` 的头注释 `Probe order` 列表把 `project` 列为第 2 阶段、
  `fixed-root` 列为第 3 阶段（并明写「Deliberately *after* `project`」），`resolveEngine` 里
  `projectEngineCandidate` 的候选也确实排在 `── 3. The fixed install root ──` 注释块之前。
  （行号随实现漂移，这里按注释原文定位；撰写时是 `:12-26`、`:324-327` 与 `:329-338`。）
  CLI 链没有 project 档（CLI 不是项目级依赖），所以第 5 级在 CLI 侧不占位，固定根是 CLI 的第 3 阶段（见 §1.6）。

  **为什么 3 能排在 4 前面而不算出尔反尔**：local 文件不是「另一个真相源」，它是 patch 行的
  **带指纹镜像**。写它的时候同时记录 `shadow: { cliPath, enginePath }`——即那一刻 patch 行里的值。
  读取时先比一次：patch 行的现值与 `shadow` 一致 → 说明 patch 没被人手动改过，local 是较新的
  工具决定，用它；不一致 → 说明用户手改了 patch，**local 立刻作废并被删除**，以 patch 为准，
  同时进 `warnings`（`cocos-env.local.json was superseded by an edit to <patch>`）。

  这样三条性质同时成立：

  | 性质 | 机制 |
  | --- | --- |
  | 工具写完**立刻**生效（不重启） | local 排在 patch 前 |
  | 用户手改 patch **永远**赢 | 指纹不匹配即作废 local |
  | 重装/重建 profile 后仍有答案 | patch 行本身是持久的 |

  `cocos_configure_env` 因此必须**同时写两个文件**：只写 local，下次手改 patch 后就被判为过期；
  只写 patch，这一轮不生效。两个都写才是「现在生效 + 以后仍然生效」。

- **原子性与回滚**：沿用 `src/workbench/settings.ts:335-389` 的先例——
  先 `copyFileSync` 备份成 `<file>.bak-<yyyymmdd-hhmmss>`，再 `writeFileSync(temp)` + `renameSync`，
  写完 re-read 校验；任一文件失败则用备份恢复另一个已写的文件，然后抛错。
  local.json 是整体替换（一个 JSON 对象），patch.yml 是**按行文本编辑**（复用
  `dsh-free-search/lib/restore.js:1-120` 的 `splitEntries` / `blockId` / `indentOf` 思路，
  不 round-trip YAML，保留注释、顺序与引号）。

### 1.6 读取侧：local 覆盖文件插在探测链的哪一步

写入侧定了，读取侧同样要定死，否则「热生效」只是愿望。改动点是 `cli.ts` 与 `engine.ts` 各自
**在 override 阶段之后、patch/固定根之前**插一个同步步骤（`cli.ts` 现有四阶段见 `:389`/`:397`/`:452`/`:493`）：

```text
阶段 1   override        config.cliPath → COCOS_CLI_PATH / COCOS_CLI_HOME      （不变）
阶段 1.5 localOverrides  <profile>/cocos-env.local.json（先过 shadow 校验）    （新增）
阶段 2   patch           config.cliPath 已在阶段 1 用过，无需重复；这一阶段是给
                         「local 被作废、patch 仍是权威」的情形留的语义位置，实现上
                         阶段 1 已经覆盖，故代码里不产生独立 attempt
阶段 3   fixedRoot       <installRoot>/cocos-cli-main                         （新增，替代旧阶段 3）
阶段 4   convention      <home>/cocos-cli                                      （不变）
```

`readLocalOverrides()` 的判定（`src/env/env-config.ts`，同步、无 IO 缓存）：

```text
readLocalOverrides(patchRow):
  file = <profile>/cocos-env.local.json
  不存在 → { status: 'absent' }
  JSON 解析失败 / schemaVersion !== 1 → 删除文件，返回 { status: 'discarded', reason }
  shadow 为 null（patch 行不存在）：
      patch 行现在仍不存在 → { status: 'usable', ...values }
      现在存在了        → 删除文件，{ status: 'discarded', reason: 'a patch row appeared' }
  shadow 非 null：
      patchRow.cliPath === shadow.cliPath 且 patchRow.enginePath === shadow.enginePath
          → { status: 'usable', ...values }                    // patch 没被手改
      否则 → 删除文件，{ status: 'superseded' }                // 用户手改了 patch，以它为准
```

- `superseded` 与 `discarded` 都进 `warnings`，并且**不产生 attempt**——它们不是候选，
  是「这份记忆已经不适用」。`usable` 才产生一条 `phase: 'local-override'` 的 attempt
  （`ProbePhase` 再加一个值，与 `'fixed-root'` 并列）。
- **为什么删文件而不是留着**：留着一个永久失效的 local 文件，下次 `cocos_configure_env` 会拿它当基线合并，
  把已经被用户否定的值又写回去。删掉才是真的「以 patch 为准」。
- 读失败（权限、磁盘）一律降级为 `absent` 并进 `warnings`，绝不让一个可选文件挡住整条探测链。

---

## 2. 固定安装根：检测算法

### 2.1 常量

```ts
// src/env/install-root.ts（新文件）
/** 固定安装根的相对部分：<DRIVE>:/DSH-Data/cocos */
const INSTALL_ROOT_SEGMENTS = ['DSH-Data', 'cocos'] as const
/** 固定根下两个目录名，写死（见 §3）。 */
const FIXED_CLI_DIR = 'cocos-cli-main'
const FIXED_ENGINE_DIR = 'engine-src'
/** 首选盘符。没有就按字母序找第一个带 DSH-Data/cocos 的盘。 */
const PREFERRED_DRIVE = 'D'
```

### 2.2 解析顺序

```text
resolveInstallRoot():
  1. DSH_DATA_ROOT 环境变量（显式覆盖，供测试与高级用户；指向 …/DSH-Data，下面拼 cocos）
     → 非空则直接用，scope = 'env'
  2. win32：
     a. 试 <PREFERRED_DRIVE>:\DSH-Data\cocos
     b. 不存在 → 枚举盘符 C..Z（跳过 A/B），取第一个存在 <X>:\DSH-Data\cocos 的
     c. 都不存在 → 返回 { path: <D>:\DSH-Data\cocos, exists: false, drive: 'D' }
        —— 仍然返回「应该装到哪」，这是提示词要用的目标路径
  3. 非 win32：
     a. <DSH_HOME>/../DSH-Data/cocos（DSH_HOME 存在时）
     b. <home>/DSH-Data/cocos
     c. 都不存在 → 返回 (b) 作为建议路径，exists = false
```

### 2.3 盘符枚举的实现约束（实测）

- **不能用 `wmic`**：本机 Windows 已移除该命令（`'wmic' is not recognized`）。
- **`powershell Get-PSDrive` 能列**（实测输出 C/D/E/H，耗时 1.098 s），但 1 秒对一次探测太贵，
  且依赖 PowerShell 可用。**只在需要枚举时用 `fs.existsSync('<X>:/')` 逐个试**，
  26 次同步 stat 在本地盘上是毫秒级；网络盘可能慢，所以加两个保护：
  - 先试 `D`，命中就结束（绝大多数情况 1 次 stat）；
  - 枚举时**跳过 A/B**（软驱），并且**结果缓存到进程内存**（`let cached: InstallRoot | undefined`），
    一次进程只枚举一次。
- 枚举只在「CLI 与 Engine 都没解析到」时发生。正常机器（配置齐全或固定根命中）一次都不枚举。

### 2.4 固定根里的两个候选

```text
<installRoot>/cocos-cli-main   → acceptCliCheckout()   （dist/cli.js 是文件即接受）
<installRoot>/engine-src       → acceptEngineRoot()    （package.json.version 是字符串即接受）
```

**复用现有判定函数**，不新增第二套标准：`src/env/cli.ts:110-116` 的 `acceptCliCheckout` 与
`src/env/engine.ts:207-215` 的 `acceptEngineRoot` 本来就是「唯一判定」，固定根只是多了一个候选目录。

**固定根不是第一顺位**：在 Engine 链里它排在**项目 settings 之后**——`src/env/engine.ts` 的
`projectEngineCandidate` 候选先于 `── 3. The fixed install root ──` 注释块（撰写时是 `:324-327` 与 `:329-338`），
对应 §1.5 的第 5/6 级。
项目自己声明了引擎就听项目的，固定根只在项目没声明或声明失效时兜底。CLI 链没有 project 档，
固定根在那里就是第 3 阶段（§1.6）。

### 2.5 成本

| 情况 | 目录 stat 次数 |
| --- | --- |
| 显式 `cliPath` / `enginePath` 命中 | 各 1（判定目标自身） |
| 固定根在 D 盘且命中 | 1（D 盘根）+ 2（两个候选）= 3 |
| 固定根不在 D，需枚举 | 最多 24（盘符）+ 1 + 2 = 27，且只发生一次 |
| 全 miss | 同上，然后直接出「装到哪」的提示 |

对比旧走查器：默认预算 96 个目录 / 256 次判定，且**每次探测都可能重走**（记录失效时）。

---

## 3. 目录名约束

### 3.1 固定根下只认两个名字

```
<installRoot>/cocos-cli-main/
<installRoot>/engine-src/
```

理由（实测，本机 `downloads/` 里三个 tar.gz 逐个 `tar -tzf` 验证过）：

| 归档 | 大小 | `tar -tzf` 的第一个条目 |
| --- | --- | --- |
| `cocos-cli-main.tar.gz` | 7.2 MB | `cocos-cli-main/` —— **正好对上** |
| `cocos4-4.0.0-beta.2.tar.gz` | 88 MB | `cocos4-4.0.0-beta.2/` —— **不是 `engine-src/`** |
| `cocos-engine-external-v4.0.0-10.tar.gz` | 603 MB | `cocos-engine-external-4.0.0-10/` —— 原生依赖，见 §3.2 注 |

本机同级目录下**没有** `cocos4*` 的解压残留，说明现有的 `engine-src/` 是**人工改名/移动**出来的。

结论：「解压出来就能对上」只对 CLI 成立，引擎**必须显式改名**。所以提示词写的是
「解压到暂存目录 → 改名 → 移动」三步（§4.2 步骤 2/4），不是「解压到目标位置」——
后者会得到 `<installRoot>/cocos4-<tag>`，探测器认不出。

**旧走查器里的 `CLI_DIR_NAMES = ['cocos-cli-main','cocos-cli']` 与 `ENGINE_DIR_NAMES = ['engine-src','cocos-engine']`
随走查器一起删除。** 别名只在**显式 `cliPath`/`enginePath`** 里继续有效——那是用户自己给的绝对路径，
叫什么名字都行，判定只看内容（`dist/cli.js` / `package.json.version`）。

### 3.2 版本与产物约束（安装提示词要照此校验）

| 目标 | 必须存在 | 版本要求 | 备注 |
| --- | --- | --- | --- |
| `cocos-cli-main` | `dist/cli.js`（文件） | 不限（读不到 `package.json` 版本不算失败） | `config.local.json` 缺失是**可修**状态（`npm run setup:cli` 或手写），不是「找不到」 |
| `engine-src` | `package.json` 且 `version` 是字符串 | 命中 `BUILTIN_POLICY`：stable `~4.0.0`，prerelease core `4.0.0` / tag `beta` / min 0 | 已实测本机 `4.0.0-beta.2` 通过 |
| `engine-src`（runtime profile） | `bin/.cache/dev-cli/editor/loader.js`、`bin/.editor/web-adapter.js`、`bin/.editor/engine-adapter.js`、`bin/.declarations/cc.d.ts`、`bin/.declarations/cc.editor.d.ts` | — | **这是「引擎没编译过」的判定**（`src/env/engine.ts:92-102`），安装提示词必须包含构建步骤 |

> **注：`native/external` 不在 cocos4 归档里。** `cocos4-4.0.0-beta.2.tar.gz` 实测
> `tar -tzf … | grep 'native/external' | wc -l` = 1，唯一那条就是 `native/external-config.json`
> （148 字节）；`native/.gitmodules` 存在但**是 0 字节空文件**。也就是说归档里**没有**
> `native/external/` 的任何内容。它要单独从 `cocos-engine-external` 归档解压进去，版本由
> `native/external-config.json` 的 `from.checkout` 指定（本机该文件全文就是
> `{"from":{"type":"github","owner":"cocos","name":"cocos-engine-external","checkout":"v4.0.0-10"}}`）。
>
> 本机 `engine-src/native/external/` 实测已含 `android` / `cmake` / `emscripten` / `ios` /
> `ios-m1-simulator` / `ios-xcframework` / `linux` / `mac` / `ohos` / `openharmony` / `sources` /
> `win64` / `CMakeLists.txt` / `versions.txt`，与 `cocos-engine-external-v4.0.0-10.tar.gz` 的二级条目
> 一一对应（只多一层顶层目录名，解压时用 `--strip-components=1` 落到 `native/external/`）。
>
> **但五个 runtime 产物文件不依赖它。** `scripts/build-h5-minified.js` 与 `scripts/spread-pal.cjs` 里
> `native|external` 命中 0；`scripts/spread-adapter.cjs` 只有两行注释提到；只有 `scripts/clear-cache.js:47`
> 与 `jest.config.js:14/21/24` 引用它（缓存清理与单测路径映射）。所以 §4.2 的提示词**不要求**装
> `native/external`——只有用户后续要编原生（Android/iOS/鸿蒙）时才需要，属超纲事项，在报告里提一句即可。
>
> **2026-11-30 修订（实测推翻上面这段）**：`native/external/emscripten/` 是引擎构建的硬依赖，不是可选项。
> 依赖不在 `scripts/` 里，所以上面的 grep 没查到：`tsconfig.json` 的 `types` 数组有 7 条
> `./native/external/emscripten/*.d.ts`，`@cocos/ccbuild` 的 dts-bundler 把它们逐个塞进输入列表并校验存在性，
> 缺一个就抛 `Input file … not found.` 并被吞掉；`build:min` 的 rollup 还要读
> `emscripten/webgpu/glslang.js` 等二进制。上面的结论是在 external 齐全的 checkout 上得出的，从未在缺失状态下验证过。
> 现在 §4.2 的提示词要求补上 `emscripten/` 子目录（37 个文件，约 14.5 MB）。
> 复盘见 `docs/cocos-install-session-review-plan.md` §5.1。

### 3.3 磁盘预算（写进提示词，避免装到一半没空间）

| 项 | 实测大小 |
| --- | --- |
| `engine-src` checkout（未装依赖） | 3.4 GB |
| `cocos-cli-main` checkout（未装依赖） | 1.8 GB |
| 两个 `node_modules` + 构建产物（保守估计） | 6–10 GB |
| **建议预留** | **15 GB** |

---

## 4. 安装提示词全文

### 4.1 生成方式

提示词由**服务端**生成，不由前端拼字符串——它要填进当前解析出的安装根、缺失项、以及本机已有的版本信息。

```
GET <ROUTE_PREFIX>/install-prompt
→ { prompt: string, installRoot: string, drive: string, exists: boolean,
    missing: ('cli'|'engine')[], engineVersion: string|null, cliVersion: string|null }
```

新增路由文件 `src/workbench/routes-install.ts`，走 `defineRoute`（定义在 `routes.ts:345`；三道闸的来历见 `routes.ts:5-7`：
method 检查、loopback 检查、把 throw 变成 JSON 500 的 try/catch —— 三者只在 `defineRoute` 里，不复制进 handler），
在 `installWorkbenchRoutes` 的 `groups` 里加一组 `['install', …]`（`routes.ts:622-628`）。

### 4.2 提示词模板（`{{…}}` 为服务端填充）

> 下面这段就是用户点按钮后看到的内容。它必须能独立执行——agent 只看这一段，不看本文档。

```text
请帮我把 Cocos 的 Engine SDK 和 cocos-cli 装好，并配置给 dsh-cocos-workbench 插件。

## 目标位置（固定，不要换地方）
- 安装根：{{installRoot}}          （{{drive}} 盘{{exists ? '' : '，目前不存在，需要新建'}}）
- CLI：  {{installRoot}}/cocos-cli-main
- 引擎： {{installRoot}}/engine-src

## 开始之前
1. 如果你看不到 cocos_doctor 工具，说明本工作区的 Cocos AI 工具没有开启。请让用户打开对话右侧栏的
   「Cocos 工作台」，把最上面的「Cocos AI 工具」开关打开，然后继续。不要因此改用其它办法。
   （0.1.0 起 `/cocos` 命令已移除，这一步不再让用户发送命令。）
2. 先调一次 cocos_doctor 看清现状（缺 CLI 还是缺引擎，或两者都缺）：
   {{missing.length ? '当前缺失：' + missing.join('、') : '当前 CLI 与引擎都已解析到，本提示词可能不需要执行'}}
3. 磁盘：两个 checkout 合计约 5.2 GB，装完依赖与构建产物约 15 GB。开始前确认目标盘剩余空间 ≥ 15 GB。

## 硬约束
- 不要 git clone。用 codeload 下载 zip：更快，不依赖 git 凭据和 SSL 后端。
  只有 zip 也失败时才退回 git clone，并在最终报告里说明原因。
- 归档格式不限：codeload 的 zip 与 api.github.com 的 tarball 都可以，解压命令不同、结果一样。
  本机历史上用的是 tar.gz（tar -xzf），所以两种都要会。
- 不要装到 {{installRoot}} 之外的任何位置。装完不要在别处留第二份。
- 不要修改用户已有的其它 checkout；不要动 {{installRoot}} 里已存在的目录，
  除非它明显是上次失败留下的半成品（缺 package.json 或缺 dist/cli.js）——那种情况先备份再覆盖。
- 不要用全局 npm 包或 PATH 上的 cocos 启动器代替 checkout。

## 步骤 1：准备目录
创建 {{installRoot}}（如果不存在）。

## 步骤 2：下载 cocos-cli（先落暂存目录，再改名，最后移动）
优先 main 分支：
  https://codeload.github.com/cocos/cocos-cli/zip/refs/heads/main
2a. 解压到暂存目录 {{installRoot}}/.staging/ —— 不要直接解压到目标位置。
2b. 看解压出来的顶层目录叫什么，把它改名成 cocos-cli-main（不带版本号、不带 ref 后缀）：
      cocos-cli-main/          （分支 main 的归档，通常已经是这个名字）
      cocos-cli-main-<sha>/    （某些归档会带 commit 后缀，同样改成 cocos-cli-main）
2c. 移动到 {{installRoot}}/cocos-cli-main，然后删掉 .staging 里的残留。
校验：{{installRoot}}/cocos-cli-main/package.json 存在，且 name 为 "cocos-cli"。

## 步骤 3：决定引擎版本（以 CLI 的声明为准，不要自己猜）
读 {{installRoot}}/cocos-cli-main/engine-compatibility.json：
- 存在且含版本策略 → 按它的策略挑引擎 tag。
- 不存在 → 用内置策略：稳定版 ~4.0.0；预发布接受 core 4.0.0 且 tag 含 beta。
无论哪种，都从 https://api.github.com/repos/cocos/cocos4/tags 取实际 tag 列表来挑，
**注意 cocos4 的 tag 不带 v 前缀**（形如 4.0.0-beta.3，不是 v4.0.0-beta.3）。
把选中的 tag 与理由写进最终报告。

## 步骤 4：下载引擎（这一步改名是必须的，别省）
  https://codeload.github.com/cocos/cocos4/zip/refs/tags/<选中的 tag>
4a. 解压到暂存目录 {{installRoot}}/.staging/。
4b. 归档的顶层目录叫 cocos4-<tag>（实测 4.0.0-beta.2 的 tarball 顶层就是 cocos4-4.0.0-beta.2/），
    **不是** engine-src。把它改名成 engine-src。
4c. 移动到 {{installRoot}}/engine-src，然后删掉 .staging 里的残留。
校验：{{installRoot}}/engine-src/package.json 存在，name 为 "cocos-creator"，version 是字符串。
如果最终路径是 {{installRoot}}/cocos4-<tag>，说明漏了 4b——插件只认 engine-src 这个名字。

## 步骤 5：装依赖并构建（两个目录都要）
cocos-cli-main：
  npm install
  npm run build
  产出必须是 dist/cli.js（文件）。
engine-src：
  npm install
  npm run build
  engine 的 npm install 会跑 postinstall（含 build:declaration），可能很久；
  构建耗内存，必要时加 NODE_OPTIONS=--max-old-space-size=8192。
  产出必须是这五个文件：
    bin/.cache/dev-cli/editor/loader.js
    bin/.editor/web-adapter.js
    bin/.editor/engine-adapter.js
    bin/.declarations/cc.d.ts
    bin/.declarations/cc.editor.d.ts
如果构建后仍缺文件，先试插件给的两条修复命令：
  - 在 cocos-cli-main 里跑 npm run compiler:engine
  - 在 engine-src 里跑 npm run build:declaration

## 步骤 6：告诉 CLI 引擎在哪
写 {{installRoot}}/cocos-cli-main/config.local.json，内容：
  { "enginePath": "../engine-src" }
（相对 cocos-cli-main 解析，不要写绝对路径。）

## 步骤 7：写进插件配置
调 cocos_configure_env，一次传两个路径：
  { "cliPath": "{{installRoot}}/cocos-cli-main",
    "enginePath": "{{installRoot}}/engine-src" }
它会校验路径、写配置、并立刻返回新的探测结果。
如果返回 shadowedBy 非空，说明 profile 的 cordis.patch.yml 里还压着旧值，
按返回的提示处理（工具会尽量同时改那一行）。

## 步骤 8：复验
调 cocos_doctor，确认这四项：
  ok = true
  cliSource / engineSource 不为 null
  requiredFilesPass = true
  compatibilityPassed = true
只有 warning 里出现 engine-sdk.json 缺失是正常的（引擎 checkout 不带这个文件）。

## 失败时
- 只汇报事实，不要反复重试同一件事超过两次。
- 报告里必须给出：卡在哪一步、原始错误输出的关键行、已经完成了哪些步骤、目标路径上现在有什么。
- 不要为了"让它跑起来"而改插件源码或改 profile 里的其它配置。

## 完成后请报告
1. 引擎 tag 与选择理由；CLI 用的是 main 还是某个 tag
2. 两个目录的最终绝对路径与各自 package.json 的 version
3. 构建是否成功、五个产物文件是否都在
4. cocos_doctor 的 ok / cliSource / engineSource / requiredFilesPass / compatibilityPassed / warnings
5. 总耗时与占用空间
```

### 4.3 为什么提示词要写成这样

| 写法 | 理由 |
| --- | --- |
| 第一步就要求工具可见（原先写的是 `/cocos on`） | 两个新工具在 `GATEABLE_TOOLS` 里，工具被遮挡时 agent 看不到它们。不先开启，整条链路第一步就断（见 §5.6）。0.1.0 起 `/cocos` 命令已移除，开关在「Cocos 工作台」面板最上面；开关关着时的安装按钮会先替用户把它打开，所以正常路径下 agent 已经看得到工具 |
| 先 `cocos_doctor` 再动手 | 避免「已经装好了还去重装」。用户点按钮的场景里，可能只缺一个 |
| 引擎版本由 CLI 的 `engine-compatibility.json` 决定 | 本机这组（engine `4.0.0-beta.2` + cli `0.2.0-beta.2`）能跑，但 **`cocos-cli` 上游没有 `0.2.0-beta.2` 的 tag**（实测只有 `1.0.0-alpha.6` / `1.0.0-alpha.3` / `1.0.0-alpha.2`），所以不能写死「装 0.2.0-beta.2」。让 CLI 自己声明要哪个引擎，是唯一不会自相矛盾的选法 |
| 强调 tag 不带 `v` 前缀 | `cocos4` 的 tag 实测是 `4.0.0-beta.3` / `4.0.0-beta.2` / `4.0.0-beta.1`，没有 `v`。写 `v4.0.0-beta.2` 会 404 |
| 明确「不要 git clone」但留退路 | 本机 `git config --get http.sslBackend` 是 `schannel`，clone 大仓容易中途失败；codeload 的 zip 不经过 git 也不需凭据。留 git clone 作为兜底避免「zip 也被墙」时死路。归档格式不挑：zip 与 tar.gz 都能用（本机 `downloads/` 里三个都是 tar.gz，解压命令不同、结果一样） |
| 下载与放置拆成 2a/2b/2c、4a/4b/4c 三段 | 实测 cocos4 的归档顶层是 `cocos4-<tag>/`，不是 `engine-src/`。写成「解压到目标位置」会得到 `<installRoot>/cocos4-4.0.0-beta.2`，探测器只认 `engine-src`，装完照样是「找不到」。三段式把「改名」变成显式动作，并在校验里加了一句「如果最终路径是 cocos4-<tag>，说明漏了 4b」 |
| 列出五个产物文件 | 这是 `src/env/engine.ts:92-102` 的 runtime profile 判定原文。不列出来，agent 会以为 `npm install` 跑完就算装好——本机就踩过这个坑（`engine-uncompiled`） |
| 写 `config.local.json` 用相对路径 | `src/env/engine.ts` 读这个文件时按 `<cliRoot>` 解析；写绝对路径在换盘/搬目录后失效 |
| 结尾强制报告五项 | 让 agent 的成果可核验，也方便用户判断要不要相信「装好了」 |

### 4.4 提示词的注入形态

- 注入到**当前会话**输入框，**不自动发送**（决策 B）。用户能看到全文、能改、能取消。
- 全文 3790 字符 / 6060 字节（UTF-8，中文占 3 字节），远低于输入框上限。
- 提示词里的路径用 `/`（POSIX 风格）——Windows 上 `fs` 与 `npm` 都接受，且不会在 Markdown/代码块里被 `\` 转义搞坏。

---

## 5. 按钮 UI 与注入

### 5.1 触发条件与位置

改造点在 `src/client.js:993-1005` 的 `fieldset`（`legend` = 「已探测到的环境」，位于 `NoProject` 组件内，
即 `state.project === null` 时显示的那个面板）。

**触发条件**（三条同时满足）：

```js
const envMissing = state.project === null && (state.engine.path === null || state.cli.path === null)
```

- 只在 `NoProject` 里出现：项目一旦选定，环境问题由 `cocos_doctor` 工具解决，面板不重复劝。
- `state.engine.path` / `state.cli.path` 来自 `statePayload()`（`src/workbench/routes.ts:544-574`），
  已经是 `snapshot?.engine.path ?? null`——**不需要新增后端字段**。
- 两者都缺时按钮文案强调「装环境」；只缺一个时强调「补 X」。具体：

| 缺失 | 按钮文案 | 提示词 `missing` |
| --- | --- | --- |
| CLI + Engine | 让 agent 安装环境 | `['cli','engine']` |
| 只缺 CLI | 让 agent 补装 cocos-cli | `['cli']` |
| 只缺 Engine | 让 agent 补装 Engine SDK | `['engine']` |

### 5.2 面板布局（改后的 `fieldset`）

```text
┌─ 已探测到的环境 ──────────────────────────────┐
│ 引擎  4.0.0-beta.2 · <installRoot>/engine-src │
│ CLI   0.2.0-beta.2 · <installRoot>/cocos-cli-main │
│ 默认平台  web                                  │
│                                                │
│ ⚠ 没有探测到 Engine SDK。                      │
│ 可以让 agent 帮你装到 <installRoot>：            │
│ [ 让 agent 安装环境 ]                          │
│ 点一下会把安装步骤填进输入框，你可以先看再发送。 │
└────────────────────────────────────────────────┘
```

- 缺的那一行 `cw-kv-v` 显示 `—`，并在其右侧加 `cw-hint`「缺失」。
- 环境齐全时**不显示**按钮和警告行，保持现状。
- 新增样式类复用现有 `.cw-btn` / `.cw-btn-sm` / `.cw-hint` / `.cw-err`，不新增 CSS。

### 5.3 按钮状态机

```text
idle ──click──► loading ──ok──► ready（已填入输入框）──► idle（2s 后自动回落）
                   │
                   └──fail──► error（显示原因 + 「复制提示词」按钮）
```

| 状态 | 按钮 | 附加显示 |
| --- | --- | --- |
| `idle` | 可点，正常文案 | — |
| `loading` | `disabled`，文案「正在生成…」 | — |
| `ready` | `disabled`，文案「已填入输入框」 | `cw-hint`「可以编辑后发送」 |
| `error` | 恢复可点 | `ErrorBar` + 「复制提示词」按钮（`navigator.clipboard.writeText`） |

实现形态（组件内 `useState`）：

```js
const [installState, setInstallState] = useState('idle')   // idle|loading|ready|error
const [installError, setInstallError] = useState(null)
const [installPrompt, setInstallPrompt] = useState(null)   // 失败时留着给「复制」用
```

### 5.4 注入通道（依据 t18 实测）

**结论先行：不需要 `inject 'conversation'`，也不需要 `ctx.conversation.input.for(actx)`。**
`sidebar.right.pane.tab` 这个槽位的 standard props 里**已经有** `inputActions`，
组件直接从 `props` 解构即可。

依据：`slot-catalog.ts:4444-4464` 的 standardProps 清单含 `inputActions` / `useInput` /
`useConversation` / `sessionId`；该槽位 `kind: 'keyed'`、`scope: 'session'`，`ownerProps` 为空数组
（`TabSlot` 传 `{}`，`SidebarRight.tsx:221`），所以右栏**不会覆盖**这些 props。
props 的来源是 `apply.ts:319-335` 的 `ctx.uiSession.provide({ hooks:['conversation','input'], props:['inputActions'], resolve })`，
多个描述符累积（`ui-session/index.ts:386-407`）。

#### 首选：`props.inputActions.setDraft(text)`

```js
const { inputActions, useInput } = props
const phase = typeof useInput === 'function' ? useInput((s) => s.phase) : 'plain'

function injectPrompt(text) {
  if (!inputActions || typeof inputActions.setDraft !== 'function') return false  // conversation 插件没加载
  if (phase !== 'plain') return false                                            // 发送中/裁决中不写
  inputActions.setDraft(text)
  return true
}
```

`setDraft` 的确切语义（`facade.ts:229-237` → `runtime.ts:200-207`）：
`$getRoot().clear()` + `$appendParagraphs`，即**整体替换**；无 frozen 守卫、不检查已有内容、
光标落末尾、并入 undo 段，写后自动 `persistDraft`（`facade.ts:874-882`）。**不会自动发送**——
`submit()` 是另一个方法，只要我们不调它就不会发出去。

#### 草稿已有内容时：不覆盖

`setDraft` 会无条件清空用户已经写了一半的内容，这是不可接受的副作用。策略：

| 当前草稿 | 行为 |
| --- | --- |
| 空 | `setDraft(text)` |
| 非空 | **不覆盖**：`navigator.clipboard.writeText(text)`，面板显示「输入框已有内容，提示词已复制到剪贴板，请自行粘贴」 |

想「追加」而不是「替换」的话，唯一的公开通道是
`requestDraftInitialization(binding, { prompt, whenDraftExists: 'append' })`，
需要先 `sessions.binding(sessionId)` 拿 binding；但它在发送中/裁决中会返回 `'blocked'`（见下）。

#### 降级 1：`requestDraftInitialization`（会话已在但 inputActions 不可用）

conversation 服务同样从 slot props 的 `useConversation` hook 取，**仍然不需要 `inject`**：

```js
const conversation = typeof useConversation === 'function' ? useConversation() : undefined
const binding = conversation && sessions?.binding?.(sessionId)   // sessions 需 inject 'sessions'
const result = await conversation?.input?.requestDraftInitialization?.(binding, {
  prompt: text, whenDraftExists: 'keep',
})
// 'applied' 成功；'preserved' 表示已有草稿被保留（对我们等于没写进去）；'blocked' 表示冻结中
```

> 注意区分：`dsh-mcp-connector/lib/client.js:12-17` 的 `inject` 里有 `'conversation'`，
> 那是**插件级 apply** 直接 `ctx.get('conversation')` 用的（它没有 slot 组件，拿不到 props）。
> 我们的按钮活在 `sidebar.right.pane.tab` 组件里，走 props 即可；只有 `sessions` 若真要用
> 才加进 `inject`（`'sessions'`），否则连它也不用加。

语义（`facade.ts:313-332`、`:89-100`）：disposed 或 frozen（`adjudicating` / `submitting` /
`sending`）→ `'blocked'`；`whenDraftExists` 默认是 `'keep'`；`prompt === undefined` → `'preserved'`；
草稿空且无附件 → 内部直接走 `setDraft` 返回 `'applied'`。
它**有** frozen 守卫，所以流式回复期间写不进去——这正是首选路径不用它的原因。

#### 降级 2：剪贴板

`navigator.clipboard.writeText(text)` + 面板提示「提示词已复制，请粘贴到输入框并发送」。
状态进 `error` 分支但文案是「已复制」，不是失败。这一层保证「按钮永远有产出」。

#### 明确做不到的三件事（写进实现注释，别试）

1. **没有公开的 appendDraft**。`appendDraft` 只存在于 `DraftEditorRuntime`（`runtime.ts:216-224`），
   `facade` 仅在内部 `'append'` 分支调用它（`facade.ts:326`），`InputActions` 与 `SessionInput` 都没暴露。
2. **无法在 API 层保证「只写不发」**。`inputActions.submit()` 就在同一个对象上；保证只来自「我们不调它」。
3. **不能跨会话写**。`requestDraftInitialization` 对非当前 retained generation 抛错（`hub.ts:85-90`）。
   面板在右栏、天然是当前会话，不构成问题。

#### 发送中被清掉的风险

发送时 `commitDraft` 会用 `flight.attempt.draftSnapshot` 做 `retainSuffixOf`（`machine.ts:193`、
`facade.ts:709-717`）：只保留「发送之后用户新键入的后缀」，`sending` 期间写进去的文本可能被当成已提交内容清掉。
所以首选路径用 `useInput(s => s.phase)` 判 `'plain'` 才写；拿不到 `useInput` 时按 `'plain'` 处理
（退化到 t18 观察到的「setDraft 本身不被 frozen 拦」的行为）。

**为什么不自动发送**：决策 B 明确要求用户确认。且提示词会让 agent 下载 ~5 GB、跑 10+ 分钟构建——
未经确认的自动发送等于替用户做了一个昂贵决定。

### 5.5 agent 侧工具契约（实现任务照此照做）

两个新工具，都放在 `src/tools/` 下，用 `defineTool`（`src/tools/create-tools.ts:16`），
输出 schema 必须 `additionalProperties: false` 且键与返回值严格一致。

#### 5.5.1 `cocos_find_env`

**用途**：用户说「我的源码在 X」，agent 拿 X 来问插件「这算不算合法 checkout」。
**不是**恢复自动上溯——只验证 agent 明确给出的路径，不做任何祖先遍历、不做盘符枚举。

```ts
name: 'cocos_find_env'
description:
  'Validate candidate directories as a cocos-cli checkout or an Engine SDK root. ' +
  'Use this when the user says where their source lives. It checks only the paths you ' +
  'pass (plus the fixed subdirectory names inside them); it never walks up or scans disks. ' +
  'Pass a path you believe is the install root to discover both checkouts at once.'

parameters: {
  candidates: {
    type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 16,
    description: 'Absolute directories to test. A directory is tested as a checkout itself, ' +
                 'then as an install root holding cocos-cli-main/ and engine-src/.'
  },
  kind: { type: 'string', enum: ['cli', 'engine', 'both'], default: 'both' },
}

output.schema: {
  ok: boolean,                    // 至少命中一个
  installRoot: { path: string, drive: string|null, exists: boolean } | null,
  found: Array<{
    kind: 'cli' | 'engine',
    path: string,
    version: string | null,
    matchedBy: 'candidate' | 'candidate-child',
  }>,
  rejected: Array<{
    candidate: string,
    kind: 'cli' | 'engine',
    reason: string,               // 直接复用 acceptCliCheckout / acceptEngineRoot 的 reason 文案
  }>,
  message: string,
}
```

判定逻辑（全部复用现有函数，不新增标准）：

```text
for candidate of candidates:
  for k of kinds(kind):
    accept(candidate, k)              → found{matchedBy:'candidate'}
    accept(candidate/FIXED_DIR[k], k) → found{matchedBy:'candidate-child'}
    else rejected{candidate, k, reason}
```

- 判定函数：CLI 用 `acceptCliCheckout`（`src/env/cli.ts:110-116`），Engine 用 `acceptEngineRoot`（`src/env/engine.ts:207-215`）。
- 预算：16 候选 × 2 kind × 2 层 = 最多 64 次判定，全部同步 stat，无预算参数。
- `found` 去重按 `kind + 真实路径`（`realpath` 后比较，防止 `X` 与 `X/.` 重复）。
- 纯只读：**不写任何文件**，不改缓存。

#### 5.5.2 `cocos_configure_env`

**用途**：agent 拿到合法路径后，一条命令写入并立刻复验。

```ts
name: 'cocos_configure_env'
description:
  'Point the plugin at a cocos-cli checkout and/or an Engine SDK root. Validates both paths ' +
  'first, writes the profile-local override plus the loader patch row, then re-resolves the ' +
  'environment and returns the new state in the same call. Pass null to clear a value.'

parameters: {
  cliPath:    { type: ['string','null'], description: 'cocos-cli checkout root (holds dist/cli.js). null clears.' },
  enginePath: { type: ['string','null'], description: 'Engine SDK root (holds package.json + bin/.declarations/cc.d.ts). null clears.' },
  dryRun:     { type: 'boolean', default: false, description: 'Validate and report, write nothing.' },
}

output.schema: {
  ok: boolean,
  message: string,
  validated: {
    cli:    { path: string|null, ok: boolean, version: string|null, reason: string|null },
    engine: { path: string|null, ok: boolean, version: string|null, reason: string|null },
  },
  written: {
    localFile:  'yes' | 'no' | 'failed' | 'skipped',
    patchFile:  'yes' | 'no' | 'failed' | 'skipped',
    localPath:  string | null,
    patchPath:  string | null,
    backups:    string[],
  },
  /** 非 null 表示 patch 行里的旧值仍会压过新写入的值，agent 必须处理。 */
  shadowedBy: string | null,
  env: {
    cli:    { path: string|null, source: string|null, version: string|null },
    engine: { path: string|null, source: string|null, version: string|null },
    requiredFilesPass: boolean,
    compatibilityPassed: boolean,
    warnings: string[],
  },
  cache: 'hit' | 'miss',
}
```

执行顺序（**任一步失败即停，不留半套**）：

```text
1. 校验：cliPath 非 null → acceptCliCheckout；enginePath 非 null → acceptEngineRoot
   任一失败 → ok:false，validated 里带 reason，不写盘
2. dryRun → 直接返回 validated，written 全 'skipped'
3. 定位 patch 行：parsePatchRows(profilePatchPath()) + effectiveProfileRow()
   - 行存在 → 记下它**当前**的 cliPath / enginePath（下面回滚时要用）
   - 行不存在 → patchFile = 'skipped'，shadow = null（没有旧值可比）
4. 先写 patch 行（按行文本编辑该行 config: 段，写入/删除 cliPath、enginePath）
   原子写：备份 .bak-<ts> → temp → rename → re-read 校验
5. 再写 local 文件：{ cliPath, enginePath, shadow: { cliPath, enginePath } }
   shadow 记的是第 4 步**写完之后** patch 行里的值（即本次写入的新值），不是第 3 步的旧值
   shadow 的作用见 §1.5：下次读取时用它判断 patch 有没有被手改过
6. clearEnvironmentCache() → resolveEnvironment({ refresh: true, timeoutMs: 15_000 })
7. 组装 env 段返回
```

**先 patch 后 local 这个顺序不能反**：`shadow` 要记录「写 patch **之后**的 patch 值」，
否则下一次读取会立刻把自己判成过期。具体地说，第 3 步先记旧值（供回滚），第 4 步把新值写进 patch，
第 5 步把**同一个新值**写进 `shadow`——读的时候 `patch 现值 === shadow` 才认为 local 有效。
（§1.6 的判定表就是按这个语义写的。）

**回滚**：第 4 步成功、第 5 步失败时，用第 4 步的备份恢复 patch 行，返回
`written.patchFile = 'failed'` 与 `ok: false`。反之亦然。两个文件都成功才 `ok: true`。

**`shadowedBy` 现在只在一种情况下非 null**：patch 行**写不进去**（文件只读、行格式无法按行编辑、
或 `effectiveProfileRow()` 找不到可写的行）。这时 local 里的 `shadow` 记的是 patch 的**旧值**，
而 patch 没变，所以下一次读取仍然匹配 → local 生效。`shadowedBy` 的值是那句话：
`"<patch> still says cliPath=<old>; the local override carries the new value until someone edits the row"`。
agent 拿到它就知道「现在能用，但下次有人动 patch 就会回退」，可以决定要不要请用户介入。

#### 5.5.3 与 `cocos_doctor` 的关系

`cocos_doctor` 保持现有职责（诊断），只做三处减法：删 `searchRoots`/`searchDepth`/`rediscover` 三个参数、
删输出的 `search`/`persisted` 两段、把 `message` 里的修复指引从「改 YAML」改成「调 `cocos_configure_env`」。
它的 `probes` 数组**保留**——固定根候选与 `config.local.json` 候选仍要逐条列出，
这正是「为什么没探测到」的唯一可核验来源。

### 5.6 gate：两个新工具必须登记

`src/gating/names.ts`：

```ts
export const COCOS_FIND_ENV = 'cocos_find_env'
export const COCOS_CONFIGURE_ENV = 'cocos_configure_env'
// GATEABLE_TOOLS 末尾追加两项，GATEABLE_TOOL_COUNT 自动变 13
```

不登记会被 `tools.restrict()` 在 agent scope 准备期直接抛错（`names.ts:1-11` 的原话：
'a typo is not a silent no-op'）。同时：

- `src/index.ts` 的 `apply` 里加两处 `ctx.tools.register(...)`，**顺序**要与 `GATEABLE_TOOLS` 一致
  （数组注释写明「顺序 = apply 注册顺序」）。
- `src/index.ts:310-315` 的收尾日志逐字列工具名，11 → 13。
- `scripts/verify-workbench.mjs` 有**两处**硬编码 11：`:778`（`toolNames.length === 11`）与
  `:888`（`...length === 11`，在 `allFailed` 分支里），都改 13。
- `scripts/verify-gating.mjs` 有 5 处断言**名字**含字面 `eleven`（`:137` / `:159` / `:163` / `:220` / `:223`）；
  比较值走 `GATEABLE_TOOL_COUNT` 自动跟随，名字改成 `thirteen` 只为与 README 一致。

---

## 6. 回归基线

### 6.1 必须保持绿（不改断言的场景）

| 场景 | 为什么不受影响 |
| --- | --- |
| `verify-doctor.mjs` 1 Healthy machine（`:147`，12 条） | 显式 `cliPath`/`enginePath` 命中路径不变 |
| 2 Machine-level only（`:208`） | 同上 |
| 3 ABI reference（`:216`，11 条） | Node 解析完全不动 |
| 4 Half-installed engine（`:300`） | `acceptEngineRoot` + requiredFiles 判定不变 |
| 5 Half-installed CLI（`:331`） | `acceptCliCheckout` 判定不变 |
| 7 Cache and refresh（`:862`） | `refresh` 语义不变（仍绕进程内快照） |
| 8 No DSH environment（`:884`） | `profileDirectory()` 不动 |

### 6.2 必须改写断言的场景

| 场景 | 改动 |
| --- | --- |
| 6 A project that does not exist（`:365`，2 条） | **不动**。它测的是项目路径缺失（`ENOENT`），与本次改造无关——任务书把它列入受影响范围是误判，文档此处明确纠正 |
| 9 Fix shape: no CLI anywhere（`:375`，7 条） | `command` 不再是多行 YAML；改为断言 `agentAction.tool === 'cocos_configure_env'` 且 `args.cliPath` 非空 |
| 9b The snippet names the row that actually exists（`:453`，3 条） | 仍测「行名正确」，但对象从「片段里的 `name:`」变成「`agentAction.effect` 里提到的行名」 |
| 10 Fix shape: CLI found, engine missing（`:490`，5 条） | 同 9，断言 `args.enginePath` |
| 11 The resolver explains an empty engine probe list（`:535`，2 条） | 成因变了：不再是「CLI 为 null 导致 engine 候选全跳过」，而是「CLI 与 Engine 都未解析 + 固定根不存在」。断言改为：`probes` 里存在 `fixed-root` 标签的失败条目，且 `message` 含安装根路径 |
| 12 The two fix kinds stay distinguishable（`:555`，2 条） | 两种 fix 仍要能区分：一种带 `agentAction`（可写配置），一种只有 `command`（要重装/构建） |
| 15 The doctor exposes the same facts（`:741`，5 条） | 删掉对 `search` / `persisted` 两段的断言，改断言 `installRoot` 段（新增，见 6.3） |

### 6.3 必须删除的整节（6 节）

| 行 | 场景 | 原因 |
| --- | --- | --- |
| `:572` | 13 Global search roots: walk, remember, reuse（11 条） | 走查器与记忆文件都不存在 |
| `:699` | 14 A remembered checkout that disappeared（3 条） | 同上 |
| `:782` | 16 Per-call search overrides（6 条） | 三个参数已删 |
| `:906` | 17 The CLI's parent is a walk root（4 条） | cli-parent 隐式根已删 |
| `:1014` | 18 `rediscover` bypasses the snapshot cache（4 条） | `rediscover` 已删 |
| `:1069` | 19 Deleting `searchRoots` really deletes it（3 条） | 配置项已删 |

合计删除 31 条断言（实测每节 check 数：场景 13 = 11、14 = 3、16 = 6、17 = 4、18 = 4、19 = 3）。
场景 11（2 条）与 15（5 条）是**改写**不是删除，条数不变。

### 6.4 必须新增的场景（`verify-doctor.mjs` 追加 6 节）

| 新节标题 | 断言要点 |
| --- | --- |
| `20. The fixed install root is discovered without any config` | 造 `<scratch>/DSH-Data/cocos/{cocos-cli-main,engine-src}`，设 `DSH_DATA_ROOT`，清空 `cliPath`/`enginePath`/`COCOS_*`，断言两者 `source === 'fixed-root'`，且 `probes` 里两条 `fixed-root` 命中 |
| `21. A missing fixed root reports where to install` | 只设 `DSH_DATA_ROOT` 到一个空目录，断言 `ok === false`、`message` 含该路径、`installRoot.exists === false` |
| ``22. `cocos_configure_env` writes both files and re-resolves`` | 调工具传两个真实路径，断言 `written.localFile === 'yes'`、`written.patchFile === 'yes'`、`shadowedBy === null`、`env.cli.path` 命中、`ok === true`；再读回 local.json（含 `shadow`）与 patch 行确认内容 |
| `23. A hand edit to the patch row supersedes the local override` | 先用工具写一对路径，再**直接改** patch 行的 `cliPath`，然后 `resolveEnvironment({refresh:true})`：断言 `cli.root` 是新 patch 值、`warnings` 含 `superseded`、local.json **已被删除** |
| ``24. `cocos_find_env` accepts a checkout and rejects a stray directory`` | 传 `[真 checkout, 空目录]`，断言 `found` 一条、`rejected` 一条且 `reason` 是 `dist/cli.js not found` |
| `25. A patch row that cannot be edited still yields a usable override` | 把 patch 文件设只读（或造一个无法按行编辑的行），调工具写新值：断言 `written.patchFile === 'failed'`、`shadowedBy !== null`、但 `env.cli.path` **仍是新值**（local 生效），且 `warnings` 说明这条 local 会在下次 patch 变动时失效 |

新增断言约 25 条。

### 6.5 验收口径

改造完成后必须同时满足：

1. `npm run verify:doctor` 全绿（含新增 6 节、删除 6 节）。
2. `npm run verify:gating` 全绿，`GATEABLE_TOOL_COUNT === 13`。
3. `npm run verify:workbench` 全绿（`toolNames.length === 13`）。
4. `npm run verify` 全绿（796 条 → 约 790 条：删 31 加 25）。
5. 面板手动验收：清空 `cliPath`/`enginePath` 且固定根不存在 → 面板出按钮 → 点击 → 输入框出现提示词且**未发送**。

---

## 7. 改动面与分阶段实施

### 7.1 改动面（按文件）

| # | 文件 | 类型 | 动作 |
| --- | --- | --- | --- |
| 1 | `src/env/search-roots.ts` | 删除 | 整文件（537 行） |
| 2 | `src/env/persist.ts` | 删除 | 整文件（315 行） |
| 3 | `src/env/search-settings.ts` | 删除 | 整文件（67 行） |
| 4 | `src/env/install-root.ts` | **新增** | `resolveInstallRoot()` / `INSTALL_ROOT_SEGMENTS` / `FIXED_CLI_DIR` / `FIXED_ENGINE_DIR` / `PREFERRED_DRIVE` |
| 5 | `src/env/env-config.ts` | **新增** | `readLocalOverrides()` / `writeLocalOverrides()`（原子写 + 备份 + 回滚） |
| 6 | `src/env/patch-row.ts` | **新增** | `writePatchRowPaths()`：按行文本编辑 `cordis.patch.yml`，保留注释/顺序/引号 |
| 7 | `src/env/types.ts` | 改 | 删 `SearchRootOrigin` / `SearchRoot` / `SearchTrace` / `Persisted*`；`ProbePhase` 去 `'root-walk'`；`Attempt` 去 `root`/`depth`；`CliSource`/`EngineSource` 加 `'fixed-root'` 去 `'search-root'`；`EnvironmentSnapshot` 去 `search`/`persisted` 加 `installRoot`；`FixSuggestion` 加 `agentAction` |
| 8 | `src/env/cli.ts` | 改 | 删阶段 2/3；新增阶段 1.5（`readLocalOverrides`）与固定根阶段；`cliSourceFor` 简化；`CLI_DIR_NAMES` 删除；全 miss 文案改为指向安装根 + `cocos_configure_env` |
| 9 | `src/env/engine.ts` | 改 | 同上；`ENGINE_DIR_NAMES` 删除；新增固定根候选（`phase: 'fixed-root'`，**排在 project 之后、cli-derived 之前**）；`engineSourceFor` 加 `'fixed-root'` / `'local-override'` |
| 10 | `src/env/resolver.ts` | 改 | `cacheKey` 去 3 项（`searchRoots`/`searchDepth`/`persist` 标记）；删 `nextEntries`/`bypassCache`/`ambient`/`consultRecord`/`shouldWrite`/`statusFor`；环境变量 18 → 17（删 2 加 `DSH_DATA_ROOT`） |
| 11 | `src/env/fixes.ts` | 改 | 三段文案改 `agentAction`（§1.4）；保留 `parsePatchRows`/`effectiveProfileRow` 供 `patch-row.ts` 复用 |
| 12 | `src/env/profile.ts` | 改 | 改 `:44-52` 注释叙事；新增 `localOverridesPath()` |
| 13 | `src/tools/find-env-tools.ts` | **新增** | `cocos_find_env` |
| 14 | `src/tools/configure-env-tools.ts` | **新增** | `cocos_configure_env` |
| 15 | `src/tools/doctor-tools.ts` | 改 | 删 3 参数 + 2 输出段 + 5 个视图类型；加 `installRoot` 输出段；改描述 |
| 16 | `src/gating/names.ts` | 改 | 加 2 常量 + 2 项数组；`eleven` → `thirteen` |
| 17 | `src/index.ts` | 改 | `Config` 去 3 项；`apply` 去 `configureSearchDefaults`；注册 2 新工具；日志 11 → 13 |
| 18 | `src/workbench/routes-install.ts` | **新增** | `GET /install-prompt` |
| 19 | `src/workbench/routes.ts` | 改 | `groups` 加 `['install', …]`；`statePayload` 加 `installRoot`（可选） |
| 20 | `src/client.js` | 改 | `NoProject` 的 fieldset 加按钮 + 状态机 + 注入（`props.inputActions.setDraft`）+ 三级降级。**`inject` 数组不动**——`inputActions` 已在 `sidebar.right.pane.tab` 的 standard props 里（§5.4） |
| 21 | `README.md` | 改 | 48 处（§1.3） |
| 22 | `scripts/verify-doctor.mjs` | 改 | 删 6 节（13/14/16/17/18/19）/ 改 6 节（9/9b/10/11/12/15）/ 加 6 节（20-25）；场景 6 不动 |
| 23 | `scripts/verify-gating.mjs` | 改 | 计数与断言名 |
| 24 | `scripts/verify-workbench.mjs` | 改 | 两处硬编码 11（`:778`、`:888`）→ `13` |
| 25 | `scripts/verify-load.mjs` | 改 | 删 `searchRoots` 联合类型断言 |
| 26 | `docs/env-locator-design.md` | 改 | 顶部加一行「已被本文取代，见 env-install-guide-design.md」 |
| 27 | `cordis.patch.yml`（示例） | 不改 | 本插件行无需新增字段——`cliPath`/`enginePath` 早已存在 |

### 7.2 分阶段实施

| 阶段 | 内容 | 完成判据 |
| --- | --- | --- |
| **P1 拆** | 删 3 个文件 + 改 7 个文件的引用（#1-3、#7-12） | `npx tsc --noEmit` 通过；`npm run verify:doctor` 里 6 个 search 场景已删、其余仍绿 |
| **P2 立** | 加固定安装根（#4、#9 的候选、#10 的编排） | 新增场景 20/21 通过；配了 `DSH_DATA_ROOT` 就能零配置命中 |
| **P3 通** | 加两个 agent 工具 + 写盘（#5、#6、#13、#14、#16、#17） | 新增场景 22/23/24/25 通过；`GATEABLE_TOOL_COUNT === 13` |
| **P4 面** | 面板按钮 + 提示词路由（#18-20） | 手动验收 5 条（§6.5 第 5 项） |
| **P5 文** | README 48 处 + 旧设计文档标注（#21、#26） | `grep -c 'COCOS_SEARCH\|searchRoots\|searchDepth\|cocos-env\.json' README.md` 为 0 |

每阶段独立可验证、可提交。P1 之后插件行为等价（少一条兜底），P2 之后新机器可用，P3 之后 agent 可闭环。

### 7.3 风险与取舍

| # | 风险 | 影响 | 处置 |
| --- | --- | --- | --- |
| 1 | 用户已把源码装在非固定位置，且**从不点按钮** | 环境永远探测不到 | 面板在环境缺失时常驻警告行；`cocos_doctor` 的 message 直接给出 `cocos_configure_env` 的调用示例，agent 看到即可自行修复 |
| 2 | 装了固定根但没构建 | `requiredFilesPass === false` | 提示词步骤 5 强制构建并列出五个产物；`cocos_doctor` 保留两条 `npm run` 修复命令 |
| 3 | agent 写 `cordis.patch.yml` 时破坏 YAML | 宿主启动失败 | 按行文本编辑（不 round-trip）；写前备份；写后 re-read 校验；失败回滚 |
| 4 | 宿主的 `inputActions` 缺失或形态变化（旧版本 / 未来重构） | 按钮无效 | 三级：`props.inputActions.setDraft` → `requestDraftInitialization` → 剪贴板。任一环失败都不抛，最后一层保证「按钮永远有产出」（§5.4） |
| 5 | 固定根盘符枚举在慢盘上卡住 | 探测变慢 | 先试 D 盘；枚举结果进程内缓存；只在两者都未解析时枚举 |
| 6 | 删掉走查器后某些用户「恰好能跑」的环境失效 | 行为回退 | 这是用户明确要的取舍；`cocos-env.json` 存在时读一次并提示迁移（§1.3） |
| 7 | `installRoot` 硬编码 `DSH-Data` 与产品命名冲突 | 后续改名要动代码 | 常量集中在 `install-root.ts` 一个文件；`DSH_DATA_ROOT` 环境变量可覆盖 |

---

## 8. 与既有文档的关系

- `docs/env-locator-design.md`（t2/t13 产出，807 行）描述的是**本轮要删除的**机制。保留作历史记录，
  顶部加一行标注指向本文；旧文档第 10.4 节里那两条「README 与环境变量分隔符不一致」的待修项，
  随这轮行删除一起消失（本文不再保留待修项）。
- 本文 §2/§3 的固定根约定是**新增的产品级契约**，需要写进 README 的环境探测顺序表（`:330-340`）
  与故障表（`:2349`）。
- `src/env/profile.ts:44-52` 那段注释（「唯一能写配置的地方就是 cordis.patch.yml」）在新方案下不再成立，
  改为「配置有三处落点：per-call 参数、patch 行、local 覆盖文件，优先级见 README」。

---

## 9. 本方案不覆盖的两件事（与 t1 诊断一致）

这两条是「探测不到」的**另一半**原因，任何探测链都解决不了，必须在别处处理：

| # | 现象 | 实测证据 | 归属 |
| --- | --- | --- | --- |
| 1 | 插件根本没被加载：profile 的 `node_modules` 里装的是改名后的旧构建，源码树没有 `lib/` | 当时 profile `cordis.patch.yml` 的行名指向旧包；本仓库 `package.json` 的 `prepack` 对 `file:` 安装**不触发**（README:539），所以 `npm install` 后必须手动 `npm run build` | 安装/发布流程，不在本文改动面内（已修复：安装键统一为 `dsh-cocos-workbench`） |
| 2 | `hidden: true` 让 11 个 `cocos_*` 工具默认被 gate 屏蔽，需要 `/cocos on` 才可见 | `src/gating/gate.ts` + `GATEABLE_TOOLS`；§4.3 已把「先发 `/cocos on`」写进提示词第一步 | 交互默认值，本文只在提示词里绕开，不改 gate |

第 1 条意味着：**本文的改动落地后，本机仍然探测不到**，直到插件被正确构建并加载。
第 2 条是本文唯一「顺带缓解」的——提示词第一步就要求解除 gate，agent 不会在工具缺失时乱猜。

