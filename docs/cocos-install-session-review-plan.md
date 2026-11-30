# 「让 agent 安装环境」会话复盘与优化方案

状态：**计划（proposed）**。本轮只出本文档，不改任何源码。

- 复盘对象：会话 `session-6afc8762-e944-4874-864c-c143e9082ed1`（2026-11-30 10:37–12:23，模型 `deepseek-v4.1-flash-sg`，`reasoningEffort=max`），由面板按钮「让 agent 安装环境」生成的安装提示词触发。
- 承接文档：`docs/env-install-guide-design.md`（安装提示词的设计）、`docs/prompt-review.md` §2.9 / §5.3（上一轮评审对提示词与 native/external 的结论）。
- 关联代码：`src/client.js:1208-1331`（`buildInstallPrompt`）、`src/prompt.ts:199-234`（`buildCocosPromptText`）。

---

## 0. 结论先行

1. 安装**成功了**（doctor `ok=true`、五个产物齐全、web-mobile 冒烟构建通过），但用了 **100.5 分钟、153 个模型步、174 次工具调用**。同样的网络、不走弯路约 60 分钟；网络加速后约 30–35 分钟。
2. **下载确实是最大单项**：引擎归档 93.8 MB 直连 26.3 分钟（58 KB/s）；`raw.githubusercontent.com` 基本连不上，10 个 `.d.ts`（共约 170 KB）花了 7.2 分钟。本机同网络复测：`gh-proxy.com` 下**同一个归档最快 5.6 秒（16.7 MB/s），大小逐字节一致**（镜像速度也会波动，最差一次 244 KB/s，仍比直连快 4 倍以上）。
3. 但「下载慢」只解释了约三分之一。其余是**安装提示词与真实构建流程不符**，agent 现场排错：
   - 提示词写「native/external：web-mobile 不需要它，不要为它阻塞安装」——实测**必需**：声明构建读 `emscripten/*.d.ts`，`build:min` 读 `emscripten/webgpu/*.js|wasm`。
   - 提示词没说「CLI 构建依赖引擎」「先跑 `build:cc-module`」「TypeScript 要固定 5.4.5」「引擎放在 CLI 根外要改 4 处构建脚本」。CLI 构建跑了 12 次，只有最后 1 次成功。
4. moretools.app 的节点列表**可以抓**（115 个节点直接在 HTML 里，无需执行 JS），但可用率低：40 个节点样本里 12 个可用、4 个「HTTP 200 但内容是错的」、其余 404/429/连不上。**不能写死某个镜像，必须测速选优 + 下载后校验**。

---

## 1. 数据来源与方法

| 来源 | 用途 |
| --- | --- |
| 会话包 `session.v4.jsonl`（1120 行，1120 个事件） | 时间线、每步 token 用量、工具往返耗时、job 起止、工具输出原文 |
| `step/start → assistant/message` | 模型生成耗时（含首 token 前等待，日志无法再拆分） |
| `tool/call → tool/result`、`job/registered → job/settled` | 工具往返与命令实际耗时；两者之差是 `ops_bash` 的框架开销 |
| 五次 `request/header`、三次 `system/message` 逐字对比 | 定位两次缓存失效的原因 |
| 本机 `curl` 小样本探测（2026-11-30 下午，各节点限时 12–20 秒，不落盘） | 加速镜像的可达性与吞吐 |
| 本机安装根 `D:\DSH-Data\cocos\.staging\*.orig` 与现文件的 `git diff --no-index` | 还原会话中打下的 4 处源码补丁 |

口径说明：分桶表的「耗时」是工具调用从发起到返回的墙钟时间，同一步内并行的调用会重复计入（本会话约 100 秒，量级不影响结论）。

---

## 2. 会话全景

| 阶段 | 时间 | 时长 | 发生了什么 |
| --- | --- | --- | --- |
| 前置 | 10:37:59–10:42:53 | 4.9 分钟 | 选模型 3.2 分钟；turn 1、turn 2 各在 1 秒内被上游以 `403 account_restricted` 拒绝，用户手动重发两次 |
| P1 准备 | 10:42:53–10:45:09 | 2.3 分钟 | doctor、查磁盘、建目录、下 CLI zip（66 秒）、取 tag、后台启动引擎下载。**高效** |
| P2 等引擎下载 | 10:45:09–11:11:26 | 26.3 分钟 | 引擎 zip 93.8 MB @ 58 KB/s。期间做了 CLI `npm install`（2.1 分钟）、**3 次注定失败的 CLI 构建**、cc-module 调查，其余 **18.3 分钟在空等** |
| P3 引擎依赖与声明构建排错 | 11:11:26–11:39:14 | 27.8 分钟 | 引擎 `npm install` 1.3 分钟；声明构建静默失败 → 追 `virtual-cc.d.ts` 假线索 → 探路 external 仓库 → 下 `.d.ts`（7.2 分钟）→ 加诊断补丁找到真因 → 下 27 个二进制 |
| P4 引擎完整构建 | 11:39:14–11:48:27 | 9.2 分钟 | **必要** |
| P5 补三个运行时产物 | 11:48:27–11:53:07 | 4.7 分钟 | 定位来源 1.2 分钟 + `compiler:engine` 3.5 分钟（**必要**） |
| P6 CLI 构建排错 | 11:53:07–12:13:12 | 20.1 分钟 | 12 次构建：cc-module → `query.ts` → `texture-base.ts`（3 次试错）→ `extend-public-dts.js`（2 处）→ `public-dts-rollup.js` |
| P7 验证与报告 | 12:13:12–12:23:22 | 10.2 分钟 | doctor、建项目（daemon 冷启动超时 60 秒）、build 2 分 09 秒、preview、`du` 统计 3 次（2.2 分钟）、报告 |

规模：153 个模型步，174 次工具调用（`ops_bash` 120 次），119 个 bash job。上下文 12–17 万 token/步，其中 363 个工具定义约 400 KB、system prompt 约 33 KB。

---

## 3. 耗时去哪了

墙钟 6028.9 秒 = 100.5 分钟。按语义归类（工具往返口径）：

