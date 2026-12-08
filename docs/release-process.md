# 发布与上架流程（dsh-cocos-workbench）

从「决定版本号」到「发布后自检」的完整流程。适用于本仓库任意一次正式发布，命令按 Windows PowerShell 5 编写，macOS/Linux 把 `Get-FileHash` 换成 `sha1sum` / `sha256sum` 即可。

核心顺序不能颠倒：**定版本 → 升版本 → 构建验证 → 提交打 tag → npm 发布 → GitHub Release 传附件 → 发布后自检**。市场条目的 `tarball` 指向 Release 附件，附件又取自 npm 发布包，任何一步提前都会拿到 404 或对不上的哈希。

> 市场条目（第 7 节）只在首次收录、改名、改能力声明或停发 npm 时才需要动。日常发版**不用再提市场 PR**——条目的 `tarball` 已改成 `releases/latest/download/dsh-cocos-workbench.tgz`，配合第 6 节多传的那份无版本号附件，链接永远指向最新 Release。

> 本文只是文档，不在 `package.json` 的 `files` 白名单里，不会进 npm 包，也不影响 Release 附件的字节一致性。

---

## 1. 版本号怎么定

`package.json` 的 `version` 是唯一真源：tag、Release 标题、市场 tarball 路径都必须和它一致。

### 1.1 三条判定线，按顺序问

1. **有没有破坏对外契约？** 有 → `0.x` 阶段升 **minor**（`0.1.4` → `0.2.0`）；已到 `1.x` 升 **major**。
2. **有没有新增能力？** 有（新工具、新路由、新配置项、新页签、新平台、新模式）→ 升 **minor**。
3. **只有修复、文档、测试、内部重构？** → 升 **patch**。

同时存在多类改动时**就高不就低**：一个破坏性改动 + 十个 bug 修复，仍然是 minor（或 major）。

版本号只看**对外可见面**，不看改动量：3000 行的内部重构可以是 patch，一行参数改名可能是 minor。

### 1.2 什么算「破坏对外契约」

对本插件而言，下列任一变化都算：

| 面 | 具体项 |
|---|---|
| 工具 | `cocos_*` 工具的名字、参数名/类型、返回信封字段、错误码语义 |
| HTTP 路由 | `/plugins/dsh-cocos-workbench/*` 的路径、方法、请求/响应字段 |
| 配置 | `cordis.patch.yml` 里的插件行（`cliPath`、`enginePath`）、`settings.json`、`cocos-switch.json` 的键与含义 |
| 安装/加载契约 | `dsh.bundle.patch`、`dsh.client`、`exports` 的 `./locale/*.json` 子路径 |
| 宿主前提 | `peerDependencies` 范围收窄、最低 DSH 版本抬高、`engines.node` 抬高 |
| 用户脚本依赖的行为 | `/__device/*` 的 `Host`/`Origin` 校验、取消构建会停掉该项目 MCP server、显式项目路径的报错方式 |

**不算**破坏性（哪怕用户能感知）：

- 新增可选参数/可选字段，不传时行为不变
- 新增工具、新增路由、新增页签、新增语言
- 修 bug——即使修完行为「变了」，只要旧行为本来就是错的
- 面板配色、布局、文案（除非改的是主题 token 契约本身）
- 纯内部重构、依赖升级、测试改动

### 1.3 `0.x` 阶段的破坏性变更

语义化版本对 `0.x` 的定义是「公开 API 不稳定」。本仓库采用的策略：

- **破坏性变更走 minor**（`0.1.4` → `0.2.0`）。用户写的 `^0.1.4` 不会自动跨到 `0.2.0`，升级是显式动作。
- **绝不用 patch 承载破坏性变更**。`0.1.4` → `0.1.5` 落在 `^0.1.4` 范围内，用户会在不知情的情况下拿到不兼容版本。
- **不为了破坏性变更提前跳到 `1.0.0`**。`1.0.0` 是「公开契约稳定、愿意承诺兼容」的宣言，不是破坏性的逃生舱。
- `1.0.0` 的触发条件写死成可验证的：工具、路由、配置三张表连续两个 minor 无破坏性变化，且 README 明确写出兼容承诺。
- 如果确实要同时维护两条线（例如 `0.2` 与 `0.3`），用 dist-tag + 补丁分支（`latest` / `legacy`），不要靠版本号暗示——版本号只能表达先后。

