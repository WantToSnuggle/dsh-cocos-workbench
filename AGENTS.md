## 0. 先搜后读（本仓库强制规则）

接到任何“找代码 / 理解功能 / 改代码”任务，**第一个工具调用必须是 CodeGraph**（本机 CLI 为 `codegraph` 1.6.2，位于 `%APPDATA%\npm`），
禁止先用 LS/Glob/Read 翻文件：

| 场景 | 首选工具 |
|---|---|
| 不知道代码在哪、概念性提问 | `codegraph explore "<问题>" --path "<仓库路径>"`（随后必须关键词 Grep 补查） |
| 已知精确标识符 | `codegraph query <符号> --path "<仓库路径>" --kind function --limit N --json` |
| 错误串 / 正则 | Grep |
| 修改或删除函数、方法、宏 | `codegraph impact <符号> --path "<仓库路径>"`（仅作起点，必须 Grep 复核） |
| 修改或删除文件 | `codegraph node --file "<文件>" --path "<仓库路径>" --symbols-only`（清单用于导航，数量需去重） |
| 追入口、调用链 | `codegraph explore "<入口或调用链问题>" --path "<仓库路径>"` |
| 排查循环依赖、初始化异常 | 循环依赖检查：CodeGraph 无对应能力；初始化流程可用 `codegraph explore` |
| 查数据库 schema、API、配置 | `codegraph explore "<问题>" --path "<仓库路径>"` |
| 检索无结果 | `codegraph status "<仓库路径>" --json`，未索引则 `codegraph init "<仓库路径>"` |

- `codegraph explore` 或 `codegraph query` 命中 1–3 个文件后才允许 Read，且只读相关区段。
- 每次准备调 Read 前自检：**已经搜过了吗？**
- ❌ 反例：Glob 整个仓库后逐个 Read“看看哪个相关”
  ✅ 正例：先 `codegraph explore` 定位 → 关键词 Grep 补查 → 定点 Read → 改前 `codegraph impact` + Grep 复核
- `codegraph query` 可作为精确定位第一步，但命中不等于读完源码；本次函数、struct、宏 3 个符号的 `startLine` 全部正确。
- `codegraph explore` 后必须再补一次关键词 Grep，或直接用核心函数名/宏名 `codegraph query`；USB PD 协议处理问题漏掉 `pd_protocol.c`、`pd_policy.c`，ADC 采样保护问题漏掉 `power.c`、`pe_decode.c`。
- `codegraph impact` 仅作起点，改函数/宏前必须 Grep 补查调用点、宏使用点；`USBPDProtocol` 真实有 3 个调用点（`tcpc.c:101`、`tcpc.c:106`、`pd_protocol.c:1453`），`impact` 只返回 2 条边，漏了 `tcpc.c:101`。
- 条件编译同名定义需结合编译配置判断有效分支；`USBPDProtocol` 的真实现（`pd_protocol.c:179`）和 `#else` 空实现（`pd_protocol.c:1360`）同分返回，且 `pd_protocol.c:1453` 的调用被关联到 1360 的空实现。
- `codegraph node` 的依赖文件计数只作粗略参考，具体文件清单可用于导航；`sys_cfg.h` 报“used by 30 files”，但 `usb.c` 里 include 了两次，实际唯一文件是 29。
- `codegraph init` 同步返回后，用 `codegraph status "<仓库路径>" --json` 确认 `state=complete`；文件变更后执行 `codegraph sync "<仓库路径>"` 增量更新。
- 本仓库当前索引：108 文件（35 JS、72 TS、1 YAML）、4,708 节点、12,857 关系，`state=complete`。
- `src/build/` 是源码目录（构建管理器与传输层），不是构建产物。CodeGraph 默认按目录名跳过
  `build/`，靠 `.gitignore` 里的 `!src/build/` 取反拉回索引——这是 CodeGraph 文档指定的
  opt-in，`codegraph.json` 的 `include` 救不回内置跳过项。这一条对 git 是空操作，但不要删，
  删了 `src/build/` 的 9 个文件就从索引里消失。
- MCP 启动命令：`codegraph serve --mcp --path "<仓库根>"`。
- 索引产物 `.codegraph/`（约 13 MiB）应被 `.gitignore` 忽略，不要提交。