| 类别 | 耗时 | 占墙钟 | 必要 / 浪费 |
| --- | --- | --- | --- |
| 等引擎归档下载（`job_output wait` ×2、`sleep`、测速） | 1113 秒 | 18.5% | 纯等待，**网络问题** |
| 构建引擎（声明 / 完整 / compiler / cc-module） | 929 秒 | 15.4% | 完整构建 9.3 分钟 + compiler 3.5 分钟必要；声明构建 4 次里 3 次白跑 |
| 构建 CLI dist（12 次） | 797 秒 | 13.2% | 只有最后一次 2.7 分钟必要，**10.6 分钟是失败重试** |
| 排障小命令 + 文件读写 / 检视 | 512 秒 | 8.5% | 多数是提示词没写、只能现场找 |
| 网络下载（CLI zip、`.d.ts`、二进制） | 563 秒 | 9.3% | `.d.ts` 下载 7.3 分钟 |
| `raw.githubusercontent.com` 探测与重试 | 359 秒 | 6.0% | 全是连接超时，**网络问题** |
| 冒烟验证（建项目、启动 daemon、build、preview） | 304 秒 | 5.0% | 必要；含一次 60 秒的冷启动超时 |
| `npm install`（含等引擎依赖装完） | 256 秒 | 4.2% | 降级 TypeScript 的 1.1 分钟本可避免 |
| `du` 统计占用 | 135 秒 | 2.2% | 报告项「占用空间」诱发，可只做 1 次或不做 |
| GitHub API（tags、contents、trees） | 108 秒 | 1.8% | 探 external 仓库结构 |
| doctor + 上下文压缩 | 23 秒 | 0.4% | 必要 |
| 模型生成（153 步） | 891 秒 | 14.8% | 中位 4.3 秒/步，P90 9.5 秒；步数是杠杆 |

网络相关四项（等引擎归档、下载、raw 探测、API）合计 2143 秒 = **35.7 分钟，占墙钟 35.5%**。构建两项合计 1725 秒 = 28.8 分钟，其中约 12 分钟是白跑。

两条跨类目的事实：

- **`ops_bash` 固定开销**：66 次命令实际耗时不到 1 秒，但工具往返合计 292 秒（实际 42 秒），**平均每次多 3.8 秒，共约 4 分钟**。命令写得越碎，税越重。
- **两次缓存失效**（12:13:29、12:22:47）：各重新计费 16.5 万 / 17.3 万输入 token，命中率从 97% 跌到 1%。原因见 §5.14。

### 理想路径对照

| 环节 | 本会话 | 网络不变、无弯路 | 网络加速、无弯路 |
| --- | --- | --- | --- |
| 引擎归档（93.8 MB） | 26.3 分钟，其中空等 18.3 分钟 | 26.3 分钟 | 10 秒到 6 分钟（取决于当时镜像速度） |
| external `emscripten/`（约 14.5 MB） | 约 15 分钟（探路 + 重试 + 截断重下） | 约 5 分钟 | 20 秒到 1 分钟 |
| CLI `npm install` | 3.2 分钟（含降级 TS） | 2.1 分钟 | 2.1 分钟 |
| 引擎 `npm install` | 1.3 分钟 | 1.3 分钟 | 1.3 分钟 |
| 引擎 `npm run build` | 10.9 分钟（含 1 次失败） | 9.3 分钟 | 9.3 分钟 |
| `compiler:engine` | 3.5 分钟 | 3.5 分钟 | 3.5 分钟 |
| `build:cc-module` + CLI `npm run build` | 13.4 分钟（12 次） | 3 分钟（各 1 次） | 3 分钟 |
| 排障小命令 / 读写 / 探测 / `du` | 约 18 分钟 | 约 3 分钟 | 约 3 分钟 |
| 模型 | 14.8 分钟（153 步） | 约 4 分钟（约 40 步） | 约 4 分钟 |
| 验证与报告 | 10.2 分钟 | 约 5 分钟 | 约 5 分钟 |
| **合计** | **100.5 分钟** | **约 60 分钟** | **约 30–35 分钟** |

---

## 4. 下载到底慢在哪

### 4.1 会话内的观测

| 资源 | 大小 | 耗时 | 速度 | 出处 |
| --- | --- | --- | --- | --- |
| `codeload` → cocos-cli main zip | 8.1 MB | 60.8 秒 | 起步 200–400 KB/s，20 秒后掉到 80–110 KB/s | S3.3 |
| `codeload` → cocos4 `4.0.0-beta.3` zip | 93.8 MB | 1575 秒 | 59.5 KB/s | S3.27 |
| `raw.githubusercontent.com` → `external-wasm.d.ts` | 584 B | — | 首个成功，随后 4 个连接超时 21 秒 | S3.51 |
| `raw.githubusercontent.com` → 6 个 `.d.ts` | 共约 140 KB | 231 秒 | 3 个 `Failed to connect after 21452 ms` | S3.52 |
| `raw.githubusercontent.com` → 10 个 `.d.ts` | 共约 170 KB | 434 秒 | 9 成功 1 失败；`b2.d.ts` **返回 200 但只有 1378 字节（应为 23534）** | S3.55 |
| `raw.githubusercontent.com` → 27 个二进制 | 14.3 MB | 53 秒 | 约 270 KB/s（同一站点，时好时坏） | S3.71 |
| `api.github.com` → git/trees（全仓） | 7.7 MB | 79 秒 | 约 98 KB/s | S3.54 |
| `npm install`（997 / 1519 包） | — | 120 / 77 秒 | 可接受 | S3.7 / S3.32 |

三个结论：

- 直连 GitHub 的吞吐在 **60–270 KB/s** 之间大幅波动，`raw.githubusercontent.com` 还会直接拒绝连接。
- **HTTP 200 不等于下载完整**：`b2.d.ts` 被截断仍返回 200。校验必须比对字节数或哈希。
- 阻塞口径下网络合计约 **35.7 分钟**（等引擎归档 18.5 + 下载 9.4 + raw 探测重试 6.0 + API 1.8），占墙钟 35.5%。

### 4.2 本机复测加速镜像（moretools.app 节点）

`https://www.moretools.app/zh-CN/github-proxy` 是 Next.js 服务端渲染页，节点直接写在 HTML 里：

```html
<button type="button" aria-pressed="true" …><span class="… font-mono …">https://gh-proxy.net/</span>…
```

用 `curl` 取回 250 KB HTML，正则 `https://[A-Za-z0-9.\-_]+[^"'<>\s]*` 去重后得到 140 个 URL（其中 113 个是 gh 类节点，另有 1 个中文域名节点）。页面上的「可用节点 0」是未测速的初始值——测速在浏览器里做，抓页面拿不到。

