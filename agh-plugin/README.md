# Skypilot

Skypilot 面向运行 macOS 14 及以上版本的 Apple 芯片 Mac。用户在专项模型中配置语音与执行模型，从侧栏设置旁启动或聚焦伴生应用，从 Dock 退出。

插件、网关和原生伴生应用在 [SkyPilot 主仓库](https://github.com/yuzigewmy/skypilot) 统一维护。自有代码采用 [MIT 许可](https://github.com/yuzigewmy/skypilot/blob/main/LICENSE)，第三方依赖保留各自的许可。

## 安装与更新

**升级到 Skypilot 0.1.2 前，请先确认 AGH 桌面版已包含 [#957](https://github.com/AgnesAI-Labs/agnes-harness/pull/957) 的发行签名验证和新版执行模型设置。** 仅含 [#946](https://github.com/AgnesAI-Labs/agnes-harness/pull/946) 的旧构建（包括 `60c09e60b`）请继续使用插件 0.1.0，否则可能看不到入口和专项模型配置。官方发行版和按标准流程打包的自编译版均可使用，需保留桌面应用标识、内嵌 Node 和伴生接口。

从市场安装、信任并启用 Skypilot，配置模型后点击侧栏图标。首次启动会从 GitHub Release 下载预编译的伴生应用。请在 macOS 提示中核对 AGH 路径并确认信任当前构建。更换 AGH 构建或本机授权记录不可用时，系统会再次请求确认。无需联系发布者签发授权。

更新前请从 Dock 退出 Skypilot，再从市场更新插件。同一份 AGH 可直接使用后续兼容版本，同一 profile 的模型配置保留。用户无需安装编译工具、手动签名或安装运行环境。

伴生应用采用 Ad-hoc 签名，未经 Apple 公证。macOS 可能提示安全确认、要求重新授予隐私权限或阻止打开。请遵守设备的安全策略。

## 运行方式

插件默认关闭。AGH 仅为已审核、受信任且启用的版本提供受控入口和当前本地 profile 的私有目录。安装、启用和查询状态不会启动网关。用户启动时，管理器为本次实例分配本机回环端口和内存凭据。应用退出或插件停用后释放端口。AGH 使用自己的 Node.js 运行单文件后端，用户无需安装 Node.js 或 npm 依赖。

点击设置旁的 Skypilot 图标即可启动。AGH 桌面主进程经私有通道为当前插件实例提供启动凭证，伴生版自动核对宿主签名、进程身份与凭证，无需额外的配对密码。若 macOS 尚未授予录屏、辅助功能等权限，仍需在系统中授权。

本版按指令直接执行桌面操作，发送、提交、删除等操作也可能直接生效。需要仅填写时请明确说“只填写，不发送”。可点击浮窗停止按钮或按 `⌘ ⇧ .` 立即中断。

浮窗显示执行摘要和结果。插件在当前用户的本地目录轮换保存轻量操作日志，记录动作类型、纠错过程和停止原因，不写入截图、输入正文或密钥。

## 专项模型

在“设置 → 模型与账号 → 专项模型 → SkyPilot”中分别设置语音和执行模型。首次点击侧栏入口时，若尚未配齐模型，会直接打开该页。

- 实时视听默认使用千问。原有配置和密钥可以继续使用。默认选用 `qwen3.8-omni-flash-realtime`、Tina 和 600 毫秒静音时长。按[百炼 WebSocket 接入说明](https://help.aliyun.com/zh/model-studio/omni-realtime-websocket-access)填写实际业务空间专属 WSS 地址。例如把 `wss://WorkspaceId.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime` 中的 WorkspaceId 替换为你的业务空间 ID。新加坡使用 `ap-southeast-1`。模型参数由网关附加。
- Gemini Live 的画面每秒最多 1 帧，火山 SeedRealtime 仅支持麦克风提问，暂不支持文字提问，OpenAI Realtime 使用按需截图，可能遗漏两次截图之间的变化。三者仅支持各自的官方地址，当前只经过隔离协议测试。保存后请退出并重新启动 SkyPilot，确认模型和音色可用后再进行桌面操作。
- 复用模式只列出当前 profile 可用且支持图片和工具的对话模型。AGH 使用自己的账号发出请求，SkyPilot 仅保存路由、模型和推理偏好。切换到手动模式可单独配置 OpenAI 兼容服务、百炼或 Gemini。保存其中一种模式时会保留另一种配置。
- 手动配置百炼执行模型时，支持[混合思考](https://help.aliyun.com/zh/model-studio/deep-thinking)的已适配型号（如 `qwen4-max`）可选“关闭思考”或“开启思考”。默认关闭，旧配置也沿用关闭状态。需要同时更新 AGH 和 Skypilot 才能看到可选的开关。未适配的型号仍请求关闭思考，实际行为取决于模型。
- 手动密钥保存在当前用户私有目录下的 profile 专用文件中，文件权限为 `0600`。文件内容为明文，备份应限制访问。实时视听和手动执行模型分别按服务商保存。切回时会恢复该服务商上次保存的配置，密钥留空即可沿用。更换服务地址需重新填写或移除密钥。设置页只回显是否已保存。“移除密钥”仅对当前用途和服务商生效，卸载前如需清除全部密钥，请逐一移除并保存。
- 保存后，新连接使用新配置，运行中的任务继续用原配置。连接测试会调用已保存的模型，可能产生服务费用。实时连接测试验证鉴权和握手。测试使用合成图像，不会截取桌面或执行桌面工具。连接成功无法证明模型能识别画面或调用工具。切换厂商前请确认可以向其发送语音、画面、任务上下文和工具结果。

## 本地构建与测试

开发环境使用 Node.js 24.10 及以上版本。从 `skypilot/agh-plugin` 目录执行下列命令。构建使用同一仓库内 `../gateway` 的依赖和 esbuild。完整测试还需要在 `skypilot` 旁检出支持伴生应用的 `agnes-harness` 和可信的 `agh-plugin-market`，并按 AGH 仓库说明准备好 mise 工具链。

```sh
npm ci --prefix ../gateway
npm run build
node --test
```

构建输出为 `dist/index.mjs`。测试会验证清单与 AGH 实际注册契约、单文件离线加载、模拟伴生进程的生命周期，以及真实本地网关的鉴权和重连。测试无需模型密钥或录屏授权。

插件包含非空能力声明，需经市场人工审核。

## 隔离打包与发行审核

本地构建伴生应用只使用临时签名。开发机需已有 AGH 桌面版及其内嵌 Node。以下命令在 `skypilot/agh-plugin` 目录执行，示例输出目录须尚不存在。

```sh
npm run package:local -- ../macos/build/plugin-local
npm run release -- --inspect ../macos/build/plugin-local
```

本地归档在 `../macos/build/companion-local`，含本机宿主签名摘要，仅供隔离演练。市场发行使用单独的 `--owner` 构建，插件清单中的原生归档摘要只对应公开发行文件。发布者需先完成[发行签名与市场审核](https://github.com/yuzigewmy/skypilot/blob/main/agh-plugin/docs/market.md)。
