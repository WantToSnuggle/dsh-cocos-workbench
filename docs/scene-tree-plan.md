# 场景节点树需求

> 结论先行：**节点树值得做，但它不是"编辑器的缩小版"，而是"agent 改动的验收窗口"。**
> 数据源应该读 `.scene` 文件（0.9ms），不该走 MCP（N 个节点 N 次往返）。
> 单看节点树回答不了"资源被谁用"——必须和资源页联动才有那个价值。

## 一、这个功能要解决什么

### 不是这个

- ❌ 不是"在插件里编辑场景"——Cocos Creator 编辑器已经存在，插件做不出更好的
- ❌ 不是"浏览项目里所有场景"——那是资源页 `.scene` 筛选已经做的事

### 是这个

**agent 说"我给 Canvas 加了个 ScoreLabel，挂在 HUD 下面"，你要能一眼确认它说的是不是真的。**

现在的情况：agent 改完场景，你只能看它打的字。它说"加好了"，你就得信。
想验证，只能开编辑器——但 agent 干活的时候你往往没开。

节点树补的就是这一段：**agent 改完，刷新一下，看见结构真的变了。**

## 二、数据从哪来（实测对比）

这是整个方案的技术核心，先给结论：**读文件，不走 MCP。**

### 实测数据

| 方案 | 耗时 | 能看到几层 | 数据是否最新 |
| --- | --- | --- | --- |
| 直接读 `.scene` 文件 | **0.9ms**（0.6ms 解析 + 0.3ms 建树） | **全树** | 磁盘上的状态 |
| MCP `scene-query-current` | 一次 HTTP 往返（几十 ms 起） | **只有一层** | 编辑器内存（含未保存） |
| MCP `scene-query-node` + `includeChildren` | 每次往返一层 | **只有一层** | 编辑器内存 |

### 为什么 MCP 不行

实测 `D:/DSH-Data/cocos/smoke-test` 的 `Main.scene`，造了一条 `L1/A/B/C/D/E/F/G/H` 的十层链，然后：

```
scene-query-current
  → 返回 Main Light / Main Camera / L1                    ← L1 的子树一个都没出来

scene-query-node("L1", includeChildren: true)
  → children: [ { path: "L1/A" } ]                        ← 只到 A，B/C/D/…/H 全没有
```

**`includeChildren: true` 只给一层。** 要拿全树，N 个节点就是 N 次往返。100 个节点的场景 = 100 次 HTTP，按每次 20ms 算就是 2 秒，而且每次都会打断用户操作。

### 为什么读文件够用

场景文件就是一个 JSON 数组，节点之间用 `__id__` 索引引用：

```json
[
  { "__type__": "cc.SceneAsset", "_name": "Main" },
  { "__type__": "cc.Scene", "_name": "Main", "_children": [{ "__id__": 2 }, { "__id__": 5 }] },
  { "__type__": "cc.Node", "_name": "Main Light", "_id": "c0y6F5f+pAvI805TdmxIjx", "_components": [{ "__id__": 3 }] },
  { "__type__": "cc.DirectionalLight" },
  ...
]
```

递归展开 `_children` 就是整棵树，一次读完。实测建出来的树和 MCP 返回的 `nodeId` **完全一致**：

```
Main
├─ Main Light   c0y6F5f+pAvI805TdmxIjx  [cc.DirectionalLight]
└─ Main Camera  c9DMICJLFO5IeO07EPon7U  [cc.Camera]
```

`prefab` 文件同构，只是根对象是 `cc.Prefab` 而不是 `cc.SceneAsset`，一份代码能同时吃两种。

### 代价是什么

**看不到编辑器里未保存的改动。**

这个代价可以接受，理由：agent 用 MCP 改场景后，正确流程是调 `scene-save` 落盘。如果它没 save，那才是真问题——树里看不到反而暴露了这个问题。

**保底方案**：树顶部显示文件 mtime，加一个"重新读取"按钮。文件变了（`fs.watch` 或 mtime 比对）自动重读，成本 0.9ms，重读一百次也不卡。

## 三、界面长什么样

### 先说一个必须先解决的缺口