### 1.4 预发布版本

开发中、还没准备让市场用户拿到的版本：

- 版本形如 `0.2.0-dev.1`、`0.2.0-dev.2`，`-dev.N` 只在冲刺内部递增。
- 发布用 `npm publish --tag dev`，**不要**更新市场条目，也不要建正式 Release 的附件。
- 转正时删掉 `-dev.N` 变成 `0.2.0`，按正式流程完整走一遍；`dev` tag 不删，留作下一轮迭代的落点。
- 预发布版本号里的 `-dev` 与 `publishConfig.tag: latest` 冲突，npm 会要求显式 `--tag`，这是保护，不要绕过。

### 1.5 本仓库判例

| 版本 | 内容 | 判定 | 理由 |
|---|---|---|---|
| 0.1.0 | 14 个工具默认关闭、移除 `/cocos` 命令、工作台布局重构 | minor | 移除命令 + 默认值反转，属破坏性；`0.x` 走 minor |
| 0.1.1 | 只修 daemon 用失效 `enginePath` 启动 | patch | 纯缺陷修复，对外契约未变 |
| 0.1.2 | 40 处审查修复 + 手机壳输入映射 + 新项目 `assets/` 骨架 | minor | 有新增行为（输入映射、骨架），即使大半是修复，仍取高 |
| 0.1.3 | 新增 `cocos_game` 工具、工作台布局 v3、插件图标 | minor | 新工具 = 新能力 |
| 0.1.4 | 工作台继承宿主主题 + 目录被删后回到无项目 | minor | 新增 theme 集成能力；若只有「幽灵项目」修复则是 patch |
| 0.0.2-dev.1 / .2 | 安装根固定、环境闭环工具等迭代 | 预发布 | `--tag dev`，不上市场 |

反例（假设）：把 `cocos_game` 的 `act` 参数从 `actions[]` 改名为 `steps[]`，即使同时修了十个 bug——`0.x` 下是 minor，`1.x` 下是 major，绝不是 patch。

### 1.6 什么时候发

- 一批改动一起发，不为每个 commit 发版。
- 一天内连发多个 patch 只在「上一个版本阻断使用」时成立；否则攒到下一个版本。
- 已在市场挂出的版本**不重发、不改内容**。发错了走 `npm deprecate` + 补丁版本（见第 9 节）。

---

## 2. 升版本

只改两个文件：`package.json` 的 `version` 与 `package-lock.json` 的根版本。用 npm 改写，避免漏改：

```powershell
cd e:\A08_AIGC\game\OpenCocos\dsh-cocos-workbench
$v = "0.2.0"                     # 按第 1 节判定出的版本
git status --short               # 应当干净；有改动先处理
git fetch origin; git status -sb # 与 origin/main 对齐
npm whoami                       # 已登录且有发布权限
npm version $v --no-git-tag-version
git diff --stat                  # 应当只有 package.json / package-lock.json 各几行
```

- `--no-git-tag-version` 必须带：提交与打 tag 放到验证通过之后。
- 不要手改 `lib/`（构建产物，且被 `.gitignore` 忽略）。
- 题目里的版本就是最终 tag、Release、市场链接用的版本，之后不再变。

---

## 3. 构建与验证

```powershell
npm run build     # tsc + scripts/build-client.mjs
npm run verify    # 串行跑 17 个回归脚本，开头先 build 一次
```

- `verify` 全绿是发布门槛。
- 本机已知会红的 3 项（engine/cli 路径写死、§10.4 构建）属于环境限制，写进提交说明，不要当成新回归。
- 改动涉及 daemon / 构建 / 预览 / Agent 试玩时，再补 `npm run verify:all`。
- 只改 `locale/` 至少跑 `npm run verify:locale`：它同时校验 `meta.detail` 指向的文件存在且在 `files` 白名单里。

