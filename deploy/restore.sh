#!/usr/bin/env bash
# 校园资源预约系统 · 恢复与恢复演练
#
#   ./restore.sh --drill backups/YYYYMMDD-HHMMSS    演练：在本次新建的临时库核对每张表的行数，
#                                                     核对封面、相册和已发表评价配图的大小图，以及已提交的预约附件，然后删除临时库
#   ./restore.sh backups/YYYYMMDD-HHMMSS            正式恢复：先在临时库核验，成功后才停服务、
#                                                     替换数据库、照片和预约附件（会要求确认，--yes 跳过确认）
#   正式恢复可加 --invalidate-sessions，在启动前清除快照中的会话和未完成的登录请求。
#
# 放在部署目录（compose.yaml 和 .env 所在的目录）里运行。备份由 backup.sh 生成。
# 建议每季度做一次演练，确认备份真的能用。
# 环境变量：DOCKER（docker 命令，需要 sudo 时设为 "sudo docker"）。
set -euo pipefail
umask 077

cd "$(dirname "$0")"
DOCKER=${DOCKER:-docker}

dc() { $DOCKER compose "$@"; }
sha256_check() { if command -v sha256sum >/dev/null; then sha256sum -c --quiet "$@"; else shasum -a 256 -c --quiet "$@"; fi; }

usage() {
  sed -n '2,/^set -/ { /^#/p; }' "$0"
  exit 2
}

drill=false
yes=false
invalidate_sessions=false
backup=
for arg in "$@"; do
  case "$arg" in
    --drill) drill=true ;;
    --yes) yes=true ;;
    --invalidate-sessions) invalidate_sessions=true ;;
    -*) usage ;;
    *) [ -z "$backup" ] || usage; backup=$arg ;;
  esac
done
[ -n "$backup" ] || usage
if $drill && $invalidate_sessions; then usage; fi
for f in db.dump uploads.tar.gz counts.txt SHA256SUMS; do
  [ -f "$backup/$f" ] || { echo "$backup 里缺少 $f，不是 backup.sh 生成的备份？" >&2; exit 1; }
done

