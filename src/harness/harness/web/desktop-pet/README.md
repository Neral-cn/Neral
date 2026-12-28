# Neral 娘桌面宠物

透明置顶的桌宠窗口：逐帧图集播放、日常/工作双形态、六芒星菜单与演示提示。只驱动动画，不执行真实任务。主程序接口见 [HOST.md](HOST.md)。

界面里人物周围没有光晕：`.pet-aura` 被 CSS 强制隐藏，不存在半透明光晕、呼吸底或圆形底盘；`work` 形态只显示一条墨色细环，其余形态完全透明。

## 环境

- Windows 10/11 x64，Node.js 22 以上（本仓库在 Node 24 上验收）。
- Electron、esbuild、electron-builder 全部复用 `web/desktop`，本目录**不安装**依赖、没有自己的 `node_modules` 与 lockfile。
- 可执行文件在 `web/desktop/node_modules/electron/dist/electron.exe`，打包与 `npm run demo` 都直接用它。

首次拉取仓库后，在 `web/desktop` 装一次依赖（`electron`、`electron-builder`、`esbuild` 是那里的 devDependencies），之后回到本目录即可。

## 构建

```powershell
cd src/harness/harness/web/desktop-pet
npm run build          # esbuild 打包 renderer/core.js → bundle.js，并复制 build/icon.ico
```

`bundle.js` 与 `build/` 是生成物，已被 `.gitignore` 忽略，改动渲染层后必须重新构建。

## 运行

```powershell
npm run demo           # 先 build，再用 web/desktop 的 Electron 启动
```

也可以在浏览器打开 `index.html` 调试界面；没有主程序桥时桌宠独立运行，命令与事件静默丢弃。

## 测试

```powershell
npm test               # node --test renderer/*.test.cjs drag.test.cjs
node --test renderer/host.test.cjs    # 只跑主程序桥
```

界面冒烟脚本 `pet.smoke.cjs` 需要真实 Electron，不包含在 `npm test` 里。

## 打包

```powershell
npm run dist           # build + electron-builder portable
```

产物为 `out-pet/Neral-Pet.exe`（portable，x64），同样被忽略，不提交。`out-pet/` 内含构建缓存与日志，清理后可重新生成。

## 图集

`assets/pet/atlas.png` 与 `assets/pet/atlas.json` 是成品图集，已随仓库提交；只需在改像素画时重新生成：

```powershell
node tools/ink-frames.mjs             # 从 ../src/assets/stage/atlas.png 与 atlas.json 生成图集
node tools/ink-frames.mjs --check     # 只校验，不一致时报错
node tools/ink-frames.mjs --preview   # 额外输出 build/actions.gif 预览
```

需要 Node 与本机 `ffmpeg`（PATH 内可调用）。脚本只读取完整姿势切片，图集行数、帧数与动画名由 `atlas.json` 决定。

## 目录

| 路径 | 内容 |
| --- | --- |
| `main.cjs` | Electron 主进程：透明置顶窗口、穿透开关、拖拽与 IPC |
| `preload.cjs` | `window.petDemo`（关闭/穿透/拖拽）与 `window.petHost`（主程序命令桥） |
| `renderer/core.js` | 渲染入口：播放器 + 状态机 + 界面层 + 命令桥接线 |
| `renderer/host.js` | 协议 v1 白名单解析与事件上报，详见 [HOST.md](HOST.md) |
| `renderer/state.js` | 纯状态机，时间由 `tick(t)` 注入 |
| `renderer/player.js` | 图集逐帧播放 |
| `renderer/ui.js` | 徽章、六芒星菜单、控制条与热键；`work` 形态一条墨色细环，无光晕 |
| `assets/pet/` | 成品图集 `atlas.png` / `atlas.json`；过时的历史美术素材已被忽略，原件仅保留在本地 |
| `tools/ink-frames.mjs` | 像素原画 → 图集，Node + FFmpeg |
