# 题库清单签名

## 保护范围

App 根据 `GET /api/banks-manifest` 更新题库。题库的 SHA-256 和字节数能发现传输出错，但中间人如果能同时替换未签名的清单和题库，就能把恶意正文的摘要也填入清单。启用验签后，App 只接受由预置公钥验证通过的远端清单，再按其中的全长 SHA-256、字节数、题目数和题库 ID 检查正文。

签名覆盖 `schema`、`generatedAt`、`catalogVersion` 及每个题库的分发信息。`generatedAt` 签入后，旧清单的时间戳无法被改成新时间再通过校验。客户端当前没有持久化的时间戳下限或过期窗口，原封不动重放仍受信任的旧签名清单依然可能通过。这一功能也不处理 Worker、签名私钥、App 安装包或本地存储被攻陷的情况。

## 签名格式

- 待签名字节为 UTF-8 编码的域分隔前缀 `exam-hub:banks-manifest:v1\n`（末尾是一个 LF）和紧接的紧凑 JSON。
- JSON 顶层按 `schema`、`generatedAt`、`catalogVersion`、`banks` 排列。`banks` 在签名载荷中是按 `id` 字符串升序排列的数组，HTTP 响应中的 `banks` 仍是按 ID 索引的对象。
- 条目字段固定为 `id`、`file`、`source`、`sha256`、`bytes`、`questionCount`、`version`。省略的 `source` 视为 `static`，`sha256` 转为小写。
- `signature` 不参与签名，包含 `alg: 'Ed25519'`、`keyId` 和 `value`。`value` 是 64 字节签名的无填充 base64url。`keyId` 是 32 字节原始公钥的 SHA-256 摘要编码成无填充 base64url 后的前 16 个字符。
- ETag 随清单条目和签名密钥 ID 变化。同密钥、同内容时仍可返回 304，App 会重新校验复用的清单文本。

## 生成、配置与首次上线

1. 在可信终端运行 `npm run manifest:keygen`。脚本只向 stdout 输出，不写文件。私钥只显示一次，格式为无填充 base64url 编码的 PKCS8 DER。请关闭终端记录，勿截图、外传或把私钥交给 CI 日志。
2. 在目标 Worker 对应的环境运行 `npx wrangler secret put MANIFEST_SIGNING_KEY`，按提示粘贴私钥。不要把私钥放进 `wrangler.jsonc`、命令行参数或 Git。若需回滚或灾难恢复，把私钥备份到受控的密钥管理系统。
3. 部署已接入签名的 Worker，确认 `/api/banks-manifest` 返回 `signature`，且签名能用生成的公钥验证。签名 secret 缺省时 Worker 返回未签名清单。secret 已配置但无法导入或签名时，接口返回 503，客户端保留本地题库。
4. 将脚本输出的公钥条目粘贴到 `src/client/lib/manifest-keys.ts` 中的 `MANIFEST_PUBLIC_KEYS`，再构建并发布 App。空表是兼容模式，会接受未签名的远端清单。公钥表非空后，远端清单必须通过验签。若先发布启用验签的 App，它会拒绝尚未签名的远端清单，已有下载和随包题库仍可使用。

本地联调可在仓库根目录的 `.dev.vars` 配置 `MANIFEST_SIGNING_KEY=<临时测试私钥>`，再启动本地 Worker。`.dev.vars` 及其环境变体已由 `.gitignore` 排除，仅使用临时测试密钥。

## 轮换、丢失与泄露

- **计划轮换**。生成新密钥，先发布同时预置新旧公钥的 App。待客户端有机会升级后，在 Worker 更换 secret，确认 ETag、`keyId` 和签名均已切换。下个 App 版本移除旧公钥。服务端换钥后，只认识旧钥的 App 会拒绝更新并保留旧题库，升级到包含新公钥的 App 后可继续更新。
- **私钥丢失**。若 Worker 仍能签名，就保持现状并按轮换流程迁移。如果已无法签名，生成新密钥并更新 Worker 与 App 公钥表。只信任旧公钥的 App 在升级前无法验证新清单，仍可使用本地题库。
- **私钥泄露**。尽快更换 Worker secret，发布移除泄露公钥并固定新公钥的 App，通知用户升级并排查泄露范围。旧 App 内预置的泄露公钥无法通过远端清单撤销。客户端升级前已接受的可疑下载不会因验签失败自动删除，应评估并通过可信 App 更新或引导清理恢复。

## 客户端失败与随包兼容

- 配置公钥后，App 在远端清单结构通过校验之后、下载或改动本地记录之前验签。签名缺失、格式无效或密钥不受信任都会拒绝本轮更新并清除公开清单的内存 ETag 缓存。已有题库和 `local-manifest.json` 保持原样。设置页提示「题库清单签名校验失败，已保留本地题库」，与网络检查失败区分。
- 构建脚本生成的随包清单可不签名，随包内容由 App 安装包的完整性保护。随包清单若带签名且 App 已配置公钥，验签失败时忽略该清单的选版信息。随包题库正文仍可作为安装包自带资源离线读取。
- App 优先使用 WebCrypto 的 Ed25519 验签。若运行环境在 Ed25519 调用时抛错，则回退到无外部依赖的 TypeScript BigInt 实现，仍用 WebCrypto 计算 SHA-512。两条路径都拒绝非规范标量、点编码及小阶公钥或签名点。缺少所需的哈希能力时，已启用验签的 App 会拒绝该清单。