用法是「镜像前缀 + 原 URL」：`https://gh-proxy.com/https://github.com/cocos/cocos4/archive/refs/tags/4.0.0-beta.3.zip`。注意多数镜像认 `github.com/<owner>/<repo>/archive/...` 形式，引导里现在的 `codeload.github.com/.../zip/refs/...` 形式要改写。

第一轮 16 个节点的归档测速（各限 15 秒）：

| 节点 | HTTP | 下载字节 | 吞吐 | 判断 |
| --- | --- | --- | --- | --- |
| **`https://gh-proxy.com/`** | 200 | **93,786,346（完整）** | **16.7 MB/s，5.6 秒** | 可用；大小与会话中直连下载逐字节一致 |
| `https://ghproxy.monkeyray.net/` | 200 | 11.3 MB | 750 KB/s | 可用 |
| `https://git.tangbai.cc/` | 200 | 8.5 MB | 568 KB/s | 可用 |
| `https://ghfast.top/` | 200 | 5.5 MB | 365 KB/s | 可用 |
| `https://github.cnxiaobai.com/` | 200 | 2.8 MB | 183 KB/s | 可用 |
| `https://ghproxy.cfd/` | 200 | 64,869 后中断 | 32 KB/s | 不可用；测 raw 文件时返回 64,869 字节（应为 584）——**内容不对** |
| `https://ghproxy.cn/` | 200 | 6,990 | — | 不可用；归档与 raw 都返回同一个 6,990 字节的页面 |
| `https://gh-proxy.net/` | 200 | 540 | — | 不可用；返回的是提示页，raw 请求 404 |
| `https://gh.ddlc.top/`、`https://gitproxy.mrhjx.cn/` | 429 | — | — | 限流 |
| `https://www.5555.cab/` | 404 | — | — | 不支持该形式 |
| `hub.gitmirror.com`、`ghproxy.xiaopa.cc`、`ghproxy.cc`、`cf.ghproxy.cc`、`gh.llkk.cc` | 000 | — | — | 连接失败 / 超时 |

raw 小文件（584 字节 `.d.ts`）同批结果：直连 19.5 秒无响应；`gh-proxy.com` 1.19 秒、`ghfast.top` 1.49 秒、`ghproxy.monkeyray.net` 1.51 秒、`git.tangbai.cc` 0.47 秒、`github.cnxiaobai.com` 0.85 秒均返回正确的 584 字节。

第一轮 16 个样本：5 个可用，3 个「200 但内容错误」，8 个不可用。

第二轮 24 个节点（各限 12 秒）：

| 节点 | HTTP | 下载字节 | 吞吐 | 判断 |
| --- | --- | --- | --- | --- |
| `https://fastgit.cc/` | 200 | 10.0 MB | 831 KB/s | 可用 |
| `https://ghproxy.imciel.com/` | 200 | 7.8 MB | 654 KB/s | 可用 |
| `https://gh.monlor.com/` | 200 | 6.9 MB | 572 KB/s | 可用 |
| `https://tvv.tw/` | 200 | 2.7 MB | 227 KB/s | 可用 |
| `https://github.mlmle.cn/` | 200 | 2.6 MB | 215 KB/s | 可用 |
| `https://github.boringhex.top/` | 200 | 1.5 MB | 122 KB/s | 可用 |
| `https://github.xxlab.tech/` | 200 | 1.3 MB | 108 KB/s | 可用 |
| `https://gh.con.sh/` | 200 | 48 | — | 不可用；内容不对 |
| `https://github.limoruirui.com/` | 302 | 0 | — | 不代理，跳回源站后 8 秒无数据 |
| `https://github.geekery.cn/`、`https://y.whereisdoge.work/` | 404 | — | — | 不支持 |
| `ghproxy.1888866.xyz`（525）、`gh.dpik.top`（429）、`xiaomo-station.top`（530） | — | — | — | 限流 / 源站拒绝 |
| `gh.xxooo.cf`、`gh.1k.ink`、`ghproxy.net`、`gh.jdck.fun`、`g.blfrp.cn`、`gh.b52m.cn`、`gh.halonice.com`、`git.yylx.win`、`github.tbedu.top`、`ghproxy.vansour.top` | 000 | — | — | 连接失败 / 超时 |

直连复测：

- `codeload.github.com`：第一轮返回 404（0.6 秒），第二轮 200 但只有 50.7 KB/s。**直连本身就不稳定**，速度与会话内一致。
- `github.com/<o>/<r>/archive/...` 直连：33.7 KB/s。
- `api.github.com` 直连：小请求约 1.1 秒，可用，不必走代理。
- `gh-proxy.com` 下 cocos-cli main zip：8,175,208 字节，与会话中直连下载的大小一致，2.06 秒下完。

**两轮合计 40 个节点样本：12 个可用（30%），4 个「200 但内容错误」，24 个不可用。** 由此定下加速方案的两条硬要求：运行时测速选优、下载后按字节数或哈希校验。

两轮里归档与 raw 小文件都验证通过、吞吐靠前的 4 个：`gh-proxy.com`（16.7 MB/s，远高于其余）、`ghproxy.monkeyray.net`（750 KB/s）、`git.tangbai.cc`（568 KB/s）、`ghfast.top`（365 KB/s）；只在第二轮测了归档但吞吐居前的 3 个：`fastgit.cc`（831 KB/s）、`ghproxy.imciel.com`（654 KB/s）、`gh.monlor.com`（572 KB/s）。建议这 7 个作为内置兜底，运行时仍要测速。

另外两点，都影响方案怎么写：

- **镜像速度也会波动。** `gh-proxy.com` 三次测同一类归档：16.7 MB/s（引擎 zip）→ 4.7 MB/s（external zip 前 8 秒）→ 244 KB/s（external zip 持续下载）。即使按最差的一次，仍比直连的 50–60 KB/s 快 4 倍以上。所以测速要在每次下载前做，不能沿用上次结果。
- **external 不要下整仓。** `cocos-engine-external` 整仓归档经 `gh-proxy.com` 下载，117 秒只拿到 28.5 MB 仍未结束（响应没有 `Content-Length`，总大小未知，里面是所有原生平台的预编译库）。只需 `emscripten/` 子目录约 14.5 MB，用 git/trees API 取清单后按路径下载更划算。

