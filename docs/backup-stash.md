# D1 全量备份、答题记录暂存与离线恢复

## 同步写入失败时的答题暂存

浏览器始终把题目状态、设置和待传标记保存在本机 IndexedDB。已登录且有待传记录时，失败后依次等待 30、60、120、240 秒，之后每 300 秒重试。隐藏或离开页面时会尝试立即发送，小于等于 56 KiB 的请求使用 `keepalive`。浏览器冻结或关闭期间计时器可能暂停，重开页面并登录同一账号会继续补传。确认同步成功前请保留原浏览器的站点数据。

通过鉴权和校验的 `POST /api/sync` 在 D1 写入失败时，会把本次题态和设置发送到所有启用的云端备份方式，仍返回 `503`。**只有收到有效的 D1 同步回执，客户端才会清除相应的待传标记。** 断网、请求未送达、鉴权失败或纯拉取没有云端副本。此类暂存不含登录凭据、题目内容或整卷作答草稿。

另一台设备从 D1 拉取进度。若原设备尚未自动补传，管理员可在 D1 恢复后从 KV 搬回，再让新设备同步。HTTP 仅单向备份，本站不会从外部服务器读取数据。

## 全量备份

### 启用和下载

1. 部署时保留已有 `OPS_KV`、`DB` 绑定及 `wrangler.jsonc` 的 `BACKUP_COORDINATOR`、`v3` SQLite Durable Object 迁移和 `7 * * * *` Cron。该迁移只注册新对象类，**无需重跑 D1 迁移**。对象负责持久化任务、临时分片和文件目录。单独迁移 KV 时也要保留对象命名空间，或按下文从清单取回文件。
2. 在 `/admin?tab=backup` 启用可信方式，专门勾选「全量目标」，保存全量设置。原有暂存目标不会自动获准接收全库。新安装默认没有全量目标，间隔为 0，建议优先手动备份。间隔可填 0 至 8760 的整数小时，保留 1 至 30 份，默认 3 份。停用或移除最后一个全量目标会关掉定时。KV 配置可见性有延迟，刚修改后若提示配置变化，请稍后刷新核对目标。
3. 「立即全量备份」将任务入队，离开后台不影响处理。页面显示开始时间、字节数、触发方式、各目标结果及待清理状态。最近一次失败也计入 `lastFullBackupAt`，避免下一小时反复全表读取。手动任务不受间隔限制，和 Cron 共用同一队列。不支持一键覆盖恢复。
4. KV 在后台点「下载 JSON」。HTTP 用单向 HTTPS POST，直接从接收端的私有存储取回 JSON。选两个目标只扫描一次 D1。停用 KV 后仍可下载旧份。保留份数在下次该目标成功发布时生效，KV 先写新分片和清单，再撤下超量旧份，后台分批删除，失败约 5 分钟后重试。仅 HTTP 成功不会清除旧 KV 文件。

**敏感信息**　全库 JSON 未做应用层加密，包含 `users.password_hash`、`password_salt`、科目密钥盐及哈希、激活凭证摘要、账号昵称、学习记录、访客 IP 和反馈。保存哈希和盐以便恢复后仍可使用原密码登录。请限制后台、KV、Durable Object、接收端与下载目录的访问权限，在受控加密存储中保存。不要将 JSON、转换出的 SQL 或密钥上传到仓库、聊天或日志。仅需答题暂存的服务不要勾选为全量目标。

### 运行成本和一致性

- 选择 Cron 是为了在无访问时也能工作，同时避免在普通 API 上查询到期状态。每小时 UTC 第 7 分钟检查，关闭时只读一次 KV 配置。无历史且已开启时下一次检查启动，之后按最近一次尝试的开始时间验算间隔。若项目既有的 D1 读取预算等级达到 2 或 3，定时任务延期，下个小时再检查。手动操作仍会执行。
- 每次大致读取下列 23 张表的总行数，另加前后两次账号及清空代次检查。先看用量，再决定频率。按 `rowid` 续页，单次唤醒最多 20 页，单份任务超过 45 分钟后在下次唤醒中止。Durable Object 还会产生临时读写、存储和唤醒用量，仅选 HTTP 也要暂存，任务完成后清理。超过目标容量、读取或写入配额时检查结果，降低频率或在低峰走运维导出。
- **分批逻辑导出不保证同一事务快照**。账号数量、最大账号 ID、清空代次总和或节点表存在性若在前后不一致，会停止发布。当普通答题、偏好或题库并发更新时，不同页可能对应不同时间。严谨迁移请暂停写入并在低峰导出。题态在版本上界之前读取，导入前还会验证版本。尚未创建 0017 节点表的旧部署导出空节点数组，其他业务表缺失时报错。
- 文件为 `{kind: "full", version: 1, id, at, keep, tables}`，`tables` 按表名存原始列值数组，内嵌 JSON 列仍为文本。账号与学习数据包括 `users`、`user_renames`、`user_progress`、`user_settings`、`quiz_checkpoints`、`question_states`、`user_sync`。内容和后台包括 `admin_banks`、`admin_bank_history`、`admin_config`、`admin_announcements`、`feature_flags`、`feedback`。其余为 `ai_settings`、`ai_quota`、`ai_usage`、`subject_keys`、`subject_key_meta`、`subject_key_legacy`、`subject_limited_keys`、`subject_activations`、`visitor_devices`、`bank_load_metrics`。
- 排除登录会话、密码重置码、短期限流、AI 回答缓存及由 0016 触发器重建的 `admin_bank_catalog`。恢复后需重新登录。静态题库、Worker secrets、KV 配置和暂存、PK 房间、数据库结构及迁移历史均需单独管理。
- 临时块为 120 KiB，给 Durable Object 的 128 KiB 单值限额预留序列化空间。每个 KV 分片最多 7.5 MiB，低于单值 25 MiB。独立清单 `backup_full:{id}:manifest` 含时间、字节数和有序 SHA-256 摘要数组。若需要从 KV 独立取回，按 `backup_full:{id}:0`、`:1` 等顺序取原始字节，对照清单的 Base64 摘要校验每片再拼接，最后解码 UTF-8。不要拼接各片独立解码的文本。缺片或校验失败时后台下载会中断，请稍后重试，切勿导入残缺文件。
- HTTP 的 `keep` 由接收端执行，本站无法验证第三方的清理策略。示例通过时间和 UUID 命名，目录应按项目隔离。只在持久化且完成清理后返回 2xx。接收端要支持流式请求及按 id 幂等处理重投。下方示例在内存中解析，限制 64 MiB，请同时核对反向代理的大小及超时限制。探针成功只表示能接收探针。

