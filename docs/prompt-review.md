# 提示词与失败手册评审（t1）

评审对象：`src/prompt.ts`（FAILURE_PLAYBOOK / buildCocosPromptText / MAX_PROMPT_LINES / explainFailure）、`src/env/fixes.ts`、`src/env/doctor.ts`、`src/env/engine.ts`、`src/env/toolchain.ts`、`src/build/manager.ts` + `src/build/outcome.ts`、`scripts/verify-prompt.mjs`，以及安装提示词 `src/client.js:1208-1316`。

**本轮只读**：未修改 `src/` 任何文件。所有改动建议以 old→new 形式给出，可直接施工。

---

## 结论

1. **要改，但改的不是"写得不够多"，而是"指向错了"。** 现手册 8 条里有 3 条（`system-node`、`empty-project`、`path-encoding`）被 prompt 的 `Traps:` 段重复讲了一遍，占掉 4 行；而两轮会话真正卡死的两个坑——**平台未注册（`Unsupported platform`）** 和 **声明构建静默失败（dts-bundler 吞错，exit 0 但无 `cc.d.ts`）**——**一条都没有**，实测 `explainFailure` 对这两类错误全部返回 `undefined`、`failureHint` 返回 `''`。这是最需要补的缺口。

2. **`empty-project` 的 `matches` 确实过宽，已在真实日志上复现假阳性，但假阳性是"条件性"的，不是常态。** 真实构建日志 `F:/c01_game/game/_verify_t2d/temp/builder/log/web-mobile-build-2026-11-29T04-10-28-664Z.log` 第 2 行就是 `[WARN] Build parameter startScene ("") validation failed, … will use default value "7d18…"`，喂给 `explainFailure` 会命中 `empty-project`，于是**一次成功的构建会拿到"去建场景"的修复指令**。但当前真实 `cocos_mcp_status` 输出不会触发：它的 logTail 只保留末 5 行，这条 WARN 已被挤出（实测 `failureHint(真实 status 文本)` = `(no hint)`）。所以它是**潜伏缺陷**：daemon 刚重启后立刻构建、或构建日志更短时就会现形。必须修，且**只收紧正则不够**（见 §2.1）。

3. **`MAX_PROMPT_LINES = 30` 合理，不要提高；当前实测 27 行，余量 3。** 按本提案加 2 条 mode + 1 行安装入口 = 30 行，**仍合法但余量为 0**（`verify-prompt.mjs:105` 与 `:219` 都是 `<=`，31 行才挂）；删掉 2 个空行后 28 行，留 2 行余量。**不要把 30 当成"已经炸了"——它没炸，只是下一个人加一行就炸。**

4. **`Run these in order` 五步流水线对"装环境"场景确实误导，且安装路径在提示词里 100% 缺席。** 实测 prompt 文本对 `cocos_configure_env` / `DSH-Data` / `config.local` / `install` / `platform` / `Unsupported` 全部 `includes() === false`。应补一行，位置放在第 1 步之后、作为新的第 2 步（流水线仍然线性，不破坏"each step needs the one before it"）。

5. **doctor 的修复命令文案基本可执行**：`describeFixLocation`（`src/env/fixes.ts:501-505`）在有 `argv` 时输出 `cd <cwd> && <command>`，实测三条（含空格、含中文）都能被 MSYS bash 直接跑通。但**有两条 note 是事实错误**，必须改：`config.local.json` 缺失那条（`setup:cli` 从不写该文件，且没有它时 `setup:cli` 自己会 throw）与 toolchain 那条（`download-tools.js` 根本不解析 `--force`）。

6. **有三处"该插件自动做、却让模型手改"**：`cocos_configure_env` 成功后 daemon 不重连；半成品 `dist`（缺平台资产）被 `acceptCliCheckout` 当成合法 checkout；native/external 缺失无任何探测。前两条建议插件侧补（有明确施工点），第三条**不建议**做成 error（理由见 §5.3）。

7. **captain 给的 3 条环境实测事实已核对并纳入**：previewUrl 重复段是上游拼的（`src/build/outcome.ts:195` 纯透传、`src/build/manager.ts:383` 纯打印），**不提案改插件拼接**；"daemon 需手动重启"的旧结论不成立，`daemon-crash` 的 `automatic` 文案**保持原样**；`startScene` WARN 的假阳性结论见第 2 条。

---

## 一、基线（改动前必须记录，回归时逐项对比）

| 项 | 实测值 |
| --- | --- |
| `npm run verify:prompt` | **38/38 checks passed** |
| 其中行数断言 | `PASS the probed section still fits the line budget — 27 lines` |
| 条数断言 | `PASS the playbook has all eight modes — 8 modes` |
| fix 全覆盖断言 | `PASS every failure mode is summarised in the section — 8 fixes` |
| 渲染字符数 | 2968 chars（≈ 900 tokens） |
| `npm run verify:doctor` | **本会话 79/96、17 条 FAIL**（会话相关；复核者会话 86/96）。FAIL 全部为既有缺陷或本会话沙箱限制，与本次改动无关；`grep -c "fix:"` = 0，无 `fix:` 字面断言 |

prompt 27 行逐行（`buildCocosPromptText()` 实跑）：

```
 1  ## Cocos Creator 4 (dsh-cocos-workbench)
 2
 3  Project: … Engine: …
 4
 5  Run these in order; each step needs the one before it:
 6  1. cocos_doctor — …
 7  2. cocos_create — …
 8  3. cocos_scene_create | cocos_scene_node | cocos_scene_query — …
 9  4. cocos_build — …
10  5. cocos_preview — …
11
12  Traps:
13  - A scaffolded project has no scene … startScene("") … exit 34 …
14  - Never run Cocos tooling with the system Node … ABI 137 … ABI 141 …
15  - Paths may contain spaces and Chinese characters …
16
17  When it breaks, the cause is almost always one of these — …
18-25  FAILURE_PLAYBOOK 8 条（每条 1 行）
26
27  The MCP server exposes ~105 scene and asset tools …
```

空行 5 个：`2, 4, 11, 16, 26`。

---

## 二、逐条提案（old → new）

### 2.1 P0｜`empty-project` 假阳性：三处联动改，缺一不可

**实测证据**（用 `lib/prompt.js` 直接跑）：

| 输入 | 当前结果 | 期望 |
| --- | --- | --- |
| `Build parameter startScene("") validation failed`（真实 exit 34） | `empty-project` ✅ | `empty-project` |
| `[WARN] Build parameter startScene ("") validation failed, … will use default value "7d18…"` | `empty-project` ❌ **假阳性** | `(none)` |
| `build succeeded: startScene=db://assets/Main.scene` | `empty-project` ❌ **假阳性** | `(none)` |
| `Build parameter mainBundleCompressionType (merge_dep) validation failed, …` | `(none)` ✅ | `(none)` |
| `Build parameter scenes ([]) validation failed, Scenes is empty, …` | `(none)` ✅ | `(none)` |
| `√ Build completed successfully for web-mobile in 6 s` | `(none)` ✅ | `(none)` |

**单独收紧正则无效**：实测 `/startScene\s*\(\s*["']{2}\s*\)\s*validation failed/i` 仍然匹配那条 WARN（WARN 行里就是 `startScene ("") validation failed`）。必须同时"逐行扫描 + 丢弃 `will use default value` 行"。

#### 改动 1：`src/prompt.ts:105` 收紧正则

old
```ts
    matches: /startScene|validation failed for build parameters/i,
```
new
```ts
    // Deliberately narrow: `startScene ("") validation failed` is ALSO the text of a
    // benign `[WARN] … will use default value` fallback that Cocos emits on every
    // successful build, so the loose `/startScene/` form accused good builds.
    matches: /startScene\s*\(\s*["']{2}\s*\)\s*validation failed/i,
```

#### 改动 2：`src/prompt.ts:245-250` `explainFailure` 改逐行 + 跳过可预期回退行

old
```ts
export function explainFailure(text: string): FailureMode | undefined {
  for (const mode of FAILURE_PLAYBOOK) {
    if (mode.matches?.test(text) === true) return mode
  }
  return undefined
}
```
new
```ts
export function explainFailure(text: string): FailureMode | undefined {
  // Scan line by line instead of testing the whole blob: status output mixes a
  // benign `[WARN] … will use default value` fallback with an unrelated real
  // failure, and one `test()` over the blob lets either one speak for the other.
  const lines = text
    .split(/\r?\n/)
    // Cocos reports parameter fallbacks as WARN + "will use default value" and then
    // builds fine. Those lines are never a failure, whatever parameter they name.
    .filter((line) => !/will use default value/i.test(line))
  for (const mode of FAILURE_PLAYBOOK) {
    if (mode.matches === undefined) continue
    if (lines.some((line) => mode.matches!.test(line))) return mode
  }
  return undefined
}
```

#### 改动 3：`src/tools/mcp-tools.ts:130` 与 `:419` 都换成换行拼接（**两个调用点，漏一个就新增静默丢错**）

`failureHint` 的三个调用点里，有两个是**空格拼整串**，必须一起改：

old（`src/tools/mcp-tools.ts:130`，`cocos_mcp_status` 的 render）
```ts
      const hint = failureHint(lines.join(' '))
```
new
```ts
      // Newline, not space: explainFailure scans line by line, and a single-line blob
      // would make one logTail entry's WARN accuse a successful status.
      const hint = failureHint(lines.join('\n'))
```