echo "校验 $backup …"
(cd "$backup" && sha256_check SHA256SUMS)
work=$(mktemp -d "${TMPDIR:-/tmp}/rooms_restore.XXXXXXXXXXXX")
drill_db=
drop_drill_db() {
  dc exec -T db dropdb -U rooms --force --if-exists "$drill_db"
}
cleanup() {
  local status=$?
  if [ -n "$drill_db" ]; then
    drop_drill_db || { echo "请核查本次临时库 $drill_db 是否已删除。" >&2; status=1; }
  fi
  rm -rf -- "$work" || status=1
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# Read through the gzip trailer even if tar stops at its end-of-archive marker.
# backup.sh archives photos and attachments under uploads using file IDs in their paths.
gzip -dc "$backup/uploads.tar.gz" | { LC_ALL=C tar -tvf - && cat >/dev/null; } |
  awk '{ path=$NF; sub(/^\.\//, "", path) }
       /^d/ && (path == "uploads/" || path == "uploads") { root=1 }
       /^-/ { print path }
       END { if (!root) { print "上传文件归档缺少 uploads 目录" > "/dev/stderr"; exit 1 } }' |
  LC_ALL=C sort -u >"$work/archived"
files=$(wc -l <"$work/archived" | tr -d ' ')
echo "校验通过：$(wc -l <"$backup/counts.txt" | tr -d ' ') 张表，$files 个上传文件"

# 一个库里每张表的行数，格式与 counts.txt 相同。
count_rows() {
  dc exec -T db psql -U rooms -d "$1" -qtAX -v ON_ERROR_STOP=1 -c "
    select table_schema || '.' || table_name || ' ' ||
           (xpath('/row/c/text()', query_to_xml(
              format('select count(*) as c from %I.%I', table_schema, table_name),
              false, true, '')))[1]::text
    from information_schema.tables
    where table_type = 'BASE TABLE' and table_schema not in ('pg_catalog', 'information_schema')" |
    LC_ALL=C sort
}

compare_counts() {
  local actual
  actual="$(count_rows "$1")"
  if [ "$actual" = "$(cat "$backup/counts.txt")" ]; then
    echo "行数一致：$(wc -l <"$backup/counts.txt" | tr -d ' ') 张表，共 $(awk '{ s += $2 } END { print s }' "$backup/counts.txt") 行"
  else
    echo "行数不一致（左：备份，右：恢复后）：" >&2
    diff <(cat "$backup/counts.txt") <(echo "$actual") >&2 || true
    return 1
  fi
}

compare_photos() {
  # Older snapshots may predate room galleries or review photos.
  dc exec -T db psql -U rooms -d "$1" -qtAX -v ON_ERROR_STOP=1 >"$work/photo-ids" <<'SQL'
select photo_id from public.rooms where photo_id is not null;
select to_regclass('public.room_photos') is not null as has_gallery \gset
\if :has_gallery
select file_id from public.room_photos;
\endif
select to_regclass('public.review_photos') is not null as has_review_photos \gset
\if :has_review_photos
select file_id from public.review_photos;
\endif
SQL
  awk '{print "uploads/photos/" $1 "-large.webp"; print "uploads/photos/" $1 "-thumb.webp"}' "$work/photo-ids" |
    LC_ALL=C sort -u >"$work/expected"
  LC_ALL=C comm -23 "$work/expected" "$work/archived" >"$work/missing"
  if [ -s "$work/missing" ]; then
    echo "归档缺少数据库引用的照片：" >&2
    cat "$work/missing" >&2
    return 1
  fi
  echo "照片引用核对通过：$(wc -l <"$work/expected" | tr -d ' ') 个文件"
}

compare_attachments() {
  # Older snapshots predate booking attachments.
  dc exec -T db psql -U rooms -d "$1" -qtAX -v ON_ERROR_STOP=1 >"$work/attachment-ids" <<'SQL'
select exists (select 1 from information_schema.columns where table_schema = 'public'
  and table_name = 'booking_batches' and column_name = 'attachment_id') as has_attachments \gset
\if :has_attachments
select attachment_id from public.booking_batches where attachment_id is not null;
\endif
SQL
  awk '{print "uploads/attachments/" $1}' "$work/attachment-ids" |
    LC_ALL=C sort -u >"$work/expected-attachments"
  LC_ALL=C comm -23 "$work/expected-attachments" "$work/archived" >"$work/missing-attachments"
  if [ -s "$work/missing-attachments" ]; then
    echo "归档缺少数据库引用的预约附件：" >&2
    cat "$work/missing-attachments" >&2
    return 1
  fi
  echo "预约附件核对通过：$(wc -l <"$work/expected-attachments" | tr -d ' ') 个文件"
}

restore_into() {
  dc exec -T db pg_restore -U rooms -d "$1" --no-owner --exit-on-error <"$backup/db.dump"
}

if ! $drill && ! $yes; then
  echo "核验通过后将用 $backup 替换当前数据库和全部上传文件。快照之后上传的照片和预约附件也会丢失。"
  echo "建议先备份当前数据到独立目录，例如 ./backup.sh ./before-restore-$(date +%Y%m%d-%H%M%S)。"
  read -r -p "确认恢复请输入 restore：" answer
  [ "$answer" = restore ] || { echo "已取消"; exit 1; }
fi

# Reuse the business database's UTF-8 collation, then the template's, or portable C.
# Keep the chosen settings through the drop so the drill uses the same locale as production.
restore_locale=$(dc exec -T db psql -U rooms -d postgres -qtAX -v ON_ERROR_STOP=1 <<'SQL'
select coalesce((
  select format('lc_collate %L lc_ctype %L %s', datcollate, datctype,
    case datlocprovider
      when 'c' then 'locale_provider libc'
      when 'b' then format('locale_provider builtin builtin_locale %L', datlocale)
      when 'i' then format('locale_provider icu icu_locale %L', datlocale) ||
        case when daticurules is null then '' else format(' icu_rules %L', daticurules) end
    end)
  from pg_database
  where datname in ('rooms', 'template0') and encoding = pg_char_to_encoding('UTF8')
  order by (datname = 'rooms') desc limit 1
), 'locale_provider libc locale ''C''');
SQL
)
create_restore_db() {
  dc exec -T db psql -U rooms -d postgres -qX -v ON_ERROR_STOP=1 -v dbname="$1" <<SQL
create database :"dbname" template template0 encoding 'UTF8' $restore_locale;
SQL
}

candidate="rooms_restore_drill_$(printf '%s' "${work##*.}" | tr '[:upper:]' '[:lower:]')"
echo "恢复前核验，使用临时库 $candidate …"
# Arm cleanup only after this run creates the database. A collision fails safely.
create_restore_db "$candidate"
drill_db=$candidate
started=$(date +%s)
restore_into "$drill_db"
echo "临时库恢复用时 $(($(date +%s) - started)) 秒"
compare_counts "$drill_db"
compare_photos "$drill_db"
compare_attachments "$drill_db"
drop_drill_db
drill_db=
if $drill; then
  echo "演练完成，临时库已删除。"
  exit 0
fi

echo "停止 api 和 worker …"
dc stop api worker
echo "恢复数据库 …"
dc exec -T db psql -U rooms -d postgres -qX -v ON_ERROR_STOP=1 -c 'set client_min_messages = warning' \
  -c 'drop database if exists rooms with (force)'
create_restore_db rooms
restore_into rooms
compare_counts rooms
echo "恢复照片和预约附件 …"
dc run --rm --no-deps -T --entrypoint sh migrate \
  -c 'find /data/uploads -mindepth 1 -delete && tar -C /data -xzf -' <"$backup/uploads.tar.gz"
if $invalidate_sessions; then
  echo "清除恢复的会话和未完成的登录请求 …"
  dc exec -T db psql -U rooms -d rooms -qX -v ON_ERROR_STOP=1 -c 'begin; delete from public.sessions; delete from public.auth_requests; commit;'
fi
echo "启动（先执行待应用的迁移）…"
dc up -d
echo "恢复完成。"
