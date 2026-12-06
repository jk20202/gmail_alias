// 首次部署初始化: 生成 .env(已存在则不覆盖),打印管理员初始密码。
// 用法: npm run init
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

const root = resolve(import.meta.dirname, '..');
// 与 server/runtime.ts 一致: 进程环境变量 ENV_FILE 优先(测试 / 容器挂载),默认仓库根目录 .env
const envPath = process.env.ENV_FILE ? resolve(process.env.ENV_FILE) : resolve(root, '.env');
if (existsSync(envPath)) {
  console.log(`.env 已存在(${envPath}),未做任何修改。`);
  process.exit(0);
}
mkdirSync(dirname(envPath), { recursive: true });

const b64url = (n) => randomBytes(n).toString('base64url');
const adminPassword = randomBytes(9).toString('base64url');
const content = `# mail-alias v3 服务端配置(本文件已加入 .gitignore,不会进仓库)
# 修改后需要重启服务: systemctl restart mail-alias

# 监听
PORT=7777
HOST=0.0.0.0
# 站点对外地址(不带末尾斜杠)
BASE_URL=http://127.0.0.1:7777

# 安全密钥(已随机生成,请勿外泄;泄露后更换会使所有会话失效)
JWT_SECRET=${b64url(32)}
# 32 字节 base64url,用于加密存库的第三方凭据
ENCRYPT_KEY=${b64url(32)}

# 首次启动时创建的管理员(之后在网页「我的账户」里改密码)
ADMIN_USERNAME=admin
ADMIN_PASSWORD=${adminPassword}

# 收信入口(/api/ingest/email)的 HMAC 密钥;留空 = 关闭收信入口
INGEST_SECRET=${b64url(32)}

# ---- 内置 SMTP(仅入站,给托管域名收信) ----
# SMTP_PORT 留空则不启动。监听 25 需要单元文件里的 CAP_NET_BIND_SERVICE(deploy/mail-alias.service 已配)
SMTP_PORT=25
SMTP_HOST=0.0.0.0
# STARTTLS 证书:两个路径都能读到才宣告 STARTTLS(每次握手现读,续期不用重启)
SMTP_TLS_CERT=/opt/mail-alias/tls/fullchain.pem
SMTP_TLS_KEY=/opt/mail-alias/tls/privkey.pem

# 首次启动时的收信参数种子(之后以管理员后台「系统设置」为准)
# UNIFIED_FORWARD_ADDRESS=alle@example.com
# RECV_DOMAIN=example.com

# 数据目录 / 静态资源目录(相对仓库根目录)
# DATA_DIR=data
# STATIC_DIR=static
`;
writeFileSync(envPath, content, { mode: 0o600 });
console.log(`已生成 ${envPath}`);
console.log('');
console.log('管理员初始账号(请立即登录并修改密码,这串密码只显示这一次):');
console.log(`  用户名: admin`);
console.log(`  密码:   ${adminPassword}`);
console.log('');
console.log('下一步: npm run build && npm start');