old（`src/tools/mcp-tools.ts:419`，`cocos_mcp_call` 失败的 render）
```ts
        const hint = failureHint(`${value.reason ?? ''} ${value.text}`)
```
new
```ts
        // Same reason as the status render above: keep the boundary between the
        // transport reason and the payload text, so the line filter cannot discard
        // a real error just because it shared a line with a benign WARN.
        const hint = failureHint([value.reason ?? '', value.text].filter((s) => s !== '').join('\n'))
```

**为什么 `:419` 必须一起改（原稿漏了，是 t4 复核发现的 F7）**：`${value.reason ?? ''} ${value.text}` 把 reason 与整段 payload 用**一个空格**拼成单行。改完 `explainFailure` 后它按行过滤 `will use default value`，于是**只要 payload 里出现一条 Cocos 参数回退 WARN，与它同处一行的真实错误就会被整行丢弃**——这是从"误报"变成"漏报"，比原来更糟。必须先把行边界建立起来（`join('\n')`），逐行过滤才是安全的。

**修正原稿的判断**：§3.4 表里原写 `mcp-tools.ts:419`「错误文本通常单行，**行为不变**」——**这条判断是错的**。`value.text` 是 MCP 服务器返回的原始文本，完全可能是多行（构建日志、stack trace），拼接后是一行。所以 `:419` **不是行为不变，而是必须改**。三个调用点的正确结论见下面修正后的 §3.4 表。

**回归验证（已实跑，6 个用例全对）**：`WARN only` → `(none)`；`真实 exit 34 行` → `empty-project`；`status joined-nl`（含 WARN + success 行）→ `(none)`；`status joined-space` → `(none)`；`genuine + reason` → `empty-project`；`startScene=db://assets/Main.scene` 成功回显 → `(none)`。且 `scripts/verify-prompt.mjs:182-185` 的 `explainFailure('Build parameter startScene("") validation failed')?.id === 'empty-project'` **仍然 PASS**。

**残留风险（须写入代码注释）**：`will use default value` 过滤是**按行整行丢弃**，所以如果某天一条真实的 exit-34 错误与一条 WARN 被拼进**同一行**，它会被一起丢掉。`src/tools/mcp-tools.ts:130` 改成 `join('\n')` 正是为了杜绝这种拼行；`src/tools/build-tools.ts:235` 的 `[errorLine, reason].filter(Boolean).join(' ')` 仍是空格拼接，但那里只在**失败**分支触发、且两段都是失败信息，不会出现 WARN，可接受（若追求彻底，可一并改成 `join('\n')`）。

**补充判断（captain 问的第 3 点）**：`mainBundleCompressionType (merge_dep)` 与 `scenes ([])` 两条 WARN **本来就不匹配任何 mode**（实测 `(none)`），不需要为它们做任何处理；**唯一的过宽点是 `empty-project`**。另外 `src/build/outcome.ts:295-311` 的 `cliFailureLine` 第二遍扫描里 `^Build parameter .*validation failed` 理论上会先命中 WARN 行，但第一遍 `^Failed to build project:` 优先级更高且实测构造用例返回 `undefined`，**风险低，本次不改**（记入 §4 观察项）。

---

### 2.2 P0｜新增 mode：`platform-unregistered`（两轮会话真正卡死的第一坑）

**现状**：实测 `explainFailure('Unsupported platform web-mobile for build command!')` → `undefined`，`failureHint` → `''`。这条错误没有任何识别路径。

**因果链（源码已核到根）**：

- `cocos-cli-main/src/core/builder/index.ts:71-72`
  `if (!pluginManager.checkPlatform(platform)) throw new Error(\`Unsupported platform ${platform} for build command!\`)`
- `src/core/builder/manager/plugin.ts:354-361` `checkPlatform(platform) { try { return !!platform && !!this.platformConfig[platform].platformType } catch { return false } }`
- `plugin.ts:288-300` `init()` 扫 `pluginRoots = [join(__dirname,'../platforms'), join(GlobalPaths.workspace,'packages/platforms')]`（`plugin.ts:80-83`），`GlobalPaths.workspace = join(__dirname,'..')`（`src/global.ts:36`）= **`dist/`**
- 每个平台目录需 `package.json.contributes.builder.register` 为真且 `require(join(root, builder.config))` 可加载（`plugin.ts:192-210`）
- `workflow/build-platform-assets.js` 才把 `['package.json','static','dist']` 复制进 `dist/core/builder/platforms/<p>/`
- `workflow/build-clear.js` = `fse.emptyDir(join(__dirname,'..','dist'))` → **`npm run build` 先清空 dist，中途失败就留下"有 `dist/cli.js`、无平台资产"的半成品**

**重要纠正（推翻上一轮会话的猜测）**：`dist/package.json` 与 `dist/static` 缺失是**上游 build 的正常形态**，与 `Unsupported platform` **无因果**。实测两个 checkout：

| 项 | `D:\DSH-Data\cocos\cocos-cli-main` (0.2.0-beta.3) | `F:\c01_game\cocos\cocos-cli-main` (0.2.0-beta.2) |
| --- | --- | --- |
| `dist/package.json` | **NO** | **NO** |
| `dist/static` | **NO** | **NO** |
| `dist/core/builder/platforms/` 目录数 | 12 | 13（多 `types`） |
| `web-mobile/` 内容 | `dist i18n package.json scripts src static` | 同左 |

→ **不要把"补 `dist/package.json` / `dist/static`"写进任何 fix 文案**，那是错误方向。

#### 新增 mode（插在 `src/prompt.ts:139` `path-encoding` 之后、`]` 之前）

```ts
  {
    id: 'platform-unregistered',
    symptom: '`Unsupported platform <id> for build command!`',
    cause: 'The CLI `dist` is a partial build: `dist/core/builder/platforms/<id>/package.json` is '
      + 'missing, so the platform never registers. `npm run build` empties `dist` first, so an '
      + 'interrupted CLI build leaves exactly this state.',
    fix: 're-run `npm run build` in the cocos-cli checkout (or `npm run build:platform-views` to '
      + 're-emit only the platform assets), then build again',
    automatic: 'Nothing yet — `cocos_doctor` suggests `build:platform-views` when one of the '
      + '`CLI_PLATFORMS` ids (PLATFORMS ∪ KNOWN_BUILD_PLATFORMS) has no `package.json` under '
      + '`dist/core/builder/platforms/`.',
    matches: /Unsupported platform \S+ for build command/i,
  },
```

#### 配套 doctor 文案：`src/env/fixes.ts` 新增分支（放在 Toolchain 段之前，约 `:464`）

```ts
  // ── CLI platform assets ─────────────────────────────────────────────────
  // `npm run build` empties dist before it rebuilds it, so an interrupted build
  // leaves a dist that still has dist/cli.js (acceptCliCheckout accepts it) but no
  // platform packages — and every build then dies with "Unsupported platform".
  const missingPlatforms = cliRoot === null ? [] : missingPlatformPackages(cliRoot)
  if (missingPlatforms.length > 0) {
    fixes.push(fix(
      `The CLI dist at ${cliRoot} has no platform package for ${missingPlatforms.join(', ')}. `
      + '`npm run build` empties dist before rebuilding it, so an interrupted CLI build leaves this '
      + 'exact state, and every build then fails with "Unsupported platform <id> for build command!".',
      cliRoot,
      'build:platform-views',
      `${NPM_NOTE} This re-emits only the platform assets; run the full \`npm run build\` if other `
      + 'dist output is missing too. Re-running is safe: the build clears dist first.',
    ))
  }
```
（`missingPlatformPackages(cliRoot)` 的判据见下方「判据修正」——**不要**直接扫 `dist/core/builder/platforms/*/` 断言 `package.json` 存在，那会在健康机器上误报。）

##### 判据修正（t4 复核发现，原判据是错的）

**错误判据**：扫 `dist/core/builder/platforms/*/` 下每个目录、断言 `package.json` 存在。
**实测反例**：在 `D:\DSH-Data\cocos\cocos-cli-main`（0.2.0-beta.3，健康）上跑该判据返回 `["native-common","web-common"]` —— 一个健康 checkout 会被判成"缺平台"，doctor 会对着正常环境喊 `npm run build:platform-views`。

**根因**：`dist/core/builder/platforms/` 下有 12 个目录，其中 `native-common` 与 `web-common` **不是平台**，是辅助目录：
- `web-common/` 只有 `publish.js` / `upload.js` / `utils.js`
- `native-common/` 只有 `hooks.js` / `index.js` / `type.js` / `native-utils/` / `pack-tool/`
- 它们不参与 `checkPlatform`，本来就没有 `package.json`。

**正确判据**：只对**真正注册的平台**判定。平台清单有两个上游来源，必须取并集：

1. `cocos-cli-main/src/core/builder/share/platforms-options.ts:15-20` 的 `PLATFORMS`
   （= `NATIVE_PLATFORM`（`:4-12`：`android` / `google-play` / `ios` / `windows` / `mac` / `ohos` / `harmonyos-next`）+ `web-desktop` + `web-mobile`），共 **9** 个；
2. **`huawei-agc` 不在这里，但它是一个真平台**——`cocos-cli-main/src/mcp/hooks/builder.hook.ts:6`：
   ```ts
   const KNOWN_BUILD_PLATFORMS = ['web-desktop', 'web-mobile', 'android', 'ios', 'windows', 'mac', 'ohos', 'harmonyos-next', 'google-play', 'huawei-agc'];
   ```
   实测 `dist/core/builder/platforms/huawei-agc/package.json` 的 `contributes.builder = { register: true, platform: 'huawei-agc', config: './src/config', hooks: './src/hooks' }`，**它会被 `PluginManager` 注册、也能被 `cocos_build` 直接构建**（`src/api/builder/schema.ts:313` 有 `z.literal('huawei-agc')`）。

**所以平台清单是 10 个，不是 9 个**。原稿说「`huawei-agc` 是派生产物、不参与判定」是**错的**——它只是不在 `PLATFORMS` 数组里（那个数组决定**界面排序**），但它是可构建平台；漏掉它就意味着"`huawei-agc` 资产缺失永远报不出来"。

```ts
/** The platform ids the CLI actually registers: the union of
 *  `share/platforms-options.ts:15-20` (PLATFORMS — UI ordering, 9 ids) and
 *  `mcp/hooks/builder.hook.ts:6` (KNOWN_BUILD_PLATFORMS — adds `huawei-agc`).
 *  `native-common` / `web-common` / `types` are helper directories that
 *  legitimately have no package.json, so a blind readdir would accuse a healthy
 *  checkout. Keep this list in sync if the CLI adds a platform. */
