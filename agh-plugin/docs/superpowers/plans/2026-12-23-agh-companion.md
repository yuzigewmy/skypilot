# SkyPilot 接入 AGH 插件市场 Implementation Plan

> 以下为合并前的历史计划。现仅维护 AGH 插件版，开发与验证请参阅[当前说明](../../../README.md)和[验收步骤](../../verification.md)。

> 2026-12-23 修订版。用 subagent-driven-development 逐阶段实现，每一阶段先编写失败测试，再实现、复测、自查，独立 Reviewer 验收后由主控按仓库提交。每阶段最后一项均为进入下一阶段的前提。

**交付范围**　M0 至 M6 已通过分阶段审查和隔离验收。勾选表示实现及本地检查完成。M5 仅完成发布流程准备，保留正式发行阻断。M6 分别验证界面、宿主、网关与原生通道，未用已安装客户端执行真实模型或系统授权操作。具体记录见插件仓库的 `docs/verification.md`。

**目标**　从 AGH 市场按需安装 SkyPilot，用户在设置同行右端启动完整 macOS App，从 Dock 退出。在专项模型内配置 Qwen 全双工和复用或手填的多模态执行模型。

**架构**　AGH 审核确定的插件版本，在本地 profile worker 托管轻量管理器。宿主提供受限的运行目录、模型和凭据能力，按声明渲染入口与设置。用户点击后才启动会话网关和已验签的原生伴生 App。市场包不含 Node、应用二进制或 node_modules。

**技术**　Node 24、ESM、TypeScript、AGH Cordis、React、Swift 6 和 macOS 14+ arm64。AGH 起点 93cbabc0d，SkyPilot 起点 5f726e3。

**规格**　沿用原方案的用户交互，覆盖原方案中冲突的准入、模型、发布和授权规则。独立版继续支持原有模型、8787、录屏授权后重启、常驻热键和便携打包。保留已有地图焦点、跨任务帧围栏、Unicode 输入与高风险确认。远程控制另一台 Mac 不在范围内。

## Global Constraints

- 三仓独立工作副本。只用现有依赖和构建工具。开发和测试用隔离 Home 与合成凭据，不操作用户安装的程序、授权、配置和聊天数据。
- 仅受审发行身份可获宿主能力。正式版不按 local-dev 名字、环境变量或包名放行。测试构建使用显式注入的固定测试记录，禁止从用户运行环境取得授权。
- 当前阶段只做本地提交与发布准备。公开发行须有可验证的 Developer ID、公证、准确的许可证、市场权限和真实提交。没有这些条件时明确报告，不能伪造签名、公开 SHA 或上架结果。
- AGH 检查统一由 mise exec -- node tools/toolchain/run.mjs 调用。网关用 npm run typecheck、npm run build、npm test。原生用 swift test --no-parallel，Command Line Tools 环境添加 -Xswiftc -F -Xswiftc /Library/Developer/CommandLineTools/Library/Developer/Frameworks。

## Review Focus

未安装和撤权不留下入口。安装不能抢焦点或自动录屏。跨 profile 和云端不能控制本机实例。录屏重启须重新获得票据，普通断线能重连。模型不得错误继承进程密钥或在切换会话时混用配置。退出后回收热键、网关、内存授权和监听端口。

### Task 0 — M0 发行身份与接口基线

- [x] 插件仓先用 node --test 固定仓库名、投稿证明和静态清单契约，再实现 package.json、agh.market.json 和说明。公开提交候选为 yuzigewmy/agh-plugin-skypilot，包 @yuzigewmy/skypilot，提交人数字 ID 96230222，行 ext:yuzigewmy.skypilot/main，版本 0.1.0。API ^5.33.0，Node >=24.10。产品 engines.agh 用当前测试版 0.1.0 起，最终按首个正式宿主调整。托管 id skypilot，业务状态 skypilot.companion.status。不要占用自动生成的六个服务。声明式入口 id desktop-companion，placement sidebar，标题 SkyPilot，Markdown 简介。后端预构建 dist/index.mjs 在 M2 接入。用户已确认暂不对外授权。正式包使用 UNLICENSED，AGH 会拒绝信任，联调限隔离测试副本。
- [x] AGH 在 packages/package-manager/src 增加可复用的发行身份核验，覆盖仓库、40 位提交、版本、完整性、树摘要、行、导出和能力绑定。宿主独立指定批准记录，默认不授予未知版本。以现有可选包为参照，在 host-extensions/src/assemble/optional-row-grants.ts 验证实际快照和磁盘内容，保持现有内置包流程。先测同名冒充、同仓未审核提交、篡改、禁用、撤信和有效记录。
- [x] 发布新接口版本 5.33.0 并维护兼容性快照、文档和版本测试。运行 AGH 新增、授权与扩展 API 相关测试，再独立评审和提交。

### Task 1 — M1 两处受控宿主界面与路由