---

## 5. 弯路清单

按代价排序。「归属」指该在哪一层修：**提示词**（`buildInstallPrompt`）、**插件**（Host 侧代码）、**DSH**（harness，不在本仓库）、**上游**（cocos-cli / cocos4）。

### 5.1 native/external：提示词说不需要，实测必需（约 25 分钟）

- **现象**：引擎 `npm install` 退出码 0，但 `bin/.declarations/cc.d.ts` 没生成。agent 花了 P3 大部分时间排错，最后补齐 `emscripten/` 下 10 个 `.d.ts` + 27 个二进制才通过。
- **根因链**：
  1. `engine-src/tsconfig.json` 的 `types` 数组有 7 条 `./native/external/emscripten/*`；`@cocos/ccbuild` 的 dts-bundler 把它们逐个塞进 `giftInputs`，`@cocos/tfig/build/gift.js:47-50` 用 `inputs.every(existsSync)` 校验，缺一个就抛 `Input file … not found.`，外层 `catch` 只 `console.error`。
  2. 补齐 `.d.ts` 后 `build:min`（rollup）又报 `Could not load external:emscripten/webgpu/glslang.js`——打包阶段要读二进制。
- **旧结论为什么错**：`docs/env-install-guide-design.md:381-384` 的依据是「在 `scripts/` 目录 grep `native|external` 命中 0」，但真正的依赖在 `tsconfig.json` 和 rollup 的 `external:` 解析里，不在 `scripts/`。且作者本机的 `engine-src/native/external/` 一直是完整的，从未在缺失状态下验证过。
- **归属**：提示词 + 文档结论（`docs/env-install-guide-design.md:369-384`、`docs/prompt-review.md:712-716`）。

### 5.2 引擎放在 CLI 根之外，CLI `npm run build` 必然失败（约 11 分钟）

- **现象**：`generate:dts` 阶段连续报三类错：`extend-public-dts.js:183` 拒绝 CLI 根外的声明文件；`:299-304` 对指向引擎的三斜线引用抛 `Missing referenced declaration`；`public-dts-rollup.js:167` 硬编码 `packages/engine/bin/.declarations` 导致 ENOENT。
- **根因**：提示词规定的布局是 `cocos-cli-main/` 与 `engine-src/` 平级；而 cocos-cli 的 workflow 脚本按上游开发约定写死引擎在 `<cli>/packages/engine`（`workflow/utils.js:11-13` 的 `hasDevelopmentEnvironment()` 判的就是这个开发环境）。
- **后果**：**按当前提示词的目录布局，全新安装每次都会撞上**，只能现场改 4 个文件（40 行，见附录 B）。
- **归属**：提示词 + 插件（把补丁固化，或换布局）。

### 5.3 引擎归档下载 26 分钟（阻塞 18 分钟）

- **现象**：93.8 MB @ 58 KB/s。agent 两次 `job_output wait`（602 秒 + 431 秒）+ 一次 `sleep 60`。
- **评价**：agent 的处置是对的——第一时间后台启动下载、空档里做别的事、实在没事做了才阻塞等。问题只在网络。
- **归属**：插件（镜像下载）。

### 5.4 引擎到位前就构建 CLI，3 次全败（约 4 分钟）

- **现象**：S3.9 `tsc -b` 崩在 `Debug Failure. False expression`（日志末尾是 Node v25.2.1）→ 以为是系统 Node 的问题，改 PATH 重跑（S3.11）同样崩 → 以为是 TS 5.9.3 回归，降级到 5.4.5 重跑（S3.16）→ 变成几百个 `TS2306: File 'packages/cc-module/index.js' is not a module`。
- **根因**：`packages/cc-module/index.js` 是 0 字节占位，要先跑 `npm run build:cc-module`，而它依赖引擎的 `bin/.declarations/cc.d.ts`。**真实顺序是「引擎 → cc-module → CLI」**，提示词步骤 5 写的是「cocos-cli-main：npm install，然后 npm run build」排在引擎前面。
- **遗留**：TS 降级是否真的必要没有单独验证——`Debug Failure` 也可能是「引擎在根外」的连锁反应（见 §7 P2 的待验证项）。
- **归属**：提示词。

### 5.5 cc-module 占位符（约 3 分钟）

- **现象**：S3.17–S3.22 读 `setup-dev.js`、`build-cc-module.js` 才弄明白；引擎就位后 S3.82、S3.84 又因它失败两次。
- **归属**：提示词（一句话：`compiler:engine` 之后、`npm run build` 之前跑 `npm run build:cc-module`）。

### 5.6 `virtual-cc.d.ts` 假线索（约 4 分钟）

- **现象**：报错消息是 `Input file [1459 项数组] not found.`，数组最后一项恰好是 `__dts_before_bundle/virtual-cc.d.ts`。agent 先去查这个文件由谁生成（S3.37–S3.44，读了 5 次 dts-bundler），直到加诊断补丁才看到 `missing` 的其实是 `native/external` 的 7 项（S3.57–S3.61）。
- **归属**：提示词 / `FAILURE_PLAYBOOK` 的 `declaration-silent` 条目（`src/prompt.ts:166-170` 现在只说「重跑 build:declaration 看 stderr」，应补「stderr 的输入数组里有 `native/external/emscripten/` 即为 external 缺失」）。

### 5.7 两处 TypeScript 类型错误，`texture-base.ts` 试错 3 次（约 8 分钟）

- **现象**：`query.ts:648` 一处 `?? null` 一次修好。`texture-base.ts:194` 试了三轮：`import type { Texture2D } from 'cc'`（把引擎声明拉进发布依赖图，`generate:dts` 失败）→ 放宽为 `TextureBase`（类型过窄）→ 本地结构类型（成功）。三次之间各夹着一次 95–106 秒的构建。
- **归属**：提示词 / 补丁固化。触发条件（TS 版本还是引擎声明）未单独验证。

### 5.8 `ops_bash` 固定开销：每次约 3.8 秒

- **现象**：66 次亚秒级命令，往返 292 秒，实际 42 秒。
- **归属**：DSH（框架开销）；提示词可以要求「把相关检查合并进一条命令」来少交税。

### 5.9 `du` 统计 3 次，2.2 分钟