const CLI_PLATFORMS = [
  'android', 'google-play', 'ios', 'windows', 'mac', 'ohos', 'harmonyos-next',
  'web-desktop', 'web-mobile', 'huawei-agc',
] as const

function missingPlatformPackages(cliRoot: string): string[] {
  const root = join(cliRoot, 'dist', 'core', 'builder', 'platforms')
  if (!isDirectory(root)) return []          // 没有 platforms 目录 = 另一种坑，不在这里报
  return CLI_PLATFORMS.filter((id) => !isFile(join(root, id, 'package.json')))
}
```

**删掉原稿的兜底**：原稿写「全部缺失时返回 `['web-mobile']` 兜底，避免空数组导致分支不触发」——**必须删**。理由：①`[]` 是"健康"的正确表示，兜底会把健康判成有病；②真正的"整个 platforms 目录都没了"由 `!isDirectory(root)` 提前 return `[]` 处理，不该伪装成缺 web-mobile；③如果确实想覆盖"全缺"，正确的表达是 `CLI_PLATFORMS` 全部命中——上面这版代码天然就会返回全部 10 个，不需要额外分支。

**验证方式（已实跑）**：

```bash
cd D:/DSH-Data/cocos/cocos-cli-main
node -e "const fs=require('fs'),path=require('path');const root='dist/core/builder/platforms';
const dirs=fs.readdirSync(root).filter(d=>fs.statSync(path.join(root,d)).isDirectory());
console.log('naive:',dirs.filter(d=>!fs.existsSync(path.join(root,d,'package.json'))));
const P=['android','google-play','ios','windows','mac','ohos','harmonyos-next','web-desktop','web-mobile','huawei-agc'];
console.log('platforms-only:',P.filter(p=>!fs.existsSync(path.join(root,p,'package.json'))));"
```

实测输出：
```
naive: [ 'native-common', 'web-common' ]      ← 错误判据，健康机器误报
platforms-only: []                            ← 正确判据，健康机器不报
```

**负控（证明这条判据在该报的时候确实会报）**：在临时 fixture 里删掉 `web-mobile/package.json`，其余 9 个平台保留，同一判据返回：

```
negative control (web-mobile package.json missing): ["web-mobile"]   ← 该报就报，不是永远返回 []
```

这条负控很重要：`[]` 既是"健康"也可能是"判据写坏了永远不报"。**新判据必须配一条负控**，否则无法区分这两种情况（这也是 `scripts/verify-install-root.mjs` D 组负控的同一套思路）。

**逐目录的 `register` 实测（D 盘，12 个目录）**：

| 目录 | `package.json` | `contributes.builder.register` | 参与判定 |
| --- | --- | --- | --- |
| `android` / `google-play` / `harmonyos-next` / `ios` / `mac` / `ohos` / `windows` / `web-desktop` / `web-mobile` | 有 | `true` | ✅ |
| `huawei-agc` | 有 | `true` | ✅ **（原稿漏了）** |
| `native-common` | **无** | — | ❌ 辅助目录（`hooks.js`/`index.js`/`type.js`/`native-utils/`/`pack-tool/`） |
| `web-common` | **无** | — | ❌ 辅助目录（`publish.js`/`upload.js`/`utils.js`） |

**再补一条交叉校验**：`CLI_PLATFORMS` 之外的目录应是**已知辅助目录的白名单子集**。实测两个 checkout 差集并不相同：

| checkout | 目录数 | `CLI_PLATFORMS` 之外的目录（差集） |
| --- | --- | --- |
| `D:\DSH-Data\cocos\cocos-cli-main` (0.2.0-beta.3) | 12 | `native-common`, `web-common` |
| `F:\c01_game\cocos\cocos-cli-main` (0.2.0-beta.2) | 13 | `native-common`, `types`, `web-common` |

所以**不能**写"差集恒等于两个"——F 盘多一个 `types`（纯类型目录，无 `package.json`）。正确写法是把 `{native-common, types, web-common}` 作为白名单常量，断言**差集 ⊆ 白名单**；若某天出现白名单外的新成员，说明上游 CLI 加了平台而 `CLI_PLATFORMS` 没跟上——此时应报"插件常量过期"而不是"CLI 缺资产"。这条建议写进 `verify-doctor.mjs` 作为一条新断言，防止上游升级后插件静默失效（漏判一个真实平台 = 永远报不出那个平台的缺资产；`huawei-agc` 就是这么被漏掉的）。

**为什么不用 `checkPlatform` 的运行时结果做判据**：`checkPlatform` 需要 `PluginManager.init()` 完成，插件侧没有 CLI 的运行时实例；只能静态读目录。所以常量表 + 白名单交叉校验是唯一可行的近似。

**落点汇总**：prompt = `src/prompt.ts` FAILURE_PLAYBOOK 新增第 9 条；doctor = `src/env/fixes.ts` 新增 `build:platform-views` 修复项（`cwd` 必须是 **CLI** checkout，脚本只在 CLI 里存在）。

---

### 2.3 P0｜新增 mode：`declaration-silent`（声明构建"报错但成功"）

**现状**：实测 `explainFailure('Input file ["bin/.declarations/cc.d.ts"] not found.')` → `undefined`。

**根因（已定位到 `catch`）**：`engine-src/node_modules/@cocos/ccbuild/modules/dts-bundler/lib/index.js` 把整个 gift 打包段包在 `try { … } catch (error) { console.error(error); return false; } finally { … }`（`:329-337`）。**只 `console.error`、不 throw、不改退出码** → `npm run build:declaration` 可能"退出码 0 但 `.declarations/` 里没有产物"。这解释了为什么必须按**产物存在性**判定（插件 `requiredFiles` 已经是这么做的，方向正确）。

#### 新增 mode

```ts
  {
    id: 'declaration-silent',
    symptom: '`npm run build:declaration` prints an `Input file … not found.` error but exits 0, and '
      + '`bin/.declarations/cc.d.ts` never appears',
    cause: 'The declaration bundler catches its own failure and only logs it, so the npm script still '
      + 'exits 0. The exit code cannot be trusted here — only the artefacts can.',
    fix: 'check `bin/.declarations/cc.d.ts` and `cc.editor.d.ts` exist; if not, run '
      + '`npm run build:declaration` in the engine checkout and read its stderr, then call `cocos_doctor`',
    automatic: '`cocos_doctor` reports missing declarations from `requiredFiles`, so the gap surfaces '
      + 'there even though npm exited 0.',
    matches: /Input file .* not found\./i,
  },
