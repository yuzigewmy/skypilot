# SkyPilot 与 AGH 隔离验收

## 实时视听的升级与验收

按厂商保存配置的升级基线为 SkyPilot `74d593a` 和 AGH `c1f52a404`。先升级宿主至支持 `profiles` 的版本，再启用与其匹配的已审核插件。新宿主能读取旧插件的千问配置。旧宿主会拒绝新插件的配置响应，即使当前仍选千问。发行前须把最低宿主版本和批准记录对齐。

1. 升级前退出伴生应用并停用插件。为当前 profile 在本机私有目录中成对保存 `models.json` 和 `credentials/`，保留原有权限。凭据是明文，请勿上传或写入日志。
2. 升级时无需重填千问密钥。用不同测试密钥分别保存四家实时视听和三家手动执行模型，重载后逐一切回，核对地址、模型、音色、静音时长、推理偏好和密钥状态。切回千问时应沿用原有地址和密钥。更换或删除一家密钥后，确认其他密钥仍生效。要立即切换，先结束当前连接，保存设置，再从侧栏启动。
3. 要回退插件版本，先退出并停用新版，恢复升级前同一份设置和凭据或使用新的空白测试 profile，再启用原已审核版本。需要降级宿主时最后再降级。不要把新版的服务商字段、`profiles` 或凭据引用直接交给旧插件。

以下检查使用临时目录和模拟传输。按下方开发环境准备说明配置依赖，在 SkyPilot 仓库运行。

```sh
npm --prefix gateway test -- test/live-acceptance.test.ts test/openai-realtime-live.test.ts test/orchestrator.test.ts
(cd agh-plugin && node --test test/live-compat.test.mjs test/live-settings.test.mjs test/models.test.mjs)
```

- 内存 WebSocket 依次传入随机排序的两张短码 JPEG，模拟端按图像字节匹配。每个适配器只获准使用 `report_screen_code`，需要返回最新短码、接收随机回执，随后产生匹配的最终转写和非空音频回调。仅握手、旧图、空音频和错误回执均无法通过。
- 回环网关与脚本化执行模型覆盖地图输入“上海”、滚动后选择仓库及首条 PR。OpenAI 另测 128 轮截图和旧图清理。跨仓测试使用 AGH 真实校验器、CLI 和插件存储，覆盖冲突清理、换厂商和保留执行密钥。
- 设置页的连接测试只验证鉴权和连接。真实账号的中文识别、连续画面理解、工具成功率、打断延迟、实际定位和费用仍需独立授权后验证。设置页标注三家接口的画面或输入限制，千问仍为默认。

## 早期插件基线

2026-12-23 在 Apple 芯片 Mac 上使用 macOS 26.6、Node.js 24.20.0、pnpm 10.34.5 和 Swift 6.3.3。AGH 从 `93cbabc0d` 开始，SkyPilot 独立版从 `5f726e3` 开始。以下均为隔离副本，仅供本地验证。

## 验收结论

配置齐全后点击设置同行最右侧的 SkyPilot 图标，插件只发起一次启动。第二次点击聚焦现有实例。未配置时跳转到 SkyPilot 专项模型。采用 `--owner` 的市场版首次使用当前 AGH 构建时，由 macOS 确认用户身份。确认前或取消时不能启动桌面会话。操作系统首次使用录屏、辅助功能或麦克风的授权，以及高风险桌面操作原有的确认，仍然生效。

各环节分别验证。AGH 受影响的 86 个测试文件共 10,341 项通过，守卫 637 项通过、1 项条件跳过，类型、协议生成、文档检查及前端构建通过。插件 51 项测试和隔离安装联调通过。测试没有用真实账号在已安装的 AGH 里操作桌面。

| 验收面 | 已运行的检查 | 测试范围 |
| --- | --- | --- |
| 入口和设置 | 无头 Chrome 加载 AGH Web 构建资源和真实组件，使用插件管理器。验证启用前后位置与显隐、复用与手填、保存、一次启动、聚焦、撤信和不支持平台提示 | 测试启动器提供本地 profile、模型目录、网关和原生进程替身，检查无可见密码框或确认框 |
| 受控调用 | 实际包管理器、信任、启用、快照、从清单生成运行配置、工作进程权限、HTTP 转发、配置写入和真实 WebSocket 网关。验证重复保存、密钥清除、跨 profile 和网页直连拒绝、403、409、重连、停止、主动退出、停用和卸载 | Git 来源、宿主发行记录、连接身份、桌面证明和原生进程使用测试替身。使用打包产物的 MIT 许可声明 |
| 原生启动 | 同一临时签名宿主在注册 AppKit 前拒绝，注册为 regular 后通过。真实签名 Node、桌面端 IPC、Unix socket、Swift 验签、FD3、聚焦和断开退出 | 无窗口 AppKit 宿主和非图形 Swift 入口。另用内嵌 Node 验证单独脚本被拒、模拟桌面端下的互斥和重启 |
| 模型复用 | 实际插件适配器、AGH 模型桥、请求校验和 Gemini 兼容序列化。覆盖 25 个工具、中文与 emoji、截图与局部图、后续工具结果、账号切换、截断与撤销 | 传输层合成响应，未录屏或调用付费模型。服务商工具标记仅由原账号和模型针对原始调用批次恢复 |
| 打包与发行 | 实际轻量 App 的本地 tar.gz 经生产检查被拒，显式注入本地签名检查后可暂存、自检并离线复用缓存。单文件后端离线导入、干净重建与 AGH 清单校验通过 | 市场上游脚本在可信临时克隆中运行，GitHub 响应由测试模拟。未上传、公证、投稿或更改宿主正式审核记录 |
| 独立版 | 网关类型检查、构建及 289 项测试通过。Swift 全套 255 项中 254 项常规通过，剩余便携版用例在单独构建后通过。伴生编译条件下另跑 66 项采集测试 | 涵盖焦点、中文写入、输入中断、连续帧围栏、权限恢复、快捷键和便携版自带 Node 的实际启停。没有在用户地图窗口里输入文字 |

