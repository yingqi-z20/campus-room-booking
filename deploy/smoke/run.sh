#!/usr/bin/env bash
# 本机演练：在临时目录 deploy/out/smoke 里按部署方式起一整套服务（Caddy 自签证书、
# 模拟身份源、假邮件服务器），灌入演示数据，跑 smoke.mjs，再报告各容器的内存。
#
#   deploy/smoke/run.sh          # 相当于 up、test、stats
#   deploy/smoke/run.sh up       # 生成 .env，启动并等待就绪，空库时灌入演示数据
#   deploy/smoke/run.sh test     # 跑 smoke.mjs（其余参数原样传给它，如 --checkin-wait 20）
#   deploy/smoke/run.sh stats    # 各容器的当前内存、峰值内存、是否因内存不足被杀
#   deploy/smoke/run.sh down     # 停止并删除容器和数据卷
#
# 环境变量：
#   ROOMS_IMAGE      应用镜像，默认 rooms:local（本机架构，docker build -t rooms:local .）
#   POSTGRES_IMAGE   默认 public.ecr.aws/docker/library/postgres:18
#   CADDY_IMAGE      默认 public.ecr.aws/docker/library/caddy:2
#   SMOKE_LIMITS     test（默认，脚本内置的小内存配置）或 default（compose.yaml 的默认值）
#   DOCKER_CONTEXT   用别的 Docker 上下文时设置，如 colima
#
# 占用本机端口 18300（api）、18301（模拟身份源）、18325（假邮件服务器）、18380 和 18443（Caddy）。
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
deploy="$(dirname "$here")"
dir="$deploy/out/smoke"
project=rooms-smoke
base=https://localhost:18443/rooms

compose() {
  docker compose -p "$project" --project-directory "$dir" \
    -f "$dir/compose.yaml" -f "$dir/smoke/compose.yaml" \
    --profile edge --profile dev-idp "$@"
}

write_env() {
  local secret
  secret="$(openssl rand -hex 24)"
  (
    umask 077
    cat >"$dir/.env" <<EOF
# 本机演练用，由 deploy/smoke/run.sh 生成
COMPOSE_PROJECT_NAME=$project
COMPOSE_FILE=compose.yaml:smoke/compose.yaml
COMPOSE_PROFILES=edge,dev-idp
ROOMS_IMAGE=${ROOMS_IMAGE:-rooms:local}
POSTGRES_IMAGE=${POSTGRES_IMAGE:-public.ecr.aws/docker/library/postgres:18}
CADDY_IMAGE=${CADDY_IMAGE:-public.ecr.aws/docker/library/caddy:2}
POSTGRES_PASSWORD=$(openssl rand -hex 24)

APP_BASE_URL=$base
API_PUBLISH=127.0.0.1:18300
IDP_PUBLISH=127.0.0.1:18301
MAIL_SINK_PUBLISH=127.0.0.1:18325
SITE_ADDRESS=localhost
HTTP_PUBLISH=127.0.0.1:18380
HTTPS_PUBLISH=127.0.0.1:18443
TRUST_PROXY=loopback,uniquelocal
SITE_NOINDEX=true

AUTH_SSO_MODE=oidc
SSO_ISSUER_URL=https://localhost:18443/rooms-idp
SSO_INTERNAL_ISSUER_URL=http://dev-idp:3001/rooms-idp
SSO_CLIENT_ID=rooms-smoke
SSO_CLIENT_SECRET=$secret
SSO_CLAIM_DEPARTMENT=department
SSO_LABEL_ZH=模拟统一身份认证
SSO_LABEL_EN=Test SSO
DEV_IDP_ISSUER=https://localhost:18443/rooms-idp
DEV_IDP_CLIENT_ID=rooms-smoke
DEV_IDP_CLIENT_SECRET=$secret
DEV_IDP_REDIRECT_URIS=$base/api/v1/auth/sso/callback
DEV_IDP_PASSPHRASE=$(openssl rand -hex 12)
DEV_IDP_EMAIL_DOMAIN=example.edu

MAIL_ENABLED=true
SMTP_HOST=mail-sink
SMTP_PORT=2525
SMTP_SECURE=false
SMTP_REQUIRE_TLS=false
SMTP_FROM='校园资源预约系统 <rooms@example.edu>'
EOF
    if [ "${SMOKE_LIMITS:-test}" = test ]; then
      cat >>"$dir/.env" <<'EOF'

# 本机小内存演练的限制
DB_MEMORY=256m
DB_SHARED_BUFFERS=64MB
DB_EFFECTIVE_CACHE_SIZE=192MB
DB_WORK_MEM=4MB
DB_MAINTENANCE_WORK_MEM=32MB
DB_MAX_CONNECTIONS=30
DATABASE_POOL_MAX=5
API_MEMORY=320m
API_HEAP_MB=160
WORKER_MEMORY=256m
WORKER_HEAP_MB=96
MIGRATE_MEMORY=384m
IDP_MEMORY=96m
EOF
    fi
  )
}