```

**为什么不用 `gift.bundle` 做匹配串**：`gift.bundle` 是 `@cocos/tfig` 的**函数调用点**（`engine-src/node_modules/@cocos/ccbuild/modules/dts-bundler/lib/index.js:293`：`const giftResult = gift.bundle({`），不是错误文案——拿它做 `matches` 会命中正常 stack trace 里的调用帧。`@cocos/tfig` 真实抛出的错误串只有三类：`Input file ${inputs} not found.`（`build/gift.js:49`）/ `'entries' is not specified.`（`:89`）/ `Entry ${entryModuleName}: ${entryModuleId} is not found.`（`:136`）。其中只有第一类能唯一指向"声明构建失败"，所以 `matches` 只取 `Input file … not found.`。**不要**用 `@cocos/tfig` 或裸 `is not found.` 做匹配（前者会命中正常 stack trace，后者会命中 `Entry cc:3d: is not found.` 这类无关行）。上一轮会话里的字面串 `gift.bundle 找不到 d.ts` 是对话中的转述、源码里不存在该文案，无法复现，**不能进 `matches`**。

#### 配套 doctor 文案：补一句「exit code 0 不代表成功」【已落地】
`missing.declarations` 分支（`src/env/fixes.ts:444-452`）已经存在，且 note 已正确写明"Run it in the ENGINE checkout (cocos-creator), not in cocos-cli: the script exists only there"（实测 CLI 的 `package.json` 里确实没有 `build:declaration`）。只需在 problem 文案里补一句"exit code 0 不代表成功"。

> **落地状态（0.0.3 已验证）**：`src/env/fixes.ts:445-447` 的 problem 现在是
> `` `The engine at ${engineRoot} is missing TypeScript declarations: ${…}. The declaration bundler logs its own failures without failing the npm script, so exit code 0 proves nothing here.` ``
> （注意实际措辞是 `missing TypeScript declarations`，不是本文早期稿的 `missing declaration output`）。
> 由 `scripts/verify-doctor.mjs` 的 `half-engine: the missing declarations point at build:declaration and warn that exit 0 proves nothing` 钉住：断言 `runsIn(...)` **且** `/exit code 0 proves nothing/.test(fix.problem)`。
> 负控实测：删掉该句 → 86/96 变 85/96 且只有这一条翻红；还原后回 86/96。

old（`src/env/fixes.ts:444-452` 的 problem 部分，改前）
```ts
      `The engine at ${engineRoot} is missing TypeScript declarations: ${…}.`,
```
new（已落地）
```ts
      `The engine at ${engineRoot} is missing TypeScript declarations: ${…}. The declaration bundler `
      + 'logs its own failures without failing the npm script, so exit code 0 proves nothing here.',
```

**为什么必须按产物判定**：`@cocos/ccbuild` 的 dts-bundler 在 `catch` 里只 `console.error` 不 `throw`，所以 `npm run build:declaration` 可以在**没有任何产物**的情况下以 exit 0 结束。exit code 在这一步是**反指标**。

---

### 2.4 P1｜`src/env/fixes.ts` 两条事实错误的文案（必须改）

#### (a) `config.local.json` 缺失 → `setup:cli`（`src/env/fixes.ts:322-331`）

**实测证伪**：`cocos-cli-main/workflow/setup-dev.js` 全文 35 行，`grep -n "writeFile\|writeJson\|mkdir"` **结果为空**，第 11 行只在报错文案里提到 `config.local.json`。它**从不写该文件**。更糟：没有 `config.local.json` 时 `resolveEnginePath` 回落 `packages/engine`，而源码 checkout 没有该目录 → `setup-dev.js` 自己会 `throw`。**这条 fix 是自相矛盾的**（让模型跑一个注定失败的脚本，并承诺一个它不会做的副作用）。

old
```ts
  if (!snapshot.cli!.configLocal.present) {
    fixes.push(fix(
      'The CLI has no config.local.json, so it has no local engine pointer and will only look in '
      + 'packages/engine (which a source checkout does not have).',
      cliRoot,
      'setup:cli',
      `${NPM_NOTE} This writes config.local.json from the interactive setup defaults; `
      + 'alternatively create it by hand as {"enginePath": "<relative path to the engine>"}.',
    ))
  }
```
new
```ts
  if (!snapshot.cli!.configLocal.present) {
    // `setup:cli` does NOT write this file (workflow/setup-dev.js only reads it), and it
    // throws when the engine it points at is missing — so suggesting it here is both
    // wrong and self-defeating. The file is one line of JSON; say so and stop.
    fixes.push({
      problem: 'The CLI has no config.local.json, so it has no local engine pointer and will only '
        + 'look in packages/engine (which a source checkout does not have).',
      cwd: cliRoot,
      command: [
        `Create ${join(cliRoot, 'config.local.json')} with:`,
        '',
        '  { "enginePath": "<path to the engine checkout, relative to the CLI root>" }',
        '',
        'The path is resolved against the CLI root, not the process cwd. No npm script writes this '
        + 'file: `setup:cli` only reads it.',
      ].join('\n'),
    })
  }
```
（`src/env/fixes.ts:20` 目前只引入 `import { dirname } from 'node:path'`，**没有 `join`**。两个选择：把该行改成 `import { dirname, join } from 'node:path'`（推荐），或直接用 `` `${cliRoot}\\config.local.json` `` 字符串拼接。前者更安全——`cliRoot` 可能以 `/` 结尾。）

#### (b) toolchain → `-- --force`（`src/env/fixes.ts:471-477`）

**实测证伪**：`cocos-cli-main/workflow/download-tools.js` 里 `--force` **完全不被解析**——全文只有 `process.argv.includes('--minimal')`（`:146`）与 `fs.rmSync(..., { force: true })`（`:291`）。`--force` 只由 `setup-dev.js:18` 的 `const forceArgs = force ? ['--force'] : []` 转发给 `compiler-engine.js` 与 `download-tools.js`，后者收到后**直接忽略**。跳过逻辑在 `:373-382`：目录存在且 manifest url 未变 → 跳过。要强制重下只能删目录或删 manifest 条目。

old
```ts
      `${NPM_NOTE} Downloads roughly 500 MB on a cold cache; add -- --force to re-download intact entries.`,
```
new
```ts
      `${NPM_NOTE} Downloads roughly 500 MB on a cold cache. Entries that already exist are skipped: `
      + 'delete the offending directory under `static/tools` (or its `manifest.json` entry) to force a '
      + 're-download — `download-tools` does not accept a --force flag.',
```

#### (c)（P2，可不做）`setup:cli` 的 note 本身是对的
`src/env/fixes.ts:327` 说 "it downloads the toolchain too" —— 实测 `setup-dev.js:26` 确实调用 `download-tools.js`，**这条文案正确，不要改**。

---

### 2.5 P1｜prompt 补安装入口（回答第 3 问）

**问题**：`Run these in order` 五步是纯"建项目"流水线。装环境场景下模型要先 `cocos_configure_env`，而这个词在 prompt 里**一次都没出现**（实测 `includes('cocos_configure_env') === false`）；`DSH-Data`、`config.local` 同样缺席。第一轮会话就是在这个空白里靠人肉试错的。

**改法**：把它做成第 2 步（线性顺序仍然成立：doctor 探不到 → configure → create → scene → build → preview），并同步把末尾"the five steps above"改成"the six steps above"。

old（`src/prompt.ts:174-180`）
```ts
    'Run these in order; each step needs the one before it:',
    '1. cocos_doctor — Node ABI, CLI, engine, toolchain. Run it first whenever anything fails.',
    '2. cocos_create — scaffold a project; it also creates the start scene.',
    '3. cocos_scene_create | cocos_scene_node | cocos_scene_query — build the scene graph.',
    '4. cocos_build — asynchronous (web-mobile by default); returns a task id and pushes the result '
      + 'back into the conversation.',
    '5. cocos_preview — serve the build output at a local URL.',
```
new
```ts
    'Run these in order; each step needs the one before it:',
    '1. cocos_doctor — Node ABI, CLI, engine, toolchain. Run it first whenever anything fails.',
    '2. cocos_configure_env — only when step 1 found no CLI or no engine: pass the two checkouts. A '
      + 'fresh install lives under `DSH-Data\\cocos` (`cocos-cli-main` + `engine-src`); the CLI reads '
      + '`enginePath` from its own `config.local.json`.',
    '3. cocos_create — scaffold a project; it also creates the start scene.',
    '4. cocos_scene_create | cocos_scene_node | cocos_scene_query — build the scene graph.',
    '5. cocos_build — asynchronous (web-mobile by default); returns a task id and pushes the result '
      + 'back into the conversation.',
    '6. cocos_preview — serve the build output at a local URL.',
```
old（`src/prompt.ts:196`）
```ts
    'The MCP server exposes ~105 scene and asset tools that are NOT registered here. When the five '
```
new
```ts
    'The MCP server exposes ~105 scene and asset tools that are NOT registered here. When the six '
```

**注意**：`scripts/verify-prompt.mjs:107-118` 只断言 5 个工具名 `includes`，**不校验编号**，所以重编号安全。

---

### 2.6 P0｜行数预算与压缩方案（回答第 2 问）

| 方案 | 行数 | 余量 | 结论 |
| --- | --- | --- | --- |
| 现状 | 27 | 3 | — |
| +2 条 mode（§2.2 §2.3） | 29 | 1 | 可行 |
| +2 条 mode + 1 行安装入口（§2.5） | **30** | **0** | 仍可通过（断言是 `<=`），但**零余量**：再加 1 行就是 31，才真的挂 |
| **推荐：上面全部 + 删 2 个空行** | **28** | **2** | ✅ |

**阈值语义（t4 复核修正）**：`scripts/verify-prompt.mjs:105` 与 `:219` 都是 `lines.length <= MAX_PROMPT_LINES`，所以 **30 行是合法值，31 行才挂**。原稿写"30 触顶，下次加坑必炸"是错的——准确说法是"30 行时余量为 0，任何再增 1 行都会立刻变成 31 而失败"。这仍然是不该停的状态：余量 0 意味着下一个人加一行就撞墙，且撞墙时才会发现，所以推荐压到 28。

**删哪 2 个空行**：`src/prompt.ts:181`（`''`，即 `Traps:` 之前那个）与 `src/prompt.ts:191`（`''`，即 `When it breaks` 之前那个）。保留 `:171`（Project 之后）、`:173`（Project 段之后）、`:195`（末段之前）——它们承担真正的段落分隔作用。删后结构：

```
 1  标题
 2  (空)
 3  Project / Engine
 4  (空)
 5  Run these in order
 6-11 六步
12  Traps:
13-15 三条 trap
16  When it breaks …
17-26 十条 mode
27  (空)
28  105 工具段
```

**为什么不提高 `MAX_PROMPT_LINES`**：这段文本通过 `registerSystemPrompt`（`src/prompt.ts:222-233`）注入**每一个** Cocos 会话的 system prompt，是每轮的固定开销。27 行 ≈ 900 tokens 已经接近"值得占用的上限"；提高到 34 只会让它单调增长，且 `verify:prompt` 的行数断言是唯一挡住膨胀的闸门。**正确方向不是加行，而是把"修复命令全文"下沉到 `failureHint` / doctor 输出（那里按需出现），prompt 里每条只留 symptom + fix 一行。**

**更激进的可选方案（P2，本次不做）**：`Traps:` 段（4 行）与 playbook 三条重复——`startScene` 重复 `empty-project`、system Node 重复 `system-node`、路径编码重复 `path-encoding`。删掉 `Traps:` 可再省 4 行（→24 行），但需要改 3 条 mode 的文本以满足 `verify-prompt.mjs` 的 `startScene("")` / `exit 34` / `system Node` / `ABI 137` / `ABI 141` / `spaces and Chinese characters` 六个字面断言，回归面明显更大。**建议作为后续独立改动**，不要与本次混做。

---

### 2.7 P1｜`cocos_configure_env` 成功后 daemon 不重连（回答第 5 问，第 1 条）

**事实**：`src/daemon/manager.ts:261-285` `ensureRunning` 在 `#state === 'ready' || 'busy'` 时**直接复用现有 client，不会因为环境变了而重连**；`src/tools/configure-env-tools.ts` 里只有 `clearEnvironmentCache()` + `resolveEnvironment()`，**没有任何 daemon 调用**；`DaemonRegistry.stopAll()` 只在插件 dispose 时触发。

**后果**：模型刚用 `cocos_configure_env` 指对了新 checkout，下一次 `cocos_scene_*` / `cocos_build` 仍然打到**按旧路径启动的 daemon**，报出的错误与真实环境不符——这正是上一轮"补完文件还得手动重启 daemon"的观感来源。**但注意**：captain 实测的"构建完成后 daemon busy→ready 自动完成、restarts 0"是**另一件事**（`daemon-crash` 那条的 `automatic` 描述，实测与真实行为一致，**不改**）。两件事必须分开写进文档，别再混为一谈。

**建议改法（插件自动做，不让模型手改）**：

old（`src/tools/configure-env-tools.ts` 中 `configureEnvironment(...)` 调用之后）
```ts
  clearEnvironmentCache()
  const snapshot = await resolveEnvironment()
```
new
```ts
  clearEnvironmentCache()
  // Every daemon was spawned with the OLD paths (see CocosDaemon args: cliPath + project).
  // Keep reusing them and the next scene/build call reports errors from a checkout the user
  // already replaced — which is how "I fixed the paths and it still fails" starts.
  await daemons.stopAll()
  const snapshot = await resolveEnvironment()
```
（`stopAll()` 已存在于 `src/daemon/manager.ts:696-731` 一带；`cocos_mcp_status` 下次调用会按需重启。若不愿付出冷启动 30-40s 的代价，退化方案：给 daemon 记 `cliRoot` 指纹，`ensureRunning` 时比对不一致就 `restart()`。）

---

### 2.8 P1｜半成品 `dist` 应被 doctor 发现，而不是靠模型手补（回答第 5 问，第 2 条）

`acceptCliCheckout`（`src/env/cli.ts:99-105`）只验 `dist/cli.js`（`CLI_MARKER = join('dist','cli.js')`，`src/env/cli.ts:59`），注释（`:92-97`）明说 "`dist/cli.js` is the only file that must exist"。**这个判定本身是对的**（`cocos_find_env` / 场景工具都不需要平台资产），**不要改成 reject**——否则一个只想用 scene 工具的用户会被判成"环境不可用"。

**正确做法**：把它降级为 doctor 的**软提示**（即 §2.2 的 `missingPlatformPackages` 分支），只在 `cocos_doctor` 输出里出现一行 `fix: cd <cli> && npm run build:platform-views`。这样既能让模型在 `Unsupported platform` 之前就看到病因，又不会误伤合法 checkout。

---

### 2.9 P2｜安装提示词 `src/client.js:1208-1316` 的缺口（可选，但价值高）

`buildInstallPrompt` 的步骤 5（`:1264`）只有 `npm install` + `npm run build` + 五产物 + 两条兜底（`compiler:engine` / `build:declaration`）。**缺三样**，且三样都在这轮真实踩过：

1. **平台资产**：没有提 `npm run build:platform-views`，也没提"`npm run build` 先清空 `dist`，中断即留下半成品 → `Unsupported platform`"。
2. **声明构建的静默失败**：没有提"退出码 0 不代表 `cc.d.ts` 生成成功，要按产物判定"。
3. **native/external**：完全没有提。`engine-src` 的 `postinstall`（`node scripts/spread-pal.cjs && … && npm run build:declaration && …`）不包含 `update:native-external`，而 codeload zip 不含 submodule。

建议在步骤 5 之后追加一段（纯 guidance，不新增工具）：

```md
### 步骤 5.1：三个容易静默失败的检查（都按产物判定，不看退出码）

1. 平台资产：`cocos-cli-main/dist/core/builder/platforms/web-mobile/package.json` 必须存在。
   缺失 → 在 cocos-cli-main 跑 `npm run build:platform-views`（`npm run build` 会先清空 `dist`，
   中途失败就留下这个状态，之后所有构建报 `Unsupported platform web-mobile for build command!`）。
2. 声明产物：`engine-src/bin/.declarations/cc.d.ts` 与 `cc.editor.d.ts` 必须存在。
   缺失但 npm 退出码是 0 → 说明声明打包器吞了错（它只 console.error），重跑
   `npm run build:declaration` 并看 stderr。
3. native/external：只有要编原生时才需要。codeload zip 不含 submodule，
   `engine-src/native/external/` 会只剩 `emscripten` 一项。
   不要用 `npm run update:native-external`：`native/external-config.json` 只有 `from.checkout`
   没有 `version`，脚本会拿 `tags/undefined` 去 `git rev-parse`，且仓库地址是 SSH 的
   `git@github.com:cocos-creator/cocos2d-x-lite-external.git`。正确做法是从
   `cocos-engine-external` 的 `v4.0.0-10` tag 手动解压到 `native/external/`。
   **web-mobile 不需要它，不要为它阻塞安装。**
```

> 第 3 条的 `update:native-external` 不可用是**实测结论**：`native/utils/update-external.js:8-10` 读 `externalJSON.version`，而磁盘上 `native/external-config.json` 只有 `{"from":{"type":"github","owner":"cocos","name":"cocos-engine-external","checkout":"v4.0.0-10"}}`，取值是 `undefined`；`git.js:122-147` 会执行 `git rev-parse tags/undefined`。两个 checkout 的 `native/external-config.json` 内容一致，都是这个形态。

---

## 三、风险与回归点

### 3.1 `scripts/verify-prompt.mjs` 必须同步改的两处（否则一定挂）

| 位置 | 现状 | 需改成 |
| --- | --- | --- |
| `:142` | `check('the playbook has all eight modes', FAILURE_PLAYBOOK.length === 8, …)` | `=== 10`，文案改 `all ten modes` |
| `:143-163` | `EXPECTED_IDS` 8 项 | 追加 `'platform-unregistered'`、`'declaration-silent'` |

**不需要改但要盯住的**：`:164-168` `FAILURE_PLAYBOOK.every((mode) => text.includes(mode.fix))` —— 新 mode 的 `fix` 字符串会被 `buildCocosPromptText` 的 `mode.fix` 原样渲染，所以**只要 fix 里不出现会破坏模板的字符就自动满足**；但注意 `fix` 里用了反引号包命令，`includes` 是字面比较，**不要在多行字符串拼接处引入多余空格**（拼接是 `+`，空格必须显式写出）。`:101-105` 行数断言会把 28 行写进 PASS 文案，改完读一下确认。

### 3.2 `scripts/verify-doctor.mjs` 的风险

- 它**没有** `fix:` 字面断言（`grep -c "fix:"` = 0），改 fix 文案本身安全。
- 但它用 `runsIn(value, directory, command)`（`:242-246`，判定 `fix.command.includes(command) && samePath(fix.cwd, directory)`）和 `commandsOf(value)`（`:178-180`）做结构断言。新增的 `build:platform-views` 分支**必须把 `cwd` 设成 CLI checkout**（不是 engine），否则半成品 fixture 的断言会错位。
- `src/tools/doctor-tools.ts:53` `FIX_LIMIT = 12` + `head(...)` 截断：新分支若在某个 fixture 里把列表撑过 12 条，**后面的 fix 会被静默截掉**，可能让既有断言突然找不到 `setup:cli`。跑 `verify:doctor` 时重点看 half-cli 用例（`:432-451`）。

**基线（两个会话的数字不同，必须分开记，不要混成一个）**：

| 运行方式 | 本会话（prompt-analyst）实跑 | 复核者（t4）实跑 |
| --- | --- | --- |
| `node scripts/verify-doctor.mjs`（默认，fixture 指向 `E:/A08_AIGC/…`） | **79/96**，17 条 FAIL | **86/96**，10 条 FAIL |
| 带真实 fixture（`COCOS_TEST_PROJECT` / `COCOS_CLI_ROOT` / `COCOS_ENGINE_ROOT` 指向本机真实目录） | **82/96**，14 条 FAIL | **90/96**，6 条 FAIL |

**两列差 7 / 8 条，差值全部落在 Node ABI 那一组**（`healthy` ×3、`bundled-nodePath` ×2、`system-node` ×2、`no-dsh-env` ×1 等），原因见下面第 2 点：**本会话 `execFileSync(bundled node.exe)` 返回 EPERM，复核者会话返回 `spawn OK, abi= 137`**。所以：

- **"79/96" 这个数字本身没错**（本会话确实如此），原稿的错在于把它当成"通用基线"，并断言"17 条 FAIL **全部**源于 spawn EPERM"——这个"全部"是错的，见下。
- **唯一可复现的通用结论**是：**FAIL 全部是既有缺陷或沙箱限制，与本轮改动无关**。具体条数取决于会话，施工时以自己那次运行为准。

**归因（分两层，不要合并）**：

**第一层：本会话沙箱限制（差 7–8 条）**。`execFileSync('D:\Software\DeepseekHarness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe', ['-e', ...])` 在本会话返回 `spawn FAIL: EPERM`，于是 `snapshot.node === null`，所有依赖 Node ABI 的断言连锁失败。复核者会话里同一条命令返回 `spawn OK, abi= 137`——**这是本会话沙箱的限制，不是环境缺陷，也不是代码缺陷**。

**第二层：真实首因（两个会话都会命中，与沙箱无关）**：

- **fixture 写死了一个不存在的路径**。`scripts/verify-doctor.mjs:101-105`：
  ```js
  const PROJECT     = process.env.COCOS_TEST_PROJECT ?? 'E:/A08_AIGC/game/OpenCocos/test-projects/HelloCocos'
  const CLI_ROOT    = process.env.COCOS_CLI_ROOT    ?? 'E:/A08_AIGC/game/OpenCocos/cocos-cli-main'
  const ENGINE_ROOT = process.env.COCOS_ENGINE_ROOT ?? 'E:/A08_AIGC/game/OpenCocos/engine-src'
  ```
  实测 `E:/A08_AIGC` 整个盘目录**不存在**（`ls: cannot access 'E:/A08_AIGC': No such file or directory`）。所以默认运行的 `missing-project`、`machine-only`、`empty-probe` 等用例拿到的是"项目不存在"的下游错误，而不是它们想断言的东西。**用环境变量指向真实目录后 FAIL 从 10 条降到 6 条，正是这 4 条的差别**（86 → 90 之间还有 `baseline` 一条，见下）。
- **fixed-root 探针抢先了显式 `cliPath` / `enginePath`**。`install-root: a configured CLI and engine never reach the fixed root — fixed-root:cocos-cli-main, fixed-root:engine-src`、`baseline: an explicit cliPath / enginePath still wins over every probe — cli=fixed-root@D:\DSH-Data\cocos\cocos-cli-main`、`install-root: the drives are consulted when both halves failed` —— 这 3 条（baseline 1 + install-root 2）是**固定安装根探测优先级**的既有行为与断言期望不一致，属于本机 D 盘确实存在 `D:\DSH-Data\cocos\*` 导致的"真实环境干扰 fixture"，**同样是既有缺陷**。

**结论**：`verify:doctor` 的 FAIL **全部是既有缺陷或本会话沙箱限制，与本轮任何改动无关**——本轮只改文档，没碰 `src/`。**施工时必须在一个 `execFileSync` 能正常 spawn bundled node、且 `COCOS_TEST_PROJECT`/`COCOS_CLI_ROOT`/`COCOS_ENGINE_ROOT` 指向真实存在的 fixture 的会话里重跑，把 86/96 或 90/96 当作基线，不要当回归。** 若想让默认运行也干净，应另开一个独立任务修 `verify-doctor.mjs:101-105` 的 fixture 默认值（改成相对仓库或跳过），**不属于本提案范围**。

### 3.3 README 与文档的同步点（不同步就是文档漂移）

清单分三类，**不要混**（原稿把脚本重叠数误算进要改项，且漏了标题、漏了 5 处行数）：

**A. 「八条 / 8 条失败模式」→「十条 / 10 条」（8 处，全部要改）**

| 行号 | 原文片段 |
| --- | --- |
| `README.md:189` | `4. **失败模式摘要** —— 见下节 8 条，每条一行 \`症状 → 修复\`。` |
| `README.md:203` | `把设计文档 §9 的八种失败模式写成结构化数据` |
| `README.md:223` | `\`verify:prompt\` 断言这 8 条 id 齐全、四字段非空、8 条 \`fix\` 都出现在渲染文本里` |
| `README.md:474` | `# 系统提示 section + FAILURE_PLAYBOOK（8 条失败模式）+ failureHint` |
| `README.md:548` | `# 验证 1b：系统提示 section（行数 / 内容 / 8 条失败模式 / 卸载）` |
| `README.md:665` | `| \`verify-prompt.mjs\` | 38 | 秒 | 系统提示 section 与 8 条失败模式 |` |
| `README.md:718` | `、8 条失败模式 id 齐全` |
| `README.md:2181` | `8 条失败模式每条压成一行，就是为了让形状不随文案变长而漂移。` |

**B. 失败模式表标题与表格本体（1 处，必改）**

- `README.md:1331` `### 工作台的八条失败模式（与 \`FAILURE_PLAYBOOK\` 一致）` + 下方 8 行表格 → 标题改**十条**，表格追加 2 行（`platform-unregistered` / `declaration-silent`，四列 id / 症状 / 原因 / 修复）。

**C. 「27 行」→「28 行」（6 处，全部要改）**

| 行号 | 原文片段 |
| --- | --- |
| `README.md:16` | `并向系统提示注入一段 27 行的 Cocos 使用说明` |
| `README.md:180` | `| 行数 | 27 行（\`MAX_PROMPT_LINES = 30\`，\`verify:prompt\` 会断言不超） |` |
| `README.md:229` | `27 行系统提示也只在…` |
| `README.md:278` | `那段 27 行系统提示同时变成空串` |
| `README.md:716` | `渲染文本 ≤30 行（实测 27 行）` |
| `README.md:2093` | `出现 \`## Cocos Creator 4 (dsh-cocos-workbench)\` 段（27 行）` |

**D. 不要改的（原稿误列，改了就是制造错误）**

- **`README.md:694`** —— `> 注意 \`verify:all\` 与 \`verify\` 有 8 条重叠（\`build\` / load / prompt / gating / install-root / doctor / create / dsh）`。这里的「8 条」是**两个 npm 脚本之间重叠的脚本数量**，与 FAILURE_PLAYBOOK 的条数毫无关系。**原稿把它算进"要改的十条"是错的**，改了会变成事实错误。同理 `README.md:668` 里的 `33 条 / 29/33` 之类数字都是各脚本自己的断言数，不在同步范围。

**E. 既有漂移（顺手修，成本极低）**

`src/prompt.ts:37` 注释写 `Hard cap from design §8.7`，但 `docs/env-install-guide-design.md` **没有 §8.7**（顶层只有 `## 5.` :548 / `## 6. 回归基线` :870 / `## 7. 改动面与分阶段实施` :935 / `## 8. 与既有文档的关系` :995 / `## 9.` :1007）；`src/prompt.ts:65-67` 注释写 `The eight failure modes from design §9`，而该文档 §9 是「本方案不覆盖的两件事（插件未被加载 / hidden gate）」，**不是失败模式表**。两处注释应改为「与 `README.md` 失败模式表一致」。

### 3.4 行为回归面（改 `explainFailure` 会波及 3 个调用点）

| 调用点 | 拼接方式 | 是否受影响 | 判断 |
| --- | --- | --- | --- |
| `src/tools/build-tools.ts:235` | `[errorLine, reason].filter(Boolean).join(' ')` | 是（仅 `status !== 'success'` 分支） | 单行 errorLine + reason，两段都是失败信息、不可能含 WARN，逐行扫描等价，**行为不变** |
| `src/tools/mcp-tools.ts:130` | `lines.join(' ')` | 是（**成功状态也走**） | **必须改 `join('\n')`**，否则成功状态仍误报 |
| `src/tools/mcp-tools.ts:419` | `` `${value.reason ?? ''} ${value.text}` `` | 是（`cocos_mcp_call` 失败） | **必须改 `join('\n')`**——`value.text` 可能是多行日志，空格拼接会让逐行过滤把真实错误整行吞掉，是**新增的静默丢错**（原稿"行为不变"判断错误，见 §2.1 改动 3） |

**三个调用点里两个必须改，一个可以不改**。只改 `:130` 不改 `:419` 是本提案原稿最危险的漏洞：它把"成功时误报"修掉，同时"失败时漏报"被引入，而漏报比误报更难发现（模型拿到 `failureHint === ''` 只会自己去猜）。

**特别提醒**：`matches` 是单行 `RegExp`，若将来有人加 `/g` 标志，`explainFailure` 里对多行做 `test()` 会因 `lastIndex` 状态化而出现"隔次命中"。建议在 `FailureMode.matches` 的注释里补一句「never use the `g` flag」，或在新 `explainFailure` 里 `mode.matches.lastIndex = 0` 复位。

### 3.5 不建议触碰的并发改动

工作树当前有他人未提交改动：` M src/build/manager.ts` + `?? src/build/notice-source.ts`（把 `source: { kind: 'plugin', plugin: 'dsh-cocos-workbench' }` 换成 `source: BUILD_NOTICE_SOURCE`，即 t2 的 V4 format 修复）。**本提案所有改动都在 `src/prompt.ts` / `src/env/fixes.ts` / `src/tools/mcp-tools.ts` / `src/tools/configure-env-tools.ts` / `src/client.js` / 文档，与 t2 不重叠**，但提交前仍需 rebase 确认。

---

## 四、明确回答 captain 的三条实测事实

### 4.1 previewUrl 的 `web-mobile` 重复段 → 上游 issue，本仓库不改

已核对：`src/build/outcome.ts:195` `const previewUrl = asString(custom?.['previewUrl'])`、`:202` `if (previewUrl !== undefined) base.previewUrl = previewUrl`；`src/build/manager.ts:267` 赋值、`:383` `lines.push(\`preview: ${task.previewUrl}\`)`。**插件侧没有任何拼接逻辑，纯透传**。

- **不提案**"在插件里修正 9527 URL 拼接"。
- 可选（P2，标注为上游 issue 的缓解而非修复）：在构建完成通知里额外打印一行 `preview (plugin): call cocos_preview`，让模型有一个可信入口。这需要动 `src/build/manager.ts` 的 `formatNotice`，**与 t2 的改动同文件**，建议由 t2 或后续独立任务处理，本提案只记录。

### 4.2 "MCP 需重启"的旧结论不成立 → `daemon-crash` 文案保持原样

实测 `cocos_mcp_status` → `- F:\c01_game\game\_verify_t2d: ready (port 9527, restarts 0)`，日志尾 `√ ✅ Build completed successfully for web-mobile in 6 s`，`busy→ready` 自动完成。`daemon-crash` 的 `automatic`（`src/prompt.ts:123-124`）"One automatic restart per failure budget; once that is spent the build falls back to the cold `cocos build` CLI path" **与真实行为一致，不要改成"需要手动 restart"**。

**但请区分**：§2.7 指出的"`cocos_configure_env` 后 daemon 不重连"是**另一个**缺口（环境变更 vs 进程崩溃），两者不冲突。

### 4.3 `startScene` WARN 的假阳性 → 结论：`matches` 过宽，但只在 logTail 含 WARN 行时发作

- **是过宽**，已用真实日志复现（见 §2.1 表）。
- **不是常态**：真实 `cocos_mcp_status` 的 logTail 只留末 5 行，WARN 已被挤出，实测 `failureHint(真实 status 文本)` = `(no hint)`。
- **修法必须三处联动**（收紧正则 + 逐行扫描 + `join('\n')`），单独收紧正则**无效**（WARN 行里就是 `startScene ("") validation failed`，收紧后仍命中）。
- `mainBundleCompressionType (merge_dep)` 与 `scenes ([])` 两条 WARN **本来就不匹配**，无需处理。

---

## 五、不建议改的部分及理由

### 5.1 不提高 `MAX_PROMPT_LINES`（30 保持）
见 §2.6。这段文本注入每个会话的 system prompt，是每轮固定开销；行数断言是唯一的防膨胀闸门。加行应该换来"删掉重复内容"，而不是"再长一点"。

### 5.2 不给 `path-encoding` 加 `matches`
`src/prompt.ts:40-63` 的接口注释已经写明这个自我约束："Only patterns that are unambiguous are listed: a false positive here tells the model to run the wrong repair command, which is worse than saying nothing. `path-encoding` has no entry for exactly that reason." —— 本轮 §2.1 的假阳性正好证明了这条注释是对的。**保持 `path-encoding` 无 matches。**

### 5.3 不把 native/external 做成 doctor error 或 `requiredFiles` 条目
- `BUILTIN_POLICY.requiredFiles`（`src/env/engine.ts:79-92`）与 `engine-compatibility.json` **逐字一致**（source 3 项 / runtime 5 项 / web 1 项），且 `requiredFilesPass` 要求**全部** present。加 native/external 会让**所有 web 构建**判成 `MISSING`。
- `docs/env-install-guide-design.md:369-384` 已明确记录"web-mobile 不需要 native/external，只有编原生才需要"。
- `PROFILE_ORDER`（`src/env/engine.ts:95`）= `['source','runtime','web']`，**没有 native profile**，现有 snapshot 里没有"目标平台是否原生"这个信息，无法做条件门控。
- 结论：只写进安装提示词（§2.9 第 3 条），标注"web-mobile 不需要它，不要为它阻塞安装"。
- **2026-11-30 修订**：前两条仍成立（不进 `requiredFiles`），但最后一句被一次真实安装推翻——`emscripten/` 子目录是引擎构建的硬依赖，提示词里现在写的是「必需，不是可选项」并给出取法。不做成 doctor error 的结论保留。复盘见 `docs/cocos-install-session-review-plan.md` §5.1、§6。

### 5.4 不为 `gift.bundle` 单列 mode
**依据已修正（t4 复核指出原稿措辞是假的）**：原稿写「`gift.bundle` 在三个 checkout 里 grep 均无结果」——**这是错的**。`gift.bundle` 确实存在，它是 `@cocos/tfig` 的**函数调用点**：

- `engine-src/node_modules/@cocos/ccbuild/modules/dts-bundler/lib/index.js:293` —— `const giftResult = gift.bundle({`（参数 `input` / `rootDir` / `name: 'cc'` / `rootModule: 'index'` / `entries` / `priority` …）

所以正确表述是：**`gift.bundle` 是一个 API 调用点，不是用户可见的错误文案**，因此不能拿它做 `matches` 正则（它会命中正常 stack trace 里的调用帧，制造大量假阳性）。

结论不变：**不为它单列 mode**。理由改为两条：①它不是错误串；②`@cocos/tfig` 真实抛出的错误只有三类（`Input file ${inputs} not found.` / `'entries' is not specified.` / `Entry ${entryModuleName}: ${entryModuleId} is not found.`），其中只有第一类能唯一指向"声明构建失败"，已被 §2.3 的 `declaration-silent` 覆盖。上一轮会话里出现的字面串 `gift.bundle 找不到 d.ts` 属于**对话中的转述**而非源码里的文案，无法复现，**不能进 `matches`**。

### 5.5 不把 `acceptCliCheckout` 改成"必须含平台资产"
见 §2.8。只验 `dist/cli.js` 的判定是对的（scene/asset 工具不需要平台资产）；改成 reject 会误伤合法 checkout。用 doctor 软提示替代。

### 5.6 不改 `src/build/outcome.ts:295-311` 的 `cliFailureLine`
`^Build parameter .*validation failed` 理论上会先命中 WARN 行，但第一遍 `^Failed to build project:` 优先级更高，实测构造用例返回 `undefined`，实际风险低。**留给后续观察，本次不动**，避免扩大回归面。

### 5.7 不改 `toolchain-missing` / `engine-uncompiled` / `port-conflict` / `daemon-crash` / `build-timeout` 五条现有 mode
- `toolchain-missing` 的 "setup:cli … it downloads the toolchain too" —— 实测 `setup-dev.js:26` 确实调 `download-tools.js`，**正确**。
- `engine-uncompiled` 的 cwd 配对（`compiler:engine` → CLI、`build:declaration` → engine）—— 实测两个脚本确实分属两个 checkout，**正确**。
- `port-conflict` / `daemon-crash` / `build-timeout` 的 `automatic` 描述与实测一致。

---

## 六、施工顺序建议（按风险从低到高）

1. **§2.4 两条文案纠错**（`src/env/fixes.ts`）——纯文案，无行为变化，`verify:doctor` 无 `fix:` 断言，最先落地。
2. **§2.1 `empty-project` 假阳性三处联动**——有实测 6 用例兜底（§2.1 末尾的回归验证表），`verify:prompt` 现有断言仍过。
3. **§2.5 补安装入口 + §2.6 删 2 个空行**——改完跑 `verify:prompt` 确认 28 行。
4. **§2.2 / §2.3 新增 2 条 mode** + 同步改 `verify-prompt.mjs:142` 与 `EXPECTED_IDS` + 同步 README **A 类 8 处 + B 类标题 1 处 + C 类 6 处行数**（清单见 §3.3；**`README.md:694` 不要改**，那是脚本重叠数）。
5. **§2.7 daemon 重连**（`src/tools/configure-env-tools.ts`）——行为变化最大，单独一次提交，配一条"configure_env 后立刻 scene 查询"的集成验证。
6. **§2.9 安装提示词补段**（`src/client.js`）——纯文本，最后做，需人工通读一遍措辞。

每步之后必须跑：`npm run verify:prompt`（38 → 40 checks）、`npm run verify:doctor`、`npx tsc --noEmit`（若仓库有该脚本）。

---

## 七、复核修正记录（t4）

复核（t4）在本文件里找到 6 处事实错误/遗漏，全部已实跑证实。以下逐条列出**修正前 → 修正后**，并给出各自的验证方式。本节是本文档的**最终权威说明**：与前面章节冲突时，以本节为准。

### F5（blocker）§2.2 的平台判据会在健康机器上误报

**修正前**：`missingPlatformPackages(cliRoot)` = 扫 `dist/core/builder/platforms/*/`，对每个目录断言 `package.json` 存在；「全部缺失时返回 `['web-mobile']` 兜底」。

**实测反例**：在 `D:\DSH-Data\cocos\cocos-cli-main`（0.2.0-beta.3，健康）上该判据返回 `["native-common","web-common"]` —— 健康 checkout 被判成缺平台，doctor 会对着正常环境喊 `npm run build:platform-views`。

**根因**：`dist/core/builder/platforms/` 有 12 个目录，其中 `native-common`（`hooks.js`/`index.js`/`type.js`/`native-utils/`/`pack-tool/`）与 `web-common`（`publish.js`/`upload.js`/`utils.js`）**不是平台**，是辅助目录，本来就没有 `package.json`。真正参与判定的平台清单要取两个上游来源的并集：`share/platforms-options.ts:15-20` 的 `PLATFORMS`（`NATIVE_PLATFORM`（`:4-12`）+ `web-desktop` + `web-mobile`，9 个）与 `mcp/hooks/builder.hook.ts:6` 的 `KNOWN_BUILD_PLATFORMS`（多出 `huawei-agc`），共 **10** 个。

**修正后**：判据只对 `CLI_PLATFORMS`（**10 个 id** 的常量表 = `platforms-options.ts:15-20` 的 `PLATFORMS`（9 个）∪ `mcp/hooks/builder.hook.ts:6` 的 `KNOWN_BUILD_PLATFORMS`（多出 `huawei-agc`））成员判定；**删掉 `['web-mobile']` 兜底**（`[]` 才是"健康"的正确表示；整个 platforms 目录消失由 `!isDirectory(root)` 提前 return `[]` 处理）。完整代码、逐目录 `register` 实测表、以及"差集 ⊆ 白名单 `{native-common, types, web-common}`"的交叉校验断言（**注意两个 checkout 差集不同，F 盘多一个 `types`，不能写成"恒为两项"**），见 **§2.2「判据修正」**。

**连带自查出的第二个错误（原稿 F5 之外的，本记录新增）**：原稿在 §2.2 写「`huawei-agc` 是 `google-play`/`harmonyos-next` 的派生产物，**不参与判定**」——**这是错的**。实测 `dist/core/builder/platforms/huawei-agc/package.json` 的 `contributes.builder = { register: true, platform: 'huawei-agc', config: './src/config', hooks: './src/hooks' }`，`src/api/builder/schema.ts:313` 有 `z.literal('huawei-agc')`，`src/mcp/hooks/builder.hook.ts:6` 把它列进 `KNOWN_BUILD_PLATFORMS`——它是一个**可构建的真平台**。若按原稿的 9 项表，`huawei-agc` 的资产缺失将永远报不出来。已改为 10 项并补逐目录 `register` 表。**这也说明"照抄 `PLATFORMS` 就够"是错的：那份数组只决定界面排序，可构建平台清单在 `builder.hook.ts`。**

**验证方式（已实跑）**：
```
naive: [ 'native-common', 'web-common' ]   ← 错误判据，健康机器误报
platforms-only: []                         ← 正确判据，健康机器不报
```
命令见 §2.2。**同一判据在 `F:\c01_game\cocos\cocos-cli-main`（13 个目录，多一个 `types`）上同样返回 `[]`**——`types` 也是辅助目录，不在 10 项清单里。

---

### F6 §3.2 verify-doctor 基线数字与归因都错

**修正前**：「本会话 79/96、17 条 FAIL、**全部**源于 spawn EPERM（`snapshot.node === null`）」。

**修正后**：**79/96 这个数字本身没错**（本会话确实如此，已复跑确认），错在两点：①把它当成通用基线——复核者会话是 **86/96（10 条 FAIL）**，带真实 fixture 是 **90/96**；本会话带真实 fixture 是 **82/96**。②**「全部源于 spawn EPERM」这个"全部"是错的**，归因必须分两层：

- **第一层（会话相关，差 7–8 条）**：本会话 `execFileSync(bundled node.exe)` 返回 `EPERM`（已直接验证），复核者返回 `spawn OK, abi= 137`，所以 Node ABI 那组失败是**沙箱限制**。
- **第二层（会话无关的真实首因）**：①`scripts/verify-doctor.mjs:101-105` fixture 默认值写死 `E:/A08_AIGC/game/OpenCocos/…`，实测 `E:/A08_AIGC` **整个目录不存在**；②fixed-root 探针抢先显式 `cliPath`/`enginePath`（`baseline` 1 条 + `install-root` 2 条，共 3 条），因为本机 `D:\DSH-Data\cocos\*` 真实存在。这两类**换谁跑都会命中**。

**关键标注**：**全部 FAIL 都是既有缺陷或本会话沙箱限制，与本轮任何改动无关**（本轮只改文档，未碰 `src/`）。修 fixture 默认值应另开独立任务，不在本提案范围。完整证据与命令见 **§3.2「基线」**。

---

### F7（安全相关）§2.1 漏了第三个调用点 `mcp-tools.ts:419`

**修正前**：§2.1 只列 `src/tools/mcp-tools.ts:130`（`failureHint(lines.join(' '))`）；§3.4 表把 `:419` 判为「错误文本通常单行，**行为不变**」。

**修正后**：`:419` 的 `failureHint(\`${value.reason ?? ''} ${value.text}\`)` 同样是**空格拼整串**，**必须一起改成 `join('\n')`**。`value.text` 是 MCP 服务器返回的原始文本，完全可能是多行日志/stack trace，拼成一行后逐行过滤会把真实错误整行吞掉——**这是"新增静默丢错"，比原来的误报更糟**。§2.1 已补「改动 3」的 old→new 完整代码，§3.4 表已改为「三个调用点里两个必须改，一个可以不改」。

**为什么这条最要紧**：只改 `:130` 不改 `:419` 会同时得到「成功时不再误报」和「失败时开始漏报」，而漏报更难发现（模型拿到 `failureHint === ''` 只会自己去猜）。

---

### F8 §3.3 README 清单会漏改也会改错

**修正前**：漏 `README.md:1331` 标题；把 `README.md:694`（`verify:all` 与 `verify` 有 8 条重叠）误算进要改的十条；「27 行」只点了 `:2093` 一处。

**修正后**：§3.3 重列为四类——
- **A 类（八条→十条，8 处）**：`:189`、`:203`、`:223`、`:474`、`:548`、`:665`、`:718`、`:2181`
- **B 类（标题+表格，1 处）**：`:1331` 标题 + 下方 8 行表格追加 2 行
- **C 类（27 行→28 行，6 处）**：`:16`、`:180`、`:229`、`:278`、`:716`、`:2093`
- **D 类（不要改）**：`:694` 的「8 条」是两个 npm 脚本**之间重叠的脚本数**，与 FAILURE_PLAYBOOK 条数无关；改了就是制造事实错误。同理 `:668` 的 `33 条 / 29/33` 是脚本自身断言数。

§六施工顺序第 4 步也已同步改成「A 类 8 处 + B 类 1 处 + C 类 6 处，`:694` 不要改」。

---

### F9 §5.4 的 gift.bundle grep 结论是假的

**修正前**：「`gift.bundle` 在 `engine-src`、`cocos-cli-main`、`node_modules/@cocos` 三处 grep 均无结果」。

**修正后**：**该结论是错的。`gift.bundle` 确实存在**，位置是
`engine-src/node_modules/@cocos/ccbuild/modules/dts-bundler/lib/index.js:293`：
```js
const giftResult = gift.bundle({
  input: giftInputs, rootDir: unbundledOutDirNormalized, name: 'cc',
  rootModule: 'index', entries: giftEntries, priority: [...],
```
它是 `@cocos/tfig` 的**函数调用点**，不是用户可见的错误文案。

**结论不变**（不为 `gift.bundle` 单列 mode），但依据改为：①它是 API 调用点，做 `matches` 会命中正常 stack trace 的调用帧；②`@cocos/tfig` 真实抛出的错误只有三类（`Input file ${inputs} not found.` / `'entries' is not specified.` / `Entry ${entryModuleName}: ${entryModuleId} is not found.`），只有第一类唯一指向"声明构建失败"，已被 §2.3 的 `declaration-silent` 覆盖。上一轮会话里的字面串 `gift.bundle 找不到 d.ts` 是对话转述、源码中无此文案，无法复现，**不能进 `matches`**。§2.3 与 §5.4 两处措辞均已改写。

---

### F10 §2.6 阈值说错

**修正前**：「+2 条 mode + 1 行安装入口 = **30** 行 → **触顶，下次加坑必炸**」。

**修正后**：`scripts/verify-prompt.mjs:105` 与 `:219` 都是 `lines.length <= MAX_PROMPT_LINES`，所以 **30 行合法、31 行才挂**。准确表述是「30 行时余量为 0，任何再增 1 行都会立刻变成 31 而失败」。推荐仍压到 28 行的理由改为「余量 0 意味着下一个人加一行就撞墙，且撞墙时才会发现」，而非「已经炸了」。§结论第 3 条、§2.6 表格与阈值说明段均已同步修正。

---

### 修正后复核清单（本轮自检，全部通过）

| 项 | 状态 |
| --- | --- |
| 未修改 `src/` 任何文件 | ✅ `git status` 只有 `docs/prompt-review.md` 与 t2 的既有改动 |
| F5 判据已换成 `CLI_PLATFORMS` **10 项**（PLATFORMS ∪ KNOWN_BUILD_PLATFORMS）+ 删兜底 + 交叉校验 | ✅ 实跑 `naive: [native-common, web-common]` / `platforms-only: []`（D、F 两个 checkout 均为 `[]`）；负控删掉 `web-mobile/package.json` 后返回 `["web-mobile"]`；逐目录 `register` 表确认 `huawei-agc` 为真平台 |
| F6 数字与归因已拆成"本会话 79/96 / 复核者 86/96"两列 + 归因分两层 | ✅ 本会话默认与带真实路径两次实跑；`ls E:/A08_AIGC` 确认不存在 |
| F7 `:419` 已进 §2.1 改动清单并改 §3.4 判断 | ✅ |
| F8 README 清单已重列 A/B/C/D 四类 | ✅ 逐行 `sed -n` 核对 15 处行号内容 |
| F9 `gift.bundle` 措辞已改为"调用点" | ✅ 读 `index.js:293` 原文确认 |
| F10 阈值已改为「30 合法、31 才挂」 | ✅ 读 `verify-prompt.mjs:105` 与 `:219` 确认 `<=` |
| `node scripts/verify-prompt.mjs` | ✅ 38/38（本轮未改 src，基线不变） |