> 只想把构建产物装进本机 profile 试一下、不走 npm 时，见 [`docs/local-profile-install.md`](local-profile-install.md)。
> 那里有一条容易踩的坑：目录型 `file:` 依赖不会因为目录内容变化而被 pnpm 更新，必须先删 `node_modules/<包>` 再 install。

打包预检（不发布，只看内容）：

```powershell
npm publish --dry-run 2>&1 | Select-String "locale/|docs/DETAIL|icon.svg|lib/index.js|cordis.patch.yml"
```

必须看到 `locale/en.json`、`locale/zh.json`、`docs/DETAIL.md`、`docs/DETAIL.zh.md`、`cordis.patch.yml`。少任何一条，市场详情页或中文显示名会静默回落甚至报错。

---

## 4. 提交并打 tag

提交信息沿用 `feat(release): <version> <一句话主题>`，正文写「改了什么 / 验证」：

```powershell
git add package.json package-lock.json
git commit -m "feat(release): $v <一句话主题>"
git tag -a "v$v" -m "dsh-cocos-workbench $v"
git push origin main
git push origin "v$v"
```

- tag 用**附注 tag**（`-a`），与历史一致；不要轻量 tag。
- tag 名固定 `v<version>`，与 `package.json` 严格一致。
- 先推 `main` 再推 tag，确保 tag 指向的提交已在远端。

---

## 5. npm 发布

```powershell
npm publish
```

- `prepack` 会自动再跑一次 `npm run build`，构建失败则发布中止。
- 开了 2FA 加 `--otp <六位码>`。
- 稳定版走 `publishConfig.tag: latest`，无需额外参数；预发布版必须 `npm publish --tag dev`。
- 发布后**看产物，不看提示**：

```powershell
npm view dsh-cocos-workbench@$v version dist.shasum dist.fileCount dist.tarball
```

要求：`version` 等于 `$v`，`dist.tarball` 能直接下载，`dist.fileCount` 与本版包内容一致（0.1.x 系列约 390）。`latest` 仍是旧版本或 tarball 404 时，等几分钟再查，不要重复发布同一版本。

国内镜像同步（读者默认走镜像，建议做）：

```powershell
curl.exe -X PUT https://registry.npmmirror.com/dsh-cocos-workbench/sync
```

---

## 6. GitHub Release + 附件

**附件必须取自 npm registry**，不要在本地 `npm pack` 后上传——只有取自 registry 才能声称「与 npm 包逐字节一致」，哈希才对得上 `dist.shasum`。

```powershell
$p = Join-Path $env:TEMP "dsh-cocos-workbench-$v.tgz"
curl.exe -sL -o $p "https://registry.npmjs.org/dsh-cocos-workbench/-/dsh-cocos-workbench-$v.tgz"
(Get-Item $p).Length
(Get-FileHash $p -Algorithm SHA1).Hash.ToLower()
(Get-FileHash $p -Algorithm SHA256).Hash.ToLower()
```

两个哈希与 `npm view ... dist.shasum` 对一遍，一致再上传。

建 Release（二选一）：

