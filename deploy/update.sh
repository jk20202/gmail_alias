#!/usr/bin/env bash
# ==================================================================
# mail-alias SaaS —— 服务器端更新(在服务器上执行;GitHub Actions 也是调它)
#
# 用法:  bash deploy/update.sh            # 更新到 origin/saas 最新
#        bash deploy/update.sh <commit>   # 更新到指定提交(CI 用,保证部署的就是这次 push)
#
# 策略: 先构建新产物到临时目录 → 健康检查通过才替换 → 失败自动回滚到上一个 dist。
#       .env / data 目录永不动。
# ==================================================================
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/mail-alias}"
APP_USER="${APP_USER:-mailalias}"
SERVICE="mail-alias"
BRANCH="${BRANCH:-saas}"
TARGET="${1:-}"
PORT="${PORT:-7777}"

log()  { printf '\033[1;32m==> %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m[x] %s\033[0m\n' "$*"; exit 1; }
# 以应用用户执行命令,并把 node 所在目录放进 PATH(npm 的子进程靠 PATH 找 node;sudo -u 会重置 PATH)
as_app() {
  local node_dir=""
  command -v node >/dev/null 2>&1 && node_dir="$(dirname "$(command -v node)")"
  if [[ $EUID -eq 0 ]]; then sudo -u "$APP_USER" env PATH="${node_dir:+$node_dir:}$PATH" bash -c "$1"; else bash -c "$1"; fi
}
# 文件归属:只有 root 能 chown;非 root 部署(用户本身=APP_USER)时跳过
own()  { chown -R "$APP_USER:$APP_USER" "$1" 2>/dev/null || true; }

cd "$APP_DIR"
[[ -d .git ]] || die "$APP_DIR 不是 git 仓库,请先用 deploy/setup.sh 初始化"

# data/ 不入库;首次用 update.sh 部署(或手工 checkout)时可能不存在,systemd 的 ReadWritePaths 要求它先存在
mkdir -p "$APP_DIR/data"
if [[ $EUID -eq 0 ]]; then chown -R "$APP_USER:$APP_USER" "$APP_DIR/data" 2>/dev/null || true; chmod 750 "$APP_DIR/data" || true; fi

# sudo -u 会重置 PATH,统一解析出绝对路径
NODE_BIN="$(command -v node || true)"
[[ -n "$NODE_BIN" ]] || die "找不到 node,请确认 Node >= 22 已安装"
NPM_BIN="$(dirname "$NODE_BIN")/npm"
[[ -x "$NPM_BIN" ]] || NPM_BIN="$(command -v npm)"

# git 操作以应用用户执行: 目录归属是 APP_USER,用 root 跑会报 "dubious ownership",
# 且 fetch/reset 之后文件归属天然正确,后面 npm ci 不需要再 chown
git_app() { as_app "cd '$APP_DIR' && git $1"; }
log "拉取代码 origin/$BRANCH"
git_app "config --global --global --add safe.directory '$APP_DIR'" >/dev/null 2>&1 || true
git_app "fetch --depth 50 origin '$BRANCH'"
git_app "checkout -f -B '$BRANCH' 'origin/$BRANCH'" >/dev/null 2>&1
git_app "reset --hard '${TARGET:-origin/$BRANCH}'"
NEW_SHA=$(git_app "rev-parse --short HEAD")
log "目标版本: $NEW_SHA"

log "安装依赖(npm ci,不写 lockfile)+ 构建(输出到 dist.new)"
# npm ci 严格按 package-lock 装、不改 lockfile,适合非 root 运行;失败(如 lockfile 不同步)再退回 npm install
as_app "cd '$APP_DIR' && ('$NPM_BIN' ci --legacy-peer-deps --no-audit --no-fund || '$NPM_BIN' install --legacy-peer-deps --no-audit --no-fund)"
rm -rf dist.new
as_app "cd '$APP_DIR' && '$NODE_BIN' -e \"require('$APP_DIR/node_modules/esbuild').build({absWorkingDir:'$APP_DIR',entryPoints:['server/index.ts'],bundle:true,platform:'node',target:'node22',format:'esm',outfile:'dist.new/server.mjs',external:['node:sqlite'],loader:{'.sql':'text'},logLevel:'warning'})\""
[[ -f dist.new/server.mjs ]] || die "构建失败: dist.new/server.mjs 不存在"

# 备份当前产物用于回滚
rm -rf dist.prev
[[ -d dist ]] && cp -r dist dist.prev
rm -rf dist && mv dist.new dist
own dist

log "重启服务"
# 同步 systemd unit(仓库 deploy/mail-alias.service 为准;与 setup.sh 一样把 /usr/bin/node 换成实际路径;
# 内容有变化才覆盖 + daemon-reload,需要 root/sudo;无权限时只提示,不中断部署)
UNIT_SRC="$APP_DIR/deploy/mail-alias.service"
UNIT_DST="/etc/systemd/system/$SERVICE.service"
UNIT_TMP="$(mktemp)"
if [[ -f "$UNIT_SRC" && -f "$UNIT_DST" ]]; then
  NODE_PATH_FOR_UNIT="$(command -v node || echo /usr/bin/node)"
  sed "s#/usr/bin/node#$NODE_PATH_FOR_UNIT#" "$UNIT_SRC" > "$UNIT_TMP"
  if ! cmp -s "$UNIT_TMP" "$UNIT_DST"; then
    if cp "$UNIT_TMP" "$UNIT_DST" 2>/dev/null || sudo cp "$UNIT_TMP" "$UNIT_DST"; then
      systemctl daemon-reload 2>/dev/null || sudo systemctl daemon-reload
      log "systemd unit 已更新并 daemon-reload"
    else
      echo "!! systemd unit 有变化但无权写入 $UNIT_DST,请手动同步(否则新增的 Capability 不生效)"
    fi
  fi
fi
rm -f "$UNIT_TMP"
# 新版本新增的环境变量(如 SMTP_*):init-env 只补缺、不覆盖已有值
as_app "cd '$APP_DIR' && '$NODE_BIN' scripts/init-env.mjs" || true
restart_svc() { systemctl restart "$SERVICE" 2>/dev/null || sudo systemctl restart "$SERVICE"; }
restart_svc || die "无法重启 $SERVICE(需要 root 或 sudo 权限)"

# 健康检查: 最多等 20s
ok=0
for i in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/tmp/mail-alias-health.json 2>/dev/null; then ok=1; break; fi
  sleep 1
done
if [[ $ok -ne 1 ]]; then
  echo "!! 新版本健康检查失败,回滚到上一个版本"
  journalctl -u "$SERVICE" -n 40 --no-pager || true
  if [[ -d dist.prev ]]; then
    rm -rf dist && mv dist.prev dist
    own dist
    restart_svc || true
    echo "!! 已回滚,服务恢复旧版本。请查看上方日志修复后重试。"
  fi
  exit 1
fi
rm -rf dist.prev
log "部署成功 $NEW_SHA → $(cat /tmp/mail-alias-health.json 2>/dev/null | head -c 200)"