## 0.1 经验文档在 `.agents/`（按症状读，不要一次全读）

`.agents/` 已加入 `.gitignore`，是本机的踩坑经验库，不随仓库发布。
**只在遇到对应症状时读对应那一篇**，索引见 `.agents/README.md`。

| 你正在做什么 | 才去读这篇 |
|---|---|
| 改插件后界面空白、错误条也不见了 | `.agents/dsh-host/slot-error-boundary.md` |
| 组件只在某些状态下才渲染/才报错 | `.agents/dsh-host/snapshot-selector-hook.md` |
| 要写会话消息、填 `source.kind` | `.agents/dsh-host/session-source-kind.md` |
| 改插件页显示名/描述、加多语言 | `.agents/dsh-host/locale-metadata.md` |
| 要挖 DSH 宿主源码、读 `app.asar` | `.agents/dsh-host/asar-extract.md` |
| 命令明明对却报错、执行器异常 | `.agents/toolchain/local-commands.md` |
| 写 `scripts/verify-*.mjs` 回归用例 | `.agents/verification/verify-script-rules.md` |
| 开 AgentTeams、给成员派活 | `.agents/workflow/agent-teams-lessons.md` |
| 提交、推送、发 npm 版本 | `.agents/workflow/publish-pitfalls.md` |

三条贯穿全部的高频教训（够用，不必读全文）：

1. **「没报错」不等于「生效了」。** locale 漏配置、`publishConfig` 不生效、
   `file:` 依赖不刷新——全是静默失效。判断生效只能比字节/比输出/sha256。
2. **异常可能已经被别人吞了。** 面板空白、错误条消失、日志无 warn，
   往往是上游 boundary 或 catch 吃掉了。先找吞的地方，再找抛的地方。
3. **结论要能被负控推翻。** 没跑过负控的「通过」，等同于未验证。

---

# Karpathy behavioral guidelines

Behavioral guidelines to reduce common LLM coding mistakes. Merge with project-specific instructions as needed.

**Tradeoff:** These guidelines bias toward caution over speed. For trivial tasks, use judgment.

## 1. Think Before Coding

**Don't assume. Don't hide confusion. Surface tradeoffs.**

Before implementing:
- State your assumptions explicitly. If uncertain, ask.
- If multiple interpretations exist, present them - don't pick silently.
- If a simpler approach exists, say so. Push back when warranted.
- If something is unclear, stop. Name what's confusing. Ask.

## 2. Simplicity First

**Minimum code that solves the problem. Nothing speculative.**

- No features beyond what was asked.
- No abstractions for single-use code.
- No "flexibility" or "configurability" that wasn't requested.
- No error handling for impossible scenarios.
- If you write 200 lines and it could be 50, rewrite it.

Ask yourself: "Would a senior engineer say this is overcomplicated?" If yes, simplify.

## 3. Surgical Changes

**Touch only what you must. Clean up only your own mess.**

When editing existing code:
- Don't "improve" adjacent code, comments, or formatting.
- Don't refactor things that aren't broken.
- Match existing style, even if you'd do it differently.
- If you notice unrelated dead code, mention it - don't delete it.

When your changes create orphans:
- Remove imports/variables/functions that YOUR changes made unused.
- Don't remove pre-existing dead code unless asked.

The test: Every changed line should trace directly to the user's request.

## 4. Goal-Driven Execution

**Define success criteria. Loop until verified.**

Transform tasks into verifiable goals:
- "Add validation" → "Write tests for invalid inputs, then make them pass"
- "Fix the bug" → "Write a test that reproduces it, then make it pass"
- "Refactor X" → "Ensure tests pass before and after"

For multi-step tasks, state a brief plan:
```
1. [Step] → verify: [check]
2. [Step] → verify: [check]
3. [Step] → verify: [check]
```

Strong success criteria let you loop independently. Weak criteria ("make it work") require constant clarification.

---

**These guidelines are working if:** fewer unnecessary changes in diffs, fewer rewrites due to overcomplication, and clarifying questions come before implementation rather than after mistakes.

**请始终使用简体中文进行回答，包括代码注释也使用中文。** 当已有代码注释是其他语言时：新写的注释仍遵循中文规则，但不翻译已有注释，除非被明确要求。