- **网页**：仓库 → Releases → Draft a new release → 选已推送的 tag `v<version>` → 标题 `v<version> — dsh-cocos-workbench <version>` → 粘贴发布说明 → 把 `%TEMP%\dsh-cocos-workbench-<version>.tgz` 拖进附件区 → **再拖一次同一份文件，把附件名改成不带版本号的 `dsh-cocos-workbench.tgz`**（两个附件字节相同，见下）→ Publish release。
- **gh CLI**（本机未安装，需要时先 `winget install GitHub.cli` 并 `gh auth login`）：

  ```powershell
  # 发布说明先写成临时文件，例如 $env:TEMP\release-notes.md
  gh release create "v$v" "$env:TEMP\dsh-cocos-workbench-$v.tgz" `
    --repo WantToSnuggle/dsh-cocos-workbench `
    --title "v$v — dsh-cocos-workbench $v" `
    --notes-file "$env:TEMP\release-notes.md"

  # 再补一份不带版本号的同名副本，供市场 latest 链接使用（字节相同，只改附件名）
  Copy-Item "$env:TEMP\dsh-cocos-workbench-$v.tgz" "$env:TEMP\dsh-cocos-workbench.tgz"
  gh release upload "v$v" "$env:TEMP\dsh-cocos-workbench.tgz" --repo WantToSnuggle/dsh-cocos-workbench
  ```

发布说明模板（照填，保留章节顺序）：

````markdown
<version>：<一句话主题，讲清最重要的一件事>。

**改了什么**

- **<主题 A>**
  - <用户能感知的变化>
- **<主题 B>**
  - <用户能感知的变化>
- **验证**
  - <新增了哪些断言>；本机 <脚本> <通过数>/<总数>（如有关联的环境性失败要写明）。

**升级提示（相对 <上一个版本>）**

- <要不要迁移配置 / 要不要重启 / 行为变化清单>

**安装**

从 npm：

```bash
dsh plugin --profile web add dsh-cocos-workbench
```

或从本 Release 附件 `dsh-cocos-workbench-<version>.tgz`：

```bash
dsh plugin add file:dsh-cocos-workbench-<version>.tgz
```

**制品**

- npm：`dsh-cocos-workbench@<version>`
- `dsh-cocos-workbench-<version>.tgz`（<字节数> 字节，<file 数> files），与 npm 发布包逐字节一致
  - shasum `<sha1>`
  - sha256 `<sha256>`
````

> 示例：0.1.4 的说明写的是「工作台完全继承 DSH 主题、修掉项目目录被删后卡死」，并按上面四段给出升级提示与制品哈希，可作行文参考。

发布后验证链接真的能下：

```powershell
curl.exe -sIL "https://github.com/WantToSnuggle/dsh-cocos-workbench/releases/download/v$v/dsh-cocos-workbench-$v.tgz" |
  Select-String "^HTTP/|content-length"
```

必须是 `200`，且 `content-length` 与本地文件大小一致。

> ⚠️ **`releases/latest/download/` 只在请求时解析 `latest`，文件名照字面取。** 所以 Release 里必须有一份**不带版本号**的 `dsh-cocos-workbench.tgz`；只要附件名带版本号又挂在 `latest/` 下，这个链接提交当天有效、下次发版就 404。两份附件字节相同（同一份 registry 产物，只改附件名），哈希都对得上 `dist.shasum`。

> 为什么用 `latest` 而不是钉 tag：钉 tag 的链接永不过期，但**每次发版都要手动提一次市场 PR** 改那一行。改成 `latest` + 无版本号附件后，发版只需在 Release 里多传一份副本，市场条目从此不用再动。

> 代价（已知并接受）：市场站的 `releaseManifest` 只认 `releases/download/<tag>/<file>` 形式，换成 `latest/` 后该条目不再提供 release 版本元数据。本插件已在 npm 上，站点版本号取自 npm，不受影响；**若将来停发 npm，需要把条目改回钉 tag 写法**。

---

## 7. awesome-dsh-plugin 市场条目

仓库：`awesome-dsh-plugin/awesome-dsh-plugin`，数据源是**一个插件一个 YAML**，两个 README 由脚本生成，**不要手改 README**。

条目文件：

`data/plugins/WantToSnuggle__dsh-cocos-workbench.yml`

```yaml
url: https://github.com/WantToSnuggle/dsh-cocos-workbench
name: WantToSnuggle/dsh-cocos-workbench
category: dev
description:
  en: Drives Cocos Creator 4 projects inside DSH — project scaffold, async build, local preview, scene tools and a right-side workbench.
  zh: 在 DSH 里驱动 Cocos Creator 4 项目——建项目、异步构建、本地预览、场景工具与右侧栏工作台。
