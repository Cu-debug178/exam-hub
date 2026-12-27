# 答题记录暂存与恢复

## 故障时会发生什么

浏览器始终把题目状态、设置和待传标记保存在本机 IndexedDB。已登录且有待传记录时，失败后依次等待 30、60、120、240 秒，之后每 300 秒重试。隐藏或离开页面时会尝试立即发送，小于等于 56 KiB 的请求使用 `keepalive`。浏览器冻结或关闭期间计时器可能暂停，重开页面并登录同一账号会继续补传。确认同步成功前请保留原浏览器的站点数据。

通过鉴权和校验的 `POST /api/sync` 在 D1 写入失败时，会把本次题态和设置发送到所有启用的云端备份方式，仍返回 `503`。**只有收到有效的 D1 同步回执，客户端才会清除相应的待传标记。** 断网、请求未送达、鉴权失败或纯拉取没有云端副本。备份不含登录凭据、题目内容或整卷作答草稿。

另一台设备从 D1 拉取进度。若原设备尚未自动补传，管理员可在 D1 恢复后从 KV 搬回，再让新设备同步。HTTP 仅单向备份，本站不会从外部服务器读取数据。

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

Worker 发送 `POST` 请求，头为 `Content-Type: application/json` 和 `Authorization: Bearer <服务端密钥>`。请求超时为 4 秒，不跟随重定向。接收方应验证 Bearer，探针直接返回 2xx，数据落盘后再返回 2xx。其他状态码表示失败，响应体会被忽略。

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
import { mkdir, writeFile } from 'node:fs/promises';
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
      if (bytes > 4 * 1024 * 1024) return end(413);
      chunks.push(chunk);
    }
    event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch { return end(400); }
  if (event?.version !== 1) return end(400);
  if (event.kind === 'probe') return end(204);
  if (event.kind !== 'sync' || !Number.isSafeInteger(event.userId) || !Array.isArray(event.changes)) return end(400);
  try {
    await writeFile(join(dir, randomUUID() + '.json'), JSON.stringify(event),
      { mode: 0o600, flag: 'wx', flush: true });
    return end(201);
  } catch { return end(503); }
}).listen(8080, '127.0.0.1');
```

## 本地验证

`node scripts/test-backup-stash.mjs` 使用内存 SQLite、模拟 KV 和拦截的 HTTP 请求，覆盖 D1 写入失败、鉴权、探针、分页和重放。`node scripts/test-stores.mjs` 覆盖客户端退避和重开补传。两组测试都不需要生产密钥。
