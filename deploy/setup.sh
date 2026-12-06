#!/usr/bin/env bash
# ==================================================================
# mail-alias SaaS —— 云服务器一次性初始化(在服务器上以 root 执行)
#
# 用法:  bash deploy/setup.sh [域名]
#   例:  bash deploy/setup.sh mail.example.com
#
# 做的事:
#   1. 安装 Node 22(NodeSource)—— node:sqlite 需要 Node >= 22.5
#   2. 创建系统用户 mailalias 与目录 /opt/mail-alias
#   3. 生成 .env(随机密钥 + 随机管理员密码),BASE_URL 按传入域名
#   4. 安装 systemd 服务并启动(监听 7777)
#   5. 可选: 安装 Caddy,用传入域名做 HTTPS 反代到 7777(需 80/443 已放行)
#
# 不会做: 改代码、动防火墙、迁移 v2 数据(见 deploy/README.md)
# ==================================================================
set -euo pipefail

DOMAIN="${1:-}"
APP_DIR="/opt/mail-alias"
APP_USER="mailalias"
SERVICE="mail-alias"
REPO="${REPO:-https://github.com/jk20202/gmail_alias.git}"
BRANCH="${BRANCH:-saas}"
PORT="${PORT:-7777}"

log()  { printf '\033[1;32m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m[x] %s\033[0m\n' "$*"; exit 1; }

[[ $EUID -eq 0 ]] || die "请用 root 执行: sudo bash deploy/setup.sh"

# ---------- 1. Node 22 ----------
if command -v node >/dev/null 2>&1 && [[ "$(node -v | cut -c2- | cut -d. -f1)" -ge 22 ]]; then
  log "Node 已存在: $(node -v)"
else
  log "安装 Node.js 22"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y ca-certificates curl gnupg git rsync
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
  elif command -v dnf >/dev/null 2>&1; then
    dnf module -y install nodejs:22 || dnf install -y nodejs
    dnf install -y git rsync
  elif command -v yum >/dev/null 2>&1; then
    curl -fsSL https://rpm.nodesource.com/setup_22.x | bash -
    yum install -y nodejs git rsync
  else
    die "未识别的包管理器,请手动安装 Node.js >= 22"
  fi
fi
node -v | grep -qE '^v2[2-9]|^v[3-9][0-9]' || die "需要 Node >= 22(node:sqlite),当前 $(node -v)"
NPMBIN="$(dirname "$(command -v node)")/npm"
log "node $(node -v) / npm $("$NPMBIN" -v)"

# ---------- 2. 用户与目录 ----------
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  log "创建系统用户 $APP_USER"
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$APP_USER"
fi
mkdir -p "$APP_DIR/data"
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
chmod 750 "$APP_DIR" "$APP_DIR/data"

# ---------- 3. 拉代码并构建 ----------
log "克隆 $REPO@$BRANCH → $APP_DIR"
as_app() { sudo -u "$APP_USER" env PATH="$(dirname "$(command -v node)"):$PATH" bash -c "$1"; }
if [[ -d "$APP_DIR/.git" ]]; then
  as_app "git -C '$APP_DIR' fetch --depth 50 origin '$BRANCH' && git -C '$APP_DIR' checkout -f -B '$BRANCH' 'origin/$BRANCH' && git -C '$APP_DIR' reset --hard 'origin/$BRANCH'"
else
  git clone --depth 50 --branch "$BRANCH" "$REPO" "$APP_DIR"
  chown -R "$APP_USER:$APP_USER" "$APP_DIR"
fi

log "安装依赖并构建(esbuild 打包成单文件 dist/server.mjs)"
sudo -u "$APP_USER" env PATH="$(dirname "$(command -v node)"):$PATH" bash -c "cd '$APP_DIR' && '$NPMBIN' install --legacy-peer-deps --no-audit --no-fund && '$NPMBIN' run build"

# ---------- 4. .env ----------
if [[ -f "$APP_DIR/.env" ]]; then
  log ".env 已存在,保留(不覆盖)"
