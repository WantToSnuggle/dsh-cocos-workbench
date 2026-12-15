# dsh-cocos-workbench

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> 项目名 `dsh-cocos-workbench`。npm 包名、插件 `name` 导出、profile patch 的 `name` 字段、
> HTTP 路由前缀 `/plugins/dsh-cocos-workbench` 全部与项目名一致。
> 本地开发用 `x.y.z-dev.N` 这类预发布版本号，与 npm 上的正式版本分开；发布时去掉 `-dev.N`。

DeepSeek Harness 插件：把 Cocos Creator 项目的创建、构建、预览与 MCP 场景工具接进 DSH，
目标是「一句话到可运行产物」。

**当前状态：骨架 + 环境探测层 + 从零建项目 + 常驻 MCP 桥 + 工具分层 + 异步构建 + 本地预览 + 系统提示 + 工作区级开关 + Web 工作台 + 环境安装通道。**
已注册 **16 个工具**：`cocos_doctor`（第零层环境检查）、`cocos_find_env`（校验用户给的候选目录）、
`cocos_configure_env`（把路径写进配置并立刻复探）、`cocos_fetch`（从 GitHub 下载并逐字节校验；可执行/归档类文件
经镜像下载必须带 `expectedSha256`，子目录模式按清单里的 git blob SHA-1 校验）、
`cocos_create`（从零建一个**可构建**的项目）、
4 个场景工具、`cocos_build`（异步构建）、`cocos_preview`（本地静态预览）、3 个 MCP 桥工具与
`cocos_ping`，并向系统提示注入一段 28 行的 Cocos 使用说明（见「[系统提示](#系统提示模型引导)」）。
工具与这段提示**默认关闭**：0.1.0 起在「Cocos 工作台」里**按工作区**开启，`/cocos` 命令已移除，
见「[工作区级开关](#工作区级开关工作台里的cocos-ai-工具)」。

**另外有一个给人用的 Web 工作台**：在 DSH Web GUI 的**对话右侧栏**点「开始」面板里的
「Cocos 工作台」guide 卡片（立方体图标），就会打开 `Cocos` tab（不再常驻左上角 sidebar 列表，
也**不在会话标题栏放图标**）。面板最上面是「Cocos AI 工具」开关——它是**整个工作台的总闸**：
开着才能选项目、构建、预览、看资源；关着只剩环境卡，和缺件时的安装入口。
见「[Web 工作台](#web-工作台对话右侧栏-cocos-tab)」。

服务端有 105 个 MCP 工具。**它们不会被逐个注册给模型**——那样会把上万个 token 的
schema 塞进常驻上下文，而一次任务通常只用到两三个。插件按层暴露能力：

**第零层：环境检查**（任何 cocos 任务开始前的第一个动作）

| 工具 | 作用 |
| --- | --- |
| `cocos_doctor` | 探测并报告环境：DSH 内置 Node 24（含 ABI 校验）、cocos-cli、Engine SDK、引擎必需文件、`static/tools` 工具链。缺什么就给出**带 cwd 的修复命令**。参数：`project?` / `enginePath?` / `refresh?` / `timeoutMs?` / （没有查找根一类的参数：探测链是固定的一小串候选，见下面的「环境探测顺序」一节）。输出里另带两块诊断：`probes`（每条候选的 `label` / `candidate` / `ok` / `reason` 与 `phase`；超过 48 条时 `probesTruncated: true` 并给出 `probesTotal`）、`installRoot`（固定安装根的 `path` / `exists` / `drive` / `scope` / `enumerated`——它也是「该把两个 checkout 放哪」的答案）。 |
| `cocos_find_env` | **只校验你给的路径，不遍历、不扫盘。** 参数：`candidates`（1–16 个绝对目录）/ `kind`（`cli` / `engine` / `both`，默认 `both`）。每个候选先按自身判定一次，再按 `<候选>/cocos-cli-main` 或 `<候选>/engine-src` 判定一次；命中进 `found`（带 `matchedBy: candidate \| candidate-child`），未命中进 `rejected` 并给出具体原因（如 `dist/cli.js not found`）。用户说「源码在 X」时先跑它。 |
| `cocos_configure_env` | **把路径写进配置并立刻复探。** 参数：`cliPath?` / `enginePath?`（传 `null` 表示清除该值）/ `dryRun?`。先校验两个路径，再按行文本编辑 profile 的 `cordis.patch.yml` 里 `cocos4` 那一行的 `config:` 段，同时写 `<profile>/cocos-env.local.json`，然后在**同一次调用**里重新探测并返回新的 `env`。行写不进去（只读、格式不认识）时回 `shadowedBy` 说明哪一行没动，此时 local 覆盖仍在本次会话生效。 |

**第一层 a：从零建一个可构建的项目**

| 工具 | 作用 |
| --- | --- |
| `cocos_create` | 建项目并**立刻给一个可构建的初始场景**。参数：`project`（必填，目标目录）/ `type`（`2d`\|`3d`，默认 `3d`）/ `sceneName`（默认 `Main`）/ `templateType`（`2d`\|`3d`\|`quality`，默认同项目类型）/ `skipScene` / `timeoutMs`（默认 120s）/ `sceneTimeoutMs`（默认 300s）。返回 `{projectPath, sceneUrl, sceneUuid, buildable}`。新项目会预建 `assets/` 骨架（`scripts`、`prefabs`、`textures`、`ui`、`audio`、`resources`，3d 再加 `models`、`materials`），返回信息里用一行 `assets layout:` 重复这份约定，后续素材按类放进去。 |

**为什么它不是 `cocos create` 的薄包装。** 实测 `cocos create -j <path> -t 2d` 只写
`package.json`、`settings/v2/packages/`、`library/`、`temp/`——**不建 `assets/`，也不建场景**。
空项目直接 `cocos build` 会死在
`Build parameter startScene("") validation failed, can not find asset by uuid or url`（退出码 34）。
所以这个工具在 create 之后必然多做一步：通过常驻 daemon 调 MCP `scene-create` 建一个场景。
实测「create + scene-create + `cocos build -p web-mobile`」是 **exit 0**（32.5s，产出
`build/web-mobile/index.html`），`buildable: true` 就是这条链路的承诺。

五条语义值得记住：

- **不覆盖已有项目。** 目标目录里已有 `package.json` 时**跳过** `cocos create`（CLI 自己会打
  堆栈 + `✗ Failed to create project.` + exit 1，白等 2.5 秒），只跑场景步骤，并回一条
  warning 说明「没覆盖任何东西」。这正是「CLI 已经建过、但 build 死在 startScene」的修复路径：
  再调一次 `cocos_create` 就把场景补上。
- **预建 `assets/` 骨架。** CLI 不建 `assets/`，场景步骤只在根下留一个 `Main.scene`，所以脚手架
  成功后、场景步骤之前会预建 `assets/scripts`、`prefabs`、`textures`、`ui`、`audio`、`resources`
  （3d 再加 `models`、`materials`）。目录留空，资源库在场景步骤启动时给它们补 `.meta`；返回信息里
  一行 `assets layout:` 重复这份约定，后续素材按类放进去。**已存在的项目不补建**（同「不覆盖」原则）。
- **成功后接管 session 默认项目。** 调用 `McpService.setDefaultProjectPath()`，之后的
  `cocos_scene_*` / `cocos_build` 不用再传 `project`。**这一步在场景步骤之前**：场景失败时
  模型仍然指向刚建的项目，可以自己修。
- **场景步骤单独计时。** `cocos create` 实测 136ms–2.6s，而首次 `scene-create` 要付
  **22–40s 的 MCP 冷启动** + 引擎初始化，所以 `sceneTimeoutMs` 默认 300s，与 `timeoutMs`
  分开。两个步骤的失败原因也完全不同（引擎/脏目录 vs MCP server），所以分开报告。
- **`buildable` 以磁盘为准。** 场景步骤用 `stat` 验证 `<project>/assets/<name>.scene` 真的
  存在，而不是相信 MCP 信封的 `code: 200`。`scene-create` 返回 `code: 500` 且含
  `already exists`、而文件确实在盘时，视为**成功**（幂等复用）并加一条 warning。
- **不需要重启 MCP。** daemon 是按项目懒启动的，新建的项目第一次被调用时才拉起来。
- **daemon 起不来时不假装成功。** 场景步骤失败会保留骨架、`ok`/`buildable` 都是 `false`，
  `reason` 点名是 daemon（`daemon.start-failed: ...`）而不是 CLI，并给出两条下一步：
  `cocos_mcp_status { action: "start" }` 拉起 MCP，或 `cocos_doctor` 查环境。
  这一步的分界线很重要——「CLI 建好了」和「能构建了」是两件事。

`skipScene: true` 只建骨架，此时 `ok`/`buildable` 都是 `false`，并明确告诉你「现在 build 会
以 exit 34 失败」——这个开关是给「场景另外生成」的流程用的，不是省时间的捷径。

**新建项目时还会写三样工程约定**（只在项目原本不存在时会写，已有项目一律不碰）：

| 产物 | 内容 | 为什么要有 |
| --- | --- | --- |
| `AGENTS.md` | 10 条硬约束：构建不查类型、脚本三处名字必须一致、`@property` 不加就不生效、生命周期方法名、资源加载、别手工编辑场景和预制体、类型检查怎么跑、验证的边界 | 这些约束是「代码看起来对、游戏里却没生效」的全部来源。写进项目根，任何读 AGENTS.md 的 AI 工具都能拿到，不依赖本插件是否装着。**文件名必须是复数** `AGENTS.md`：DSH、Cursor、Copilot、Claude Code 都只按这个精确名查找，写成单数 `AGENT.md` 会静默不被加载 |
| `.gitignore` | `library/`、`temp/`、`local/`、`build/`、`profiles/`、`node_modules/` 等 | 前四个是 Cocos 生成物，体积大且可由 `assets/` 重建。**必须早于 `git init` 落盘**，否则首次 `add` 会把 `library/` 一起收进去 |
| `.git` 仓库 | `git init`（超时 5s） | 新项目直接可提交。已有 `.git` 时跳过，不会覆盖用户自己的提交历史 |

`git` 没装、不在 PATH、或目录只读时**不失败**——只记一条 warning，项目本身仍然可构建。
「有版本控制」和「能构建」是两件事，不该互相拖累。

**第一层：直接注册的场景工具**（模型最常伸手的三个，已把 `options` 包裹与 `db://` 语义抹平）

| 工具 | 作用 |
| --- | --- |
| `cocos_scene_create` | 新建场景资产（`scene-create`）。参数扁平：`baseName` / `dbURL` / `templateType`。 |
| `cocos_scene_node` | 一个节点的新增/修改/删除（合并 `scene-create-node-by-type` / `scene-update-node` / `scene-delete-node`），用 `action` 区分。 |
| `cocos_scene_batch` | **一次调用改多个节点**：`operations` 是数组，每项字段与 `cocos_scene_node` 相同，按顺序执行。实测单次 MCP 往返约 630 ms，且每次 `cocos_scene_node` 还要多花一轮模型往返——用八个按钮拼一个面板原本要八轮，现在一轮。**遇首个失败即停**并报出 `applied` / `stoppedAt` / 逐项结果；跨 MCP 调用没有事务，继续跑会把场景留在没人规划过的状态。没有回滚：失败前已生效的操作留在场景里，改掉出错那项后只重跑它之后的。 |
| `cocos_scene_query` | 读当前打开的场景或某个节点（`scene-query-current` / `scene-query-node`），用 `target` 区分。 |

**第一层 b：异步构建**

| 工具 | 作用 |
| --- | --- |
| `cocos_build` | 构建项目。**异步**：毫秒级返回 `{taskId, status:"running"}`，结果在构建结束时以会话消息推送。`action` = `start`（默认）/ `status` / `cancel`。参数：`platform?`（默认 `web-mobile`）/ `project?` / `options?` / `taskId?` / `timeoutMs?`（默认 10 分钟）。 |

`web-mobile` 实测 2m41s，所以这个工具**不能**等结果。三条语义值得记住：

- **两条路径**：优先走常驻 daemon 的 MCP `builder-build`；daemon 不可用（没装、启动失败、
  传输错误）才降级到冷路径 `node24 <cli> build -j <project> -p <platform>`。**构建真的失败时
  不降级**——CLI 会以同样方式失败，只会再花三分钟。
- **双码判定**：MCP 返回 `{code, data}`，`code === 200` 只说明**调用**成功；构建是否成功看
  `data.code`（`0` 成功、`32` 参数不合法、`34` 构建出错、`36` Creator 时代的成功码、`37` 构建繁忙、
  `38` 静态编译错）。两个 `code` 同名字段靠取值范围区分，见 `src/build/outcome.ts`。
- **失败只回一行真因**：失败时从 `<project>/temp/builder/log/<platform>-build-<时间戳>.log`
  里挖出真正的原因行（如 `Build parameter startScene("") validation failed`），
  连同日志路径一起回给模型，**不**回显几百行日志。日志路径是我们自己通过 `logDest`
  指定的，所以不必猜时间戳文件名。
- **`ok` 说的是结果，不是请求**：`ok` 在请求被拒（参数不合法、`build.busy`、项目不存在）
  **和**构建真的失败时都是 `false`；只有构建还没结束（`status:"running"`）时才保持 `true`。
  想无歧义地判断成功，读 `succeeded`——它只在构建以退出码 `0`（或 `36`）结束后才为 `true`。
  `action:"status"` 不带 `taskId` 的列表视图里没有 `succeeded`，`ok` 跟随最近一个已结束的任务。
  两个字段的 description 在 schema 里写明这层区别，见 `src/tools/build-tools.ts`。

**第一层 c：本地预览**

| 工具 | 作用 |
| --- | --- |
| `cocos_preview` | 把 `<project>/build/<platform>/` 当静态站点伺服，返回 `http://127.0.0.1:<port>/`。`action` = `start`（默认）/ `status` / `stop`。参数：`platform?`（默认 `web-mobile`）/ `project?` / `port?`（默认自动选，优先 7456）。 |

`cocos_build` 成功之后才用得上它。四条语义值得记住：

- **只伺服已有产物。** 目录不存在或没有 `index.html` 就明确失败，并告诉你先跑
  `cocos_build`（`preview.no-build` / `preview.no-index`）——它不会替你构建，也不会
  返回一个必然 404 的 URL。
- **目录 URL 必须带尾斜杠。** web-mobile 的 `index.html` 用相对引用
  （`style.css`、`src/import-map.json`、`System.import('./index.js')`），所以请求
  `/assets` 会被 301 到 `/assets/`。少了这一步，相对路径会全部解析错。
- **只读 + 只回环。** 只接受 `GET`/`HEAD`（其他方法 405 并给 `Allow`），绑定
  `127.0.0.1`，并拒绝一切越出产物目录的路径：`..`、编码后的 `%2e%2e`、反斜杠、
  NUL 字节、盘符绝对路径、UNC，以及**符号链接**（`realpath` 之后再比一次前缀）。
  前缀比较前 **root 与候选路径两边都 `resolve` 归一化**：`root` 带尾斜杠、混用
  `/` 与 `\`、或含 `..` 段时仍指同一个目录，只归一化候选会让这些写法被误判成越界。
- **端口自己找。** 先试 7456（Cocos 编辑器自己的预览端口），被占就顺序扫 24 个，
  再被占就交给 OS 分配（`notes` 里会说明实际用了哪个）。同一 `(项目, 平台)` 重复
  `start` 复用同一个服务器，不会漏端口。插件卸载时由 `ctx.effect` 全部关闭。

**第二层：目录与逃生舱**

| 工具 | 作用 |
| --- | --- |
| `cocos_mcp_list` | 按 `keyword` 搜索 105 个工具的名字与描述，返回精简列表（名字 + 截断描述）。不带 keyword 只回分组计数。 |
| `cocos_mcp_call` | 按名字调用任意 MCP 工具（通用逃生舱）。 |
| `cocos_mcp_status` | 查看/启动/停止/重启 per-project 的 MCP 常驻进程（daemon），并回显日志尾巴。 |

**第三层（MCP Resources 桥接）没有实现。**

设计文档 §8.3 把工具分层写成三层，第三层是「把 cocos-cli MCP server 的 resources
（`capabilities.resources === true`）桥接成 DSH 的附件/引用，让用户能直接在对话里引用
`db://assets/Main.scene`」。**这一层当前是缺的**，插件只实现了第一层（8 个核心工具）
与第二层（`cocos_mcp_list` / `cocos_mcp_call`）。

现状与替代路径：

| 项 | 现状 |
| --- | --- |
| 发现工具 | 走 MCP 的 **`tools/list`**（`cocos_mcp_list` 按关键词搜索、`cocos_mcp_call` 按名字调用） |
| 发现资源 | **没有** `resources/list` 桥接，也没有把资源变成对话引用的通道 |
| 想读场景/资产内容 | 用 `cocos_scene_query` 或 `cocos_mcp_call` 调对应的工具（工具能覆盖的场景远多于资源） |

也就是说：**不要指望在对话里 @ 一个 `db://` 资产**。若后续确实需要，补法是在
`src/daemon/client.ts` 加 `resources/list` + `resources/read`，再用
`ctx.systemPrompt` 或附件通道暴露——但那不在本轮范围内，当前不承诺。

`cocos_ping` 探活。

设计见 [`docs/superpowers/specs/2026-11-17-cocos4-dsh-plugin-design.md`](../docs/superpowers/specs/2026-11-17-cocos4-dsh-plugin-design.md)。

### 一句话链路

```
cocos_create  →  cocos_build  →  cocos_preview
（建项目+初始场景）  （异步，web-mobile）  （http://127.0.0.1:<port>/）
```

`cocos_create` 成功即成为 session 默认项目，所以后两步都不用再传 `project`。

### 系统提示（模型引导）

工具描述只在该工具被调用时才进入上下文，所以「先 doctor 再 create、建完场景才能 build」
这类**跨工具的纪律**必须在会话开始时就告诉模型。`src/prompt.ts` 通过
`ctx.systemPrompt.section()` 注入一个 section：

| 项 | 值 |
| --- | --- |
| section name | `dsh-cocos-workbench:cocos` |
| order | `120`（dsh-system-prompt 的 tool-guidance 区间 100-199，排在 persona `0` 与 harness identity `-100` 之后） |
| 行数 | 28 行（`MAX_PROMPT_LINES = 30`，`verify:prompt` 会断言不超） |

内容只有四块，**不含任何 MCP 工具清单**：

1. **当前项目与引擎** —— `Project: <path or "not probed yet — call cocos_doctor">`、
   `Engine: v<version> (sdk <revision>) at <path>`。
2. **六步流水线** —— `cocos_doctor` → `cocos_configure_env`（仅当第 1 步没找到 CLI/引擎）→ `cocos_create` → 三个场景工具 → `cocos_build` → `cocos_preview`。
3. **三条陷阱** —— 空项目构建报 `startScene("")`（exit 34）；系统 Node 的 ABI 141 与 Cocos 原生模块的
   ABI 137 冲突（**不要**设 `nodePath`、不要用全局 `cocos`）；中文与空格路径只走工具参数。
4. **失败模式摘要** —— 见下节 10 条，每条一行 `症状 → 修复`。
5. 末尾一句指向 `cocos_mcp_list` / `cocos_mcp_call`，并明确「~105 tools NOT registered here」。

`text` 用的是**函数而不是字符串**：`section()` 的 provider 在每次 assembly 时求值，
所以第一次 `cocos_doctor` 之后，同一会话里的提示会自动从
`not probed yet — call cocos_doctor` 变成真实的引擎版本与路径（实测
`E:\A08_AIGC\game\OpenCocos\engine-src v4.0.0-beta.2`），而**不需要重装插件**。
读取的是 `peekEnvironment()`（缓存快照），所以不会因为装配提示而触发一次探测。

`inject` 因此是 `['tools', 'systemPrompt']`——两者都在 apply 之前必须就绪，
`systemPrompt` 不能等到第一次用时再惰性取。

### 随包发布的技能（`skills/`）

插件自带两个技能（`game-design` 与 `cocos-game-code`），装在包里而不是要求用户手动拷到 `~/.dsh/skills/`。
`apply` 里用标准文件系统 provider 把它注册进宿主的 `ctx.skills`：

```ts
ctx.inject(['skills'], (skillsCtx) => {
  skillsCtx.skills.registerProvider((control) => new FileSystemSkillProvider(skillsCtx, control, {
    providerName: 'cocos-workbench',
    includeDefaultRoots: false,
    customSkillDirs: [SKILLS_DIR],   // = fileURLToPath(new URL('../skills', import.meta.url))
  }))
})
```

三处容易做错的地方：

| 坑 | 后果 | 正确做法 |
| --- | --- | --- |
| 把 `skills` 写进插件的 `inject` 数组 | 宿主没装 `@deepseek-ai/dsh-skill` 时**整行插件挂起**，16 个工具一起消失 | 用 `ctx.inject(['skills'], …)` 做软依赖，缺了只是少一个技能 |
| `includeDefaultRoots: true` | 这个 provider 会连 `~/.dsh/skills/`、项目 `.dsh/skills/` 一起扫，和宿主的 `filesystem` provider 重复发现，日志刷「higher-priority skill already exists」 | 传 `false`，只扫自己的目录 |
| `package.json` 的 `files` 漏了 `"skills"` | 本地 `file:` 装能用，发到 npm 后技能目录不进 tarball，装完没技能 | 加进 `files` 白名单 |

重名时按 rank 决出：本目录是 `custom`（rank 300），高于用户级 `~/.dsh/skills/`（rank 400），
所以用户自己那份同名技能装了插件后会被插件版盖住。

### 失败模式与修复（`FAILURE_PLAYBOOK`）

`src/prompt.ts` 的 `FAILURE_PLAYBOOK` 把设计文档 §9 的十种失败模式写成结构化数据
（`id` / `symptom` / `cause` / `fix` / `automatic`），一处定义、三处使用：

- 渲染进系统提示（每条一行 `症状 → 修复`）；
- `failureHint(text)` 在**工具失败时**把对应修复命令追加到结果末尾
  （`cocos_build` 的 failed 分支用 `errorLine + reason`、`cocos_mcp_call` 与
  `cocos_mcp_status` 用错误文案匹配），模型不必回头再读提示；
- `explainFailure(text)` 供测试与将来的诊断工具按 id 取整行。

| id | 症状 | 谁负责兜住 |
| --- | --- | --- |
| `system-node` | `NODE_MODULE_VERSION 137 vs 141` | 探测层直接拒绝 ABI 不匹配的 Node，`cocos_doctor` 报错并要求移除 `nodePath` |
| `engine-uncompiled` | `requiredFiles` 缺 `bin/*.js` 或 `.declarations/` | `cocos_doctor` 同时给出两条命令：CLI 根 `npm run compiler:engine`、引擎根 `npm run build:declaration` |
| `toolchain-missing` | 构建晚期报缺可执行文件（纹理压缩 / 光照烘焙） | 先问用户，再在 CLI 根跑 `npm run download-tools`（约 500 MB；`setup:cli` 末尾也会跑到它，但 doctor 给的是这一条）。这是可选项：`static/tools` 不全本身只是 warning，doctor 会在 `fix:` 下标明 optional，不要自行去跑；已存在的条目不重下，要重下得先删 `static/tools` 下对应目录——它没有 `--force` |
| `empty-project` | `Build parameter startScene("") validation failed`（exit 34） | `cocos_create` 建骨架时顺手建启动场景；`cocos_build` 的失败文案会提示补 `cocos_scene_create` |
| `port-conflict` | `EADDRINUSE` 或握手超时 | 拉起前先挑空闲端口（9527 → 随机 10000-60000），`cocos_mcp_status` 回报实际端口 |
| `daemon-crash` | `cocos_mcp_call` 传输错误 / 握手超时 | 每个失败预算自动重启 1 次；用尽后构建降级到冷路径，`cocos_mcp_status { restart: true }` 可手动重置 |
| `build-timeout` | 任务以 `build.timeout` 结束 | 10 分钟上限，到点杀进程树并**保留 `logPath`**，提示读日志再重试 |
| `path-encoding` | 明明存在的路径报 `ENOENT` / `spawn EINVAL` | 所有 spawn 一律 argv 数组、不经 shell；这条**故意没有自动匹配**——`ENOENT` 无法与真的缺文件区分 |
| `platform-unregistered` | `Unsupported platform <id> for build command!` | `cocos_doctor` 按 `CLI_PLATFORMS` 逐个查 `dist/core/builder/platforms/<id>/package.json`，缺了就建议 `npm run build:platform-views`（只重发平台资产）或整跑 `npm run build` |
| `declaration-silent` | `build:declaration` 打出 `Input file … not found.` 却 exit 0、`cc.d.ts` 不出现 | `cocos_doctor` 的 `requiredFiles` 会点名缺哪两个声明文件——**退出码在这里不可信**，只能按产物是否存在判定 |

`verify:prompt` 断言这 10 条 id 齐全、四字段非空、10 条 `fix` 都出现在渲染文本里，
并且三条有代表性的错误串（ABI、`startScene`、`EADDRINUSE`）能被 `explainFailure` 命中，
而无关错误串必须返回 `undefined`（不硬套最像的那条）。

### 工作区级开关（工作台里的「Cocos AI 工具」）

16 个工具的 schema 约 9.5–10.5 KB/步（`cocos_doctor` 一个就约 900 字符），28 行系统提示也只在
真做 Cocos 任务的会话里有意义。所以工具**默认关闭**，开关的粒度是**工作区**而不是会话：
不需要时不改 profile、不换 agent preset——只在**每个 agent 自己的 scope** 上叠一层 restriction。

**怎么用。** 打开对话右侧栏的「Cocos 工作台」tab，面板**最上面**常驻一条「Cocos AI 工具」——
它是整个工作台的总闸：

| 状态 | 你看到的 | 点了会发生什么 |
| --- | --- | --- |
| 关（默认） | 淡琥珀色卡片：「未开启。打开右侧的开关，就能在这里选择项目、构建和预览；本工作区的会话也能调用 14 个 cocos_* 工具。」+ 工作区路径 + 开关。**下面只有环境卡**（引擎 / CLI 的版本与路径）；缺件时环境卡里多一个「开启并让 agent 安装环境」 | `POST /tools { sid, enabled: true }` → **本工作区的所有会话**（正在进行的、之后新开的、子 agent）从下一步起看到工具；面板随即显示项目卡，或已选项目的项目下拉框、标签页和「游戏」页 |
| 开 | 一行：「已开启，对本工作区的所有会话生效……」+ 开关 + [⋯]（展开后是「停止引擎」）；已选项目时这一行右端是「项目：」下拉框；工作区路径在悬浮提示里 | 关掉 → 同样对本工作区所有会话从下一步起生效；**不杀进程**；正在跑的预览会被收掉（关闭态不再显示它），构建不取消、跑完为止 |
| 无法确定工作区 | 「无法确定本会话所属的工作区，暂不能开启。」+ Host 给的原因；开关禁用，安装入口也禁用（悬浮提示是同一个原因） | — |

- **记忆跟随工作区。** 开启状态记在 `<profile>/cocos-switch.json`，按规范化后的工作区路径
  （会话头上的 `cwd`：统一斜杠、去尾斜杠、折叠大小写）分键。工作区 A 开过，A 的所有会话
  （含 DSH 重启之后）都有工具；工作区 B 没开，B 的会话一个也看不到；A、B 互不影响。
- **同一工作区的多个窗口是最终一致的。** 另一个窗口翻过开关后，这里的工具表由 Host 立即
  同步（写入会对所有已知 agent 全量重算），面板则在窗口重新获得焦点、或页面重新可见时
  对一次账。开关是低频操作，不值得为此轮询。
- **目录先问宿主。** 记录文件的位置取宿主的 `profileContext.dir`；宿主给不出这个服务时
  才退回 `DSH_PROFILE_DIR` / `DSH_HOME` 环境变量——`DSH_PROFILE_DIR` 是宿主注入到 *shell
  调用*里的，主进程里不一定有。两者都没有时开关只在本次进程有效，面板会提示「重启后需要
  重新开启」。
- **`/cocos` 命令已移除**（0.1.0 起）。输入 `/cocos on` 会被当作普通聊天文本。
- **开关是工作台的总闸。** 关着时工作台只画环境卡；缺件时的「开启并让 agent 安装环境」会
  先为本工作区开启工具，再把安装提示词放进输入框（安装要用 `cocos_doctor` / `cocos_fetch` /
  `cocos_configure_env`，它们都在开关后面）。项目下拉框、标签页、「游戏」页和待机手机壳
  都不画。右侧栏里的 tab
  入口本身不受影响，只是打开后只有上面那一块。

> **升级提示（破坏性变更）。** 0.0.x 默认可见；0.1.0 起**默认隐藏**，升级后每个工作区都要先去
> 工作台开一次。如果你的宿主没有工作台（没有 `webServer` 服务），在插件那一行写
> `hidden: false` 恢复全局可见、不看开关。

#### 「停止引擎」：显式回收引擎进程，没有空闲超时

用户的要求是「不要在后台持续运行，只有 on 才运行」。实现方式是**只给显式指令**：
插件里**没有任何空闲计时器**，引擎进程的死法只有四种——插件卸载 / DSH 退出、
`cocos_mcp_status { action: "stop" }`、`cocos_preview { action: "stop" }`（要能确定是哪个项目：参数、会话默认或插件配置；
一个都没有时它会被拒绝，而不是把所有项目的预览一起关掉）、以及
工作台里的「停止引擎」按钮（`POST /engine/stop`）。

**什么都不做的时机**（这也是默认隐藏的实际作用）：插件加载、DSH 重启、
`cocos_ping`、`cocos_doctor`、`cocos_create` 都**不**拉起引擎进程——`cocos_create`
走 CLI 子进程用完即退，`cocos_doctor` 的报告里明写 `Runtime interfaces: not tested
(engine is not loaded)`。会拉起的只有 `cocos_scene_*`、`cocos_mcp_*`，以及走 MCP 传输
的 `cocos_build`。所以隐藏态下模型根本调不到这些工具，也就拉不起来。

**「停止引擎」停什么、不停什么：**

| 目标 | 「停止引擎」的行为 |
| --- | --- |
| MCP daemon（`cocos start-mcp-server`，含 scene worker 子进程） | **杀进程树**（Windows 上 `taskkill /T /F`） |
| 预览 HTTP 服务（7456 端口，进程内） | **关闭** |
| **正在跑的构建** | **拒绝整个回收**，并在回复里列出 task id |

拒绝的理由：构建持有子进程和一份写了一半的输出目录，中途杀掉会留下用户没要求的坏状态。
面板会明说 `Engine processes were kept: build task build-xxx is still running.`，
等构建结束再点一次即可。

**一个容易踩的差异**：`reclaimEngines()` 走的是 `McpService.stopAll()`，**不是** `dispose()`。
`dispose()` 会把服务标记为已销毁（`#disposed`），之后所有调用都抛
`the plugin was unloaded`；`stopAll()` 只丢进程，下一次需要引擎的调用会**按需重新拉起**。
`verify:reclaim` 就是按这个顺序断言的：真起一个 daemon → 在工作台里关掉开关之后它还在 →
点「停止引擎」之后它没了 → 再调一次工具它又回来了。

代价要提前知道：杀掉之后第一次调用要等 **20–30 秒冷启动**。所以遮挡工具（便宜、随时切）
和杀进程（贵、要等）是两个动作：关掉开关只做前者，并不杀掉已经在跑的进程。「停止引擎」
收在开关开着时的「⋯」里，不和开关并排；关闭态按约定只留环境和安装入口，要停引擎得先再开一次。

**遮挡的是什么。** 两样一起走：14 个 `cocos_*` 工具的 schema 从工具表里消失，
`dsh-cocos-workbench:cocos` 那段 28 行系统提示同时变成空串（`registerSystemPrompt` 的 `text`
是 provider，按 `assembleCtx.scope` 决定返回正文还是空串——section 本身无条件注册）。
**从下一步生效**：当前这一步模型看到的工具表，是进入这一步时就算好的。
不带会话 scope 的提示装配没有工作区可查，同样跟随默认值——默认配置下那一段是空串。

**工具始终是全量注册的。** 开关不改注册，只在工作区里每个 agent 自己的 scope 上
`ctx.tools.restrict({ deny: [...14 个名字] })`。三个直接后果：

- **全局视图永远是 14 个。** 不带 scope 的 `ctx.tools.schemas()` 看不到任何遮挡——
  `verify:gating` 专门断言了这一点（隐藏态下全局仍是 14 个）。
- **关掉再打开是撤销一层 restriction**，不是重新注册。工具对象身份、`execute` 路径、
  别的插件对它们的引用都不变。
- **插件本身没被禁用。** daemon 的生命周期不受影响，只是这个会话调不到那些工具而已。

**默认值。** `hidden` 缺省就是 `true`：没在工作台里开过的工作区一律隐藏。写 `hidden: false`
则反过来——全局可见、不看开关，是给没有工作台可点的宿主留的出口：

```yaml
- id: cocos4
  name: dsh-cocos-workbench
  config:
    enabled: true
    # 不写这一行 = 默认隐藏，在「Cocos 工作台」里按工作区开启
    hidden: false
    cliPath: <workspace>/cocos-cli-main
    enginePath: <workspace>/engine-src
```

`hidden` 与 `enabled` 是两件事：`enabled: false` **一个工具都不注册**（整个插件静默，
连 `cocos_ping` 都没有）；`hidden` 怎么写都**全部注册**，区别只在未开启的工作区看不看得到。
在工作台里显式关掉的工作区，在 `hidden: false` 下同样是隐藏的——文件里的记录优先于配置。

#### 为什么每个 agent 都要自己的 mask（scope 拓扑真相）

设计文档 §7.2.1 假设「父 agent 的 mask 会通过作用域链继承到子 agent」。**这个假设是错的**，
t27 实测推翻：

- `@deepseek-ai/dsh-agent-presets` 的 `mount()` 与 `composeFrom()` 都执行
  `bindScopeParent(agentKey, standing.key)`——父 agent 与子 agent 的 scope 都挂在
  **preset 的 standing composition** 下，互为**兄弟**，不是父子。
- 实测（父 scope 上加 `restrict({ deny: ['probe_tool'] })`）：
  `parent chain: ['parent','standing']`、`child chain: ['child','standing']`、
  `child chain contains parent agent? false`；结果 **父看不到、子仍看得到**。

所以实现不是「给父加 mask 让子继承」，而是：

- **每个 agent（含子 agent）各自在自己的 scope 上加 mask**；
- **决策不再沿 session lineage 继承**：每个 agent 读自己会话头上的 `cwd`，去记录文件里查
  它所在的工作区。实测 414 个子 agent 的会话头**全都**带着与父相同的 `cwd`，所以父子天然
  一致；沿 `parentSession` 上溯只剩一个用途——万一某个子 agent 的头上没有 `cwd`，就借父的；
  连父都找不到就回落 `config.hidden`；
- 写入走 `reapply()` **全量重算**，所以同一工作区的其它会话（含子 agent）在同一次调用里
  跟着变，不会出现「这个会话的工具表变了、那个会话还是旧的」的中间态。

**用户要的行为没有打折**：工作区开 → 该工作区的会话与子 agent 都可见；工作区关 → 都不可见；
先 spawn 子 agent、再翻工作区开关 → 子 agent 下一步即跟着变。`verify:gating` 对这几种时序
都有断言。

判断「要不要去借父的 cwd」只看 `session.header.origin === 'subagent'`，**不看 `parentSession`**：
fork / resume 出来的人类会话同样带 `parentSession`，它们带着同一个 `cwd`，跟随的就是同一个
工作区开关。

### 环境探测顺序（`src/env/`）

`cocos_doctor` 与 daemon 启动共用同一个探测层。它是一条**固定的一小串候选**：没有向上走查、
没有「上次命中被记住」、没有磁盘扫描，**候选链里也没有任何写死的本机路径**（设计文档 §5
anti-goal 2）：每个候选要么由使用者显式指定（工具参数 / 插件配置 / 环境变量 / 本地覆盖 /
项目设置），要么来自产品级约定（固定安装根），要么从插件自身位置或已解析的 CLI 推导出来。

| 目标 | 顺序 |
| --- | --- |
| **Node** | ①插件配置 `nodePath` ②`DSH_NODE_EXECUTABLE` ③`DSH_INSTALL_DIR` ④`DSH_RUNTIME_DIR` ⑤宿主可执行文件所在前缀 ⑥环境变量前缀（`DSH_RUNTIME_DIR` / `DSH_INSTALL_ROOT` / `COCOS_DSH_PREFIX`）与用户级约定（`%LOCALAPPDATA%\Programs\DSH`、`%ProgramFiles%\DSH`）。每个候选都拼 `resources/runtime/primary-runtime/dependencies/node/bin/node.exe` 并**实测** `process.version\|process.versions.modules`。 |
| **CLI** | ①插件配置 `cliPath`（就是 profile `cordis.patch.yml` 里 `cocos4` 那一行）②`COCOS_CLI_PATH` / `COCOS_CLI_HOME` ③`<profile>/cocos-env.local.json`——`cocos_configure_env` 写的镜像，只在它记的 `shadow` 与 ① 仍然一致时生效 ④**固定安装根** `<安装根>/cocos-cli-main` ⑤插件同级与用户级约定（`<plugin>/../cocos-cli-main`、`<plugin>/../cocos-cli`、`%USERPROFILE%\cocos-cli`、`$HOME/cocos-cli`、`%LOCALAPPDATA%\cocos-cli`）。接受条件 = 目录存在且 `dist/cli.js` 是文件。 |
| **Engine** | ①插件配置 `enginePath` ②`COCOS_ENGINE_PATH` ③`<profile>/cocos-env.local.json` 的 `enginePath`（同一条 `shadow` 规则）④项目 `settings/cocos.config.json` 的 `engineSdk.path` ⑤**固定安装根** `<安装根>/engine-src` ⑥从已解析的 CLI 推导：`<cliPath>/config.local.json` 的 `enginePath`、`<cliPath>/packages/engine`。接受条件 = 目录 + `package.json.version` 是字符串（**编译状态不参与判定**，缺 `bin/` 只是 `requiredFilesPass: false`）。 |

**可覆盖的环境变量**（都在插件配置之后、本地覆盖与后续推导之前生效；它们在探测缓存键里，所以宿主进程里
值变了下次探测就会重算，不需要重载插件。注意读的是**宿主进程自己的**环境，在别的 shell 里
`export` 不会影响已经在跑的 DSH——那条路要么重启宿主，要么改用插件配置）：

| 变量 | 作用 |
| --- | --- |
| `COCOS_CLI_PATH` | cocos-cli checkout 根目录（也接受 `<root>/dist/cli.js`）。等价于插件配置的 `cliPath`。 |
| `COCOS_CLI_HOME` | 同上，历史别名。 |
| `COCOS_ENGINE_PATH` | Engine SDK 根目录。等价于插件配置的 `enginePath`。 |
| `DSH_DATA_ROOT` | 数据根，用来定位固定安装根。`<base>/DSH-Data/cocos`、`<base>/cocos`、或直接一个已经含 `cocos-cli-main/` 或 `engine-src/` 的目录，三种写法都认；都不存在时按 `<base>/DSH-Data/cocos` 处理。见下面的「固定安装根」。 |
| `DSH_INSTALL_ROOT` / `COCOS_DSH_PREFIX` | DSH 安装根目录，用于定位内置 Node 24。一般不需要：`DSH_NODE_EXECUTABLE` / `DSH_INSTALL_DIR` 已经能推导出来。 |

**绝不静默回退到系统 Node。** ABI 基准取自 DSH 内置二进制的**实测**值（当前 137），
不是 `process.versions.modules`——因为宿主可能是别的 Node 在跑插件。配置里显式指定
`nodePath` 而 ABI 不匹配时进 `errors`（硬失败），探测到的候选不匹配只进 `warnings`。

探测结果**进程内缓存**；`cocos_doctor` 传 `refresh: true` 强制重探（缓存键含
`projectPath` / `cliPath` / `enginePath` / `nodePath` 与上面每一个环境变量）。

#### 优先级：显式 > 镜像 > 项目 > 固定根 > 推导 > 约定

把上面表格里 CLI / Engine 两行摊平，就是探测链的完整顺序（编号与面板提示词里的步骤 7 逐条对应）：

| 级 | 来源 | 说明 |
| --- | --- | --- |
| ① | 工具参数显式给的 `cliPath` / `enginePath` | 按次覆盖；`cocos_doctor` 的 `enginePath` 参数走这条 |
| ② | 环境变量 `COCOS_CLI_PATH` / `COCOS_CLI_HOME` / `COCOS_ENGINE_PATH` | 读的是宿主进程自己的环境 |
| ③ | `<profile>/cocos-env.local.json`——`cocos_configure_env` 写的镜像，带 `shadow` 指纹 | 只在 `shadow` 与 ④ 一致时生效 |
| ④ | profile `cordis.patch.yml` 里 `cocos4` 那一行的 `cliPath` / `enginePath` | 持久答案 |
| ⑤ | 项目 `settings/cocos.config.json` 的 `engineSdk.path`（只影响 Engine） | 项目级声明 |
| ⑥ | 固定安装根 `<安装根>/cocos-cli-main`、`<安装根>/engine-src` | 产品级约定，见下 |
| ⑦ | `<cliPath>/config.local.json` 的 `enginePath`、`<cliPath>/packages/engine`（只影响 Engine） | 已经有 CLI 时零成本 |
| ⑧ | 插件同级与用户级约定（只影响 CLI） | 单机全局安装 |

③ 和 ④ 在实现里由同一个候选生成器读：patch 行有可用值就先命中它，③ 只在 ④ 写不进去（只读、行格式
不认识）或 ④ 的值不可接受时才回答。两者正常时指向同一个路径，所以顺序不影响结果；唯一可见的差别是
**手改 ④ 会让 ③ 立刻作废并被删除**——镜像不是第二个真相源。

##### 固定安装根（`<DRIVE>:/DSH-Data/cocos`）

产品级约定：Cocos 需要的东西都放在**一个**位置，两个目录名写死在 `src/env/install-root.ts` 里，
探测层不再猜。这替代了旧版的向上走查——固定根是关于产品的事实，不是关于这台机器的猜测，
所以它能被写进修复指令，也能被 agent 直接建出来。

```
<安装根>/
├── cocos-cli-main/     # CLI checkout（判据：dist/cli.js 是文件）
└── engine-src/         # Engine SDK（判据：package.json.version 是字符串）
```

**安装根怎么定**（`installRootPath()` / `describeInstallRoot()`，两者都不搜索盘上的目录、只判断盘根在不在）：

| 情形 | 结果 | `scope` |
| --- | --- | --- |
| 设了 `DSH_DATA_ROOT`，且 `<base>/DSH-Data/cocos` 存在 | 用它 | `env` |
| 设了 `DSH_DATA_ROOT`，`<base>/cocos` 存在 | 用它 | `env` |
| 设了 `DSH_DATA_ROOT`，`<base>` 自身就含 `cocos-cli-main/` 或 `engine-src/` | 用 `<base>` 本身 | `env` |
| 设了 `DSH_DATA_ROOT`，以上都不存在 | 仍报 `<base>/DSH-Data/cocos`（`exists: false`） | `env` |
| Windows 且没设变量 | `D:\DSH-Data\cocos`；`D:` 的**盘根**不存在时改用第一个盘根存在的盘（`C`、`E`…`Z`） | `drive` |
| 非 Windows | `<home>/DSH-Data/cocos` | `home` |

**盘符是两层，问的是两个不同的问题，都不能省。**

*选盘*（`pickInstallDrive()`）：只判盘根在不在。`D:` 的盘根存在就直接用它——一次 `stat`，其余盘一个都不碰；
不存在才按 `C`、`E`…`Z`（跳过 `A`/`B`）找第一个盘根存在的盘。这一层省不掉，因为「`D:\` 不存在」和
「`D:\DSH-Data\cocos` 不存在」在 `stat` 眼里是同一个 `ENOENT`——不单独探盘根，就会给出一条**谁也创建不出来**
的修复指令：agent 执行 `mkdir D:\DSH-Data\cocos` 只会拿到 `ENOENT`，而指令又禁止它自己换盘。

*找已有安装根*（`resolveInstallRoot()`）：先试选出来的那个盘，没命中再按 `C`、`E`…`Z` 试一遍
`<盘>:\DSH-Data\cocos`，命中即停。它**只在 CLI 与 Engine 都没解析出来时**被调用一次，结果按
`DSH_DATA_ROOT` / `DSH_HOME` 记忆化到进程内。面板每次轮询用的是 `describeInstallRoot()`——只做选盘那一层，
外加一次对路径本身的 `stat`。

`installRoot.enumerated` 的含义是「这个答案牵扯到了首选盘以外的东西」：路径因换盘而搬家时为 `true`；
`resolveInstallRoot()` 真的翻过其它盘时为 `true`（**包括翻遍所有盘都没找到**的情况）；`env` 与 `home`
两种 scope 从不碰别的盘，恒为 `false`。所以**判「是不是换了盘」要用 `drive !== 'D'`，不能用 `enumerated`**。

不查 `wmic`（当前 Windows 已移除）也不调 `Get-PSDrive`（约 1 秒）：盘根与目录用同一个 `stat` 探。
本机实测 `isDirectory('D:/')` 单次约 6 µs，整个 `describeInstallRoot()` 约 24 µs——面板轮询完全无感。

##### 本地覆盖（`<profile>/cocos-env.local.json`）

`cocos_configure_env` 写两个文件：patch 行（持久答案，下一轮仍然生效）与这份本地覆盖（**这一次**就生效）。
本地覆盖带一个 `shadow` 指纹——写它时 patch 行是什么值：

```json
{
    "schemaVersion": 1,
    "cliPath": "E:/work/cocos-cli-main",
    "enginePath": "E:/work/engine-src",
    "shadow": { "cliPath": "E:/work/cocos-cli-main", "enginePath": "E:/work/engine-src" }
}
```

读取时先比一次：patch 行的现值与 `shadow` 一致 → 文件可用（探测里出现一条 `phase: local-override` 的候选）；
不一致 → **用户手改过 patch，以 patch 为准**，这个文件被删除，并在 `warnings` 里说明它已被取代。
解析失败、`schemaVersion` 不认识、或写它的时候 profile 里还没有这一行而现在已经有了，也一样删除 + warning。
读不动（权限、磁盘）只降级成「没有这个文件」，绝不让一个可选文件挡住整条探测链。

**想重探就 `refresh: true`**（丢掉进程内快照）；想让它忘掉手改的答案，就改 patch 行——镜像会跟着作废。

##### 为什么装进 profile 后要靠 ①/③/④ 或固定安装根

插件自己的安装位置只在开发期是「同级目录」：

```
<workspace>/dsh-cocos-workbench          ← 插件（开发期，直接跑源码）
<workspace>/cocos-cli-main               ← ⑧ 的 sibling 候选第 0 级就命中
```

一旦 `dsh plugin add` 把它装进 profile，插件变成 `<profile>/node_modules/dsh-cocos-workbench`，
同级候选只到 `<profile>/node_modules/`，**没有任何一级是工作区**。这时四条路：写 ④（最稳）、
调 `cocos_configure_env`（同时写 ④ 和 ③，**推荐**）、把两个 checkout 放到固定安装根（⑥，
机器级约定，一次到位）、或让 ⑧ 的用户级约定碰运气（只在 checkout 恰好在 `~/cocos-cli` 时成立）。

## 目录结构

```
dsh-cocos-workbench/
├── package.json          # type=module，main/types 指向 lib/，dsh.bundle.patch 声明为 bundle，files 含 locale 与 skills
├── cordis.patch.yml      # 插件自己的 bundle patch：一行 insert，id=cocos4
├── skills/               # 随包发布的技能（apply 时注册进 ctx.skills，装完即用，无需手动拷贝）
│   ├── game-design/      # 游戏设计文档：引导式访谈 → 带数值与决策理由的 GDD
│   │   ├── SKILL.md      # 核心规则「问完再写」+ 四问 + 必写章节
│   │   └── references/   # interview.md（13 品类默认值 + 提问脚本）、document.md（骨架 + 完整示例）
│   └── cocos-game-code/  # 写游戏逻辑代码：脚本 → 挂载 → 构建 → 试玩验证的闭环
│       ├── SKILL.md      # 四条硬约束：构建不查类型 / 三处名字一致 / @property 声明 / 生命周期方法名
│       └── references/   # api.md（引擎 API 速查）、verify.md（类型检查）、workflow.md（完整调用序列）
├── locale/               # 插件页显示名与描述（en.json / zh.json，被 exports 通配导出）
│   ├── en.json           # { meta: { title, description } }
│   └── zh.json           # 中文界面读这份；缺键回落 en
├── tsconfig.json         # tsc 从 src/ 编到 lib/（NodeNext + declaration）
├── src/index.ts          # 插件入口：name / inject / Config / apply(ctx)
├── src/prompt.ts         # 系统提示 section + FAILURE_PLAYBOOK（10 条失败模式）+ failureHint
├── src/gating/           # 工作区级开关（每个 agent 一层 deny mask，决策读会话头上的 cwd）
│   ├── names.ts          # 16 个工具名的单一真相来源（10 个注册点都从此导入）
│   ├── types.ts          # GateMode / GateSource / GateDecision / AppliedGate
│   ├── store.ts          # <profile>/cocos-switch.json 的读写（按规范化工作区路径分键，原子写）
│   └── gate.ts           # 四个钩子 + 每 agent 一层 restrict + applying 防重入
├── src/reclaim.ts        # 显式回收引擎进程（daemon 树 + preview 服务），被构建拒绝
├── src/mcp.ts            # 对外门面：McpService + install/get/mcpCall/mcpListTools 单例
├── src/env/              # 环境探测层（第零层，cocos_doctor 与 daemon 共用）
│   ├── resolver.ts       # resolveEnvironment() 编排 + 进程内缓存 + 配置默认值注入
│   ├── node.ts           # DSH 内置 Node 24 探测 + ABI 实测校验（绝不回退系统 Node）
│   ├── cli.ts            # cocos-cli 根目录探测 + config.local.json 解析
│   ├── engine.ts         # Engine SDK 探测 + 兼容性策略 + requiredFiles 检查
│   ├── toolchain.ts      # static/tools 工具链完整性（essential / manifest.json）
│   ├── doctor.ts         # 调 `node24 dist/cli.js doctor --json` 并解析报告
│   ├── fixes.ts          # 半装状态 → 带 cwd 的修复命令
│   ├── process.ts        # 子进程封装：spawn 数组传参、超时、abort、输出截断
│   ├── install-root.ts   # 固定安装根 <DRIVE>:/DSH-Data/cocos（选盘 + 找已有安装根）
│   ├── env-config.ts     # <profile>/cocos-env.local.json 的读写 + shadow 指纹判定
│   ├── patch-row.ts      # 按行文本编辑 patch 里 cocos 行的 config 段（不 round-trip YAML）
│   ├── profile.ts        # profile 目录、cordis.patch.yml 与本地覆盖文件的位置（唯一真相）
│   ├── fs-util.ts        # BOM 安全的 JSON 读取等
│   └── types.ts          # EnvironmentSnapshot / Attempt / FixSuggestion 等
├── src/tools/doctor-tools.ts # 第零层：cocos_doctor
├── src/tools/find-env-tools.ts # 第零层：cocos_find_env（只校验给定路径）
├── src/tools/configure-env-tools.ts # 第零层：cocos_configure_env（写配置 + 复探）
├── src/tools/create-tools.ts # 第一层 a：cocos_create（建项目 + 初始场景）
├── src/tools/scene-tools.ts # 第一层：cocos_scene_create / cocos_scene_node / cocos_scene_batch / cocos_scene_query
├── src/tools/build-tools.ts # 第一层 b：cocos_build（异步）
├── src/tools/preview-tools.ts # 第一层 c：cocos_preview（本地静态预览）
├── src/tools/mcp-tools.ts   # 第二层：cocos_mcp_status / cocos_mcp_list / cocos_mcp_call
├── src/create/           # 建项目域（cocos_create 的全部实现）
│   ├── creator.ts        # 编排：环境 → scaffold → 场景 → session 默认项目
│   ├── scaffold.ts       # `cocos create` + assets 骨架 + 设计文档目录 + AGENTS.md/.gitignore/git init
│   ├── scene.ts          # MCP scene-create + 磁盘校验 + 幂等复用
│   └── types.ts          # CreateRequest / CreateOutcome / ScaffoldResult / SceneResult
├── src/preview/          # 预览域（cocos_preview 的全部实现）
│   ├── manager.ts        # per-(项目,平台) 服务器注册表 + 产物存在性校验 + 卸载清理
│   ├── server.ts         # 只读静态服务器：MIME、Range、目录 301、路径逃逸防护
│   ├── mime.ts           # 扩展名 → Content-Type（.js / .wasm / .json / .ttf ...）
│   └── types.ts          # PreviewStatus / PreviewRequest / PreviewState
├── src/build/            # 构建域（cocos_build 的全部实现）
│   ├── manager.ts        # 异步任务注册表：start/status/cancel、单项目串行、完成时推送通知
│   ├── transport-mcp.ts  # 首选路径：daemon 的 builder-build
│   ├── transport-cli.ts  # 降级路径：node24 <cli> build（临时 build-config.json 传 options）
│   ├── outcome.ts        # 双码归一化：信封 code(200/500) vs builder code(0/32/34/36/37/38/50)
│   ├── log.ts            # builder 日志解析：挖出真因行、进度、日志目录定位
│   ├── fs.ts             # 目录体积递归测量、字节/时长格式化、project:// 地址解析
│   ├── logger.ts         # 构建层日志 shim（由 apply 注入 ctx.logger）
│   └── types.ts          # BuildTask / BuildRequest / NoticeSink
├── src/daemon/
│   ├── manager.ts        # CocosDaemon 状态机 + DaemonRegistry（per-project 复用）
│   ├── client.ts         # 最小 JSON-RPC 2.0 客户端（POST /mcp，SSE 兼容）
│   ├── port.ts           # 端口探测（9527 被占则随机 10000-60000）
│   ├── process-tree.ts   # taskkill /T /F 杀进程树（Windows 必须，否则 scene worker 残留）
│   ├── resolve.ts        # 同步版 Node + cli.js 存在性检查（复用 env/node + env/cli 的候选）
│   ├── errors.ts         # DaemonError / McpRpcError / McpTransportError
│   └── types.ts          # DaemonState / DaemonStatus / McpToolInfo / McpToolOutcome
├── src/workbench/        # Web 工作台宿主侧（30 条 HTTP 路由，见「工作台」一节）
│   ├── types.ts          # WorkbenchResult 信封 + WB_CODES（29 个码）+ WORKBENCH_PLATFORMS
│   ├── routes.ts         # 路由基座：defineRoute / envelope / DSH 访问校验 / loopback 门 / 405 / statusFor 全量表
│   ├── routes-run.ts     # POST /run、/build、/build/cancel、/preview、/preview/stop + GET /build/status、/build/log
│   ├── routes-project.ts # GET /projects?sid=、POST /project（项目选择器，只写会话内存）
│   ├── project-scan.ts   # 工作区扫描：creator.version 判定 / 排除目录 / 深度 3 / 上限 50 / 5 s
│   ├── routes-settings.ts # GET|POST /settings（单次注册、handler 内按 method 分发）
│   ├── routes-tools.ts    # POST /tools（工作区级开关）+ POST /engine/stop（停止引擎）
│   ├── routes-assets.ts  # GET /assets、/assets/raw、/assets/usage + POST /assets/upload（只读为主，禁重命名/删除）
│   ├── routes-docs.ts    # 游戏设计文档：GET|POST /docs、/docs/file + /docs/{create,ensure,delete,rename,copy} + /docs/image、/docs/asset
│   ├── routes-scene.ts   # 场景页：GET /scene/list、/scene/tree + POST /scene/select
│   ├── settings.ts       # project.json 读写：深合并 / 备份 / 原子写 / 回滚 / 分辨率校验
│   ├── run.ts            # 编排域：构建 + 预览 + 日志窗口（run.* 码答 200）
│   ├── assets.ts         # 资源树扫描（uuid / importer / imported / size）
│   ├── asset-usage.ts    # 资源引用扫描（.scene/.prefab/.anim… 里的 __uuid__ → used / pathOnly / unused）
│   ├── scene.ts          # 场景节点树：读 .scene/.prefab 展开 __id__ 引用 + 扫 assets/ 找场景 + 贴图缩略图
│   └── project-selection.ts # 项目/场景选中的工作区级记忆（内存表，不落盘）
├── src/client.js         # 客户端 bundle 源码（构建后成 lib/client.js，由宿主按 dsh.client 加载）
├── lib/                  # 构建产物（tsc 输出，已 gitignore）
└── scripts/
    ├── verify-load.mjs   # 验证 1：手搭 Cordis 上下文，验证 apply + 注册 + 派发 + 卸载
    ├── verify-prompt.mjs # 验证 1b：系统提示 section（行数 / 内容 / 10 条失败模式 / 卸载）
    ├── verify-gating.mjs # 验证 1c：工作区级开关（restrict 遮挡 / 持久化 / 工作区隔离 / 父子一致 / 提示同步 / 路由）
    ├── verify-install-root.mjs # 验证 1d：安装根选盘（纯函数穷举 / 真实主机 / 虚拟盘树 / D 组负控）
    ├── verify-doctor.mjs # 验证 2：cocos_doctor 的 21 组场景（健康 / 半装 / 修复建议 / 固定安装根 / 两个环境工具）
    ├── verify-create.mjs # 验证 3：cocos_create 的 6 组场景（真建项目 + 真构建 / 重复调用 / skipScene / 坏工具链 / 本地校验 / daemon 起不来）
    ├── verify-scaffold.mjs # 验证 3b：工程约定脚手架（AGENTS.md / .gitignore / git init 幂等与容错，含 G 组负控）
    ├── verify-dsh-boot.mjs # 验证 4：真实 DSH Loader 级 boot，验证整棵插件树能激活
    ├── verify-daemon.mjs # 验证 5：真实拉起 MCP server，跑状态机 / 工具分层 / 场景工具全生命周期 / 清理
    ├── verify-build.mjs  # 验证 6：真实构建（成功 / 空项目失败 / 冷路径降级 / 卸载清理）
    ├── verify-preview.mjs # 验证 7：真实伺服（MIME / Range / 301 / 穿越防护 / 根归一化 / 端口 / 卸载）
    ├── verify-acceptance.mjs # 验证 8：设计文档 §10 的七条端到端验收（真建项目 / 真构建 / 真预览 / 真 CDP / 残留进程）
    ├── verify-workbench.mjs  # 验证 9：工作台路由基座（信封 / loopback / 405 / statusFor 全量表 / 只注册一次）
    ├── verify-blank-panel.mjs # 验证 9b：环境被删时的空白面板回归（严格 selector stub + 真实 client.js + G 组负控）
    ├── verify-locale.mjs    # 验证 9c：插件页显示名（真实 ESM resolver + readPluginMeta 等价链 + D 组负控）
    ├── verify-wb-settings.mjs # 验证 10：参数页宿主侧（备份 / 原子写 / 回滚 / 分辨率校验 / 深合并）
    ├── verify-wb-assets.mjs  # 验证 11：资源页（树结构 / uuid / 逃逸防护 / 大小上限）
    ├── verify-scene-tree.mjs # 验证 11b：场景页（节点数 / 层级 / _active / mtime / 选中持久化 / 缩略图）
    ├── verify-wb-run.mjs     # 验证 12：运行页编排（构建 → 预览 → 日志窗口 → 停止）
    ├── verify-project-picker.mjs # 验证 13：项目选择器（扫描 / 错误码 / HTTP / 客户端静态 / 真机 GUI 可选）
    └── acceptance-dsh-child.mjs # 验证 8 的辅助进程：起一棵真实 DSH 树，graceful 或 hold 模式退出
```

## 构建

```bash
npm install          # 只装 typescript 与 @types/node
npm run build        # tsc -p tsconfig.json → lib/
npm run typecheck    # 只做类型检查，不产出
npm run watch        # 开发期增量编译
```

`lib/` 不进版本库，所以**安装前必须先 `npm run build`**。

`package.json` 里虽然有 `prepack: npm run build`，但实测 `file:` 安装**不会**触发它：
删掉 `lib/` 后直接 `dsh plugin add file:...`，安装照样成功，装完源目录和 profile 里都没有 `lib/`，
DSH 启动时会因为找不到入口模块而加载失败。

## 验证

**先看这条**：验证脚本里出现的 `E:/A08_AIGC/game/OpenCocos/...` 是**作者开发机的目录布局**，
作为 fallback 留在代码里。换一台机器跑，用下面这些环境变量覆盖即可，不用改源码：

| 环境变量 | 覆盖什么 | 用在哪 |
| --- | --- | --- |
| `COCOS_ENGINE_ROOT` | 引擎 checkout 根 | `verify:acceptance` / `verify:create` / `verify:doctor` |
| `COCOS_TEST_PROJECTS` | 测试项目父目录 | `verify:acceptance` |
| `COCOS_TEST_PROJECT` | 单个测试项目（`verify-doctor` 的集成夹具） | `verify:doctor` |
| `COCOS_CLI_ROOT` | cocos-cli checkout 根 | `verify:doctor` |
| `RECLAIM_PROJECT` | reclaim 验证用的项目 | `verify:reclaim` |
| `ACCEPTANCE_PROJECT` | 验收用的新建项目路径 | `verify:acceptance` |
| `RIGHT_TAB_PROJECT` | 右侧栏 GUI 验证强制选中的项目 | `verify-right-tab` |
| `DSH_WEB_LOG` | DSH Web 日志（取 GUI token） | `verify-client-ui` |

```bash
npm run verify        # build + 全部「起一次就能跑完」的验证段（load / prompt / gating / install-root / install-prompt / fetch / doctor / create / scaffold / dsh / workbench / blank-panel / locale / skills / project-picker / workspace-isolation / wb-settings / wb-assets / wb-run）。完整顺序以 package.json 的 verify 脚本为准
# 同一台机器上若有 GUI 宿主常驻的 Cocos daemon，务必用隔离项目跑 verify:all，避免机器级进程过滤假红：
RECLAIM_PROJECT=<你的工作区>/test-projects/Probe29 npm run verify:all    # verify 的全部内容 + verify:daemon + verify:build + verify:preview + verify:reclaim + 试玩/直播/文档等重资产段（真拉 MCP server、真构建、真伺服、真杀进程）
npm run verify:load   # 只跑 Cordis 上下文级验证
npm run verify:prompt # 只跑系统提示 / 失败模式验证
npm run verify:gating # 只跑工作区级开关验证（restrict 遮挡 / 持久化 / 工作区隔离 / 父子一致 / 路由）
npm run verify:install-root # 只跑安装根选盘验证（纯函数穷举 + 真实主机 + 虚拟盘树 + D 组负控）
npm run verify:doctor # 只跑 cocos_doctor 场景验证
npm run verify:create # 只跑 cocos_create 验证（真建项目 + 真构建，约 1 分钟）
npm run verify:scaffold # 只跑工程约定脚手架验证（AGENTS.md / .gitignore / git init，纯本地，秒级）
npm run verify:dsh    # 只跑真实 DSH boot 验证
npm run verify:workbench # 只跑工作台路由基座验证（信封 / loopback / 405 / 状态码全量表）
npm run verify:blank-panel # 只跑「环境被删 → 面板空白」回归（严格 selector stub + 真实 client.js + G 组负控）
npm run verify:project-picker # 只跑项目选择器验证（扫描 / 错误码 / HTTP / 客户端静态；真机 GUI 需额外参数）
npm run verify:wb-settings # 只跑参数页宿主侧验证（备份 / 原子写 / 回滚 / 分辨率校验）
npm run verify:wb-assets # 只跑资源页验证（树 / uuid / 逃逸防护）
npm run verify:wb-run # 只跑运行页编排验证（构建 → 预览 → 日志 → 停止）
npm run verify:daemon # 只跑 daemon / MCP 客户端端到端验证
npm run verify:build  # 只跑 cocos_build 验证（真构建，3-5 分钟）
npm run verify:preview # 只跑 cocos_preview 验证（真起服务器，几秒）
npm run verify:acceptance # 只跑设计文档 §10 的七条端到端验收（真建项目、真构建、真预览、真 CDP，约 5.5 分钟）
```

> **`verify` 与 `verify:all` 的分工**：`verify` 是「改完代码要跑的」——含七条工作台脚本
> （快，几秒到几十秒），不含真拉引擎的那几条。`verify:all` 是「发布前要跑的」——含 daemon /
> build / preview / reclaim 四条重活，但**故意不含**工作台那七条（它们已经在 `verify` 里跑过）。
> 两者都天然串行。

> `verify:project-picker` 的组 6（真机 GUI，6.0–6.11）是 **opt-in** 的：不传
> `--gui-port` / `--gui-token` 时打印一行 `SKIP` 并按「不计入通过」处理，绝不伪造通过。
> 要跑真机断言，先在工作区根另起一个 Host（`dsh web` 即 web profile），再把它的端口与 token 传进去
> （见「项目选择器」一节）：不传参数时是 145/145 + 1 SKIP，传齐后是 158/158 全绿
> （145 条静态 + 13 条真机，即 6.0–6.11 与守卫 6.3a）。**起 Host 时 `cd` 必须是工作区根**：`defaultDirectory`
> 取进程工作目录，在插件目录里起会扫 `dsh-cocos-workbench/` 自己（那里没有 Cocos 项目），
> 6.5 就会红——这不是功能问题，是跑法不对。

> ### ⚠️ 必须串行执行，脚本之间不能并行
>
> **这些脚本一次只能跑一个。** 同时开两个 shell 跑 `verify:xxx` 会互相抢资源，
> 出现大面积假红（实测并行跑 `verify:daemon` 时挂出 **54/70 假失败**并卡住不退出，
> 串行重跑即 70/70 全绿）。两个具体冲突点：
>
> 1. **MCP daemon 的首选端口 9527**（`src/daemon/port.ts` 的 `DEFAULT_MCP_PORT`）。
>    两个脚本各自起 `start-mcp-server` 时会争这个端口；虽然插件有「被占就换随机端口」的
>    兜底，但两个 daemon 同时抢会让握手与健康检查互相干扰。
> 2. **scene worker 的 inspector 端口从 9230 起**（`cocos-cli-main/src/core/scene/main-process/scene-worker.ts:81`
>    的 `getAvailablePort(9230)`，再以 `execArgv: ["--inspect=" + inspectPort]` 交给 `fork`）。两个引擎实例
>    同时初始化场景进程时，第二个会在 9231/9232… 上重试，冷启动变慢甚至超时。
>
> 正确用法：**逐个**跑，等上一条退出再跑下一条。
>
> ```bash
> npm run verify:load && npm run verify:prompt && npm run verify:gating \
>   && npm run verify:doctor && npm run verify:create && npm run verify:dsh \
>   && npm run verify:daemon && npm run verify:build && npm run verify:preview \
>   && npm run verify:reclaim
> ```
>
> 或者直接用 `RECLAIM_PROJECT=E:/A08_AIGC/game/OpenCocos/test-projects/Probe29 npm run verify:all`——它本身就是 `&&` 串起来的，天然串行。
> **不要**用 `&`、`start`、两个终端、或 `npm-run-all --parallel` 之类的方式并发。

### 断言数量（实测，串行跑完的总数）

| 脚本 | 断言数 | 耗时量级 | 说明 |
| --- | --- | --- | --- |
| `verify-load.mjs` | 49 | 秒 | Cordis 上下文级：注册 / 派发 / 注销，以及工具参数 schema（`cocos_doctor` 只有 `project` / `enginePath` / `refresh` / `timeoutMs` 四键，排序后逐字比对——多一个键就是一次有意的修改） |
| `verify-prompt.mjs` | 43 | 秒 | 系统提示 section 与 10 条失败模式（含工具链修复必须先问用户） |
| `verify-gating.mjs` | 75 | 秒 | 工作区级开关：默认关闭、经真实 `POST /tools` 开关、两个工作区隔离、持久化往返、路径键归一、父子一致、提示同步、路由校验与三道闸门、无 profile 目录的降级 |
| `verify-doctor.mjs` | 122 | 秒 | 二十一组场景下的 `cocos_doctor`：健康机、半装、缺 CLI、缺引擎、修复建议形状（含可选修复在 `fix:` 行下的 optional 说明）、探测行、缓存、固定安装根（`DSH_DATA_ROOT`）、盘符枚举与记忆化、**首选盘缺失时的换盘**（虚拟盘树注入——本机 `D:` 真实存在、删不掉），以及 `cocos_find_env` / `cocos_configure_env` 的双写、被手改取代、只读 patch 四条 |
| `verify-install-root.mjs` | 33 | 毫秒 | 安装根选盘的全部规则：A 组 10 条用注入探针穷举 `pickInstallDrive()`（首选盘在 / 只有 C / C+E / 只有 E / 全缺→退回首选 / 短路顺序与调用次数），B 组 8 条钉住真实主机上的描述式接口（路径、`exists` 是真 stat 而非常量、`drive` 从最终路径反推、`DSH_DATA_ROOT` 作用域一个盘根都不碰），C 组 10 条在**虚拟盘树**上钉住换盘结果、既有安装根仍能被找到、`drive` 与 `path` 永远一致、以及记忆化返回同一对象，**D 组 5 条负控**证明同一条断言在假盘上会真的变红（把 `preferredPath` 短路回 `PREFERRED_DRIVE` 立刻 29/33 exit 1） |
| `verify-create.mjs` | 74 | 约 1 分钟 | 真建项目 + 真构建；含「父目录还不存在」的场景、「配置里的 `enginePath` 已失效」的回归（daemon 必须固定解析后的引擎，而不是把失效路径交给 CLI），以及 `assets/` 骨架（2d/3d 目录齐全、资源库给空目录补了 `.meta`、已有项目不补建、返回信息写明约定） |
| `verify-dsh-boot.mjs` | 23 | 数十秒 | 真实 `boot()` 加载整棵插件树；含工作区开关在真实 Loader、真实 `tools` 服务下生效，且记录文件取自 `profileContext.dir` |
| `verify-daemon.mjs` | 99 | 1-2 分钟 | 真起引擎、状态机、场景工具全生命周期；含资源库就绪探针（cold start 27.0 s），以及 `resolveLaunchPaths` 对失效 / 有效 `enginePath` 的处理 |
| `verify-build.mjs` | 106 | 约 2 分 20 秒 | 真构建，唯一产生产物；含项目回落链逐级断言 |
| `verify-preview.mjs` | 122 | 数秒 | 真伺服 34 个文件 / 44 MB 产物 |
| `verify-reclaim.mjs` | 17 | 约 1 分钟 | **真起引擎再真杀掉**：关掉开关不杀、「停止引擎」杀掉、下次调用重新拉起 |
| `verify-workbench.mjs` | 125 | 秒 | 路由基座：统一信封、DSH 访问校验（三处注册各一条：宿主拒绝即应答宿主状态码 + 空体，且先于 405）、loopback 门、405、`statusFor` 19 码全量表、「同一路径只注册一次」、六组装配失败仍挂载、`POST /build/cancel` 的 405 / 400 / 404 |
| `verify-blank-panel.mjs` | 223 | 秒 | 缺失环境载荷下的空白面板回归：自带 React stub（含严格的 `SnapshotSelectorHook` 语义——selector 非函数即抛 `selector is not a function`）加载**真实** `src/client.js`，A 组 12 条钉住「环境被删 + 开关关着」这个新用户的默认状态：开关画在最上面，下面只有环境卡和安装引导，没有任何项目界面；A′ 组 8 条钉住开关开着时的安装按钮，以及关闭态点「开启并让 agent 安装环境」= 先 `POST /tools` 再把提示词放进输入框（提示词里不再出现 `/cocos on`），按钮的确认在面板翻成开启态之后还在；B 组 8 条钉住健康态：安装按钮**不存在**、关闭态只剩环境卡，C 组 2 条证明 stub 本身是严格的，D 组 6 条证明插件自己的错误边界会把子组件异常降级成可见卡片 + 重试，E 组 6 条钉住只缺一半时按钮文案指向那一半（开关两种状态各一条），F 组 2 条钉住 `lib` 是 `src` 的构建产物，**G 组 3 条是负控**：把源码改回 `readConversation()` 必须立刻变红（否则本脚本就会变成自证）；**H 组 15 条**钉住换盘后的安装提示词——`- 安装根：` 那一行的四种形状逐字符比对（换到已有目录的盘 / 换到空盘 / 翻遍仍回落首选 / 落回首选且目录已在），并断言 `enumerated !== true` 时文案与改动前**一字不差**；**I 组 25 条**钉住工作区级「Cocos AI 工具」开关——旧版 Host 的 `/state` 没有 `tools` 时不画、没有会话时不画、关 / 开 / 无法确定工作区三种原样画、点击只发一条 `POST /tools { sid, enabled }` 并用答复重画（不再拉 `/state`）、「停止引擎」只在开启态的「⋯」里且只发 `POST /engine/stop`、关掉开关时正在跑的预览被收掉、「游戏」页没运行时那一行从左到右是 运行 → 构建 → 平台 → 方向 且正文只有待机手机壳、运行后手机壳实时预览开在标签行下面、运行中那一行是 运行中 / 重新运行 / 停止（没有「返回」）、「重新运行」带 `force`、停止后回到待机手机壳并停在「游戏」页、方向选竖屏时待机壳转竖屏且运行地址带 `?orientation=portrait`、Host 拒绝时把 code 与下一步原样显示且开关保持原状；**J 组 26 条**钉住已选项目时的面板——开关仍在最上面、顶栏是一行（开关 + 「项目：」下拉框，没有「切换」按钮，末项是「选择文件夹…」）、项目下拉框 / 标签行 / 「游戏」页那一行都在 agent 锁定遮罩的范围内而待机手机壳在外面、「游戏」页那一行从左到右是 运行 → 构建 → 平台 → 方向、标签顺序是 游戏 / 资源 / 参数 且默认停在「游戏」（正文只有待机手机壳）、「构建」只构建不预览、进度行是一行且自带状态点、切到别的标签页也留在屏幕上、「取消」发 `POST /build/cancel`、换平台即保存、「参数」页里没有平台和方向下拉、开关关着时即使有项目也不画那一行、标签页、项目下拉框和待机手机壳、Host 的英文诊断串折叠在「详情」里、工作区无法确定时安装按钮也禁用、环境缺件时环境卡排在那一行上面且「构建」「运行」禁用、换项目时收掉旧预览、运行被拒与项目错误各只显示一次且都画在「游戏」页上面（切到「参数」页后运行错误移进正文）、构建失败卡只画在「游戏」页而人停在别的标签页时「游戏」标签带红点；**L 组 28 条**钉住「场景」页——节点按层级画（Title / Hidden 嵌在 Canvas 那一支的 `cw-scene-kids` 里，不是平级）、下拉框的种子取自服务端记着的场景而不是列表第一个、`_active:false` 的节点照样画但带 `cw-scene-off` 且在 `title` 里说明原因、有贴图的走 `/assets/raw` 出真图而没有贴图的画占位符（不许拼空 `path=` 请求出破图）、组件图标最多 4 个且余数按**筛完之后**的可见组件算 +N（`cc.UITransform` 不画也不算进余数）、禁用的组件在 class 和 title 上都标出来、点卡片折叠子树且角标从 ▾ N 翻成 ▸ N、叶子卡片根本没有 onClick、重新读取会重新拉树且**保留**折叠状态、换场景只发一条 `POST /scene/select` 且下拉框跟着变、空场景说「这个场景还没有节点」而不是画空画布、没有 .scene 的项目指向出路、读不动时画错误条而不是停在「加载中…」、截断时说明只画了前 N 个、「重新读取」那一次请求带 `fresh=1` 绕过服务端缩略图索引缓存而普通切换场景不带 |
| `verify-locale.mjs` | 34 | 毫秒 | 插件页显示名与描述：A 组 12 条钉住 `locale/` 两份字典（`zh` 必须真的含 CJK、中英 title 必须不同、两份都**不许**带 `meta.detail`），B 组 4 条钉住 `package.json` 的 `exports` 通配与 `files`（漏任一个都是**静默回落英文、不报错**），C 组 10 条走**真实 Node ESM resolver** 复现宿主 `readPluginMeta` 全链并验证 `resolveText` 在 zh / en / 未知语言三种界面下的取值，**D 组 5 条负控**证明前四组的判据不是恒真 |
| `verify-project-picker.mjs` | 158（无 GUI 时 145 +1 SKIP） | 数秒 | 项目选择器：`creator.version` 判定、排除目录、深度/上限/超时、`project.invalid` 400、`POST /project` 写两个真相源（MCP 默认项目 + 环境默认值各一条断言）；组 4B 用**真实 `SessionStore`** 证明 `sessions.get(sid)` → `workingDirectory.get(session)` 这条链（不是拿 fake 自证）；组 4.16（7 条）验证 sid 查不到时改用活动会话里第一个有项目的工作区（`keepMounted` 旧 sid 兜底），负向对照关掉兜底必翻红；客户端静态 22 条，含 5.13a–d 把 `rootSource` 三分支的文案与截断提示位置分别钉住；组 6 真机 GUI（6.0–6.11 + 守卫 6.3a）需 `--gui-port/--gui-token`，不传则整组 SKIP 且**不计入通过** |
| `verify-wb-settings.mjs` | 84 | 秒 | 参数页宿主侧：备份 / 原子写 / 回滚 / 分辨率校验 / 深合并保兄弟键 / 4 空格序列化 |
| `verify-wb-assets.mjs` | 116 | 秒 | 资源页：树结构、uuid、路径逃逸防护、大小上限 |
| `verify-wb-run.mjs` | 100 | 数十秒 | 运行页编排：构建 → 预览 → 日志窗口 → 停止；含「30 条路由一条不少」的整表断言 |
| `verify-scene-tree.mjs` | 37 | 秒 | 场景页：节点数与 `cc.Node` 数量一致、层级与文件一致、`_active:false` 降透明度、mtime 变化后重读能看到新结构、空场景不报错、选中项按工作区隔离且刷新后仍在、`cc.Sprite` 的 `_spriteFrame` 解析成缩略图路径（`@f9941` 子资源后缀被剥掉，非图片 importer 不误判） |
| `verify-live-preview.mjs` | 61 | 约 1 分钟 | 实时链路编排：改资源 → 400 ms 防抖 → 自动重建 → SSE 推送（实测端到端 26.8 s）；2026-11-27 t3 起第 9 组改为**双断言**（真机壳比 + 游戏 stage 比 + 居中），并含 NC1/NC2/NC3 负向对照 |
| `verify-live-inject.mjs` | 44 | 秒 | 触摸 polyfill 注入：只注入 `/__device/game/`、原始 `/` 不动、幂等、ASCII 安全 |
| `verify-live-watcher.mjs` | 35 | 秒 | 资源监听：防抖、忽略规则、上限 flush、dispose 干净 |
| `verify-lan-qr.mjs` | 49 | 秒 | 口令与二维码：128 hex、掩码、格式字回读、QR 矩阵 |
| `verify-live-device.mjs` | 54 + 43 | 约 1 分钟 | 手机壳：真实 Edge 54 条（真实按键驱动玩家位移与开火、WASD → 摇杆拖动到达画布并被引擎转成触摸、触屏 → 鼠标序列与双指不被拦、画面六个采样点无覆盖、帧数推进、失败不换帧、真机面板 P1–P13、横/竖屏摄像头位置、letterbox 居中、壳比/stage 比断言）；另有静态 43 条（含输入映射机制、`openLan()`、S12a–f 真机比例与 DOM 顺序、N1–N5 负向对照），`--static` 单独跑，`verify:live` 链里不跑 |
| **`verify:all` 合计** | **2278** | **约 9-11 分钟** | `verify` 链 1643 + 其后十二条串行总和（daemon 99 + build 106 + preview 122 + reclaim 17 + agent-play 96 + background-play 9 + fill-mode 17 + chrome 31 + profile-sweep 10 + docs 28 + docs-prompt 59 + markdown-table 41 = 635（1643 + 635 = 2278）），2026-12-11 逐条实测全绿。耗时随机器负载浮动；`verify-agent-play` 与 `verify-chrome` 要起真浏览器，宿主窗口被挡住时会偶发 `shell.hidden`（单独重跑即过，非代码问题） |
| **`verify` 合计** | **1643** | 约 3 分钟 | `verify` 链的串行总和（按本表逐项相加，实测 2026-12-11 全链 `EXIT=0`）；不含 daemon/build/preview/reclaim。各脚本实测条数：harness 44 + load 49 + prompt 43 + gating 75 + install-root 33 + install-prompt 53 + fetch 75 + doctor 122 + create 74 + scaffold 8 + dsh-boot 23 + workbench 125 + blank-panel 223 + locale 34 + skills 24 + project-picker 158 + workspace-isolation 20 + wb-settings 84 + wb-assets 116 + asset-usage 22 + scene-tree 37 + asset-filters 40 + upload-negative 13 + wb-doc-images 34 + unused-badge 14 + wb-run 100 = 1643 |
| `verify-acceptance.mjs` | 69 | **约 6-11 分钟**（实测 336-621 s） | 设计文档 §10 七条，**不在** `verify:all` 里；实跑 69/69（`.qa-artifacts/acceptance/report.json` 的 `checks.total/passed`）。少数条件分支未命中时会少几项（曾观察到 67），以 report.json 为准 |

全部串行跑完（含验收与实时预览）= 2278 + 69 + 243 = **约 2590 个断言点**（`verify-acceptance` 的实跑条数以它自己产出的
`.qa-artifacts/acceptance/report.json` 为准，条件分支会改变最终条数）。

> `verify:all` 是 `verify` 的**超集**（`"verify:all": "npm run verify && …"`），所以两者不能相加：
> 2278 里已经含了 `verify` 链的 1643。上面 2590 = `verify:all` 2278 + 验收 69 + 实时预览 243，
> 这三块互不重叠（验收与实时预览都不在 `verify:all` 里）。
> 实时预览五条合计 61 + 54 + 35 + 49 + 44 = **243**（`verify:live` 链跑这五条；
> `verify-live-device.mjs` 的静态模式另有 43 条，链里不跑，需要时单独
> `node scripts/verify-live-device.mjs --static` 调用，那样总数是 2590 + 43 = 2633）。

`verify:acceptance` **故意不在 `verify:all` 里**：它会真的在 `test-projects/` 下新建一个项目，
默认目标是 `test-projects/Acceptance3D`（已存在会 `exit 2`），并且要占用真实引擎与 7456 端口。
跑之前用 `ACCEPTANCE_PROJECT=<新目录>` 指到一个干净路径，例如：

```bash
ACCEPTANCE_PROJECT='E:/A08_AIGC/game/OpenCocos/test-projects/Acceptance3D-R4' npm run verify:acceptance
```

十条脚本都不碰你真实的 `~/.dsh`（`verify:acceptance` 例外：它会起真实 DSH 子进程，
但用的是 `.qa-artifacts/` 下自己搭的隔离树，仍然不读写你的 profile）：

- `verify-load.mjs` 直接 `new Context()`，手工 `await ctx.plugin(SystemPrompt)` /
  `await ctx.plugin(ToolRuntime)`，再 `await ctx.plugin(plugin)`。它证明 `apply` 会执行、
  工具进得了注册表、`execute` 能派发、`dispose` 能干净注销。
- `verify-prompt.mjs` 走真实的 `ctx.systemPrompt.assemble()` + `renderPrompt()`，43 条断言覆盖：
  section 名字与 order 落在 100-199、**排在 persona 之后**、渲染文本 ≤30 行（实测 28 行）、
  六步流水线各自的工具名都在、三条陷阱的关键词都在、**不含**任何 MCP 目录工具名
  （`scene-create-node-by-type` / `scene-add-component` 必须不出现）、10 条失败模式 id 齐全
  且 `fix` 都进了文本、`explainFailure` 对 ABI / `startScene` / `EADDRINUSE` 三种错误串
  命中且对无关串返回 `undefined`、探测前写 `not probed yet` 而 `resolveEnvironment()`
  之后自动出现引擎版本与路径、`dispose` 后 section 消失但 persona 仍在。
- `verify-gating.mjs` 用 `scripts/fake-webserver.mjs` 起一个带 `webServer` / `connection` /
  `sessions` 替身的宿主，开关一律经**真实** `POST /tools` 写入，并用 `createScope()` +
  `bindScopeParent()` 复刻宿主的真实 scope 拓扑——父子 agent 挂在同一个 standing scope 下，
  **互为兄弟**。每个宿主用一个一次性的 profile 目录，不读写真实的 `<profile>/cocos-switch.json`。
  75 条断言：
  1. **名字一致** —— `GATEABLE_TOOLS` 与真实注册表双向比对（既不缺也不多）；命令注册表里
     **不再有** `cocos`；
  2. **默认关闭** —— 没开过的工作区 0 个工具，全局视图仍是 14 个，`/state` 报来源为配置；
  3. **开关** —— 开后 14 个且 `cocos_ping` 真的能 `execute`、关后 0 个；5 轮开关与 5 次重复的
     关都不留孤儿 mask；一次 `pre-step` 不会把关掉的工作区修成开启；记录落在
     `<profile>/cocos-switch.json`，键是规范化后的工作区路径；
  4. **工作区隔离** —— 两个工作区互不影响；同一工作区的两个会话在同一次调用里一起变；
  5. **持久化** —— 写入 → 卸载 → 新宿主读同一个 profile → 仍然生效，没开过的工作区仍关着；
  6. **路径键归一** —— `E:\WORK\Game-A\`、`e:/work/game-a`、`E:/work/game-a/` 是同一条记录；
  7. **不破坏 turn** —— `agent/pre-step` 在开与关两种状态下都返回 `kind === 'enter'`，
     并且会给一个从未广播自己的 agent 戴上 mask；
  8. **父子一致** —— 子 agent 带着与父相同的 `cwd`，父的工作区开它就可见、关它就不可见，
     先 spawn 再翻开关也跟着变；头上没有 `cwd` 的子 agent 借父的；fork 出的人类会话
     （有 `parentSession` 但 `origin` 不是 `subagent`）跟随同一个工作区开关；
  9. **`hidden: false`** —— 没记录的工作区可见、显式关掉仍然隐藏、没有 `cwd` 的会话跟随配置；
  10. **提示同步** —— 关着时空串、开着时有正文、不带 scope 的装配跟随默认值；
  11. **路由** —— 缺 `enabled` 400、缺会话 / 未知会话 / 没有 `cwd` 409 `tools.no-workspace`、
      被拒绝时一个字节都不落盘、`GET /tools` 405、外来 Host 403、不带 `sid` 时 `tools` 为
      `null`、`POST /engine/stop` 如实报告；
  12. **降级** —— 没有 profile 目录时开关在本进程内仍生效，`/state` 说它不会跨重启保留。
- `verify-doctor.mjs` 覆盖 `cocos_doctor` 的二十一组场景：
  1. **healthy** —— 本机真实环境，要求 `nodeAbi` 与内置 Node 实测值一致、引擎必需文件齐全；
  2. **machine-only** —— 不传 `project`，只报机器级状态；
  3. **system-node** —— 故意把 `nodePath` 指到宿主（系统 Node v25，ABI 141），
     必须 `ok:false` 且错误文案含 `NODE_MODULE_VERSION`、修复建议要求移除 `nodePath`；
  4. **half-engine** —— 临时目录只写一个 `package.json`（有版本、无 `bin/`），
     必须同时给出 `compiler:engine`（cwd = CLI 根）和 `build:declaration`（cwd = 引擎根）
     **两条不同 cwd 的命令**——它们分属两个仓库，混着写等于让人白跑；
  5. **half-cli** —— 假 `dist/cli.js` 直接 `exit 1`，必须降级为 warning 而不是崩，
     并给出 `config.local.json` 的手建 guidance（含 `enginePath` 模板）与 `download-tools`；
  6. **missing-project** —— 不存在的项目路径，错误里必须回显 `ENOENT`；
  7. **cache** —— 同一上下文连调三次，依次 `fresh` → `cached` → `refresh` 后 `fresh`；
  8. **no-dsh-env** —— 删掉全部 `DSH_*` 变量后，`nodePath` 落在运行时布局里仍能定出 ABI 基准；
  9. **fix-shape** —— 无 CLI 时给 `cordis.patch.yml` 片段与 `cliPath:` / `enginePath:` 两行，
     并把同样的两个值放进 `agentAction`（`tool: 'cocos_configure_env'`、`args.cliPath` / `args.enginePath`
     非空），文案开头要求先调那个工具、再给手改方案；
  9b. **patch-row-name** —— 上面那段片段里的 row `id`/`name` 必须与 profile 里**真实存在**的那一行
      一致（临时往 `<profile>/cordis.patch.yml` 写一行 `cocos4` 验证），没有 profile 行时回退到
      插件自己的名字并在 note 里说明；
  10. **fix-shape-guidance** —— CLI 找到、引擎缺失时只给 `enginePath:` 一条（`agentAction.args` 里
      也只有 `enginePath`），且标成 guidance
      （不可直接跑）；文案含「CLI 已解析出来」（`already resolved`）、不重新提 `cliPath:`、
      仍指向 profile 的 `cordis.patch.yml`，并在 `note` 里解释「没有任何引擎形状的候选被探过」
      而不是以空的 `Probed:` 结尾；
  11. **empty-probe** —— 引擎候选全被跳过时，错误文案要说出「是 CLI 没找到，所以这些候选
      根本没被探过」，而不是以 `probed: ` 空结尾；
  11b. **probe-rows** —— 被拒绝的候选带着 `reason` 列在命中那条旁边，一次 miss 能从头读到尾；
  12. **two-fix-kinds** —— runnable 与 guidance 两种修复建议在端到端输出里仍可区分
      （一种带 `agentAction`、一种只有 `command`）；
  13. **fixed-root** —— `DSH_DATA_ROOT` 指向一个含 `cocos-cli-main` 与 `engine-src` 的目录时，
      两半都从它解析出来并标成 `fixed-root`，**一条配置都不需要**；`installRoot` 段报
      `exists: true` 且 `scope: 'env'`；`probes` 里那条 `phase: 'fixed-root'` 的候选就是命中的那条；
  14. **install-root** —— 根不存在时仍然报出路径（修复指令需要一个目标）、`DSH_DATA_ROOT`
      在场时只判盘根不搜盘上的目录、答案是进程内记忆化的、`cocos_doctor` 的 `installRoot` 五字段齐全；
      配好两半时 `probes` 里**没有** `fixed-root` 行；两半都失败时才去别的盘找已有安装根（`enumerated: true`）
      且第二次调用返回同一个对象；
  15. **configure-env** —— `cocos_configure_env` 一次调用同时写 patch 行与 `cocos-env.local.json`：
      `written.localFile` 与 `written.patchFile` 都是 `yes`、`shadowedBy: null`，且**同一次调用**
      返回的 `env` 里两半 `source === 'local-override'`；读回 local 文件（`schemaVersion`、值与
      `shadow`）与 patch 行（两行新值，且 `name:` / `enabled:` 原样保留）逐项核对；
  16. **superseded** —— 工具写完之后**手改** patch 行的 `cliPath`：local 文件被删除，`warnings`
      说明它已被取代（`edited by hand`），下一次解析以 patch 为准；
  17. **find-env** —— `cocos_find_env` 接受真 checkout（`matchedBy: candidate`）、拒绝空目录
      （reason 是 `dist/cli.js not found`）、并把含 `cocos-cli-main/` 子目录的父目录认成
      `matchedBy: candidate-child`；
  18. **read-only-patch** —— patch 文件设成只读后仍调工具写新值：`written.patchFile === 'failed'`、
      `shadowedBy` 点名那个文件，但 `env.cli.path` **仍是新值**（本地覆盖照常生效）。
  19. **preferred-drive-missing** —— 首选盘的**盘根**不存在时，安装根要换到第一个盘根存在的盘并标 `enumerated: true`，
      同时首选盘仍在的机器上行为**零变化**；已经在别的盘上的安装根照样能被找到。本机首选盘是真实存在的 `D:`、删不掉，
      所以这一条靠 `fs.statSync` 打补丁 + `syncBuiltinESMExports()` 注入一棵闭合的虚拟盘树——**不回落真文件系统**，
      否则坏断言会借本机 `C:/` 的答案蒙混过关。纯规则本身另有独立套件 `verify-install-root.mjs`。
- `verify-create.mjs` 是**唯一从零建项目**的验证，全部在 `%TEMP%` 下的临时目录里做，
  跑完即删。六组场景：
  1. **fresh** —— 新建一个 2d 项目，断言 `ok`/`buildable`/`created`、`sceneUrl`、
     场景 UUID 与 `.meta` 文件一致、`.scene` 真的在盘、`package.json.type === '2d'`、
     项目成为 session 默认、用的是内置 Node 24、引擎 override 传给了 CLI；然后**真的跑一次
     `cocos build -p web-mobile`**，要求 `exit 0` 且产出 `build/web-mobile/index.html`
     ——这是 `buildable: true` 的唯一可信证据；
  2. **repeat** —— 同一目录再调一次：`created: false`、不覆盖、场景被幂等复用
     （`.meta` 里的 uuid 不变）、仍 `buildable`，并回两条 warning 说明发生了什么；
  3. **skipScene** —— 只建骨架：`ok`/`buildable` 都是 `false`、文案里点名
     `startScene("")` 与 `exit code 34`、`assets/` 里确实没有场景、项目**仍然**是
     session 默认（所以修的时候不用再传路径）；紧接着一次普通调用必须把它补成可构建；
  4. **unusable-toolchain** —— 把 `nodePath` 指到系统 Node v25（ABI 141），必须
     `ok: false` + 结构化失败（不抛错）+ 文案含 ABI 不匹配 + 指向 `cocos_doctor` +
     **什么都没创建**；
  5. **validation** —— `Main.scene`、`Main/Level` 这类资产库用不了的名字在**本地**就被拒绝，
     不 spawn 任何子进程、不建目录；
  6. **daemon-cannot-start** —— 把 `startupTimeoutMs` 压到 1ms 让 MCP 握手必然失败：骨架照旧
     落盘，但结果必须是 `ok: false` / `buildable: false`、`reason` 点名 daemon（不是 CLI）、
     文案给出 `cocos_mcp_status { action: "start" }` 与 `cocos_doctor` 两条下一步，
     并且项目**仍然**成为 session 默认（重试不用再传路径）。这条守的是「不假装成功」。
- `verify-dsh-boot.mjs` 走 `@deepseek-ai/dsh-app-boot` 的 `boot()`，用的是**真实的 Loader、
  真实的 `cordis.patch.yml` 合成、真实的 `dsh-base` bundle**。它在 `.dsh-verify/home` 下
  临时造一个 `DSH_HOME`（用 junction 把已装插件链进 `profiles/node_modules`），
  然后把 `process.env.DSH_HOME` 指向它——因为 `dsh-*` 服务都是惰性解析 `$DSH_HOME` 的，
  这样 credentials、session、settings 全部落在临时目录里。
  它证明的是**你真正关心的那件事**：这棵插件树在 DSH 里能激活，`cocos_ping` /
   `cocos_doctor` / `cocos_create` 进得了模型可见的工具表，`cocos_doctor` 在真实 Loader 下
  派发出去选中的是内置 Node 24（`nodeAbi === '137'`），而 `cocos_create` 能被真实注册表
  派发（用一次本地校验的调用，不落盘）。
  它还断言**系统提示真的进了真实装配结果**：`ctx.systemPrompt.assemble()` 里能找到
  `dsh-cocos-workbench:cocos`（实测 16 个 section）、渲染文本含六步流水线、**不含** MCP 目录工具名，
  且真实 `cocos_doctor` 跑过之后引擎行已经从 `not probed yet` 变成
  `Engine: v4.0.0-beta.2 at E:\A08_AIGC\game\OpenCocos\engine-src`。
  这一条是 `verify:prompt` 给不了的：后者用的是手工搭的上下文。

> `verify-dsh-boot.mjs` 需要能找到已安装的 DSH 插件包。默认读
> `$DSH_HOME/profiles/node_modules`；如果你的插件装在别处，用
> `DSH_PROFILES_MODULES=<dir>` 指过去。

`verify-daemon.mjs` 是**唯一会真的启动 Cocos 引擎**的验证：

- 它用真实 `cocos start-mcp-server` 子进程服务 `test-projects/HelloCocos`，因此会花
  1-2 分钟（冷启动要跑完 engine init + scene worker + WebGL 初始化）。
- 环境变量：`COCOS_TEST_PROJECT`（默认上面那个测试项目）、
  `COCOS_STARTUP_TIMEOUT_MS`（默认 180000；插件自身的默认握手预算是 60s）。
- 它断言的是真实行为：`idle → starting → ready → busy → ready → stopping → idle` 状态迁移、
  `tools/list` = 105 个工具、`scene-create` 必须带 `{options:{dbURL,baseName,templateType}}`、
  **缺参数时 zod issue 数组原样透出**、未知工具错误原样透出、
  `stop()` 后 pid 消失且 `taskkill /T /F` 没留下 `start-mcp-server` 进程树、
  插件卸载后工具与进程全部清理。
- 工具分层也被实测覆盖：本任务负责的 6 个分层工具都在注册表里、105 个 MCP 工具**没有**
  被逐个注册（`ctx.tools.get('scene-create') === undefined`）、
  `cocos_mcp_list` 不带 keyword 只回分组计数、带 keyword 只回名字与截断描述
  （`prefab` 命中约 20 个，不超过 30 行）。
- 分组计数按**实测**校验，不是按任务书抄的：`scene 36, assets 36, reference-image 8,
  builder 7, particle 6, prefab 5, file 4, system 2, configuration 1` = 105。
  （任务书写的 prefab 4 相加只有 104；实测 prefab 是 5 个：
  `apply-prefab-changes` / `create-prefab-from-node` / `is-prefab-instance` /
  `revert-prefab` / `unpack-prefab`。）动词开头的 prefab 工具靠"中缀匹配"归组，
  否则会散成 `apply 1, revert 1, unpack 1, create 1, is 1` 五个没信息量的孤儿桶。
- 场景工具跑完整生命周期（真实引擎、真实编辑器状态）：
  `cocos_scene_query` 读空场景与打开后的场景 → `scene-open` 打开 `Main.scene` →
  按路径读节点 → `cocos_scene_node` 建节点 → 读回属性 → 改名并改 position →
  读回验证 → 删除 → 再读确认 404 → `cocos_scene_create` 建场景并校验返回的
  `db://assets/...scene` URL → 拒绝不带 `db://` 的 dbURL。
- 脚本是**幂等**的：`scene-create` 遇到同名文件会返回 `code 500 ... already exists`，
  所以开跑前先删掉自己上一轮留下的 `VerifyDaemonScene.scene` /
  `VerifySceneToolScene.scene`（含 `.meta`）。`scene-create` 的断言也检查
  `code 200` 而不是只看 `isError`——否则 500 会被误判成通过。

`verify-build.mjs` 是**唯一会真的产生产物**的验证（93 项断言，实测 2 分 20 秒）：

- **A 层：纯函数**，用测试项目里**已经存在的真实日志**当输入，不是造假数据。
  失败日志（`web-mobile-build-1794908121572.log`）必须挖出
  `Build parameter startScene("") validation failed`，且这一行短于 200 字符、
  不能是 `❌ Build failed for ...` 这种没有信息的收尾行；成功日志（50 KB）必须
  **挖不出**任何 errorLine 且进度 ≥90%。同时覆盖双码判定的七种情形
  （`data.code` 0 / 32 / 34 / 36 / 信封 `code:200,data:null` / 工具级 500 / 裸信封不当结果）
  与 CLI 的 0 / 超时 / abort / spawn 失败。
- **B 层：真实项目真构建**。先用假 agent（记录 `followup` / `inject`）把 `cocos_build`
  打到 `HelloCocos` 上：断言 start 在 5 秒内返回 `{taskId, status:"running"}`、
  同项目第二次 start 被 `already running` 拒绝、轮询到 `phase === 'success'`、
  `exitCode === 0`、`dest === 'project://build/web-mobile'`、`sizeBytes` 与直接递归
  遍历目录的结果**逐字节相等**、`transport === 'mcp'`、日志确实写在 `temp/builder/log` 下；
  再断言 agent **只**收到一条通知、走的是 `followup`（agent 空闲时唤醒）、
  文本含 dest/size/duration 且**不超过 8 行**、`source` 是
  `{kind:'plugin:dsh-cocos-workbench'}`。
- **B2 层：空项目失败构建**。fixture 是 `.dsh-verify/empty-project`（复制 settings、
  清空 assets、**换一个 uuid**，否则会和测试项目共用 asset-db 缓存）。断言
  `phase === 'failed'`、`exitCode === 34`、`errorLine` 含 `startScene("") validation failed`、
  notes 里**没有**降级记录（真失败不降级）、失败通知含真因与日志路径。
- **C 层：冷路径**。先停掉**每个** daemon（不是只停默认项目那个），确认无残留
  `start-mcp-server` 进程，再直接调 `runCliBuild`：断言解析到内置 Node 24 与
  `dist/cli.js`、`exitCode === 34`、日志按我们指定的路径写出且非空、同样能挖出真因。
- **D 层：卸载清理**。`dispose` 后工具消失、manager 消失、MCP service 消失、
  无残留进程，且 `requireBuildManager()` 抛 `build.unavailable`。

环境变量：`COCOS_TEST_PROJECT` / `COCOS_STARTUP_TIMEOUT_MS` / `COCOS_BUILD_TIMEOUT_MS` /
`COCOS_BUILD_WAIT_MS`。

`verify-preview.mjs` 分五层，全部打真实产物（`build/web-mobile`，34 个文件、44 MB）：

- **A 层：纯函数**。`contentTypeFor` 的 20 多个扩展名（`.js` 必须是
  `text/javascript`、`.wasm` 必须是 `application/wasm`，否则浏览器拒绝实例化）；
  `parseRange` 的正常区间、后缀区间、越界、反序、非 `bytes=` 前缀。
- **A2 层：文档根归一化**。用尾斜杠、`/` 与 `\` 混用、含 `..` 段三种写法构造同一个
  产物目录，每种都必须能伺服 `index.html`（200 且含 `GameCanvas`）、仍拒绝
  `..%2fpackage.json`（403/404）、且能干净关闭。这三种写法在只归一化候选路径的旧
  实现下会误判越界（实测混用写法直接 403），所以这层是该缺陷的回归守卫。
- **B 层：真实伺服**。`index.html` 的 200/字节数/`text/html`、`style.css`、`src/` 下的
  SystemJS bundle、import-map、`application.js`、**33 MB 引擎 bundle 的 206 与
  `Content-Range: bytes 0-1023/33626670`**、不可满足区间的 416、嵌套 asset JSON、
  目录 301（`/assets` → `/assets/`，Location 是**绝对路径**）、HEAD（无 body 但有
  `Content-Length`）、POST 的 405 + `Allow`、缺文件 404、**11 种路径穿越**（`..`、
  `%2e%2e`、`%2f`、反斜杠、NUL、盘符、UNC…）全部 403/404 且**没有泄漏
  `package.json`**、重复 `start` 复用同一 URL、显式端口、`stop` 后端口释放、
  `status` 计数随请求递增、`stop` 之后还能重新 `start`。
- **C 层：缺产物**。`windows` 平台与未知平台的拒绝文案必须含真实目录与
  `cocos_build`、不存在项目的拒绝、越界端口（99999）的拒绝、停一个从未伺服的平台是
  无害的 no-op。
- **D 层：卸载**。`dispose` 后工具消失、manager 消失、**端口真的释放**、原 URL
  不再应答、`requirePreviewManager()` 抛 `preview.unavailable`。

环境变量：`COCOS_TEST_PROJECT` / `COCOS_PREVIEW_PLATFORM`。

`verify-acceptance.mjs` 是**唯一按设计文档 §10 逐条打勾**的验证（69 项断言，实测 5 分 30 秒）。
它不测内部实现，只测「用户说一句话能不能拿到可运行产物」：

- **§10.1** `cocos_doctor` 在干净环境返回结构化状态并**指出缺什么**：缺项目时必须
  `ok:false` + `errors` 里点名那个路径 + 至少一条 `fixes`；再把 `nodePath` 指到系统
  Node（ABI 141）要求 `nodeAbiMatch:false`、文案含 `NODE_MODULE_VERSION`、修复建议是
  「移除 `nodePath`」。
- **§10.2** 一句话建 3D 空项目：`cocos_create` 后 `assets/<scene>.scene` 真的落盘（6027 B）、
  `.meta` 带 uuid、`__type__` 行里 `cc.SceneAsset` / `cc.Scene` / `cc.DirectionalLight` /
  `cc.Camera` / `cc.SceneGlobals` 齐全。
- **§10.3** 构建 web-mobile：`build/web-mobile/index.html` 存在且含 `GameCanvas` 与
  `System.import('./index.js')`（**不是** `application.js`——那是 native 入口），
  并且**工具报的 `sizeBytes` 与磁盘实测逐字节相等**、`durationMs` 与墙钟差 < 1 s。
- **§10.4** 预览真能渲染：`GET /` 必须 200 + `text/html`，然后**无头 Edge 走 CDP** 断言
  `window.cc` 存在、`GameCanvas` 存在、`cc.director.getScene().name` 非空、`ready:true`，
  并截图。截图不能当判据：3D 空场景背景是纯黑，只能靠 CDP 读运行时状态。
- **§10.5** 加节点→保存→重建→可见：`scene-open` → `cocos_scene_node` 建 `Cube` →
  `scene-save`（**不 save 不会落盘**）→ 校验 `.scene` 里出现 `QaCube` → 重新 build →
  重启预览 → CDP 的节点列表里必须出现 `QaCube`。
- **§10.6** 故意传错 platform：必须 `status:failed`、`ok:false`、`succeeded:false`、
  `exitCode:34`、`errorLine` 非空、渲染文案首行读作失败——**不能**「报成功」。
- **§10.7** 退出后无残留：先在进程内 `fiber.dispose()` 验 daemon 死掉、端口释放、
  无 cocos 进程；再用 `acceptance-dsh-child.mjs` 起一棵**真实 DSH 树**，分别用
  graceful（`ctx.fiber.dispose()`）和 `SIGKILL` 两种方式退出，两次都要求
  `start-mcp-server` 进程数为 0、7456 端口可再次 bind。

环境变量：`ACCEPTANCE_PROJECT`（默认 `test-projects/Acceptance3D`，**已存在会 `exit 2`**，
因为这条验收必须从零建项目）。产物落在 `.qa-artifacts/acceptance/`：`report.json`
（每条断言 + 证据）、`run*.log`、`criterion4-preview.png`、`criterion5-preview.png`。
它需要 Edge（`C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`）做 CDP 探针。

## 插件页的显示名与描述（`locale/`）

DSH 插件管理器「插件」页里那一行标题与描述，不是从 `package.json` 直接读的，而是从插件包内的
`locale/<语言>.json` 读的。宿主 `dsh-app-boot` 的 `readPluginMeta()` 会先解析
`<包名>/locale/en.json`，成功后再 `readdirSync` 扫**同一个目录**下所有 `.json`，
文件名就是语言 id（必须匹配 `/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/`）。
所以加一门语言 = 往 `locale/` 里丢一个新 json，不用改代码。

本插件带两份：

```
locale/en.json   { "meta": { "title": "Cocos Workbench", "description": "..." } }
locale/zh.json   { "meta": { "title": "Cocos 工作台",     "description": "..." } }
```

宿主把每个字段合成一个多语言对象（`{ en: ..., zh: ... }`），客户端 `ctx.locale.resolveText()`
按当前界面语言取键、取不到就沿 fallback 链回落到 `en`。中文界面显示「Cocos 工作台」+
中文描述；英文界面显示 `Cocos Workbench` + 英文描述。

两个前提缺一不可，**漏掉任何一个都是静默回落英文、不报错**：

1. `package.json` 的 `exports` 必须有 `"./locale/*.json": "./locale/*.json"`——
   宿主用真实 Node ESM resolver 解析这个子路径，`ERR_PACKAGE_PATH_NOT_EXPORTED` 被
   `missingResource()` 当成「文件不存在」直接吞掉。
2. `package.json` 的 `files` 必须含 `"locale"`，否则 npm 打包时目录不进 tarball。

**不要**顺手加 `"detail"` 字段。`dsh-plugin-detail` 的 `readPackageDocument()` 先看
`meta.detail`，**指向的文件不存在时抛 `DetailFailure("invalid", ...)`，而不是回落到 README**；
没有 detail 才去找 README。本插件的 README 本来就是中文，详情页自然就是中文，加 detail 只会
多一个会炸的路径。

验证方式（不需要启动 DSH）：

```bash
npm run build                              # locale 只是 json，不进构建产物
node -e "console.log(import.meta.resolve('dsh-cocos-workbench/locale/zh.json'))"
npm publish --dry-run 2>&1 | grep locale   # 必须看到 locale/en.json 与 locale/zh.json
```

改完 `locale/` 后，插件管理器里那一行**要重装插件才刷新**（元数据在安装期算好并缓存），
热重载不会重新读 locale。

## Web 工作台（对话右侧栏 `Cocos` tab）

除了 16 个工具，插件还给 DSH Web GUI 装了一个**图形工作台**：打开**对话右侧栏**，在「开始」面板
点「Cocos 工作台」guide 卡片（立方体图标），就会打开 `Cocos` tab；它不再常驻左上角
sidebar 列表，**也不在会话标题栏放图标**。工具给模型用，工作台给人用，同一个项目、
同一套引擎探测结果；两者由面板最上面那条「Cocos AI 工具」开关连起来——它是
**工作区级**的，既是「模型在这个工作区里看不看得到那 16 个工具」的开关，也是工作台的总闸。

```
对话右侧栏「开始」面板  [Cocos 工作台]  ← 点这张 guide 卡片
        │
        └─ 右侧栏 Cocos tab
             └─ 主面板，自上而下四层（②③ 只在开关开着且已选项目时才有）
                 ① 顶栏「Cocos AI 工作台」：● 关（默认，淡琥珀色卡片；下面只有环境卡）
                                      / ● 开（一行；[⋯] 里是「停止引擎」）
                   开了且有项目时，这一行右端是  项目 [项目名 ▾]  ← 末项「选择文件夹…」
                 （环境卡：只在缺件时出现，排在标签行上面）
                 ② 标签行：[游戏] [文档] [资源] [场景] [参数]，默认停在「游戏」；任何状态下都显示
                 ③ 「游戏」页：那一行 [▶ 运行] [构建] 平台 [▾] 方向 [横屏 ▾]
                                      构建中 → 进度行（查看日志 / 取消）
                                      运行中 → ● 运行中 :端口  [↻ 重新运行] [■ 停止]
                              正文：待机手机壳（屏幕里是会动的占位 logo）；运行后整块换成预览 iframe
                 ④ 状态条（一行）：状态 / 引擎 / CLI / 上次构建 / 产物（版本在明面上，路径在悬浮提示里）
```

### 五个区各能做什么

| 区 | 能做什么 | 不能做什么 |
| --- | --- | --- |
| **「游戏」页（运行 / 构建）** | 那一行从左到右：`▶ 运行`、`构建`、`平台` 下拉、`方向` 下拉（横屏 / 竖屏）。`▶ 运行` 一步完成「构建 → 起预览服务器 → 内嵌 iframe 显示手机壳实时预览」，产物新鲜时跳过构建；`构建` 只构建、不预览，成功后在后面显示「构建成功 · 耗时 · 大小」；构建中那一行换成进度行 `构建中… 已 <n>s`，可以 `查看日志`（默认最后 50 行，`?tail=` 最多 500 行）和 `取消`（`POST /build/cancel`），切到别的标签页也照画；预览固定是实时模式（手机壳 + 自动重建 + 输入映射，没有模式开关），就住在「游戏」页的正文里，不接管整个面板；运行中那一行换成 `● 运行中 :端口`（agent 试玩时多一个角标）、`↻ 重新运行`（**带 `force`**，产物再新鲜也重新构建）、`■ 停止`；没运行时正文只有一个待机手机壳（纯 CSS 画的银边黑屏 19.5:9，横屏刘海在左、竖屏刘海在顶部居中，屏幕里是会动的占位 logo），构建失败时失败卡排在手机壳上方（人停在别的标签页时「游戏」标签上带一个红点）；`方向` 决定待机手机壳是横是竖，选竖屏后预览地址带上 `?orientation=portrait`；换了平台或换了项目，正在跑的预览属于旧的那一个，会先被收掉 | 不能改设计分辨率（那是「参数」页的事）；环境缺件时「构建」「运行」禁用——先装环境 |
| **文档** | 游戏设计文档（`game-design/`）：左列文件、右侧正文编辑器，`保存` 或 Ctrl+S 显式落盘（不自动保存），切页时草稿留在内存；目录不存在时给一个 `创建` 按钮而不偷偷建；列表每 5 秒轮询一次，agent 写完的文档自己会冒出来；正文里的 `![](images/x.png)` 经 `/docs/image` 显示 | 不能编辑 `game-design/` 之外的文件；不自动保存，也不做版本历史 |
| **资源** | 浏览 `assets/` 树：目录、`.scene` 文件（带 `scene` 标签与 uuid）、图片缩略图；`刷新` 重新扫描 | **只读**：不重命名、不删除、不导入。要做这些用 `cocos_scene_*` 工具或编辑器 |
| **场景** | 页顶下拉选 `assets/**/*.scene`（选过的按工作区记住，刷新页面还在），正文是**横向卡片树**：卡片上有贴图缩略图（取节点第一个 `cc.Sprite` 的 `_spriteFrame`）、节点名、组件图标（悬停看类型名），`_active: false` 的节点降到 45% 透明度，点卡片折叠子树；右上角显示文件 mtime 与节点数，`重新读取` 重扫一遍 | **只读**，而且是**读磁盘**：编辑器里改了没保存，这里看不到（mtime 就是用来分辨这件事的）。不做编辑、不做搜索、不做 2D 坐标可视化——要改场景让 agent 改 |
| **参数** | 改**设计分辨率**（宽/高，320–7680 的整数）、**debug 构建**开关；点 `保存` 写入 `settings/v2/packages/project.json`；`恢复默认` 回到 960×640；下方只读区显示项目路径 / Node（含 ABI）。**构建平台和方向不在这里**：平台是会话级设置，方向决定手机壳横竖，两个下拉都和「构建」「运行」放在「游戏」页的同一行，选了即生效（平台 10 个已知平台 + 任意字符串透传） | 不能改 `__version__`、`script.preserveSymlinks` 等引擎管理的字段——**只写 `general.designResolution` 一个字段** |

参数页的写入是**可回滚**的：每次改分辨率都会先备份成
`project.json.bak-<YYYYMMDD-HHmmss>`（本地时间，同秒多次写自动加 `-2`、`-3`…），
再写 `.tmp` 后 rename 原子替换；任何一步失败都会从备份恢复并返回
`settings.write-failed`（带真实错误与备份路径）。**备份文件不会自动清理**，
出问题时可以手工 `cp` 回去。

### 右侧栏 tab 的入口是按需打开的（设计 §12 定案）

工作台现在是 `sidebarRightTabs` 注册的右侧栏 tab，入口只在**右侧栏的 guide 卡片**
（「开始」面板里的「Cocos 工作台」），**既不在左上角 sidebar 列表，也不在会话标题栏放图标**。
guide 卡片由宿主渲染并内建 `openTab` 行为，所以插件代码里没有自己的 `openTab` 调用。
`keepMounted: true` 让同一个会话内切换右侧栏 tab 时保住构建/预览状态；切到新会话则从 `/state`
重新读项目状态。没有会话时 guide 卡片不渲染。

**工具开关关闭不会移除这个入口**：tab 和 guide 卡片都还在，只是面板里只剩环境卡——
开关本身还画在最上面，随时能再开。这是有意设计，不是 bug。

理由在 `src/client.js` 的注释里：旧的左栏入口由 **entry metadata** 渲染，组件本身
返回 `null` 只会留下一个空白但**仍可点**的按钮——比不显示更糟。所以工作台注册在
`sidebarRightTabs`，入口的注册是无条件的，与工具开关（`src/gating/`）的状态无关；
开关本身是面板最上面的一条 bar，经 `POST /tools` 读写：

| 你做了什么 | 工具对模型 | 右侧栏 guide 卡片 / `Cocos` tab | 工作台能不能用 |
| --- | --- | --- | --- |
| 工作区没开过（默认） | 全部隐藏 | **仍在**（有会话时） | **只有环境卡**——要选项目、构建、预览，先打开开关 |
| 工作台里打开开关 | **本工作区**所有会话可见 | 仍在 | 能 |
| 工作台里关掉开关 | 本工作区全部隐藏，**不杀进程** | **仍在**（有会话时） | 回到只有环境卡；正在跑的预览被收掉，在途构建跑完为止 |
| 点「⋯ → 停止引擎」 | 可见性不变 | 仍在 | 能，但下次操作要重新冷启动 |

### 环境被删掉之后，面板应该长什么样（以及为什么曾经变成一整片空白）

`/state` 在环境不存在时**仍然返回 200**，只是 `engine` / `cli` 两个对象里的 `path` 与 `version`
都是 `null`、`installRoot.exists` 是 `false`（实测载荷 447 字节，11 个键齐全）。所以「环境没装」
不是错误状态，面板必须照常渲染，只是把能做的事换成「告诉你去装」。

| 场景 | 面板显示 |
| --- | --- |
| 引擎和 CLI 都在、开关开着 | 状态条里有引擎 / CLI 的版本；**没有**环境卡，也**没有**安装按钮 |
| 引擎和 CLI 都在、开关关着 | 只有环境卡（两行真实的版本与路径）；**没有**安装按钮 |
| 只缺 CLI | 环境卡的 CLI 那行是 `未知 · —`，legend 是「未检测到 cocos-cli」，按钮是「让 agent 补装 cocos-cli」；开关关着时按钮是「开启并让 agent 补装 cocos-cli」 |
| 只缺引擎 | 同上，legend 是「未检测到 Engine SDK」，按钮是「让 agent 补装 Engine SDK」 |
| 两个都缺 | legend 是「未检测到 Cocos 环境」，按钮是「让 agent 安装环境」；无项目卡上那句是「环境还没装好：先在下面的环境卡里让 agent 安装，装好之后项目还差一步：」（缺什么、装在哪里只在环境卡里说一遍） |

**0.0.2-dev.1 及更早的版本，这里会变成一整片空白（标题 chip 还在、body 全黑、控制台之外没有任何提示）。**
原因不是环境缺失本身，而是面板里「安装引导」那块子组件在**环境缺失时才挂载**——环境正常时它
从不渲染，所以这个 bug 在健康机器上永远看不到。它挂载时调用了宿主的 `useConversation` 却漏传了
首个 selector 参数，而那个 hook 的类型是 `<S>(sel: (s: T) => S, eq?) => S`（首参必填、没有无参
重载），于是每次渲染都抛 `TypeError: selector is not a function`。

异常本身不会让整页消失——宿主 `SlotErrorBoundary` 接住了它。但宿主那个边界对**不认识的**异常
只做一件事：渲染一个空的 `<div data-slot-error="sidebar.right.pane.tab">`。于是结果就是标题还在、
内容区全黑、**连错误条都没有**。换句话说：恰恰是「有错误边界」把这个崩溃变成了零提示空白。

修法分两层，都在 `src/client.js`：

1. **修根因**：模块级 `selectConversation(snapshot) { return snapshot }`，调用点改成
   `readConversation(selectConversation)`。放模块级而不是每次渲染新建闭包，是因为新闭包会让
   `useSyncExternalStore` 每帧重建订阅。
2. **插件自己的最外层边界**：`class WorkbenchBoundary extends React.Component` 包住整个 tab body，
   `componentDidCatch` **只** `console.error`、从不 rethrow，降级 UI 是
   「工作台渲染出错了，这一块没能画出来。」+ 原始 message + 一个「重试」按钮，容器带
   `data-render-failed="true"`。这样同样的事再发生一次，用户看到的是**一句人话加一个按钮**，
   而不是黑屏。注意重试只是 `setState({ failure: null })` 重渲一次：导致抛错的原因没消失时，
   它会再次显示这张卡片，**不会**变白，也不会进入重试循环。

回归用例是 `scripts/verify-blank-panel.mjs`（223 条，已进 `verify` 链）。它自带一个 React stub
加载**真实**的 `src/client.js`，并刻意把 `SnapshotSelectorHook` 的严格语义实现进去（selector
不是函数就抛），再用真实的 `/state` 载荷跑；**G 组 3 条是负控**——把源码改回
`readConversation()` 必须立刻变红，否则这个脚本就只是自证。

### 面板上的「让 agent 安装环境」按钮

环境不完整时（`/state` 里 `cli.path` 或 `engine.path` 为 `null`），环境卡里会多出一个按钮。
**环境完整时它完全不渲染**——不是禁用，是不存在。**开关关着时**（默认）它会先
`POST /tools` 为本工作区开启工具，再把提示词交出去：安装要用到的 `cocos_doctor` /
`cocos_fetch` / `cocos_configure_env` 都在开关后面，文案也如实说出了这个副作用。

| 缺什么 | 开关关着（默认） | 开关开着 |
| --- | --- | --- |
| 只缺 CLI | `开启并让 agent 补装 cocos-cli` | `让 agent 补装 cocos-cli` |
| 只缺引擎 | `开启并让 agent 补装 Engine SDK` | `让 agent 补装 Engine SDK` |
| 两个都缺 | `开启并让 agent 安装环境` | `让 agent 安装环境` |

点它会发生什么：生成一段**安装提示词**（目标位置、开始之前的检查、硬约束、下载规则、分步命令、复验项），
然后按三级降级把它交出去——**全程不会替你发送**：

1. **写进输入框**：`inputActions.setDraft(text)`（宿主 API，整体替换草稿、写后自动持久化、
   不触发发送）。提示行显示「可以编辑后发送。」
2. **输入框已有内容时不覆盖**：草稿非空就跳过写入，改把提示词复制到剪贴板，提示行说明
   「输入框已有内容，没有覆盖它：提示词已复制到剪贴板，请自行粘贴。」
3. **正在发送时不写**：`useInput(s => s.phase)` 不是 `'plain'`（`adjudicating` / `claimed` /
   `submitting` / `sending`）时跳过写入——否则宿主的 `commitDraft` 会把刚写进去的内容清掉。

再往下还有两级兜底，任何一级失败都不会抛异常：先试
`conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'keep' })`
（拿不到 `sessions.binding` 就跳过），最后试 `navigator.clipboard.writeText`。全都失败时按钮
旁会出现 `ErrorBar` 与一个「复制提示词」按钮（把上次生成的文本再复制一次）。

提示词里的路径顺序与探测链一致（工具参数 → 环境变量 → 本地覆盖 → patch 行 → 项目设置 →
固定安装根 → `config.local.json` → 用户级约定），并明确要求 agent 用 `cocos_configure_env`
一次写两个文件，`ok: false` 时把 `message` 与 `validated` 的原因原样写进报告、不要自己改 YAML。
步骤 5 的顺序是 引擎 → cc-module → CLI，三条规则都来自一次真实安装的复盘
（`docs/cocos-install-session-review-plan.md`）：`native/external/emscripten` 是引擎构建的硬依赖，
用 `cocos_fetch` 从 `cocos-engine-external` 只取 `emscripten` 子目录；引擎要通过目录联接挂在
`cocos-cli-main/packages/engine` 上（上游 CI 也是这么挂的），否则 CLI 构建必然失败，而且
`config.local.json` 不能写；`npm run build:cc-module` 必须排在 CLI 构建之前。
提示词的回归验证是 `npm run verify:install-prompt`：被那次安装推翻的说法不允许再出现。
按钮带 `data-install-prompt="true"`，验证脚本用它定位。

### HTTP 路由（30 条，全部挂在 `/plugins/dsh-cocos-workbench/`）

工作台是**纯 HTTP 客户端**，没有私有 IPC。所有路由都是 `kind: 'exact'`、只监听
loopback、统一信封。想用脚本驱动工作台（不点 UI），直接打这些路由即可，但要带上 DSH
的凭据（浏览器登录 cookie 或 API 凭据）。

访问校验由**宿主在路由层**完成：每条路由注册时都声明 `auth: 'required'`（`ROUTE_AUTH`
常量，见 `src/workbench/routes.ts`），宿主在调用 handler 之前就做完 Host/Origin 栅栏与
凭据校验。loopback 只挡得住别的机器；同一台机器上浏览器里开着的任意网页也能打到回环
地址，能区分「DSH 页面」和「别的页面」的只有宿主签发的凭据。未通过校验的请求由宿主的
状态码应答（401 未认证 / 403 `Host`、`Origin` 不可信），**响应体为空、没有信封**。

这条契约来自 DSH 0.3：`connection.requestRejection` 已被移除，路由上的 `auth` 是它
唯一的替代。插件不再软依赖 `connection`，只软依赖 `webServer`——宿主没有 web 服务器时
一条路由都不注册（宁可没有面板，也不留一条不校验的路由），但十六个工具照常可用。

| 方法 | 路径 | 作用 | 实现 |
| --- | --- | --- | --- |
| `GET` | `/state` | 当前项目、平台、debug、引擎/CLI/Node 版本、**固定安装根**（`installRoot`：`path`/`exists`/`drive`/`scope`/`enumerated`，来自 `describeInstallRoot()`，**只探盘根、不搜索盘上的目录**）、上次构建、预览状态、产物大小，以及工具开关 `tools`（`enabled` / `workspace` / `cwd` / `source` / `persisted`；**带 `?sid=<会话 id>` 才解析工作区**，不带时为 `null`） | `src/workbench/routes.ts` |
| `GET` | `/projects` | 会话工作区里的 Cocos 项目候选（`?sid=`；见「项目选择器」一节） | `src/workbench/routes-project.ts` |
| `POST` | `/project` | 选定项目：写会话内存里的默认项目 + 环境默认 `projectPath`，返回新的 `/state` | `src/workbench/routes-project.ts` |
| `POST` | `/run` | 一步编排：构建 → 起预览 → 返回预览 URL（`run.` 前缀的错误码答 200，见下） | `src/workbench/routes-run.ts` |
| `POST` | `/build` | 只起构建，返回 taskId | `src/workbench/routes-run.ts` |
| `GET` | `/build/status` | 构建任务列表 / 进行中的任务 | `src/workbench/routes-run.ts` |
| `GET` | `/build/log` | 构建日志尾部（`?tail=` 默认 50、上限 500） | `src/workbench/routes-run.ts` |
| `POST` | `/build/cancel` | 取消在途构建：`{ taskId }`，返回 `{ taskId, cancelled }`。任务已经结束或不存在时回 404 `assets.not-found`，面板当作已经结束 | `src/workbench/routes-run.ts` |
| `POST` | `/preview` | 起预览服务器，返回 `{url, port}` | `src/workbench/routes-run.ts` |
| `POST` | `/preview/stop` | 停预览服务器，返回 `{stopped: n}` | `src/workbench/routes-run.ts` |
| `GET` | `/assets` | `assets/` 目录树（`?path=` 相对路径） | `src/workbench/routes-assets.ts` |
| `GET` | `/assets/raw` | 取单个资源原文件（只读，防逃逸；带 `nosniff` + CSP `sandbox`，`.html`/`.svg` 不会被当活文档执行） | `src/workbench/routes-assets.ts` |
| `POST` | `/assets/upload` | 存一个文件进 `assets/`：字节放 body、名字放 `?name=` | `src/workbench/routes-assets.ts` |
| `GET` | `/assets/usage` | 资源引用报告：扫 `.scene`/`.prefab`/`.anim`… 里的 `__uuid__`，分 `used` / `pathOnly` / `unused` | `src/workbench/routes-assets.ts` |
| `GET` / `POST` | `/docs` | 文档列表（`game-design/`）；POST 一次注册、按 method 分发 | `src/workbench/routes-docs.ts` |
| `GET` / `POST` | `/docs/file` | 读 / 写一篇文档正文 | `src/workbench/routes-docs.ts` |
| `POST` | `/docs/create`、`/docs/ensure`、`/docs/delete`、`/docs/rename`、`/docs/copy` | 新建 / 自建目录 / 删除 / 改名 / 复制 | `src/workbench/routes-docs.ts` |
| `GET` | `/docs/image` | 读 `game-design/images/` 下的图片（文档正文的 `![]()`；同样带 `nosniff` + CSP `sandbox`） | `src/workbench/routes-docs.ts` |
| `POST` | `/docs/asset` | 把一张图存进 `game-design/images/` | `src/workbench/routes-docs.ts` |
| `GET` | `/scene/list` | 列出 `assets/**/*.scene`，连同这个工作区上次看的是哪个（`?project=`） | `src/workbench/routes-scene.ts` |
| `GET` | `/scene/tree` | 读一个 `.scene`/`.prefab` 成节点树（`?project=&path=`，`&fresh=1` 绕过缩略图索引缓存），含 mtime / nodeCount / 贴图缩略图 | `src/workbench/routes-scene.ts` |
| `POST` | `/scene/select` | 记住这个工作区在这个项目里看的是哪个场景：`{ path }` | `src/workbench/routes-scene.ts` |
| `GET` / `POST` | `/settings` | 读 / 写 `settings/v2/packages/project.json` | `src/workbench/routes-settings.ts` |
| `POST` | `/tools` | 工作区级工具开关：`{ sid, enabled }`。先经 `sessions.get(sid)` 的会话头解析工作区，再写 `<profile>/cocos-switch.json` 并对所有 agent 重算；响应是整份 `/state`。解析不出工作区回 409 `tools.no-workspace` | `src/workbench/routes-tools.ts` |
| `POST` | `/engine/stop` | 「停止引擎」：`reclaimEngines()`，返回 `{ daemons, previews, blockedBy, text }`；有构建在跑则整笔拒绝 | `src/workbench/routes-tools.ts` |

**同一个路径只注册一次。** DSH 的 `webServer.register()` 用 `(kind, path)` 做键，
重复注册会抛 `webserver: duplicate exact route "..."`——而插件加载期抛的错会被
`ctx.inject` 的 try/catch 吞掉，结果是**第二条路由静默消失**（表现为 `/settings`
的 POST 永远 405）。所以 `GET|POST /settings` 是**一次注册、handler 内按
`methodOf(req)` 分发**。这条约束对所有后续路由都成立。

### 项目选择器（会话级 / 不持久化）

工作台顶栏原来只有「未选择项目」五个字，用户必须先让模型调 `cocos_create`、或自己
去改 `cordis.patch.yml`，才能让面板动起来。这一节讲补上的第三条路：**在面板里直接选一个
已经存在的 Cocos 项目**，不需要模型往返，也不需要打字。

#### 三个入口，一次实现

| 入口 | 出现在 | 行为 |
| --- | --- | --- |
| 项目卡「选择文件夹…」 | 开关开着、当前没有项目时（`/state` 的 `project` 为 `null`） | 打开宿主原生目录选择器；选完立刻生效 |
| 项目卡「＋ 创建项目」 | 同上；环境缺件时不可点（建项目要用到引擎） | 生成一段创建项目的提示词放进输入框（同样不会替你发送），agent 调 `cocos_create`；建好后它自动成为当前项目。面板在没选项目时每 5 秒对一次账，所以不用手动刷新 |
| 顶栏「项目：」下拉框 | 已经有项目时，顶栏这一行的右端（开关关着或没选项目时不出现；侧栏窄到放不下时整体换到第二行，开关留在第一行） | 原生下拉框，只列候选的项目名（当前项目不在候选里时补一项，完整路径在悬浮提示里）；选一条候选就是换项目；末项「选择文件夹…」打开同一个宿主目录选择器 |

选择器**只画一次**，画在哪取决于有没有项目：没选项目时在下面的「未选择项目」卡里
（`ProjectPicker`），顶栏没有下拉框；选了项目之后换项目走顶栏的「项目：」下拉框
（`ProjectSelect`，末项是同一个「选择文件夹…」）——同一份文字不会出现两遍。
Host 的英文诊断串和候选出处折叠在无项目卡的「详情」里；两条手动路径
（`cordis.patch.yml` 的 `projectPath` / 直接告诉模型路径）折叠在「手动指定（高级）」里——
那两条是兜底，不再是唯一路径。

候选行点一下就是选定。顶栏下拉框里当前项目就是选中的那一项，重复选它不发请求——
避免一次无意义的写。

#### 候选从哪来（`GET /projects?sid=<会话 id>`）

宿主侧是 `src/workbench/project-scan.ts` 的 `scanWorkspaceProjects()`，规则全部可枚举：

| 维度 | 规则 |
| --- | --- |
| 扫描根 | 优先**本会话的工作目录**（`sessions.get(sid)` → `workingDirectory.get(session)`，后者的 projection 只读会话头的 `cwd`）；sid 查不到（右侧栏 tab 跨会话保活时会抱着旧 id）时先退到宿主**默认目录**，若默认目录**一个 Cocos 项目都没有**，再扫**当前活动会话里第一个真正有项目的工作目录**（`sessions.list()` → `workingDirectory.get(session)`，逐个扫到有项目为止）并标 `rootSource: "session"`；仍一无所获 → 默认目录结果 + `reason`。侧栏 tab 的 `keepMounted` 让旧 sid 常驻，这条兜底正是为它准备的 |
| `rootSource` | `"session"` / `"default"` / `"none"`——面板在「详情」里按三种情况分别写「候选来自本会话的工作目录 / 候选来自宿主默认目录 / 无法确定本会话的工作区目录，请用「选择文件夹…」指定」。走活动会话兜底时也报 `"session"` 并在 `reason` 里说明已改用活动会话工作区 |
| 什么算 Cocos 项目 | `package.json` 是 JSON 对象，且 `creator` 是对象、`creator.version` 是非空字符串。**只有这一条**——`assets/` 存在与否不算判定依据，它只是候选里的 `hasAssets` 字段 |
| 排除目录 | `node_modules` `.git` `build` `library` `temp` `dist` `.dsh` `.dsh-verify` `.qa-artifacts` `downloads` `engine-src` `cocos-cli-main` |
| 深度 | 最多 **3 层**（根算第 0 层）；命中一个项目后**不再往里下钻**，避免把引擎源码里的样例也扫出来 |
| 数量上限 | 默认 **50** 条；到顶就停并把 `truncated` 置 `true` |
| 时间预算 | 默认 **5 秒**；超时同样停，`truncated: true` + `reason` |
| 排序 | 根项目（根目录自己就是 Cocos 项目）钉在第 0 位，其余按 `package.json` 的 mtime **倒序**——刚改过的项目排前面 |

每条候选的形状是 `{ path, name, version, hasAssets, mtimeMs }`：`name` 取
`package.json` 的 `name`（没有就退回目录名），`version` 是 `creator.version`，
`path` 是绝对路径（面板用它做 `data-project-path`，GUI 断言就靠这个）。

扫描**永不抛错**：根不存在、根在扫描途中被删、单个目录读不动，都只是少一条候选或
整个列表为空 + `reason`。这是有意的——「列不出来」不是「工作台坏了」。

#### 选定写两个真相源（`POST /project`）

`{"path": "<绝对或相对目录>"}`，成功后返回**新的 `/state`**（和 `GET /state` 同形状），
客户端直接拿它 `setState`，不用再发一次请求。宿主侧写两处，缺一处就是「顶栏显示了、
但工具还是找不到项目」：

| 真相源 | 谁在读 | 写的方式 |
| --- | --- | --- |
| MCP 服务的默认项目 | `cocos_build` / `cocos_preview` / `cocos_scene_*` 等工具在不传 `project` 时 | `getMcpService().setDefaultProjectPath(absolute)`（服务不在就跳过，不报错） |
| 环境默认值 `projectPath` | 工作台的 `/state`、参数页、运行页、`cocos_doctor` 的提示 | `configureEnvironmentDefaults({ ...environmentDefaults(), projectPath: absolute })` |

第二条的**合并写法是关键**：`configureEnvironmentDefaults()` 是**全量替换**语义，
只传 `{ projectPath }` 会把 `cliPath` / `enginePath` 一起抹掉，表现是「选完项目，
引擎探测突然要重新找」。所以必须把当前默认值摊开再覆盖一个键。
`verify-project-picker.mjs` 的断言 4.7 就守这条（把合并式改回单传，它立刻报
`lost: [["cliPath",…],["enginePath",…]]`）。

写完之后 `/state` 的 `project` / `projectName` / `engine` / `buildOutput` 全部跟着变，
顶栏项目下拉框、「游戏」页、参数页、资源页、`▶ 运行` 都是同一次 `setState` 的结果。

#### 不持久化：这是会话级选择

**`POST /project` 不写任何文件。** 它只改进程内存里的两个默认值：

- 不写 profile 的 `cordis.patch.yml`（那是安装期配置，重装会被覆盖，也不该被 UI 改）；
- 不写项目的 `package.json` / `settings/`（那是引擎的领域）。

所以：

| 你做了什么 | 结果 |
| --- | --- |
| 在同一会话里刷新页面 | 选择**还在**（宿主进程内存里），`/state` 直接答新项目 |
| 关掉 DSH 再启动 | 选择**没了**，回到 `cordis.patch.yml` 的 `projectPath`（没配就是「未选择项目」） |
| 换一个新会话 | 新会话的工作目录不同 → 候选列表不同；`/state` 仍然读宿主级的默认项目，所以顶栏通常还是同一个名字 |
| 想让它长期生效 | 改 `cordis.patch.yml` 的 `projectPath`（安装期配置），见「装进 profile 后：让插件找到那两个 checkout」 |

这条取舍的理由是**最小惊讶**：面板里点一下是「这次我要看这个项目」，不是「以后所有
会话都改用它」。要改长期配置，用户应该去改配置文件——那是一处他能看见、能 review、
能进版本库的地方。

#### 错误码与 hint

| 情况 | `code` | HTTP | `hint` 说什么 |
| --- | --- | --- | --- |
| 请求体不是对象 / 没有 `path` | `project.invalid` | 400 | `Send {"path":"<absolute or relative directory>"}` |
| `path` 不是非空字符串 | `project.invalid` | 400 | 同上 |
| 路径不存在 | `project.invalid` | 400 | `Check the path for a typo. The folder must already exist.` |
| 路径是个文件 | `project.invalid` | 400 | `Pick the folder that contains the project, not a file inside it.` |
| 目录读不动（权限） | `project.invalid` | 400 | `Check the folder permissions, or pick a different folder.` |
| 目录存在但不是 Cocos 项目 | `project.invalid` | 400 | `Pick the folder that contains package.json with a creator.version field.`；`message` 里带判定失败的具体原因（`not a Cocos project (no creator object)` / `(no creator.version string)`） |
| 宿主没有目录选择器 | `uiWorkspace.unavailable` | — | 只在**客户端**出现（宿主没提供 `uiWorkspace` 服务时）：提示先手输路径或让模型 `cocos_create`；没选项目时显示在无项目卡的选择器里，已选项目后显示在顶栏下面的错误条 |
| 拿不到工作区根 | 不是错误 | 200 | 空列表 + `rootSource: "none"` + `reason`（**故意不是 409**，见下） |

`projects.unavailable`（409）**在码表里但当前不触发**：它留给「根存在、却完全无法枚举」
这种真正的硬失败。当前所有「没有根」的情况都答 200 + 空列表 + 可读的 `reason`——面板
空着但有话说，比一个 409 更容易让人知道下一步做什么（下一步两种情况下都是「手输路径」）。

#### 排错顺序

1. **面板底部写「候选来自」哪棵树？** 不是你以为的那棵，就是 `sid` 没传对：
   浏览器侧是 `GET /projects?sid=<会话 id>`，`sid` 空时宿主会退到默认目录。
2. **候选里应该有项目却没有？** 先确认它的 `package.json` 有 `creator.version`
   （`isCocosProjectDir` 只认这一条）；再确认它不在排除目录里、且离根不超过 3 层。
3. **列表末尾写了「已截断」？** 到 50 条上限或 5 秒预算了——把工作区缩小，或直接在
   面板里手选（选择器不依赖扫描结果）。
4. **点候选没反应 / 顶栏不变？** 抓一次 `POST /project` 的响应：400 说明路径或项目
   判定没过（看 `hint`），200 但顶栏没变说明客户端 bundle 是旧的（`npm run build` 后刷新）。
5. **选完能用，重启又没了？** 这是**设计如此**（会话级，不持久化）。要长期生效改
   `cordis.patch.yml` 的 `projectPath`。

真机 GUI 断言（组 6）需要额外参数，因为它要一个**另起的** `--profile web` Host：

```bash
# 终端 A：在工作区根（不是插件目录！）另起一个 Host。
#   `dsh web` 本身就是 --profile web，再写 --profile web 会报
#   "option '--profile <name>' argument 'web' is invalid. select a profile only once"。
#   而 defaultDirectory 取的是进程工作目录：在 dsh-cocos-workbench/ 里起会扫插件自己，
#   那里没有 Cocos 项目，6.5 必红。主 3080 那棵的 defaultDirectory 是
#   %LOCALAPPDATA%\dsh-web，也扫不到，所以候选断言必须用下面这一棵。
cd E:/A08_AIGC/game/OpenCocos
dsh web --port 9350 --no-open

# 终端 B：把端口与 token 传给脚本（CDP 端口要独立，别抢 scene worker 的 9230+）
node scripts/verify-project-picker.mjs --gui-port 9350 --gui-token <token> --gui-cdp-port 9360
```

跑完记得停掉 9350 的 Host；脚本自己会关它 spawn 的 Edge，但不会关 Host。

不传参数时组 6 整组 `SKIP` 且**不计入通过**——它不会假装 GUI 验过了。传齐后脚本自己
spawn 一个全新的 Edge profile，先用 `/json/version` 校验 `Edg/` 前缀（否则可能连到
`cocos-cli` 的 scene worker，那是 `node.js/...`），再断言：无项目卡里有「选择文件夹…」与候选 →
点一条候选 → `POST /project` 生效、`/state.project` 变化、顶栏「项目：」下拉框显示项目名 →
游戏 / 资源 / 参数三页可达 → 没有「切换」按钮，候选都在顶栏的下拉框里（末项是「选择文件夹…」）→
把视口缩到 420px 读 `getComputedStyle` 确认窄栏下顶栏收紧、下拉框没出面板。四张截图落在
`.qa-artifacts/pick-*.png` 并打印 sha256。


### 统一信封

成功：

```json
{ "ok": true, "data": { /* 各路由自己的形状 */ } }
```

失败：

```json
{ "ok": false, "code": "settings.invalid", "message": "…", "hint": "…" }
```

`code` 取自 `src/workbench/types.ts` 的 `WB_CODES`（29 个，值在线上，不能改）：

| code | HTTP | 含义 |
| --- | --- | --- |
| `no-project` | 409 | 没有可操作的项目（请求级错误） |
| `project.invalid` | 400 | `POST /project` 的路径不是目录 / 不存在 / 不是一个 Cocos 项目（见「项目选择器」） |
| `projects.unavailable` | 409 | **保留未启用**：留给「工作区根存在但完全不可枚举」的硬失败。当前拿不到根时答 200 + 空列表 + `reason`，不抛这个码 |
| `body.invalid-json` | 400 | 请求体不是合法 JSON 对象，或没有要保存的字段 |
| `body.too-large` | 413 | 请求体超过 64 KiB |
| `settings.invalid` | 400 | `project.json` 结构不认，或新值非法（分辨率越界 / 非整数） |
| `settings.write-failed` | 500 | 写盘失败；**已回滚**，`message` 带真实错误与备份路径 |
| `settings.no-file` | 409 | 项目里还没有 `settings/v2/packages/project.json`（先用 `cocos_create`） |
| `assets.outside-project` | 400 | 请求的路径逃出了项目根 |
| `assets.invalid-name` | 400 | 上传的文件名非法（路径段、盘符、`..`、控制字符） |
| `assets.not-found` | 404 | 资源不存在 |
| `assets.too-large` | 413 | 单个资源超过直读上限 |
| `assets.write-failed` | 500 | 写盘失败（上传） |
| `docs.outside-project` | 400 | 文档路径逃出了 `game-design/` |
| `docs.invalid-name` | 400 | 文档名非法 |
| `docs.not-found` | 404 | 文档 / 图片不存在 |
| `docs.too-large` | 413 | 文档或图片超过上限 |
| `docs.no-dir` | 409 | 项目里还没有 `game-design/`（先建目录，别偷偷建） |
| `docs.exists` | 409 | 目标名已被占用（新建 / 改名 / 复制） |
| `docs.index-generated` | 409 | 想写的是派生出来的索引文档，会被下一次保存覆盖 |
| `docs.write-failed` | 500 | 写盘失败 |
| `tools.no-workspace` | 409 | `POST /tools` 的会话头没有 `cwd`，开关无处落笔 |
| `run.build-failed` | **200** | 构建编排失败（见下节） |
| `run.build-timeout` | **200** | 构建超时（见下节） |
| `preview.no-build` | 409 | 还没有构建产物，先构建 |
| `preview.no-index` | 409 | 产物里没有 `index.html` |
| `method.not-allowed` | 405 | 该方法不在该路由上 |
| （无码，宿主应答） | 401 / 403 | 未通过 DSH 访问校验；响应体为空、没有信封（见「HTTP 路由」一节） |
| `request.not-loopback` | 403 | 非 loopback 来源，或 `Host` 头不可信 |
| `internal` | 500 | 未预期的内部错误 |

`statusFor()` 是一张 `Record<WorkbenchCode, number>` **全量表**（`src/workbench/routes.ts`），
29 个码一个不落——新增码时编译器会强制你补一行。注意路由层还有一道**本地覆盖**：
`WorkbenchHttpError` 自带的 `status` 优先于这张表（`POST /project` 的三类路径错误就是靠它
把 `project.invalid` 答成 400，而不是表里的默认值）。

### `run.no-project` 与 `no-project` 为什么不一样

这是**设计取舍**，不是不一致：

- **`no-project`（409）**：请求级错误。「你现在没有项目可操作」——工作台自己不知道
  该对谁动手，请求本身没意义。
- **`run.build-failed` / `run.build-timeout`（200）**：编排级结果。「我按你说的做了，
  构建跑了，它失败了」——**请求本身是成功的**，失败信息是 payload 的一部分。
  编排请求把「构建失败」当成结果而不是错误，因为它需要带上完整上下文
  （taskId、日志路径、退出码、错误行），塞进 HTTP 错误体不合适。

同理，`run.` 前缀是**服务端**用来把编排域与请求域分组的手段（`statusFor` 据此决定
200 还是 4xx）。**客户端不解析这个前缀**——`src/client.js` 只看
`body.ok` / `body.code` / `body.message` / `body.hint`，`startsWith` 之类一次都没用。
所以新增 `run.*` 码时，服务端改 `statusFor`，客户端不用动。

### 工作台的十条失败模式（与 `FAILURE_PLAYBOOK` 一致）

工作台出问题时，症状与工具层是同一套（引擎、ABI、工具链、端口、路径编码）。
下表与 `src/prompt.ts` 的 `FAILURE_PLAYBOOK` 逐条对应，`id` 就是模型侧看到的键：

| id | 症状 | 原因 | 修复 |
| --- | --- | --- | --- |
| `system-node` | `NODE_MODULE_VERSION 137 vs 141` | Cocos 原生模块按 ABI 137（Node 24）编译，系统 Node 25 是 ABI 141；全局 `cocos` 命令或显式 `nodePath` 指向了它 | 去掉插件配置里的 `nodePath`（用 DSH 内置 Node 24），并删掉全局 `cocos` shim |
| `engine-uncompiled` | `cocos_doctor` 的 requiredFiles 里缺 `bin/*.js` | 引擎 checkout 存在但没编译过，没有 loader / 没有 TS 声明 | 在 cocos-cli 里 `npm run compiler:engine`，再在引擎里 `npm run build:declaration` |
| `toolchain-missing` | 构建晚期报缺可执行文件（`static/tools` 不全本身只是 warning） | 工具链下载没跑过，或中途断了 | 可选项，先问用户：在 cocos-cli 里 `npm run download-tools` 单独刷 `static/tools`（约 500 MB），或 `npm run setup:cli`（含工具链） |
| `empty-project` | `Build parameter startScene("") validation failed`（exit 34） | 脚手架建出来的项目没有场景，builder 的默认 `startScene` 是空串 | `cocos_scene_create { baseName: "Main" }` 后重新构建；或用 `cocos_create` 建项目（它顺手建场景） |
| `port-conflict` | `cocos start-mcp-server` 报 `EADDRINUSE`，或握手超时 | 9527 被占（上一个 daemon 或编辑器） | 无需修：`cocos_mcp_status` 报实际端口；插件 `port` 配置只用来固定 base |
| `daemon-crash` | `cocos_mcp_call` 报 transport error 或握手超时 | `start-mcp-server` 子进程死了（引擎初始化失败 / OOM / 被杀） | 先修根因，再 `cocos_mcp_status { restart: true }` |
| `build-timeout` | 构建任务以 `build.timeout` 结束 | 单次构建超过 10 分钟（冷启动 / 超大资源 / 卡住的工具） | 读失败任务的 `logPath`，修它指出的那一步，再重新构建 |
| `path-encoding` | 路径明明存在却 `ENOENT`，或 `spawn EINVAL` | 路径里的中文/空格被拼成 shell 字符串 | 路径作为独立参数传，绝不拼成一个 shell 字符串 |
| `platform-unregistered` | `Unsupported platform <id> for build command!` | CLI 的 `dist` 是残缺构建：`dist/core/builder/platforms/<id>/package.json` 缺失，平台因此没注册上；`npm run build` 会先清空 `dist`，所以一次被中断的 CLI 构建正好留下这个状态 | 在 cocos-cli 里重跑 `npm run build`（或只重发平台资产的 `npm run build:platform-views`），然后重新构建 |
| `declaration-silent` | `npm run build:declaration` 打出 `Input file … not found.` 却以 exit 0 结束，`bin/.declarations/cc.d.ts` 始终不出现 | 声明打包器只 `console.error` 不抛错，npm 脚本因此仍以 0 退出——**退出码在这里不可信，只能按产物是否存在判定** | 检查 `bin/.declarations/cc.d.ts` 与 `cc.editor.d.ts` 是否存在；不在就在引擎 checkout 里重跑 `npm run build:declaration` 并读它的 stderr，然后调 `cocos_doctor` |

工作台侧的自动兜底：ABI 不匹配**硬失败**而不是静默降级；端口被占自动换到
10000–60000 的随机端口；daemon 挂了一次自动重启，额度用完则降级到冷 `cocos build` CLI 路径；
所有 spawn 都传 argv 数组，不过 shell。

### 工作台不生效时，按这个顺序查

1. **`package.json` 的 `dsh.client.platform` 是不是 `web`？** 不是的话宿主不会把
   客户端 bundle 发给浏览器。当前是 `"platform": "web"`，`exports` 里有
   `"./client": "./lib/client.js"`。
2. **`lib/client.js` 存在吗？** `file:` 安装装的是**构建快照**——改了 `src/client.js`
   但没 `npm run build`，装进去的还是旧的。`ls -l lib/client.js` 应看到约 94 KB（96612 字节）。
3. **重装后 `node_modules/.ignored/` 里是否躺着被移走的 bundle？** pnpm 有时会把
   未在 `package.json` 里声明的包挪到 `.ignored/`（本机是
   `dsh-vscode-file-links` / `dsh-vscode-open-external` / `dsh-webview-clipboard`）。
   它们在 `.ignored/` 里时，对应的侧栏功能会消失。手工 `mv` 回 `node_modules/`，
   见「[安装后必须检查 `.ignored`](#安装后必须检查-node_modulesignored)」。
4. **浏览器需要刷新。** 客户端 bundle 是随页面加载的，不是 HMR；宿主侧的插件改动
   要刷新页面才看得到。刷新前先在 DevTools console 看有没有 `[dsh-cocos-workbench]` 报错。
5. **只有「环境不全」时才空白？** 那是 0.0.2-dev.1 及更早版本里的 bug（`useConversation` 漏传 selector，
   异常被宿主的 `SlotErrorBoundary` 静默吞成一个空的 `<div data-slot-error>`）。升级到含该修复的
   版本即可；装好之后同样的场景会显示空状态 + 安装引导，最坏情况也是一张「工作台渲染出错了」
   的可重试卡片，**不会再是黑屏**。详见上一节「环境被删掉之后，面板应该长什么样」。

如果四步都过了还是看不到右侧栏的 Cocos 工作台 guide 卡片 / tab，抓一次 `GET /plugins/dsh-cocos-workbench/state`：
返回 200 说明**宿主侧**（插件 + 路由）是好的，问题在**客户端**（bundle 没加载 / 没刷新）；
返回 404 说明宿主侧插件没起来。

### 内嵌 iframe 的三个「假故障」与一条真因（本机实测 + 独立探针，2026-11-24）

工作台的 `▶ 运行` 能走完全程（构建成功、预览服务器起来、iframe 挂上、`errors: 0`）。
但如果你**用父页面的探针去读 iframe 里的游戏**，会看到三个很像故障的现象——
实测（`scripts/probe-iframe.mjs`，20/20）证明**它们全是测量假象，不是产品缺陷**：

| 你看到的 | 真实原因 | 怎么正确判定 |
| --- | --- | --- |
| `iframe.contentDocument` / `canvas` 是 **null** | 跨源 iframe 在 Chromium 里是 **out-of-process** 的：父页面的 frame tree 看不到、也读不到它的 document。`null` 只说明「我看不进去」，不说明「里面没有 canvas」。父页面自己造一个 `<iframe src="7456">` 也会全程 `canvas: null`——同一个假象 | 用 CDP `Target.setAutoAttach` 单独挂到子进程再读。这样读到的 cross-origin iframe 一切正常：`inited=true`、`scene=Main`、帧在推进 |
| `cc.game.isPaused() === true` | `document.hidden`——headless 或后台标签页会让 Cocos 主动暂停。iframe 继承顶层页面的可见性 | 把标签页切到前台再看。真实用户在面板前操作时不会 paused |
| canvas 像素 `nonBlack: 0`（全黑） | WebGL 没有开 `preserveDrawingBuffer` 时，用 `drawImage` 读回来**恒为黑**。像素采样会诬告一个正常渲染的引擎 | **不要数像素**。用 `cc.director.getTotalFrames()` 是否随时间递增来判断渲染是否在推进（注意是 **`director`**，`cc.game.getTotalFrames` 不存在，`typeof` 为 `undefined`） |
| iframe 高度只有 **150px** | **这一条是真因**：`src/client.js` 的 `.cw-frame { flex: 1 1 auto }` 只在 flex 容器里生效，而父级 `.cw-body` 是 `display: block`（`.cw-body-flush` 只清了 padding，没把它变成 flex column）。iframe 因此退回 replaced-element 的默认 150px 高 | 已在 t47 修（首次加载前就给对高度）。手工验证：运行时把父级改成 `display:flex; flex-direction:column`，iframe 立刻从 `1296×150` 变成 `1296×754` |

还有一条**必须保持**的约束：iframe 的 `sandbox` 里 **`allow-same-origin` 不能去掉**。
去掉它子页面拿到 opaque origin，canvas 会变成 `0×0`、`cc` 根本起不来。
现有 `client.js` 已经带了这个属性，别在「收紧 sandbox」时把它删掉。

> **结论**：iframe 里看到 `canvas=null` / `paused=true` / 全黑，**不代表游戏没渲染**。
> 请用 `cc.director.getTotalFrames()` 递增判断（`cc.game.getTotalFrames` 不存在）。
> 同一 build 直连 `http://127.0.0.1:7456/` 时 canvas 撑满视口、画面完整，也是这条链路的旁证。

### 冒烟证据（本机实测，2026-11-24）

六步全过、`errors: 0`。截图在 `.qa-artifacts/`（`sha256  size`）：

```
a2e2f5e0c16ad296c13624360b38e111032cd61ea75dd315ce18007a069704a3   81453 B  wb-t36-01-panel.png
2792a81289abce0e75a40008f389e69e88a34ebd3966178f97486a159bf61cf0   67692 B  wb-t36-03-assets.png
c3123d6f373db9080baa8853a8f81005304a76757332d6a676633019492f9fa7   59696 B  wb-t36-04-run.png
22ccf404d4804824d5ff3a0e257aa70092a462a6ebff9ed24af50c5725ca5836   67621 B  wb-t36-06-after-stop.png
7ab756cad6dd6065fa5d045c25ae5d4e1a5acd0bd3f54d3cc9bd141de4a34d0b   67279 B  wb-t36-08-direct-late.png   ← 直连 7456，画面完整
acd75c40b962163cf1ff8ba1fedaf8d1c9519efcec5985550a6e1e71d6429f7d   20865 B  wb-t36-15-iframe-paint.png  ← iframe 内，全黑
```

| 步骤 | 实测结果 |
| --- | --- |
| 右侧栏 guide 卡片 → `Cocos` tab | `.cw-root` 出现，标签 `["参数","资源"]`，顶栏 `MyCocos4Game` |
| 参数页 | 分辨率输入框 `960` / `640`，平台 `web-mobile` |
| 资源页 | `scripts/`（directory, uuid `312cf9b4…`）+ `Main.scene`（scene, `850276f3`, 12 KB） |
| `▶ 运行` | 47.8 s 后 `ready`，`iframe src=http://127.0.0.1:7456/`，`exit 0`，产物 32 MB |
| `■ 停止` | `iframes: 0`，回到 `["参数","资源"]` |
| 全程 | `Runtime.exceptionThrown` + `Network.loadingFailed` 合计 **0** |

## 实时预览与手机壳（右侧栏 `Cocos` tab → `▶ 运行`）

工作台的 `▶ 运行` 不只是「构建一次、给你一个链接」。它是一条闭环：
**改资源 → 自动重建 → 手机壳里静默换帧**，同时把键盘游戏变成能用手机玩的游戏。
这一节讲清这条链路的六件事，全部本机实测（2026-11-24）。

### 一、这条链路在做什么

```
你点 ▶ 运行
   │
   ├─ 构建（cocos build -j <project> -p <platform>）         ← 复用 daemon 层，见「异步构建」
   │
   ├─ 预览服务器起在 127.0.0.1:7456
   │     ├─ /            原始产物（原样伺服，不做任何注入）
   │     └─ /__device/   手机壳页面（注入触摸 polyfill + 输入映射）
   │
   ├─ 工作台 iframe 固定加载 /__device/（实时，无模式切换）
   │
   └─ 资源监听（400 ms 防抖）→ 检测到 assets/ 变化 → 自动重建 → SSE 通知页面换帧
```

三处刻意的不对称，都是设计决定而不是遗漏：

| 决定 | 理由 |
| --- | --- |
| **`/` 原样伺服，不注入任何东西** | 「这个 build 到底是什么」要能被独立验证。往原始产物里塞脚本会让「构建产物」和「预览效果」变成两回事，之后所有排错都失去基准 |
| **注入只发生在 `/__device/game/`** | 触摸 polyfill 是手机壳的需要，不是游戏的需要。桌面浏览器直接看 `/` 时不该看到它 |
| **`▶ 运行` 固定是实时预览** | 改一行资源就自动重建，是这个面板存在的主要理由，所以面板里没有模式开关。想看「纯产物」时在浏览器里手动打开预览服务器的根地址（端口见状态条） |

### 二、手机壳做了什么（`src/preview/device.ts`）

手机壳是**一个自包含的 HTML 页面**：一个内联 `<style>` + 一个内联 `<script>`，不引用任何外部资源
（`verify-live-device.mjs` 的 S16 断言「不拉任何外部脚本/样式」）。它做七件事：

**外框比例与游戏画面彻底解耦（2026-11-27 定案）。** `.cw-screen` 是**真机屏幕**：宽高比取
`PHONE_FRAME_RATIO`（横屏 `19.5/9 ≈ 2.1667`、竖屏 `9/19.5 ≈ 0.4615`，来源用户拍板的
19.5:9 现代全面屏），不再跟随设计分辨率。`.cw-stage` 是**游戏画面层**：比例恒为
`CONFIG.design.w / CONFIG.design.h`（默认 960×640 = 1.5），由 `fitStage()` 按
`min(screenW, screenH × gameRatio)` 等比居中，画面**绝不拉伸**。壳与游戏比例不同留下的
上下/左右黑边是**游戏设计设置的结果**，插件不旋转游戏、不裁切画面：默认横屏 1.5 游戏画面
放进 2.1667 壳里，左右留黑边；切到竖屏后同一横屏游戏画面上下留黑边（这是预期外观，不是 bug）。
比例切换由工具栏「横屏 / 竖屏」按钮控制：`applyOrientation()` 改 `data-orientation` 与
`--cw-ratio`，摄像头同步从横屏左侧纵药丸变到竖屏顶部居中的横刘海，`ResizeObserver` / `resize` /
`requestAnimationFrame` 会重新 `fitStage()`，无需重建或刷新页面。工作台「游戏」页的「方向」下拉框
决定壳的初始方向：选竖屏后预览地址带上 `?orientation=portrait`，壳按竖屏起来。

1. **两个 iframe 交叉淡入**（`data-slot="a"` / `"b"`，180 ms）。换帧时先把新帧加载好，
   等它 `load` 完成再淡入，旧的淡出后**才**清 `src`——所以任何时刻最多只有一个帧持有文档，
   不会「每保存一次就多一个在跑的游戏实例」。
2. **键盘转发**：壳有焦点时（比如刚点过「刷新」）收到的按键原样重新派发到**游戏 iframe 的 canvas**
   （`new KeyboardEvent`，`code` / `repeat` 原样带过去），纯键盘游戏不必先点进画面；游戏自己有焦点时
   引擎照常原生收到按键。带 Ctrl / Meta / Alt 的组合键不转。
3. **输入映射**（摇杆和按钮是游戏自己的事，壳一个都不画，桌面和手机上都不画）：
   - **WASD → 摇杆**：按住的方向键被合成成游戏画布左下方约定锚点（横向 17%、纵向距顶 78%）上的一次
     鼠标拖动——在锚点 `mousedown`，朝该方向移动画布短边的 25%，最后一个键松开时 `mouseup`。
     引擎的 `Input` 会把每个鼠标事件转成触摸事件再派发（不分平台），所以触摸摇杆和鼠标摇杆都会被推动；
     桌面上的真实鼠标不经过壳，直接拖摇杆就行。
   - **触屏 → 鼠标**：引擎的触摸回调会 `preventDefault`，浏览器因此不补发鼠标事件，按鼠标写的游戏逻辑
     在手机上收不到点击。壳把第一根手指翻译成 `mousedown` / `mousemove` / `mouseup`，几乎没移动的抬起
     补 `click`，300 ms 内原地连点两次再补 `dblclick`；后面的手指不拦，照常作为触摸交给引擎，
     双指「摇杆 + 开火键」仍然成立。
4. **SSE 订阅** `/__device/events`：收到 `rebuilt` 就换帧，收到失败就变红并显示错误行，
   **失败不换帧**（保留上一个能跑的画面，而不是给用户一片白）。
5. **前置摄像头（药丸 / 灵动岛）**：`.cw-camera` 是纯装饰层（`z-index: 4`、`pointer-events: none`），
   横屏时在屏幕左侧中部呈纵向药丸（22px 宽），切到竖屏后移到**顶部居中**呈横向刘海药丸
   （`clamp(72px, 40%, 140px)` 宽 × 26px 高，距上 10px）；内含一颗小镜头点。
   它不接收点击、不遮挡画面输入（浏览器断言用 `elementFromPoint` 验命中）。
6. **「真机」按钮 → 二维码面板**：点一下 `POST /__device/lan`，把返回的 `url` 显示成可点链接、
   把 `qr`（SVG path 字符串）用 `createElementNS` 建成真正的 `<svg><path>` 插进面板；
   再点一下（或点面板里的「关闭真机链路」）`POST /__device/lan/stop` 收起。
   没有局域网地址时服务器答 **409** `lan.unavailable`，页面把**服务器自己的那句话**显示出来
   （「Connect this machine to the same Wi-Fi…」），而不是一句「失败了」——这个状态用户能自己修。
   `verify-live-device.mjs` 的 P1–P13 十三条覆盖这条链路的每个可观察状态，包括 409 分支。
7. **把逐帧指标报给 agent**（`metricsOf()`）：`frameMs` / `logicMs` / `physicsMs` / `renderMs` /
   `presentMs` 五个阶段耗时，加 `drawCalls` / `dispatches` / `instances` / `triangles` /
   `textureMb` / `bufferMb` 六个渲染统计。这些数字本来只画在左下角状态条上（人看得到、模型看不到），
   agent 只能看到 `fps` 一个数就去猜「为什么卡」。现在 `metricsOf()` 是**状态条与 agent 回答的唯一
   数据源**，两条通道不会再各算各的。

   两个语义细节不能省：**`0` 折算成 `null`**——`perf.*Ms` 的初值就是 0，表示「换帧后还没攒到第一帧」，
   报 0 会让模型以为这一帧真的没花时间；**帧不推进时**（`visible: false`，游戏被暂停）报的是最后一帧
   的值，模型据此能判断画面到底在不在动。

**输入映射的两条硬约束**——不是实现偏好，是会直接坏掉的东西：

- **触屏桥接必须在引擎之前拦下第一根手指。** 引擎把鼠标事件转成 id 为 0 的触摸；如果这根手指的真实触摸
  也进了引擎，凡是「锁定最新触点」的摇杆都会锁到模拟触点上，再也不理会手指的移动。所以桥接挂在画布
  父节点的捕获阶段，对主触点 `preventDefault()` + `stopImmediatePropagation()`。
  `verify-live-device.mjs` 的 5g 断言「第一根手指到不了画布级触摸监听、第二根照常到达」；
  N5 负向对照：删掉 stop 必翻红。
- **没有文档的那个 iframe 不能参与命中测试。** 它是透明的（`opacity: 0`）但照样盖在活动帧上面，
  真实鼠标会点到它而不是游戏。`.cw-frame:not([data-active="true"]) { pointer-events: none; }` 守住这条
  （1b 断言画面中心、四角、摇杆锚点六个采样点最上层都是活动帧）。

### 三、手机壳页面的 HTTP 路由（挂在**预览服务器**，不是工作台）

这些路由属于 `127.0.0.1:7456`，不是 `/plugins/dsh-cocos-workbench/` 那一组。
在工作台端口上访问它们会 404/405，这是正确行为。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET/HEAD | `/__device/` | 手机壳页面本身（约 14 KB，含内联样式与脚本） |
| GET/HEAD | `/__device/game/` | 游戏产物 + 注入的触摸 polyfill（`<meta charset>` 之前插入一行 ASCII `<script>`） |
| GET | `/__device/events` | SSE：`rebuilt` / `failed` 事件 |
| GET/HEAD | `/__device/state` | JSON：`ready/building/lastBuiltAt/lastError/designWidth/designHeight/deviceUrl/lanUrl` |
| POST | `/__device/rebuild` | 手动触发一次重建（页面上的「刷新」走这里） |
| POST | `/__device/lan` | 开真机链路，返回 `{url, port, qr}` |
| POST | `/__device/lan/stop` | 关真机链路 |

### 四、真机链路：手机扫二维码就能玩（`src/lan.ts`）

`POST /__device/lan` 依次做四件事。前三件（挑地址、起监听、生成口令）在服务器端完成，
第四件（渲染二维码）在手机壳页面里完成——这是刻意的分工，下面逐条写明谁做什么、
以及哪些有本机实测证据：

1. **挑一个局域网地址**（`lanAddress()` 遍历网卡，跳过 loopback/APIPA/virtual）。
   本机实测 `192.168.71.218`。
2. **起第二个监听端口，绑定到上一步挑出的那一个具体 IPv4**，端口随机（实测 60912 /
   55182 两次不同，**永远不等于 7456**）。这样手机访问的入口和桌面预览是两个独立
   listener，关掉真机链路不影响桌面预览。
   **从不用 `0.0.0.0`**：`src/lan.ts` 的 JSDoc 写明了原因——绑 `0.0.0.0` 会把构建产物
   暴露给这台机器所在的**每一个**网络（咖啡厅 Wi-Fi、虚拟机网桥、VPN），而真机链路
   只需要手机所在的那一个网段。绑具体地址 + 口令，暴露面才和设计意图一致。
3. **生成 128 hex 字符的随机口令**（`TOKEN_HEX_LENGTH = 128`，即 64 字节 / 512 bit 熵）。
   设计文档写「128 位」，验收写「长度 128 hex」——两者不一致时以**能被检查的那条**为准，
   更长的口令除了二维码更密没有任何代价。
4. **把 URL 编码成二维码**，返回 SVG path 数据（`qrPath()`，实测 19384 字符）。
   渲染发生在**手机壳页面里**：点「真机」后页面 `fetch` 到 `url`/`qr`，用
   `document.createElementNS` 建真正的 `<svg><path d="…">` 元素插进 `#cw-qr`，
   viewBox 由 path 里最大的 `M` 坐标推出（`0 0 <size+8> <size+8>`，即模块数加两侧各 4
   的静区），**不写死 61**——URL 变长时二维码版本会变，写死就会裁掉边缘。整个过程
   不依赖任何外部库，也不向网络请求任何东西。
   服务器本身只产出 path 字符串，它不渲染、也不需要知道二维码怎么显示。

**安全模型**（三层，缺一不可）：

| 层 | 行为 | 实测 |
| --- | --- | --- |
| 口令 | 只接受 `?k=<128 hex>` 或它换来的 cookie | 错口令 → **403**，响应体**不含**真口令、**不含** cookie 名 |
| Cookie | 首次带对 `?k=` 后发 `dshcocos=<token>; Path=/__device; SameSite=Lax`，之后仅靠 cookie | 仅带 cookie → **200**；错 cookie → **403** |
| 空闲超时 | 30 分钟无请求自动关闭 LAN 监听（`LAN_IDLE_MS = 30 * 60 * 1000`） | — |

**默认不监听局域网**：不调 `POST /__device/lan` 之前，插件只绑 `127.0.0.1`。
在共享网络里笔记本不会因为装了插件就被暴露。

### 五、资源监听与自动重建（`src/preview/watcher.ts`）

- 监听 `<project>/assets/`，**400 ms 防抖**（`DEFAULT_DEBOUNCE_MS`）——一次保存往往触发多个
  文件系统事件，不防抖会连着重构好几次。400 ms 高于本机单次保存事件间隔，同时短到感觉是即时的。
- 上限 5 个窗口（2 s）内持续变化仍会 flush，不会因为一直有事件而永远不触发。
- 忽略规则（`shouldIgnoreAssetPath`）跳过 `library/`、`temp/`、`build/`、`profiles/`、
  `.meta` 之外的临时文件等——只关心真正影响产物的路径。
- 重建走和 `▶ 运行` 同一条构建通道，所以「手动运行」和「自动重建」不可能产出不同的东西。

### 六、工作台 iframe 加载的是什么

「`▶ 运行`」就是实时预览，面板里没有模式开关：**iframe 的 src 固定指向手机壳页面**。

| 入口 | 地址 | 你看到的 |
| --- | --- | --- |
| 工作台 iframe（`▶ 运行`） | `<preview>/__device/`（竖屏时带 `?orientation=portrait`） | 手机壳 + 输入映射 + 自动换帧 |
| 浏览器手动打开 | `<preview>/` | 原始产物，无注入、无按键，手动刷新才更新 |

两个地址共用同一个预览服务器、同一个端口、同一份产物，不需要重启任何东西。

### 实测证据（2026-11-24，本机，`errors: 0`）

HTTP 层（`node24` + `fetch`，不用 curl）：

| 检查 | 结果 |
| --- | --- |
| `POST /run` | 200（36 ms）→ `{phase:'building', taskId:'build-mwua5hq1-01'}` |
| 轮询 `/build/status` | 19.5 s 后 `phase:'success'`、`exitCode:0`、`durationMs:43336`、`sizeBytes:33693389` |
| `POST /preview` | 200 → `{url:'http://127.0.0.1:7456/', port:7456, state:'listening'}` |
| `GET /__device/`（7456） | 200 / text/html / **14044 B**，5 个 `data-key` 齐 |
| `GET /__device/game/` | 200 / 2203 B，含触摸 polyfill |
| `GET /`（原始产物） | 200 / 2090 B，**不含** polyfill |
| `GET /__device/state` | 200，`designWidth:960 / designHeight:640 / lanUrl:null` |
| `POST /__device/lan` | 200，`port:55182`（≠7456）、`qr` 长 19384 |
| 错口令 / 对口令 / 仅 cookie / 错 cookie | **403 / 200(14044 B) / 200 / 403** |
| `POST /__device/lan/stop` | 200 `{stopped:true}`，`lanUrl` 回 `null` |

GUI 层（Edge CDP，真实鼠标事件）：

| 步骤 | 结果 |
| --- | --- |
| 右侧栏 guide 卡片 → `Cocos` tab | `.cw-root` 出现，标签 `["参数","资源"]`，顶栏 `MyCocos4Game` |
| 参数页 | 输入框 `960` / `640`，平台 `web-mobile` |
| 资源页 | `scripts/`（dir `312cf9b4…`）+ `Main.scene`（scene `850276f3`，12 KB） |
| `▶ 运行` | **43.9 s** 后 `ready`（`exit 0`、产物 33.7 MB），iframe `src=…/__device/`，尺寸 **1296×788**（不是 150 px） |
| 手机壳状态 | `state: ready`、5 键齐、`frame 864×576` |
| 键位命中测试 | 5 个键各自中心点 `elementFromPoint` **都命中自己**：`KeyW(436,608) 44×44`、`KeyA(392,652)`、`KeyS(436,696)`、`KeyD(480,652)`、`Space(1170,652) 72×72` |
| **按住虚拟 `▲` 1.6 s** | 玩家 `y: 90 → 158`（`x` 不变），`data-held: true → null`；**同时子弹数保持 0**（遮挡缺陷的回归判据） |
| **点虚拟 `●`** | 子弹 `0 → peak 2`（20 ms 采样 24 次取峰值；子弹撞砖即销毁，单次采样会漏） |
| 帧数推进 | `63 → 158`（`cc.director.getTotalFrames()`） |
| `■ 停止` | `iframes: 0`，回到 `["参数","资源"]` |
| 全程 | `Runtime.exceptionThrown` + `Network.loadingFailed` = **0** |

截图（`.qa-artifacts/`，`sha256  size  name`；键位修复**之后**重拍）：

```
1adb7c88eebc1307ad1b0ac47f73cb19dd144f1a8a583c1b2726be81dcd7dea6   82371 B  1576x908  live-preview-01-panel.png
07cbbf4ab3283182b6338789b296fe11ff1f96e1ad5cfa861ffebc1aa41a1855   76708 B  1576x908  live-preview-03-shell.png
fe66f70c0aead8f1e3501796f85ecfaea450784d2ea9a7d6ee45066376034e5b   46738 B  1576x874  live-preview-04-key-held.png
9df49e31a77d5525996f7416f399df18b8c8c687159280b7fc0c0e6aba7b7b61   46843 B  1576x874  live-preview-05-after-release.png
fd1f61723b692108d65ac2a2433e27e68a8a4d564ed1d9a56cb1f8e19675214b   37527 B   840x1040 live-preview-06-qr.png
```

2026-11-27 t3 真机壳重拍（976×634，脚本自起临时服务器加载磁盘新壳生成，未占用 3080/7456/7457/9333/9350/9222）：

```
1d1a516fe0dc59dbd9959c5fdd5758ed0f2d3070102ff5793f74d42312e67f49   44738 B  976x634  device-shell-landscape.png
12c937e35fdc82c143f6005015dd907973e3d66278a6a3b3ea32e44fef4685b1   25726 B  976x634  device-shell-portrait.png
```

> 说明：上面两个 sha256 是 t3 当时那一次运行的快照。截图拍的是运行中的游戏帧，重跑脚本会重拍并覆盖这张图、hash 必然变化（例如 t5 复审重跑后为 `13e8e0d4…` / `3456d9dd…`）。它们不是运行时断言，hash 对不上不代表功能回归；几何/比例/摄像头/letterbox 的正确性由脚本里的断言保证。

目视核对：横屏 2.1667 修长壳 + 右侧纵药丸摄像头 + 游戏画面左右黑边；竖屏 0.4615 修长壳 +
顶部横药丸 + 同一横屏游戏画面上下黑边（不旋转、不拉伸）。截图脚本在
`verify-live-device.mjs` 浏览器层末尾，横竖各拍一张后复位为横屏。

真机链路（LAN）实测：`POST /__device/lan` → 200，端口每次随机（见过 `60912` / `55182` / `58690`，都 ≠ 7456），`qr` 载荷 19056–19384 字符；错口令 403 且不回显 token、不泄漏 cookie 名。

### 这一层不生效时，按这个顺序查

1. **iframe 里没有画面，但 `/` 直连是好的** → 说明产物没问题，问题在手机壳。
   先看 `GET /__device/state` 的 `ready` 与 `lastError`。
2. **`▶ 运行` 后一直是「构建中…」** → 看 `/build/status` 与 `/build/log`；
   构建失败会**先清空 `build/<platform>/` 再编译**，所以失败后 `index.html` 会消失，
   之后所有预览都是「nothing to preview」。重新点运行即可（这条是 Cocos CLI 的真实行为，不是插件 bug）。
3. **按 WASD 游戏里的摇杆不动** → 摇杆的感应区要覆盖画布左下方的锚点（横向 17%、纵向距顶 78%）；
   固定摇杆放在别处时，要么把感应区画大一点，要么直接用鼠标拖。在手机壳页控制台看 `updateStick` 是否向
   `frame.contentDocument.getElementById('GameCanvas')` 派发了 `mousedown` / `mousemove`。
   **纯键盘游戏按了没反应** → 焦点既不在壳也不在游戏帧里（比如在对话框），点一下画面或「刷新」再按。
4. **手机扫码 403** → 链接里的 `?k=` 被截断/改写过。重新 `POST /__device/lan` 拿新链接；
   旧链接在 `lan/stop` 后立即失效。
5. **手机能打开页面但没画面** → 手机和电脑不在同一网段，或防火墙挡了那个随机端口
   （不是 7456，是 `POST /__device/lan` 返回的 `port`）。

### 七、已知边界（先把做不到的说清楚）

**Goal-1「端到端 ≤20 秒」没有达成，实测 26.8–36.6 秒。** 设计文档 §3 的目标是「改 `assets/**` 后 ≤20 秒自动更新（含 12 s 构建）」，本机实测却是 26.8 s（早期）到 36.6 s（最近一轮，日志原文 `MEASUREMENT end-to-end rebuild — 36606 ms`）。拆开看：构建本身占 18–36 s（九成以上），插件能控制的 watcher 去抖 + SSE 推送只有 **0.65–0.67 s**。**20 s 预算来自早期对 Cocos 构建的估算，实际构建比估算慢**——瓶颈在 Cocos CLI 的脚本打包（`run build task Package scripts` 单项 12–18 s），不在插件链路。要再快只能改构建本身（更快的打包方式或真正的增量编译），不在本插件范围内。

**§10.6 因此拆成两段验收**：watcher 响应 ≤2 s 是**严格断言**（实测 653–672 ms，超时即 FAIL）；端到端重建时间只作 `MEASUREMENT` 记录，**不计 pass/fail、也不做 warning**。理由同上——构建耗时不是插件可控变量，若把 20 s 硬判成断言，验收链会周期性假红，反而掩盖真问题。这个取舍原本只写在 `scripts/verify-live-preview.mjs:45-56` 的注释里，这里明确写出来，避免读者从验证表里的秒数误以为目标已达成。

**七条非目标（设计 §4，明确不做，不是遗漏）**：

1. **不做真 HMR**（模块级热替换）。引擎虽有开发态 loader 和 `q-bundled://` 细粒度模块表，但要自写 dev server 伺服该协议 + HMR 客户端，等于重写 IDE 的预览层；官方明写 `Preview sessions belong to the IDE package`。代价是每次改动都要整包重建。
2. **不做场景可视化编辑器**（拖节点、连线、属性面板）。场景变更走已有的 `cocos_scene_*` 工具和 105 个 MCP 工具，用对话或工具调用完成。
3. **不做场景编辑器状态的热重载**。改场景后必须重建，走同一条自动重建链路。
4. **不做公网隧道**，只做局域网。真机链路绑一个具体 LAN IPv4 + 128 hex 随机口令，不穿透 NAT。
5. **不做多设备同时投屏 / 遥控**。一次只服务一台手机。
6. **不做手机壳的额外拟真外观**（刘海、状态栏、品牌 logo）——只有窄银边金属边框（`44px` 外圆角 /
   `5px` 边宽，银灰渐变模拟参考图的机身）、药丸摄像头，
   以及**固定的真机宽高比**（与游戏设计分辨率无关）。letterbox 黑边属于游戏设置
  （游戏画面按自身比例居中），不是插件要消除的缺陷。
7. **不自动改项目代码来适配触摸**。触摸 polyfill 让桌面鼠标和手机触摸被 Cocos 识别，但游戏若只读键盘、不读触摸，触摸仍不会生效——那是游戏本身的事，插件不改游戏源码。

## 挂载到 DSH（开发期）

### 前置：`dsh plugin` 需要 PATH 上有 pnpm

`dsh plugin` 是 pnpm 的薄封装（`spawnSync("pnpm", ...)`）。本机系统 PATH 上没有 pnpm，
所以直接跑会得到：

```
'pnpm' is not recognized as an internal or external command
dsh: pnpm failed in profile directory ...
```

DSH 自带了一份 pnpm，但没有导出到 PATH。两种解法，任选：

**A. 用 DSH 自带 pnpm 造一个 shim**（不改全局环境，推荐开发期用）

```bash
mkdir -p /c/Users/$USER/AppData/Local/Temp/dshpnpm
cat > /c/Users/$USER/AppData/Local/Temp/dshpnpm/pnpm.cmd <<'EOF'
@echo off
"D:/B01_software/DSH/resources/runtime/primary-runtime/dependencies/node/bin/node.exe" "D:/B01_software/DSH/resources/runtime/primary-runtime/dependencies/pnpm/bin/pnpm.cjs" %*
EOF
export PATH="/c/Users/$USER/AppData/Local/Temp/dshpnpm:$PATH"
pnpm --version   # 11.28.5
```

**B. 全局装 pnpm**：`npm i -g pnpm`。注意版本要与 DSH 自带的一致或兼容（11.x）。

### 安装到 profile

从 npm（`latest` 是 0.4.0，含 16 个工具。**0.1.0 起工具默认关闭**：装好后在「Cocos 工作台」里按工作区开启，见「工作区级开关」；本地开发请用下面的 `file:` 装法）：

```bash
dsh plugin --profile web add dsh-cocos-workbench
```

或从本地目录（开发期）：

```bash
dsh plugin --profile web add "file:E:/A08_AIGC/game/OpenCocos/dsh-cocos-workbench"
```

`dsh plugin add` 除了装依赖，还会**自动协调** profile 的 `dsh.profile.bundles`：
只要装上的包声明了 `dsh.bundle`，它就会被追加进 bundles 列表。实测结果：

```jsonc
// ~/.dsh/profiles/web/package.json
{
  "dependencies": { "dsh-cocos-workbench": "file:E:/A08_AIGC/game/OpenCocos/dsh-cocos-workbench" },
  "dsh": { "profile": { "bundles": [ "@deepseek-ai/dsh-base", "...", "dsh-cocos-workbench" ] } }
}
```

**entry 行不用手写**——插件的 `dsh.bundle.patch` 已经带着 `insert` 行了，`bundles` 里
有它就会挂上。（反过来说：**不要**把插件 `cordis.patch.yml` 里的 `insert` 块抄进 profile 的
`cordis.patch.yml`，那会重复 entry id。）

但**路径**必须告诉插件：profile 布局下探测链找不到 checkout。下一节给四条出路，最省事的是
让 agent 调 `cocos_configure_env`（它自己写 profile 的 `cordis.patch.yml`），或者把 checkout
放进固定安装根。

### 装进 profile 后：让插件找到那两个 checkout

**装完必须解决这一步**，否则 `cocos_doctor` 会报 `cocos-cli: NOT FOUND`，`cocos_create` /
`cocos_build` 直接以 `the Cocos toolchain could not be resolved` 失败。

原因是探测链里唯一「从插件自身位置推导」的候选（插件同级 `cocos-cli-main`）。开发期布局是
`<workspace>/dsh-cocos-workbench` 与 `<workspace>/cocos-cli-main` 并列，向上 1 级就命中；
装进 profile 之后插件落在 `<profile>/node_modules/dsh-cocos-workbench`，父目录是
`<profile>/node_modules/`，那里不会有 checkout——**这条链必然落空**，而它后面只剩
固定安装根与用户级约定两级。

四条出路，按推荐顺序：

1. **让 agent 装**——在面板上说一句，或者直接让 agent 调 `cocos_find_env` + `cocos_configure_env`
   （见下面「让 agent 接管」一节）。两个文件一起写，同一次调用里返回新结果，不用重启 DSH；
2. **放进固定安装根**——把 checkout 放到 `<DRIVE>:/DSH-Data/cocos/cocos-cli-main` 与
   `<DRIVE>:/DSH-Data/cocos/engine-src`（首选 `D:`；`D:` 的盘根不存在时自动改用第一个盘根
   存在的盘，也可用 `DSH_DATA_ROOT` 指定）。机器级约定，一条配置都不用写，重装插件也不丢；
3. **写 ①/③/④ 级**——`cliPath` / `enginePath`（或同名环境变量），或者让工具写进 profile，
   见下一小节；
4. **靠用户级约定**——只在 checkout 恰好在 `<home>/cocos-cli` 时成立。

#### 写到哪个文件

profile 的**用户 patch 层** `<DSH_HOME>/profiles/<profile>/cordis.patch.yml`——
不是插件自己的 `cordis.patch.yml`，也不是 `package.json`：

```bash
# 定位它（Windows 下 $DSH_HOME 一般是 C:/Users/<你>/.dsh）
echo "$DSH_HOME/profiles/web/cordis.patch.yml"
# 或者反查当前合成结果里的 cocos4 这一行
dsh --profile web --dump-config | grep -n -A4 'id: cocos4'
```

在文件末尾追加（`id` 必须与插件 bundle patch 里的 row id 一致，都是 `cocos4`；写成别的 id
会**新增**一个 entry，而不是给这一个补 config）：

```yaml
- id: cocos4
  name: dsh-cocos-workbench
  config:
    enabled: true
    cliPath: E:/A08_AIGC/game/OpenCocos/cocos-cli-main
    enginePath: E:/A08_AIGC/game/OpenCocos/engine-src
```

上面两行是**本机示例路径**，换成你自己的工作区。用正斜杠；路径含空格时按 YAML 规则加引号
（`cliPath: "C:/Program Files/cocos-cli"`）。

#### 让 agent 接管：`cocos_find_env` → `cocos_configure_env`

不用手写 YAML。告诉 agent「cocos-cli 在 E:/work/games/cocos-cli-main，引擎在
E:/work/games/engine-src」，它按两步做完：

1. **`cocos_find_env`**——只校验你给的路径，**不遍历、不扫描**。每个候选先当 checkout 自身测
   （`matchedBy: "candidate"`），再当安装根测它下面的 `cocos-cli-main/` 与 `engine-src/`
   （`matchedBy: "candidate-child"`）。命中的进 `found`，没命中的进 `rejected` 并带上原因
   （`dist/cli.js not found` / `package.json not found` / `directory not found`），一次就能看清
   是路径指错还是没构建。传父目录（比如 `E:/work/games`）也行，它自己往下看那两级。
2. **`cocos_configure_env`**——先校验再落盘，**一次调用写两个文件**：
   - `<profile>/cordis.patch.yml` 里 `cocos4` 那行的 `config:` 段（持久答案，重装插件后还在）；
   - `<profile>/cocos-env.local.json`（本轮热生效的镜像，带 `shadow` 指纹）。
   写完立刻 `clearEnvironmentCache()` + 重新 `resolveEnvironment()`，**同一次调用**就返回新状态
   （`env.cli.path` / `env.engine.path` / `requiredFilesPass` / `warnings`），不用重启 DSH、
   也不用再调一次 `cocos_doctor`。某个值传 `null` 表示清除它；`dryRun: true` 只校验不写盘。

```json
{ "cliPath": "E:/work/games/cocos-cli-main", "enginePath": "E:/work/games/engine-src" }
```

返回里几个字段值得看：`validated.cli/engine`（校验结果与拒绝原因）、`written.localFile` /
`written.patchFile`（`yes` / `no` / `failed` / `skipped`）、`written.backups`（改之前的备份路径）、
`shadowedBy`（patch 写不进去时点名那个文件，此时只有本地覆盖在生效）、`cache`（`hit` / `miss`）。

**patch 写不进去也不等于失败。** 文件只读、行格式没法按行编辑、或者根本找不到 `cocos4` 那一行时，
工具只写本地覆盖，`written.patchFile: "failed"`、`shadowedBy` 给出原因，但 `env` 里已经是新路径
（下一次解析仍走本地覆盖）。代价是：等有人手改那一行 patch 时，本地覆盖会立刻作废——
所以能修 patch 就修一下。

#### 或者放进固定安装根

把 checkout 放到 `<DRIVE>:/DSH-Data/cocos/cocos-cli-main` 与 `<DRIVE>:/DSH-Data/cocos/engine-src`
（首选 `D:`，`D:` 的盘根不存在就用第一个盘根存在的盘，`DSH_DATA_ROOT` 可改），两个工具都不用调：
固定安装根是探测链的第 ⑥ 级，插件重装、profile 重建都不影响它。细节见上面「固定安装根」一节。

#### 手改 patch 的注意事项

**patch 是整块替换 `config`，不做深合并。** 同一个 `id` 出现两次时，后一层会**替换**掉前一层的
整个 `config`，不是把键合起来。所以 `cliPath` 必须和 `enabled` 写在**同一个** `- id: cocos4` 块里；
另起一个同 id 的块会把前面的设置清掉。

**手改 patch 会让本地覆盖作废。** 本地覆盖记着写入那一刻 patch 行的值（`shadow`），下次解析先比：
一致才用它，不一致说明是你手改的，于是删掉镜像、以 patch 为准，并在 `warnings` 里说明
（`... was superseded by an edit to ...`）。想让它彻底忘掉一个旧答案，改 patch 行就够——
不需要去删 `cocos-env.local.json`，它会自己消失。

| 想做的事 | 做法 |
| --- | --- |
| 只是重探一次 | `cocos_doctor` 传 `refresh: true`（丢掉进程内快照） |
| 换路径 | 调 `cocos_configure_env`（两个文件一起改）；或手改 patch 行（镜像作废，下次以 patch 为准） |
| 彻底清空 | 调 `cocos_configure_env` 传 `cliPath: null` / `enginePath: null` |

#### 两个路径各指什么

| 字段 | 指向 | 接受条件（探测层真正检查的） |
| --- | --- | --- |
| `cliPath` | cocos-cli 的 **checkout 根目录** | `<root>/dist/cli.js` 是文件。写成 `<root>/dist/cli.js` 也会被归一化回根目录 |
| `enginePath` | Engine SDK 的 **根目录** | 目录 + `package.json.version` 是字符串。要能构建还需要 `bin/.declarations/cc.d.ts` 等必需文件（`cocos_doctor` 的 `required files` 行会逐项报） |

#### 改完怎么生效

`cordis.patch.yml` 在 HMR 的监听范围内（见「生效时机」一节），保存后插件会被重新合成，
**不需要重启 DSH**。用 `cocos_doctor` 复验：`cocos-cli:` 与 `engine:` 两行应显示真实路径与版本
（`engine:` 括号里会标出来源：`config` 是这一级、`local-override` 是本地覆盖、`fixed-root` 是固定安装根）。

#### 替代方案：环境变量

不想写 patch 文件就用同名环境变量（优先级在 ①工具参数/插件配置之后、③本地覆盖与后续所有推导之前）：

| 变量 | 等价于 | 备注 |
| --- | --- | --- |
| `COCOS_CLI_PATH` | `cliPath` | 也接受 `<root>/dist/cli.js`；历史别名 `COCOS_CLI_HOME` |
| `COCOS_ENGINE_PATH` | `enginePath` | — |
| `DSH_DATA_ROOT` | 固定安装根的父目录 | 三种写法都认：`<base>/DSH-Data/cocos`、`<base>/cocos`、直接含 `cocos-cli-main` 的 `<base>`；都没有就按 `<base>/DSH-Data/cocos` 报（仍然报路径，只是 `exists: false`） |

注意环境变量读的是**宿主进程自己的环境**：DSH 已经在跑之后再 `export`（或在系统设置里改）
它看不到，必须重启宿主。patch 文件是热生效的，所以日常更推荐 patch。

热生效意味着**改配置要连删除一起想**：patch 里删掉 `cliPath` / `enginePath` 后保存，插件重新
apply 时这两个键就真的没了（整体替换，不是与上次合并），解析会立刻退回固定安装根或约定位置。
同时本地覆盖也会作废——它记的 `shadow` 与新的 patch 行对不上，下一次解析会删掉它并以 patch 为准。
反之，若把整个 `- id: cocos4` 块删掉，插件本身就不再加载，那时讨论的是另一件事。

#### 安装后必须检查 `node_modules/.ignored`

profile 里常有一些**声明了 `dsh.bundle` 但不在 `dependencies` 里**的包（本机 9 个：
`dsh-mnemon-strategy-*` 4 个、`dsh-muv-*` 2 个、`dsh-vscode-*` 2 个、`dsh-webview-clipboard`）。
它们是被别的途径塞进 `node_modules` 的，pnpm 不认识。任何一次 `dsh plugin add` / `remove`
都会触发 pnpm 的 reconcile，把这些包**搬进 `node_modules/.ignored/`**：

```
[WARN] Moving dsh-vscode-open-external to "node_modules\\.ignored\\dsh-vscode-open-external".
       It is not in the dependency tree and pnpm has no record of installing it.
```

危险点：`dsh.profile.bundles` **不会**同步摘掉它们（`reconcilePlugins` 只增删它自己装的包），
于是下次启动会因为「bundles 里有、`node_modules` 里没有」而加载失败。

每次 `dsh plugin add` / `remove` 之后都跑一遍：

```bash
cd "$DSH_HOME/profiles/web"
ls node_modules/.ignored 2>/dev/null        # 有内容就必须搬回去
for p in node_modules/.ignored/*; do
  [ -e "$p" ] || continue
  mv "$p" "node_modules/$(basename "$p")"
done
rmdir node_modules/.ignored 2>/dev/null || true
```

实测（本次安装）：被搬走 3 个（`dsh-vscode-file-links`、`dsh-vscode-open-external`、
`dsh-webview-clipboard`），逐个 `mv` 回去后包清单 = 171（基线 170 + `dsh-cocos-workbench`），
`bundles` 的 36 项全部能找到实体目录，`.ignored` 清空。

### 生效时机：热挂载，还是必须重启

结论先说：**`dsh plugin add` 之后通常不用重启**——DSH 的 HMR 服务会自己把新 bundle 合成进
正在跑的插件树；但**改了插件源码就必须重装**（`file:` 装的是快照，见下一节），
必要时再重启。

依据在 asar 内的 `@deepseek-ai/dsh-hmr`（`[Service.init]` 里）：

```js
const manifestPath = join(profile.dir, 'package.json')
const patchFiles = [profile.patchPath, join(profile.home, PROFILE_PATCH_FILENAME)]
let lastBundles = JSON.stringify(profile.startedBundles)
const refresh = async (manifestOnly) => {
  const bundles = JSON.stringify(readProfileManifest('dsh', profile.dir).dsh?.profile?.bundles ?? [])
  if (manifestOnly && bundles === lastBundles) return   // bundles 没变就什么都不做
  ...
  const { warnings, pending, restartReason } = await this.reconcileProfile()
}
for (const filename of patchFiles) await this.watchConfig(filename, () => refresh(false))
await this.watchConfig(manifestPath, () => refresh(true))   // ← profile 的 package.json 也在监听
```

也就是说：**profile 的 `package.json`（bundles 列表）和两个 `cordis.patch.yml` 都在监听范围内**。
`dsh plugin add` 会把 `dsh-cocos-workbench` 追加进 `dsh.profile.bundles`，bundles 一变就触发
`hmr.reconcileProfile()`：重算清单 → 停掉受影响的 entry → 用新文件重新 `import` 并激活。

实测（2026-11-17 23:54 安装）：**没有重启任何进程**，同一个 PID 34224 的宿主进程里
`cocos_ping` 立刻返回 `dsh-cocos-workbench 0.1.0 loaded (node v24.21.0, pid 34224)`，
`cordis_inspect_query` 的工具表里已列出 14 个 `cocos_*`。

反过来，这几种情况**必须重启**：

| 情况 | 为什么 |
|---|---|
| 改了插件源码（`src/` → `lib/`） | web profile 的 hmr 配置是 `root: []`，不监听模块文件；`reconcileProfile()` 只在 manifest / patch 变化时才跑 |
| 启动日志出现 `restart required: module-comparison` 或 `package-moved` | hmr 判定模块替换不安全 |
| 启动日志出现 `changed modules keep running their previous code until a restart` | 有 `pending` 模块（`host-module` / `unmanaged-plugin` / `module-comparison`） |
| `id: hmr` 这一行带 `disabled:`（`dsh --profile web --dump-config` 可看） | 没有 HMR 服务就没人调 `reconcileProfile()` |
| 手改了 `dependencies` 但没跑 `pnpm install` | 包不在 `node_modules` 里，热挂载也无从加载 |

改完源码的标准流程（`file:` 安装）：

```bash
npm run build                                              # 1) 重新编译 lib/
dsh plugin --profile web remove dsh-cocos-workbench                 # 2) 重取快照
#    抢救 .ignored（见上一节），再 add
dsh plugin --profile web add "file:E:/A08_AIGC/game/OpenCocos/dsh-cocos-workbench"
```

重装本身会触发 bundles 变化 → 热挂载，所以**通常不必重启**。
只有上表里的那几种情况（尤其日志出现 `restart required` / `keep running their previous code`）
才需要重启 DSH。

#### `file:` 与 `link:` 的差别（实测）

两种协议都会自动把插件写进 profile 的 `dsh.profile.bundles`，也都不需要手改
`cordis.patch.yml`。区别在于 profile 的 `node_modules/dsh-cocos-workbench` 到底是什么：

| | `file:` | `link:` |
|---|---|---|
| `node_modules/dsh-cocos-workbench` | **`add` 那一刻的快照**（同盘可能硬链接、跨盘是复制，见下节） | 真 symlink（`isSymbolicLink() === true`） |
| 之后源目录再变 | pnpm 不再跟踪 | 实时可见 |
| 改**已有**文件后 `tsc` 重建 | 同盘硬链接会同步；**跨盘副本不同步** | 同步 |
| **新增**文件（如新的 `lib/foo.js`） | **不同步** | 实时可见 |
| peer 依赖解析 | 正常 | pnpm 警告不从目标 `node_modules` 解析 peer |

所以用 `file:` 时，最稳的做法是**改了源码就重装**（见下一节）。开发期想彻底免掉这一步就用 `link:`：

```bash
dsh plugin --profile web add "link:E:/A08_AIGC/game/OpenCocos/dsh-cocos-workbench"
```

### 重新安装（`file:` 装的是快照）

#### 快照，不是活链接

`dsh plugin add "file:<path>"` 把包**复制**进 profile 的 `node_modules/`——准确地说是
「`add` 那一刻的快照」。之后 pnpm 不再看源目录，两边是两套文件。

同一个包里 pnpm 到底用硬链接还是真复制，**由 pnpm 自己判定，两次安装可能不同**。本机两种都见过：

| 时刻 | `lib/index.js` 源 / 副本 | 结论 |
| --- | --- | --- |
| 2026-11-17 23:54 首次 `add` | inode `281474977563590` / `281474977563590`（相同）、`nlink=2` | 硬链接，同盘时源改动会跟着变 |
| 2026-11-18 02:40 `remove` + `add` 之后 | inode `6473924465197339` / `6755399443228925`（不同）、`nlink=1`、`dev` 也不同（`109819808` vs `3808150862`） | 独立副本，源怎么改都不变 |

另外，`tsc` 重建时**就地覆写**同一个 inode（实测 `lib/a.js` 重建前后 inode 与 birthtime 都不变），
所以同盘硬链接确实会跟着更新；但**新增文件**永远不在快照里。

**不要依赖第一种情况。** 可靠的心智模型只有一句：
**装进 profile 的是一份快照，源目录改了就得重装。**

#### 什么时候必须重装

| 改了什么 | 要做什么 |
| --- | --- |
| `src/*.ts`（哪怕只改已有文件） | `npm run build` → **重装** |
| 新增 `src/**/*.ts`（`tsc` 会产出新的 `lib/*.js`） | `npm run build` → **重装**（快照里没有这个条目，等多久都不会出现） |
| `package.json`（版本、依赖、`dsh.bundle.patch`） | **重装**（profile 的 `dependencies` 记的是 `file:` 路径，不会自动跟随） |
| 插件自己的 `cordis.patch.yml` | **重装**（它是快照里的一个文件） |
| 只改 README / 注释 | 不用管 |

重装的标准命令（先 `remove` 再 `add`）：

```bash
export PATH="/c/Users/Deaf/AppData/Local/Temp/dshpnpm:$PATH"   # 见「前置」
dsh plugin --profile web remove dsh-cocos-workbench
dsh plugin --profile web add "file:E:/A08_AIGC/game/OpenCocos/dsh-cocos-workbench"
```

`remove` 之后必须再 `add` 一次：依赖已存在时 `pnpm add` 只打印 `Already up to date`
并跳过重新取快照（加 `--force` 也一样，实测无效），只有先 `remove` 才会真的重新复制。

**不要**改成 `rm -rf "$DSH_HOME/profiles/web/node_modules/dsh-cocos-workbench"` 再 `add`：

- `node_modules` 下的删除常被沙箱/审批策略判为敏感操作，直接被拦；
- 即使删成功，profile 的 `package.json` 与 `pnpm-lock.yaml` 还记着这个依赖，
  而 pnpm 的记账里没有「被手工删过」这件事，后续 `remove` 可能报
  `ERR_PNPM_CANNOT_REMOVE_MISSING_DEP`。

`remove` / `add` 之后**必须**再跑一遍
「安装后必须检查 `node_modules/.ignored`」那段抢救脚本——
每一次 pnpm reconcile 都会重新搬走那几个 untracked bundle。

#### 重装之后，还要确认宿主真的把 entry 拉起来了

`remove` + `add` 只改 `node_modules` 和 profile 的 `package.json`。**宿主是在自己启动时建立
entry 集的**，如果它没有重新对账，就会出现「配置里明明有 `- id: cocos4`、`--dump-config` 也认得，
但 16 个工具和工作台里的开关全都不存在」的状态。本机实测过一次（当时开关还是 `/cocos` 命令）：
宿主 09:16 启动、插件 10:28 重装，此后 `/cocos` 一直被当成普通聊天，直到手工逼它重新对账（见下）。

**判定方法**：

```
cordis_inspect_query  platform=host  provider=Config  method=listConfigs
input: { "name": "dsh-cocos-workbench" }
```

| 返回 | 含义 |
| --- | --- |
| `{ entries: [], total: 0 }` | **entry 不在运行时 Loader 里**——插件根本没加载，工具与命令都不会有 |
| `total: 1`（`status` 可能是 `"absent"`） | entry 在 Loader 里，正常。`absent` 只表示「没有可投影的 Config schema」，与加载无关——`windows-mcp-plugin` 也是 `absent` 而工具照常可用 |

**恢复方法**（按顺序试）：

1. **touch profile 的 `cordis.patch.yml`**：追加一个换行再立刻撤回，净字节不变、只更新 mtime。
   宿主 watcher 会重新对账，数秒后 `total` 从 0 变 1。
   ```bash
   cd "$DSH_HOME/profiles/web" && echo >> cordis.patch.yml && truncate -s -1 cordis.patch.yml
   ```
2. 仍不行就**重启 DSH**——这是唯一能保证 entry 集重建的动作。

改动 `cordis.patch.yml` 里的 `config`（例如 `hidden`）走的是另一条路径：那是 patch 层内容变化，
宿主会立即重建该 entry、**不需要重启**（实测 `hidden: true → false → true` 三次切换，
宿主 pid 全程不变）。

#### 验证重装真的换了新代码

不要看 `pid`（热挂载前后 pid 不变）。比 `lib/` 的逐文件 hash，或看 `cocos_ping` 自报的版本：

```bash
node -e "const fs=require('fs'),p=require('path'),c=require('crypto');
const w=(d,b='')=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.isDirectory()?w(p.join(d,e.name),b?b+'/'+e.name:e.name):[b?b+'/'+e.name:e.name]);
const h=x=>c.createHash('sha256').update(fs.readFileSync(x)).digest('hex');
const s='E:/A08_AIGC/game/OpenCocos/dsh-cocos-workbench/lib', t='C:/Users/Deaf/.dsh/profiles/web/node_modules/dsh-cocos-workbench/lib';
const a=w(s).sort(), b=w(t).sort();
console.log('src',a.length,'dst',b.length,
  'only-src',a.filter(x=>!b.includes(x)).length,
  'only-dst',b.filter(x=>!a.includes(x)).length,
  'diff',a.filter(x=>b.includes(x)&&h(s+'/'+x)!==h(t+'/'+x)).length);"
```

三个差异计数都是 `0` 才算同步完成（本机 168 个文件，实测全 0）。

### 验证挂上了

让 agent 调一次 `cocos_ping`，或直接看工具表里有没有它：

```
cocos_ping → dsh-cocos-workbench 0.1.0 loaded (node v24.21.0, pid 34224)
```

`pid` 是**宿主进程**的 pid（插件跑在宿主里），它回答的是「插件在哪一个进程里活着」，
**不能**用来判断有没有重启过——热挂载前后 pid 是同一个。

要判断跑的是不是最新代码，看 `version`（来自插件自己的 `package.json`），
或者直接 `cocos_doctor` 看探测结果对不对。

也可以不开 GUI，直接检查配置合成：

```bash
dsh --profile web --dump-config | grep -A3 cocos4
# - id: cocos4
#   name: dsh-cocos-workbench
#   config:
#     enabled: true
```

#### 本次安装的冒烟记录（2026-11-17 / 2026-11-18）

装进 web profile 后**未重启宿主进程**（PID 34224，启动于 15:20:19，安装发生在 23:54），
当场做了五项检查：

| 检查 | 命令 / 方式 | 结果 |
|---|---|---|
| 插件活着 | `cocos_ping` | `dsh-cocos-workbench 0.1.0 loaded (node v24.21.0, pid 34224)` |
| 环境探测可用 | `cocos_doctor {project: ".../HelloCocos"}` | `Environment OK.` + node v24.21.0 (ABI 137) / cocos-cli 0.2.0-beta.2 / engine 4.0.0-beta.2 / required files PASS / toolchain complete |
| 工具进了模型可见的工具表 | `cordis_inspect_query` → `host/Tool.listTools` | 158 个工具里含全部 **14 个 `cocos_*`**，description 与源码一致 |
| 系统提示段也热挂上了 | 同一会话的系统提示里直接读 | 出现 `## Cocos Creator 4 (dsh-cocos-workbench)` 段（28 行），`Project:` 与 `Engine:` 已填上真实路径与 `v4.0.0-beta.2` |
| 配置层没被污染 | `diff cordis.patch.yml.before cordis.patch.yml` | 逐字节相同（3557 行） |

16 个工具（顺序与工具表一致）：`cocos_ping`、`cocos_doctor`、`cocos_find_env`、
`cocos_configure_env`、`cocos_create`、`cocos_scene_create`、`cocos_scene_node`、
`cocos_scene_batch`、`cocos_scene_query`、`cocos_build`、`cocos_preview`、`cocos_mcp_status`、`cocos_mcp_list`、
`cocos_mcp_call`、`cocos_fetch`、`cocos_game`。
### 临时挂载（不改 profile）

不想动 profile 的话，可以用 overlay patch 直接 boot：

```bash
dsh --profile web --patch ./cocos4-overlay.yml
```

```yaml
# cocos4-overlay.yml
- insert:
    - id: cocos4
      name: 'dsh-cocos-workbench'
```

插件包仍要能被解析到（`$DSH_HOME/profiles/node_modules` 或 profile 的 `node_modules`）。

### 卸载与回滚

```bash
dsh plugin --profile web remove dsh-cocos-workbench
```

`reconcilePlugins` 会同时把它从 `dsh.profile.bundles` 里摘掉，`hmr` 会把对应 entry 停掉
（同样不需要重启）。**但 `remove` 也会触发 pnpm reconcile，务必再跑一遍
「安装后必须检查 `node_modules/.ignored`」那段抢救脚本**，否则被搬走的 untracked bundle
会让下次启动失败。

彻底回到安装前的状态：

```bash
cd "$DSH_HOME/profiles/web"
dsh plugin remove dsh-cocos-workbench
# 1) 抢救被 pnpm 搬走的包
for p in node_modules/.ignored/*; do [ -e "$p" ] && mv "$p" "node_modules/$(basename "$p")"; done
rmdir node_modules/.ignored 2>/dev/null || true
# 2) 确认依赖与 bundles 里都没有残留
grep -n "dsh-cocos-workbench" package.json pnpm-lock.yaml   # 应该没有任何输出
# 3) 确认 patch 层没被污染（安装不会写它）
diff -u "$BASELINE/cordis.patch.yml.before" cordis.patch.yml   # 应该没有差异
```

本机做这次安装时留了基线备份在 `C:/Users/Deaf/AppData/Local/Temp/t10-baseline/`：
`package.json.before`（25 deps / 35 bundles）、`cordis.patch.yml.before`（3557 行）、
`node_modules.before.txt`、`packages.before.txt`（170 个包），可以逐项对比。

安装侧的可核对项（本次实测值）：

| 项 | 安装后 |
|---|---|
| `dependencies.dsh-cocos-workbench` | `file:E:/A08_AIGC/game/OpenCocos/dsh-cocos-workbench` |
| `dsh.profile.bundles` | 35 → 36 项，只新增 `dsh-cocos-workbench` |
| `node_modules/dsh-cocos-workbench` | 硬链接副本（`isSymbolicLink() === false`） |
| `node_modules` 包数 | 170 → 171 |
| `cordis.patch.yml` | 逐字节未变（3557 行） |
| `dsh --profile web --dump-config` | `- id: cocos4` / `name: dsh-cocos-workbench` / `config: enabled: true` |

## 设计约定（后续任务必须遵守）

- **`inject` 只列真正用到的服务。** 现在是 `['tools', 'systemPrompt']`。`tools` 由
  `@deepseek-ai/dsh-tools` 提供，它自己也 `inject: ['systemPrompt']`；但插件**直接**调用
  `ctx.systemPrompt.section()`，所以 `systemPrompt` 必须自己声明——靠别人先把它拉起来是
  隐式依赖，`dsh-tools` 换实现就会静默失效。
- **row id 是稳定身份。** `cordis.patch.yml` 里 `id: cocos4` 是这行在配置树里的身份，
  后续层（用户 profile patch、`$DSH_HOME/cordis.patch.yml`、`--patch`）按 id 覆盖，
  而且是**整个 `config` 替换，不做深合并**。
- **`name` 必须三处一致**：npm 包名、`cordis.patch.yml` 的 `name`、`src/index.ts` 导出的 `name`。
- **工具注册返回 disposer。** `ctx.tools.register()` 返回的 disposer 由 Cordis 绑到插件的
  fiber 上，禁用或重载插件时工具自动注销——不需要手写清理。
- **不要静态 `import` `@deepseek-ai/dsh-app-boot`。** 它不是插件依赖，装上它等于把整个
  Harness 拖进依赖树。验证脚本里用动态 `import()` 从 DSH 安装目录按绝对路径加载。
- **Node 版本**：构建与运行都建议用 DSH 自带的 Node（`resources/runtime/primary-runtime/dependencies/node`），
  系统 Node 版本不同会撞 `NODE_MODULE_VERSION` 不匹配（原生模块 ABI）。插件运行期由
  `src/env/node.ts` 强制选内置 Node，`cocos_doctor` 会把实测 ABI 与期望 ABI 都打印出来。

### 系统提示层（`src/prompt.ts`）的约定

- **提示是「纪律」，不是「目录」。** 系统提示只写跨工具的顺序与陷阱，绝不枚举 MCP 工具名：
  常驻上下文的每一个 token 都要为每一轮付费，而 105 个工具的 schema 是 ~496 KB。
  用 `cocos_mcp_list` 按需发现。
- **行数是硬约束。** `MAX_PROMPT_LINES = 30`，`verify:prompt` 与 `verify:dsh` 都断言。
  10 条失败模式每条压成一行，就是为了让形状不随文案变长而漂移。
- **`text` 用 provider，不用字符串。** 提示要在第一次 `cocos_doctor` 之后自动带上引擎版本
  与路径；写成常量字符串就只能等插件重装。provider 读的是 `peekEnvironment()` 缓存快照，
  **不会**因为装配提示而触发一次探测。
- **`inject` 必须显式含 `systemPrompt`。** `dsh-tools` 自己也 `inject: ['systemPrompt']`，
  但那是它的依赖；插件直接调 `ctx.systemPrompt.section()`，靠别人的 inject 把它拉起来是
  隐式依赖，换个 tools 实现就静默失效。
- **失败模式只定义一次。** `FAILURE_PLAYBOOK` 同时喂系统提示、`failureHint()`（工具失败时
  追加修复命令）与 `explainFailure()`（测试与将来的诊断工具）。三处各写一份必然漂移。
- **不确定就不猜。** `path-encoding` 故意没有 `matches`：`ENOENT` 无法与「文件真的不存在」
  区分，硬套会把用户引向错误的修复。`failureHint()` 对未匹配的错误返回空串。

### 工作区级开关（`src/gating/`）的约定

- **先全量注册，再 restrict 遮挡。** 绝不在隐藏态跳过 `ctx.tools.register()`——那样就退化成
  「换个 profile」，工具无法在工作区内恢复，且全局视图也不对。
- **不用 `guard()` 代替 `restrict()`。** `guard` 是**执行期**拒绝：工具仍在 schema 里，
  模型照样为它付上下文，也照样会去调。要省上下文只能用 `restrict`。
- **restrict 只能加在 `agent.ctx` 上。** 插件自己的 `ctx` 是全局的——在那里 `restrict`
  会把工具对所有会话一起遮掉。取法是 `agent.ctx.get('tools') ?? agent.ctx.tools`，
  且必须确认 `typeof restrict === 'function'`（宿主可能换了 tools 实现）。
- **`applying` 必须断递归。** `restrict()` 与它的 disposer 都会走 `ScopedLayers.effect`，
  **同步**发 `tools/change`；监听器若重入 `reapply()`，每层就会多叠一个 `restrict()`，
  除最外层外每层都丢掉 disposer——孤儿 deny mask 会永久留在那个 scope 上，
  表现为「关掉之后再也打不开」。
- **`agent/pre-step` 必须 `return next()`。** 它是 Cordis 的 **WATERFALL**，不把链交回去
  等于否决内置决策；返回 `undefined` 会让 loop 抛
  `Cannot read properties of undefined (reading 'kind')` 并杀掉每一个 turn。
- **每个 agent 各自一层 mask，子 agent 也不例外。** 子 scope 与父 scope 是**兄弟**
  （`bindScopeParent(agentKey, standing.key)`），父的 restriction 到不了子。
  决策由每个 agent 读自己会话头上的 `cwd` 得出（子 agent 的头上带着与父相同的 `cwd`），
  `decisionFor()` 只在子 agent 没有 `cwd` 时才沿 session lineage 去借父的。详见「scope 拓扑真相」。
- **可选服务走 `ctx.inject([...])` 子 fiber，不要写进插件级 `inject`。** `webServer` /
  `connection` 就是例子：写进 `export const inject` 后，没有它们的宿主会让整个插件永久
  pending，`apply` 根本不跑。子 fiber pending 则只影响工作台路由，16 个工具照常注册。
- **不传空数组、不传未注册名。** `restrict({})` 与 `restrict({ deny: [] })` 都会抛；
  未注册名同样抛。名字的单一真相来源是 `src/gating/names.ts`，9 个注册点都从那里导入，
  所以「注册名」与「遮挡名」不可能漂移。
- **开关是视图，不是第二套决策。** 面板经 `POST /tools` 只写 store
  （`gate.setWorkspaceEnabled()`），然后让 gate 对所有 agent 重算，所以「面板改的」
  和「`agent/pre-step` 修好的」最终落在同一个状态上。不要在路由里直接调 `restrict()`。
- **记录文件的位置先问宿主。** `DSH_PROFILE_DIR` 是宿主注入到 *shell 调用*里的，主进程的
  `process.env` 里不一定有；`ctx.get('profileContext').dir` 才是宿主自己的 profile 目录。
  `verify:dsh` 用两份互为对照的记录文件钉住了「先问宿主、再看环境变量」这个顺序。
- **解析不出工作区时回 409，不退回默认目录。** `POST /tools` 遇到没有 `sid`、未知 `sid`、
  会话头没有 `cwd`，一律 `tools.no-workspace`。退回 `workingDirectory.defaultDirectory`
  会让「给工作区 A 开」悄悄变成「给 dsh-web 进程目录开」——`/projects` 踩过这个坑
  （见 `activeSessionWorkspace`），开关路由不重蹈。
- **工作区键要折叠大小写。** 实测同一个工作区的会话头里盘符既有 `E:\` 也有 `e:\`；
  `workspaceKey()` 统一斜杠、去尾斜杠、小写，与 `routes.ts` 的 `samePath` 同一条规则。
- **回收走 `stopAll()`，不要走 `dispose()`。** `dispose()` 会把 `McpService` 标成已销毁
  （`#assertAlive()` 之后所有调用都抛 `the plugin was unloaded`），那等于把插件废掉；
  `stopAll()` 只丢进程、保留服务，下一次需要引擎的调用会按需重建 daemon。
  `reclaimEngines()`（`src/reclaim.ts`）就是 `stopAll()` 的包装。
- **收回调必须延迟求值。** 工作台路由在 `apply()` 里装在整个 daemon `ctx.effect`
  **之前**，注册路由时 `getMcpService()` 还不存在。`src/reclaim.ts` 只在被调用时
  才 `hasMcpService()` / `getMcpService()`，不要在注册路由那一刻抓服务引用。
- **判定回收成功要用 pid，不要用 state。** `McpService.statuses()` 里一个「创建过但从未
  拉起」的 daemon 也是 `idle`；`reclaimEngines()` 只在 `pid !== undefined && state !== 'idle'
  && state !== 'failed'` 时才算「杀了一个」，否则「没东西可杀」会被误报成「杀了 N 个」。

### 工具分层（t7）的约定

- **105 个 MCP 工具绝不逐个注册。** 服务端 `tools/list` 约 496 KB；全量注册等于把这份
  schema 常驻进模型上下文。只注册三个高频场景工具 + 目录 + 逃生舱，其余按需发现。
- **只有两层，没有第三层。** 设计文档 §8.3 的「MCP Resources 桥接」**未实现**：没有
  `resources/list` / `resources/read`，也没有把 `db://` 资源变成对话引用的通道。
  发现能力一律走 `tools/list`。要补先补 `src/daemon/client.ts` 的资源方法，
  并在 README 与系统提示里同时声明——不要只在代码里加一半。
- **第一层只放「模型每次都要用」的动词。** 建场景、改节点、读场景——这三件事几乎每个
  场景任务都会做。加新工具前先问：它能不能用 `cocos_mcp_call` 走通？能就别加。
- **包装工具负责抹平三件服务端的丑事**：`{options:{...}}` 包裹、`db://` URL 语义、
  `nodeType` 的 37 个枚举值。让模型看见扁平参数，是我们存在的理由。
- **本地校验先于网络。** 缺 `nodeType`、空 update、`dbURL` 不以 `db://` 开头，都在插件里
  直接返回失败，不花 20 秒去问引擎。校验消息要写成「怎么改」，不是「哪里错了」。
- **工具名 `cocos_mcp_list`、参数 `keyword`**（不是 `list_tools` / `filter`）——契约名，
  别改名。`cocos_mcp_call` 的参数是 `arguments`（不是 `args`），因为它要和 MCP 协议同名。
- **目录搜索必须给出下一步。** 不带 keyword 回分组计数、带 keyword 回名字+截断描述、
  零匹配时提示换更宽的词——模型据此自己往下走，不需要再猜。
- **失败也是数据。** 场景工具把 JSON-RPC 错误（含 zod issue 数组）转成 `ok:false` +
  `reason` 返回，而不是抛异常——模型读得到原文才能自我修正。

### 环境探测层（`src/env/`）的约定

后续任务（`cocos_build` / `cocos_preview` 之类）**只允许**通过
`src/env/resolver.ts` 的 `resolveEnvironment()` / `resolveLaunchFromEnvironment()` 拿
Node、CLI、引擎路径，不要自己再写一套候选表。`cocos_create` 就是这么做的
（`src/create/creator.ts` 第一步）。

- **Node 只有一种正确答案。** Cocos 的原生模块按内置 Node 24（ABI 137）编译，
  系统 Node 25（ABI 141）会 `NODE_MODULE_VERSION` 崩。所以探测层只返回内置 runtime，
  找不到就明确报错——**静默回退到 `process.execPath` 是最坏的失败方式**（它在构建期看着能跑，
  到引擎初始化才炸）。
- **ABI 基准必须实测。** 宿主跑插件的可能是任意 Node，所以 `expectedAbi` 来自对内置
  二进制执行 `-e "process.version|process.versions.modules"` 的结果，不是 `process.versions.modules`。
- **配置优先于探测，探测优先于推导。** 工具参数与 `config.nodePath` / `cliPath` / `enginePath`
  永远第一顺位，紧随其后的是同名环境变量（`COCOS_CLI_PATH` / `COCOS_CLI_HOME` /
  `COCOS_ENGINE_PATH`）；用户显式配错要报硬错（进 `errors`），探测到的候选不合格只算 warning。
- **候选链里不许出现写死的本机路径。** 这是设计文档 §5 anti-goal 2 的红线：
  每个候选要么由使用者显式指定（工具参数 / 插件配置 / 环境变量 / 本地覆盖 / 项目 settings），
  要么从固定安装根或插件自身位置推导（`<安装根>/cocos-cli-main`、同级 `cocos-cli-main`、
  `<cliRoot>/config.local.json`），要么来自平台约定（`<home>/cocos-cli`）。要固定到某台机器的
  某个工作区，调 `cocos_configure_env` 把它写进 profile（或直接放进固定安装根），不要改源码。
- **盘符是两层：选盘一次、找已有安装根一次，前者省不掉。** `src/env/install-root.ts` 的
  `pickInstallDrive()` 只判盘根在不在（`D:` 在就直接用，不在才按 `C`、`E`…`Z` 找第一个存在的），
  因为「`D:\` 不存在」和「`D:\DSH-Data\cocos` 不存在」在 `stat` 眼里是同一个 `ENOENT`——不探盘根就会
  给出一条谁也创建不出来的修复指令。`resolveInstallRoot()` 再试选出来的那个盘，没命中才按 `C`、`E`…`Z`
  试一遍 `<盘>:\DSH-Data\cocos`（跳过 `A:`/`B:` 软盘），命中即停；它**只在 CLI 与 Engine 都没解析出来时**
  被调用一次，结果按 `DSH_DATA_ROOT` / `DSH_HOME` 记忆化到进程内。面板每次轮询用的是
  `describeInstallRoot()`——只有选盘那一层加一次路径 `stat`，不搜索盘上的目录。
  判「是不是换了盘」用 `drive !== 'D'` 而不是 `enumerated`（后者在「翻遍所有盘都没找到」时也是 `true`）。
  没有向上走查、没有向下递归、没有磁盘扫描。
- **本地覆盖只在 shadow 仍匹配时生效。** `<profile>/cocos-env.local.json` 不是第二个真相源，
  而是 patch 行的带指纹镜像：写入时记下当时 patch 行的 `cliPath`/`enginePath`，读取时先比。
  一致 → 用它；不一致 → 用户手改了 patch，镜像**立刻作废并被删除**，只留一条 warning。
  解析失败、`schemaVersion` 不认识、或 shadow 为 null 而 patch 行后来出现了，同样删除 + warning。
  两种情况都**不产生 attempt**（没探过的东西不该出现在探测行里）；读不动（权限、磁盘）
  只降级成「没有这个文件」，绝不让可选文件挡住整条探测链（只读 profile 也要能用）。
- **`Attempt` 的 `skipped` 不是 `ok:false`。** 没有 CLI 时，`config.local.json` 与
  `packages/engine` 两条根本没被探过，记 `skipped: true`；它们不进修复建议的 `Probed: …` 文案，
  否则读起来像是探过且不合格。
- **`ok` 只看 `errors`。** warnings 是「能跑但不完美」（引擎 revision 未记录、工具链缺可选件、
  引擎来自 `packages/engine`）；errors 是「现在跑不了」（Node 缺失/ABI 不符、CLI 缺失、
  引擎缺失、必需文件缺失、引擎版本不受支持）。
- **`resolveEnvironment()` 永不 throw。** 失败也是数据：它返回带 `errors` + `fixes` 的快照。
  只有 `resolveLaunchFromEnvironment()`（daemon 启动用）在拿不到 Node/CLI 时 throw。
- **修复建议必须带 cwd。** `compiler:engine` 属于 cocos-cli 仓库，`build:declaration`
  属于引擎仓库。`FixSuggestion` 里 `cwd` 和 `command` 是同一等重要的字段。
- **子进程一律 `spawn(cmd, argsArray)`。** 路径含中文与空格（`E:\A08_AIGC\game\OpenCocos`），
  拼字符串必然碎。`src/env/process.ts` 是唯一入口，且永不 reject。
- **工具输出必须做投影。** registry 用 `additionalProperties: false` 校验 `output.schema`，
  内部结构（如 `FixSuggestion.argv`）多带一个字段就会被判
  `returned invalid output: ... is not a declared property`。所以 `doctor-tools.ts` 里有
  `toFixView()` 这层显式投影。

### 建项目（`src/create/`）的约定

- **`cocos create` 不是完整答案。** 它只写 `package.json` + `settings/`，没有 `assets/`；
  没有场景的项目 `cocos build` 必死（`startScene("")` → exit 34）。所以 `cocos_create`
  的定义是「scaffold **+ 一个场景**」，不是「scaffold」。
- **两步分开写、分开报错。** `scaffold.ts`（CLI）与 `scene.ts`（MCP）失败原因完全不同，
  合并成一个 try 会让「引擎没装」和「MCP 起不来」变成同一条消息。
- **`--engine-path` 必须在子命令之前。** 它是 `dist/cli.js` 的全局选项；写成
  `create ... --engine-path` 会被 commander 当未知子命令选项，Node 直接
  `bad option: --engine-path` + exit 9。参数数组的顺序是 `[cli.js, '--engine-path', p, 'create', '-j', proj, '-t', type]`。
- **`-t` 只认 `2d`。** CLI 的判定是 `options.type === '2d' ? '2d' : '3d'`，其它任何值都
  静默变 `3d`，所以在 `normaliseType()` 里先归一，别让 CLI 猜。
- **不覆盖已有项目，但要能修它。** 目标目录已有 `package.json` 时跳过 `cocos create`
  （CLI 会打堆栈 + exit 1），只跑场景步骤并回 warning——这是「CLI 建过但 build 死在
  startScene」的修复路径。真正的「拒绝」只发生在场景名非法这种本地校验上。
- **新项目预建 `assets/` 骨架。** `ensureAssetSkeleton()` 在脚手架之后、场景步骤之前建
  `scripts/prefabs/textures/ui/audio/resources`（3d 加 `models/materials`）；放在这个位置是因为
  资源库随后启动时会顺手给空目录补 `.meta`。只对刚建的项目做（`existedBefore` 为假），建不出来
  只回 warning——项目仍然可构建。清单只有一处（`assetSkeletonDirs()`），返回信息里的
  `assets layout:` 行也从它生成。
- **session 默认项目在场景步骤之前设置。** 场景失败时模型仍指向刚建的项目，可以自己补场景；
  反过来则会让模型拿着一个「不知道在哪儿」的失败。
- **`buildable` 以磁盘为准。** 场景步骤用 `isFile()` 验证 `.scene` 真的存在，不信 MCP 信封
  的 `code: 200`。`code: 500` + `already exists` + 文件在盘 = 成功（幂等），并加 warning。
- **两个超时分开。** `timeoutMs`（默认 120s）给 CLI，`sceneTimeoutMs`（默认 300s）给
  MCP——首次 `scene-create` 要付 22-40s 的冷启动。

### 常驻 MCP 桥（daemon 层）的约定

后续任务（场景工具、`cocos_build`、`cocos_preview`）**只允许**通过 `src/mcp.ts` 的
`mcpCall(name, args)` / `mcpListTools()` 访问 MCP，不要直接 `new CocosDaemon()` 或
`new McpClient()`——进程生命周期、重启预算、健康检查都收在那一个门面里。
（`src/create/scene.ts` 与 `src/build/transport-mcp.ts` 就是这么做的；后者只额外把
`McpTransportError` / `DaemonStartError` 翻译成"daemon 不可用"的降级信号。）

- **per-project 一个进程。** 引擎持有 per-project 的编辑器状态（打开的场景、资产库句柄），
  多项目共用进程会互相踩。`DaemonRegistry` 按绝对项目路径复用实例。
- **调用串行化。** 同一个 daemon 的 `call()` 走 `#callChain` 队列。服务端是有状态编辑器，
  并发请求会让场景变更交错。需要并行的场景操作请自己串行，不要绕过。
- **加载时不启动进程。** `apply()` 只 `installMcpService()`，第一次工具调用才 spawn。
  会话启动不该背 20-100 秒的引擎初始化。
- **端口必须自己先探测。** CLI 遇到 `EADDRINUSE` 会自己 `port+1` 重试，如果我们只轮询
  `-p` 传进去的端口，就会永远等不到握手。`pickFreePort()` 用 `net.listen` 实测。
- **`Accept` 头两个都要。** 缺 `text/event-stream` 或 `application/json` 任一个，服务端回
  406 `Not Acceptable: Client must accept both ...`。
- **服务端是无状态的。** 响应里没有 `mcp-session-id`；`initialize` 不是必需品（实测直接
  `tools/list` 也行），但我们仍然做一次握手，因为它是**就绪的正信号**，也为将来 stateful 留口子。
- **`tools/list` 约 496 KB。** 健康检查不能每次调用都拉——只在空闲超过 `healthIdleMs`
  （默认 30s）或重启后探一次。`cocos_mcp_list` 不带 `keyword` 时也只回分组计数。
- **错误消息绝不改写。** 参数校验失败时服务端把 zod issue 数组塞在 `error.message` 里，
  那是模型唯一能据此修正参数的线索。`McpRpcError` 原样带 `rpcCode` + `message` 抛出。
- **Windows 必须 `taskkill /T /F`。** `child.kill()` 只杀直接子进程，`cocos` 的 scene worker
  会活下来继续占着 `temp/` 和端口。`killProcessTree()` 是唯一的终止入口。
- **`ctx.effect` 持有生命周期。** 插件卸载/重载时 `disposeMcpService()` 杀掉所有进程树，
  否则热重载会不断堆积引擎进程。

### 异步构建（`src/build/`）的约定

- **工具绝不等构建。** `cocos_build` 只把请求交给 `BuildManager` 并立刻返回 task handle。
  一次 `web-mobile` 构建实测 2m41s，任何"等它跑完再回"的写法都会撞上工具调用超时。
- **`exec.signal` 不能交给后台任务。** 它是**这次工具调用**的取消信号，工具一返回就可能
  已经 abort。`BuildManager` 用自己的 `AbortController`，只有 `action: "cancel"`
  和插件卸载会 abort 它。
- **通知走 `exec.agent`，动态 import。** 完成时用
  `await import('@deepseek-ai/dsh-llm')` 取 `createUserMessage`，`source` 用
  `{kind:'plugin:dsh-cocos-workbench'}`，然后 `agent.status === 'idle' ? followup : inject`。
  `kind` 必须**生产者自有**：会话格式 V4 会拒绝 `kind === 'plugin'` 的退役包装
  （`format v4 message requires a producer-owned source kind`），且 `MessageSourceMap`
  没有 catch-all 的 `plugin` 成员，所以这里只带一个自有 kind、不再带 `plugin` 字段。
  `dsh-llm` / `dsh-agent` **不是**本包的声明依赖，所以只能运行时按需 import；
  import 失败或没有 agent 时降级为只写日志（`cocos_build status` 仍能查到结果）。
- **一个项目同时只跑一个构建。** Cocos builder 本身串行，第二个并发请求只会白等一分钟
  然后报 `BUILD_BUSY` (37)，不如直接拒绝并给出正在跑的那个 taskId。
- **降级只针对传输层。** 只有 `McpTransportError` / `DaemonStartError` / 没有 service
  才降级到冷路径；构建真的失败（`data.code` 非 0）**不降级**——CLI 会以同样方式失败，
  只会再花三分钟。
- **日志路径自己指定。** MCP 与 CLI 两条路径都传绝对 `logDest`（`SchemaBuildRuntimeOptions`
  有这个字段），所以日志位置是已知的，不需要猜 `<platform>-build-<时间戳>.log` 的名字。
- **失败只回真因。** `src/build/log.ts` 从日志里按"根因形状"打分挑行，丢掉进度条、
  `❌ Build failed` 这类无信息收尾行，也丢掉 `will use default value` 这种"builder 自己
  修好了参数"的 WARN。回给模型的是一行原因 + 日志路径，不是整份日志。
- **双码靠取值范围区分。** MCP 信封的 `code`（200/500）和 builder 的 `code`
  （0/32/34/36/37/38/50）同名，`extractBuildResult` 用 `BUILDER_CODES` 白名单分辨，
  否则 `{code:200,data:null}` 会被误读成"构建成功"。
- **`ok` 跟随构建结果，`succeeded` 是唯一的成功判据。** `ok` 曾经只表示"请求被接受"，
  结果模型看到 `ok:true` 就以为构建成功了（设计文档 §10.6 验收因此失败）。现在
  `viewOf()` 里 `ok = task.phase !== 'failed'`、`succeeded = task.phase === 'success'`，
  被拒请求两者都是 `false`。列表视图（`status` 不带 `taskId`）没有单一任务，`ok` 跟随
  最近一个已结束的任务，且**不输出** `succeeded`。**新增任何"成功/失败"字段时，必须同时
  改 `BUILD_OUTPUT_SCHEMA` 的 description——schema 是模型唯一能看到的契约。**

### Web 工作台（`src/workbench/` + `src/client.js`）的约定

- **同一 `(kind, path)` 只能注册一次。** DSH 的 `webServer.register()` 遇到重复会抛
  `webserver: duplicate exact route "..."`，而插件加载期抛的错会被 `ctx.inject` 的
  try/catch 吞掉——结果是**第二条路由静默消失**（表现为 `POST /settings` 永远 405）。
  GET+POST 同一路径必须**一次注册、handler 内按 `methodOf(req)` 分发**。
- **`statusFor()` 是 `Record<WorkbenchCode, number>` 全量表。** 29 个码一个不落，
  新增码时编译器强制补行。`run.*` 前缀的码**故意答 200**（编排结果不是请求错误）。
  路由里抛 `WorkbenchHttpError` 时**它的 `status` 覆盖全量表**——`project.invalid` 在表里
  是 400，但 `POST /project` 的每一处抛错都显式写了 `status: 400`，这样即使有人把表改成
  200 兜底，请求也仍然是 400（`verify-project-picker.mjs` 的负向对照 B 就守这条）。
- **`settings.no-file` 在 `WB_CODES` 里，不在 `settings.ts` 里。** 线上值是
  `'settings.no-file'`，逐字符不能改；放在 `types.ts` 让状态码映射只有一张表可读。
- **写 `project.json` 只碰 `general.designResolution`。** 深合并：
  `{...raw, general: {...raw.general, designResolution: {...raw.general?.designResolution, ...next}}}`。
  写成 `{...raw, general: {designResolution: next}}` 会丢掉 `general` 的其它字段。
- **先备份，再原子写，失败必须回滚。** 顺序是「读 → 校验 → `copyFileSync` 备份 →
  写 `.tmp` → `renameSync` → 重读校验」，任一步失败从备份 `copyFileSync` 回去。
  备份名 `<file>.bak-<YYYYMMDD-HHmmss>`（本地时间，同秒冲突加 `-2`..`-999`），
  **永不自动清理**。
- **序列化用 4 空格。** 与引擎自己的 `safeOutputJSON(file, data, { spaces: 4 })` 一致。
  用 2 空格会让引擎下次保存时产生整文件 diff，把备份与人工 review 都变成噪音。
- **客户端不解析 `code` 前缀。** `src/client.js` 只读 `body.ok` / `body.code` /
  `body.message` / `body.hint`；`run.` 前缀是**服务端**分组手段。新增 `run.*` 码只改
  `statusFor`，客户端不用动。
- **路由基座的东西从 `routes.ts` 拿，别复制。** `json()` / `err()` / `readBody()` /
  `ROUTE_AUTH` / `requireLoopback()` / `methodOf()` / `WorkbenchHttpError` 都是导出的；
  复制一份就会在信封格式、访问校验声明或 loopback 判定上漂移。手写
  `ctx.webServer.register(...)` 的路由必须自己带上 `auth: ROUTE_AUTH`——漏了不会有编译
  错误，但 `verify:workbench` 的「every workbench route declares auth=required」会红。
- **`/state` 里的 `installRoot` 用 `describeInstallRoot()`，绝不用 `resolveInstallRoot()`。**
  面板每次轮询都会调 `statePayload()`，而解析版在首选盘没有根时会去搜索每一块盘的安装根；
  选盘那一层加一次路径 `stat` 就能回答安装指南真正要问的那个问题。类型 `WorkbenchInstallRootView` 是在
  `src/workbench/types.ts` 里**重声明**的，不是从 `src/env/install-root.ts` import 的——
  workbench 层不依赖探测层的模块图，两边形状一旦漂移，`statePayload()` 里那次赋值就会编译报错。
- **「让 agent 安装环境」按钮只在环境不完整时渲染，且永不替你发送。** 判定是
  `state.cli.path === null || state.engine.path === null`（`/state` 没有 `requiredFilesPass`，
  所以「装了没构建」不会让按钮出现）。交付顺序固定：`inputActions.setDraft` →（草稿非空或
  `phase !== 'plain'` 就跳过写入，改复制到剪贴板）→ `requestDraftInitialization` →
  `navigator.clipboard.writeText`。**任何一级都不许调 `submit()`**，也不许抛异常——按钮旁边
  有 `ErrorBar` 与「复制提示词」兜底。提示词在客户端生成（`buildInstallPrompt`），
  因为写死路径的清单必须跟着探测链一起改，两处维护必然漂移。
- **开关关着时的安装按钮先开启、再交付。** 安装要用 `cocos_doctor` / `cocos_fetch` /
  `cocos_configure_env`，它们都在开关后面：按钮先 `POST /tools { sid, enabled: true }`，成功后
  才生成并交付提示词；Host 拒绝时原样显示它给的 code 与下一步。「创建项目」用的是同一个
  `PromptButton`，只是提示词不同；环境卡在页面里占固定的位置，所以开关翻过来时按钮自己的
  「已填入输入框」不会丢。

## 预览（`src/preview/`）的约定

- **只伺服，不构建。** 产物目录或 `index.html` 缺失就直接拒绝并给出目录与
  `cocos_build` 提示。返回一个必然 404 的 URL 是最坏的失败方式——模型会去猜为什么白屏。
- **目录 URL 必须 301 到带尾斜杠的形式。** web-mobile 的 `index.html` 全是相对引用
  （`style.css`、`src/import-map.json`、`System.import('./index.js')`），少了尾斜杠
  浏览器会把相对路径解析到上一层。Location 用**绝对路径**（`/assets/`），
  这样无论请求怎么来都对。
- **路径逃逸防护分两道。** 先按文本拦（`..` 分段、反斜杠、NUL、盘符、UNC），
  再 `resolve` 之后比前缀，最后 `realpathSync` **再比一次**——符号链接是文本检查
  抓不到的第三条路。比前缀时 **root 与候选路径两边都要 `resolve`**：root 带尾斜杠、
  混用 `/` 与 `\`、或含 `..` 段时仍指同一目录，只归一化候选会把它们误判成越界
  （`isInside()` 曾漏掉这一步，`verify-preview.mjs` 的 A2 层就是它的回归守卫）。
- **`127.0.0.1` + 只读。** 只绑回环，只接受 `GET`/`HEAD`；`Cache-Control: no-cache`
  保证改完产物刷新就能看到，`X-Content-Type-Options: nosniff` 防止浏览器把
  `text/javascript` 猜成别的。
- **`Accept-Ranges` 是必需的。** 引擎 bundle 有 33 MB，浏览器会带 `Range` 请求；
  不回 206 就得整包重下，预览会明显卡住。
- **同一 `(项目, 平台)` 只一个服务器。** 重复 `start` 返回同一个 URL，不叠端口；
  端口优先 7456，被占顺序扫 24 个，再被占交 OS（`notes` 记录实际端口）。
- **生命周期挂在 `ctx.effect` 上。** `disposePreviewManager()` 关闭所有 socket 并
  `closeAllConnections()`，`verify-preview.mjs` 的 D 层断言端口真的能再次 bind。
- **注入只发生在 `/__device/game/`，原始 `/` 一个字节都不改。** 触摸 polyfill 是手机壳的需要，
  不是游戏的需要；往原始产物里塞脚本会让「构建产物」与「预览效果」变成两回事，之后所有排错
  失去基准。`verify-live-inject.mjs` 的 44 条断言里有专门两条对比这两个路径。
- **手机壳的两个 iframe 最多只有一个持有文档。** 换帧顺序是「新帧 load 完成 → 淡入 → 旧的
  淡出后**才**清 `src`」。顺序反了就会每保存一次多一个在跑的游戏实例（`verify-live-device.mjs`
  的 7b/7c 断言这条）。
- **真机比例与游戏比例分层。** `.cw-screen` 恒用 `PHONE_FRAME_RATIO`（横 2.1667 / 竖 0.4615），
  与 `CONFIG.design.w/h` 解耦；`.cw-stage` 用 `fitStage()` 按设计比等比居中，黑边来自游戏设置。
  旧断言「壳比 = 设计比」已反转，`verify-live-device.mjs` 的 S12a–f 与 `verify-live-preview.mjs`
  第 9 组双断言一起守住这条（`NC1/NC2` 负向对照：改回 1.5 壳比或拉伸 stage 必翻红）。
- **摇杆和按钮是游戏自己的事，壳只做输入映射。** 屏幕按键（d-pad + 开火）已整体移除，桌面和手机上
  都不画。壳提供键盘转发、WASD → 摇杆拖动、触屏 → 鼠标三件事（见第二节）。两条会直接坏掉的约束：
  触屏桥接必须在引擎之前拦下第一根手指，否则摇杆锁错触点；透明的备用 iframe 必须
  `pointer-events: none`，否则真实鼠标点不到游戏。`verify-live-device.mjs` 的 1b / 4b–4g / 5b–5g
  守住这些。
- **局域网默认关闭。** 不调 `POST /__device/lan` 之前只绑 `127.0.0.1`；开启后口令只认
  `?k=<128 hex>` 或它换来的 `dshcocos` cookie，错口令 403 且响应体不泄漏真口令与 cookie 名；
  30 分钟无请求自动关闭。
- **资源监听 400 ms 防抖，忽略 `library/` `temp/` `build/` `profiles/`。** 一次保存会触发多个
  文件系统事件，不防抖会连着重构；同时保留 5 个窗口（2 s）的持续变化仍会 flush，不会因为
  一直有事件而永远不触发。

## 排错

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `cocos_ping` 报 unknown tool | 插件没加载 | 确认 `dsh.profile.bundles` 含 `dsh-cocos-workbench`；装了 bundle 后 hmr 会自动热挂载，若 `dsh plugin add` 把依赖装进了 `node_modules` 但 `bundles` 没变（少见），**重启 DSH** 一次 |
| `cocos_doctor` 报 `Cannot find the DSH-bundled Node 24 runtime` | 探测不到内置 runtime | 检查 `DSH_NODE_EXECUTABLE` / `DSH_INSTALL_DIR` 是否指向真实安装；或在插件配置里显式给 `nodePath` |
| `cocos_doctor` 报 `reports NODE_MODULE_VERSION 141, but ... 137` | 插件配置的 `nodePath` 指到了系统 Node | 删掉配置里的 `nodePath`，用内置 runtime |
| `cocos_doctor` 说 `required files: MISSING` | 引擎源码没编译 | 按 `fix` 行给的命令跑（`compiler:engine` 在 CLI 仓库、`build:declaration` 在引擎仓库） |
| `cocos_doctor` 说 `toolchain: incomplete` | `static/tools` 缺 essential 工具 | 可选项，不影响不用纹理压缩 / 光照烘焙的构建；确有需要再问用户，然后在 cocos-cli 仓库跑 `npm run download-tools`（约 500 MB） |
| `cocos_doctor` 警告 `engine-sdk.json is absent` | 引擎是源码树，未打包 SDK | 不跑也能构建。想消除警告：在 cocos-cli 仓库跑 `npm run pack:engine-sdk`，它把引擎复制到新目录（默认 `.publish/sdk/cocos-engine-sdk-<版本>-<平台>-<架构>/`）并在那里生成 `engine-sdk.json`，源码树本身不会有这个文件；再用 `cocos_configure_env` 把 `enginePath` 指向那个目录 |
| 会话里看不到 Cocos 提示段 | 插件没加载，或 `inject` 缺 `systemPrompt` | 先 `cocos_ping`；插件活着时 section 会在**下一个模型步**出现（本会话已实测，无需重启）；`verify:prompt` 可独立验证 section 是否注册 |
| 提示里的 `Project:` / `Engine:` 仍是 `not probed yet` | 本会话还没调过 `cocos_doctor` | 正常：section 的 `text` 是 provider，首轮 doctor 之后自动补上版本与路径，无需重装 |
| `pending (waiting for service: tools)` | 插件树里没有 tools 服务 | `dsh-base` 没作为 bundle 挂上；检查 profile 的 `bundles` |
| `pending (waiting for service: systemPrompt)` | 插件树里没有 system-prompt 服务 | 同上：`dsh-base` 里 `id: system-prompt` 那行没进合成结果 |
| `'pnpm' is not recognized` | PATH 无 pnpm | 见上文「前置」 |
| `NODE_MODULE_VERSION 137 vs 141` | Node ABI 不匹配 | 用 DSH 自带 Node |
| 改了源码没变化 | 三件事都可能：①没 `npm run build`；②`file:` 装进 profile 的是快照，源改了副本不变（见「重新安装」）；③hmr 只监听 profile 的 package.json / cordis.patch.yml，**不监听插件模块文件**（web profile 的 `hmr.root` 是 `[]`） | 先 `npm run build`，再重装（跨盘快照不同步）；若日志里有 `changed modules keep running their previous code until a restart` 则重启 DSH |
| 插件树报 `credential ... must be a string` | `~/.dsh/.credentials.yaml` 格式问题 | 与本插件无关；验证脚本已用临时 `DSH_HOME` 隔离 |
| `daemon.start-failed: ... did not answer initialize within 120s` | 冷启动超预算（实测 20-100s，取决于引擎与磁盘；全新安装后的第一次启动最慢） | 确实起不来时看 `logTail`；机器特别慢就调大 `startupTimeoutMs` |
| `did not answer initialize` 且 log 里有 `NODE_MODULE_VERSION` | 用系统 Node 跑了 CLI | 配置 `nodePath` 指向 DSH 自带 Node 24 |
| 406 `Not Acceptable: Client must accept both ...` | `Accept` 头缺一个类型 | 用 `McpClient`，不要自己写 fetch |
| 端口 9527 上跑着旧进程 | 之前的 daemon 没清掉 | `cocos_mcp_status` 带 `action: "stop"`，或 `taskkill /T /F` 那个 pid |
| `MCP error -32602: Invalid arguments ... "options" Required` | 该工具的参数包在 `options` 里 | 看报错里的 zod issue，改成 `{options:{...}}`；或改用 `cocos_scene_*` 包装工具 |
| `cocos_mcp_list` 返回 0 个匹配 | 关键词太窄 | 不带 keyword 先看分组计数，再换更宽的词（`scene` / `assets` / `prefab`） |
| `node not found at path: X` | 节点路径不存在或场景没打开 | 先 `cocos_scene_query`（`target: "current"`）确认场景已打开，再按路径读 |
| 引擎进程残留（`start-mcp-server` 还在） | 只杀了直接子进程 | 只能走 `killProcessTree()`；手杀用 `taskkill /PID <pid> /T /F` |
| `cocos_build` 秒回 `running` 但很久没通知 | 构建本来就要 1-3 分钟；也可能没有 agent 通道 | `cocos_build` 带 `taskId` 查 `status`；插件在非 agent 环境（脚本）里只写日志 |
| `cocos_build` 失败只说 `Build failed!` | 日志里没挖到根因行 | 按返回的 `logPath` 打开日志；`errorLine` 为空说明 builder 在写日志前就挂了 |
| 空项目构建报 `startScene("") validation failed` | 项目里没有场景资产 | 先 `cocos_scene_create` 建一个场景（或让 `cocos_create` 自动补），再构建 |
| `cocos_create` 报 `A Cocos project already exists at ...` | 目标目录已有 `package.json` | 正常：不会覆盖。换个目录，或直接再调一次 `cocos_create` 让它只补场景 |
| `cocos_create` 报 `Pass the scene name without the ".scene" extension` | `sceneName` 带了扩展名 | `sceneName` 只要基名（`Main`，不是 `Main.scene`） |
| `cocos_create` 报 `contains a character the asset database cannot use` | 场景名含 `\ / : * ? " < > \|` | 换成资产库能当文件名的名字 |
| `cocos_create` 报 `the Cocos toolchain could not be resolved` | 内置 Node / CLI / 引擎探测失败 | 先跑 `cocos_doctor`，按它给的带 cwd 的修复命令处理 |
| `cocos_create` 成功但 `buildable: false` | 场景步骤失败（MCP 没起来 / 模板不存在） | 看 `reason`：MCP 问题用 `cocos_mcp_status`；随后再调一次 `cocos_create` 补场景 |
| `cocos_create` 卡很久才返回 | 首次 `scene-create` 要付 MCP 冷启动（22-40s）+ 引擎初始化 | 正常；预算由 `sceneTimeoutMs`（默认 300s）控制 |
| `cocos_create` 返回 `Main.scene already existed; reused it.` | 场景已存在，幂等复用 | 正常 warning，不是失败 |
| 右侧栏没有 `Cocos` 工作台 guide 卡片 / tab（会话标题栏本就**不该**有图标） | 客户端 bundle 没加载（宿主侧通常没问题） | 按「[工作台不生效时，按这个顺序查](#工作台不生效时按这个顺序查)」四步走：`dsh.client.platform` → `lib/client.js` 是否存在 → `.ignored` 是否躺着被移走的 bundle → 刷新页面 |
| 工作台打不开，`GET /plugins/dsh-cocos-workbench/state` 返回 404 | 宿主侧插件没起来（不是客户端问题） | 先 `cocos_ping`；再 `dsh --profile web --dump-config \| grep -A6 'id: cocos4'` 确认 entry 在合成结果里 |
| 工作台显示「未选择项目」 | profile 的 `cocos4` 条目里没有 `projectPath` | 先打开面板最上面的「Cocos AI 工具」开关（关着时看不到项目卡），再点「选择文件夹…」或「＋ 创建项目」；也可以在 profile 的 `cordis.patch.yml` 里给 `- id: cocos4` 加 `projectPath`，或先用 `cocos_create` 让项目成为 session 默认 |
| 参数页点保存报 `settings.no-file` | 项目里没有 `settings/v2/packages/project.json` | 先用 `cocos_create` 建项目（它写这些 settings） |
| 参数页点保存报 `settings.write-failed` | 写盘失败（本机实测过一次 `EPERM: rename ...tmp -> project.json`） | **已自动回滚**，`message` 里有备份路径；再点一次通常就成功（瞬时冲突）。要手工恢复就 `cp <file>.bak-<ts> <file>` |
| `▶ 运行` 后 iframe 一片白，但直连 `http://127.0.0.1:7456/` 是好的 | 产物没问题，问题在手机壳 | 看 `GET /__device/state` 的 `ready` 与 `lastError`；再确认 iframe 高度不是 150 px（`.cw-body` 必须是 flex column） |
| 预览提示「nothing to preview」/ 404 | **构建失败会先清空 `build/<platform>/` 再编译**，失败后 `index.html` 一起没了 | 这是 Cocos CLI 的真实行为，不是插件 bug。重新点运行（或 `cocos_build { action: "start" }`）重建 |
| 点虚拟 `▲` 却在开火 | 键位遮挡：`.cw-fire` 曾是 `.cw-dpad` 子元素，72×72 圆盖住 132 盒右上角 | 已修（fire 改为并列 flex item）。屏幕按键后来整体移除，由 1b「画面上没有任何覆盖层」接替 |
| 手机扫码 403 | 链接里的 `?k=` 被截断/改写，或 `lan/stop` 后旧链接失效 | 重新 `POST /__device/lan` 拿新链接 |
| 手机能打开页面但没画面 | 不在同一网段，或防火墙挡了随机端口 | 端口是 `POST /__device/lan` 返回的 `port`（**不是 7456**），放行它 |
| 改资源后不自动重建 | 改的路径在忽略列表里（`library/` `temp/` `build/` `profiles/`） | 只改 `assets/` 下的文件才会触发 |
| 参数页改了分辨率但引擎不认 | 引擎读的是自己那份 settings | 保存后重新构建；`project.json` 的其它字段一律没动，所以不会破结构 |
| `POST /settings` 永远 405 | 同一路径注册了两次，第二条被宿主拒绝后静默丢弃 | 只在 handler 内按 method 分发，见「[Web 工作台的约定](#web-工作台srcworkbench--srcclientjs的约定)」 |
| 工作台内嵌 iframe 里 `canvas` 是 null / `paused: true` / 截图全黑 | **三个都是测量假象**：跨源 iframe 在 Chromium 里是 out-of-process（父页面读不到 contentDocument）、`document.hidden` 让 Cocos 主动暂停、WebGL 无 `preserveDrawingBuffer` 时 `drawImage` 读回恒黑 | **不要据此判定游戏没渲染**。用 CDP `Target.setAutoAttach` 挂到子进程读，并用 `cc.game.getTotalFrames()` 是否递增判断。详见「[内嵌 iframe 的三个假故障](#内嵌-iframe-的三个假故障与一条真因本机实测--独立探针2026-11-24)」 |
| 工作台内嵌 iframe 只有 150px 高 | 真因：`.cw-body` 是 `display:block`，`.cw-frame` 的 `flex: 1 1 auto` 不生效，iframe 退回默认 150px | 已修（t47）；临时验证可在浏览器里直接打开预览地址（端口见状态条） |
| 去掉 iframe 的 `allow-same-origin` 后 canvas 变 0×0、`cc` 起不来 | 去掉后子页面是 opaque origin，引擎初始化失败 | **不要删这个属性**；收紧 sandbox 时保持 `allow-same-origin` |
| `POST /run` 返回 `ok:true` 但 `code: "run.build-failed"` | **设计如此**：编排结果不是请求错误，HTTP 200 + payload 里的 `code` | 读 `data.logPath` 与 `errorLine`；`run.*` 前缀只在服务端用于分组 |
| `cocos_build` 报 `build.busy` | 同项目已有一个构建在跑 | 等它结束，或用返回的 taskId `cancel` |
| `cocos_build` 返回 `ok:true` 但其实构建失败了 | 读到的是旧版本插件（`ok` 曾只表示"请求被接受"） | 读 `succeeded`（只有它才是成功判据），并确认插件已重新 `npm run build` + 重装；新版 `ok` 在 `phase==='failed'` 时是 `false` |
| `cocos_build` 走了 `cli` 而不是 `mcp` | daemon 不可用（没起、起失败、传输错） | 看 `notes` 里的降级原因；先 `cocos_mcp_status`（`action:"start"`）把 daemon 拉起来 |
| `cocos_build` 超时（10 分钟） | 原生平台（android/ios）构建可能更久 | 传更大的 `timeoutMs` |
| 构建产物大小是 `approximate` | 目录项超过 20000 或深度超过 12 | 正常，`notes` 会说明；只影响体积统计不影响产物 |
| `cocos_preview` 报 `preview.no-build` | 产物目录不存在 | 先 `cocos_build`（同一个 `platform`），再 `cocos_preview` |
| `cocos_preview` 报 `preview.no-index` | 该平台产物没有 `index.html`（原生平台） | 预览只对 web 产物有意义，用 `web-mobile` / `web-desktop` |
| **改完代码后预览突然「nothing to preview」，页面 404** | **上一次构建失败把 `build/<platform>/` 清空了。** Cocos CLI 的构建流程是「先清目录，再编译」——一次失败构建（脚本语法错、`startScene("")` 的 exit 34、工具链中途失败）会把已经产出的 `index.html` 一起删掉，所以之后所有预览都看不到东西。**这是 Cocos 构建流程的真实行为，不是插件 bug** | 重新点一次「运行」或 `cocos_build { action: "start" }` 重建；产物缺失时 `cocos_preview` 会明确回 `preview.no-build`（而不是给你一个必然 404 的 URL），按它的提示重建即可 |
| 预览页面白屏、控制台 404 | 直接访问了不带尾斜杠的目录 URL，或产物被改过 | 用返回的 `url`（已带尾斜杠）；改完产物刷新即可，响应是 `no-cache` |
| `cocos_preview` 用了非 7456 端口 | 7456 被占（Cocos 编辑器常占） | 正常，`notes` 会说明；也可显式传 `port` |
| 预览 URL 打不开 | 服务器只绑 `127.0.0.1` | 这是有意的；从别的机器访问请用端口转发 |
| `preview.unavailable` | 插件没加载 | 先 `cocos_ping` 确认插件活着；没活就按上一条处理（查 `bundles` → 必要时重启） |
| `cocos-cli: NOT FOUND`（装进 profile 之后） | 插件同级候选在 profile 布局下必然落空，且没配第 ①②③④ 级、固定安装根里也没有 | 调 `cocos_configure_env { cliPath, enginePath }` 一次写两个文件（推荐）；或把 checkout 放进 `<DRIVE>:/DSH-Data/cocos/cocos-cli-main` 与 `engine-src`；或手改 patch 行的 `cliPath` / `enginePath`；或导出 `COCOS_CLI_PATH` / `COCOS_ENGINE_PATH`。见「装进 profile 后：让插件找到那两个 checkout」 |
| 面板上「已探测到的环境」里写着缺一半，但不知道路径填哪 | 插件只知道自己试过哪些候选，不知道你的 checkout 在哪 | 点那个「让 agent 安装环境」按钮（缺 CLI 时文案是「让 agent 补装 cocos-cli」，缺引擎时是「让 agent 补装 Engine SDK」）——它把一段带位置、硬约束、分步命令与复验项的提示词**填进输入框**（不发送），发出去之后 agent 会调 `cocos_find_env` 校验、`cocos_configure_env` 落盘、`cocos_doctor` 复验。输入框已有内容时不覆盖，只把提示词复制到剪贴板；正在发送（`phase !== 'plain'`）时也不写，同样走剪贴板 |
| 工具说 `ok: true`，但 `requiredFilesPass: false`（装了没构建） | 探测层只认 `dist/cli.js` 与 `package.json.version`，**编译状态不参与判定**——一个没跑过 `npm run build` 的 checkout 也算「找到了」 | 缺的是构建产物：CLI 侧 `dist/cli.js`（`npm run build`），引擎侧 `bin/.dev-cli/editor/loader.js`、`bin/.editor/web-adapter.js`、`bin/.editor/engine-adapter.js`、`bin/.declarations/cc.d.ts`、`bin/.declarations/cc.editor.d.ts`。`cocos_doctor` 的 `required files` 行会逐项列出缺哪个；修复建议里会给出 `compiler:engine` / `build:declaration` 这两条可执行命令（带 `cwd`） |
| 改了源码、`npm run build` 通过，但插件行为没变 | `file:` 装进 profile 的是**快照**，源目录改了它不会跟着变（跨盘时连已有文件也不同步） | `dsh plugin remove dsh-cocos-workbench` → `dsh plugin add "file:<绝对路径>"` 重装；见「重新安装」一节 |
| `dsh plugin remove` + `add` 之后，16 个工具和工作台里的开关 **一起消失**，而 `dsh --profile web --dump-config` 里明明有 `- id: cocos4` | 合成配置正确，但**运行时 Loader 里没有这个 entry**：宿主启动时建立 entry 集，那次 `remove`/`add` 改的是 `node_modules`，宿主没有重新对账就还是只认启动快照。实测：宿主 09:16 启动、插件 10:28 重装，此后 `/cocos`（当时还是命令）二十多分钟一直当普通聊天 | 先判定：`cordis_inspect_query` host `Config/listConfigs { name: "dsh-cocos-workbench" }` 返回 **`total: 0` = 根本没加载**。`total: 1` 才算在 Loader 里；`status: "absent"` 只表示「没有可投影的 Config schema」，不代表没加载（`windows-mcp-plugin` 也是 `absent` 而工具正常）。修法：`touch` profile 的 `cordis.patch.yml`（追加一个换行再立刻撤回，净字节不变、只更新 mtime）逼 watcher 重新对账，数秒后 `total` 变 1；仍不行就重启 DSH |
| 工作区的开关关了，但队员（子 agent）还能调 `cocos_*` | 只给父 scope 加了 mask，没给子 scope 加——子 scope 与父是**兄弟**（`bindScopeParent(agentKey, standing.key)`），父的 restriction 到不了子 | 每个 agent 都要在自己的 `agent.ctx` 上加 mask（`src/gating/gate.ts` 的 `applyToAgent`）；每个 agent 读自己会话头上的 `cwd`，别指望 scope 链；见「scope 拓扑真相」 |
| 在工作台里关掉开关之后再打开，拿不回工具 | 叠了孤儿 mask：`restrict()` 同步触发 `tools/change`，监听器重入 `reapply()` 时每层多叠一个、丢了 disposer | 新版用 `applying` 断递归；确认没有别的插件也在该 scope 上 `restrict` 同一批名字 |
| 输入 `/cocos on` 没反应，被当成普通聊天 | 0.1.0 起 `/cocos` 命令已移除；开关在「Cocos 工作台」tab 里 | 打开对话右侧栏 → 「Cocos 工作台」→ 面板**最上面**那条「Cocos AI 工具」开关；见「工作区级开关」 |
| 工作台里看不到「Cocos AI 工具」那条开关 | 没有会话（Host 把 `tools` 报成 `null`）；或者还是旧版——宿主没重启，`/state` 里没有 `tools` 字段 | 先进入一个会话；`npm run build` 后重装并**重启宿主**（替换已装包必须重启才加载新 JS） |
| 关掉开关之后系统提示还在 | 读到的是旧版插件（`registerSystemPrompt` 的 `text` 还是常量字符串） | `npm run build` 后重装（`file:` 装的是快照），再看 `verify:gating` 的「提示同步」断言 |
| 点「停止引擎」说 `Engine processes were kept: build task … is still running` | 有构建在跑。构建持有子进程和写了一半的输出目录，中途杀掉会留下坏状态 | 等构建结束（`cocos_build { action: "status", taskId }`）再点一次；开关状态不受影响，这只是没杀进程 |
| 点「停止引擎」之后第一次场景操作卡 20–30 秒 | 正常：daemon 被杀光了，这一次调用要冷启动一个新的 | 想避免冷启动就只关开关、不点「停止引擎」（进程保留，随时可用） |
| 「停止引擎」之后引擎进程还在 | 要么回收被构建拒绝了（看面板上有没有 `were kept`），要么匹配到了别的会话的 daemon | `Get-CimInstance Win32_Process -Filter "Name='node.exe'" \| ? CommandLine -like '*start-mcp-server*'` 对照项目路径；`cocos_mcp_status { action: "status" }` 看本会话还有几条 |
| 默认应该隐藏，但某个工作区的会话照样看得到 `cocos_*` 工具 | 三种可能：该工作区在工作台里开过（记录文件里有它的键）；profile patch 写了 `hidden: false`；改的是插件的 bundle patch 而不是 profile 的 patch | 看 `<profile>/cocos-switch.json` 里有没有该工作区的键；`dsh --profile <p> --dump-config \| grep -n -A5 "id: cocos4"` 确认 `hidden` 的值 |
| 升级到 0.1.0 之后，所有工作区都没有 `cocos_*` 工具 | 默认值翻转：0.1.0 起默认隐藏，`/cocos on` 也不再存在 | 打开「Cocos 工作台」，按工作区开一次。没有工作台的宿主（没有 `webServer`）在插件那一行写 `hidden: false` |
| 点开关回 `tools.no-workspace`（409），或者开关下面写着「只在本次运行中有效」 | 前者：tab 保活后 `sid` 已失效，或该会话头上没有 `cwd`——这里**不**退回宿主默认目录，否则会把开关记到别的目录头上。后者：宿主既没有 `profileContext` 服务，也没有 `DSH_PROFILE_DIR` / `DSH_HOME` | 前者：切回该工作区的会话再点一次，`GET /state?sid=` 的 `tools.reason` 里有 Host 给的原因。后者：该选择只在本次进程有效；确认宿主版本，或手动在 profile 目录建 `cocos-switch.json` |
| 装/卸插件后某些插件静默失效 | pnpm reconcile 把 untracked bundle 搬进了 `node_modules/.ignored/`，但它们仍在 `bundles` 里 | 把 `.ignored/` 下各目录 `mv` 回 `node_modules/`；见「安装后必须检查」 |

## License

Released under the [MIT License](LICENSE) © 2026 Luo (WantToSnuggle)