插件里**现在没有"当前场景"这个概念**。查证结果：

- `src/client.js:4527` 的 `.scene` 筛选只是文件类型筛选，双击不响应（`src/client.js:4949` 的 `onDoubleClick` 只在 `isImage` 为真时挂）
- 工作台没有任何记录"打开哪个场景"的状态（`src/workbench/project-selection.ts` 只存项目/平台/调试开关）
- Cocos 的启动场景配置在 `settings/v2/packages/builder.json`，但 `smoke-test` 工程的 `settings/v2/packages/` 下只有 `engine.json` 和 `project.json`，**没有 builder.json** —— 说明连"项目默认场景"都不一定读得到

所以「场景」页必须先回答：**看哪个场景？**

三个选项：

| 方案 | 怎么做 | 代价 |
| --- | --- | --- |
| A. 页内下拉选场景 | 扫 `assets/**/*.scene`，列成下拉框，选中的记住 | 多一次扫描（实测 29 个资源 0.4 秒内），要新增"选中场景"的持久化状态 |
| B. 只显示启动场景 | 从 `builder.json` 读 `startScene` | 文件可能不存在（已实测 smoke-test 就没有） |
| C. 从资源页点进来 | 资源页双击 `.scene` → 跳到场景页 | 改动跨两个页面，且资源页当前对 `.scene` 完全无响应 |

**推荐 A**，理由：不依赖 `builder.json` 存在，用户能看任意场景，实现最直白。记住选中项，下次进页面不用重选。

### 位置：新增第 5 个页签「场景」

现有 4 个：`游戏 / 文档 / 资源 / 参数`。加 `场景` 变 5 个。

**宽度已核算**：`.cw-tab` 是 `padding: 0 12px`（`src/client.js:318`），中文两字约 28px，单个 tab 约 52px；`.cw-tabs` 有 `gap: 4px`（`src/client.js:315`），5 个 tab 合计约 276px。320px 窄栏减去左右 padding 16px 是 304px，**放得下，不需要缩写**。

**为什么不塞进资源页**：资源页的「场景」筛选是文件类型筛选（找 `.scene` 文件），节点树是"打开某个场景看结构"，两者职责不同，混在一起会让筛选条更乱。

### 结构：一棵缩进树

> **落地时的变更**：上面这版纵向缩进草图最终没有采用，实现改成了**横向卡片树**
> （`src/client.js:745-799` 的 CSS、`SceneBranch` 在 `:7090-7160`）。原因是纵向列表里
> 每个节点要占一行（卡片 92px 宽 + 缩略图区 + 组件图标），一层 100px 上下，
> 工作台侧栏一屏只能看到五六层；横向排布同一屏能看到十几层，缩略图也有地方放。
> 下面「窄栏下的行为」与验收第 5 条已按横向树重写。

```
┌─────────────────────────────────────┐
│ [Main.scene  ▾]      12-10 09:48 ⟳ │  ← 场景下拉 + mtime + 刷新
├─────────────────────────────────────┤
│ ▾ Main                              │  ← 根，默认展开
│   ├─ Main Light          💡         │  ← 组件用小图标
│   ├─ Main Camera         📷         │
│   └─ ▾ Canvas                       │
│       ├─ ▾ HUD                      │
│       │   ├─ ScoreLabel  🏷         │
│       │   └─ LifeBar     ▣          │
│       └─ Btn             ▣ 🔘       │
└─────────────────────────────────────┘
```

- **层级**用缩进（纵向草图）/ 卡片嵌套（最终实现）表示，不用 `└─` 这种字符画（窄栏下会错位）
- **点击行**展开/折叠子树；叶子节点点击无反应（不做选中态，因为没有"编辑"）
- **组件**用图标 + 悬停显示类型名（`cc.Label`、`cc.Sprite`、`cc.Button`）
- **inactive 节点**整行降透明度（`_active: false` 很常见，隐藏起来会让人误判结构）
- **没有搜索框**：第一版不做。场景通常几十个节点，滚动比搜索快

### 窄栏下的行为

横向卡片树不靠缩进表示层级，所以原来那两条（`text-overflow: ellipsis`、深度 >6 不再缩进）都不适用了：