## 合并后的插件验收

从包含 `skypilot`、`agnes-harness` 和 `agh-plugin-market` 的目录执行。插件源码位于 `skypilot/agh-plugin`。开发机需备齐各仓库锁定的依赖、AGH 的 mise 工具链、已核对的 `agh-plugin-market` 同级克隆、带头文件的官方 Node、Chrome 和 Xcode Command Line Tools。签名通道测试需要图形登录会话，轻量构建只读核对默认安装路径下的 AGH 桌面版。本次使用的市场基准为 `51dd6205afa54062e5c753f0cf6afbb086c222bc`。

```sh
set -e
(cd skypilot/gateway && npm run typecheck && npm run build && npm test)
(
  cd skypilot/macos
  framework=/Library/Developer/CommandLineTools/Library/Developer/Frameworks
  swift test --no-parallel -Xswiftc -F -Xswiftc "$framework"
  swift test --no-parallel --scratch-path build/companion-tests -Xswiftc -F -Xswiftc "$framework" \
    -Xswiftc -DSKYPILOT_AGH_COMPANION --filter SkyPilotCaptureTests
  ./scripts/test-companion.sh
  ./scripts/test-package-companion.sh
  ./scripts/package-companion.sh --local
)
(
  cd skypilot/agh-plugin
  npm run build
  node --test
  node scripts/check-host.mjs
  node scripts/check-artifact.mjs
  node scripts/check-desktop.mjs
  "/Applications/Agnes Harness.app/Contents/Resources/node/node" scripts/check-channel.mjs
)
(
  cd agnes-harness
  run_agh_check() { mise exec -- node tools/toolchain/run.mjs "$@"; }
  run_agh_check typecheck
  run_agh_check test:guards
  run_agh_check --filter @agnes/protocol gen:check
  run_agh_check exec node tools/public-docs/verify.mjs
  run_agh_check --filter @agnes/web build
  run_agh_check exec node --import tsx ../skypilot/agh-plugin/scripts/check-models.mts
  run_agh_check exec node ../skypilot/agh-plugin/scripts/check-browser.mjs
  run_agh_check exec vitest run $(git diff --name-only 93cbabc0d | grep -E '\.test\.ts$') \
    packages/host-extensions/test/profile-managed{,-restart}.test.ts \
    packages/host/test/assemble/{optional-grants-in-place,profile-managed,plugin-extension-example,plugin-extension-hook-examples}.test.ts \
    packages/package-manager/test/{plugin-capabilities,release-policy,trust-gate,plugin-manifest,package-plugin-loader}.test.ts \
    packages/protocol/test packages/ai/test/pi-adapter.test.ts packages/ai/test/pi-reasoning-replay.slow.test.ts --maxWorkers=1
)
```

在 zsh 或 Bash 中运行。浏览器脚本末尾可附加截图目录。独立版便携包已停止维护，上表对应项为合并前的历史结果。AGH 的 schema 守卫中仅在仓库还没有 schema 时运行的占位用例按条件跳过。

## 交付与限制

- 发行包包含仓库的 MIT 许可证，`native-release.json` 固定预编译的伴生应用。新市场版由宿主核验发布者签名，用户在本机确认桌面构建。隔离测试入口和注入代码均不会进入发行包。
- 新版 Ad-hoc 分发要求兼容扩展 API、支持发行签名的宿主、签名的插件发行提交及对应的预编译归档。见[市场说明](market.md)。完成这些条件后，应在干净的 Mac 上实测正式 Electron 宿主点击后 Dock 显示、系统权限引导、录屏授权重启、语音与地图输入、撤权和退出。私有安装不复制到应用程序目录，系统搜索的索引行为仍需在目标系统核验。
- 手动凭据按 profile 保存在权限为 `0600` 的明文文件内。要移除时先在设置中移除并保存，再停用或卸载。复用模式只保存 AGH 路由、模型和推理偏好。
- 若已缓存的原生包损坏，安装器拒绝执行。停用插件后，将当前 profile 的 `companions/<目录标识>/releases/<归档 SHA-256>` 移出缓存，再启用并点击启动以重取同一已审核版本。保留同级的模型配置、凭据和任务库。