- **现象**：报告要求「总耗时与占用空间」，agent 老老实实对两个 `node_modules` 跑了 3 遍 `du`。
- **归属**：提示词（改为「只统计一次」或删掉该项）。

### 5.10 建项目时 daemon 冷启动超时（约 1.7 分钟）

- **现象**：`cocos_create` 等了 67.7 秒后返回 `daemon.start-failed: … did not answer within 60s`；agent 再调 `cocos_mcp_status { action: "start" }`（42 秒）才 ready。全新安装后的首次启动要初始化引擎，比「正常 30–40 秒」慢。
- **归属**：插件（首次启动放宽超时，或超时后内部重试一次而不是返回失败）。

### 5.11 agent 自己的小失误（合计约 1.5 分钟）

- **先打补丁后备份**（S3.59）：`cp` 备份在打补丁之后，备份里带补丁；恢复时发现，又写了一个还原脚本（S3.63–S3.64）。
- **`/tmp` 被解析成 `E:\tmp`**（S3.3）：MSYS 下写 `/tmp/cocos4-tags.json`，`node.exe` 读不到，重做一次。后来 `dl-external.sh` 又踩了一次同类坑（`/d/...` 路径传给 node）。
- **`read` 工具读工作区外文件被拒**（S3.38）：改用 `ops_inspect_local_file`。
- **`rm -rf smoke-test` 被安全网拦下**（S3.149，`rm.recursive-force-outside-cwd`）：验证项目残留约 50 MB。
- **归属**：提示词（环境陷阱各写一句）；「先备份再改」属于 agent 纪律，提示词只能提醒。

### 5.12 权限：`allowed-once` 之后用户手动切到 `auto`

- **现象**：S3.2 创建 `D:\DSH-Data\cocos` 时触发审批，用户选了 `allowed-once`；4 秒后用户自己执行 `/permission auto`，否则之后每次写 D 盘都会再问。
- **归属**：提示词开头加一句「安装根在工作区之外，请先把会话权限切到自动批准，否则每一步都会弹审批」。

### 5.13 账号被上游限制，两次空转

- **现象**：turn 1、turn 2 在 1 秒内以 `403 account_restricted` 结束，错误文本自己写着「插件会记录该测量并改用其他可用账号」，但 turn 仍然终止，要用户手动重发。
- **归属**：DSH 的 provider 插件，不在本仓库。记录在此供反馈。

### 5.14 system prompt 里的动态行导致两次缓存全失效

- **现象**：五次 `request/header` 的 363 个工具定义逐字相同、顺序相同；变化的是 `system/message`——`src/prompt.ts:204` 的 `Project: … Engine: …` 一行。两次 `cocos_doctor` 带 `refresh: true` 之后，引擎从「none found」变成「v4.0.0-beta.3 at …」、项目从「not configured」变成 smoke-test，system prompt 重发，**它后面的所有前缀缓存作废**。
- **代价**：两次各重付 16.5 万 / 17.3 万输入 token（合计约等于整个会话新输入的一半）。
- **归属**：插件（低优先级）。

### 5.15 做得对、应当保留的

- 第一步 doctor + 磁盘检查；引擎大文件第一时间转后台；空档里写 `config.local.json`；每次改第三方源码前先 `cp` 备份到 `.staging/`（除 5.11 那一次）；产物校验脚本（`check-dist.js`、`check-engine.sh`）；用 git/trees API 的 `size` 逐项校验下载；主动 `compress` 两次，各省约 5 万 token；最终报告五项齐全且如实说明了改了哪些文件。

---

## 6. 被本次实测推翻的旧结论

| 位置 | 旧结论 | 实测 | 处理 |
| --- | --- | --- | --- |
| `docs/env-install-guide-design.md:381-384` | 五个 runtime 产物不依赖 native/external | 声明构建与 `build:min` 都依赖 `native/external/emscripten/` | 改写注释；依赖在 `tsconfig.json` 与 rollup，grep `scripts/` 查不到 |
| `docs/prompt-review.md:712-716`（§5.3） | native/external「只写进安装提示词，标注 web-mobile 不需要」 | `emscripten/` 子目录必需；其它平台子目录（android/ios/win64…）才不需要 | §5.3 的结论本身（不进 `requiredFiles`）可以保留，但提示词那段必须反过来写 |
| `src/client.js:1287-1293` | 「`native/external/` 会只剩 emscripten 一项」 | 归档解压后 `native/external` **整个目录不存在** | 删掉这句 |
| `src/client.js:1264-1266` | CLI 与引擎各自「npm install 然后 build」，CLI 在前 | CLI 构建依赖引擎产物，顺序必须引擎在前 | 调整顺序并写明依赖 |
| `docs/env-install-guide-design.md:433-436` | 直连 codeload 即可 | 直连 58 KB/s，raw 域名拒绝连接 | 加镜像下载 |

---

## 7. 优化方案

四个阶段，按「收益 / 风险比」排序。P0 当天可做且零运行时风险；P1 解决下载；P2 解决构建；P3 是锦上添花。

### P0｜改安装提示词（纯文本，`src/client.js:1208-1331`）

预计收益：CLI 构建从 12 次降到 1–2 次，排障步数从 153 降到约 40，**省约 25–30 分钟**（不含网络）。

