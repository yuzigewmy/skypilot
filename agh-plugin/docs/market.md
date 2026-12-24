# Skypilot 市场投稿准备

插件、网关和原生伴生应用的自有代码采用 [MIT 许可](../../LICENSE)。打包时将仓库根目录的 `LICENSE` 原样复制到发行根目录，另行生成 `THIRD-PARTY-NOTICES.txt`。原生应用也在签名前将同一份许可证放入 `Contents/Resources/LICENSE`。公开发行前须核对依赖声明和首个支持扩展 API `^5.33.0` 的正式 AGH 版本。

源码和发行包使用同一个公开仓库 [yuzigewmy/skypilot](https://github.com/yuzigewmy/skypilot)。以下命令从 `skypilot/agh-plugin` 执行。中英文市场标题、安装后的 `agnes.metadata.displayName` 和侧栏标题均为 `Skypilot`。市场要求保留技术包名 `@yuzigewmy/skypilot`。

市场从版本标签对应的提交根目录读取插件。请将 `scripts/stage.mjs` 的输出作为独立发行提交的根目录，审核文件后在该提交上打标签。保持 `main` 的源码布局，避免直接给源码提交打发行标签。原生伴生包上传至同一标签的 GitHub Release。

## 首次上线顺序

先发布支持 Skypilot 发行签名的 AGH 桌面版，再上线新版插件。仅含原始 #946 的客户端固定了 0.1.0 的提交与文件摘要，无法通过市场更新获得新策略。新版 AGH 保留原包的精确匹配。原包仍按旧规则验证对应的宿主授权文件。

新版 AGH 使用内置的发布者公钥验证插件、来源仓库、文件内容和能力范围。只要接口和权限范围兼容，同一份 AGH 就能接收新版插件。用户在本机首次确认 AGH 构建，发布者无需逐个签发宿主授权。保留标准应用标识、内嵌 Node 和伴生接口的自编译桌面版走相同流程。

## 发布预编译版本

1. 准备 Node.js 24、Swift 6.3 和同级目录中支持新策略的 AGH 仓库。更新插件 `package.json` 的稳定版号。发布密钥文件保存在仓库之外，`APPROVAL_KEY_FILE` 指向与 AGH 内置公钥匹配的 Ed25519 私钥，`STAGED_DIR` 使用尚不存在的目录。已有与 `native-release.json` 完全匹配的已验收原生归档时可复用，跳过下面两条涉及 `companion-owner` 构建和复制的命令。

```sh
npm ci --prefix ../gateway
../macos/scripts/package-companion.sh --owner
cp ../macos/build/companion-owner/companion.json native-release.json
node scripts/release.mjs --stage "$APPROVAL_KEY_FILE" "$STAGED_DIR"
```

2. 每个插件发行包签名一次。暂存脚本计算未签名文件树和能力摘要，将签名写入 `dist/companion.sig`。核对许可证、依赖声明、预编译入口、签名和原生归档 SHA-256。把暂存目录的全部文件作为独立 Git 发行提交的根目录，确认 `dist/index.mjs` 和 `dist/companion.sig` 均被跟踪。签名后改变任何文件都需要重新生成发行包。
3. 在发行提交上建立 `vX.Y.Z` 标签，在对应的 GitHub Release 上传匹配的 `SkyPilot-companion-X.Y.Z-darwin-arm64.tar.gz`。保留已经发布的标签和归档。无需运行 `approve-host.mjs` 或上传各宿主的 `.sig` 文件。
4. 执行 `node scripts/release.mjs "$MARKET_GIT" "$RELEASE_GIT" "$NEW_OUTPUT_DIR"`。脚本从标签读取 Git 对象，对比干净构建，调用同级 AGH 的实际审核策略，校验在线原生归档并生成投稿材料。核对 `agh-review.json` 中的 `hostApproved: true`、版本、提交及 `market.patch` 后再投稿。
5. 在干净的 Mac 上用官方和标准自编译桌面版各验证一次市场安装、配置、本机确认、再次启动、升级和回退。更换宿主构建需要重新确认。macOS 录屏、辅助功能和麦克风授权单独处理。Ad-hoc 发行包未经 Apple 公证，设备策略可能限制打开。

`--adhoc` 保留给旧版逐构建签发流程。`--local` 只用于固定宿主的本地演练。`--release --submit-notarization` 使用 Developer ID 与公证流程。各模式的身份验证互相独立。

## 候选与市场基准

正式流程由 [release.mjs](../scripts/release.mjs) 审核发行包。通过离线载入、构建内容和原生归档验证后，调用 [market.mjs](../scripts/market.mjs) 的 `prepareMarketPatch({ market, plugin, tag, commit })`。

- `plugin` 指向包含发行提交和标签的本地 Git 仓库。稳定 tag 采用 `vX.Y.Z`，解引用后的提交必须等于已审核的 `commit`。脚本从该提交读取根 `package.json`、`agh.market.json` 和 `LICENSE`。投稿证明须授权 GitHub 数字账号 `96230222`。发布树不得包含链接、子模块、`node_modules` 或 `fixtures/out`。
- `market` 指向已核对过的 [AGH 市场上游](https://github.com/AgnesAI-Labs/agh-plugin-market) 本地 Git 仓库。准备投稿时以最新可信的 `main` 为基准。脚本会在临时克隆中执行该仓库 `HEAD` 的工具，请核对来源和提交。
- 公开仓库 `https://github.com/yuzigewmy/skypilot` 须具有 GitHub Topic `agh-plugin`，匿名访问的同名 tag 须指向同一提交。缺少公开证据、无法访问 GitHub 或触发限流时，校验会失败。

首次上架只向 `plugins.txt` 添加仓库 URL，在 `docs/index.json` 末尾添加带 `en` 和 `zh-cn` 的条目。更新须高于全部已列版本，保留历史记录，追加对应的 `# pin` 行。每个版本使用提交者的 Unix 秒数 `%ct`，保留清单中的 `engines.agh` 原文及 `agnes.provides` 的顺序。

脚本按[市场投稿指南](https://github.com/AgnesAI-Labs/agh-plugin-market/blob/main/docs/submit-plugin.zh-CN.md)运行官方 `project-provides.mjs --write`、`sync-readmes.mjs` 和 `validate-index.mjs BASE_SHA`。最后一步用基准提交检查新增版本、公开 tag、Topic、清单、时间戳和中英文表格。通过后返回 `{ base, patch }` 供审阅，随后清理临时克隆。脚本不推送、开 PR 或发布。SkyPilot 声明了托管服务等能力，仍需市场维护者人工审核。

## 离线回归

在 `skypilot` 仓库同级放置可信的 `agh-plugin-market` 本地克隆。本次审计工作区也支持同级的 `work/agh-audit/market`。使用 Node.js 24.10 及以上版本和 Git 运行下列命令。

```sh
node --test test/market.test.mjs
```

测试在临时 Git 仓库生成测试提交和附注 tag，按真实 Git 对象模拟 GitHub API 响应，运行上游原始脚本并在另一份临时克隆中应用补丁。测试不访问公开仓库，不验证实际账号权限或线上 Topic。