### 离线演练与恢复

请在**隔离的空数据库**演练。使用导出版本的仓库和 Node 24，先准备匹配的空库结构（本地迁移仅在全新目录或空库执行）。转换工具只读 JSON 并以 0600 权限创建新 SQL 文件，拒绝覆写现有文件。只生成白名单表的 INSERT，大字段分段经辅助表拼合。不要把 JSON 直接交给 Wrangler。

```sh
umask 077
node scripts/full-backup-to-sql.mjs /private/full.json /private/restore.sql
npx wrangler d1 migrations apply exam-hub-db --local
npx wrangler d1 execute exam-hub-db --local --file=/private/restore.sql
npx wrangler d1 execute exam-hub-db --local --command='PRAGMA foreign_key_check'
```

核对表行数、管理员登录、同步版本和题库目录，并验证外键检查无返回行。SQL 含同等敏感信息，演练后按私有数据管理。若导入中断，丢弃演练库重新创建空库。正式恢复需要独立空库与匹配的迁移，核算索引和辅助表写入，确认目标与容量后使用 `npx wrangler d1 execute <新库名> --remote --file=/private/restore.sql`，验证通过再单独安排切换。不要向正在服务的数据库直接导入。数据量大时按完整语句和表依赖顺序分文件执行。

## 部署和管理

1. **绑定自己的 KV。** 本仓库的 `wrangler.jsonc` 已有 `OPS_KV`。独立部署请使用自己的命名空间，保留同一 Worker 内其他运维键。需要新建时运行下面的命令。

   ```sh
   npx wrangler kv namespace create exam-hub-ops
   ```

   把输出中的 ID 填到目标环境的 `kv_namespaces`，合并已有配置，部署 Worker。无需新建 D1 表。

   ```jsonc
   "kv_namespaces": [
     { "binding": "OPS_KV", "id": "<自己的命名空间 ID>" }
   ]
   ```

2. 打开 `/admin?tab=backup` 的「备份/暂存」。首次绑定时默认启用 Cloudflare KV。未绑定时只保留本地队列，HTTP 配置同样需要 KV。云端最多 6 项，名称唯一，KV 只能有一项。删除所有方式会保存空列表。删除或停用 KV 不会删除积压。
3. 可先用「测试」验证配置。KV 使用独立的临时键写入再删除，HTTP 发送无答题内容的探针并显示状态码。停用后仍可测试。只应配置有权接收学习记录的可信服务器。
4. D1 恢复后点击「手动搬回 D1」。页面每批处理最多 10 条并自动续页，离开页签会在当前批完成后停止。每条按账号、清空代次、题目更新时间和设置基版执行原同步逻辑。成功或已被较新数据覆盖的副本清除。清空进度前的旧代次单独计为作废。写入、删除、校验失败以及尚未解决的设置冲突均保留，可在原设备补传或故障排除后重试。

积压按**同步请求**计数，重试可能产生多份副本。客户端补传成功后仍需手动处理已存副本。同一条题态重复搬回不会覆盖更新的题态。KV 的写入和列表可见性可能有延迟，必要时稍后刷新。暂存未设置自动过期，请定期检查积压和 KV 用量。配置保存在 `backup_config_v1`，副本键为 `backup_stash:{userId}:{at}:{id}`，最近暂存和最近一批搬回分别记在 `backup_last_stash_v1`、`backup_last_replay_v1`。结果元数据尽力写入，失败不影响已保存的副本。

