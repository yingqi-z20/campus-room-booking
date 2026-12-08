#!/usr/bin/env bash
# 校园资源预约系统 · 备份
#
#   ./backup.sh [目标目录]        默认 ./backups；只保留最近 KEEP 份（默认 14）
#
# 放在部署目录（compose.yaml 和 .env 所在的目录）里运行，不用停服务。每份备份是一个以时间命名的目录：
#
#   db.dump          数据库，pg_dump 自定义格式（restore.sh 用 pg_restore 恢复）
#   uploads.tar.gz   上传的资源照片、评价配图和预约附件
#   counts.txt       备份里每张表的行数（从 db.dump 本身数出来，恢复演练时核对）
#   SHA256SUMS       以上文件的校验和
#
# 每天定时备份，并把备份目录同步到另一台机器，例如 crontab：
#   15 3 * * *  cd /srv/rooms && ./backup.sh >> backups/backup.log 2>&1
#
# 环境变量：KEEP（保留份数）；DOCKER（docker 命令，需要 sudo 时设为 "sudo docker"）。
set -euo pipefail
umask 077

cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}
KEEP=${KEEP:-14}
target=${1:-backups}

dc() { $DOCKER compose "$@"; }
now() { date '+%Y-%m-%dT%H:%M:%S%z'; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

name="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$target"
work="$target/.$name.partial"
mkdir "$work"
trap 'rm -rf "$work"' EXIT

echo "$(now) 备份到 $target/$name"

# 数据库：一个一致的快照，服务照常运行。
dc exec -T db pg_dump -U rooms -d rooms --format=custom --compress=6 >"$work/db.dump"

# 每张表的行数，直接从刚导出的文件里数：和快照完全一致，也顺带确认文件能读。
dc exec -T db pg_restore --data-only --file=- <"$work/db.dump" |
  awk '/^COPY / { table = $2; n = 0; copying = 1; next }
       copying && $0 == "\\." { print table, n; copying = 0; next }
       copying { n++ }' |
  LC_ALL=C sort >"$work/counts.txt"
[ -s "$work/counts.txt" ] || { echo "没有数出任何表，备份可能不完整" >&2; exit 1; }

# 从数据卷打包照片和预约附件（不依赖 api 正在运行）。
dc run --rm --no-deps -T --entrypoint tar migrate -C /data -czf - uploads >"$work/uploads.tar.gz"

(cd "$work" && sha256 db.dump uploads.tar.gz counts.txt >SHA256SUMS)
mv "$work" "$target/$name"
trap - EXIT

tables="$(wc -l <"$target/$name/counts.txt" | tr -d ' ')"
bookings="$(awk '$1 == "public.bookings" { print $2 }' "$target/$name/counts.txt")"
echo "$(now) 完成：$(du -sh "$target/$name" | cut -f1)，$tables 张表，预约 $bookings 场"

# 只保留最近 KEEP 份。
ls -1d "$target"/[0-9]*-[0-9]* 2>/dev/null | LC_ALL=C sort |
  awk -v keep="$KEEP" '{ all[NR] = $0 } END { for (i = 1; i <= NR - keep; i++) print all[i] }' |
  while read -r old; do
    rm -rf -- "$old"
    echo "删除旧备份 $old"
  done
