# 本机引擎 API 速查

**适用范围**：本机 `D:/DSH-Data/cocos/engine-src`，`package.json` 记录 `name: cocos-creator`、`version: 4.0.0-beta.3`。

下面每个符号都在这台机器的 `bin/.declarations/cc.d.ts`（3,425,488 字节）里核对过存在。**不要凭记忆写 API**——版本差异会让代码看起来对、跑起来 undefined。

## 组件基类

```ts
import { _decorator, Component } from 'cc';
const { ccclass, property } = _decorator;
```

`Component`（`cc.d.ts:25686`，`export class Component extends CCObject`）的生命周期全部是 **protected + 可选**（`cc.d.ts:25990-26040`）：

```ts
protected onLoad?(): void;
protected start?(): void;
protected onEnable?(): void;
protected onDisable?(): void;
protected onDestroy?(): void;
onFocusInEditor?(): void;
onLostFocusInEditor?(): void;
resetInEditor?(didResetToDefault?: boolean): void;
```

写成 `public onLoad()` 能跑，但与基类契约不符；写 `onLoad(): void`（非可选）在严格模式下可能报错。用 `protected xxx(): void`。

常用成员：`get name(): string`、`get uuid(): string`、`get enabled(): boolean` / `set enabled`、`get enabledInHierarchy(): boolean`。

### 装饰器

`ccclass`（`cocos/core/data/decorators/ccclass.ts:53`）：

```ts
export const ccclass: ((name?: string) => ClassDecorator) & ClassDecorator
```

三种写法都合法：`@ccclass`、`@ccclass('Foo')`、`@ccclass('Foo')(...)` 形式。

`property`（`cc.d.ts:21219-21232`）三个重载：

```ts
property(options?: IPropertyOptions)
property(type: PropertyType)
property(...args: Parameters<LegacyPropertyDecorator>)
```

`PropertyType`（`cc.d.ts:66652-66653`）：

```ts
type SimplePropertyType = Function | string | typeof CCString | typeof CCInteger | typeof CCBoolean
type PropertyType = SimplePropertyType | SimplePropertyType[]
```

即 `@property`、`@property(Number)`、`@property({ tooltip: '...' })`、`@property(Node)`、`@property([Node])` 都行。

## 确认存在的常用导入

以下符号在 `cc.d.ts` 里逐一 grep 命中：

```
_decorator  Component  Node  Vec2  Vec3  Color  UITransform
resources  director  assetManager  input  tween  instantiate  isValid
Prefab  SpriteFrame  AudioSource  AudioClip  Label  Sprite  Button
Widget  Layout  ScrollView  Animation  AnimationClip  NodePool
RigidBody2D  Collider2D  BoxCollider2D
KeyCode  EventKeyboard  EventTouch  Input
```

## 节点与变换

```ts
setPosition(x: number, y: number, z?: number): void      // cc.d.ts:25201
```

`this.node.position` 返回引擎内部复用的对象。**不要长期持有，也不要拿它当临时变量**——下一次读可能已经被改。要做向量运算时先 clone 或用自己的 `Vec3`：

```ts
const p = this.node.position;
this.node.setPosition(p.x + this.speed * dt, p.y, p.z);   // ✅ 读一次直接用
```

## 资源加载

`resources.load` 重载（`cc.d.ts:31358-31360`）：

```ts
load<T extends Asset>(paths: string, type: Constructor<T> | null, onProgress: (...) | null, onComplete: ((err, data: T) => void) | null): void
load<T extends Asset>(paths: string[], type: Constructor<T> | null, onProgress: (...) | null, onComplete: ((err, data: T[]) => void) | null): void
load<T extends Asset>(paths: string, onProgress: (...) | null, onComplete: ((err, data: T) => void) | null): void
```

两条硬约束：

1. **路径不带扩展名。** `resources.load('prefabs/enemy', Prefab, cb)`，写 `.prefab` 会失败。
2. **只有 `assets/resources/` 下的资源能按路径加载。** 其他目录的必须用 `@property` 在编辑器里挂引用。

图片要拿 `SpriteFrame` 子资源，路径加 `/spriteFrame`：

```ts
resources.load('textures/hero/spriteFrame', SpriteFrame, (err, sf) => { ... });
```

## 事件

```ts
this.node.on(Node.EventType.TOUCH_END, this.onTap, this);
this.node.off(Node.EventType.TOUCH_END, this.onTap, this);   // target 必须是同一个 this

input.on(Input.EventType.KEY_DOWN, this.onKeyDown, this);
input.off(Input.EventType.KEY_DOWN, this.onKeyDown, this);
```

`Node.EventType.TOUCH_END` 与 `Input.EventType.KEY_DOWN` 都在 `cc.d.ts` 里命中。不反注册 → 场景切换后回调仍持有已销毁节点。

## Tween

```ts
to(duration: number, props: ConstructorType<T>, opts?: ITweenOption<T>): Tween<T>   // cc.d.ts:56231
```

```ts
tween(this.node)
    .to(0.3, { position: new Vec3(100, 0, 0) }, { easing: 'quadOut' })
    .delay(0.2)
    .call(() => { /* ... */ })
    .start();
```

不要在 `update` 里创建 tween——每帧新建一个，很快就堆成性能问题。

## 预制体

```ts
resources.load('prefabs/enemy', Prefab, (err, prefab) => {
    if (err || !isValid(this.node)) return;
    const node = instantiate(prefab);
    this.node.addChild(node);          // 不 addChild 就不进场景树，组件不执行
});
```

## 对象池

`NodePool`（`cc.d.ts:32688`，`export class NodePool`）可用。频繁 `instantiate` / `destroy` 会引发 GC 抖动，用池子或自己维护 `Node[]` + `active` 开关。

## 场景切换

```ts
director.loadScene('Game', (err) => { if (err) console.error(err); });
```

回调里操作节点前先 `isValid(node)`——切场景时旧节点可能已经销毁。

## 写代码前的自检

- [ ] 这个 API 在 `cc.d.ts` 里搜得到吗？搜不到就别写。
- [ ] `@property` 加了吗？（不加就不序列化，编辑器里看不见）
- [ ] 生命周期方法名小写、带 `protected`、参数对吗？
- [ ] `@ccclass('X')`、`export class X`、文件名 `X.ts` 三者一致吗？
- [ ] `on` / `off` 成对了吗？target 是同一个 `this` 吗？
- [ ] `resources.load` 路径不带扩展名、且在 `assets/resources/` 下吗？
