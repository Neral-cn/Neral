# 桌宠主程序桥（协议 v1）

桌宠既能独立运行（浏览器打开 `index.html`），也能被 Neral 主程序驱动。桥只做两件事：接收四条命令、上报三类事件；不执行任何真实任务。

## 文件职责

| 文件 | 归属 | 作用 |
| --- | --- | --- |
| `preload.cjs` | Pi | 暴露 `window.petHost`；保留原有 `window.petDemo`（关闭、穿透、拖拽） |
| `renderer/host.js` | Pi | 协议解析、白名单、去重、退订；纯模块，不碰 DOM/Electron |
| `renderer/core.js` | Pi | 接线：命令 → 状态机，快照 → 主程序，菜单点选 → intent |
| `renderer/host.test.cjs` | Pi | 单测，`node --test renderer/host.test.cjs` |
| `main.cjs`、`renderer/ui.js` | OpenCode | 主进程收发与界面回调 |

## 协议

主程序 → 渲染层，通道 `neral-pet:command`：

```js
win.webContents.send('neral-pet:command', { v: 1, type: 'state', value: 'think' });
```

渲染层 → 主程序，通道 `neral-pet:event`：

```js
ipcMain.on('neral-pet:event', (event, payload) => {
  const trusted = win && !win.isDestroyed() && event.sender === win.webContents;
  if (!trusted) return;
  // payload: { v: 1, type: 'ready' | 'snapshot' | 'intent', value }
});
```

### 命令取值（严格白名单）

| type | value | 说明 |
| --- | --- | --- |
| `state` | `idle` `listen` `think` `speak` `wait` `blocked` `done` | 沿用 `renderer/state.js` 的 `STATES` |
| `mode` | `daily` `work` | `MODES` |
| `emote` | `wave` `look` `doze` `sigh` `notice` `hold` `plane` `rest` | `EMOTES` |
| `menu` | `open` `closed` | 幂等：与当前一致时不重复取反 |

### 事件取值

| type | value | 说明 |
| --- | --- | --- |
| `ready` | 快照对象 | 订阅建立后立即发一次 |
| `snapshot` | 快照对象 | 状态变化时发；与上次相同则不发 |
| `intent` | `new` `bind` `check` `progress` `pause` `mode` | 六芒星扇区被点选 |

快照对象固定六个字段：`mode`、`state`、`menu`、`animation`、`emote`、`speed`。状态机内部对象与快照引用不进入 IPC。

## 校验与安全约束

- **恰好三个键**：`{ v, type, value }`。多余键、缺键、数组、非对象、`v` 不是 `1` 一律丢弃；`value` 必须是字符串且不得超过 32 字符，并且属于该 `type` 的白名单。
- **IPC 事件对象隔离**：`preload.cjs` 的监听器只把重新构造并 `Object.freeze` 的载荷交给订阅者，`sender`、`senderFrame` 等 Electron 引用不外泄；载荷里夹带这类字段会因键数不符被判为非法。
- **取消订阅**：`window.petHost.onCommand(cb)` 返回退订函数，可重复调用；最后一个订阅者退订后移除 IPC 监听。`pagehide` 时 `core.js` 调用 `host.destroy()`。
- **无监听可独立运行**：没有 `window.petHost`、`subscribe` 抛错或 `send` 抛错时，命令仍能驱动界面，渲染循环不受影响。
- **sandbox preload**：`module` 在 Electron sandbox preload 中可能不存在，`module.exports` 已用 `typeof module` 守卫，守卫失败也不会影响后面的 `exposeInMainWorld`。测试里有 `node:vm` 复现该环境。

## 菜单回调契约

`renderer/ui.js` 的 `createUi` 新增可选 `onIntent(sector)`，点选扇区时调用 `onIntent?.(sector.dataset.sector)`，原演示提示保留。`renderer/core.js` 传入：

```js
onIntent(sector) { host?.intent(sector); }
```

`sector` 只在六个白名单名字内才会转成 `intent` 事件。

## 测试

```powershell
node --test renderer/host.test.cjs
```

13 项：白名单解析、命令分发、菜单幂等、快照去重与字段裁剪、intent 白名单、无主程序独立运行、桥抛错降级、退订次数、preload 枚举与状态机一致、订阅隔离与监听摘除、出站事件校验、sandbox preload 装配、主程序到渲染层整链路。

## 第二期动作（plane / rest）

| emote ID | 名称 | 时长（1 倍速） | 素材目录 | 说明 |
| --- | --- | --- | --- | --- |
| `plane` | 放飞便签 | 2480ms（末帧定格已并入第 9 帧：720ms） | `assets/pet/season2/` | 原 10 帧 GIF 的第 10 帧是第 9 帧的 40ms 循环接缝，合并后总时长不变 |
| `rest` | 下班了 | 2800ms（同上，第 9 帧 720ms） | `assets/pet/season2/` | 同上 |

契约：

- **ID 统一**：协议 `emote` 命令值、`state.js` 的 `EMOTES`、播放器动画名与快照 `animation` 字段统一用 `plane` / `rest`。`plane` 与 `rest` 是一次性动作：播完自动结束并回到 `idle` 常规规则（`snapshot.emote` 在 season 播放期间可为 `null`，以 `animation` 与 `seasonActive` 为准）。
- **速度**：动作期间 `snapshot.speed` 必须恒为 `1`（`state.js` 对 emote 固定 1 倍速）。`work` 形态的 1.4 倍速只作用于常规状态动画，不得作用到 plane/rest 上，否则动作会提前结束或二次播放。冒烟在 `work` 下也断言这一点。
- **素材与清单**：`desktop-pet/assets/pet/season2/`（含全部 PNG 与渲染层自己的 `manifest.json`）归渲染层（Claude）所有。两个安装包都打包整个目录：
  - 独立桌宠包（`desktop-pet/package.json`）：`files` 含 `assets/pet/season2/**`。
  - 主程序包（`desktop-collab`）：`build-collab.mjs` 把 `desktop-pet/assets/pet/season2` 整目录复制到 `agents/pet/assets/pet/season2`，`package.json` `files` 含 `agents/pet/assets/pet/season2/**`。
- **按钮 DOM 与播放判定约定**（由渲染层在真实窗口里提供）：按钮是 `button[data-season="plane"]` 与 `button[data-season="rest"]`，独立于原有 6 个 `[data-emote]` 按钮（原有按钮数量保持 6 不变）。播放中由 `document.getElementById('stage').dataset.seasonActive` （值为当前 season ID）与 `snapshot.animation`（等于 `plane`/`rest`）判定；`snapshot.emote` 在此过程中可以为 `null`。冒烟据此断言：按钮存在、点击后 `animation` 切换为对应 ID 且画布画面变化、`seasonActive` 与之一致、按时长回落后不再二次播放。
- **白名单一致性**：`desktop-pet/preload.cjs` 与 `desktop-collab/agents/companion-preload.cjs` 的 `COMMAND_TYPES.emote` 已包含 `plane` `rest`（两份必须逐字一致，`companion.test.cjs` 有对照断言）；`renderer/host.js` 从 `state.js` 的 `EMOTES` 派生白名单，因此 `state.js` 必须同步加入这两个 emote，否则宿主层会丢弃命令。