- 卡片宽度固定 **92px**（`.cw-scene-card`），节点名超出就换行，不压缩卡片——压到 60px 时中文只剩两三个字，等于没名字
- 层级靠**纵向堆叠的子层**表示：`.cw-scene-kids` 在父卡片下方再起一行，深度只影响高度
- 窄栏里整棵树会横向溢出，滚动由外层 `.cw-body`（`src/client.js:322`，`overflow: auto`）承接；`.cw-scene-canvas` **自己不开滚动容器**，否则窄栏会出现两条互不相干的滚动条
- 折叠角标 `▾ N` / `▸ N` 标出这一支有几个孩子，折叠后仍能看出规模

## 四、我的见解

### 见解 1：只读，坚决不做编辑

MCP 有 36 个 scene 工具（建节点、删节点、改属性、挂组件）。插件里再做一套，等于用 HTML 重写编辑器的层级管理器，而且一定更差。

**更重要的是**：一旦能编辑，就会有人用它编辑，然后发现改出来的东西和编辑器不一致，再然后就是无穷的 bug。只读没有这个问题。

要改场景？让 agent 改。这才是这个插件的定位。

### 见解 2：和资源页联动，比节点树本身更有价值

单看节点树，回答不了"这张图被谁用了"——树里只有节点名，看不到 uuid。

单看资源页，也回答不了——只知道"被引用了"或"是孤儿"。

**两个页面连起来才有答案**：

| 从哪点 | 到哪去 | 看到什么 |
| --- | --- | --- |
| 资源页某张图 | 场景页 | 哪些节点的哪个组件用了它（高亮显示） |
| 场景页某节点的 Sprite | 资源页 | 那张图的缩略图 |

实现成本不高：b24 已实测，扫一遍 `assets/` 收全部 uuid 只要 **0.4 秒**（2000 资源规模 3.5 秒）。反向索引建一次缓存起来，两个页面共用。

**但这是第二期。** 第一期先把树显示出来，别一次做太多。

### 见解 3：不做"节点 → 坐标可视化"

想过要不要把节点的 `position` 画成 2D 缩略图（像编辑器的场景视图）。**不做。**

理由：位置对 2D UI 有意义，对 3D 场景没意义；而且要做到"看得懂"的程度，需要渲染管线、相机变换、坐标轴换算——这是编辑器的活。节点树已经能回答"结构对不对"，够用。

### 见解 4：如果目的是查资源去向，这个功能不是最优解

诚实说一句：如果你的真实痛点是"我的图片到底有没有被用上"，**孤儿标记**（已确认要做）比节点树直接得多——它扫一遍就给答案，不用点开每个场景看。

节点树解决的是另一个问题：**看见结构**。两个都做，但别指望节点树替代孤儿标记。

## 五、要改哪些文件

| 文件 | 改动 |
| --- | --- |
| `src/workbench/scene.ts` | 新建：读 `.scene`/`.prefab`，展开 `__id__` 引用，返回树；扫 `assets/**/*.scene` 列表 |
| `src/workbench/routes-scene.ts` | 新建：`GET /scene/list`（可选场景）、`GET /scene/tree?path=`（树） |
| `src/workbench/routes.ts` | 注册新路由组 `['scene', registerSceneRoutes]`（`src/workbench/routes.ts:788` 附近） |
| `src/workbench/project-selection.ts` | 加"选中场景"的按工作区持久化（同项目/平台，键仍是 `workspaceKey`） |
| `src/client.js` | `TABS` 加 `['scene', '场景']`（`src/client.js:1764`）；新增树渲染函数 |
| `scripts/verify-scene-tree.mjs` | 新建：树结构正确性回归 |

**不改**：`src/mcp.ts`、`src/daemon/*`（不碰 MCP 通道）。

## 六、验收标准