| # | 改动 | 对应弯路 |
| --- | --- | --- |
| 0.1 | 步骤 5.1 第 3 条改为：**`native/external/emscripten/` 是引擎构建的硬依赖**。做法：`GET https://api.github.com/repos/cocos/cocos-engine-external/git/trees/<checkout 对应 commit>?recursive=1` 取清单（约 7.7 MB），只下载 `emscripten/` 下 37 个文件（约 14.5 MB）到 `engine-src/native/external/emscripten/`，逐项比对 `size`。整仓归档数百 MB，不要下。tag 读 `cocos-cli-main/repo.json` 的 `external.tag`（本次为 `v4.0.0-10`） | 5.1、5.6 |
| 0.2 | 步骤 5 改为显式顺序：**引擎** `npm install --ignore-scripts` → `npm run build:declaration` → `npm run build`；**CLI** `npm install --ignore-scripts`（跳过会交互、会因缺引擎而失败的 postinstall）→ `npm run compiler:engine` → `npm run build:cc-module` → `npm run build`。并写明「CLI 的任何构建步骤都要等引擎五个产物齐全」 | 5.4、5.5 |
| 0.3 | 加「TypeScript 固定 5.4.5」：`npm install --no-save --ignore-scripts typescript@5.4.5`（仓库无 lockfile，`^5.4.5` 会解析到 5.9.3） | 5.4 |
| 0.4 | 加「引擎在 CLI 根外的 4 处补丁」（附录 B），或引用 P2 的补丁工具 | 5.2、5.7 |
| 0.5 | 步骤 3 加一句「先看 `cocos-cli-main/repo.json` 的 `engine.tag`，有就直接用；没有再按兼容策略 + tags API 挑」——本次 agent 是装完才发现 `repo.json` 里写着 `4.0.0-beta.3` | 省一步 |
| 0.6 | 「开始之前」加：安装根在工作区外，**先把会话权限切到自动批准**；临时文件一律放 `<root>/.staging/`（MSYS 的 `/tmp` 是 `E:\tmp`）；传给 `node.exe` 的路径写 `D:/...` 不写 `/d/...`；构建时把 DSH 自带 Node 放到 PATH 最前（`npm` 脚本里的 `node` 否则会解析到系统 Node 25） | 5.11、5.12 |
| 0.7 | 「完成后请报告」第 5 项改为「耗时必报；占用只统计一次，或跳过」；并写明「验证项目删除用显式路径，`rm -rf <目录>` 在工作区外会被安全网拦下」 | 5.9、5.11 |
| 0.8 | 加「把相关检查合并进一条命令，每次 `ops_bash` 往返约有 4 秒固定开销」 | 5.8 |
| 0.9 | 「改第三方源码之前先 `cp` 到 `.staging/`，再动手」 | 5.11 |
| 0.10 | 下载段写法见 P1（工具可用则调工具，否则 curl + 镜像前缀） | 5.3 |

同步修订：`docs/env-install-guide-design.md:369-384` 的注释、`docs/prompt-review.md` §5.3 的措辞、`README.md:1091-1108` 对提示词内容的概述。

提示词长度：现在约 3800 字符，改完预计 5000 字符左右，仍远低于输入框上限。

### P1｜下载加速：新增 Host 侧工具 `cocos_fetch`（暂名）

预计收益：引擎归档 26 分钟 → 数秒到数分钟；external 约 15 分钟 → 1 分钟以内；**省约 35–40 分钟**。

```text
cocos_fetch({
  url: string,                 // github.com / codeload.github.com / raw.githubusercontent.com / api.github.com 的 URL
  dest: string,                // 落盘路径，必须在安装根的 .staging/ 下
  expectedBytes?: number,      // 已知大小时传入，用于校验
  timeoutMs?: number
})
→ { ok, path, bytes, mirror, speedBps, elapsedMs, attempts: [{ mirror, http, bytes, verdict }] }
```

内部流程：

1. **规范化**：`codeload.github.com/<o>/<r>/zip/refs/<kind>/<name>` 改写成 `github.com/<o>/<r>/archive/<kind>/<name>.zip`（镜像普遍只认后者）。非 GitHub 主机直接拒绝。
2. **候选池**：直连 + 内置兜底 7 个（§4.2 两轮验证可用的那 7 个）+ 从 moretools.app 抓取的节点（缓存到 `<profile>/gh-mirrors.json`，24 小时过期；抓取失败就用内置）。
3. **测速选优**：并发对每个候选发 `Range: bytes=0-65535` 的请求，3 秒超时，按吞吐排序，取前 3 名依次尝试。
4. **下载与校验**：HTTP 200；`Content-Type` 不是 HTML；魔数匹配（zip `50 4B 03 04`、gzip `1F 8B`）；`expectedBytes` 相等；下载后文件大小与响应声明一致。`.tar.gz` 可额外用 `git get-tar-commit-id` 核对 commit。任一项不过即判失败、删除半成品、换下一个。
5. **全部失败**时返回直连的结果与各候选的判定，让 agent 自己决定。

要点：

- 工具只负责「取到一个校验过的文件」，不解压、不执行。
- 并发下载多个小文件（external 的 37 个）由同一工具的批量入口处理，或由 P0.1 的引导用一条命令并发 `curl` 经镜像完成。
- **供应链风险**：第三方镜像可以篡改内容。缓解：字节级校验 + 可在配置里关闭镜像或限定白名单 + 仅用于公开开源归档。

改动点：`src/tools/fetch-tools.ts`（新增）、`src/gating/names.ts:47-61`（`GATEABLE_TOOLS` 13 → 14）、`src/index.ts`（注册）、README 工具计数与说明、`scripts/verify-fetch.mjs`（新增，用本地桩服务器模拟「200 错误页 / 429 / 超时 / 截断」四种情况）。

### P2｜把构建补丁固化

预计收益：省约 10 分钟构建 + 约一半的排障步数；全新安装不再依赖模型现场读构建脚本。

两条路线，**先验证 A，不成再走 B**：

- **路线 A（目录联接，待验证）**：建 `cocos-cli-main/packages/engine` → `../../engine-src` 的目录联接，让引擎回到上游脚本约定的位置。若成立，`extend-public-dts.js` 与 `public-dts-rollup.js` 的两处改动可能不需要，5.4 的 `Debug Failure` 也可能消失。需要验证：`extend-public-dts.js` 判断「是否在 root 内」用的是 `path.resolve` 还是 `realpath`；`tsc -b` 的 `include` 是否会把联接目录卷进来。doctor 侧不受影响（`enginePath` 仍指 `engine-src`）。
- **路线 B（补丁表）**：附录 B 的 4 处改动做成带锚点的替换表，放进插件；新增工具 `cocos_patch_cli`：逐条检查「替换文已存在则跳过、锚点找不到则报告」，幂等、可 `--check`。带版本门控（`cocos-cli-main/package.json` 的 `version`），版本对不上时只报告不硬打。

两条路线都要先回答 §5.4 / §5.7 的「待验证」：TS 5.9.3 的崩溃和两处类型错误，究竟是版本问题还是「引擎在根外」的连锁反应。验证方法：在本机安装根把 `packages/engine` 联接建好，恢复 `typescript@5.9.3` 与 4 个 `.orig`，跑一次 `npm run build`。

同时给 `cocos_doctor` 加一条软提示（不改 `acceptCliCheckout` 的判定）：引擎解析成功但 CLI 缺 `dist/cli.js` 或缺平台资产时，输出「CLI 尚未构建，按安装提示词步骤 5 的顺序构建」。

