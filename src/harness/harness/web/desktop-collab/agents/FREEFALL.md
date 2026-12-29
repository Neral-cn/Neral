# Freefall 接入（Neral 桌面端）

对应上游：[walidboulanouar/freefall](https://github.com/walidboulanouar/freefall)（MIT）。本文件记录 2026-12-29 的核对结论、本仓库实际做到哪一步，以及为什么没有更进一步。

## 一、上游核对

| 项目 | 结论 |
| --- | --- |
| 定位 | 语音 + 屏幕智能体，OpenAI Skydive 的开源替代；菜单栏/托盘常驻，说一句话它就去点 |
| 版本 | 0.4.0（2026-12-29） |
| macOS | 正式支持，macOS 14+，仅 Apple silicon；未签名/未公证，首次打开需「仍要打开」 |
| Windows | **preview**：MSI 分发，**未签名**；客户端是独立 Rust 程序 `freefall-windows` |
| Linux | preview：AppImage，未签名 |
| 分发 | 只从 Releases 与官方站点；提供 `SHA256SUMS`、SBOM 与构建来源证明；不要用同名仿冒仓库 |
| 安装方式 | 官方一行脚本 / DMG / MSI / cargo 源码构建，均需用户自行执行 |

## 二、真实控制协议（v1）

- 端点：`ws://127.0.0.1:8765/v1/session`，一次会话一条 WebSocket，**仅 loopback**。
- 帧：文本帧为 JSON 信封 `{type, id, session, ts, data}`；二进制帧为媒体（13 字节头 `>BdI`，JPEG 画面 / PCM16 24 kHz 音频）。
- 契约文件：`protocol/freefall-protocol.v1.json`（JSON Schema draft 2020-12），`additionalProperties: false`，未知字段直接不合规。
- 会话建立：客户端发 `session.create`，必填 `mode` 与 `modes`；脑端回 `session.created`（`session`、`brain`，可选 `provider`、`missing_key_env` 等）。
- 模式：`dry-run`（默认，只规划不落输入）、`background`（只操作绑定的目标窗口）、`drive`（`SendInput`，带标签与用户触发接管）、`guide`（只讲解，不执行）。
- 停止：连按两次 Esc 停一切；客户端在每条命令之间与每次命令之前轮询自己的键盘/鼠标钩子。
- 客户端可选能力通过 `session.create.capabilities` 声明；画面与音频只在客户端主动发媒体帧时才会离开本机。

## 三、本仓库实现了什么

`desktop-collab/agents/freefall.cjs`，导出 `createFreefall()`（同步返回 `{ status, test, stop }`，三者可 `await`，结果统一为 `{ available, running, detail }`）：

1. **真实协议探测**：`status()` 先 `TCP 127.0.0.1:8765` 探测；`test()` 在端口可达时按 v1 发**一帧** `session.create`（`mode: "dry-run"`、`modes: ["dry-run"]`、`platform: "windows"`、`capabilities: []`），读 `session.created` 后立即断开。
   - 不设 `capture`，**从不发媒体帧**，因此不读屏、不传音频。
   - 不发 `input.text.append`，不建任务，不触发模型调用。
2. **专用窗口自检**：用 Electron 建一个 320×200、标题写明「Freefall 滚动自检（自动关闭）」的独立窗口，页面是一段 4000px 高的本地 `data:` 文档。聚焦后只用 `webContents.sendInputEvent({type:'mouseWheel'})` 滚动**这个窗口**，比较 `window.scrollY`；随后失焦，再尝试注入必须被拒绝。结束（或 `stop()`）立即销毁窗口。
3. **失焦撤权**：窗口 `blur` 即置撤销位，之后任何注入在发送前抛错拒绝，不换窗口重试。
4. **不安装、不碰真实桌面**：模块不 `require('node:child_process')`，不启动安装器，不调用系统级输入注入接口，只有上面那一处 `sendInputEvent`。测试会扫描源码守住这一点。

`available` 的语义：**只有真实控制通道握手成功**才为 `true`。窗口自检成功只写进 `detail`，绝不把「我自己滚了一个窗口」说成「已接通 Freefall」。

## 四、为什么没有更进一步

- **Windows 客户端是独立二进制**：`freefall-windows`（Rust，`clients/windows`）承担 UIA、`SendInput`、钩子与抓屏；Neral 不复用它，也不在运行时编译它（构建与打包不在本任务范围，且需要 MSVC + Windows SDK）。
- **脑端需要模型**：`session.create` 之后没有 key 时 `session.created.missing_key_env` 会说明缺哪个变量；即便存在 key，真正规划要发画面，属于读屏行为，需要用户明确同意。
- **未签名安装包**：Windows MSI 未签名，自动安装会绕过系统信任提示，按任务要求禁止。
- **真实执行不可委托**：`drive` 模式等价于替用户操作系统级输入，必须由用户在 Freefall 应用里逐项授权并保留 Esc×2 的接管通道，Neral 不应绕过。

本机实测（2026-12-29）：8765 无监听、`%LOCALAPPDATA%\Programs\Freefall` 与 `C:\Program Files\Freefall` 均不存在，因此 `status()` 与 `test()` 都返回 `available: false` 并给出上述阻碍，`test()` 仍在窗口可用时完成窗口内滚动自检。

## 五、用法

```js
const { createFreefall } = require('./agents/freefall.cjs');
const freefall = createFreefall();

await freefall.status();  // { available, running, detail }：只报告，不建会话
await freefall.test();    // 握手（dry-run，一帧）+ 专用窗口滚动/停止/失焦撤权
await freefall.stop();    // 中止、关窗、断开；可重复调用
```

`createFreefall(options)` 的 `options` 只给测试注入用（`createWindow`、`probePort`、`WebSocketImpl`、`platform`、`env`、`timeoutMs`、`sleep`），正式调用不要传。

`detail` 一律是可直接展示给用户的中文，包含：端点、失败原因、安装检测结果、Windows 预览版与签名状态、以及「不安装、不读屏、不发送真实输入」的边界说明。

## 六、测试

```powershell
node --test desktop-collab/agents/freefall.test.cjs
```

12 项：无 WebSocket 运行时、未监听、端口可达但不冒充授权、专用窗口滚动与销毁、聚焦即失焦拒绝、滚动中失焦停止、真实握手只发一帧 dry-run、脑端拒绝与字段不符、握手超时、`stop()` 中止与可重复、源码无系统级输入/安装命令、返回结构稳定。

## 七、真正接通需要什么

1. 用户自行安装并打开 Freefall（Windows 仍是预览版，未签名）。
2. brain 在 8765 监听，且已配置模型 key。
3. 由用户在 Freefall 中授予屏幕/辅助功能权限（Neral 不代授）。
4. 若要让 Neral 触发真实任务，需要输出 `input.text.append` 并接受 `background`/`drive` 的执行后果——本版**未实现**，也不在无授权情况下实现。

这四步任何一步缺失，本模块都会明确返回 `available: false` 与缺失原因，不做静默降级。
