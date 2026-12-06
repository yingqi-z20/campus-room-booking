# 校园资源预约系统

按地点和开放时段，查找并预约教室、设备、运动场地和现场服务。

师生可用学校账号登录，选择资源和时段，并按预约要求签到。管理员负责审批、维护开放时间和预约规则。系统按配置判定爽约、发送通知。

## 功能

- **找资源**：按校区、地点、所需人数、设施标签和空闲时段筛选。资源页有周日历、封面、最多 8 张附图和评价。联系人优先显示资源管理员，无人时显示所属院系管理员，电话和邮箱取自他们填写的资料。
- **预约**：一次选多项资源、多个日期，可以按教学周、单双周重复，或从表格粘贴，最多 300 场；提交前逐场预检能否预约、要不要审批；
- **审批**：每项资源可设人工审批或自动批准。人工批量批准时，系统按本次选中申请的提交顺序处理。例如甲和乙先后申请同一时段，同时选中两人会先处理甲。若只批准乙，甲的冲突申请会被标为“未通过”。管理员撤销已批准场次须写原因。到开始时间仍待审的申请由后台进程标为已失效。
- **规则**：每项资源可限制最多提前天数、最少提前分钟数、单场时长和每人在该资源同时有效的预约数（待审批和已批准、尚未结束的都算），也可以设为仅限资源所属院系的成员预约。管理者预约自己管理的资源时可以越过预约规则，仍须满足容量、开放时段等条件。申请人始终是提交时登录的账号，签到与爽约也归入该账号。
- **开放时间**：按版本保存的时段模板、单日例外（节假日、检修）；改开放时间前先预览受影响的预约；
- **签到和爽约**：应用内签到（在“我的预约”里点“签到”）或扫使用地点的二维码签到；爽约达到次数自动限制预约，管理员可以更正；
- **通知**：审批等事件会产生站内通知。启用邮件后，用户还会收到汇总邮件，可在“个人设置”中按类别关闭邮件。
- **管理后台**：校级、院系、资源三级管理员；CSV 导入用户和资源；使用统计、评价管理、操作日志、运行状态；
- **中英文界面，浅色和深色模式**：配色是清华紫，深浅默认跟随系统，也可以在页头或个人设置里选；
- **AI 预约助手**（可选）：可查询资源评分、评价、规则及本人的预约与签到，也可按评分和使用需求推荐可约时段，由用户确认后提交。

## 师生如何预约

1. 用学校账号登录，在“资源目录”按地点、所需人数、配套设施或空闲时段筛选。进入资源页查看规则，在“资源周日历”点选时段，再点“填写预约信息”。同一项资源同一天相邻的时段会合并为一场。
   多个日期可以在“批量预约”里添加。选“按教学周重复”时，每周从周一开始。选了学期，第 1 周是学期首日所在周。选“不按学期”，第 1 周是你填写的起始日期所在周。例如从学期第 4 周的周一开始约双周，选了学期会从第 4 周起约，选“不按学期”则从第 5 周起约。加入清单前可核对生成的日期。
2. 填写“参加人数”和“预约用途”，点“逐场预览”。核对哪些场次立即生效、哪些需要审批。若有不可预约的场次，可修改或移除并重新预览。如果只想提交其余场次，勾选“仅提交 … 个可用场次”。点“确认提交”后，系统会转到“我的预约”。
3. 在“我的预约”查看每场状态，在“通知”查看审批结果。若计划有变，可在开始前对本人待审批或已批准的场次点“撤销”，再点“撤销预约”。本人取消无须填写原因。
4. 到场后用申请账号打开“我的预约”，按资源和时间找到对应的已批准场次。在签到窗口内，看到“签到”按钮就点它，看到“请扫描使用地点的二维码签到”就扫码。成功后该场会显示“已签到”。资源改为“无需签到”时，已经开放签到的场次仍按原规则执行，请以该场的提示为准。

## 技术栈

| 部分   | 用到的                                                                                                                  |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| 服务端 | Node.js 24（直接运行 TypeScript）、Fastify 5、Zod 4、PostgreSQL 18、Drizzle ORM、openid-client、nodemailer、pino、sharp |
| 网页   | React 19、React Router、TanStack Query、React Hook Form、i18next、Tailwind CSS 4、Radix UI、Vite 8                      |
| 测试   | Vitest、Playwright                                                                                                      |
| 部署   | Docker Compose，api、worker、命令行共用一个镜像；入口用 Caddy 或已有的 nginx                                            |

仓库是 pnpm 的 monorepo：`apps/api`（服务端和后台进程）、`apps/web`（网页）、`packages/shared`（两边共用的数据结构、错误码、中英文提示、时间计算）、`tools/dev-idp`（开发用的模拟身份源）。详见 [docs/architecture.md](docs/architecture.md)。

## 本机开发

本机推荐 Node.js 24（24.11 起），CI 也验证 Node.js 26。使用仓库锁定的 pnpm 11.28.8 和已启动的 PostgreSQL 18。业务数据库使用 UTF-8 编码，数据库服务器需要支持 ICU，以便按拼音、英文名称及编号中的数字排序。首次迁移需要数据库服务器提供 `btree_gist`、`pg_trgm` 扩展，由开发库的所有者运行迁移即可安装。

以下示例假设 PostgreSQL 在本机 5432 端口，当前用户能连接并创建开发库。在仓库根目录运行。如果数据库使用其他地址或账号，请用相同连接创建开发库，并在迁移前修改根目录 `.env` 中的 `DATABASE_URL`。

