# 星驰 AI 提供商

星驰密钥配置后，AI 优先使用星驰，其余提供商依次为 WorkBuddy、豆包代理和 DeepSeek。未配置星驰密钥时，继续使用原有提供商。

登录用户可使用 AI 辅导。现有每日配额、用户与 IP 限流、讲解缓存继续生效。缓存命中的讲解沿用此前生成的内容。

## 配置密钥

收到 Cu 提供的密钥后，在目标 Worker 的项目目录运行以下命令，并在交互提示中输入密钥。

```bash
wrangler secret put XINGCHI_API_KEY
```

如需在北京服务器配置，将同名变量放在 `/etc/exam-hub/xingchi.env`，文件权限设为 `600`，由服务账户持有。该文件仅供北京服务器上的服务读取，Cloudflare Worker 使用独立的 Secret 绑定。密钥不得写入代码、Git、日志或报告。

`XINGCHI_BASE_URL` 默认是 `https://api.xingchiapi.com/v1`，`XINGCHI_MODEL` 默认是 `gpt-6.1-sol`。

## 离线验证

运行 `npm run test:ai-provider` 可使用模拟上游验证请求格式、流式输出与故障切换。测试无需真实密钥。
