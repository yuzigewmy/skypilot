# Skypilot Independent Market Updates Implementation Plan

**Goal**　同一套 AGH 桌面程序可以从市场安装、更新、回退多个兼容的 Skypilot 发行包。用户无需重新编译，维护者不必为每个插件版本发一版 AGH。

**Architecture**　AGH 在包管理器里维护一次发行方公钥和允许的能力范围。新插件把签名随发行树提交给市场，AGH 离线验证。已发布的 0.1.0 沿用原有完整记录。AGH 原有的安装、信任、启用、运行时快照、侧栏投影和停用流程继续共用一个判定。

**Tech Stack**　Node.js 24.20、TypeScript、Node 内置 Ed25519、AGH 包管理器、Vitest、node:test、Swift 与 macOS。

**Spec**　见下方[兼容与发布约定](#兼容与发布约定)。

## 兼容与发布约定

已发出的 #946 桌面版在编译时固定了 0.1.0 的 Git 提交和文件摘要。实测原包可用，只换 Git 提交或改 README 都失去伴生资格。用户须先升级到包含本改造的 AGH 一次。旧包继续按原规则验证宿主授权。不要覆盖已发布的标签、市场记录或原生归档。

1. 新包固定来自 `git:https://github.com/yuzigewmy/skypilot.git#<完整提交>`，包名为 `@yuzigewmy/skypilot`。AGH 从真实安装源取提交，并保留安装记录与当前运行快照的绑定。市场固定每个版本的提交，不需要 AGH 在源码中预先知道它。
2. 发行时以不含签名的干净包目录计算 AGH 的文件树摘要。Ed25519 签名消息使用 UTF-8，格式为 `skypilot-agh-plugin-v1:<版本>:<能力摘要>:<sha256-文件树摘要>`。签名原文为 64 字节，写入 `dist/companion.sig`。版本与能力来自审核后的包，目录包括脚本、清单、许可证、说明及原生归档元数据。插件签名与原生宿主证明使用独立消息前缀。AGH 使用预置的发行公钥，不接受插件自报的公钥。
3. AGH 一次读取同时计算完整目录摘要和仅排除签名文件的载荷摘要，保证两者对应同一批字节。校验完整性、签名、扩展 API、能力摘要、行 ID、导出、执行方式、服务作用域。任何一个不满足都不授予伴生权限。旧版精确记录继续有效，新增权限和不兼容的协议需独立审查。
4. 市场的宿主产品版本不再限定为 `0.1.0`。保留扩展接口兼容检查和受信启用要求。新版本复用同一 profile 的私有目录和各厂商配置。运行中撤销权限、凭证管理和回退继续走宿主已有流程。
5. 已发布的 Ad-hoc 包仍验证原发行者的宿主证明。新版采用独立的设备所有者授权发行策略，策略由签名的插件包、归档摘要、原生程序代码签名共同绑定。设备所有者对当前桌面构建进行本机确认，无需维护者为每台 Mac 签发。两种策略互斥，旧证明无效时直接拒绝。macOS 的录屏和辅助功能权限仍由系统管理。

## Global Constraints

- 目标为 Apple 芯片、macOS 14 及以上版本、AGH 桌面伴生接口。保留当前包名、服务名、入口、配置格式和网关行为。
- 仅改动本地两个功能分支。使用临时目录、合成数据和一次性测试密钥，不接触真实私钥、系统隐私授权、运行中的 4180、模型密钥或用户档案。已获准创建并立即删除一条独立钥匙串测试项，以及用一次 Touch ID 对随机测试标识做内存验证。
- 不增加依赖，不改变其他插件的权限，不修改市场索引，不发布。

## Review Focus

| 条件 | 预期及关联测试 |
| --- | --- |
| 同一宿主连续更新、回退 | 任务 3 检查每一步的入口和运行资格 |
| 同名仓库、错误公钥、未受信或未启用 | 任务 1 拒绝授予权限 |
| 安装后替换文件并重算普通摘要 | 任务 1 签名校验仍失败 |
| 版本变化与新增权限 | 任务 1 允许兼容版本，拒绝扩权 |
| 发布测试自拟批准记录掩盖真实结果 | 任务 2 分开校验候选和实际宿主策略 |

### Task 1 — AGH 离线验证

修改 AGH 的 `packages/package-manager/src/{companion-release,directory-digest}.ts`、相关中英文架构文档和授权测试。输入为已验证的 `VerifiedClientTree`，输出仍为 `ApprovedCompanionRelease | undefined`。

- [x] 先给 `packages/host-extensions/test/host-grants-optional-bundled.test.ts` 增加两次发行、错误签名、来源及权限拒绝用例，运行并确认旧规则拒绝合规的新包。
- [x] 实现同次读取的签名验证，保留原有精确匹配、启用检查、快照校验和服务范围。
- [x] 通过 `mise exec -- node tools/toolchain/run.mjs exec vitest run packages/host-extensions/test/host-grants-optional-bundled.test.ts --maxWorkers=1` 和受影响的检查。审阅差异后合并为一个英文提交。

### Task 2 — Skypilot 发行工具

修改 `agh-plugin/package.json`、`scripts/{stage.mjs,release.mjs,inspect-release.mts}`、`test/{manifest,release}.test.mjs` 及市场说明。输入为已打包的发行候选和发布者提供的离线密钥，输出为带签名的市场包和真实 AGH 审核结果。

- [x] 先以 `node --test test/manifest.test.mjs test/release.test.mjs` 复现旧版本限制和验收报告缺失。
- [x] 允许兼容的宿主版本。打包工具使用 Node 内置签名接口。投稿前既比较干净构建，又检查当前 AGH 默认策略。保留离线未签名开发测试。
- [x] 使用临时密钥验证签名、文件清单与错误密钥路径，重跑插件测试。

### Task 3 — 隔离升级与交付

在 `agh-plugin/scripts/check-host.fixture.ts` 通过 `createPackageManager` 的安装、更新、回退接口测试。真实市场发布不属于本次验收。

- [x] 仅把测试发行公钥注入隔离宿主，连续更新两个以隔离入口构建的测试包，不为新版逐次增加批准记录。验证侧栏、快照与回退。
- [x] 从 `v0.1.0` Git 对象重新读取旧包，按默认策略确认旧包通过。复测已有原生与网关生命周期检查。
- [x] 审查两仓差异并各提交一次。交付时区分已测的包升级、模拟原生启动、未进行的真实公开发布和未获准的宿主。

### Task 4 — 设备所有者授权发行

修改 `macos/scripts/{bundle,package}-companion.sh`、`agh-plugin/src/installer.mjs` 和 `macos/Sources/SkyPilotApp/{CompanionChannel,SkyPilotMain}.swift`。由独立的 `DeviceApproval.swift` 操作系统授权。旧版宿主签发工具只适用于旧版发行格式。

- [x] 验证新包的签名策略与旧密钥、固定 CDHash、团队 ID 互斥。先验证标准 Node、静态应用签名、桌面进程审计令牌、AppKit 身份、票据和私有通道，再请求用户确认。
- [x] 在 Mac 安全隔区用需要用户在场的 P-256 密钥为实际 AGH 的 CDHash 签名。登录钥匙串只保存设备绑定的密钥封装与签名。当前构建再次启动时校验签名。宿主改变、记录丢失或失效均需重新授权。没有用户确认或票据失效时不启动会话。
- [x] 启动前再次核对桌面进程和通道。首次确认由 macOS 处理。测试只用合成宿主、临时签名和隔离目录，不替用户完成身份验证。

## 本地验收范围

- 使用 AGH `df191c910` 和 Skypilot 0.1.1 候选内容，以一次性发布密钥生成插件签名并经 Git 对象重新导出。在隔离授权策略中通过，生产公钥拒绝测试签名，改动说明文件后测试公钥也拒绝。原版 0.1.0 的 Git 对象按正式默认规则核验通过。
- 隔离 AGH 完成两次更新、一次回退和侧栏验证。宿主集成测试使用真实本地网关、模拟原生入口和合成配置。市场脚本采用本地模拟 GitHub 响应，保留旧记录并接受新版 `engines.agh`。
- 真机使用临时桌面程序和标准 Node 验证进程、通道及未确认时的启动阻断。另用一次 Touch ID 完成随机标识的安全隔区签名和内存复验。独立钥匙串样本已删除。未对真实 AGH 进行登记。
- 对预编译归档验证首次下载、离线缓存、混合策略拒绝和应用自检。未使用正式发行私钥、上传归档、提交市场或替换运行中的应用。正式发行后仍需按[发布清单](../../../agh-plugin/docs/market.md)验证真实安装与系统权限。
