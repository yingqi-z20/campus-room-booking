# 配置参考

本页列出开发、部署和测试用的环境变量。API、worker 和命令行共用 `apps/api/src/config.ts`。预约规则和签到窗口由管理员在后台设置，见[管理员手册](admin.md)。部署时怎么选值见 [deploy.md](deploy.md#配置-env)，统一身份认证见 [sso.md](sso.md)。

## 从哪里读

| 场景           | 来源                                                                                                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 本机开发       | API、worker 的开发脚本、命令行、迁移、演示数据和模拟身份源读取仓库根目录的 `.env`（模板 `.env.example`）。shell 中已导出的变量优先。Vite 的代理目标在启动它的终端设置        |
| Docker 部署    | 部署目录的 `.env`（模板 `deploy/env.example`）。Compose 用它填写 `compose.yaml` 里的 `${…}`，并把整个文件传给 api、worker、migrate 和模拟身份源                              |
| 测试           | `pnpm test`、`pnpm e2e`、`pnpm capacity` 自己生成应用配置。从进程环境读测试库地址和相应的日志选项（见[测试用的变量](#测试用的变量)）                                         |
| 镜像和 Compose | 镜像里已设 `NODE_ENV=production`、`HOST=0.0.0.0`、`PORT=3000`、`UPLOAD_DIR=/data/uploads`；`compose.yaml` 另设 `DATABASE_URL` 和 `NODE_OPTIONS`。这几项不要写进部署的 `.env` |

通用规则：

- 空值（`KEY=`）等同于未设置，使用默认值；
- 开关写 `true` 或 `false`，也接受 `1`/`0`、`yes`/`no`、`on`/`off`，不分大小写；
- 列表用英文逗号分隔，两端的空白会去掉；
- API、worker 和命令行启动时校验下表中的格式、范围和必填组合。校验失败会打印 `Invalid configuration:`、变量名和原因，退出码为 78。

Docker 部署中，数据库就绪后先运行 `migrate`。它失败时查看 `docker compose logs migrate`，区分配置格式错误、数据库连接错误和迁移错误。迁移成功后，如果 API 或 worker 启动失败，查看 `docker compose logs api worker`。例如，`TRUST_PROXY` 中的 IP、CIDR 和预设名称在 API 创建 HTTP 服务时才解析，拼错预设名称会在 API 日志中出现 `invalid IP address`。

下面各表的“默认”是程序里的默认值。两个模板里写的值和它不同的，见[模板和默认值的差别](#模板和默认值的差别)。

## 基础

| 变量                    | 默认            | 取值                                                         | 说明                                                                                                                                                            |
| ----------------------- | --------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`              | `development`   | `development`、`test`、`production`                          | 镜像里是 `production`。`production` 时 `APP_BASE_URL` 必须是 https，且不允许 `SSO_ALLOW_HTTP=true`                                                              |
| `APP_BASE_URL`          | 必填            | http 或 https 地址                                           | 对外访问地址，可带子路径（如 `https://example.edu/rooms`），不能带查询串和 `#` 片段，末尾的斜杠会去掉。路由、Cookie、登录回调、邮件里的链接和来源检查都以它为准 |
| `HOST`                  | `127.0.0.1`     |                                                              | api 监听的地址                                                                                                                                                  |
| `PORT`                  | `3000`          | 1～65535                                                     | api 监听的端口                                                                                                                                                  |
| `TRUST_PROXY`           | `loopback`      | 见下                                                         | 信任哪些反向代理传来的 `X-Forwarded-For`、`X-Forwarded-Proto`                                                                                                   |
| `RATE_LIMIT_PER_MINUTE` | `600`           | 0～100000                                                    | 每个用户（未登录时按地址）每分钟的请求上限，0 为不限。登录接口另有固定的限制，不受它影响（[operations.md](operations.md#登录)）                                 |
| `CAMPUS_TZ`             | `Asia/Shanghai` | IANA 时区名                                                  | 校区时区。第一次迁移时写进数据库，之后启动时核对，不一致就拒绝启动，**不能再改**                                                                                |
| `DEFAULT_LOCALE`        | `zh-CN`         | `zh-CN`、`en`                                                | 请求的 `Accept-Language` 里没有系统支持的语言时用的语言                                                                                                         |
| `LOG_LEVEL`             | `info`          | `fatal`、`error`、`warn`、`info`、`debug`、`trace`、`silent` | 日志级别                                                                                                                                                        |

本机开发时，Vite 用进程环境变量 `VITE_API_PROXY` 指定 API 地址，默认 `http://127.0.0.1:3000`。例如，根目录 `.env` 把 `PORT` 改为 `3100` 后，在仓库根目录执行 `VITE_API_PROXY=http://127.0.0.1:3100 pnpm dev`。浏览器仍通过 `http://localhost:5173` 访问网页。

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
| `DATABASE_URL`      | 必填 |        | PostgreSQL 18 的连接地址。Docker 部署里由 `compose.yaml` 用 `POSTGRES_PASSWORD` 拼出，不用自己写                         |
| `DATABASE_POOL_MAX` | `10` | 2～200 | 每个 api 进程的连接池上限。worker 的连接池取它和 5 之中较小的值，另有 1 个监听连接。总数要小于数据库的 `max_connections` |

## 登录

| 变量                         | 默认                                            | 取值                    | 说明                                                                                                   |
| ---------------------------- | ----------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------ |
| `AUTH_LOCAL_ENABLED`         | `true`                                          | 开关                    | 应急管理员的本地密码登录                                                                               |
| `AUTH_SSO_MODE`              | `off`                                           | `off`、`oidc`、`oauth2` | 统一身份认证的协议                                                                                     |
| `SSO_ISSUER_URL`             | 不设                                            | http 或 https 地址      | OIDC 的签发方地址，`oidc` 时必填                                                                       |
| `SSO_INTERNAL_ISSUER_URL`    | 不设                                            | http 或 https 地址      | 服务端访问身份源时把 `SSO_ISSUER_URL` 之下的地址改写到这里（容器网络内的地址）                         |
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
| `SSO_END_SESSION`            | `true`                                          | 开关                    | 退出时同时退出统一身份认证（OIDC，身份源支持时）                                                       |
| `BOOTSTRAP_ADMIN_USERNAMES`  | 空                                              | 列表                    | 这些用户名（不分大小写）每次登录都会被授予校级管理员，统一身份认证和本地密码登录都算。建好管理员后清空 |
| `SESSION_IDLE_MINUTES`       | `720`                                           | 5～43200                | 闲置多久后要重新登录（分钟，最长 30 天）                                                               |
| `SESSION_ABSOLUTE_HOURS`     | `168`                                           | 1～2160                 | 一次登录最长保持多久（小时，最长 90 天）                                                               |

校验规则：

- `AUTH_SSO_MODE=oidc` 时必须有 `SSO_ISSUER_URL` 和 `SSO_CLIENT_ID`；
- `AUTH_SSO_MODE=oauth2` 时必须有 `SSO_CLIENT_ID` 和授权、令牌、用户信息三个端点；
- `AUTH_LOCAL_ENABLED=false` 和 `AUTH_SSO_MODE=off` 不能同时出现，至少要有一种登录方式；
- 字段映射的含义和对取值的要求见 [sso.md](sso.md#字段映射)。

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

三项都设置才启用助手；只设了其中一两项是配置错误。每人每小时 20 次、全站每小时 300 次的上限是固定的，不能配置。

## 只给 Compose 用的变量

这些变量只出现在 `compose.yaml` 的 `${…}` 里，应用不读。

| 变量                                           | 默认                     | 说明                                                                                      |
| ---------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`                            | 必填                     | 数据库口令，只用字母和数字。只在数据库第一次初始化时生效                                  |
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

怎么按机器大小取值见 [deploy.md](deploy.md#资源调整)。`backup.sh` 和 `restore.sh` 另外读 shell 环境里的 `DOCKER`（docker 命令，需要 sudo 时设为 `"sudo docker"`）和 `KEEP`（保留的备份份数，默认 14）。

## 模拟身份源

`tools/dev-idp` 读这些变量，只用于开发、端到端测试和测试站。

| 变量                    | 默认                      | 说明                                                                   |
| ----------------------- | ------------------------- | ---------------------------------------------------------------------- |
| `DEV_IDP_HOST`          | `127.0.0.1`               | 监听地址。容器里由 `compose.yaml` 设为 `0.0.0.0`                       |
| `DEV_IDP_PORT`          | `3001`                    | 监听端口                                                               |
| `DEV_IDP_ISSUER`        | `http://localhost:<端口>` | 公开地址，可带路径前缀。要和 api 的 `SSO_ISSUER_URL` 一致              |
| `DEV_IDP_CLIENT_ID`     | `rooms-dev`               | 与 `SSO_CLIENT_ID` 相同                                                |
| `DEV_IDP_CLIENT_SECRET` | 必填                      | 与 `SSO_CLIENT_SECRET` 相同                                            |
| `DEV_IDP_REDIRECT_URIS` | 必填                      | 允许的回调地址，逗号分隔                                               |
| `DEV_IDP_PASSPHRASE`    | 不设                      | 登录页要输入的访问口令。不设时任何人都能以任何身份登录，测试站必须设置 |
| `DEV_IDP_EMAIL_DOMAIN`  | `example.edu`             | 账号的默认邮箱域名，登录页可以另填邮箱                                 |

## 测试用的变量

| 变量                    | 默认                                            | 说明                                                    |
| ----------------------- | ----------------------------------------------- | ------------------------------------------------------- |
| `TEST_DATABASE_URL`     | `postgres://localhost:5432/postgres`            | `pnpm test` 和 `pnpm e2e` 用来建库、删库的维护库连接    |
| `CAPACITY_DATABASE_URL` | `postgres://localhost:5432/rooms_test_capacity` | `pnpm capacity` 的目标库，库名必须以 `rooms_test_` 开头 |
| `TEST_LOG_LEVEL`        | `silent`                                        | 集成测试里应用的日志级别，排查失败的测试时设为 `debug`  |

这些命令会删除和重建数据库，范围见 [README](../README.md#测试和检查)。

## 模板和默认值的差别

两个模板为各自的场景预先填了值。把模板里的某一行删掉或留空，生效的是上文的程序默认值，而不是模板里原来的值。

| 变量                        | 程序默认      | `.env.example`（开发）   | `deploy/env.example`（部署） |
| --------------------------- | ------------- | ------------------------ | ---------------------------- |
| `TRUST_PROXY`               | `loopback`    | `loopback`               | `loopback,uniquelocal`       |
| `AUTH_SSO_MODE`             | `off`         | `oidc`（本机模拟身份源） | `oidc`                       |
| `SSO_ALLOW_HTTP`            | `false`       | `true`                   | 没有这一行                   |
| `SSO_CLAIM_DEPARTMENT`      | 不设          | `department`             | 留空                         |
| `BOOTSTRAP_ADMIN_USERNAMES` | 空            | `admin`                  | 留空                         |
| `MAIL_ENABLED`              | `false`       | `false`                  | `true`                       |
| `DEV_IDP_EMAIL_DOMAIN`      | `example.edu` | `example.edu`            | `example.invalid`（注释里）  |

部署时最容易出错的是前两行：删掉 `TRUST_PROXY` 后，容器里的 api 只信任回环地址，所有请求的客户端地址都成了 Docker 网关，按地址的限流会把所有未登录的人算在一起；删掉 `AUTH_SSO_MODE` 后，登录页只剩应急管理员的密码登录。
