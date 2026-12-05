# 部署

用 Docker Compose 把空间预约系统部署到一台服务器上。各环境通过 `.env` 配置部署参数。日常运维（备份、恢复、日志、监控、排错）见 [operations.md](operations.md)，对接学校统一身份认证见 [sso.md](sso.md)。

## 组成

一个镜像里有 API（含网页）、后台进程（worker）、命令行和测试用的模拟身份源。`deploy/compose.yaml` 起这些容器：

| 服务      | 作用                                                                               | 默认内存上限 |
| --------- | ---------------------------------------------------------------------------------- | -----------: |
| `db`      | PostgreSQL 18                                                                      |        3 GiB |
| `migrate` | 每次 `up` 时执行待应用的数据库迁移，完成后退出；`api` 和 `worker` 等它成功后才启动 |      768 MiB |
| `api`     | 网页和接口，容器内端口 3000                                                        |        1 GiB |
| `worker`  | 后台任务：发邮件、处理过期申请、爽约判定、清理过期数据                             |      512 MiB |
| `caddy`   | 可选（`--profile edge`）：入口，自动申请 HTTPS 证书                                |      256 MiB |
| `dev-idp` | 可选（`--profile dev-idp`）：模拟统一身份认证，**只用于测试环境**                  |      128 MiB |

数据在数据卷里：`db`（数据库）、`uploads`（房间照片）、`caddy-data` 和 `caddy-config`（证书）。卷名带项目名前缀，如 `rooms_db`。`docker compose down -v` 会删掉这些卷，生产环境不要用 `-v`。

## 准备

