#!/usr/bin/env bash
# 校园资源预约系统 · 备份
#
#   ./backup.sh [备份目录]             默认 ./backups；保留 KEEP 份（正整数，默认 14）
#   ./backup.sh --sync 目的地 [备份目录]  用 rsync 复制已完成的快照，不创建或删除备份
#
# 放在部署目录（compose.yaml 和 .env 所在的目录）里运行，不用停服务。每份备份是一个以时间命名的目录：
#
#   db.dump          数据库，pg_dump 自定义格式（restore.sh 用 pg_restore 恢复）
#   uploads.tar.gz   上传的资源照片、评价配图和预约附件
#   counts.txt       备份里每张表的行数（从 db.dump 本身数出来，恢复演练时核对）
#   SHA256SUMS       以上文件的校验和
#
# 备份目录应为本实例专用。定时备份和同步示例见 docs/operations.md。
#
# 环境变量：KEEP（保留份数）；DOCKER（docker 命令，需要 sudo 时设为 "sudo docker"）。
set -euo pipefail
umask 077

cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}

dc() { $DOCKER compose "$@"; }
now() { date '+%Y-%m-%dT%H:%M:%S%z'; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }

# Rotation and off-site copies accept exactly the layout written below. Check the
# manifest structure here; restore.sh verifies the contents against the hashes.
shopt -s nullglob dotglob
has_snapshot_files() {
  local dir=$1 file
  [[ -d $dir && ! -L $dir ]] || return 1
  local entries=("$dir"/*)
  [[ ${#entries[@]} == 4 ]] || return 1
  for file in db.dump uploads.tar.gz counts.txt SHA256SUMS; do
    [[ -f $dir/$file && -s $dir/$file && ! -L $dir/$file ]] || return 1
  done
  LC_ALL=C awk '
    length($1) != 64 || $1 ~ /[^0-9a-fA-F]/ || $0 != $1 "  " $2 { invalid=1 }
    { seen[$2]++ }
    END { exit (invalid || NR != 3 || !seen["db.dump"] || !seen["uploads.tar.gz"] || !seen["counts.txt"]) }
  ' "$dir/SHA256SUMS"
}

collect_snapshots() {
  local LC_ALL=C dir
  snapshots=()
  for dir in "$1"/[0-9]*; do
    if [[ ${dir##*/} =~ ^[0-9]{8}-[0-9]{6}$ ]] && has_snapshot_files "$dir"; then
      snapshots+=("$dir")
    fi
  done
}

# mkdir is atomic on both Linux and macOS. Hold the lock until the last
# rotation or rsync operation finishes. Never break another run's lock.
work=
cleanup() {
  local status=$?
  trap '' HUP INT TERM
  if [[ -n $work ]]; then rm -rf -- "$work" || status=1; fi
  rm -f -- "$lock/owner" || status=1
  rmdir -- "$lock" || status=1
  exit "$status"
}

lock_target() {
  lock="$1/.backup.lock"
  if ! mkdir -- "$lock"; then
    echo "无法获得备份锁 ${lock}，请检查权限和并发任务。异常退出后请按运维手册核查 $lock/owner。" >&2
    exit 1
  fi
  trap cleanup EXIT
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  printf 'host=%s pid=%s\n' "${HOSTNAME:-unknown}" "$$" >"$lock/owner"
}

if [[ ${1:-} == --sync ]]; then
  if [[ $# -gt 3 || -z ${2:-} ]]; then
    echo "用法：./backup.sh --sync 目的地 [备份目录]" >&2
    exit 2
  fi
  target=${3:-backups}
  [[ -d $target ]] || { echo "找不到备份目录 $target" >&2; exit 1; }
  lock_target "$target"
  collect_snapshots "$target"
  if (( ${#snapshots[@]} == 0 )); then
    echo "找不到可同步的完整备份" >&2
    exit 1
  fi
  rsync -a --delay-updates -- "${snapshots[@]}" "$2"
  exit 0
fi

if [[ $# -gt 1 || ${1:-} == -* ]]; then
  echo "用法：./backup.sh [备份目录]" >&2
  exit 2
fi
KEEP=${KEEP-14}
if [[ ! $KEEP =~ ^[1-9][0-9]*$ ]]; then
  echo "KEEP 必须是无前导零的十进制正整数" >&2
  exit 2
fi
target=${1:-backups}
mkdir -p "$target"
lock_target "$target"
name="$(date +%Y%m%d-%H%M%S)"
mkdir "$target/.$name.partial"
work="$target/.$name.partial"
if [[ -e $target/$name || -L $target/$name ]]; then
  echo "$target/$name 已存在，请稍后重试" >&2
  exit 1
fi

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
has_snapshot_files "$work" || { echo "备份文件或校验清单不完整" >&2; exit 1; }
mv "$work" "$target/$name"
work=

tables="$(wc -l <"$target/$name/counts.txt" | tr -d ' ')"
bookings="$(awk '$1 == "public.bookings" { print $2 }' "$target/$name/counts.txt")"
echo "$(now) 完成：$(du -sh "$target/$name" | cut -f1)，$tables 张表，预约 $bookings 场"

# Keep this run even if the clock went backwards. Compare digit counts first so
# a very large KEEP never overflows Bash arithmetic.
collect_snapshots "$target"
count=${#snapshots[@]}
if (( ${#KEEP} <= ${#count} && count > KEEP )); then
  for old in "${snapshots[@]}"; do
    [[ ${old##*/} != "$name" ]] || continue
    has_snapshot_files "$old" || { echo "备份目录已改变：$old" >&2; exit 1; }
    rm -- "$old"/{db.dump,uploads.tar.gz,counts.txt,SHA256SUMS}
    rmdir -- "$old"
    echo "删除旧备份 $old"
    count=$((count - 1))
    if (( count == KEEP )); then break; fi
  done
fi
