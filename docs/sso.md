# 统一身份认证

师生用学校的统一身份认证登录，系统里没有他们的密码。本地密码只给应急管理员用（见 [deploy.md](deploy.md#应急管理员)）。

## 两种模式

| `AUTH_SSO_MODE` | 适用                         | 端点                           | 身份标识             |
| --------------- | ---------------------------- | ------------------------------ | -------------------- |
| `oidc`（推荐）  | 身份源支持 OpenID Connect    | 从发现文档自动获取             | ID 令牌的 `sub`      |
| `oauth2`        | 身份源只支持 OAuth 2.0       | 手工填授权、令牌、用户信息三个 | 用户信息里指定的字段 |
| `off`           | 只用本地账号（仅开发或应急） |                                |                      |

两种模式都使用授权码流程、PKCE（S256）和 `state` 校验。

- **OIDC** 从令牌端点取得 ID 令牌，校验签发方、受众、有效期和本次登录的 `nonce`。当前客户端依靠令牌端点的 TLS 连接验证对端身份，未启用对每枚 ID 令牌的独立 JWS 签名验证。生产环境应确保 api 实际连接的令牌端点使用受信任的 HTTPS。有用户信息端点时，api 还会读取同一 `sub` 的资料。两个来源都有的字段以 ID 令牌为准。用户信息请求失败时，api 记录警告并继续使用 ID 令牌中的字段。
- **OAuth2** 通过 `GET` 请求用户信息端点，使用 Bearer 访问令牌，读取返回的 JSON 对象。账号资料和唯一标识均由这个端点提供。令牌端点返回的 `token_type` 必须是 `Bearer`。

## 向身份源管理员登记和索取

请对方登记一个客户端，告诉对方：

- 回调地址（redirect URI）：`<APP_BASE_URL>/api/v1/auth/sso/callback`；
- 退出后的返回地址（post-logout redirect URI，OIDC 单点退出用）：`<APP_BASE_URL>/`；
- 授权码模式，带 PKCE（S256）。授权响应使用 `query` 模式，浏览器以 GET 回调，查询参数包含 `code` 和 `state`。回调路由仅接受 GET，请确认身份源没有为这个客户端指定 `form_post`；
- 有客户端密钥时用 `client_secret_basic` 认证，没有密钥时按公共客户端处理；
- OIDC 默认请求 `openid profile email`，OAuth2 默认请求 GitLab 读取当前用户资料所用的 `read_user`。`SSO_SCOPES` 有值时会替换整份默认列表。OIDC 必须保留独立的小写 `openid`，否则启动时会报告配置错误。例如，校方另外要求名为 `department` 的权限时，填写 `SSO_SCOPES=openid profile email department`。OAuth2 按身份源的要求填写。[GitLab 权限说明](https://docs.gitlab.com/integration/oauth_provider/)

向对方要：

- OIDC：签发方地址（issuer），`<issuer>/.well-known/openid-configuration` 能打开；OAuth2：授权、令牌、用户信息三个端点；
- 客户端 ID 和密钥；
- 稳定、唯一且不会重新分配的标识，以及用户名（通常是学工号）、姓名、邮箱、院系代码的字段名。OAuth2 的长整数编号请身份源以十进制字符串返回；
- 院系代码的取值表，后台"目录与学期"里的院系代码要和它一致；
- 是否支持 RP 发起的退出（发现文档里有 `end_session_endpoint`）；
- 一两个测试账号。

网络上，api 要能访问 OIDC 的发现文档，以及相应模式的令牌端点和用户信息端点。浏览器要能打开授权页面，启用 OIDC 单点退出时还要能打开身份源的退出页面。

## 配置

在部署目录的 `.env` 中填写以下配置。`AUTH_SSO_MODE` 不设时是 `off`。`oidc` 必须有 `SSO_ISSUER_URL` 和 `SSO_CLIENT_ID`，`oauth2` 必须有 `SSO_CLIENT_ID` 和三个端点；统一身份认证和本地密码登录不能同时关闭。缺项时服务不启动，见[配置参考](config.md#登录)。OIDC 示例：

```dotenv
AUTH_SSO_MODE=oidc
SSO_ISSUER_URL=https://idp.example.edu/realms/campus
SSO_CLIENT_ID=rooms
SSO_CLIENT_SECRET=<客户端密钥>
SSO_SCOPES=openid profile email
SSO_CLAIM_USERNAME=preferred_username
SSO_CLAIM_NAME=name
SSO_CLAIM_EMAIL=email
SSO_CLAIM_DEPARTMENT=department
SSO_LABEL_ZH=统一身份认证
SSO_LABEL_EN=University SSO
SSO_END_SESSION=true
```

`SSO_ISSUER_URL` 要和发现文档里的 `issuer` 一致，带路径时末尾有没有斜杠也算；不一致时取不到配置，用户看到"外部服务暂时不可用"，api 日志里是 `SSO discovery failed`。`SSO_LABEL_ZH`、`SSO_LABEL_EN` 是登录按钮上的名字。

GitLab 可通过 OAuth2 接入。将示例主机 `gitlab.example.edu` 替换为本校的 GitLab 地址，注册本站回调地址 `<APP_BASE_URL>/api/v1/auth/sso/callback`，勾选 `read_user`，把该应用的客户端凭据填入以下配置。

```dotenv
AUTH_SSO_MODE=oauth2
SSO_AUTHORIZATION_ENDPOINT=https://gitlab.example.edu/oauth/authorize
SSO_TOKEN_ENDPOINT=https://gitlab.example.edu/oauth/token
SSO_USERINFO_ENDPOINT=https://gitlab.example.edu/api/v4/user
SSO_CLIENT_ID=<本站的 GitLab Application ID>
SSO_CLIENT_SECRET=<本站的 GitLab Application Secret>
```

OAuth2 默认按 GitLab 的用户信息格式读取账号。例如，`{"id":42,"username":"s01"}` 对应唯一身份标识 `42` 和用户名 `s01`。姓名和邮箱分别取自 `name` 和 `email`。OAuth2 模式不需要 `SSO_ISSUER_URL`，退出只结束本站会话。从 OIDC 改成 OAuth2 时把 `SSO_ISSUER_URL` 和 `SSO_INTERNAL_ISSUER_URL` 一并清空：两项都留着的话，服务端发往 `SSO_ISSUER_URL` 之下的请求仍会被改写到内部地址（见[内部地址和 http](#内部地址和-http)）。[GitLab 当前用户接口](https://docs.gitlab.com/api/users/#retrieve-the-current-user)

OIDC 的发现文档在第一次登录时获取，之后缓存在 api 进程里，获取失败时下次登录再试。OIDC 模式下对身份源的每个请求超时 10 秒，OAuth2 模式用客户端库的默认值 30 秒。身份源更新发现文档中的端点地址后，用 `docker compose restart api` 刷新缓存。如果修改了部署目录的 `.env`，用 `docker compose up -d` 让 Compose 用新配置重建服务。

## 字段映射

| 变量                      | 默认                                               | 含义                                                             |
| ------------------------- | -------------------------------------------------- | ---------------------------------------------------------------- |
| `SSO_CLAIM_SUBJECT`       | `id`                                               | OAuth2 唯一标识字段。OIDC 固定使用 `sub`                         |
| `SSO_OAUTH2_SUBJECT_TYPE` | `number`                                           | OAuth2 唯一标识的 JSON 类型，按身份源约定选 `number` 或 `string` |
| `SSO_CLAIM_USERNAME`      | OAuth2 用 `username`，OIDC 用 `preferred_username` | 用户名，即系统里的账号                                           |
| `SSO_CLAIM_NAME`          | `name`                                             | 姓名                                                             |
| `SSO_CLAIM_EMAIL`         | `email`                                            | 邮箱，邮件通知发到这里                                           |
| `SSO_CLAIM_DEPARTMENT`    | 不设                                               | 院系代码；不设时不同步院系                                       |

- 唯一标识和用户名取自 JSON 顶层字段。两者都须非空，首尾有空白、含控制字符或含孤立 UTF-16 代理码的输入会被拒绝。字符串唯一标识保留原值和大小写。
- OIDC 的 `sub` 固定为字符串，支持最长 255 个可打印 ASCII 字符。OIDC 的用户名也必须是 JSON 字符串：身份源以数字返回学工号时登录会被拒绝（`SSO_INVALID_CLAIM`），请身份源改为字符串，或换一个字符串类型的字段作 `SSO_CLAIM_USERNAME`。
- OAuth2 默认接受数字唯一标识。身份源发放字符串标识时，设 `SSO_OAUTH2_SUBJECT_TYPE=string`，最长支持 200 个 UTF-16 代码单元。同一配置只接受约定的 JSON 类型。数字标识及数字用户名的绝对值至多为 `9007199254740991`，转成文本时必须保留原始十进制数值。数字 `42`、`42.0`、`4.2e1` 表示同一个值。长整数或带前导零的学工号应由身份源以字符串返回，例如 `"00042"`。
- 用户名转成小写后须为 1～64 位字母、数字或 `. _ @ + -`。姓名、邮箱和院系等资料字段接受字符串和有限数字，控制字符换成空格，清除首尾空白后最多保留 200 个 UTF-16 代码单元。
- 姓名缺失时，新账号用用户名代替；邮箱格式不对时忽略；
- 院系代码要和后台的院系代码完全一致（区分大小写），对不上时不改院系；
- 每次登录都用身份源的姓名、邮箱、院系更新账号（身份源没给的项保持原值）。所以这些信息要在身份源那边改，在后台改了，下次登录还会被覆盖；"个人设置"页也是这样告诉用户的。

### 已有账号升级

显式配置的字段、类型和权限优先。第一个版本里，OAuth2 模式的默认值和 OIDC 相同：唯一标识取 `sub`，用户名取 `preferred_username`，权限是 `openid profile email`；唯一标识是 JSON 字符串或数字都接受，数字转成文本保存（`42` 存为 `"42"`）。现在 OAuth2 的默认值按 GitLab 设定（`id`、`username`、`read_user`），并新增 `SSO_OAUTH2_SUBJECT_TYPE`（默认 `number`），只接受设定的那一种 JSON 类型。已有 OAuth2 站点升级前：

- 字段名和权限保持原来实际用的。原来没有写出这几个变量的，显式设置 `SSO_CLAIM_SUBJECT=sub`、`SSO_CLAIM_USERNAME=preferred_username` 和 `SSO_SCOPES=openid profile email`；写了的照旧保留。
- `SSO_OAUTH2_SUBJECT_TYPE` 按身份源用户信息里唯一标识的原始 JSON 类型设，已经写出字段映射的站点也要设：`{"sub":42}` 设 `number`，`{"sub":"00042"}` 设 `string`。类型一致、标识符合上面的格式要求且与已存值相同时，已有账号可照常关联。类型不符或值超出格式限制时，登录会被拒绝，提示“身份源返回的账号信息格式无效”（`SSO_INVALID_CLAIM`）。

准备采用 GitLab 默认映射的站点，请清除旧模板中对这些变量的覆盖。OIDC 模式的默认值没有变。

升级前向身份源核对所有账号的字段类型。如果同一字段对不同用户混用 JSON 数字和字符串，单个 `SSO_OAUTH2_SUBJECT_TYPE` 只能接受其中一种。请身份源先统一输出类型，并逐人比对新标识与 `user_identities.subject`，确认一一对应。特别核对带前导零、曾被舍入的数字、超过 200 个 UTF-16 代码单元的字符串，以及含首尾空白或控制字符的旧标识。更换唯一标识字段或修正旧值也需要这一步。对仍有差异或重复的账号，先与身份源确认归属，再调整关联并验证原预约和权限。

旧版本可能只保存了长 OIDC 标识的前 200 个字符。升级维护窗口内暂停 SSO 登录，备份数据库，用 `docker compose exec db psql -X -U rooms -d rooms` 检查候选记录。长度恰好为 200 的合法标识也会出现在结果中。

```sql
SELECT i.id AS identity_id, i.provider, i.subject, i.user_id, u.username
FROM user_identities i JOIN users u ON u.id = i.user_id
WHERE starts_with(i.provider, 'oidc:') AND char_length(i.subject) = 200;
```

仅对身份源已确认完整标识和本地用户的一对一映射，在同一 psql 会话内逐条执行以下更新。身份源、关联记录和用户 ID 均取自已核对的记录。更新保留原用户的预约和权限。

```sql
\prompt 'Identity ID: ' identity_id
\prompt 'Local user ID: ' user_id
\prompt 'Provider: ' provider
\prompt 'Verified full OIDC sub: ' full_sub
BEGIN;
UPDATE user_identities SET subject = :'full_sub'
WHERE id = :'identity_id'::uuid AND user_id = :'user_id'::uuid
  AND provider = :'provider' AND starts_with(provider, 'oidc:')
  AND subject = left(:'full_sub', 200)
  AND octet_length(:'full_sub') BETWEEN 201 AND 255
  AND (:'full_sub' COLLATE "C") ~ '^[!-~][ -~]*[!-~]$'
RETURNING id, provider, user_id, subject;
```

返回一行且与权威映射一致时执行 `COMMIT;`。返回零行、目标键已存在或归属存疑时执行 `ROLLBACK;` 并与身份源核查。完成核验和版本切换后恢复登录，用受影响的账号核对原有预约。自动认领仍按完整标识和首次登录规则执行。

## 账号怎么对上

系统按"身份源 + 唯一标识"认人，存在 `user_identities` 表的 `provider` 和 `subject` 两列。身份源是 `oidc:<SSO_ISSUER_URL>` 或 `oauth2:<授权端点的协议、主机和端口>`。其中的地址是规范化之后的：`SSO_ISSUER_URL=https://idp.example.edu` 记为 `oidc:https://idp.example.edu/`（没有路径时补上斜杠），带路径的照原样，如 `oidc:https://idp.example.edu/realms/campus`；OAuth2 例如 `oauth2:https://gitlab.example.edu`。直接查数据库时按这个形式匹配。

- 某个身份第一次登录时：没有同名账号就新建；已有同名账号（CSV 导入的、管理员在后台建的、演示数据里的）就关联到它；
- 同名账号设了密码（应急管理员），或已经关联了同一身份源里的另一个人时，拒绝登录，提示"用户名已被其他账号占用"。后台不能改用户名、也不能去掉密码，出现这种情况要在数据库里处理，所以应急管理员一定要用身份源不会发放的用户名；
- 以后的登录按身份找账号。身份源里改了用户名，系统里的账号名不变；
- 改了 OIDC 的 `SSO_ISSUER_URL` 或 OAuth2 授权端点的来源（协议、主机、端口），系统按新身份源处理，首次登录时会按用户名关联已有账号。切换前须确认新旧身份源中的同名账号属于同一个人，尤其要核对管理员账号；
- 停用的账号不能登录。

首批管理员用 `BOOTSTRAP_ADMIN_USERNAMES`：名单里的用户名（不分大小写）每次登录都会被授予校级管理员，建好后清空（见 [deploy.md](deploy.md#首批管理员)）。

## 退出登录

`SSO_END_SESSION=true`（默认）且身份源的发现文档里有 `end_session_endpoint` 时，在本系统退出会同时退出统一身份认证：浏览器先到身份源的退出页面，再回到 `<APP_BASE_URL>/`。设为 `false` 时只退出本系统，身份源那边还登录着，下次点"统一身份认证"可能直接进来。公用电脑多的场合建议保持开启。

## 内部地址和 http

- `SSO_INTERNAL_ISSUER_URL` 指定 api 访问身份源的内部地址。api 将 `SSO_ISSUER_URL` 及其下属路径改发到内部地址，浏览器和身份源的发现文档仍用公开地址。容器网络若使用 HTTP 地址，内部链路将以明文传输。真实身份源请让内部地址也使用可验证的 HTTPS：配置校验和 `SSO_ALLOW_HTTP` 都不管内部地址，写成 http 不会被拦下；
- `SSO_ALLOW_HTTP=true`：允许 http 的身份源，**只用于开发**（本机的模拟身份源）。`NODE_ENV=production`（镜像里的默认值）时设了它，配置校验不通过：`migrate` 以退出码 78 退出，api 和 worker 不会启动。

## 用户可能看到的错误

已启用 SSO 的情况下，登录流程中的以下错误会让用户回到登录页，地址带有 `error=错误码`。api 对 `SSO_FAILED` 和 `UPSTREAM_FAILED` 记录 `warn` 级的 `SSO sign-in failed` 及原因，其余表内错误记录为 `info` 级的 `SSO sign-in rejected`。

| 提示                                                 | 错误码                 | 常见原因                                                                                       |
| ---------------------------------------------------- | ---------------------- | ---------------------------------------------------------------------------------------------- |
| 外部服务暂时不可用，请稍后再试                       | `UPSTREAM_FAILED`      | 取不到发现文档：地址写错、网络不通、证书不受信任、`issuer` 不一致。日志 `SSO discovery failed` |
| 统一身份认证登录失败，请重试                         | `SSO_FAILED`           | 客户端密钥错误、用户取消授权、服务器时钟偏差过大，或 OAuth2 用户信息端点请求失败               |
| 登录请求已过期，请重新登录                           | `SSO_STATE_INVALID`    | 发起 SSO 后超过 10 分钟才回调，换了浏览器，重复回调，或浏览器拦截了 Cookie                     |
| 身份源未返回必要的账号信息（字段名），请联系管理员   | `SSO_MISSING_CLAIM`    | 字段缺失，检查映射的名称和 scope                                                               |
| 身份源返回的账号信息格式无效（字段名），请联系管理员 | `SSO_INVALID_CLAIM`    | 字段存在，检查 JSON 类型、字符串格式、长度和数值精度                                           |
| 用户名 X 已被其他账号占用，请联系管理员处理          | `SSO_ACCOUNT_CONFLICT` | 见上文[账号怎么对上](#账号怎么对上)                                                            |
| 账号已停用，请联系管理员                             | `ACCOUNT_DISABLED`     | 管理员在后台停用了这个账号                                                                     |

关闭其中一种登录方式后，登录页隐藏对应入口。直接访问已关闭的 SSO 启动或回调接口会得到 HTTP 404 和 JSON 错误码 `SSO_DISABLED`。向已关闭的密码登录接口提交凭据会得到 HTTP 403 和 JSON 错误码 `LOCAL_LOGIN_DISABLED`。

身份源自己的页面报 `redirect_uri` 不匹配时，是回调地址登记得和 `APP_BASE_URL` 对不上（协议、主机、路径都要一致）。

## 用模拟身份源测试

`tools/dev-idp` 是一个简单的 OIDC 身份源：授权码 + PKCE、ES256 签名的 ID 令牌、用户信息和 RP 发起的退出，状态都在内存里。登录页上可以选演示角色（`demo.admin`、`demo.cs` 等，和 `seed:demo` 的演示数据对应），也可以自填用户名、姓名、院系代码和邮箱，方便试各种情况。它没有真实账号，**不能用于生产**。

本机开发：`.env.example` 已经配好，`pnpm dev` 会同时起 api、网页和模拟身份源（`http://localhost:3001`），登录页点"统一身份认证"即可。

它的配置（`DEV_IDP_*`）：

| 变量                           | 含义                                                                |
| ------------------------------ | ------------------------------------------------------------------- |
| `DEV_IDP_ISSUER`               | 公开地址，可以带路径前缀（如 `https://test.example.edu/rooms-idp`） |
| `DEV_IDP_CLIENT_ID`            | 与 `SSO_CLIENT_ID` 相同                                             |
| `DEV_IDP_CLIENT_SECRET`        | 必填，与 `SSO_CLIENT_SECRET` 相同                                   |
| `DEV_IDP_REDIRECT_URIS`        | 必填，允许的回调地址，逗号分隔                                      |
| `DEV_IDP_PASSPHRASE`           | 登录页要输入的访问口令；10 分钟内输错 30 次后暂停。测试站必须设置   |
| `DEV_IDP_EMAIL_DOMAIN`         | 账号的默认邮箱域名，登录页可以另填邮箱                              |
| `DEV_IDP_HOST`、`DEV_IDP_PORT` | 监听地址，默认 `127.0.0.1:3001`（容器里由 `compose.yaml` 设好）     |

在 Docker 测试环境里用它：`docker compose --profile dev-idp up -d`，反向代理把 `DEV_IDP_ISSUER` 的路径（如 `/rooms-idp/`）原样转发到 `IDP_PUBLISH`，api 一侧设：

```dotenv
SSO_ISSUER_URL=https://test.example.edu/rooms-idp
SSO_INTERNAL_ISSUER_URL=http://dev-idp:3001/rooms-idp
```

本机启动和验证步骤见[部署演练](deploy.md#本机演练)。
