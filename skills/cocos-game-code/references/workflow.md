# 完整调用序列

本文件给出从零到「组件跑起来」的完整工具调用顺序，每一步都带真实参数与返回值的含义。

## 0. 前置：确认项目与 daemon

```
cocos_doctor { project }        # 环境问题先修这个
cocos_mcp_status { project }    # 应为 ready，记下 port
```

`cocos_mcp_status` 返回 `ready` 才继续。若为 `absent`，先 `cocos_mcp_status { action: "start" }`。

## 1. 打开场景

`scene-add-component` 只能作用于**当前已打开**的场景：

```
cocos_mcp_call {
  name: "scene-open",
  arguments: { options: { dbURLOrUUID: "db://assets/Main.scene" } }
}
```

返回里带 `assetUuid` 和 `children`。记下目标节点的 path（如 `Canvas`）。

没有场景时先 `cocos_scene_create { baseName: "Main" }`。

## 2. 建脚本

```
cocos_mcp_call {
  name: "assets-create-asset-by-type",
  arguments: {
    ccType: "typescript",
    dirOrUrl: "db://assets/scripts",
    baseName: "PlayerController",
    options: {
      overwrite: true,
      content: "<完整 TypeScript 源码>"
    }
  }
}
```

返回值关键字段：

| 字段 | 用途 |
| --- | --- |
| `uuid` | 挂组件时可代替类名；排查引用时也用它 |
| `file` | 磁盘绝对路径，可直接读 |
| `imported: true` | 资产数据库已导入。为 false 说明内容有导入错误 |

同时生成 `PlayerController.ts.meta`（含 `ver`、`importer: "typescript"`、`uuid`）。**不要手写这个文件。**

## 3. 改脚本

```
cocos_mcp_call {
  name: "assets-save-asset",
  arguments: {
    pathOrUrlOrUUID: "db://assets/scripts/PlayerController.ts",
    data: "<完整的、新的文件内容>"
  }
}
```

`data` 必须是完整内容。传片段会把文件截断成片段本身——工具描述里明确写了这一点，但截断不会报错。

改完 UUID 不变，场景里的引用保持有效。

## 4. 挂组件

```
cocos_mcp_call {
  name: "scene-add-component",
  arguments: {
    addComponentInfo: { nodePath: "Canvas", component: "PlayerController" }
  }
}
```

返回的 `properties` 里能看到**所有**字段的当前值与类型。这是确认 `@property` 是否生效的最快方式——没加装饰器的字段不会出现在这里。

`component` 三种写法实测结果见 SKILL.md 的「组件名怎么填」。

同一个节点上重复挂同一个组件会成功，但会变成 `PlayerController_002`——排查「为什么逻辑跑了两遍」时先看这个。

## 5. 改组件属性

```
cocos_mcp_call {
  name: "scene-set-component-property",
  arguments: {
    options: {
      componentPath: "Canvas/PlayerController",
      property: "speed",
      value: 250
    }
  }
}
```

`componentPath` 是**节点路径 + 组件类型名**，如 `Canvas/cc.Label`、`Canvas/PlayerController`。这和 `scene-add-component` 的 `nodePath`（只到节点）不同。

改之前先 `scene-query-component` 看当前值和类型，尤其是资源引用字段（形如 `{ uuid: "..." }`）。

## 6. 保存场景

改了节点或组件后必须保存，否则构建用的是旧场景：

```
cocos_mcp_call {
  name: "scene-save",
  arguments: { options: { dbURLOrUUID: "db://assets/Main.scene" } }
}
```

`scene-add-component` 只改编辑器内存里的场景，不落盘。**漏了这一步，构建产物里没有你新挂的组件。**

## 7. 构建 + 试玩

```
cocos_build { project, platform: "web-mobile" }
```

异步，返回 taskId，结果会推进对话。成功后：

```
cocos_game { action: "run", project, platform: "web-mobile" }
cocos_game { action: "act", observe: { logs: true, scene: true, screenshot: false } }
```

`act` 的返回里有三样要看的：

- `logs`：组件 `console.log` 的输出 + 未捕获错误
- `scene`：节点树，每个节点后面跟着它挂的组件和**组件自己的字段值**
- `fps`：掉到个位数说明有性能问题，或游戏没真正跑起来

## 常见路径错误

| 参数 | 正确写法 | 错误写法 |
| --- | --- | --- |
| `assets-create-asset-by-type.dirOrUrl` | `db://assets/scripts` | `assets/scripts` |
| `assets-save-asset.pathOrUrlOrUUID` | `db://assets/scripts/X.ts` | `scripts/X.ts` |
| `scene-open.options.dbURLOrUUID` | `db://assets/Main.scene` | `Main.scene` |
| `scene-add-component.nodePath` | `Canvas` | `Canvas/PlayerController` |
| `scene-set-component-property.componentPath` | `Canvas/PlayerController` | `Canvas` |

前三个是资产地址（db:// URL），后两个是节点路径。搞混是最高频的报错来源。