tarball: https://github.com/WantToSnuggle/dsh-cocos-workbench/releases/latest/download/dsh-cocos-workbench.tgz
```

### 日常发版：这一节不用做

条目的 `tarball` 已改成 `releases/latest/download/` + **不带版本号**的附件名。`latest` 每次请求都重新解析，文件名永远存在，所以**以后每次发版都不需要再改条目、不需要再提市场 PR**——只要按第 6 节在 Release 里多传一份无版本号副本即可。

站点版本号与下载量由构建从 registry / Release 自动采集，市场卡片显示的安装命令是 `dsh plugin --profile web add dsh-cocos-workbench`（npm 优先），与条目里写的版本无关。

### 什么时候才需要动条目

| 情况 | 要做什么 |
|---|---|
| 插件改名 / 换仓库地址 | 改 `url` 与 `name`，文件名也要跟着改 |
| 能力声明变了 | 改 `description`——会被维护者拿去和代码逐句核对，夸大是唯一会被打回的原因 |
| 以后停发 npm | 把 `tarball` 改回钉 tag 写法，否则站点拿不到版本元数据（见第 6 节） |
| 首次收录 | 新增文件 + PR |

### 真要改时的操作步骤

**网页（无需本地克隆）**

1. 打开 `WantToSnuggle/awesome-dsh-plugin`（自己的 fork），点 **Sync fork** 与上游 `main` 对齐。
2. 进入条目文件，点铅笔编辑。
3. Commit message：`Update WantToSnuggle/dsh-cocos-workbench: <改了什么>`，选择 **Create a new branch**。
4. 发起 PR，base 选 `awesome-dsh-plugin:main`，标题同上。

**命令行等价做法**

```powershell
cd $env:TEMP
git clone https://github.com/WantToSnuggle/awesome-dsh-plugin.git
cd awesome-dsh-plugin
git remote add upstream https://github.com/awesome-dsh-plugin/awesome-dsh-plugin.git
git fetch upstream
git switch -c "update-dsh-cocos-workbench-<改动>" upstream/main
# 编辑 data/plugins/WantToSnuggle__dsh-cocos-workbench.yml
git add data/plugins/WantToSnuggle__dsh-cocos-workbench.yml
git commit -m "Update WantToSnuggle/dsh-cocos-workbench: <改了什么>"
git push -u origin "update-dsh-cocos-workbench-<改动>"
```

**PR 正文模板**

```markdown
<一句话说明改了什么，例如：更新 `WantToSnuggle/dsh-cocos-workbench` 的描述以匹配新能力。>

## 改动
只改一个文件：`data/plugins/WantToSnuggle__dsh-cocos-workbench.yml`

## 为什么
<与 Release 说明或代码一致的一到两条理由>

## 校验
- <如涉及 tarball：附件与 npm 包逐字节一致，<字节数> 字节，shasum `<sha1>`，sha256 `<sha256>`>
- <如涉及能力声明：对应的工具/路由在仓库中的位置>

## English
<One sentence saying what changed.>
```

**CI 自动检查什么**（红了不经过人）

| 检查 | 要求 |
|---|---|
| 条目数量 | 一个 PR 最多 3 条（本仓库固定 1 条） |
| 文件名 | 必须等于 `url` 推出的 slug：`owner__repo.yml` |
| `url` | `https://github.com/owner/repo` 形状 |
| `category` | 必须是允许值之一（当前 `dev`） |
| `description.en` | 存在、非空、单行、以句号结尾 |
| `icon` / `tarball` | 出现时必须托管在 GitHub，且分别是位图 / `.tgz` |
| `dsh.bundle` | 从仓库 `package.json` 读，只声明 `dsh.client` 会失败（本仓库两者都有） |
| 仓库年龄 | 创建满 1 天 |
| 生成一致性 | `awesome-lint` + 站点构建，README 必须能由数据重新生成 |

> CI 只校验 `tarball` 的形状（https + GitHub Release 托管 + `.tgz`），不检查它是否还能下载；是否失效由站点构建的 `probe-tarballs.mjs` 每天探测，失效只会把该字段从站点上摘掉，不会让 PR 变红。

