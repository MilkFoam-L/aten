#!/usr/bin/env bash
# 一键部署/更新到服务器（只动 /opt/aten 与 nginx 的 aten 站点文件）。云端构建：
#   本机只 git push，服务器从 GitHub 拉取该分支并在服务器上 npm ci && npm run build，本机不跑构建、不用 Docker。
#   SSH_HOST=root@1.2.3.4 DOMAIN=aten.example.com [BRANCH=main] deploy/deploy.sh
# 首次部署前在服务器 /opt/aten/.env 填好密钥（参考 .env.example）。.env 与运行数据（数据库、行情、日志）都被 .gitignore 忽略，
# 服务器上 git reset --hard 不会动它们。
set -euo pipefail
cd "$(dirname "$0")/.."
: "${SSH_HOST:?需要 SSH_HOST}" "${DOMAIN:?需要 DOMAIN}"
APP=/opt/aten
BRANCH=${BRANCH:-main}
REPO=https://github.com/MilkFoam-L/aten.git

test -z "$(git status --porcelain --untracked-files=no)" || { echo '工作区有未提交改动，先提交再部署'; exit 1; }
git push origin "HEAD:$BRANCH"
ssh "$SSH_HOST" "set -e; cd $APP
  test -d .git || { git init -q; git remote add origin $REPO; }
  git fetch -q --depth 1 origin $BRANCH && git reset -q --hard FETCH_HEAD
  echo \"部署版本 \$(git log --oneline -1)\"
  (cd web && npm ci --no-audit --no-fund && npm run build)
  test -f .env || { echo '缺少 $APP/.env，先按 .env.example 创建'; exit 1; }
  # 站点门禁账号 = .env 里的 Freqtrade API 账号（htpasswd 只存 apr1 哈希，密码经 stdin 不进进程参数）
  u=\$(grep -E '^FREQTRADE__API_SERVER__USERNAME=' .env | cut -d= -f2-)
  p=\$(grep -E '^FREQTRADE__API_SERVER__PASSWORD=' .env | cut -d= -f2-)
  test -n \"\$u\" -a -n \"\$p\" || { echo '.env 缺少 FREQTRADE__API_SERVER__USERNAME/PASSWORD'; exit 1; }
  printf '%s:%s\\n' \"\$u\" \"\$(printf '%s' \"\$p\" | openssl passwd -apr1 -stdin)\" > /etc/nginx/.htpasswd-aten
  chmod 644 /etc/nginx/.htpasswd-aten
  sed 's/aten.example.com/$DOMAIN/g' deploy/nginx/aten.conf > /etc/nginx/conf.d/aten.conf
  nginx -t && systemctl reload nginx
  docker compose -p aten -f deploy/docker-compose.prod.yml up -d --remove-orphans
  docker compose -p aten -f deploy/docker-compose.prod.yml ps"
