# Skypilot 市场投稿准备

插件、网关和原生伴生应用的自有代码采用 [MIT 许可](../../LICENSE)。打包时将仓库根目录的 `LICENSE` 原样复制到发行根目录，另行生成 `THIRD-PARTY-NOTICES.txt`。原生应用也在签名前将同一份许可证放入 `Contents/Resources/LICENSE`。公开发行前须核对依赖声明和首个支持扩展 API `^5.33.0` 的正式 AGH 版本。

源码和发行包使用同一个公开仓库 [yuzigewmy/skypilot](https://github.com/yuzigewmy/skypilot)。以下命令从 `skypilot/agh-plugin` 执行。中英文市场标题、安装后的 `agnes.metadata.displayName` 和侧栏标题均为 `Skypilot`。市场要求保留技术包名 `@yuzigewmy/skypilot`。

市场从版本标签对应的提交根目录读取插件。请将 `scripts/stage.mjs` 的输出作为独立发行提交的根目录，审核文件后在该提交上打标签。保持 `main` 的源码布局，避免直接给源码提交打发行标签。原生伴生包上传至同一标签的 GitHub Release。

## 原生应用分发

发行目标为 AGH Desktop `0.1.0` 中支持扩展 API `5.33.0` 的构建。宿主和插件需要分别审核。AGH 在构建时固定已审核的插件提交、文件与能力摘要。AGH 打包完成后，发布者才可对该构建的 CDHash 签发授权文件。这一顺序避免了在插件内预先写入尚未生成的宿主签名。

### 发布预编译版本

1. 在发布机上用 Node.js 24 和 Swift 6.3 准备构建，更新插件 `package.json` 的稳定版号。在插件目录运行 `npm ci --prefix ../gateway`。私有签发密钥保存在仓库之外。用下列命令导出公钥并打包。签发密钥仅用于授权已审核的桌面版本，不能替代 Apple 的 Developer ID。

```sh
export AGH_APPROVAL_PUBLIC_KEY="$(node --input-type=module -e '
  import {createPublicKey} from "node:crypto"
  import {readFileSync} from "node:fs"
  const key = createPublicKey(readFileSync(process.argv[1])).export({ format: "jwk" })
  console.log(Buffer.from(key.x, "base64url").toString("base64"))
' "$APPROVAL_KEY_FILE")"
../macos/scripts/package-companion.sh --adhoc
cp ../macos/build/companion-adhoc/companion.json native-release.json
node scripts/stage.mjs "$STAGED_DIR"
```

2. 核对发行目录的文件、许可证、依赖声明和预编译入口。把这些文件放在独立 Git 提交根目录。发布 `vX.Y.Z` 标签，并在同名 GitHub Release 上传对应的 `SkyPilot-companion-X.Y.Z-darwin-arm64.tar.gz`。禁止用本地演练包替代。已发布的归档与标签不得覆盖。
3. 在插件目录执行 `node scripts/release.mjs "$MARKET_GIT" "$RELEASE_GIT" "$NEW_OUTPUT_DIR"`。检查 `market.patch` 和 `agh-review.json`。由 AGH 维护者独立核实并把该版本的准确身份加入 `APPROVED_COMPANION_RELEASES` 后构建桌面版。保留仍需支持的旧版记录。
4. 手工核验最终分发的 AGH 安装包来源、发布摘要、集成代码与插件授权记录。仅针对已审核的应用运行 `node scripts/approve-host.mjs "$REVIEWED_DESKTOP_APP" "$APPROVAL_KEY_FILE" "$PROOF_DIR"`。把输出的 `agh-<CDHash>.sig` 单独附加到本插件版本的 GitHub Release。不得为未核验的任意应用签发。宿主重新签名后要重新审核并附加新文件。插件升级也需要新版本的授权文件。
5. 在干净的 Mac 上测试市场安装、授权、更新和回退。插件校验归档 SHA-256、应用 CDHash、资源签名和版本。原生端用 CryptoKit 校验包含版本和宿主 CDHash 的 Ed25519 签名，再核验实际进程与私有通道。缓存的授权文件无法用于另一版本或未获准的宿主。

Ad-hoc 发行包未经 Apple 公证，系统可能阻止启动。[本地演练](../README.md)仍使用指定宿主的 CDHash。`--release --submit-notarization` 保留 Developer ID 团队校验和公证要求。三种模式互相独立。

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