up() {
  mkdir -p "$dir/smoke"
  cp "$deploy/compose.yaml" "$deploy/Caddyfile" "$deploy/backup.sh" "$deploy/restore.sh" "$dir/"
  cp "$here/compose.yaml" "$here/Caddyfile" "$here/smtp-sink.mjs" "$dir/smoke/"
  [ -f "$dir/.env" ] || write_env
  compose up -d
  echo "等待 $base/readyz …"
  local i
  for i in $(seq 1 90); do
    if curl -skf -o /dev/null "$base/readyz"; then break; fi
    if [ "$i" = 90 ]; then
      compose ps -a
      echo "三分钟内没有就绪" >&2
      exit 1
    fi
    sleep 2
  done
  compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt >"$dir/caddy-root.crt"
  local rooms
  rooms="$(compose exec -T db psql -U rooms -d rooms -tAc 'select count(*) from rooms')"
  if [ "$rooms" = 0 ]; then
    echo "灌入演示数据 …"
    # 顺带记下一次性命令在内存限制下的峰值。
    compose run --rm --no-deps migrate sh -c \
      'node src/cli.ts seed:demo && echo "seed:demo memory.peak $(( $(cat /sys/fs/cgroup/memory.peak) / 1048576 )) MiB"'
  fi
  compose ps
}

smoke_test() {
  local passphrase
  passphrase="$(sed -n 's/^DEV_IDP_PASSPHRASE=//p' "$dir/.env")"
  DEV_IDP_PASSPHRASE="$passphrase" NODE_EXTRA_CA_CERTS="$dir/caddy-root.crt" \
    node "$here/smoke.mjs" --base "$base" --mail-sink http://127.0.0.1:18325 "$@"
}

stats() {
  local id name mem cur peak oom
  printf '%-28s %12s %12s %10s %s\n' 容器 当前 峰值 限制 内存不足被杀
  for id in $(compose ps -aq); do
    name="$(docker inspect -f '{{.Name}}' "$id" | sed 's#^/##')"
    oom="$(docker inspect -f '{{.State.OOMKilled}}' "$id")"
    mem="$(docker inspect -f '{{.HostConfig.Memory}}' "$id")"
    if [ "$(docker inspect -f '{{.State.Running}}' "$id")" = true ]; then
      peak="$(docker exec "$id" cat /sys/fs/cgroup/memory.peak 2>/dev/null || echo 0)"
      cur="$(docker exec "$id" cat /sys/fs/cgroup/memory.current 2>/dev/null || echo 0)"
      printf '%-28s %9d MiB %9d MiB %6d MiB %s\n' "$name" $((cur / 1048576)) $((peak / 1048576)) \
        $((mem / 1048576)) "$oom"
    else
      printf '%-28s %12s %12s %6d MiB %s（已退出，退出码 %s）\n' "$name" - - $((mem / 1048576)) "$oom" \
        "$(docker inspect -f '{{.State.ExitCode}}' "$id")"
    fi
  done
}

case "${1:-all}" in
  up) up ;;
  test) shift; smoke_test "$@" ;;
  stats) stats ;;
  down) compose down -v --remove-orphans ;;
  all) up; smoke_test; stats ;;
  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