else
  log "生成 .env(随机密钥)"
  sudo -u "$APP_USER" bash -c "cd '$APP_DIR' && '$NPMBIN' run init" | tee /tmp/mail-alias-init.log
  ADMIN_PW=$(grep -oE '密码: +\S+' /tmp/mail-alias-init.log | awk '{print $2}' || true)
  rm -f /tmp/mail-alias-init.log
  if [[ -n "$DOMAIN" ]]; then
    sed -i "s#^BASE_URL=.*#BASE_URL=https://$DOMAIN#" "$APP_DIR/.env"
  else
    warn "未传域名,BASE_URL 保持 http://127.0.0.1:$PORT(外发邮件里的链接会不可用)。之后可手改 .env 再 systemctl restart $SERVICE"
  fi
  chown "$APP_USER:$APP_USER" "$APP_DIR/.env"; chmod 600 "$APP_DIR/.env"
  # UNIFIED_FORWARD_ADDRESS / RECV_DOMAIN 种子:若提供了域名则默认用同一域名收信,管理员后台随时可改
  if [[ -n "$DOMAIN" ]]; then
    printf '\n# 首次启动的收信种子(之后以管理员后台「系统设置 → 运营配置」为准)\nUNIFIED_FORWARD_ADDRESS=alle@%s\nRECV_DOMAIN=%s\n' "$DOMAIN" "$DOMAIN" >> "$APP_DIR/.env"
  fi
fi

# ---------- 5. systemd ----------
log "安装 systemd 服务"
sed "s#/usr/bin/node#$(command -v node)#" "$APP_DIR/deploy/mail-alias.service" > /etc/systemd/system/$SERVICE.service
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null 2>&1 || true
systemctl restart "$SERVICE"
sleep 2
systemctl is-active --quiet "$SERVICE" || { journalctl -u "$SERVICE" -n 40 --no-pager; die "服务未起来,见上方日志"; }
log "服务已启动: http://127.0.0.1:$PORT  (日志: journalctl -u $SERVICE -f)"

# ---------- 6. Caddy(可选) ----------
if [[ -n "$DOMAIN" ]]; then
  log "安装 Caddy 并配置 HTTPS 反代 $DOMAIN → 127.0.0.1:$PORT"
  if ! command -v caddy >/dev/null 2>&1; then
    if command -v apt-get >/dev/null 2>&1; then
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
      curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | tee /etc/apt/sources.list.d/caddy-stable.list
      apt-get update -y && apt-get install -y caddy
    elif command -v dnf >/dev/null 2>&1; then
      dnf install -y 'dnf-command-copr' && dnf copr enable -y @caddy/caddy && dnf install -y caddy
    else
      warn "请手动安装 Caddy: https://caddyserver.com/docs/install"; fi
  fi
  if command -v caddy >/dev/null 2>&1; then
    cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	encode zstd gzip
	reverse_proxy 127.0.0.1:$PORT {
		# 收信入口上传原始邮件,放宽请求体(Caddy 默认不限,这里显式写出来便于调整)
		transport http { read_timeout 120s }
	}
	request_body {
		max_size 32MB
	}
	log {
		output journal
		format json
	}
}
EOF
    systemctl enable --now caddy >/dev/null 2>&1 || true
    systemctl reload caddy || systemctl restart caddy
    log "Caddy 已配置: https://$DOMAIN (首次签证书需 80/443 已放行且 DNS 已指向本机)"
  fi
else
  warn "未传域名,跳过 Caddy。仅 7777 端口为 HTTP 明文,建议至少用 Nginx/Caddy 套一层 HTTPS。"
fi

cat <<EOF

================ 部署完成 ================
服务目录 : $APP_DIR
数据目录 : $APP_DIR/data  (SQLite + 原始邮件,备份这里就够了)
配置文件 : $APP_DIR/.env
服务     : systemctl status $SERVICE  |  journalctl -u $SERVICE -f
更新代码 : bash $APP_DIR/deploy/update.sh
管理员   : 用户名 admin,密码见 .env 的 ADMIN_PASSWORD(首次登录后请修改)
收信     : 把 deploy/relay-worker 部署到 Cloudflare,并把 Email Routing 指向它(见 deploy/README.md)
EOF