- [x] 从 AGH 已安装的受信启用记录与宿主发行身份生成受控声明，绑定包、行与完整性。使用宿主组件，不加载外部 JS/CSS。复用 plugin-ui-entries.ts、web/src/declarative-ui 和现有变更通知。未获准的同名包保持普通入口行为。写挂载与撤销的集成测试。
- [x] 在 web/src/regions/sidebar.tsx 与 web-units/src/sidebar.tsx 的设置按钮右侧提供紧凑图标和状态，未安装不增加占位，不移动其他入口。专项模型组件使用 web-admin/src/settings/model-extras.tsx 的同一导航上下文，支持直接打开详情、返回与深链，撤销时安全回到模型页。未配置先跳转，支持状态、启动、聚焦和停止。M4 完成真实模型表单。
- [x] 本机受控服务转发沿用 cli/launch/profile-service-relay.ts 和 AGH 的审批与回执。白名单服务和固定所有者由宿主绑定，拒绝远程、失效来源与跨 profile 请求。effect 带 operationId，处理 approval-required、running、completed、refused、unknown，仅读 completed.output。测试两处显隐、撤信、入口定位和回执。独立评审后提交。

### Task 2 — M2 进程内网关与托管服务

- [x] SkyPilot gateway/src/server.ts 增加可选的托管会话。聚焦、停止和授权重启走 M3 的进程私有控制通道，保留独立版业务协议。独立版保持原样。仅回环随机端口，拒绝 Origin、错误凭据、并行抢占和未授权 HTTP 操作。一次启动票据只供一次交付，实例内存凭据允许原实例断线后重连，进程退出后作废。
- [x] AGH 将授权经 row-hosts.ts、row-runtime.ts、managed.ts 送至 ProfileManagedInit，给本 profile 稳定私有目录、可撤销授权和受限清理。插件仓实现 src/index.mjs、网关管理器和构建脚本。声明 managedServices、scope、健康与超时、内建和自定义服务能力。单次启动合并，失败回收。实际 macOS 进程适配在 M3，模型适配在 M4。esbuild 使用 createRequire，确保无项目依赖可导入。
- [x] 测试未授权拒绝、断线重连、关闭释放、重复启动、禁用、跨任务旧帧不复用及静态清单与真实注册一致。独立评审后提交。

### Task 3 — M3 macOS 伴生版

- [x] 在 SkyPilotApp 的 SkyPilotMain、SessionCoordinator、PermissionGuideController 和协议中接入托管启动、重连、聚焦、停止和父进程看护。com.agnesai.skypilot.companion 无有效参数时拒绝启动，杜绝回落到独立网关。启动票据改由父子进程继承的双向专用管道一次性交付，避免在磁盘、参数或环境变量中保存令牌。核对宿主、实例和时效，限制目标为本机回环，禁止手改 URL。录屏授权重启请求宿主签发新票据。M3 独立审查发现 Node 签名不能辨认脚本。按用户要求，点击即启，无密码、无配对、无额外确认。由受控 CLI 经私有 IPC 向桌面主进程提交当前托管实例的授权摘要，Swift 通过 Unix socket 验证同一签名宿主和摘要，确认后才可申请必要的系统权限。
- [x] 伴生版保持 regular Dock、完整胶囊、运行期热键与急停，退出后不自启。保留独立版 Helper，防止两版争抢。用独立轻量打包脚本输出私有路径下的 App，不复制 Node、网关、配置或常驻 Agent。
- [x] 插件仓实现精确路径启动、实例归属与进程退出收尾。区分退出、选窗与掉线。模拟授权重启、禁用、异常退出和两版并存。验证独立包与伴生包自检。独立评审后提交。

### Task 4 — M4 模型配置与执行

- [x] 宿主渲染专项模型详情。全双工仅 Qwen，明确业务空间 WSS、音色、VAD 与测试连接。执行模型切换复用或手动时保留两套配置，使用脱敏摘要、修订号防止旧设置覆盖。
- [x] 复用只存 route、model 与推理偏好，使用宿主已有多模态 provider 处理图片、工具、流式和取消，不复制账号 Key 或改变主会话。手动配置支持 OpenAI 兼容与百炼，按支持范围处理 Gemini。手动密钥由宿主专用写入口保存，绑定用途、profile 和目标，禁止经查询与日志回传。验证探活不发送真实屏幕，禁用账号和撤销授权及时生效。
- [x] 配置保存后新会话使用同一新快照，独立版环境不变。测试表单、两种执行路径、密钥边界与错误恢复，独立评审后提交。

### Task 5 — M5 打包与市场准备

- [x] 构建轻量 App、网关单文件、审核身份记录与发布校验器。Developer ID 由内向外签名，ZIP 送公证并给 App 附票，校验后制成 tar.gz。锁定 URL、大小、摘要、授权身份与归档内容，校验后再原子激活，支持失败恢复。自签仅作本地独立演练，不能通过正式发布检查。
- [x] 市场脚本从实际稳定 tag 和提交者时间生成 plugins.txt 与 docs/index.json 变更，使用 zh-cn、真实 engines.agh 和 provides，更新 README 表格。先校验发布证明、许可证、Topic、无 node_modules 和离线可载入性。未满足外部条件的部分保留明确阻断。独立评审后提交。

### Task 6 — M6 联调及回归验收

- [x] 用隔离的 AGH Home、测试发行记录和测试凭据走真实安装、启用、界面、启动、断线、退出、停用与卸载。验证其他插件、独立版、中文输入、连续帧围栏与权限边界。覆盖非 macOS 提示、无系统 Node 与模型错误。无真机或凭据时分别记录自动化覆盖与待实测项。
- [x] 运行受影响的 AGH 测试、类型检查与守卫，网关和 Swift 全量测试、产物签名检查。独立审核验收脚本和三仓全量变更。记录准确的可复现步骤、结果和剩余外部条件。未经授权不替换已安装的程序、不推送或发布。
