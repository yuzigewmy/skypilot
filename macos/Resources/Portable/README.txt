SkyPilot for Apple Silicon · macOS 14+

无需另外安装 Node.js、npm 或开发工具。请使用自己的模型服务 API 密钥。

1. 将 SkyPilot.app 拖到“应用程序”文件夹。若已打开 SkyPilot，请先完全退出。
2. 在 Finder 按 ⇧⌘G，前往 ~/Library/Application Support/，新建或打开 SkyPilot 文件夹。
3. 将随附的 gateway.env.example 复制到该文件夹中，重命名为 gateway.env。
   用纯文本编辑器打开，在 ALIYUN_API_KEY= 后填入自己的阿里云百炼密钥并保存。
   如果使用 Gemini 或混合模式，按模板注释更改服务商及密钥。请勿转发填好的文件。
4. 打开 SkyPilot，按提示授予屏幕录制、辅助功能等必要权限。
   按 ⌥Space 显示或隐藏输入框。更改密钥后，请退出并重新打开 SkyPilot。

配置密钥后，启动会自动连接模型服务。使用时，屏幕内容、指令以及启用的音频
会发送给配置的服务商。请在启动前关闭含敏感内容的窗口。
本地网关默认监听 127.0.0.1:8787。退出应用时，它会关闭自己启动的网关。