- Linux 服务器，x86-64 或 arm64。默认资源按 **2 核、8 GiB** 设定；机器更小时按[资源调整](#资源调整)调低。
- Docker Engine 至少 25.0，Docker Compose 插件至少 2.20.2。分别用 `docker version` 的 Server 一栏和 `docker compose version` 核对版本。两个最低版本都是健康检查使用 `start_interval` 所需的。[Docker 健康检查规范](https://docs.docker.com/reference/compose-file/workload-spec/#healthcheck)
- 时钟同步（NTP）。系统里的"现在"取自数据库所在机器的时钟，签到窗口、申请过期都依赖它。
- 网络：OIDC 登录要求服务器能访问发现文档和令牌端点，使用用户信息时还要能访问发现文档声明的 UserInfo 端点。OAuth2 登录需要访问登记的令牌和用户信息端点。浏览器要能访问授权端点。开启发信或 AI 预约助手时，还需分别连通 SMTP 服务器或大模型接口。对外只需要 443（用 Caddy 时另加 80）。
- 域名：建议给系统一个独立域名，如 `rooms.example.edu`；也可以放在已有站点的子路径下，如 `https://example.edu/rooms`（安全上的差别见 [operations.md](operations.md#安全)）。

## 获取镜像

在有源码的机器上构建：

```bash
docker build -t rooms:1.0.0 .
```

服务器是另一种架构时（如在 ARM 的 Mac 上为 x86 服务器构建）：

```bash
docker buildx build --platform linux/amd64 -t rooms:1.0.0 .
```

构建步骤都在本机架构上执行，目标架构的原生模块由 pnpm 直接下载，最后一层只复制文件，不需要 QEMU 模拟。用 `docker-container` 驱动的 builder 时加 `--load`，镜像才会进入本机的镜像列表。

拉不到 Docker Hub 时，基础镜像换成任意一个官方镜像的镜像站：

```bash
docker build --build-arg REGISTRY=public.ecr.aws/docker/library -t rooms:1.0.0 .
```

构建时还要能访问 npm 仓库。服务器自己不能构建、也拉不到镜像时，在别的机器上构建好再传过去：

```bash
docker save rooms:1.0.0 | gzip | ssh user@server 'gunzip | docker load'
```

数据库和 Caddy 的镜像也可以这样传；或者在 `.env` 里把 `POSTGRES_IMAGE`、`CADDY_IMAGE` 换成镜像站的地址（如 `public.ecr.aws/docker/library/postgres:18`）。服务器上的 Docker 需要 sudo 时，命令里写 `sudo docker load`。

镜像标签用版本号或日期（如 `rooms:1.0.0`、`rooms:2026.12.04`），不要只用 `latest`：回滚时要知道换回哪一个。`.gitlab-ci.yml` 在打标签和默认分支的流水线里有一个默认不跑的手动任务 `build-image`，点运行后构建镜像并推送到项目的容器镜像库（需要能跑 Docker-in-Docker 的特权 Runner）；服务器 `docker login` 后，把 `ROOMS_IMAGE` 设为那里的地址即可。

## 部署目录

服务器上建一个目录（下文用 `/srv/rooms`），放这几个文件：

| 文件           | 来源                               |
| -------------- | ---------------------------------- |
| `compose.yaml` | `deploy/compose.yaml`              |
| `Caddyfile`    | `deploy/Caddyfile`（用 Caddy 时）  |
| `.env`         | `deploy/env.example`，权限设为 600 |
| `backup.sh`    | `deploy/backup.sh`                 |
| `restore.sh`   | `deploy/restore.sh`                |

```bash
ssh user@server 'sudo install -d -o "$USER" -m 750 /srv/rooms'
scp deploy/compose.yaml deploy/Caddyfile deploy/backup.sh deploy/restore.sh user@server:/srv/rooms/
scp deploy/env.example user@server:/srv/rooms/.env
ssh user@server 'cd /srv/rooms && chmod 600 .env && chmod 755 backup.sh restore.sh'
```

以后的命令都在这个目录里执行。Compose 项目名固定为 `rooms`（`compose.yaml` 里的 `name`），和目录名无关；同一台机器上要跑第二套时，在它的 `.env` 里设 `COMPOSE_PROJECT_NAME`，并换掉发布的端口。`COMPOSE_PROFILES` 也可以写进 `.env`，如 `COMPOSE_PROFILES=edge`，之后直接 `docker compose up -d` 就会带上 Caddy。

## 配置 .env

`.env` 同时用于两件事：Compose 用它填写 `compose.yaml` 里的 `${…}`，并把它整体传给应用容器。空值等同于未设置；值里有空格、`$`、`#` 时用单引号括起来，如 `SMTP_FROM='空间预约系统 <rooms@example.edu>'`。

口令和令牌用随机值：

```bash
openssl rand -hex 24
```

最重要的几项如下。全部变量的默认值、取值范围和校验规则见[配置参考](config.md)。

| 变量                                             | 说明                                                                                                                                                                                                                          |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`                              | 必填，只用字母和数字。只在数据库第一次初始化时生效；之后再改，要同时在数据库里改这个用户的密码，否则 api 连不上数据库                                                                                                         |
| `APP_BASE_URL`                                   | 对外访问地址，必须是 https，可以带子路径。路由、Cookie、登录回调、邮件里的链接都以它为准；改了要同时改身份源登记的回调地址                                                                                                    |
| `CAMPUS_TZ`                                      | 学校所在时区，默认 `Asia/Shanghai`。第一次启动时写进数据库，**之后不能再改**                                                                                                                                                  |
| `TRUST_PROXY`                                    | 信任哪些反向代理传来的客户端地址。模板里是 `loopback,uniquelocal`，适合 Caddy 或本机的 nginx；代理在别的机器上时改为它的地址。不设时程序只信任 `loopback`，容器里收到的请求来自 Docker 网关，客户端地址就会全部记成网关的地址 |
| `AUTH_SSO_MODE`、`SSO_*`                         | 统一身份认证，见 [sso.md](sso.md)                                                                                                                                                                                             |
| `BOOTSTRAP_ADMIN_USERNAMES`                      | 首批校级管理员的用户名，逗号分隔。这些人每次登录（统一身份认证或本地密码）都会被授予校级管理员，建好管理员后清空                                                                                                              |
| `AUTH_LOCAL_ENABLED`                             | 应急管理员的密码登录，默认开启                                                                                                                                                                                                |
| `MAIL_ENABLED`、`SMTP_*`                         | 发信。465 端口用 `SMTP_SECURE=true`；587 端口用 `SMTP_SECURE=false`，此时默认要求 STARTTLS（`SMTP_REQUIRE_TLS`）。服务器证书要和 `SMTP_HOST` 对得上                                                                           |
| `SMTP_TLS_SERVERNAME`                            | 只在 `SMTP_HOST` 必须写 IP 时用：填服务器证书上的主机名（不能是 IP，也不能带端口），证书照常校验。见下文[测试邮件](#测试邮件)                                                                                                 |
| `SMTP_FROM`                                      | 发件人，`MAIL_ENABLED=true` 时必填                                                                                                                                                                                            |
| `MAIL_RECIPIENT_DOMAINS`                         | 收件域白名单，逗号分隔，子域名也算；留空不限制                                                                                                                                                                                |
| `METRICS_TOKEN`                                  | 设置后开启 `/metrics`（至少 16 个字符），见 [operations.md](operations.md#监控)                                                                                                                                               |
| `SITE_NOINDEX`                                   | 测试环境可设为 `true`：页面和响应头带 noindex                                                                                                                                                                                 |
| `UPLOAD_MAX_MB`                                  | 房间照片和 CSV 导入的大小上限，默认 10                                                                                                                                                                                        |
| `RATE_LIMIT_PER_MINUTE`                          | 每人（未登录时按地址）每分钟的请求上限，默认 600，0 为不限                                                                                                                                                                    |
| `SESSION_IDLE_MINUTES`、`SESSION_ABSOLUTE_HOURS` | 闲置多久、最长多久后要重新登录，默认 720 分钟、168 小时                                                                                                                                                                       |
| `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`       | AI 预约助手（OpenAI 兼容接口），三项都设置才启用                                                                                                                                                                              |
| `ROOMS_IMAGE`、`POSTGRES_IMAGE`、`CADDY_IMAGE`   | 镜像                                                                                                                                                                                                                          |
| `API_PUBLISH`                                    | api 发布到宿主机的地址，默认 `127.0.0.1:3000`，给本机的反向代理用。不要改成对外的地址                                                                                                                                         |
| `SITE_ADDRESS`、`HTTP_PUBLISH`、`HTTPS_PUBLISH`  | Caddy 的域名和端口                                                                                                                                                                                                            |
| `DATABASE_POOL_MAX`                              | api 的数据库连接上限，默认 10。worker 的连接池取这一项和 5 之中较小的值，另有 1 个等邮件通知的监听连接                                                                                                                        |
| `DEFAULT_LOCALE`、`LOG_LEVEL`                    | 默认语言（`zh-CN` 或 `en`）、日志级别（默认 `info`）                                                                                                                                                                          |

启动前在部署目录运行 `docker compose config --quiet`。这会检查 Compose 文件、变量插值和必填的数据库口令。若 `POSTGRES_PASSWORD` 留空，Compose 会在创建容器前报错，可按终端提示修改 `.env`。

Compose 检查通过后，`docker compose up -d` 启动迁移。若应用配置校验失败（如启用了邮件却漏填 `SMTP_FROM`），`migrate` 以退出码 78 退出，`api` 和 `worker` 等待迁移成功。运行 `docker compose logs migrate`，查看 `Invalid configuration:` 后列出的变量和原因。改好后用相同的 profile 再执行 `up -d`。

## 登记统一身份认证

请身份源管理员登记一个客户端：

- 回调地址使用 `<APP_BASE_URL>/api/v1/auth/sso/callback`，例如 `https://rooms.example.edu/api/v1/auth/sso/callback`。身份源通过 GET 查询参数返回授权码和 `state`。
- 退出后返回的地址（支持单点退出时）：`<APP_BASE_URL>/`。

拿到客户端 ID 和密钥后填进 `.env`。要问清楚的其他事项和声明映射见 [sso.md](sso.md)。

## 入口

二选一。

### Caddy

适合这台服务器直接对外的情况。在 `.env` 里把 `SITE_ADDRESS` 设为站点域名，将域名解析到这台机器，并从外网开放 80 和 443。先在部署目录用生产镜像校验实际挂载的 `Caddyfile`。

```bash
docker compose --profile edge run --rm --no-deps --entrypoint caddy caddy \
  validate --config /etc/caddy/Caddyfile --adapter caddyfile
```

校验成功后启动入口，由 Caddy 自动申请和续期证书。

```bash
docker compose --profile edge up -d
```

Caddy 把整个站点转发给 api，站点在子路径时也一样，路径由 api 处理；`/metrics` 一律返回 404，不经入口对外。只有校内网能访问、申请不到公网证书时，用学校的证书配置已有的 nginx 等反向代理更简单。

### 已有的 nginx

服务器上已经有 nginx（例如站点放在已有域名的子路径下）时，参照 `deploy/nginx/rooms.conf`，把其中的 `location` 放进对应的 `server { … }`，或存成单独的文件再 `include`。示例里的每一行都有用：

- 路径和 `APP_BASE_URL` 一致：`APP_BASE_URL=https://example.edu/rooms` 对应 `location ^~ /rooms/`；
- `^~`：同一个 `server` 里有正则 `location`（如按扩展名缓存静态文件的 `location ~* \.(js|css)$`）时，`/rooms/` 下的请求不再被它截走，否则网页的脚本和样式会出错；
- `proxy_pass http://127.0.0.1:3000;` 不带路径，原样转发 `/rooms/…`，前缀由 api 处理，不要去掉；
- `location = /rooms { return 308 /rooms/…; }`：有人输入不带末尾斜杠的地址时转到 `/rooms/`。没有这一条，`/rooms` 不会被转发给 api，落到 `server` 里的其他规则上；
- `proxy_set_header X-Forwarded-For $remote_addr;`：nginx 是最外层的代理时只传客户端的地址，不把客户端自带的 `X-Forwarded-For` 接着往后传。`TRUST_PROXY` 信任所有私有地址，接着传的话，校园网里用私有地址上网的人就能借这个头冒充别的地址，绕过按地址的登录限制，也会让操作日志里的地址不准。nginx 前面还有学校的负载均衡等代理时，由最外层的代理改写这个头，这里改用 `$proxy_add_x_forwarded_for`；那个代理不是私有地址时，把它的地址加进 `TRUST_PROXY`；
- `client_max_body_size` 比 `UPLOAD_MAX_MB` 大一些（示例为 12m），否则上传照片、导入 CSV 会被 nginx 以 413 拒绝；
- `proxy_read_timeout 120s`：AI 预约助手的一次回答可能要几十秒；
- `expires off;`：`server` 里设了 `expires`（如 `expires 1d`）时，nginx 会把接口响应的 `Cache-Control: no-store` 改写成 `max-age=86400`，浏览器就会把登录状态、预约列表这些接口数据缓存一天；
- 站点不在子路径、整站转发（`location /`）时，另加 `location = /metrics { return 404; }`。

网页打开是空白、浏览器报 `ERR_INCOMPLETE_CHUNKED_ENCODING` 时，多半是 nginx 写不了代理临时文件，见 [operations.md](operations.md#网页)。

改完先检查再生效：

```bash
sudo nginx -t && sudo nginx -s reload
```

## 首次启动

```bash
cd /srv/rooms
docker compose up -d          # 用 Caddy 时：docker compose --profile edge up -d
docker compose ps -a
docker compose logs migrate
```

第一次启动时 `migrate` 建表，日志里是"已应用 N 个迁移"，然后以退出码 0 结束；`db`、`api`、`worker` 随后显示 `healthy`（本机演练里整套约 10 秒就绪）。

### 应急管理员

应急管理员是本地账号，在统一身份认证出问题时登录后台用。用一个身份源**不会发放**的用户名，如 `ops-admin`：同名的账号设了密码后，就不能再通过统一身份认证登录（会提示"用户名已被其他账号占用"）。用户名是 1～64 位字母、数字或 `. _ @ + -`，保存为小写。

```bash
docker compose run --rm migrate node src/cli.ts admin:create ops-admin
```

命令创建校级管理员，并打印一个随机密码，只显示一次。也可从标准输入传入自选密码。密码长度为 12–256 个 Unicode 码点，例如 `A`、`中`、`😀` 各算一个码点。忽略大小写后至少有 5 种不同字符。自选密码时请避开用户名及其大小写变体。

```bash
docker compose run --rm -T migrate node src/cli.ts admin:create ops-admin --password-stdin < 密码文件
```

`--name 显示名称` 指定新建账号的姓名，默认“系统管理员”。

对已有的应急账号再执行一次，就是重置密码，并让它在所有设备上退出登录。重置同时会重新启用这个账号、补回校级管理员身份（在后台停用或降级过的也一样）。重置不清除登录失败的计数：因为输错密码被暂停时，仍要等满 15 分钟。登录入口是登录页的"应急管理员登录"。密码交给专人保管，不要和日常账号混用。

命令按用户名找账号，执行前先核对用户名：

- 用户名属于已经用统一身份认证登录过的账号时，命令拒绝执行，提示另选用户名；
- 用户名属于导入或在后台新建、**还没登录过**的账号时，命令不会提示，直接给它设密码并授予校级管理员。这个人之后就不能用统一身份认证登录了（"用户名已被其他账号占用"），后台也去不掉密码，要在数据库里处理（见 [sso.md](sso.md#账号怎么对上)）。

### 首批管理员

两种做法：

1. 在 `.env` 里设 `BOOTSTRAP_ADMIN_USERNAMES=张三的用户名,李四的用户名`，`docker compose up -d` 后他们用统一身份认证登录即成为校级管理员。建好后清空这一项再 `docker compose up -d`：名单里的人每次登录都会重新获得校级管理员，在后台撤掉也没用。
2. 用应急管理员登录，在后台"用户"里给已登录过或已导入的用户授予管理员身份。

校级管理员再在后台把院系管理员、房间管理员分配下去（权限说明见 [architecture.md](architecture.md#权限)）。

### 导入基础数据

后台"目录与学期"里先建校区、楼宇、院系、设施标签和学期，"开放时段模板"里建好模板，再在"批量导入"里导入用户和房间：

- 先下载模板文件，填好后上传，系统逐行检查并预览：新增、更新、不变各多少，哪一行哪一列有错。全部无误才能导入；导入作为一个整体完成，要么全部写入，要么都不写入；
- 用户按账号匹配，房间按编号匹配。更新已有房间请沿用原编号的大小写，避免与其他房间混淆。没有匹配项时新建，空白单元格保留已有记录的原值。每个文件最多 5000 行。[批量导入说明](admin.md#批量导入)
- 只有校级管理员能导入用户。新建时必填账号和姓名，可选邮箱、电话和院系。账号要与身份源给的用户名一致，首次统一身份认证登录时据此匹配。
- 新建房间必填**房间编号、名称、楼宇、院系、容量、开放时段模板**。可选英文名称、校区、楼层、简介和标签。规则和签到设置采用“系统设置”里的新房间默认值。院系管理员可导入自己管理的院系的房间。
- 校区、楼宇、院系和标签可填目录里已有的编号、中文名或英文名。楼宇重名时用校区区分。多个标签用 `|`、分号、顿号或中文逗号分隔；用英文逗号分隔时，整个单元格要加双引号（如 `"投影,白板"`），否则会被当成两列。模板填写最新未归档版本的中文名或英文名，选择全校模板或房间所属院系的模板，名称须能唯一匹配。模板列只在新建房间时使用：已有房间这一列填了也不生效，预览里不会提示，更换模板须去“排期调整”。
- 第一行是列名，中英文均可（如“学号”“姓名”“邮箱”“院系”，“房间编号”“校区”“容量”“开放时段模板”）。认不出的列名不算错误，预览里只提示“以下列未能识别，将被忽略”，那一列的内容不导入，列名写错时留意这条提示。CSV 支持 UTF-8、带 BOM 的 UTF-16，以及 GB18030（含 GBK）。

例如，在已有演示目录的环境，以校级管理员上传下面的 CSV。若 `JX-601` 尚未使用，预览应显示新增一间房。生产站请换成自己目录中的楼宇、院系和模板。

```csv
房间编号,名称,楼宇,院系,容量,开放时段模板
JX-601,教学楼研讨室,jx,cs,12,标准课时
```

### 测试邮件

用校级管理员登录，后台"运行状态"→"发送测试邮件"。收件人留空则发给自己。测试邮件由 api 当场发出，不经过 worker 的发信队列；收件人不在 `MAIL_RECIPIENT_DOMAINS` 里会被拒绝；每人每小时最多 10 封。发送失败时页面只提示"外部服务暂时不可用"，SMTP 服务器的具体回应在 api 的日志里：

```bash
docker compose logs api | grep 'test mail failed'
```

发信时先直接查 DNS 找 `SMTP_HOST` 的地址，查得到就不看 `/etc/hosts` 和 Compose 的 `extra_hosts`。发信服务器从容器里只能用 IP 访问时（例如它就在这台机器上，而域名解析到的公网地址从容器里连不通，日志里是 `ETIMEDOUT`），`SMTP_HOST` 写 IP，`SMTP_TLS_SERVERNAME` 写服务器证书上的主机名，证书照常校验：

```dotenv
SMTP_HOST=192.0.2.25
SMTP_TLS_SERVERNAME=smtp.example.edu
```

`SMTP_TLS_SERVERNAME` 只能是主机名，写成 IP 或"主机:端口"是配置错误，容器会以退出码 78 退出。

## 上线检查

在部署目录执行以下两行，从运行中的 api 取得公开地址。站点挂在 `/rooms` 时，`site_base` 含此前缀，`site_origin` 只含协议、主机名和端口。

```bash
site_base=$(docker compose exec -T api node -p 'process.env.APP_BASE_URL.replace(/\/+$/, "")')
site_origin=$(docker compose exec -T api node -p 'new URL(process.env.APP_BASE_URL).origin')
```

- [ ] `curl -fsS "$site_base/readyz"` 返回 `{"ok":true}`。
- [ ] 浏览器打开 `$site_base/` 能看到预约系统首页。`curl -fsSI "$site_base/"` 返回 200。`SITE_NOINDEX=true` 时，响应含 `x-robots-tag: noindex, nofollow`。设为 `false` 时，应用不添加此响应头。
- [ ] 启用统一身份认证时，用学校账号登录，核对“个人设置”里的姓名、邮箱和所属院系是否与本站映射一致。
- [ ] 启用本地密码登录时，用已创建的应急管理员账号登录。
- [ ] “运行状态”显示后台进程“正常运行”。
- [ ] 用申请人账号提交一场需审批的预约。管理员批准后，申请人能看到该场的“已批准”状态和对应站内通知。
- [ ] 启用邮件时，确认能收到测试邮件，并用开启审批结果邮件、邮箱在允许域内的账号验证上一步。邮件汇总窗口约 1 分钟，到实际收件箱核对批准明细的房间、日期与起止时间。
- [ ] 使用本项目 Caddy 或整站转发的 nginx 时，`curl -sS -o /dev/null -w '%{http_code}\n' "$site_origin/metrics"` 返回 404。共用域名、nginx 只转发子路径时，查看 `sudo nginx -T` 的生效配置，确认只有约定的子路径转到预约 api，根路径 `/metrics` 没有转到它。根路径可属于同域的其他应用。`$site_base/metrics` 在子路径部署下可能返回预约系统的网页。内部采集器应直连 api 端口的 `/metrics`（见[监控](operations.md#监控)）。
- [ ] 执行 `./backup.sh`，用 `./restore.sh --drill` 加上输出的快照目录，确认“行数一致”“照片引用核对通过”和“演练完成”。确认已配置定时备份。[运维手册](operations.md#备份)
- [ ] `BOOTSTRAP_ADMIN_USERNAMES` 已清空；`.env` 的权限是 600。

## 资源调整

Compose 的默认资源配置面向 2 核、8 GiB 的部署。可在 `.env` 中按可用内存、连接数和负载调整。

| 变量                      | 默认（2 核 8 GiB） | 说明                                                       |
| ------------------------- | -----------------: | ---------------------------------------------------------- |
| `DB_MEMORY`               |                 3g | 数据库容器的内存上限，含它读文件用的页缓存                 |
| `DB_SHARED_BUFFERS`       |                1GB | 约为 `DB_MEMORY` 的 1/4～1/3                               |
| `DB_EFFECTIVE_CACHE_SIZE` |                3GB | 给查询规划器的估计，约等于 `DB_MEMORY`                     |
| `DB_WORK_MEM`             |               16MB | 每个排序、哈希操作                                         |
| `DB_MAINTENANCE_WORK_MEM` |              256MB | 建索引、清理                                               |
| `DB_MAX_CONNECTIONS`      |                 60 | 不少于 api 连接池 + worker 的 6 个 + 命令行和备份的余量    |
| `DATABASE_POOL_MAX`       |                 10 | api 的连接池                                               |
| `API_MEMORY`              |                 1g | api 容器                                                   |
| `API_HEAP_MB`             |                512 | api 的 V8 堆上限（`--max-old-space-size`），约为容器的一半 |
| `WORKER_MEMORY`           |               512m | worker 容器                                                |
| `WORKER_HEAP_MB`          |                256 | worker 的 V8 堆上限                                        |
| `MIGRATE_MEMORY`          |               768m | 一次性容器：迁移、`admin:create`、`seed:demo`、备份打包    |
| `IDP_MEMORY`              |               128m | 模拟身份源（可选服务）                                     |

V8 堆只是 Node 进程内存的一部分，代码、缓冲区和原生模块另算，所以堆上限要明显低于容器上限。Caddy 固定 256 MiB。

在目标配置下运行代表性负载，比较容器内存峰值、OOM 事件和请求延迟。数据库容器的内存用量包含页缓存。[容量抽查](capacity.md#内存)

## 演示账号

演示环境可在空库执行以下命令。

```bash
docker compose run --rm migrate node src/cli.ts seed:demo
```

两个校区、14 间房、四个院系（`cs`、`phys`、`library`、`arts`），过去四周（28 天）的预约、签到记录和评价，以及接下来的一些预约。演示数据只能灌入空库：已有房间、时段模板或预约时命令拒绝执行，只建了应急管理员不算。演示角色在模拟身份源的登录页上选择。

| 账号            | 身份                                                    |
| --------------- | ------------------------------------------------------- |
| `demo.admin`    | 校级管理员                                              |
| `demo.cs`       | 计算机学院的院系管理员                                  |
| `demo.library`  | 房间管理员，管理图书馆的研讨间和报告厅                  |
| `demo.teacher`  | 物理学院教师，管理物理研讨室 KJ-402 和物理会议室 KJ-410 |
| `demo.student1` | 计算机学院学生                                          |
| `demo.student2` | 物理学院学生                                            |
| `demo.student3` | 艺术学院学生                                            |
| `demo.student4` | 计算机学院学生，爽约多次，会被限制预约（见下）          |

演示数据只写入 `demo.student4` 错过签到的场次，不直接写爽约和限制。worker 第一次做爽约判定（启动后一分钟内）时把这些场次记为爽约，并按默认规则限制他预约，他同时会收到相应的通知。

## 本机演练

`deploy/smoke/run.sh` 在本机启动 Caddy、模拟身份源和假邮件服务器，灌入演示数据，跑预约流程并报告各容器的内存。站点挂在 `/rooms`，证书由本地 CA 签发。演练加载专用的 `deploy/smoke/Caddyfile`。变更生产入口后，在部署目录单独执行 [Caddy 配置校验](#caddy)。

```bash
docker build -t rooms:local .
deploy/smoke/run.sh            # 相当于 up、test、stats
```

分步执行：`up`（生成 `deploy/out/smoke/.env`，启动并等待就绪，空库时灌入演示数据）、`test`（跑 `deploy/smoke/smoke.mjs`，其余参数原样传给它，如 `--checkin-wait 20`）、`stats`（各容器的当前内存、峰值和是否因内存不足被杀）。

- 站点是 `https://localhost:18443/rooms`，自签根证书在 `deploy/out/smoke/caddy-root.crt`；还会占用本机端口 18300（api）、18301（模拟身份源）、18325（假邮件服务器的查询接口）和 18380；
- 环境变量包括 `ROOMS_IMAGE`（默认 `rooms:local`）、`POSTGRES_IMAGE` 和 `CADDY_IMAGE`（默认取 `public.ecr.aws` 的镜像站）、`DOCKER_CONTEXT`（如 `colima`）。首次生成演练目录的 `.env` 时，`SMOKE_LIMITS=test`（默认）写入小内存配置，`default` 采用 `compose.yaml` 默认值。该文件已存在时，调整其中的资源变量后再执行 `up`。

验证备份或恢复脚本时，待演练服务就绪，从仓库根目录执行下面的命令。它在新的宿主机目录备份演示数据，并将本次唯一的快照还原到临时数据库。成功输出应包含“行数一致”“照片引用核对通过”和“演练完成”。若要覆盖照片检查，在此次备份前先给演示房间上传封面和附图。

```bash
(
  set -e
  cd deploy/out/smoke
  snapshot_dir=$(mktemp -d "$PWD/backup-test-XXXXXXXX")
  ./backup.sh "$snapshot_dir"
  ./restore.sh --drill "$snapshot_dir"/[0-9]*-[0-9]*
)
```

全部演练完成后，在仓库根目录执行 `deploy/smoke/run.sh down`，停止演练容器并删除演练数据卷。

用项目支持的 Node.js 版本运行 `smoke.mjs`。本机邮件核验会读取仓库共享的中英文邮件文案和时段格式。脚本依次执行以下检查。

1. `/healthz`、`/readyz` 和首页；
2. 申请人经模拟身份源登录；
3. 在需要审批的 JX-205 提交一场预约，由计算机学院管理员 `demo.cs` 批准。脚本核对申请人所见的“已批准”状态，并按预约 ID 查找本次批准的站内通知。
4. 使用 `--mail-sink` 时，在假邮件服务器核对 SMTP 信封收件人，以及“预约已批准”明细里的房间、日期和起止时间。使用真实 SMTP 时，脚本按本场批准通知查询对应汇总邮件的投递状态。已交给 SMTP 的邮件仍需到收件箱核对场次。失败、重试、跳过投递、应投递却未入队或等待超时都会使冒烟测试失败。站点关闭邮件且未指定测试邮箱时可跳过此项。
5. 在自动批准、应用内签到的图书馆研讨间预约今天最近的时段，签到窗口打开后签到（窗口一时打不开就跳过，`--checkin-wait` 指定最多等几分钟）；
6. 尝试取消本次创建的预约，已经开始的场次会保留。指定 `--keep` 时保留全部预约。

已经执行的检查全部通过时，退出码为 0。查看输出中跳过的项目，另行核验需要验收的功能。批准邮件的汇总窗口约为 1 分钟，同一人的多条通知可能合并在一封邮件里。

## 升级

各版本的变化和升级时要做的事记在 [CHANGELOG.md](../CHANGELOG.md) 里，升级前先看。其中一条现在就要知道：迁移已合并为一个初始迁移，**合并之前的数据库（镜像 `rooms:2026.12.04-6` 及更早建的）不能按本节就地升级**，`migrate` 会在重建已有的对象时失败。旧库和备份可用原镜像或支持从该版本就地升级的镜像恢复。合并前后的迁移链不兼容。需要采用合并后的迁移且允许重新初始化数据时，见[重建数据库](#重建数据库)。

安排维护窗口，按新版本的迁移量、worker 收尾和恢复演练用时预留停机时间。更换镜像时，Compose 可以在迁移运行前停止并替换旧容器。新 api 和 worker 等到迁移成功才启动。迁移失败，站点可能持续不可用。

切换前请核对 OAuth2 唯一标识的 JSON 类型。如果旧版本接入的身份源曾返回超长标识，或以 JSON 数字返回长整数编号，还需核对既有账号关联。旧 OIDC 标识的核查查询和逐条更新步骤见[已有账号升级](sso.md#已有账号升级)。

**升级前留存证据。** 先取得带唯一版本标签的新镜像。在部署目录、旧版本仍正常运行时，用同一终端执行以下步骤。保留输出的记录目录路径和旧镜像，直到升级验收完成。

```bash
record_dir=$(mktemp -d "$PWD/upgrade-XXXXXXXX")
printf '本次升级记录目录 %s\n' "$record_dir"
docker inspect --format '{{.Config.Image}} {{.Image}}' "$(docker compose ps -q api)" > "$record_dir/old-image"
cat "$record_dir/old-image"

save_migrations() {
  docker compose exec -T db psql -XqAt -U rooms -d rooms -v ON_ERROR_STOP=1 \
    -c 'select id, created_at, hash from drizzle.__drizzle_migrations order by id' > "$1.tmp" &&
    test -s "$1.tmp" && mv "$1.tmp" "$1"
}
save_migrations "$record_dir/migrations-before"
```

确认旧镜像标签与 ID 已记录、`migrations-before` 有内容。将新版本源码中的 `backup.sh` 和 `restore.sh` 同步到部署目录并保留执行权限，继续使用旧镜像和旧配置。宿主机上的这两个脚本需要单独更新，本版恢复脚本能核对照片文件并支持 `--invalidate-sessions`。[正式恢复](operations.md#正式恢复)

在首次切换前生成备份并演练。若需要让快照包含停机前的全部写入，可先在入口开启维护页，停止 `api` 和 `worker` 再备份，保留 `db` 供核验使用。每次备份写入新目录，演练通过后才把对应快照的路径记入升级记录。

```bash
snapshot_dir=$(mktemp -d "$record_dir/backup-XXXXXXXX") &&
  ./backup.sh "$snapshot_dir" &&
  ./restore.sh --drill "$snapshot_dir"/[0-9]*-[0-9]* &&
  printf '%s\n' "$snapshot_dir"/[0-9]*-[0-9]* > "$record_dir/verified-snapshot"
```

确认本次演练输出“行数一致”“照片引用核对通过”和“演练完成”，再用 `cat "$record_dir/verified-snapshot"` 核对快照路径。任何一步失败都先暂停升级，修正问题并重新备份、演练。保留首次切换前已核验的快照及升级记录。若新版本更新了 Compose 或入口配置，先把现用文件留存到本次记录目录，再合并本站的配置。保留部署使用的 `.env`。

**切换并验收。** 把 `.env` 中的 `ROOMS_IMAGE` 改为新标签，执行以下命令。若正式部署借助 `--profile` 启动可选服务，应以相同 profile 执行 `up`，或在 `.env` 中固定 `COMPOSE_PROFILES`。

```bash
docker compose up -d
docker compose ps -a
docker compose logs --no-color migrate > "$record_dir/migrate.log"
docker inspect --format '{{.State.Status}} {{.State.ExitCode}}' "$(docker compose ps -a -q migrate)"
save_migrations "$record_dir/migrations-after"
```

`migrate` 应显示 `exited 0`。如失败，保留日志和此次取到的迁移记录，进入下面的回滚判断。成功后检查 `db`、`api` 和 `worker` 均显示 `healthy`，按[上线检查](#上线检查)确认站点的就绪接口、首页和预约流程。后台“运行状态”里的 worker 最近心跳应更新到本次启动之后，再结束维护窗口。

### 回滚

确认迁移已结束。沿用首次切换前保留的 `migrations-before`。更换终端后，先将 `record_dir` 设为原记录目录，重新定义上面的 `save_migrations`。以下命令重新读取当前数据库，读取成功后才比较记录。

```bash
cat "$record_dir/old-image"
if test -s "$record_dir/migrations-before" &&
   save_migrations "$record_dir/migrations-after" &&
   diff -u "$record_dir/migrations-before" "$record_dir/migrations-after"; then
  echo '迁移记录相同，还需确认旧版本兼容当前数据和配置。'
else
  echo '迁移记录有差异或读取失败，请按备份恢复流程处理。' >&2
fi
```

- 输出“迁移记录相同”，且已确认旧版本兼容当前数据和配置时，将 `ROOMS_IMAGE` 改回记录的旧标签。用 `docker image inspect --format '{{.Id}}' 旧镜像标签` 核对镜像 ID 与记录一致，执行 `docker compose up -d` 并重复上述验收。
- 有差异、任一次取证失败，或无法确认数据兼容性时，先恢复旧版本配置和镜像标签。用 `cat "$record_dir/verified-snapshot"` 核对首次切换前已通过演练的快照路径，再执行 `snapshot=$(cat "$record_dir/verified-snapshot") && ./restore.sh "$snapshot"`。输入确认后，脚本在临时库核对行数和照片，核验通过才停服务、替换数据库和照片。恢复时若要使全部用户重新登录，可加 `--invalidate-sessions`。**从备份快照到恢复前的所有新写入都会丢失**。临时库的磁盘要求、会话处理和验收见[运维手册](operations.md#正式恢复)。

日志中的“数据库已是最新”仅表示本次调用新增零个迁移。迁移成功后再次运行也会得到同样的结果。旧镜像只检查数据库是否缺少它需要的迁移，数据库超前时仍可能启动。

不要直接把 `POSTGRES_IMAGE` 换成新的大版本（如 18 换 19）：数据目录格式不兼容，数据库会起不来。大版本升级要导出再导入，另做计划并先演练。

### 重建数据库

迁移链不兼容且允许从空库重新开始时，先备份数据库和照片，再用新的 Compose 项目名、独立数据卷和可用的宿主机端口启动新实例。确认迁移成功后，按[首次启动](#首次启动)创建管理员、导入基础数据，再切换入口。原实例的配置、数据和镜像保留至验收完成。

需要保留旧数据时，应先恢复到兼容旧迁移链的环境，再另行验证数据迁移方案。[备份与恢复](operations.md#正式恢复)
