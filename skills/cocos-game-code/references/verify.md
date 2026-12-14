# 类型检查与验证

## 为什么必须自己跑类型检查

Cocos 的构建器用 Babel 做转译，**不做类型检查**。实测（4.0.0-beta.3）：

一个故意写错的文件 `BrokenComp.ts`：

```ts
@ccclass('BrokenComp')
export class BrokenComp extends Component {
    start() {
        const x: number = 'not a number';   // TS2322
        this.doesNotExist();                // TS2339
    }
}
```

构建结果：**succeeded**。构建日志第 217 行写着：

```
INFO: ✓ No assets-related TypeScript errors found!
```

产物 `build/web-mobile/assets/main/index.js` 里：

```js
{key:"start",value:function(){this.doesNotExist()}}
```

类型注解被剥掉了，错误调用原样保留。游戏运行到 `start()` 那一帧才抛错。如果这个组件管着玩家输入，现象就是「按键没反应」——根因离现象很远。

## tsconfig 的问题与修复

### 症状

直接跑编辑器生成的 tsconfig：

```bash
tsc --noEmit -p temp/tsconfig.cocos.json
```

报四条：

```
error TS2688: Cannot find type definition file for './temp/declarations/cc'.
error TS2688: Cannot find type definition file for './temp/declarations/cc.custom-macro'.
error TS2688: Cannot find type definition file for './temp/declarations/cc.env'.
error TS2688: Cannot find type definition file for './temp/declarations/jsb'.
```

### 原因

`tsconfig.cocos.json` 放在 `temp/` 里，但 `types` 写的是 `./temp/declarations/cc`。相对路径以 tsconfig 所在目录为基准，实际解析成 `temp/temp/declarations/cc`，不存在。

这是 Cocos 编辑器生成的配置文件自身的问题，不是你写错了。

### 修复

不要改 `temp/tsconfig.cocos.json`——编辑器会重写它。另建 `temp/tsconfig.probe.json`：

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
    "noEmit": true,
    "forceConsistentCasingInFileNames": true
  },
  "include": ["../assets/**/*"],
  "exclude": ["../node_modules", "../library", "../local", "../build", "../profiles"]
}
```

两处关键改动：

1. `types` 用裸名 `"cc"` 而不是路径，配 `typeRoots: ["./declarations"]` 让 TS 去 `temp/declarations/` 找。
2. `skipLibCheck: true`。引擎自带的 `cc.d.ts` 与新版 TypeScript 不兼容，会报几十条类似这样的错：

```
cc.d.ts(38453,32): error TS2314: Generic type 'Map<T>' requires 1 type argument(s).
cc.d.ts(45412,24): error TS2304: Cannot find name 'GPUCanvasContext'.
cc.d.ts(62901,55): error TS2833: Cannot find namespace '____private'. Did you mean '__private'?
```

这些都是引擎声明文件自身的问题，不是你的代码。`skipLibCheck` 只跳过 `.d.ts` 检查，你自己的 `.ts` 照常检查。

### 跑

项目里通常没有全局 tsc。用插件自带的：

```bash
"<插件目录>/node_modules/.bin/tsc" --noEmit -p temp/tsconfig.probe.json
```

Windows 上 `.bin/tsc` 是 shell 脚本，在 Git Bash 里能直接执行；在 cmd 里用 `tsc.cmd`。

### 读结果

| 退出码 | 含义 |
| --- | --- |
| 0 | 无类型错误。**输出为空是正常的。** |
| 2 | 有错误，逐条列在 stdout |

错误格式：`文件(行,列): error TSxxxx: 说明`。

```
assets/scripts/BrokenComp.ts(7,15): error TS2322: Type 'string' is not assignable to type 'number'.
assets/scripts/BrokenComp.ts(8,14): error TS2339: Property 'doesNotExist' does not exist on type 'BrokenComp'.
```

**只认退出码。** 没有错误时一行都不打印，很容易误判成"命令没执行"。

## 用 cocos_game 验证运行时行为

类型检查过了只证明类型对。要证明代码真的执行了，用 `cocos_game`：

```
cocos_game { action: "run", platform: "web-mobile" }
cocos_game {
  action: "act",
  observe: { logs: true, scene: true, screenshot: false },
  settleMs: 1500
}
```

### observe.logs

组件里 `console.log` 的内容，加上未捕获的运行时错误。这是唯一能证明 `onLoad` / `start` 真的被调用过的证据。

正常输出形如：

```
[ProbeComp] onLoad
[ProbeComp] start, speed = 100
```

两行说明 `onLoad` 和 `start` 都执行了，且 `@property` 的 `speed` 值被正确读到（100 是脚本里写的默认值）。

### observe.scene

节点树，每个节点后面跟着它挂的组件和**组件自己的字段值**：

```
/Main/Canvas  rect [0, 0, 1, 1]  ProbeComp {"speed":100}
/Main/Canvas/Camera  cc.Camera
```

这个输出能回答三个问题：

1. 组件挂上没有？→ 节点后面有没有组件名
2. `@property` 生效没有？→ 花括号里有没有那个字段
3. 字段值对不对？→ 花括号里的数字

### 交叉判断

| logs | scene | 结论 |
| --- | --- | --- |
| 有输出 | 有组件 | 正常 |
| 有输出 | 没组件 | 挂到了别的节点，或场景没保存 |
| 没输出 | 有组件 | `start()` 没被调用：节点 `active=false`、组件 `enabled=false`、或方法名拼错 |
| 没输出 | 没组件 | 构建产物是旧的，或场景没保存 |

### 为什么卡：读 `shell.metrics`

每次 `act` 的回答里 `shell.metrics` 给出上一帧的拆解，不必自己加计时器：

```
metrics {"frameMs":0.7,"logicMs":0.1,"physicsMs":0.1,"renderMs":0.5,
         "presentMs":null,"drawCalls":3,"dispatches":0,"instances":0,
         "triangles":413,"textureMb":2.13,"bufferMb":0.046}
```

看哪一项吃掉了 `frameMs`：

| 症状 | 结论 |
| --- | --- |
| `logicMs` 接近 `frameMs` | 脚本逻辑重：每帧遍历大数组、频繁 `find`、每帧 new 对象 |
| `physicsMs` 高 | 碰撞体过多，或刚体在每帧被创建 |
| `renderMs` 高、`drawCalls` 大 | 合批被打断：材质不共享、大量独立 Sprite |
| `textureMb` 持续上涨 | 纹理泄漏，`destroy()` 了节点但没释放资源 |

`null` 不是 0：表示这一帧还没攒到该阶段的数据（刚换帧），或引擎没报这项。
**不要因为 `presentMs: null` 就断定呈现不耗时。**

### 构建产物过期的信号

`cocos_game { action: "run" }` 会自己判断：产物比源码旧就自动触发构建，返回：

```
The build output was stale, so build build-xxxxx-02 (web-mobile) was started.
```

此时**不能立刻 `act`**——构建还没完成。等构建结果推进对话后再调 `run` 或 `act`。

需要强制重建时传 `force: true`。

## 黑屏时先看日志

`observe.screenshot` 拿到黑屏，不代表游戏坏了。空场景（只有 Canvas + Camera）本来就是黑的。判断标准是 `logs` 里有没有你的输出、`fps` 是不是正常值（个位数说明没真正跑起来）。