1. 打开一个真实场景，树里节点数和文件里 `cc.Node` 数量一致
2. 树的层级和 Cocos Creator 编辑器层级管理器显示的一致
3. `_active: false` 的节点可见且降透明度
4. 文件 mtime 变化后，点「重新读取」能看到新结构
5. 窄栏（320px / 460px / 575px）允许横向滚动，由外层 `.cw-body` 承接；**不额外嵌套滚动容器**（不出现两条互不相干的滚动条），卡片守住 92px 宽、节点名不被压到两三个字
6. 空场景（只有 `Main`）不报错，显示"这个场景还没有节点"
7. 切换场景后，选中的场景在刷新页面后仍然保留（按工作区隔离，不能串到别的工作区）

## 七、不做

- ❌ 编辑节点（改名字、位置、增删、挂组件）
- ❌ 节点搜索 / 过滤
- ❌ 2D 坐标可视化
- ❌ 未保存改动的实时同步（读文件拿不到，要实时得走 MCP，代价太大）
- ❌ 第一期的资源↔节点联动（第二期）

## 八、附：仓库里那些文件的来历

写这份文档时顺手查清了工作区为什么文件这么多。分四类，其中一类是 bug。

### 1. 该有的（代码与文档）

`src/` 81 个、`lib/` 329 个（编译产物，`.gitignore` 已忽略）、`scripts/` 75 个、`docs/` 12 个、`node_modules/` 1705 个。

其中 `scripts/` 里有 24 个未跟踪的新脚本，全是上一轮资源页窄栏排查留下的：`check-*.mjs`（断言）、`measure-*.mjs`（量尺寸）、`shot-*.mjs`（截图）、`verify-*.mjs`（回归）。这些是真实资产，应该提交。

### 2. 设计稿与截图（应该提交，但截图可考虑忽略）

`design/assets-gallery/` 40 个文件，其中 35 个是 PNG 截图（5.6 MB），只有 4 个是真正的设计稿源文件（`assets-gallery-v2.html`、`assets-panel.html`、`dsh-shell.css`、`icons.svg`）。

**建议**：4 个源文件提交，`shots/` 加进 `.gitignore`。截图是过程产物，重跑脚本就能再生成。

### 3. 临时产物（不该提交，`.gitignore` 漏了）

`.dsh-drop/` 3 个 PNG，是拖拽上传探测时留下的临时文件。**建议加进 `.gitignore`。**

### 4. ⚠️ 这是个 bug：插件仓库被自己认成了 Cocos 工程

`temp/` 118 个文件、`library/` 1 个文件、`assets/` 空目录——**这三样都是 Cocos 工程的产物，不该出现在插件仓库里。**

根因链条：

1. `cocos-cli` 的 `Project` 类在被打开时会调 `updateInfo()`（`cocos-cli-main/src/core/project/script/index.ts:197`），把默认值写回 `package.json`，默认值长这样（同文件 `:105-110`）：
   ```ts
   name: 'unknow',
   version: 'unknow',
   uuid: 'unknow',
   creator: { version: 'unknow', dependencies: {} }
   ```
2. 于是插件仓库的 `package.json` 在 `2026-12-09 22:45` 被改写成含 `"creator": { "version": "unknow" }`，还多了 `"uuid": "unknow"`
3. 插件自己的项目识别规则 `creatorVerdict()`（`src/workbench/project-scan.ts:172`）只检查 `creator.version` 是不是非空字符串——`"unknow"` 是非空字符串，**判定通过**
4. 于是 `scanWorkspaceProjects()` 把插件仓库自己列成 Cocos 工程（实测输出）：
   ```json
   [{ "path": ".../dsh-cocos-workbench", "name": "dsh-cocos-workbench",
      "version": "unknow", "hasAssets": true }]
   ```

**两个缺陷叠加**：
- 上游：`cocos-cli` 往 `package.json` 写 `unknow` 占位值
- 本仓库：`creatorVerdict` 没把 `"unknow"` 当非法值

**建议修法**（未实施，等确认）：
- `creatorVerdict` 加一条：`version` 是 `"unknow"` 或空 → 不是 Cocos 工程
- `.gitignore` 补 `temp/`、`library/`、`.dsh-drop/`、`design/**/shots/`
- `package.json` 里的 `uuid` / `creator` 两个字段还原（`git checkout package.json` 会连别的改动一起丢，需要手工摘掉这两块）
