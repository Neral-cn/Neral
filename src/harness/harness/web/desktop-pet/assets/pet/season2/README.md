# Neral 娘 · 第二期动作素材（plane / rest）

来源：`交付包/Neral娘IP-01-交卷/第二期透明素材`（原完整透明 PNG，未缩放、未改图，字节 SHA256 与原包一致）。
不改动旧图集 `assets/pet/atlas.json` / `atlas.png`。

| 统一 ID | 原动作 | 中文按钮 | 帧数 | 总时长（以 GIF 为准） |
| --- | --- | --- | --- | --- |
| `plane` | 放飞便签 | 放飞便签 | 9 | 2480ms |
| `rest` | 下班了 | 下班了 | 9 | 2800ms |

## 节奏

GIF 原本 10 帧（末尾重复第 9 帧 40ms）。按船长要求合并为 9 帧：第 9 帧 `680 + 40 = 720ms` 定格。

- `plane` 每帧 ms：`[320, 280, 160, 80, 80, 120, 400, 320, 720]` → 合计 **2480ms**（`plane.txt` 第 9 帧写的 0.68s + 重复帧 0.04s，同样合并为 0.72s）。
- `rest` 每帧 ms：`[360, 160, 120, 240, 320, 120, 560, 200, 720]` → 合计 **2800ms**。

播放器按每帧 `ms` 逐帧计时，非循环（`loop: false`）；状态机 `SEASON_DURATIONS` 与之一致，动作期间 `speed` 恒为 `1`（工作态 1.4 倍速只作用常规循环，不会导致二次播放）。

## 对齐与缩放

- 画布沿用旧图集 `176x96`（art px），`meta.anchorY` 不变；二期绘制参数集中在 `manifest.json`。
- `scale: 0.22`（400+px 原画缩放到 ~92px 角色画布高度），绘制完整 PNG 矩形，不裁切任何人物、鞋子或飞出的纸飞机。
- 锚点取人物站立/坐姿中心与脚底基线：
  - `plane`: `anchor = { x: 194, y: 393 }`
  - `rest`: `anchor = { x: 194, y: 406 }`
  - `baselineY: 90`（画布内人物脚底基线 y），水平人物中心对齐 `artWidth / 2 = 88`。
- 开启 `imageSmoothingEnabled`（高质量平滑）绘制二期缩放原画，避免非整数倍缩小掉描边；切回旧像素图集自动恢复 `false`。

## 行为

- 动作条新增「二期」行两个中文按钮：`data-season="plane"`（放飞便签）与 `data-season="rest"`（下班了），不占旧 `[data-emote]` 名单。
- 手动点击播放；播放中再次点击立即回第 1 帧重播并重置计时；播完 `tick` 自动回落当前 `state` 对应动画。
- 与旧 6 个 emote 互斥；语音状态（`listen/think/speak/wait/blocked/done` 及主程序 `state` 命令）立即打断二期动作。
- 协议 v1 `emote` 命令白名单在 `renderer/host.js` 扩展为原 6 个 emote + `plane`/`rest`：`plane`/`rest` 走 `pet.setSeason(value)`，其余仍走 `pet.setEmote(value)`。
