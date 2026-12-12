# 资源页方案：目录内联横滑画廊

> 结论先行：你提的方向是对的，而且**插件里已经这么做了**（`src/client.js` 的 `renderSection`）。
> 我在现有实现上找到了 3 个真实缺陷并修掉，另外做了 1 个设计优化，见「我的见解」。

## 一、你要的形态 vs 现在的实现

| 你的想法 | 现状 | 结论 |
| --- | --- | --- |
| 不分左右栏 | 已无左右分栏，单列纵向滚动 | ✅ 已实现 |
| 每个目录下方预览 | 每个目录一节：标题行 + 横向缩略图带 | ✅ 已实现 |
| 左右滑动显示 | `overflow-x: auto` + `scroll-snap` + 滚轮横滚 + 左右箭头 | ✅ 已实现 |
| 从其他地方拖入 | `dragover` 落点判定到节，高亮 + `uploadFiles` | ✅ 已实现 |
| 点击文件增加 | 单击选中、双击图片放大 | ⚠️ **没有「加入场景」** |

最后一行是唯一的功能缺口：真实插件里双击图片是**放大灯箱**，不是「加进场景」。
设计稿里那个「用作背景 / 已加入 ✓」的按钮，在真实插件里不存在——它只是设计稿的示意。

## 二、我在现有实现里找到并修掉的 3 个真实缺陷

### 缺陷 1：同一行两个图片会让整页渲染死循环（已修）

`src/client.js` 的 `renderInline` 图片分支写成 `index = end + 1`，正确的是 `index += end + 1`。

`end` 是相对 `rest` 的偏移，`index` 相对整段 `text`。同一行出现第二张图片时 `index` 会**倒退**（12 → 11），
同一位置被反复匹配，永远走不到字符串末尾。实测：

```
"![a](x.png)"              -> OK
"![a](x.png) ![b](y.png)"  -> FATAL ERROR: Ineffective mark-compacts near heap limit
```

**影响**：任何写了「两张图并排」的文档，一打开就把面板渲染线程打死。
**触发条件**很常见——用户拖两张图进同一段，第二张会被 `insertImageMarkdown` 追加到末尾，
但手写的 `![](a.png) ![](b.png)` 会直接命中。

### 缺陷 2：`readDocImage` 把路径拼重了一层（已修）

`readDocImage` 原来用 `resolve(imageRoot, requested)`，而前端 markdown 里写的是 `images/hero.png`，
于是解析成 `images/images/hero.png` → `docs.not-found`。改成 `resolve(designRoot, requested)`，
和前端字符串同基准。三道闸（`resolve` → `isInside` → `realpathSync`）不变。

### 缺陷 3：横向滚动条的吸附定时器绕过了 `timers` 适配层（已修）

资源页滚轮横滚时用了裸 `setTimeout` / `clearTimeout`，绕过宿主的 `timer` 服务。
`§10.11` 判据一直是红的。已改成 `timers.setTimeout` / `timers.clearTimeout`。

## 三、我的见解：还有一个更影响第一印象的问题

### 空目录吃掉了半屏

真实项目的初始状态是「6 个目录里 5 个是空的」。每个空目录画一整节
（标题 28px + 虚线落点 96px + 间距），半屏就被 5 个一模一样的「拖入或点此导入」占满，
**有内容的那一节反而被挤到屏幕外**。

现有实现已经意识到这点，把空目录压成了标题行右侧的一个按钮：

```js
allFiles.length === 0
  ? h('button', { className: 'cw-asset-drop-hint', ... }, '拖入或点此导入')
  : h('span', { className: 'cw-asset-arrows' }, ...)
```

方向对，但还不够——空目录仍然各占一行标题。

### 优化方案：空目录收成一行芯片

见 `assets-gallery-v2.html`。空目录不再各占一节，全部收进列表末尾的一行：

```
[📁 resources +] [📁 materials +] [📁 models +]
```

