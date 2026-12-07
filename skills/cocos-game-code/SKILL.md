---
name: cocos-game-code
description: "在 Cocos Creator 4 项目里写游戏逻辑代码（TypeScript 组件、节点与组件操作、事件、动画、物理、UI、资源加载、场景切换），并用 dsh-cocos-workbench 的工具链完成创建脚本 → 挂载组件 → 构建 → 试玩验证的闭环。用户说「实现这个玩法」「写个 XX 组件」「让方块能拖动」「加个计分」「游戏没反应」「脚本不生效」时使用。核心是防止「代码看起来对、游戏里却没生效」——构建不查类型、组件名写错会静默失败。"
---

# Cocos 游戏代码

## 核心规则

**构建通过不等于代码生效。** Cocos 的构建器把 TypeScript 当转译器用，不做类型检查。类型写错、方法名拼错、组件没挂上，构建一律成功，产物照样打进去，只有运行时才炸。

所以每写完一段游戏代码，必须走完这条链，缺一步都不算完成：

```
写脚本 → 类型检查 → 挂到节点 → 构建 → 试玩读日志
```

## 为什么这条规则存在

实测证据（本机 Cocos 4.0.0-beta.3）：一个故意写错的文件 `BrokenComp.ts`

```ts
const x: number = 'not a number';   // TS2322
this.doesNotExist();                // TS2339
```

`cocos_build` 的结果是 **succeeded**，日志里还写着 `✓ No assets-related TypeScript errors found!`。产物 `build/web-mobile/assets/main/index.js` 里，`this.doesNotExist()` 原样保留——构建器只剥掉类型注解，没管它是不是错的。游戏跑起来那一帧才报错，而如果这个组件挂在玩家身上，表现就是「点了没反应」，看不出根因。

## 三件套

写游戏代码只有三个工具，按顺序用：

| 步骤 | 工具 | 关键参数 |
| --- | --- | --- |
| 建脚本 | `assets-create-asset-by-type` | `ccType: "typescript"`（不是 `ts`、不是 `script`）、`dirOrUrl: "db://assets/scripts"`、`baseName`、`options.content` |
| 改脚本 | `assets-save-asset` | `pathOrUrlOrUUID` + `data`（**完整**文件内容，不接受片段） |
| 挂组件 | `scene-add-component` | `addComponentInfo: { nodePath, component }` |

建脚本会自动生成 `.meta` 和 UUID，不用手写。`assets-save-asset` 改内容后 UUID 保持不变，场景里的引用不会断。

### 组件名怎么填（实测）

`scene-add-component` 的 `component` 字段只认两种写法：

| 写法 | 结果 |
| --- | --- |
| `ProbeComp`（类名） | ✅ 成功 |
| `f139a778-bca0-4cd0-bdf9-89235ee70b59`（脚本 UUID） | ✅ 成功 |
| `cc.ProbeComp` | ❌ `Target Component('cc.ProbeComp') Not Found` |

**不要加 `cc.` 前缀**——那是内置组件的命名空间（`cc.Label`、`cc.Sprite`），自定义组件加了就找不到。

### 脚本骨架

```ts
import { _decorator, Component, Node } from 'cc';
const { ccclass, property } = _decorator;

@ccclass('ProbeComp')
export class ProbeComp extends Component {
    @property
    speed = 100;

    @property(Node)
    target: Node | null = null;

    protected onLoad(): void {
        // 自身初始化：缓存 getComponent 结果
    }

    protected start(): void {
        // 依赖其他节点的初始化放这里
    }

    protected update(dt: number): void {
        // dt 单位是秒
    }
}
```

三个不能省的细节：

1. **`@property` 不加就不序列化。** 写 `speed = 100` 在编辑器里看不见、存不进场景；加 `@property` 才会出现在属性检查器里，也才能被 `scene-set-component-property` 修改。
2. **生命周期方法名必须小写且拼对。** `Start()` 不会执行，`update()` 缺 `dt` 参数不报错但不按预期工作。
3. **`@ccclass('X')` 的字符串、`export class X`、文件名 `X.ts` 三者保持一致。** 不一致时不一定立刻报错，但 `scene-add-component` 找的是 `@ccclass` 注册名。

## 类型检查怎么跑（关键，构建不替你查）

项目根目录的 `temp/tsconfig.cocos.json` 是编辑器生成的，**它的 `types` 路径是坏的**——写的是 `./temp/declarations/cc`，而文件在 `temp/tsconfig.cocos.json` 旁边，相对解析会变成 `temp/temp/declarations/cc`，直接跑必然报 `TS2688: Cannot find type definition file`。

