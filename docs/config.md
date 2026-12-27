# 配置参考

本页列出开发、部署和测试用的环境变量。API、worker 和命令行共用 `apps/api/src/config.ts`。预约规则和签到窗口由管理员在后台设置，见[管理员手册](admin.md)。部署时怎么选值见 [deploy.md](deploy.md#配置-env)，统一身份认证见 [sso.md](sso.md)。

## 从哪里读

| 场景           | 来源                                                                                                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本机开发       | API、worker 的开发脚本、命令行、迁移、演示数据和模拟身份源读取仓库根目录的 `.env`（模板 `.env.example`）。shell 中已导出的变量优先。Vite 的代理目标在启动它的终端设置        |
| Docker 部署    | 部署目录的 `.env`（模板 `deploy/env.example`）。Compose 用它填写 `compose.yaml` 里的 `${…}`，并把整个文件传给 api、worker、migrate 和模拟身份源                              |
| 测试           | `pnpm test`、`pnpm e2e`、`pnpm capacity` 自己生成应用配置。从进程环境读测试库地址和相应的日志选项（见[测试用的变量](#测试用的变量)）                                         |
| 镜像和 Compose | 镜像里已设 `NODE_ENV=production`、`HOST=0.0.0.0`、`PORT=3000`、`UPLOAD_DIR=/data/uploads`；`compose.yaml` 另设 `DATABASE_URL` 和 `NODE_OPTIONS`。这几项不要写进部署的 `.env` |

Compose 插值时，终端导出的同名变量会覆盖部署目录的 `.env`，可能改变镜像、项目名和数据卷。启动前先[核对部署目标](deploy.md#核对部署目标)。改动部署配置后，用相同的 profile 执行 `docker compose up -d`，单独 `restart` 不会重新读取 `.env`。

以下规则适用于 API、worker 和命令行加载的应用配置。

- 空值（`KEY=`）等同于未设置。有默认值时使用默认值，无默认值的必填项必须填写；
- 开关写 `true` 或 `false`，也接受 `1`/`0`、`yes`/`no`、`on`/`off`，不分大小写；
- 列表用英文逗号分隔，两端的空白会去掉；
- 加载配置时校验变量格式、范围和必填组合。例如 `APP_BASE_URL=rooms.example.edu` 缺少协议，会打印 `Invalid configuration:`、变量名和原因，退出码为 78。

Docker 部署中，数据库就绪后先运行 `migrate`。它失败时查看 `docker compose logs migrate`，区分配置格式错误、数据库连接错误和迁移错误。迁移成功后，如果 API 或 worker 启动失败，查看 `docker compose logs api worker`。例如，`TRUST_PROXY` 中的 IP、CIDR 和预设名称在 API 创建 HTTP 服务时才解析，拼错预设名称会在 API 日志中出现 `invalid IP address`。

下面各表的“默认”是程序里的默认值。两个模板里写的值和它不同的，见[模板和默认值的差别](#模板和默认值的差别)。

## 基础

| 变量                    | 默认            | 取值                                                         | 说明                                                                                                                                                            |
| ----------------------- | --------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`              | `development`   | `development`、`test`、`production`                          | 镜像里是 `production`。`production` 时 `APP_BASE_URL` 必须是 https，且不允许 `SSO_ALLOW_HTTP=true`                                                              |
| `APP_BASE_URL`          | 必填            | http 或 https 地址                                           | 对外访问地址，决定路由、Cookie 路径、登录回调、邮件链接和来源检查。不能带查询串或片段，末尾斜杠会去掉。API 托管时可带子路径，[Vite 开发](#本机访问地址)用根路径 |
| `HOST`                  | `127.0.0.1`     |                                                              | api 监听的地址                                                                                                                                                  |
| `PORT`                  | `3000`          | 1～65535                                                     | api 监听的端口                                                                                                                                                  |
| `TRUST_PROXY`           | `loopback`      | 见下                                                         | 信任哪些反向代理传来的 `X-Forwarded-For`、`X-Forwarded-Proto`                                                                                                   |
| `RATE_LIMIT_PER_MINUTE` | `600`           | 0～100000                                                    | 每个 API 进程按用户（无会话时按地址）计算每分钟请求次数，0 关闭通用限流。[密码登录和发起统一身份认证](operations.md#登录)的固定限制仍生效                       |
| `CAMPUS_TZ`             | `Asia/Shanghai` | IANA 时区名                                                  | 校区时区。第一次迁移时写进数据库，之后启动时核对，不一致就拒绝启动，**不能再改**                                                                                |
| `DEFAULT_LOCALE`        | `zh-CN`         | `zh-CN`、`en`                                                | 请求的 `Accept-Language` 里没有系统支持的语言时用的语言                                                                                                         |
| `LOG_LEVEL`             | `info`          | `fatal`、`error`、`warn`、`info`、`debug`、`trace`、`silent` | API 与 worker 的日志级别。命令行仍会输出执行结果，例如新建管理员的随机密码。转发前[检查敏感信息](operations.md#日志)                                            |

### 本机访问地址

`pnpm dev` 的 Vite 开发页使用根路径，只代理 `/api`。请保留 `APP_BASE_URL=http://localhost:5173`。直接给地址加 `/rooms` 会让后端路由变成 `/rooms/api/v1`，页面仍请求 `/api/v1`，无法正常登录。

Vite 用进程环境变量 `VITE_API_PROXY` 指定 API 地址，未设置时默认 `http://127.0.0.1:3000`。例如，根目录 `.env` 把 `PORT` 改为 `3100` 后，在仓库根目录执行 `VITE_API_PROXY=http://127.0.0.1:3100 pnpm dev`。浏览器仍通过 `http://localhost:5173` 访问网页。

验证子路径时，先按 [README](../README.md#本机开发) 准备默认开发环境，停止已运行的 `pnpm dev`。在仓库根目录构建网页并交给 API 托管，同时更新模拟身份源的回调地址。

```sh
pnpm build
APP_BASE_URL=http://localhost:3000/rooms \
DEV_IDP_REDIRECT_URIS=http://localhost:3000/rooms/api/v1/auth/sso/callback \
pnpm --parallel --filter @rooms/api --filter @rooms/dev-idp run dev
```

打开 `http://localhost:3000/rooms/` 验证页面和登录。前端改动后需重新构建。若还要运行 worker，在启动它的终端使用相同的 `APP_BASE_URL`，确保邮件链接指向同一站点。

### 反向代理

`TRUST_PROXY` 的写法：

- `false`：不信任任何代理，客户端地址取连接的对端；
- `true`：信任所有代理（不要在能被直接访问的服务上用）；
- 一个数字：信任最近的几跳代理；
- 逗号分隔的列表：IP、CIDR，或预设名 `loopback`、`linklocal`、`uniquelocal`。

客户端地址用于按地址的限流、登录失败次数和操作日志。信任范围过宽，用户就能伪造地址；过窄，所有人都被记成代理的地址。

## 数据库

业务库需要支持 ICU 的 PostgreSQL 18 和 UTF-8 编码。资源目录的编号与名称使用迁移创建的 ICU 排序规则，数据库可沿用自己的默认区域设置。升级前可在目标库执行 `SHOW server_encoding`，预期为 `UTF8`。迁移、API 和 worker 启动时都会检查此值。已有其他编码的库需先导出数据，恢复到新的 UTF-8 库，核对后再切换连接。对于 `SQL_ASCII` 旧库，先确认文本实际使用的编码，再转换数据。

建库示例见 [README](../README.md#本机开发)。如果模板库的区域设置只支持其他编码，手动建库时可用 `createdb --locale=C -T template0 -E UTF8 库名`，也可指定系统已安装的 UTF-8 区域设置。

| 变量                | 默认 | 取值   | 说明                                                                                                                     |
| ------------------- | ---- | ------ | ------------------------------------------------------------------------------------------------------------------------ |
| `DATABASE_URL`      | 必填 |        | PostgreSQL 18 地址。加载时只检查非空，连接时由驱动解析。Compose 用 `POSTGRES_PASSWORD` 拼出地址                          |
| `DATABASE_POOL_MAX` | `10` | 2～200 | 每个 api 进程的连接池上限。worker 的连接池取它和 5 之中较小的值，另有 1 个监听连接。总数要小于数据库的 `max_connections` |

## 预约高峰

下表按单个 API 进程计数，只影响预约预检和提交。多进程部署时，各自排队，各自分配连接。修改配置后重启 API 生效。

| 变量                              | 默认    | 取值      | 说明                                                                                      |
| --------------------------------- | ------- | --------- | ----------------------------------------------------------------------------------------- |
| `BOOKING_MAX_IN_FLIGHT`           | `5000`  | 1～20000  | 预检、提交两个接口各自允许同时在途的请求数。从会话查询前算起，包括解析请求、排队与执行    |
| `BOOKING_PREVIEW_CONCURRENCY`     | `6`     | 1～200    | 同时执行预检的上限                                                                        |
| `BOOKING_SUBMIT_CONCURRENCY`      | `6`     | 1～200    | 自动批准和人工审批共用的提交执行上限                                                      |
| `BOOKING_QUEUE_TIMEOUT_MS`        | `3000`  | 1～119999 | 会话查询、提交分类、预检和纯自动批准提交开始执行前的时限，单位为毫秒                      |
| `BOOKING_MANUAL_QUEUE_TIMEOUT_MS` | `30000` | 2～120000 | 含人工审批资源的整批提交开始执行前的时限，单位为毫秒。必须大于 `BOOKING_QUEUE_TIMEOUT_MS` |

两个时限都从请求进入预约接口起算。所有请求都要在短时限内开始会话查询、收齐请求体并开始预检或提交分类。即使会话仍在排队或查询中，请求体未及时收齐时，API 也会返回 `503 BUSY` 并关闭连接。人工审批的长时限只适用于分类后的提交等待。

从连接池取得连接后，会话查询和提交分类在执行 SQL 前复核短时限和客户端连接，预检和提交在首次开始事务前复核各自的时限和客户端连接。已开始的事务按原有超时和重试策略处理。反向代理的读取超时应留出排队后处理事务和返回结果的时间。

这些阶段合计最多同时使用 `DATABASE_POOL_MAX` 的 80%（向下取整）。例如池大小为 10 时，即使预检和提交各自的上限都为 6，连同会话和分类也最多同时使用 8 个连接。其他查询仍可使用整个池。结合[排队指标](operations.md#指标)和预期到达量调整参数。增大在途上限会增加连接和内存开销，不能提高同一资源的写入速度。

## 登录

| 变量                         | 默认                                            | 取值                    | 说明                                                                                                   |
| ---------------------------- | ----------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `AUTH_LOCAL_ENABLED`         | `true`                                          | 开关                    | 应急管理员的本地密码登录                                                                               |
| `AUTH_SSO_MODE`              | `off`                                           | `off`、`oidc`、`oauth2` | 统一身份认证的协议                                                                                     |
| `SSO_ISSUER_URL`             | 不设                                            | http 或 https 地址      | OIDC 的签发方地址，`oidc` 时必填                                                                       |
| `SSO_INTERNAL_ISSUER_URL`    | 不设                                            | http 或 https 地址      | 服务端将 `SSO_ISSUER_URL` 及下属路径改写到[内部地址](sso.md#内部地址和-http)。真实身份源请用 HTTPS     |
| `SSO_CLIENT_ID`              | 不设                                            |                         | 客户端 ID，`oidc` 和 `oauth2` 时必填                                                                   |
| `SSO_CLIENT_SECRET`          | 不设                                            |                         | 客户端密钥。不设时按公共客户端处理                                                                     |
| `SSO_SCOPES`                 | OIDC `openid profile email`，OAuth2 `read_user` |                         | 以空格分隔的完整权限列表。自定义值替换默认列表，OIDC 须含独立的 `openid`                               |
| `SSO_AUTHORIZATION_ENDPOINT` | 不设                                            | http 或 https 地址      | `oauth2` 时必填                                                                                        |
| `SSO_TOKEN_ENDPOINT`         | 不设                                            | http 或 https 地址      | `oauth2` 时必填                                                                                        |
| `SSO_USERINFO_ENDPOINT`      | 不设                                            | http 或 https 地址      | `oauth2` 时必填                                                                                        |
| `SSO_CLAIM_SUBJECT`          | `id`                                            |                         | OAuth2 唯一标识的字段名。OIDC 固定用 `sub`，这一项不起作用                                             |
| `SSO_OAUTH2_SUBJECT_TYPE`    | `number`                                        | `number`、`string`      | OAuth2 唯一标识的 JSON 类型，只接受约定的那一种                                                        |
| `SSO_CLAIM_USERNAME`         | OIDC `preferred_username`，OAuth2 `username`    |                         | 用户名的字段名                                                                                         |
| `SSO_CLAIM_NAME`             | `name`                                          |                         | 姓名的字段名                                                                                           |
| `SSO_CLAIM_EMAIL`            | `email`                                         |                         | 邮箱的字段名                                                                                           |
| `SSO_CLAIM_DEPARTMENT`       | 不设                                            |                         | 院系代码的字段名；不设时不同步院系                                                                     |
| `SSO_LABEL_ZH`               | `统一身份认证`                                  |                         | 登录按钮上的中文名称                                                                                   |
| `SSO_LABEL_EN`               | `University SSO`                                |                         | 登录按钮上的英文名称                                                                                   |
| `SSO_ALLOW_HTTP`             | `false`                                         | 开关                    | 允许 http 的身份源，只用于开发。`NODE_ENV=production` 时不允许设为 `true`                              |
| `SSO_END_SESSION`            | `true`                                          | 开关                    | 结束本站会话后，尝试向支持退出的 OIDC 身份源发起[退出跳转](sso.md#退出登录)                            |
| `BOOTSTRAP_ADMIN_USERNAMES`  | 空                                              | 列表                    | 这些用户名（不分大小写）每次登录都会被授予校级管理员，统一身份认证和本地密码登录都算。建好管理员后清空 |
| `SESSION_IDLE_MINUTES`       | `720`                                           | 5～43200                | 闲置超时（分钟，最长 30 天）。每次验证会话都使用当前配置，修改后也影响已有会话                         |
| `SESSION_ABSOLUTE_HOURS`     | `168`                                           | 1～2160                 | 登录后最长有效期（小时，最长 90 天）。登录时写入数据库和 Cookie，修改后只影响新会话                    |

校验规则：

- `AUTH_SSO_MODE=oidc` 时必须有 `SSO_ISSUER_URL` 和 `SSO_CLIENT_ID`；
- `AUTH_SSO_MODE=oauth2` 时必须有 `SSO_CLIENT_ID` 和授权、令牌、用户信息三个端点；
- `AUTH_LOCAL_ENABLED=false` 和 `AUTH_SSO_MODE=off` 不能同时出现，至少要有一种登录方式；
- 字段映射的含义和对取值的要求见 [sso.md](sso.md#字段映射)。

**会话有效期。** 闲置期限和绝对期限中任一到期都要重新登录。调短绝对期限不会缩短已有会话的有效期。要让已有会话立即失效，应单独撤销会话。

**更换身份源。** 首次升级到绑定身份源的版本后，原 SSO 用户须重新登录，未完成的登录须重新发起。本地密码会话不受此变化影响。以后修改签发方地址、客户端 ID、回调地址或账号标识映射等绑定配置时，原 SSO 会话在新配置下不可用。切回原配置时，未过期的记录仍可能生效。请按[更换身份源](sso.md#更换身份源)核对账号归属并清理旧会话。

## 邮件

| 变量                     | 默认    | 取值     | 说明                                                                                                      |
| ------------------------ | ------- | -------- | --------------------------------------------------------------------------------------------------------- |
| `MAIL_ENABLED`           | `false` | 开关     | 是否发邮件。关闭时通知只在站内显示                                                                        |
| `SMTP_HOST`              | 不设    |          | 发信服务器，`MAIL_ENABLED=true` 时必填                                                                    |
| `SMTP_TLS_SERVERNAME`    | 不设    | 主机名   | `SMTP_HOST` 写 IP 时，用它校验服务器证书。必须是主机名：写成 IP 或带端口都是配置错误                      |
| `SMTP_PORT`              | `465`   | 1～65535 |                                                                                                           |
| `SMTP_SECURE`            | `true`  | 开关     | `true` 是隐式 TLS（465 端口）；`false` 是先明文连接再 STARTTLS（587 端口）                                |
| `SMTP_REQUIRE_TLS`       | `true`  | 开关     | `SMTP_SECURE=false` 时要求必须升级到 TLS，服务器不支持 STARTTLS 就不发                                    |
| `SMTP_USER`、`SMTP_PASS` | 不设    |          | 发信账号。不设 `SMTP_USER` 时不做认证                                                                     |
| `SMTP_FROM`              | 不设    |          | 发件人，如 `校园资源预约系统 <rooms@example.edu>`，`MAIL_ENABLED=true` 时必填                             |
| `MAIL_RECIPIENT_DOMAINS` | 空      | 列表     | 收件域白名单，子域名也算，开头的 `@` 会去掉；留空不限制。不在名单里的收件人记为“未发送”，测试邮件直接拒绝 |

## 文件和站点

| 变量            | 默认             | 取值            | 说明                                                                                                                      |
| --------------- | ---------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `UPLOAD_DIR`    | `./data/uploads` | 路径            | 资源照片、评价配图和预约附件的目录，相对路径相对于进程的工作目录。镜像里是 `/data/uploads`（`uploads` 数据卷）            |
| `UPLOAD_MAX_MB` | `10`             | 大于 0，最大 50 | 上传文件（资源照片、评价配图、预约附件、CSV 导入）的大小上限，可以是小数。前面的 nginx 的 `client_max_body_size` 要比它大 |
| `WEB_DIST_DIR`  | `apps/web/dist`  | 路径            | 网页构建产物的目录                                                                                                        |
| `METRICS_TOKEN` | 不设             | 至少 16 个字符  | 设置后开启根路径的 `/metrics`，请求要带 `Authorization: Bearer <令牌>`；不设时 `/metrics` 返回 404                        |
| `SITE_NOINDEX`  | `false`          | 开关            | 页面和响应头带 noindex，不让搜索引擎收录。测试站设为 `true`                                                               |

## AI 预约助手

| 变量           | 默认 | 取值               | 说明                                                                                     |
| -------------- | ---- | ------------------ | ---------------------------------------------------------------------------------------- |
| `LLM_BASE_URL` | 不设 | http 或 https 地址 | OpenAI 兼容服务的基址，如 `https://model.example.edu/v1`。程序会追加 `/chat/completions` |
| `LLM_API_KEY`  | 不设 |                    | 接口密钥                                                                                 |
| `LLM_MODEL`    | 不设 |                    | 模型名，要支持工具调用                                                                   |

三项都设置才启用助手，只设了其中一两项是配置错误。启用前请核对[会发送给模型服务商的数据](operations.md#安全)。每人每小时 20 次、全站每小时 300 次的上限是固定的。通过本站额度检查后，上游拒绝或超时仍会占用次数，见[助手排错](operations.md#ai-预约助手)。

## 只给 Compose 用的变量

这些变量供 Compose 自身使用或用于填充 `compose.yaml` 的 `${…}`，应用不直接读取。

| 变量                                           | 默认                     | 说明                                                                                      |
| ---------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`                            | 必填                     | 仅限字母和数字。用于初始化和拼接连接地址。修改时需同步修改数据库用户密码                  |
| `ROOMS_IMAGE`                                  | `rooms:latest`           | 应用镜像。请写明确的版本标签                                                              |
| `POSTGRES_IMAGE`、`CADDY_IMAGE`                | `postgres:18`、`caddy:2` | 数据库和 Caddy 的镜像，可换成镜像站的地址                                                 |
| `API_PUBLISH`                                  | `127.0.0.1:3000`         | api 发布到宿主机的地址，给本机的反向代理用                                                |
| `SITE_ADDRESS`                                 | `localhost`              | Caddy 的站点域名（`--profile edge`）                                                      |
| `HTTP_PUBLISH`、`HTTPS_PUBLISH`                | `80`、`443`              | Caddy 发布的端口                                                                          |
| `IDP_PUBLISH`                                  | `127.0.0.1:3001`         | 模拟身份源发布到宿主机的地址（`--profile dev-idp`）                                       |
| `DB_MEMORY`                                    | `3g`                     | 数据库容器的内存上限                                                                      |
| `DB_SHARED_BUFFERS`、`DB_EFFECTIVE_CACHE_SIZE` | `1GB`、`3GB`             | PostgreSQL 的 `shared_buffers`、`effective_cache_size`                                    |
| `DB_WORK_MEM`、`DB_MAINTENANCE_WORK_MEM`       | `16MB`、`256MB`          | PostgreSQL 的 `work_mem`、`maintenance_work_mem`                                          |
| `DB_MAX_CONNECTIONS`                           | `60`                     | PostgreSQL 的 `max_connections`                                                           |
| `API_MEMORY`、`API_HEAP_MB`                    | `1g`、`512`              | api 容器的内存上限和 V8 堆上限                                                            |
| `WORKER_MEMORY`、`WORKER_HEAP_MB`              | `512m`、`256`            | worker 容器的内存上限和 V8 堆上限                                                         |
| `MIGRATE_MEMORY`                               | `768m`                   | 一次性容器（迁移、命令行、备份打包）的内存上限                                            |
| `IDP_MEMORY`                                   | `128m`                   | 模拟身份源容器的内存上限                                                                  |
| `COMPOSE_PROFILES`、`COMPOSE_PROJECT_NAME`     | 不设                     | Compose 自己的变量：固定启用的 profile（`edge`、`dev-idp`），同一台机器跑第二套时的项目名 |

怎么按机器大小取值见 [deploy.md](deploy.md#资源调整)。

## 备份与恢复脚本

以下变量从执行脚本的 shell 环境读取，写入部署目录的 `.env` 不会设置它们。

- `DOCKER` 指定 `backup.sh` 备份和 `restore.sh` 恢复时使用的 Docker 命令，默认 `docker`，需要 sudo 时设为 `"sudo docker"`。
- `KEEP` 指定 `backup.sh` 在本机保留的备份份数，未设置时保留 14 份。请填写不带前导零的十进制正整数。空值、0 或非数字会在备份前被拒绝。同步模式 `backup.sh --sync` 和 `restore.sh` 都不使用 `KEEP`。

请为每套实例准备专用备份目录。轮转与异机复制的筛选条件及命令见[备份](operations.md#备份)。

## 模拟身份源

`tools/dev-idp` 读这些变量，只用于开发、端到端测试和测试站。

| 变量                    | 默认                      | 说明                                                                   |
| ----------------------- | ------------------------- | ---------------------------------------------------------------------- |
| `DEV_IDP_HOST`          | `127.0.0.1`               | 监听地址。容器里由 `compose.yaml` 设为 `0.0.0.0`                       |
| `DEV_IDP_PORT`          | `3001`                    | 本机监听端口。容器内固定为 `3001`，宿主机端口改 `IDP_PUBLISH`          |
| `DEV_IDP_ISSUER`        | `http://localhost:<端口>` | 公开地址，可带路径前缀。要和 api 的 `SSO_ISSUER_URL` 一致              |
| `DEV_IDP_CLIENT_ID`     | `rooms-dev`               | 与 `SSO_CLIENT_ID` 相同                                                |
| `DEV_IDP_CLIENT_SECRET` | 必填                      | 与 `SSO_CLIENT_SECRET` 相同                                            |
| `DEV_IDP_REDIRECT_URIS` | 必填                      | 允许的回调地址，逗号分隔                                               |
| `DEV_IDP_PASSPHRASE`    | 不设                      | 登录页要输入的访问口令。不设时任何人都能以任何身份登录，测试站必须设置 |
| `DEV_IDP_EMAIL_DOMAIN`  | `example.edu`             | 账号的默认邮箱域名，登录页可以另填邮箱                                 |

## 测试用的变量

| 变量                    | 默认                                            | 说明                                                     |
| ----------------------- | ----------------------------------------------- | -------------------------------------------------------- |
| `TEST_DATABASE_URL`     | `postgres://localhost:5432/postgres`            | `pnpm test` 和 `pnpm e2e` 用来建库、删库的维护库连接     |
| `CAPACITY_DATABASE_URL` | `postgres://localhost:5432/rooms_test_capacity` | `pnpm capacity` 目标库名须匹配 `^rooms_test_[a-z0-9_]+$` |
| `TEST_LOG_LEVEL`        | `silent`                                        | 集成测试里应用的日志级别，排查失败的测试时设为 `debug`   |

请用专用测试实例，先核对 [README](../README.md#测试和检查) 中的删库范围和并行运行限制。容量测试重建数据库前还会核对库名长度、权限和[数据库前提条件](capacity.md)。使用默认值时在终端取消设置对应变量。特别是 `pnpm test` 和 `pnpm capacity`，给测试库地址赋空字符串不会回退到默认值。

## 模板和默认值的差别

两个模板为各自的场景预先填了值。下表中的应用变量删掉或留空后，在没有其他环境变量覆盖时使用程序默认值。部署模板的 Compose 插值变量也有差异，例如 `ROOMS_IMAGE` 示例写的是 `rooms:1.0.0`，删掉或留空时回退到 `rooms:latest`。部署时请显式指定并核对镜像版本。

| 变量                        | 程序默认      | `.env.example`（开发）   | `deploy/env.example`（部署） |
| --------------------------- | ------------- | ------------------------ | ---------------------------- |
| `TRUST_PROXY`               | `loopback`    | `loopback`               | `loopback,uniquelocal`       |
| `AUTH_SSO_MODE`             | `off`         | `oidc`（本机模拟身份源） | `oidc`                       |
| `SSO_ALLOW_HTTP`            | `false`       | `true`                   | 没有这一行                   |
| `SSO_CLAIM_DEPARTMENT`      | 不设          | `department`             | 留空                         |
| `BOOTSTRAP_ADMIN_USERNAMES` | 空            | `admin`                  | 留空                         |
| `MAIL_ENABLED`              | `false`       | `false`                  | `true`                       |
| `DEV_IDP_EMAIL_DOMAIN`      | `example.edu` | `example.edu`            | `example.invalid`（注释里）  |

部署时尤其注意前两行。删掉 `TRUST_PROXY` 后，容器里的 API 只信任回环地址，可能把同一代理后的未登录用户都计在代理或 Docker 网关的地址下。删掉 `AUTH_SSO_MODE` 后，登录页只剩本地密码登录。若同时关闭本地密码登录，配置校验会失败。
