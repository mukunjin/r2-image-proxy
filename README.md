# r2-image-proxy

基于 Cloudflare Workers 的 R2 图片代理，为个人图床提供防刷保护。

## 架构

请求 `https://img.mukunjin.com/<路径>` 的完整链路：

1. Host 校验：仅响应 `img.mukunjin.com`
2. Referer 白名单：仅放行 `mukunjin.com` 及子域引用，或空 Referer
3. KV 文件清单：路径不在清单内直接 404，不触达 R2
4. R2 读取：清单内文件才从 R2 取出
5. CDN 缓存：响应带一年 immutable 缓存头，重复请求不回源

## 防刷原理

R2 按操作次数计费（Class B：读操作）。攻击者用随机路径刷请求时，每个请求都会触发一次 `R2.get()`，快速耗尽免费额度。

本项目的核心防线：在访问 R2 之前先查 KV 文件清单（全球分布式键值存储，读取免费额度巨大）。路径不在清单内立即 404，攻击请求只消耗一次廉价的 KV 读取，永远触达不到 R2。

辅助防线：CDN 长期缓存（`max-age=31536000, immutable`），同一文件只有首次回源 R2，重复请求命中缓存，不产生 R2 操作。

## 配置与安全边界

本项目把配置分为两类：

- 部署绑定：`wrangler.toml` 中的 R2 桶名、KV namespace ID、Worker 域名和 Cron。这些不是访问密钥，必须保留，否则 Worker 无法绑定现有资源。
- 私密配置：`REFRESH_TOKEN`。本项目统一使用 Cloudflare Secret，不需要 `.env` 文件。真实 `.env`、`.dev.vars` 和 `node_modules` 仍被 `.gitignore` 忽略，防止以后误提交。

## 部署

前置条件：Cloudflare 账号、R2 桶，以及已经托管在 Cloudflare 的域名。

### 1. 安装依赖并登录

```powershell
npm install
npx wrangler login
```

### 2. 创建 KV 文件清单

如果还没有 KV namespace，执行：

```powershell
npx wrangler kv namespace create FILE_INDEX
```

把命令输出的 ID 填入 `wrangler.toml` 的 `id` 字段，并填写实际的 R2 桶名。

如果已经有正在使用的 KV namespace，请继续使用原来的 ID，不要重新创建。

### 3. 设置刷新密钥

执行以下命令：

```powershell
npx wrangler secret put REFRESH_TOKEN
```

按提示输入一段随机生成的密钥。输入时终端不会显示字符，这是正常现象。

`REFRESH_TOKEN` 会作为 Cloudflare Secret 加密保存。不要将它写入源码、`wrangler.toml`、README、脚本或 GitHub。

### 4. 部署

```powershell
npx wrangler deploy
```

部署完成后，验证一张已经存在的图片：

```powershell
curl.exe -I https://img.mukunjin.com/<已有图片路径>
```

如果返回 `200 OK`，说明图片代理工作正常。

注意：如果 `img.mukunjin.com` 之前绑定了 R2 Custom Domain，需先在控制台解除，否则路由冲突。

## 使用

图片 URL 与 R2 桶内 key 一致：

```
https://img.mukunjin.com/<R2 内的文件路径>
```

新上传图片后需刷新清单才能访问（否则最长等 6 小时自动重建）：

```powershell
curl.exe -i -X POST "https://img.mukunjin.com/__refresh" -H "x-refresh-token: <你的 REFRESH_TOKEN>"
```

如果返回 Cloudflare 的 `Just a moment...` 页面，说明 Cloudflare Managed Challenge 拦截了 `curl`，不是 token 加密问题。需要在 Cloudflare 的 Security Events 中检查 `/__refresh`，或为自己的 IP 创建仅针对该 POST 路径的 Skip 规则。

## 清单维护

- 每 6 小时 Cron 自动全量重建（`R2.list()` 扫描后写入 KV）
- 手动刷新：`POST /__refresh`，需携带 `x-refresh-token` 请求头

## 配置项

| 配置 | 说明 |
|------|------|
| `IMAGES` | R2 桶绑定 |
| `FILE_INDEX` | KV 命名空间（文件清单） |
| `REFRESH_TOKEN` | `/__refresh` 接口的访问密钥 |
| `ALLOWED_REFERERS` | 允许引用图片的域名白名单（在 `src/index.js` 中修改） |

## REFRESH_TOKEN 管理

Cloudflare 的 secret 是加密存储的，无法读取原始值。如果忘了 token：

```powershell
npx wrangler secret put REFRESH_TOKEN
```

输入新值即可覆盖旧值。覆盖后旧 token 立即失效；通常不需要重新部署 Worker。

## 开源与备份

项目代码可以上传到 GitHub，公开或私有均可。请确保 `.gitignore` 忽略了 `.env`、`.dev.vars` 和 `node_modules`，并且不要提交任何真实 token 或 Cloudflare API Token。

建议使用 Git 保存源码，Cloudflare Secret 保存密钥，R2 保存图片，三者分别管理。
