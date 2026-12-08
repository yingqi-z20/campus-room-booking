# 运维

部署好之后的日常工作：备份与恢复、日志、监控、数据保留、排错和安全。部署步骤见 [deploy.md](deploy.md)。下面的命令都在部署目录（如 `/srv/rooms`）里执行；docker 需要 sudo 时在前面加 `sudo`，两个脚本用 `DOCKER="sudo docker" ./backup.sh` 的写法。

## 常用命令

```bash
docker compose ps -a                              # 各容器的状态和健康检查结果
docker compose logs -f --tail 100 api worker      # 跟踪日志
docker compose up -d                              # 改了 .env 或镜像之后：先跑 migrate，再重建有变化的容器
docker compose restart api                        # 只重启，不重新读取 .env
docker compose exec db psql -U rooms -d rooms     # 进数据库
docker compose run --rm migrate node src/cli.ts --help
```

命令行（`node src/cli.ts`）有四个命令：`migrate`（应用迁移，可重复执行）、`admin:create`（创建或重置应急管理员，见 [deploy.md](deploy.md#应急管理员)）、`seed:demo`（向空库灌入演示数据，供测试环境使用）、`worker:health`（后台进程两分钟内有心跳则退出码为 0）。配置校验失败时返回 78。未指定命令或配置有效但命令未知时返回 64。执行失败返回 1，包括 `admin:create` 的用户名或密码校验失败，以及 `worker:health` 未查到近期心跳。

## 备份

`backup.sh` 不用停服务，每次在 `backups/` 下生成一个以时间命名的目录：

| 文件             | 内容                                                        |
| ---------------- | ----------------------------------------------------------- |
| `db.dump`        | 数据库，`pg_dump` 自定义格式，是一个一致的快照              |
| `uploads.tar.gz` | 上传的资源照片、评价配图和预约附件                          |
| `counts.txt`     | 备份里每张表的行数，直接从 `db.dump` 数出来，恢复时用来核对 |
| `SHA256SUMS`     | 以上文件的校验和                                            |

```bash
./backup.sh                     # 备份到 ./backups，只保留最近 14 份
KEEP=30 ./backup.sh             # 保留 30 份
./backup.sh /mnt/backup/rooms   # 备份到别的目录
```

脚本先写到隐藏的 `.<时间>.partial` 目录，写完校验和后才改为正式目录名，备份文件仅属主可读。日志中的“完成”行给出大小、表数和预约场数，触发轮转时后面还有“删除旧备份”。监控以脚本退出码 0 判断整次备份成功。

每天备份并复制到另一台机器。以下示例使用备份账号的 SSH 密钥。先把示例中的用户、主机和路径换成实际值，用运行定时任务的账号确认两台机器都已安装 rsync，并建好目录：

```bash
mkdir -p -m 700 backups
ssh backup@backup-host 'mkdir -p -m 700 rooms'
crontab -e
```

```cron
15 3 * * *  cd /srv/rooms && ./backup.sh >> backups/backup.log 2>&1 && (rsync -a --delay-updates backups/[0-9]*-[0-9]* backup@backup-host:rooms/; rc=$?; echo "$(date -Is) rsync exit=$rc"; exit "$rc") >> backups/sync.log 2>&1
```

同步由备份成功触发。通配符选取按日期命名的正式备份目录，保留每份备份的目录名，排除隐藏的临时目录和日志。分别检查 `backup.log` 和 `sync.log`。后者记录 rsync 的错误消息与退出码；当天出现 `rsync exit=0` 才表示异机复制成功。远端按自己的保留周期清理。定期从异机副本做下面的恢复演练，以核对传输和恢复。也可以把这些正式目录交给学校已有的备份系统。

备份里没有 `.env`（数据库口令、客户端密钥、SMTP 密码等）和 Caddy 的证书。`.env` 另外妥善保存一份；证书会自动重新申请。备份含姓名、邮箱和预约记录，按个人信息的要求保管。

## 恢复

### 恢复演练

每季度选一份异机副本复制到部署目录，根据实际快照目录名运行：

```bash
./restore.sh --drill backups/YYYYMMDD-HHMMSS
```

脚本校验各文件的校验和、读取上传文件归档，在同一数据库服务器上新建本次演练专用的数据库。恢复后逐表核对行数，检查快照引用的每张封面、相册照片和已发表的评价配图在归档中都有大图和缩略图（`<照片 ID>-large.webp`、`<照片 ID>-thumb.webp`）。还检查每个随预约提交的附件在归档中都有对应文件（`attachments/<附件 ID>`）。早于相册功能的备份只查封面，早于预约附件的备份跳过附件检查。脚本最后删除本次创建的临时库。每个演练库需要接近一份恢复数据库的可用磁盘空间，也会占用数据库服务器的 I/O。

正常结束和收到 HUP、INT、TERM 后退出时，脚本都会尝试断开本次临时库的连接并删除该库。若主机宕机、脚本被强制终止，或清理时报错，请从本次日志取得完整库名。也可用下面的只读查询列出遗留候选库，核对占用空间和连接数。演练在两条数据库命令之间也可能暂时没有连接。

```bash
docker compose exec -T db psql -U rooms -d postgres -c \
  "select datname, numbackends, pg_size_pretty(pg_database_size(datid)) as size
   from pg_stat_database where starts_with(datname, 'rooms_restore_drill_') order by datname"
```

确认对应恢复进程已结束后，可用 `docker compose exec -T db dropdb -U rooms --force --if-exists 完整临时库名` 清理。每次核验有独立的库名，并行演练可能仍在使用其他临时库。

在线备份先导出数据库，再打包照片和预约附件。两步之间若有旧照片被替换并由 worker 清理，归档可能缺少快照引用的照片。演练报缺文件时，重新备份并演练，或改用包含所需照片并通过演练的其他副本。记录演练的数据库恢复耗时。估算正式停机时间还要计入停止服务、数据核对、还原上传文件、应用迁移及重新开放站点的时间。

### 正式恢复

恢复脚本以 `template0` 为模板，用相同的编码和排序规则创建演练库和正式库。两者均使用 UTF-8，优先沿用现有 UTF-8 业务库的区域设置，其次沿用 UTF-8 模板库的设置。两者都不满足时使用兼容 UTF-8 的 `C` 区域。从其他数据库编码迁移时，先在独立库恢复并核对中文名称、资源编号和表行数。[数据库编码要求](config.md#数据库)

正式恢复会用快照替换当前的全部预约数据和资源照片。先确认目标快照的时间和可接受的数据丢失范围，选好与快照兼容的镜像和 `.env`。可使用备份时的镜像，也可使用支持从该数据库版本就地升级的镜像。由 `rooms:2026.12.04-6` 及更早版本建立的旧迁移链需要对应的兼容镜像。[迁移兼容说明](../CHANGELOG.md#升级前必读)

先在入口安排维护，只让值班人员访问，直至验收完成。把目标快照复制到日常轮转目录之外，再将当前数据备份到独立目录。下面的例子要求所有人重新登录。将日期换为实际快照名，记下输出的恢复目录，供中断后重试或找回操作前的数据。

```bash
(
  set -e
  snapshot=backups/YYYYMMDD-HHMMSS
  recovery_dir=$(mktemp -d ./recovery-XXXXXXXX)
  printf '本次恢复目录 %s\n' "$recovery_dir"
  cp -R "$snapshot" "$recovery_dir/target"
  ./backup.sh "$recovery_dir/before"
  ./restore.sh --invalidate-sessions "$recovery_dir/target"
)
```

正式入口自带上述临时库核验。请为临时库预留一份数据库的磁盘空间，并在整个恢复期间保留同一份备份文件。输入 `restore` 后开始临时库还原。缺少照片或预约附件、行数不符或临时库还原失败都会在停服前退出。核验通过并删除临时库后，脚本才停止 `api` 和 `worker`，再次还原到业务数据库，核对行数并替换全部照片和预约附件。自动化调用可加 `--yes` 跳过输入确认，仍会执行核验。

指定 `--invalidate-sessions` 时，脚本会在启动前清空会话和待完成的登录请求（`sessions`、`auth_requests`），随后通过 `docker compose up -d` 启动迁移、api 和 worker。

**停服后恢复中断。** 业务库会被删除并重建，上传目录会先清空再解包。若这些步骤中途失败，或启动时迁移失败，请保持入口维护，等本次脚本退出后执行 `docker compose stop api worker`，保留数据库容器、原快照和脚本报错。排除报错原因（例如磁盘空间、上传卷权限、镜像与迁移链的兼容性），再用记录目录中的 `target` 重跑 `./restore.sh --invalidate-sessions 路径/target`。如决定退回操作前的数据，选用当时的镜像和配置，把参数换成该目录下 `before/` 内的实际时间目录。每次重试都从所选快照重新核验并完整还原。

**验收。** 检查 `docker compose ps -a`，确认 `migrate` 以 0 退出、api 和 worker 健康，且“运行状态”里的心跳已更新至本次启动后。通过入口验证 `/readyz`、登录、快照中已知的一条预约及一张资源照片，再开放站点。入口挂在子路径时用相应的 `/rooms/readyz`。[上线检查](deploy.md#上线检查)

恢复使预约和会话回到数据库快照时点。快照后创建的会话会消失。省略 `--invalidate-sessions` 时，原域名下仍持有匹配 Cookie、账号启用且未超过闲置或绝对期限的用户可以继续使用原会话，快照后才撤销的会话也可能恢复有效。快照中尚待投递、实际上随后已发送的邮件也可能再次投递。

### 恢复到另一台机器

**准备新机。** 在新机上准备兼容镜像、部署目录、脚本和配置，保持 `CAMPUS_TZ` 与旧机一致。新数据库可以使用新的 `POSTGRES_PASSWORD`。若公开地址改变，更新 `APP_BASE_URL`、代理配置和身份源登记的回调地址。使用内置 Caddy 时在新机 `.env` 中设 `COMPOSE_PROFILES=edge`，这样恢复脚本最后执行 `docker compose up -d` 时也会启动入口。安排好正式域名的证书和验收访问方式，再执行 `docker compose up -d --wait db` 只启动新机数据库。[部署步骤](deploy.md)

**旧机故障。** 确认旧机已停止处理请求和后台任务，并保持隔离，避免它恢复后再次对外服务。选取最近一份可用的异机备份，记录快照时间。从该时刻到故障之间的写入无法从这份备份中找回。将完整时间目录复制到新机的 `backups/`，然后执行下方的新机恢复步骤。

**计划迁机。** 先在旧站入口进入维护，停止所有连接旧库的 api 和 worker 实例，待已有请求和后台任务收尾。旧机保留运行中的数据库。在旧机部署目录执行下列命令并记下输出的目录，仅在备份成功后复制其中唯一的时间目录（含校验和）到新机的 `backups/`。

```bash
(
  set -e
  docker compose stop api worker
  final_dir=$(mktemp -d ./cutover-XXXXXXXX)
  ./backup.sh "$final_dir"
  printf '迁机快照 %s\n' "$final_dir"/[0-9]*-[0-9]*
)
```

**在新机恢复和切流。** 将下面的目录名换成刚复制的快照，在新机部署目录执行。脚本通过临时库核验后还原业务库和照片，并启动新机的 worker。从此时起新机可以处理到期预约和投递邮件，旧机的 api 和 worker 应保持停止。

```bash
./restore.sh --invalidate-sessions backups/YYYYMMDD-HHMMSS
docker compose ps -a
```

按上面的[正式恢复](#正式恢复)验收。沿用正式域名时，可让验收终端临时将该域名解析到新入口，以实际 HTTPS 地址测试登录回调和照片。验收通过后，将正式流量切到新机并解除维护，旧机继续隔离。新机一旦接受了业务写入，回切前需先处理这段新增数据。

## 日志

```bash
docker compose logs --since 1h api
docker compose logs worker | grep '"level":"error"'
```

- 每个容器的日志由 Docker 的 json-file 驱动保存，单个文件 10 MB、最多 5 个，更早的会被丢弃。需要更长时间时，把日志送到学校的日志系统；
- 每行一个 JSON 对象：`time`（UTC，以 `Z` 结尾）、`level`、`component`（`api`、`worker` 或 `cli`）、`msg` 和其他字段。Cookie、`Authorization` 头、CSRF 令牌、密码和各种令牌都会被替换为 `[redacted]`；
- api 每个接口请求记一行 `request`：`method`、`path`、`status`、`ms`、`user`（用户 ID）和 `reqId`。状态码 5xx 时这一行改为 `error` 级的 `request failed`；它前面通常还有一行同一个 `reqId` 的 `warn` 或 `error` 级日志，带错误码和具体原因（`cause` 或 `err`），查问题看那一行；静态文件只在 `debug` 级记录；
- 每个响应都带 `x-request-id` 头，出错时页面上显示"请求编号"。拿这个编号就能找到对应的日志，操作日志里也记着它：

  ```bash
  docker compose logs api | grep '<请求编号>'
  ```

- 日志级别由 `.env` 的 `LOG_LEVEL` 控制（`fatal`、`error`、`warn`、`info`、`debug`、`trace`、`silent`），默认 `info`。临时查问题时改成 `debug`，`docker compose up -d`，查完改回。

## 监控

### 健康检查

`db`、`api`、`worker` 都有容器健康检查，`docker compose ps` 里显示 `healthy` 或 `unhealthy`。Docker 只在进程退出时按重启策略重启容器，不会因为 `unhealthy` 重启，所以要有外部监控盯着。

| 地址       | 含义                                          |
| ---------- | --------------------------------------------- |
| `/healthz` | api 进程在运行，返回 `{"ok":true}`            |
| `/readyz`  | api 能查询数据库；否则返回 503 `{"ok":false}` |

两个地址在 api 端口的根路径和 `APP_BASE_URL` 下都有，外部的可用性监控用后者，如 `https://example.edu/rooms/readyz`。这两个地址不计入限流。

worker 的健康检查每次新开一个数据库连接查心跳，查完就断开。

### 指标

`.env` 设了 `METRICS_TOKEN` 并重建 api 后，api 在**根路径**的 `/metrics` 提供 Prometheus 格式的指标。示例入口将该路径留给内网采集。以下命令从运行中的容器读取令牌，经标准输入交给宿主机上的 curl。若调整过 `API_PUBLISH`，请换成实际的监听地址和端口：

```bash
docker compose exec -T api sh -c 'printf "Authorization: Bearer %s\n" "$METRICS_TOKEN"' |
  curl -fsS -H @- http://127.0.0.1:3000/metrics
```

没设令牌时 `/metrics` 返回 404，令牌不对返回 401。Prometheus 在别的机器上时，要让它能访问 api 的端口（例如把 `API_PUBLISH` 设为内网地址，再用防火墙只放行采集器），不要经过对外的入口。

| 指标                                       | 含义                                                             |
| ------------------------------------------ | ---------------------------------------------------------------- |
| `rooms_http_request_duration_seconds`      | 请求耗时直方图，按 `method`、`route`、`status`                   |
| `rooms_db_pool_total`、`_idle`、`_waiting` | 数据库连接池：总数、空闲、排队等连接的请求                       |
| `rooms_db_tx_retries`                      | 因死锁或序列化冲突重试的事务数                                   |
| `rooms_db_tx_busy`                         | 因锁等待超时、语句超时或重试用尽而失败（返回"系统繁忙"）的事务数 |
| `rooms_db_invariant_violations`            | 数据库约束兜住的不一致（如重复批准的预约），应当一直是 0         |
| `rooms_process_*`、`rooms_nodejs_*`        | Node 进程的内存、CPU、事件循环延迟、垃圾回收                     |

所有指标带标签 `component="api"`。三个 `rooms_db_tx_*`、`rooms_db_invariant_*` 是进程内的累计数，api 重启后从 0 开始，多个 api 进程各算各的；告警按增量算。worker 不导出指标：它的状态看心跳、"运行状态"页和日志，worker 里出现约束兜底时只有 `error` 级日志 `database invariant violation`。

建议的告警：`/readyz` 失败；5xx 比例上升；p95 延迟明显变长；`rooms_db_pool_waiting` 持续大于 0；`rooms_db_invariant_violations` 大于 0（立刻查日志）；容器 `unhealthy`；后台进程没有心跳；备份日志里出错；磁盘空间不足。

### 后台进程

worker 没有 HTTP 端口。它每 30 秒记一次心跳，容器健康检查和后台的"运行状态"页都看这个心跳：超过 2 分钟没有心跳就算没在运行。手动检查：

```bash
docker compose exec worker node src/cli.ts worker:health
```

后台任务：

| 任务         | 频率                               | 作用                                               |
| ------------ | ---------------------------------- | -------------------------------------------------- |
| 心跳         | 30 秒                              | 表明后台进程在运行                                 |
| 发送邮件     | 被新通知唤醒，另外每 30 秒检查一次 | 把到时间的汇总邮件发出                             |
| 处理过期申请 | 1 分钟                             | 到开始时间仍未审批的申请标为"已失效"               |
| 爽约判定     | 1 分钟                             | 签到时间结束仍未签到的记为爽约，达到次数时限制预约 |
| 清理过期数据 | 1 小时                             | 见下文[数据保留](#数据保留)                        |

可以同时跑多个 worker。行锁、`SKIP LOCKED` 和租约用于协调领取任务。它们共用一条心跳和同一组任务记录，所以健康检查和"运行状态"页只能说明至少有一个 worker 在运行，少了一个看不出来，要靠容器监控。每个 worker 最多用 6 个数据库连接：连接池 5 个（`DATABASE_POOL_MAX` 更小时取它），加 1 个等邮件通知的监听连接。SMTP 已经接收邮件、worker 尚未把结果写回数据库时，若进程中断，租约到期后另一 worker 可以再次领取，收件人可能收到重复邮件。排查时可按日志中的 `digestId` 核对同一封汇总邮件的投递次数。

### 运行状态页

校级管理员在后台"运行状态"（`<APP_BASE_URL>/admin/status`）里看，每 30 秒刷新：

- **后台进程**：正常运行 / 没有运行，最近一次心跳的时间；
- **邮件发送**：是否开启、发件地址、收件域名；各状态的邮件数（收集中、发送中、等待重试为当前数量，其余为近 7 天）；
- **需要留意的邮件**：等待重试、近 30 天发送失败、近 7 天未能发送的邮件（最多 50 封）。只有"发送失败"的邮件可以"重新发送"；"未发送"的是按规则不发，没有重发按钮；
- **发送测试邮件**：由 api 当场发出，不经过发信队列，每人每小时最多 10 封（[deploy.md](deploy.md#测试邮件)）；
- **后台任务**：每个任务上次完成的时间、结果、运行次数和出错信息。

通知先在站内显示。用户可以在“个人设置”里分别关闭审批结果、待审批提醒、签到与爽约三类邮件。每个收件人最多有一封“收集中”的邮件。审批结果、签到、爽约及预约限制安排在通知产生 1 分钟后发送，待审批提醒安排在 10 分钟后发送。同一封邮件采用各条通知中最早的发送时间。例如 09:00 收到待审批提醒，09:02 又收到审批结果，两条会合并，计划发送时间从 09:10 提前到 09:03。

| 状态     | 含义                             |
| -------- | -------------------------------- |
| 收集中   | 在等合并的时间到                 |
| 发送中   | worker 正在发送                  |
| 等待重试 | 临时失败，稍后重试               |
| 已发送   |                                  |
| 发送失败 | 重试用完，或 SMTP 服务器明确拒收 |
| 未发送   | 按规则不发，原因见下表           |

| 未发送的原因           | 怎么办                                                                   |
| ---------------------- | ------------------------------------------------------------------------ |
| 邮件发送未开启         | `MAIL_ENABLED=false`，通知只在站内显示                                   |
| 账号已停用             |                                                                          |
| 用户没有邮箱           | 通知产生之后邮箱被清空了。见表下的说明                                   |
| 邮箱格式不正确         |                                                                          |
| 收件域名不在允许范围内 | 检查 `MAIL_RECIPIENT_DOMAINS`                                            |
| 用户关闭了邮件通知     | 通知产生之后，用户在"个人设置"里关掉了这类邮件（不列入"需要留意的邮件"） |
| 没有需要发送的内容     | 这封汇总里没有可发的通知（不列入"需要留意的邮件"）                       |

通知产生时收件人就没有邮箱的，系统不生成邮件，这张表和"需要留意的邮件"里都看不到，通知只在站内显示。发现有人一直收不到邮件时，先在"用户"页看他有没有邮箱：身份源没给邮箱就检查 `SSO_CLAIM_EMAIL`，或用 CSV 导入补上。

连接失败、认证失败和 4xx 临时错误会重试，间隔 1、2、4……分钟逐次加倍（最后一次间隔 64 分钟），一共最多试 8 次，前后约 2 小时；SMTP 服务器以 5xx 拒收这个收件人或这封信时直接记为发送失败。修好配置后，在"需要留意的邮件"里对发送失败的邮件点"重新发送"；等待重试的会自己重发。

## 数据保留

worker 每小时清理一次：

- 过期的登录请求和会话；
- 一天以前的限流计数；
- 90 天以前已发送、未发送和发送失败的邮件记录；
- 已不被引用的照片文件。暂存的评价配图在上传一天后清理，已发表的配图在移除一天后清理。
- 没有被提交认领的预约附件，在上传一天后清理。已随预约提交的附件与预约一起长期保留。

worker 每天另行核对附件目录。上传临时文件和缺少数据库记录的附件文件在超过一天后清理。

预约（数据库不允许删除）、签到和爽约记录、站内通知和操作日志都长期保留；评价一直保留，除非作者自己删除（管理员只能隐藏，被隐藏期间作者也不能删除）。

操作日志只能追加，数据库不允许修改或删除。学校的规定要求只保留若干年时，先备份，再在数据库里显式清理，例如：

```sql
begin;
set local rooms.audit_purge = on;
delete from audit_log where created_at < now() - interval '3 years';
commit;
```

## 排错

### 容器起不来

先看状态和日志：

```bash
docker compose ps -a
docker compose logs --tail 50 migrate api worker
```

| 现象                                                                             | 原因和处理                                                                                                                  |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `migrate` 退出码 78，日志 `Invalid configuration:`，api 和 worker 没有启动       | `.env` 有误，`docker compose logs migrate` 里下面几行写明了是哪一项（[配置参考](config.md)）。改好后 `docker compose up -d` |
| `up` 报 `service "migrate" didn't complete successfully`，api 和 worker 没有启动 | 看 `docker compose logs migrate`                                                                                            |
| `password authentication failed for user "rooms"`                                | 数据库初始化后改过 `POSTGRES_PASSWORD`。改回原值，或在数据库里改这个用户的密码                                              |
| `CAMPUS_TZ is X but the database was initialised with Y`                         | 时区不能改，把 `CAMPUS_TZ` 改回 Y                                                                                           |
| `database schema is behind (a/b migrations)`                                     | 没跑迁移就换了镜像。执行 `docker compose up -d`（会先跑 `migrate`）                                                         |
| `migrate` 失败，日志里是 `function "app_now" already exists` 一类的"已存在"错误  | 数据库是迁移合并之前建的，不能就地升级。用新版本建空库，见 [CHANGELOG.md](../CHANGELOG.md)                                  |
| 容器反复重启，`docker inspect -f '{{.State.OOMKilled}}' rooms-api-1` 为 `true`   | 内存不够：调大 `API_MEMORY`，或调小 `API_HEAP_MB`（worker、db 同理，见 [deploy.md](deploy.md#资源调整)）                    |
| api 在运行但 `unhealthy`                                                         | `/readyz` 查不了数据库，看 `docker compose logs db`                                                                         |

### 登录

- 统一身份认证失败时，用户回到登录页并看到一条提示，对应的错误码和处理见 [sso.md](sso.md#用户可能看到的错误)；
- 每次提交都提示"页面已过期，请刷新后重试"：用了和 `APP_BASE_URL` 不同的地址访问（别的域名、IP 或 http）。系统要求请求的来源与 `APP_BASE_URL` 完全一致，请用正式地址；
- 登录后立刻又回到未登录：登录 Cookie 只能经 HTTPS 设置，检查站点确实是 https，且 `APP_BASE_URL` 与实际地址一致；
- 应急管理员登录提示"操作过于频繁"：15 分钟内同一账号输错 10 次，或同一地址输错 50 次。等 15 分钟；忘了密码就再执行一次 `admin:create` 重置，重置不会清除这个计数，仍要等够时间；
- 登录页或接口返回 429：除了上面的失败次数，密码登录接口每个地址每分钟最多 20 次，发起统一身份认证每个地址每分钟最多 30 次。这两项不受 `RATE_LIMIT_PER_MINUTE` 影响，设为 0 也照样生效。很多人经同一个出口地址上网、而 `TRUST_PROXY` 又没配对时，所有人会被算成一个地址，先核对操作日志里的 IP 是不是真实的客户端地址。

### 上传和导入

- 上传照片或 CSV 时报错，nginx 日志里是 413：`client_max_body_size` 小于文件大小，要比 `UPLOAD_MAX_MB` 大一些；
- 页面提示"内容过大"：文件超过了 `UPLOAD_MAX_MB`；
- "无法识别的图片"：只接受 JPEG、PNG 和 WebP，最大 6000 万像素。照片会重新编码为 WebP，并去掉拍摄地点等元数据。
- 评价图片上传返回 `REVIEW_PHOTO_UPLOAD_LIMIT` 时，该账号已用完当前 24 小时的 24 次上传额度。首次上传满 24 小时后可以继续。已暂存且有效的图片仍可保存到评价中。

### 邮件

- 先看"运行状态"里的"需要留意的邮件"，"原因"一栏是未发送的原因或 SMTP 服务器的回应；
- `Hostname/IP does not match certificate's altnames`：`SMTP_HOST` 和服务器证书上的主机名不一致。改用证书上的主机名；必须写 IP 时，用 `SMTP_TLS_SERVERNAME` 写证书上的主机名；
- 邮件一直"等待重试"，原因是 `ETIMEDOUT: Connection timeout`，可是在容器里用 `getent hosts` 查到的地址连得通：发信时先直接查 DNS，查得到就不看 `/etc/hosts` 和 Compose 的 `extra_hosts`，用的可能是另一个地址。在 worker 里看发信实际查到的地址：

  ```bash
  docker compose exec worker node -e "require('dns').resolve4('smtp.example.edu', console.log)"
  ```

  这个地址从容器里连不通时，`SMTP_HOST` 改成连得通的 IP，`SMTP_TLS_SERVERNAME` 写证书上的主机名（见 [deploy.md](deploy.md#测试邮件)），再 `docker compose up -d`。"等待重试"的邮件会按间隔（1、2、4……分钟，逐次加倍，前后约 2 小时）自动重发，不用手动处理；已经"发送失败"的（试满 8 次），在"需要留意的邮件"里点重新发送；

- 邮件晚到时，先按[运行状态页](#运行状态页)里的邮件类别和合并规则核对计划发送时间，再看 worker 心跳和发送结果；
- 测试邮件发送失败时，具体原因在 api 的日志里：`docker compose logs api | grep 'test mail failed'`。

### 网页

- 网页打开是空白，浏览器开发者工具里某个较大的脚本文件报 `net::ERR_INCOMPLETE_CHUNKED_ENCODING`，前面是已有的 nginx：看 nginx 的 `error.log` 里有没有这样的行：

  ```text
  open() "/var/lib/nginx/proxy/…" failed (13: Permission denied) while reading upstream
  ```

  nginx 把较大的响应先写进代理临时目录，这些目录属于别的用户，nginx 的 worker 进程（Debian、Ubuntu 上是 `www-data`）写不进去，响应就被截断了。把目录改回 worker 的用户，或者在 `location` 里加 `proxy_max_temp_file_size 0;`（不写临时文件，边收边转发）：

  ```bash
  sudo chown -R www-data: /var/lib/nginx/proxy
  ```

- 升级后网页还是旧版本：网页被浏览器缓存了。网页本身带 `Cache-Control: no-cache`，接口都带 `no-store`，网页请求接口时也不读浏览器缓存；看一下实际收到的是什么：

  ```bash
  curl -sI https://example.edu/rooms/ | grep -i cache-control
  ```

  应当是 `no-cache`。若看到 `max-age=…`，检查 nginx 的 `server` 是否设置了 `expires`，在 `location` 里加 `expires off;`。带哈希文件名的脚本和样式使用长期缓存（`max-age=31536000, immutable`）。资源照片和评价配图使用 `private, no-store`。升级前已缓存的资源照片仍可能显示，直到浏览器清除缓存或原缓存到期。

- 脚本、样式返回 404 或者内容不对：`server` 里的正则 `location` 截走了这些请求，用 `location ^~ /rooms/`（见 [deploy.md](deploy.md#已有的-nginx)）。

### AI 预约助手

- 助手提示"外部服务暂时不可用"时，先看 api 日志里的原因：

  ```bash
  docker compose logs api | grep -E 'assistant (request failed|provider error)'
  ```

  - `The operation was aborted due to timeout`：30 秒内没有拿到大模型的回答。大模型本身一般几秒就能回答，这通常是网络问题；
  - 一种常见情况：经代理或 nginx 转发时，大模型接口的主机名同时有 IPv6 地址，而这台机器的 IPv6 不通，连接就卡在 IPv6 上。这时 nginx 的 `error.log` 里有 `upstream timed out … while connecting to upstream`，后面跟着一个方括号里的 IPv6 地址。核对代理所在主机到各个上游地址的连通性和 DNS 配置；
  - `assistant provider error` 后面的 `status` 是 401 或 403：`LLM_API_KEY` 不对或已失效；是 429：被大模型服务商限流，或者额度用完了；

- 如果 API 日志出现 `assistant pick round failed, showing the default options`，说明模型读取资源简介后超时或未能选出有效候选。指定了预约对象时，服务端只展示编号或中英文名称完全匹配的可用时段，有可用时段却无法确认资源时，页面会提示补充资源名称或编号，也可以转到资源目录查找。只指定时间、人数或配套设施时，仍会展示符合这些条件的最多 6 个时段。频繁出现时，请按上面的方法检查模型服务。

- 提示"操作过于频繁"：每人每小时最多 20 次，全站每小时最多 300 次。被拒绝的请求不计入个人和全站的次数；全站额度用完时所有人都会看到这个提示；计数从这一小时里第一次计入的请求算起，满一小时后重新开始。

### 时间

- 页面、邮件和导出的时间都按 `CAMPUS_TZ` 显示，与服务器和容器的时区设置无关；
- 日志里的时间是 UTC。直接查数据库时先 `set timezone = 'Asia/Shanghai';`，否则显示的也是 UTC；
- 签到窗口、申请过期差了几分钟：检查服务器的时钟同步（NTP）；
- `CAMPUS_TZ` 在第一次启动时写进数据库，之后不能改：已存的预约时刻是按它换算的。

### 变慢

按相同路由和状态码比较 `/metrics` 的 p95 请求耗时，同时查看 `rooms_db_pool_waiting`。优先与本站相近并发量、数据规模和筛选条件下的历史值比较，区分特定接口变慢和数据库连接排队。按相同场景生成对照数据，再以本站实测基线和服务目标确定告警阈值。[容量抽查](capacity.md)

## 安全

部署方面：

- 所有密钥都在 `.env` 里，权限 600；备份文件只有属主能读，复制到别处时也要限制权限；
- 对外只开放入口（Caddy 或 nginx）。api 只发布在 `127.0.0.1`，数据库不发布端口；
- `/metrics` 要令牌，且不经入口对外；
- 生产环境建议用独立域名。放在共用域名的子路径下时，同一域名下其他应用的漏洞（如跨站脚本）可以借用户的浏览器冒用本系统的会话；
- `TRUST_PROXY` 只信任自己的反向代理；nginx 是最外层时用 `X-Forwarded-For $remote_addr`，`deploy/nginx/rooms.conf` 里已经这样写（见 [deploy.md](deploy.md#已有的-nginx)）；
- 应急管理员用身份源不会发放的用户名和长随机密码，交专人保管。平时不需要时可以设 `AUTH_LOCAL_ENABLED=false`，应急时再打开；每次登录都记在操作日志里；
- 建好首批管理员后清空 `BOOTSTRAP_ADMIN_USERNAMES`；
- 模拟身份源（`dev-idp`）绝不能用于生产：知道访问口令的人可以以任何身份登录，包括校级管理员。生产环境的 `.env` 里不要出现 `COMPOSE_PROFILES=dev-idp`；
- 定期升级：用 `docker build --pull` 重新构建应用镜像，用 `docker compose pull db caddy` 拉取数据库和 Caddy 镜像的更新，再 `docker compose up -d`，拿到 Node、PostgreSQL 和 Caddy 的安全更新（先备份，见 [deploy.md](deploy.md#升级)）。

系统本身：

- 会话令牌是 32 字节随机数，数据库里只存它的哈希；闲置和最长时限都按数据库时钟判断，账号停用后会话立即失效；
- Cookie 带 `HttpOnly`、`Secure`、`SameSite=Lax`，名称带 `__Secure-` 前缀，路径限定在 `APP_BASE_URL` 的路径下；
- 修改数据的请求要通过来源检查：带 `Origin` 头时必须与 `APP_BASE_URL` 的来源一致，没有这个头时看 `Sec-Fetch-Site`，不是同源就拒绝。已登录的会话还要带 CSRF 令牌（`x-csrf-token` 头）；密码登录接口此时还没有会话，只做来源检查；
- 严格的内容安全策略（只允许本站的脚本），禁止被嵌入其他页面；https 下开启 HSTS；接口响应不缓存；
- 按用户限流（默认每分钟 600 次，未登录时按地址）。登录另有限制：密码登录每个地址每分钟 20 次、发起统一身份认证每分钟 30 次，15 分钟内同一账号输错 10 次或同一地址输错 50 次即暂停。超限返回 429 和错误码 `RATE_LIMITED`。应急账号的密码用 argon2id 存储，至少 12 位；
- OIDC 和 OAuth2 登录都使用授权码、PKCE 和 state 校验。OIDC 另校验 nonce、签发方、受众和有效期，依赖令牌端点的 TLS 认证。当前配置未启用逐枚 ID 令牌的 JWS 验签。普通 OAuth2 从用户信息端点读取身份。接入细节见[统一身份认证](sso.md)；
- 上传的照片按内容识别格式并重新编码；预约附件原样保存，只有申请人和资源管理者能下载，一律作为下载文件（`application/octet-stream`、`Content-Disposition: attachment`、沙箱内容安全策略）返回，不会在本站页面中打开；导出的 CSV 会转义以 `=`、`+`、`-`、`@` 开头的单元格，防止表格软件把它当公式执行；
- 操作日志只能追加，记录登录、审批、改规则、改排期、导入、角色变更等操作；其中的 IP 地址只有校级管理员能看到；
- 启用 AI 预约助手后，模型服务商收到当前问题、最近最多 6 条历史消息、校园当地日期、校区和标签目录。查可约时段时，第二轮会收到最多 12 个候选的编号、名称、位置、院系、容量、时段、预约及签到规则、竞争申请数、评分与条数、设施和简介。查资料时按问题提供规则、公开匿名评价摘录或排期。查本人记录时可发送预约时段、审批状态与系统原因、签到窗口、爽约或限制摘要、本人通知摘要。站内卡片单独展示联系人资料、预约用途、人工备注和照片。资料查询的追问按当前用户重新读取记录。用户输入、资源简介和评价摘录中的自由文本可能含个人信息。每人每小时最多 20 次，全站最多 300 次。无需此功能时留空 `LLM_*`。