### P3｜缓存与冷启动（低优先级）

| # | 改动 | 对应 |
| --- | --- | --- |
| 3.1 | `src/prompt.ts:204` 的 `Project: … Engine: …` 是 system prompt 里唯一的动态内容。两种改法：移到每次请求末尾的 reminder 里（不破坏前缀缓存）；或保持现状、接受每次状态变化重付一次。建议前者，但要先确认 DSH 是否支持插件向 user 消息注入 reminder | 5.14 |
| 3.2 | `cocos_create` 首次启动 daemon 的 initialize 超时从 60 秒放宽到 120 秒，或超时后内部重试一次 start | 5.10 |
| 3.3 | `FAILURE_PLAYBOOK` 的 `declaration-silent` 条目补一句指向 external | 5.6 |

### 更远的方向（不在本计划内）

一键安装工具（agent 只调一次，脚本内部完成下载、解压、依赖、构建、补丁、校验）。收益最大——模型步数降到个位数——但把 60 分钟的构建搬进一个工具调用，超时、取消、进度回报都要重新设计，建议 P0–P2 稳定后再评估。

---

## 8. 风险与待决策

| 事项 | 风险 | 建议 |
| --- | --- | --- |
| 第三方镜像 | 内容被篡改；节点随时失效 | 默认开启但字节级校验；提供关闭开关与白名单；内置兜底只放 §4.2 验证过的 7 个 |
| moretools 页面结构变化 | 抓不到节点 | 抓取失败静默回退内置列表，不报错 |
| 上游 cocos-cli 持续变动 | 补丁锚点失配 | 补丁带版本门控；失配时报告而不是硬打 |
| 新增工具 | `GATEABLE_TOOLS` 计数、README、`verify-gating` / `verify-workbench` 里的断言要同步（上次 11 → 13 的经验见 `docs/env-install-guide-design.md:79-82`） | 与 P1 一起改 |
| 提示词变长 | 每次安装多占约 1000 字符 | 可接受；它只在用户点按钮时进入会话 |

需要你决定：

1. 是否接受「经第三方镜像下载」作为默认行为？
2. P1 做成工具（一次调用、内置校验）还是只改提示词（让 agent 自己测速换镜像，多 2–3 步、无校验保障）？本文档建议工具。
3. 4 处补丁是放插件里（路线 B），还是先按路线 A 验证联接方案？
4. 本机残留：`D:\DSH-Data\cocos\smoke-test`（约 50 MB）与 `.staging/`（日志与备份）是否清理？

---

## 9. 验证计划

| 对象 | 方法 | 通过标准 |
| --- | --- | --- |
| P0 提示词 | 新增 `scripts/verify-install-prompt.mjs`：断言关键句存在、被推翻的句子不存在 | 含「`emscripten/` 是硬依赖」「`build:cc-module`」「`typescript@5.4.5`」「自动批准」；不含「web-mobile 不需要」「只剩 emscripten 一项」 |
| P0 提示词（端到端） | 把本机安装根改名让 doctor 探测不到，在新会话里用新提示词重装一次 | 步数 ≤ 60；CLI 构建失败 ≤ 1 次；最终 doctor `ok=true` |
| P1 `cocos_fetch` | `scripts/verify-fetch.mjs` 用本地桩服务器回放「正确文件 / 200 错误页 / 429 / 超时 / 截断」 | 后四种全部被拒并换下一个；正确文件字节一致 |
| P1（真实网络） | 对 cocos4 `4.0.0-beta.3` 归档调用一次 | 2 分钟内返回（视当时镜像速度），`bytes` = 93,786,346 |
| P2 | 恢复 `.orig` 与 TS 5.9.3，分别验证联接方案与补丁表 | `npm run build` 退出码 0，`dist/cli.js` 与平台资产存在 |
| 全量 | `npm run verify` | 现有脚本全绿 |

---

## 附录 A：会话证据索引

| 内容 | 定位 |
| --- | --- |
| 用户提示词全文 | `agent/inbox/spliced` seq=42（与 `src/client.js:1208-1331` 渲染结果一致） |
| 引擎下载统计 `SIZE=93786346 TIME=1575 SPEED=59538` | S3.27 `job_output` |
| `Debug Failure. False expression` | S3.9、S3.11 |
| `TS2306 … cc-module/index.js is not a module` | S3.16、S3.82 |
| `Input file … virtual-cc.d.ts not found` | S3.35 |
| `raw.githubusercontent.com` 连接超时 | S3.52 |
| `b2.d.ts` 截断（1378 / 23534） | S3.55 |
| 诊断输出「真因是 tsconfig types 的 7 条 external 路径」 | S3.61 文本 |
| `Could not load external:emscripten/webgpu/glslang.js` | S3.65 |
| `Missing referenced declaration`、`packages/engine` ENOENT | S3.122、S3.125 |
| `daemon.start-failed … within 60s` | S3.136 |
| `BLOCKED by CC Safety Net … rm.recursive-force-outside-cwd` | S3.149 |
| `403 account_restricted` | `turn/end` turn 1、turn 2 |
| system prompt 变化点 | `system/message` seq=999、seq=1104 对 seq=9 |

（S3.n 表示 turn 3 的第 n 步。）

## 附录 B：会话中打下的 4 处补丁

来源：`D:\DSH-Data\cocos\.staging\*.orig` 与当前文件的 `git diff --no-index`。共 4 个文件、40 行。

`cocos-cli-main/src/core/assets/manager/query.ts`

```diff
         if (meta?.subMetas?.[subId]?.name) {
-            return meta.subMetas[subId].name;
+            return meta.subMetas[subId].name ?? null;
         }
```

`cocos-cli-main/src/core/assets/asset-handler/assets/texture-base.ts`

```diff
+interface TextureBaseLike {
+    setWrapMode(wrapS: number, wrapT: number): void;
+    setFilters(minFilter: number, magFilter: number): void;
+    setMipFilter(mipFilter: number): void;
+    setAnisotropy(anisotropy: number): void;
+}
+
 // @ts-ignore
-export function applyTextureBaseAssetUserData(userData: TextureBaseAssetUserData, texture: cc.Texture2D) {
+export function applyTextureBaseAssetUserData(userData: TextureBaseAssetUserData, texture: TextureBaseLike) {
```