使用 `0000_initial.sql` 建库的环境可直接运行 `pnpm db:migrate` 安装目录排序规则。使用合并前旧迁移链的开发环境需另建空库，将 `DATABASE_URL` 指向新库后执行迁移。部署环境的迁移兼容说明见 [CHANGELOG.md](CHANGELOG.md#升级前必读)。

```bash
npm install --global pnpm@11.28.8
pnpm install
createdb -h localhost -p 5432 -T template0 -E UTF8 rooms_dev
cp .env.example .env
pnpm db:migrate
pnpm db:seed-demo
pnpm dev
```

`.env.example` 是开发用的配置：数据库 `postgres://localhost:5432/rooms_dev`，登录走本机的模拟身份源，不发邮件。每个变量的默认值和取值范围见 [docs/config.md](docs/config.md)。`pnpm db:seed-demo` 灌入演示数据（两个校区、14 项资源、8 位演示用户，账号见 [docs/deploy.md](docs/deploy.md#演示账号)），只能用于空库。

`pnpm dev` 同时启动 api（`http://127.0.0.1:3000`）、网页（`http://localhost:5173`，接口请求转发给 api）和模拟身份源（`http://localhost:3001`）。打开 `http://localhost:5173`，点"统一身份认证"，在模拟身份源的页面上选一个演示角色（如校级管理员 `demo.admin`、学生 `demo.student1`）或自填账号登录。

后台进程（处理过期申请、爽约判定、发邮件）不在 `pnpm dev` 里，需要时另开一个终端。没有它，到点的待审申请不会失效，错过签到的场次不会记为爽约，演示账号 `demo.student4` 的预约限制也不会出现：

```bash
pnpm --filter @rooms/api dev:worker
```

其他常用命令：

```bash
pnpm cli --help        # 命令行：migrate、admin:create、seed:demo、worker:health
pnpm db:generate       # 改了 apps/api/src/db/schema.ts 后生成迁移
pnpm build             # 构建网页到 apps/web/dist
```

## 测试和检查

集成测试和端到端测试都需要 PostgreSQL 18。`pnpm test` 和 `pnpm e2e` 从进程环境读取 `TEST_DATABASE_URL`，`pnpm capacity` 从进程环境读取 `CAPACITY_DATABASE_URL`。这三个命令都不会从仓库根目录的 `.env` 读取测试库地址。下面列出默认连接。请选用允许建库和删库的测试专用实例，确认目标后，在运行命令的同一终端导出地址。

```bash
export TEST_DATABASE_URL='postgres://localhost:5432/postgres'
export CAPACITY_DATABASE_URL='postgres://localhost:5432/rooms_test_capacity'
```

- `pnpm test` 为每个 API 测试文件从 `rooms_test_tpl_<哈希>` 克隆一个 `rooms_test_<时间戳>_<随机串>` 临时库，用后删除。模板哈希取决于迁移 SQL 的文件名与内容、测试时钟脚本和测试时区。**共用一个 PostgreSQL 实例的两次独立运行请错开**。启动时会强制删除其他哈希的模板和创建超过一小时的克隆库，正在使用的库也可能被删除。即使两次运行的哈希相同，首次构建模板时也会争用同名的 `_building` 库，导致测试失败。需要并行启动多个测试任务时，可为各任务分配独立的 PostgreSQL 实例。
- `pnpm e2e` 在同一实例**强制删除并重建**固定的 `rooms_test_e2e_desk` 和 `rooms_test_e2e_mob`，分别供桌面和手机视口使用。请将这两个库名留给测试，共用实例的多次运行应错开。测试占用本机固定端口 4180、4190（两种视口的站点）、4181（模拟身份源）和 4182（假的大模型接口），同一台机器上不能同时跑两次。
- `pnpm capacity` 使用单独设置的 `CAPACITY_DATABASE_URL`。未传 `--reuse` 时，脚本连接此地址所在服务器的 `postgres` 维护库，**强制删除并重建**目标库。目标库名须匹配 `^rooms_test_[a-z0-9_]+$`。这个范围也包括上面两个命令用的库名，请保留默认的 `rooms_test_capacity` 或另取专用的名字。`--reuse` 沿用已有的容量测试库，但仍会写入数据：新建会话和预约，并真实执行一次过期处理和爽约判定。数据库地址、账号和密码要写在 `CAPACITY_DATABASE_URL` 里，脚本启动的 api 子进程不读 `PGHOST`、`PGUSER` 等环境变量。

```bash
pnpm test                               # 单元和集成测试
pnpm exec playwright install chromium   # 第一次跑端到端测试前
pnpm e2e                                # 构建网页后跑端到端测试（桌面和手机两种视口）
pnpm lint
pnpm typecheck
pnpm format:check
pnpm capacity                           # 全校规模的容量抽查，要几分钟
```

## 文档

| 文档                                         | 内容                                                                   |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| [docs/admin.md](docs/admin.md)               | 管理员手册：审批、资源和规则、开放时间、用户和导入、设置、运行状态     |
| [docs/deploy.md](docs/deploy.md)             | 部署：镜像、配置、入口、首次启动、上线检查、资源、升级和回滚、演示账号 |
| [docs/config.md](docs/config.md)             | 配置参考：每个环境变量的默认值、取值范围和校验规则                     |
| [docs/operations.md](docs/operations.md)     | 运维：备份和恢复、日志、监控、数据保留、排错、安全                     |
| [docs/sso.md](docs/sso.md)                   | 接入学校的统一身份认证（OIDC / OAuth2）、字段映射、登录错误            |
| [docs/architecture.md](docs/architecture.md) | 架构：组成、数据模型、预约和审批的并发控制、权限、测试                 |
| [docs/capacity.md](docs/capacity.md)         | 全校规模的容量抽查方法和余量估计                                       |
| [CHANGELOG.md](CHANGELOG.md)                 | 更新记录：各版本的变化和升级时要做的事                                 |

## 开源许可

本项目采用 [Apache License 2.0](LICENSE)。