## Altare 或自有 HTTPS 接收端

为每个接收端生成独立的随机密钥。在接收端的密钥管理工具中设置同一值，并在 Worker 项目中交互输入。下面使用 `BACKUP_ALTARE_TOKEN` 作为示例变量名。

```sh
npx wrangler secret put BACKUP_ALTARE_TOKEN
```

在后台添加 HTTP 接收端，填写名称、最终 HTTPS 地址和 **变量名** `BACKUP_ALTARE_TOKEN`。密钥变量只允许 `BACKUP_` 前缀及后续 1 到 120 个字母、数字或下划线，避免把管理员等其他密钥转发出去。不要将密钥写进 URL、后台表单、`wrangler.jsonc`、仓库或日志。URL 不接受用户名、密码、查询参数或片段。

Worker 发送 `POST` 请求，头为 `Content-Type: application/json` 和 `Authorization: Bearer <服务端密钥>`。请求探针和暂存超时为 4 秒，全量文件为 60 秒，不跟随重定向。接收方应验证 Bearer，探针直接返回 2xx，数据落盘后再返回 2xx。其他状态码表示失败，响应体会被忽略。

```json
{ "kind": "probe", "version": 1, "at": 1798329600000 }
```

```json
{
  "kind": "sync", "version": 1,
  "id": "8efbe5ae-a339-4d37-b88c-2d07589b0bbb", "at": 1798329600000,
  "userId": 12, "resetGeneration": 0,
  "changes": [
    { "examId": "demo", "qid": "q1", "result": "correct", "isMistake": false,
      "isMastered": false, "updatedAt": 1798329599000 }
  ],
  "settingsBase": 0,
  "settings": { "lastExamId": "demo", "lastMode": "undone", "lastQid": "q2", "updatedAt": 1798329599500 }
}
```

`at` 与 `updatedAt` 均为 Unix 毫秒。`changes` 可以为空，`settings` 是可选的局部更新，`settingsBase` 也可省略。每次暂存的 `id` 独立，内容可能重复。

### 最小接收端示例

将下例另存为 `receiver.mjs`，以 Node.js 24 运行。让服务器的 HTTPS 反向代理把 `/backup` 转发到本机端口 8080。把 `BACKUP_DIR` 指向持久化的私有目录，限制目录权限、日志与备份保留时间。示例只提供接收功能。

```js
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const token = process.env.BACKUP_ALTARE_TOKEN?.trim();
const dir = process.env.BACKUP_DIR;
if (!token || !dir) throw new Error('请配置接收端密钥和私有目录');
const expected = Buffer.from('Bearer ' + token);
await mkdir(dir, { recursive: true, mode: 0o700 });

createServer(async (req, res) => {
  const end = code => res.writeHead(code).end();
  if (req.method !== 'POST' || req.url !== '/backup') return end(404);
  const auth = Buffer.from(req.headers.authorization ?? '');
  if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return end(401);
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') return end(415);
  let event;
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 64 * 1024 * 1024) return end(413);
      chunks.push(chunk);
    }
    event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { return end(400); }
  if (event?.version !== 1) return end(400);
  if (event.kind === 'probe') return end(204);
  if (event.kind === 'full') {
    const { id, at, keep, tables } = event;
    if (!/^[0-9a-f-]{36}$/.test(id) || !Number.isSafeInteger(at) || String(at).length !== 13 ||
        !Number.isInteger(keep) || keep < 1 || keep > 30 || !Array.isArray(tables?.users) ||
        !Array.isArray(tables?.question_states) || !Array.isArray(tables?.user_sync)) return end(400);
    const tmp = join(dir, randomUUID() + '.partial');
    try {
      // 先发布完整文件，再按时间清理本服务的旧全量文件。重复投递同一 id 不会占用两份。
      await writeFile(tmp, JSON.stringify(event), { mode: 0o600, flag: 'wx', flush: true });
      await rename(tmp, join(dir, 'full-' + at + '-' + id + '.json'));
      const names = (await readdir(dir)).filter(n => /^full-\d{13}-[0-9a-f-]{36}\.json$/.test(n));
      for (const old of names.sort().reverse().slice(keep)) await unlink(join(dir, old));
      return end(201);
    } catch {
      await unlink(tmp).catch(() => {});
      return end(503);
    }
  }
  if (event.kind !== 'sync' || !Number.isSafeInteger(event.userId) || !Array.isArray(event.changes)) return end(400);
  try {
    await writeFile(join(dir, randomUUID() + '.json'), JSON.stringify(event),
      { mode: 0o600, flag: 'wx', flush: true });
    return end(201);
  } catch { return end(503); }
}).listen(8080, '127.0.0.1');
```

## 本地验证

`node scripts/test-backup-stash.mjs` 使用内存 SQLite、模拟 KV 和拦截的 HTTP 请求，覆盖 D1 写入失败、鉴权、探针、分页、重放、Cron、分片校验、保留清理和空库恢复。`node scripts/test-stores.mjs` 覆盖客户端退避和重开补传。两组测试都不需要生产密钥。