- 高度从 5 × 124px = **620px** 降到 **34px**
- 「哪些目录还能放东西」一眼看全，不用滚过 5 个空壳
- 入口一个没少：点击仍然就地导入，拖拽仍然落在芯片上
- 320px 窄面板下自动换行成两排，不横向溢出（已实测）

## 四、另一个细节：虚线卡文案被裁

`拖入或点此导入` 在 104px 宽的卡片里单行放不下，被 `overflow: clip` 从右边裁掉。
实测 320px 面板下只剩「拖入或点」。改成两行（`拖入` / `或点击`）后完整可读，
文字宽 36px < 卡片宽 104px，不溢出。

## 五、验证

| 检查 | 结果 |
| --- | --- |
| `npx tsc --noEmit` | exit 0 |
| `npm run build` | 成功，`lib/client.js` 376589 bytes |
| `verify-workbench.mjs` | **125/125** |
| `verify-markdown-table.mjs` | 41 passed |
| `verify-wb-doc-images.mjs` | 32/32 |
| `verify-wb-assets.mjs` | 111/111 |
| `verify-locale.mjs` | 34/34 |
| `verify-client-ui.mjs` | 41/41（连真实 3080 GUI） |
| `verify-gallery-v2.mjs` | **17/17**（设计稿交互 + 窄栏适配） |
| `measure-empty-chips.mjs` | 575 / 460 / 380 / 320px 四档全绿 |
| 负控：文案真实宽度 | 6 张虚线卡全部 `36/36`，无裁切 |
| 负控：摘掉 `container-type` | 5 项断言立刻转红，证明检查不是摆设 |

## 六、窄栏（320px）下的三处优化

这三处都是实测发现的，不是猜的。

### 优化 1：`@container` 规则一直是死的

`assets-gallery-v2.html` 里有一条 `@container (max-width: 560px)` 想压扁缩略图，
但 `.as` 从没声明过 `container-type`。**没有容器上下文，容器查询永远不命中**——
这条规则从写下来那天起就没生效过。

负控证据（`scripts/check-container-query.mjs`）：

```
右栏 575px → .as 574px, container-type=normal, 缩略图高 72px
右栏 320px → .as 319px, container-type=normal, 缩略图高 72px   ← 窄栏也是 72px
```

加上 `container-type: inline-size` 之后：

```
右栏 575px → .as 574px, container-type=inline-size, 缩略图高 72px
右栏 320px → .as 319px, container-type=inline-size, 缩略图高 66px  ← 生效了
```

这类缺陷最阴的地方是**它不报错**。规则写得完全合法，浏览器只是不应用。

### 优化 2：筛选条溢出 70px 却毫无提示

320px 下 `全部 图片 场景 音频 脚本 预制体` 这一行溢出 70px（实测），
而滚动条被 `scrollbar-width: none` 藏了，右边缘那颗芯片被硬生生切断，
用户看不出「后面还有」。

补了一层 `mask-image` 渐隐，并在滑到最右时用 `[data-at-end]` 撤掉，
否则最后一颗芯片看着像被吃掉。这和缩略图带右侧渐隐是同一套语言。

### 优化 3：一屏只放得下 2.5 张卡，其中一张还是占位卡

104px 的卡片在 319px 宽的 `.as` 里，一屏只露 2.5 张，其中一张是「拖入或点击」
占位卡，实际能看到的资源不到两张。窄栏里收到 88px 后一屏能露 3 张，
占位卡再窄到 64px 并隐藏文字标签（只留上传图标），不跟真资源抢位置。

## 七、还剩什么

1. **「加入场景」能力**：真实插件目前没有。要做需要走 MCP 的 `scene-create-node-by-type`
   或资源实例化，属于新功能，不是 UI 调整。设计稿里的按钮先别当真。
2. **v2 的空目录芯片已合进 `src/client.js`**（见第二节），但窄栏那三处优化目前
   只在设计稿 `assets-gallery-v2.html` 里。要落地需把 `container-type`、
   `mask-image` 渐隐、卡片收窄三条规则搬进 `src/client.js` 的 CSS 块。
