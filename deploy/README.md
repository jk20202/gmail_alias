# mail-alias SaaS —— 部署说明

> 适用分支:`saas`(Node 运行时,云服务器部署)。`cloudflarev2` 分支仍可独立托管在 Cloudflare,两者互不影响。

## 1. 服务器首次初始化(一次性,root 执行)

```bash
# 前置: DNS 已把域名 A 记录指向本机;安全组放行 22 / 80 / 443(7777 可只对内网开放)
git clone -b saas https://github.com/jk20202/gmail_alias.git /tmp/gmail_alias
bash /tmp/gmail_alias/deploy/setup.sh mail.example.com
```

脚本会:装 Node 22 → 建用户 `mailalias` 与目录 `/opt/mail-alias` → 生成 `.env`(随机密钥 + 随机管理员密码)→ 构建并启动 systemd 服务(7777)→ 装 Caddy 做 HTTPS 反代(`https://mail.example.com` → `127.0.0.1:7777`)。

- 管理员账号:`admin`,密码在 `/opt/mail-alias/.env` 的 `ADMIN_PASSWORD`(首次登录后请修改)
- 数据全在 `/opt/mail-alias/data`(SQLite + 原始邮件),**备份这个目录即可**
- 日志:`journalctl -u mail-alias -f`
- 仅 7777 端口能对外开放、没有域名时:`bash deploy/setup.sh`(不传域名),访问 `http://IP:7777`,但是 HTTP 明文,不建议长期这样跑

## 2. 后续更新

- **自动**:配置仓库 Secrets `DEPLOY_HOST` / `DEPLOY_USER` / `DEPLOY_SSH_KEY`(可选 `DEPLOY_PORT` / `DEPLOY_PATH`),之后 push `saas` 分支即触发 `.github/workflows/deploy-saas.yml`
- **手动**:服务器上 `bash /opt/mail-alias/deploy/update.sh`
- 两者都走同一条路:构建到 `dist.new` → `/health` 健康检查 → 失败自动回滚上一个 `dist`

## 3. 收信链路(两条路汇入同一个 `/api/ingest/email`)

```
jkf.kdns.fr 等仍在 Cloudflare 的域名
   CF Email Routing → relay Worker(deploy/relay-worker) --HTTP+HMAC--> 云服务器 /api/ingest/email
客户自有域名(后续)
   服务器自建 SMTP(25 入站) --HTTP+HMAC--> 云服务器 /api/ingest/email
```

### 3.1 部署 relay Worker

```bash
cd deploy/relay-worker
# 1) 把 wrangler.toml 里的 INGEST_URL 改成 https://你的域名/api/ingest/email
# 2) 写入与服务端 .env 相同的 INGEST_SECRET
npx wrangler secret put INGEST_SECRET
# 3) 发布
npx wrangler deploy
```

然后在 Cloudflare 后台:**Email → Email Routing → Routing rules**,把 `alle@jkf.kdns.fr` 及需要的地址(或 Catch-all)设为 **Send to Worker → mail-relay**。
> 切换规则那一刻起,原 v2 Worker 不再收信,请确认 v3 已就绪再切。

### 3.2 服务端对应配置(管理员后台 → 系统设置 → 运营配置,热更新)

| 项 | 值 |
|---|---|
| 统一转发地址 | `alle@jkf.kdns.fr` |
| 收信域名 | `jkf.kdns.fr` |
| 兜底邮箱 ID | 多租户**建议留空**(归属失败的邮件拒收并记入收信诊断,不进任何私人邮箱) |

## 4. 收信入口协议(自建 SMTP 或其他投递方接入时照此实现)

`POST /api/ingest/email`,请求体 = 原始邮件字节(`application/octet-stream`)

| Header | 说明 |
|---|---|
| `X-Ingest-Signature` | `hex(HMAC-SHA256(INGEST_SECRET, 请求体))` |
| `X-Ingest-Timestamp` | Unix 秒,与服务端相差 ≤ 600s |
| `X-Envelope-To` | 信封收件人(别名地址 / 统一转发地址)—— **必填**,不能用邮件头 To 代替 |
| `X-Envelope-From` | 信封发件人,可空(空则取邮件头 From) |

返回 `{"code":0,"data":{"accepted":true}}`;签名错 403、过期 401、超限 413、`INGEST_SECRET` 未配置时 404。

## 5. 常见问题

- **启动报「服务端配置不完整」**:`.env` 缺 `JWT_SECRET` / `ENCRYPT_KEY` / `BASE_URL` / `ADMIN_PASSWORD`,执行 `npm run init` 生成后 `systemctl restart mail-alias`
- **Caddy 签不到证书**:DNS 未指向本机,或 80/443 未放行
- **relay Worker 退信**:看 `wrangler tail`,常见是 `INGEST_SECRET` 两边不一致(403)或服务器 7777 未监听
- **端口冲突**:`.env` 里改 `PORT`,同步改 Caddyfile 的反代端口并 `systemctl reload caddy`