**本机预检（可选）**

```powershell
npm ci
node scripts/generate-readme.mjs
git status --short   # 生成的 README 改动不要带进 PR
git restore README.md README.zh.md
```

**同一条目已有 open PR 时**：把修复推到**同一分支**，不要另开 PR——同一文件两条 PR 会互相冲突。维护者打 `held: author` 时，推完修复留**一条**评论说明改了什么即可，不要反复推送或追问。

**合并后**：站点自动重建，不需要再改任何文件；条目版本与下载量由构建从 registry / Release 自动采集，yml 里**不要**手写 `npm:` 字段（会被校验拒绝）。

---

## 8. 发布后自检

```powershell
# 1) npm 侧
npm view dsh-cocos-workbench version dist-tags.latest dist.shasum

# 2) Release 附件
curl.exe -sIL "https://github.com/WantToSnuggle/dsh-cocos-workbench/releases/download/v$v/dsh-cocos-workbench-$v.tgz" |
  Select-String "^HTTP/|content-length"

# 2b) 市场实际使用的无版本号链接（必须 200，且与上一份同样大小）
curl.exe -sIL "https://github.com/WantToSnuggle/dsh-cocos-workbench/releases/latest/download/dsh-cocos-workbench.tgz" |
  Select-String "^HTTP/|content-length"

# 3) 干净 profile 真装一遍（市场读的就是这条路径）
dsh plugin --profile releasetest add dsh-cocos-workbench
```

装完确认：插件页显示名/描述正常（locale 生效）、面板能打开、`cocos_doctor` 能跑。确认后可以删掉 `releasetest` profile。

---

## 9. 回滚与补救

- **版本能用但有缺陷**：发补丁版本，不要动已发布的 tag。`npm deprecate dsh-cocos-workbench@<version> "<原因>"` 比 `unpublish` 安全（后者有 72 小时限制，且会破坏别人的 lockfile）。
- **Release 附件传错**：删除附件后重新上传**同一份字节**并核对哈希；一旦市场条目已指向该 tag，**永远不要移动或重建这个 tag**——URL 不变而内容变了，别人算出的哈希就对不上。
- **市场条目写错**：只改自己那一个 yml 再提 PR，不要动别人的条目，不要手改 README。
- **CI 红**：按报错改同一分支并推送；`READMEs match data/plugins` 这类红通常是分支落后于 `main`，由维护者合并时重生成，不归你修。

---

## 10. 注意事项速查

1. 版本号按第 1 节判定；`0.x` 破坏性变更走 minor，patch 只给修复。
2. 顺序固定：升版本 → 构建/验证 → 提交打 tag → `npm publish` → 建 Release 传两份附件（带版本号 + 不带版本号）→ 发布后自检。市场条目日常发版不用动。
3. 附件从 **registry** 下载，不从本地 `npm pack`。
4. 附件同时传两份：带版本号的 `dsh-cocos-workbench-<version>.tgz`（钉 tag 的永久链接）和不带版本号的 `dsh-cocos-workbench.tgz`；市场 `tarball` 用 `releases/latest/download/dsh-cocos-workbench.tgz`，以后发版不用再改市场条目。
5. tag 用附注 tag，`v` 前缀，版本与 `package.json` 严格一致。
6. `files` 白名单别漏 `locale`、`docs/DETAIL*.md`、`icon.svg`、`cordis.patch.yml`；`*.tgz` 已被 `.gitignore` 忽略。
7. `dsh.bundle.patch` 是市场收录硬门槛，只留 `dsh.client` 会被 CI 拒。
8. 官方 `@deepseek-ai/*` 走 `peerDependencies`，预发布区间要带显式预发布分支，否则所有 rc 版本被静默排除。
9. 真要改市场条目时：只改自己那一个 yml；同条目已有 open PR 就推同一分支；不手改 README、不加 `npm:` 字段。
10. 发布后四件自检：`npm view`、带版本号附件 HTTP 200、**无版本号 `latest` 链接 HTTP 200**、干净 profile 安装。
