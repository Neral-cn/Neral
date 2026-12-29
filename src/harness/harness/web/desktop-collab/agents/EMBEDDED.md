# Neral 内置 Freefall · 本机试用

## 使用

1. 在 Windows 上打开一个独立的空白记事本窗口，保持一个标签页。请勿使用含敏感内容的文档。
2. 双击 Neral-Embedded.exe。进入项目，点左侧「多智能体工作台」→「协作」→「Freefall」。
3. 在「内置离线操作」点「刷新记事本」，选择窗口。输入单行文字并点「预览」。不需要启动外部服务。
4. 核对窗口名和正文，点击「确认写入」并在本机系统提示中确认。操作期间不要切换文档。系统会读回文字比对，文件由你决定是否保存。请在 60 秒内完成确认。
5. 如果没有匹配的空白编辑框，或多个窗口同名，请先关闭无关窗口再刷新。部分 Windows 记事本版本可能不提供兼容的编辑控件。若未验证，请检查实际结果，避免重复输入。

## 隐私边界

内置功能只支持指定空白记事本的一次单行插入，最多 500 个 UTF-16 单元。检查在本机完成。无云端推理、全屏采集、麦克风、剪贴板或全局键鼠操作。窗口标题和输入内容在本地处理，写入前需确认。请勿输入任何密钥、身份证号等敏感数据，规则过滤无法识别所有秘密。记事本自身可能保留会话历史。部分特殊引号会被上游解析器转换，无法逐字还原时拒绝执行。

外部服务自检需手动触发，独立于此功能。Neral 原有的项目联网与 CLI 服务继续按各自配置运行。此版本未实现通用桌面控制、语音或自主 Agent 写入。Windows 便携包未签名。

## 来源和构建

直接复用 https://github.com/walidboulanouar/freefall/tree/e2644207c196d70f737a4a4260e30a34baefe470/src/freefall 的 29 个 Python 源文件，含 commands.parse_line、SafetyGate 和本地风险判断依赖。原始 MIT 声明在 embedded-src/LICENSE-Freefall.txt。Neral 的 guard.py 限定可预览命令，Windows 写入由 native/Target.cs 实现。运行包内另含 CPython 3.13.14 官方 x64 嵌入版与 LICENSE.txt。

开发环境在 desktop-collab/agents 运行 powershell.exe -NoProfile -File ./prepare-embedded.ps1，随后 node native/fixture-test.cjs。脚本校验 Python 官方包 SHA-256 并使用本机 .NET Framework csc 编译。正式打包会自动执行此步骤。用 Electron 启动 embedded.smoke.cjs 并传入生成的 app.asar 绝对路径可验证隔离测试窗链路。