绕过办法：在 `temp/` 下另建一份 tsconfig，把 `types` 改成裸名、`typeRoots` 指到 `./declarations`，并开 `skipLibCheck`（引擎自己的 `cc.d.ts` 有若干与新版 TS 不兼容的写法，不开会淹在噪音里）：

```json
{
  "compilerOptions": {
    "target": "ES2015",
    "module": "ES2015",
    "strict": true,
    "strictNullChecks": false,
    "noImplicitAny": false,
    "strictPropertyInitialization": false,
    "types": ["cc", "jsb", "cc.custom-macro", "cc.env"],
    "typeRoots": ["./declarations"],
    "skipLibCheck": true,
    "experimentalDecorators": true,
    "isolatedModules": true,
    "moduleResolution": "node",
    "noEmit": true
  },
  "include": ["../assets/**/*"],
  "exclude": ["../node_modules", "../library", "../local", "../build", "../profiles"]
}
```

用插件自带的 tsc 跑（项目里通常没有全局 tsc）：

```bash
"<插件目录>/node_modules/.bin/tsc" --noEmit -p temp/tsconfig.probe.json
```

退出码 2 = 有错。**只认退出码，不要靠肉眼扫输出**——没有错时它一行都不打印，很容易误判成"命令没跑"。

更详细的 tsconfig 调试与常见报错见 `references/verify.md`。

## 验证闭环

代码挂上去之后，用 `cocos_game` 证明它真的跑了：

```
cocos_game { action: "run" }                      # 输出过期会自动 build
cocos_game { action: "act", observe: { logs: true, scene: true } }
```

`observe` 会带回两样东西：

- **logs**：组件里 `console.log` 的内容。这是唯一能证明 `start()` 真的执行过的证据。
- **scene**：节点树 + 每个组件**自己的字段值**。比如 `ProbeComp {"speed":100}`——能看出 `@property` 有没有生效、值对不对。

两个都要看。日志有输出但 scene 里没有那个组件，说明挂到了别的节点；scene 里有组件但日志没输出，说明 `start()` 没被调用（节点没激活、或组件被禁用）。

**只 build 不 play，等于没验证。** 构建成功只证明语法能转译。

## 常见静默失败

按出现频率排，每一条都是"不报错但没用"：

| 症状 | 真因 | 怎么查 |
| --- | --- | --- |
| 属性检查器里看不到自己写的字段 | 忘了 `@property` | 补装饰器，重新 build |
| 组件挂上了但没有任何日志 | `start()` 拼成 `Start()`，或节点 `active=false` | 看 `observe.scene` 里节点的 active |
| `scene-add-component` 返回 404 | `component` 写了 `cc.Xxx` | 去掉 `cc.` 前缀，或用脚本 UUID |
| 改了脚本但游戏行为没变 | 构建产物没更新，`cocos_game` 跑了旧包 | 重新 `cocos_build` 或 `cocos_game` 带 `force: true` |
| 类型错误但构建成功 | 构建不做类型检查 | 自己跑 tsc，见上一节 |
| `resources.load('x.png')` 加载失败 | 路径不带扩展名，且只有 `assets/resources/` 下能按路径加载 | 改成 `resources.load('x/spriteFrame', SpriteFrame)` |
| 场景切换后回调还在跑 | 事件没反注册 | `on` / `off` 成对，target 传同一个 `this` |

## 反合理化

- 「构建过了就行。」→ 构建器不查类型，过了不代表对。跑 tsc。
- 「看着没问题。」→ 组件名、装饰器、方法名拼写这三类错误肉眼看不出来，只有工具和运行时能发现。
- 「先写完一起测。」→ 每个组件写完就挂上去 play 一次。攒到最后一起调，出问题时不知道是哪个组件。
- 「日志没报错就是好了。」→ 没报错可能只是没执行。要看 logs 里有没有你自己打的那行。

## 渐进式参考

按需读，不要一次全读：

| 文件 | 内容 | 何时读 |
| --- | --- | --- |
| `references/workflow.md` | 三件套完整调用序列、组件挂载后改属性、预制体与场景保存 | 第一次在这个项目里写代码 |
| `references/verify.md` | tsconfig 修复、tsc 输出解读、`cocos_game` observe 字段说明 | 类型检查跑不起来，或验证结果看不懂 |
| `references/api.md` | 本机引擎版本已确认存在的常用 API 与写法 | 不确定某个 API 在 4.0.0-beta.3 里是否还在 |