`cocos-cli-main/workflow/extend-public-dts.js`（两处）

```diff
     for (const source of program.getSourceFiles()) {
         if (program.isSourceFileDefaultLibrary(source) || /[/\\]@types[/\\]node[/\\]/.test(source.fileName)) continue;
+        {
+            const outside = path.relative(root, source.fileName).replace(/\\/g, '/');
+            if (outside.startsWith('../') || path.isAbsolute(outside)) continue;
+        }
         const name = destination(source.fileName).replace(/\.d\.[cm]ts$/, '.d.ts');
```

```diff
         for (const reference of source.referencedFiles) {
-            const target = sources.get(normalize(path.resolve(path.dirname(source.fileName), reference.fileName.replace(/\\/g, '/'))));
-            if (!target) throw new Error('Missing referenced declaration: ' + reference.fileName);
+            const resolved = normalize(path.resolve(path.dirname(source.fileName), reference.fileName.replace(/\\/g, '/')));
+            const target = sources.get(resolved);
+            if (!target) {
+                const outside = path.relative(root, resolved).replace(/\\/g, '/');
+                if (outside.startsWith('../') || path.isAbsolute(outside)) {
+                    edits.push({ start: reference.pos, end: reference.end, text: '' });
+                    continue;
+                }
+                throw new Error('Missing referenced declaration: ' + reference.fileName);
+            }
```

`cocos-cli-main/workflow/public-dts-rollup.js`

```diff
-    for (const name of ['cc.d.ts', 'cc.editor.d.ts']) staged.set(path.join(packageRoot, name), fs.readFileSync(path.join(root, 'packages/engine/bin/.declarations', name), 'utf8'));
+    const engineDeclarationsDir = path.join(require('./engine-path').resolveEnginePath(root), 'bin', '.declarations');
+    for (const name of ['cc.d.ts', 'cc.editor.d.ts']) staged.set(path.join(packageRoot, name), fs.readFileSync(path.join(engineDeclarationsDir, name), 'utf8'));
```

---

## 10. 实施记录（2026-11-30）

方案已按四个阶段的建议落地。下面是结果、与方案的偏差，以及没做的事。

### 已落地

| 阶段 | 结果 | 验证 |
| --- | --- | --- |
| P0 提示词 | [client.js](../src/client.js) 的 `buildInstallPrompt` 重写：external 改为必需、顺序改为 引擎 → cc-module → CLI、加目录联接与「不写 `config.local.json`」、加下载规则与环境陷阱、`du` 只统计一次 | `npm run verify:install-prompt`，46 项全过（含负控） |
| P1 下载工具 | [fetch-tools.ts](../src/tools/fetch-tools.ts) 新增 `cocos_fetch`：单文件与仓库子目录两种模式；测速选路、流式下载、四项校验、失败换下一条；只写安装根之下 | `npm run verify:fetch`，51 项全过（本地桩）；`--live` 对 94 MB 归档实测通过 |
| P2 构建 | 路线 A 验证成功，提示词步骤 5c/5e/5f 与步骤 6 按联接方案改写 | 见下 |
| P3 | `declaration-silent` 的 fix 补上指向 external；daemon 启动预算 60 s → 120 s | `npm run verify:prompt`，41 项全过 |

### P2 的验证结论：4 处补丁与 TypeScript 降级都不需要

在 `cocos-cli-main` 的副本上还原附录 B 的 4 处补丁、把 TypeScript 换回 5.9.3、删掉 `config.local.json`、
建目录联接 `packages/engine → engine-src`，然后 `npm run build:cc-module` + `npm run build`：

- 退出码 0，**85 秒**（本会话最后一次成功构建是 159 秒），没有任何类型错误，也没有 `Debug Failure`；
- `dist/cli.js` 与平台资产都在，`node dist/cli.js doctor --json` 报 `ok=true`、引擎解析到 `engine-src`。

也就是说 §5.2、§5.4、§5.7 的三个问题——`extend-public-dts.js` 拒绝根外声明、`tsc` 的 `Debug Failure`、
`query.ts` 与 `texture-base.ts` 的类型错误——**全是「引擎在 CLI 根之外」这一个前提的连锁反应**。
上游 CI 自己也是用 junction 把外部引擎挂到 `packages/engine` 的（`workflow/sdk-ci-tests.js:81`）。
所以补丁表工具（路线 B）不需要做，§5.4 与 §5.7 里标「待验证」的两条现在有答案了。

### 与方案的偏差

1. **补丁固化没做**——联接方案成立后不需要（见上）。
2. **external 不再让 agent 用 curl 逐个下载**：`cocos_fetch` 的 `tree` 模式一步完成并按清单的 size 逐个校验；
   提示词里保留了无工具时的手工做法作为兜底。
3. **加了「下载中途太慢就换路」**：真实链路验证时同一个归档一次 5.6 秒、一次 285 秒（镜像吞吐随时段大幅波动），
   而测速只看前 64 KB。现在下载 20 秒后平均速度低于 200 KB/s 且还有别的线路时，放弃当前线路换下一个；最后一条不放弃。
4. **镜像默认开启**（决定 1 的建议）：`mirror: false` 或宿主环境变量 `COCOS_FETCH_MIRROR=off` 可关闭。

### 没做的

- **§5.14 system prompt 的动态行**：要保住缓存必须把这行移到请求末尾，那需要 DSH 侧向 user 消息注入内容的能力，
  没有调研，风险高于收益。保持现状。
- **README 里约 18 处「13 个工具」的文案**：都在工作区开关章节，另一个会话正在重写那些章节，留给那边收尾时统一改。
  代码与验证脚本里的计数已经全部改成 14（`GATEABLE_TOOL_COUNT` 自动跟随）。
- **本机现有安装没有迁移**：`D:\DSH-Data\cocos` 仍是旧布局（4 处补丁 + TypeScript 5.4.5），能正常工作，没有动。
  要迁移的话：建联接、删 `config.local.json`、还原 4 个 `.orig`、装回 `typescript@5.9.3`、重跑 `build:cc-module` 与 `npm run build`。

### 这一轮没有碰真实安装

实验在副本上做，做完已删除；真实安装与引擎目录在前后各核对过一次，文件数一致。实验日志留在
`.staging/cli-experiment/`。
