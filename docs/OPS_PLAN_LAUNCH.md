# 运营方案首次上线手册（军师侧）

> **进度（2026-12-12）**：第 1–3 步已做完。正式库已建表，A/B 两台都在 `06367302`，开关 `ops-plan`、`advisor-runtime` 都关着，用户看不到运营方案。第 4 步起还没做。执行记录见 `docs/CHANGELOG.md` 2026-12-12「运营方案代码上线」那一条。
> 发布前线上 A/B 两台停在 `02e0f208`（2026-11-25）。这一次发的是 main 上之后的全部运营方案提交（第一段到第五段，加上参谋运行时的代码）。本文按真实顺序写：每一步谁来做、用哪个账号、做之前查什么、做完查什么。
> 参谋运行时（Temporal + advisor worker）放在本文全部做完、运营方案对内部账号跑通之后，按 `docs/ADVISOR_RUNTIME_DEPLOYMENT.md` 单独上，不和这一次混在一起。
> 接口契约见 `docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md` 和 `docs/OPS_PLAN_SEGMENT2…5_CONTRACT.md`；集群发布工具见 `docs/CLUSTER_DEPLOYMENT.md`。

## 0. 顺序总览

| 步 | 做什么 | 谁 | 对线上用户的影响 |
|---|---|---|---|
| 1 | 建表：在正式库执行 `deploy/sql/2026-12-12-ops-plan-advisor.sql`（同时显式建两个关着的开关行） | 运维（临时迁移账号） | 第 1 段无；第 2 段给四张老表各加一次很短的排他锁，挑低峰 |
| 2 | 发布机的测试库：不用手动同步，发布工具跑测试前自己同步（见 §2） | — | 无（只动 `junshi_migration_test`） |
| 3 | 发布代码 `deploy-prod.sh --schema-reviewed` | 运维 | 正常滚动发布；开关全关，用户看不到运营方案（依据见 §4） |
| 4 | 配环境变量（军师调声量AI 的地址和令牌） | 运维 + 声量AI | 无（开关还关着，只排队不发） |
| 5 | 打开 `ops-plan` 开关 | 运维（命令，见 §6；后台开关页不管这个 key） | 声量AI 的开通通知开始受理；入口在声量AI 那边 |
| 6 | 验收 | 统筹 + 声量AI | — |
| 7 | 参谋运行时（另一份手册） | — | — |

顺序不能乱：表不在，新代码一启动查会话、记忆就报错（Prisma 默认查全部列）；军师开关没开时声量AI 的开通会收到 503，声量AI 按退避重试，所以声量AI 的入口要在第 5 步之后开。

## 1. 建表（发布前，运维）

**账号**：和 2026-11-24 那次一样，建一个临时迁移账号，执行完删掉。它要能 `SET ROLE aibuzz`（`aibuzz` 是现有表的属主；改老表、建索引都要属主身份）。脚本里会切到 `aibuzz` 建表，新表属主是 `aibuzz`，脚本最后给 `junshi_app` 授读写。运行账号 `junshi_app` 没有建表权限，不能用它。

**执行前**：
1. RDS 控制台：最近一次全量快照成功，日志备份开着。
2. 看有没有长事务（它们会挡住第 2 段拿锁）：
   ```sql
   SELECT pid, now() - xact_start AS age, state, left(query, 80) FROM pg_stat_activity
    WHERE datname = 'junshi_prod' AND xact_start < now() - interval '1 minute' ORDER BY age DESC;
   ```
3. 开关行不用手动查：脚本第 0 段会检查，`ops-plan` 或 `advisor-runtime` 已有行且是开着的就停（`02e0f208` 的代码里没有这两个开关，正常应当没有行）。

**执行**：
```bash
psql "host=pgm-bp1gp4819mbs30z3.pg.rds.aliyuncs.com port=5432 dbname=junshi_prod user=<临时迁移账号> sslmode=require" \
  -v ON_ERROR_STOP=1 -f deploy/sql/2026-12-12-ops-plan-advisor.sql
```

脚本分五段，每段的作用和出错时怎么办都写在文件头：
- 第 0 段：只读检查（库名、能否切到 `aibuzz`、`junshi_app` 是否存在、老表属主、新表是否已存在、两个开关行是否已开着）。不过就停，什么都没改。
- 第 1 段：16 张新表和 28 个索引，给 `junshi_app` 授权；最后**显式建开关行** `ops-plan`、`advisor-runtime`，`enabled=false`，已有的行不动。为什么放在这里：发布后不能靠「没有行就按默认值」，而运营后台的功能开关页（`routes/admin.ts` 的 `FEATURE_FLAG_CATALOG`）不管这两个 key，建不了行；这一步本来就有能写库的账号在场。线上代码不读这些表和开关，执行它对线上没有影响。
- 第 2 段：四张老表加可空列：`user_journey` 2 列、`session` 1 列、`memory` 1 列、`casefile_order` 15 列。不设默认值，只改表定义、不重写数据，但每张表要拿一下排他锁。设了 `lock_timeout 5s`，拿不到锁就整段回滚，挑低峰重跑这一段即可。**挑低峰执行。**
- 第 3 段：老表上两个索引，用 `CONCURRENTLY`，不挡读写；表大会慢一些。
- 第 4 段：执行后的只读核对。

**执行后**（第 4 段会打印出来）：16 行新表，属主都是 `aibuzz`，`junshi_app` 的四项权限全是 `t`；老表新列 4 行（casefile_order 15、memory 1、session 1、user_journey 2）；两个老表索引 `indisvalid = t`；开关行 `advisor-runtime`、`ops-plan` 两行都是 `f`。最后删掉临时迁移账号。

**pgvector**：这次没改 `pgvector.sql`，这份 SQL 也不碰向量列。但要注意：发布工具的结构比对会把库里多出来的、Prisma 不认识的列当成差异（2026-12-12 在 PG18 上模拟过：多一列 `memory.embedding_vec` 加一个索引，`migrate diff --exit-code` 返回 2，要求删列删索引）。2026-11-25 那次 `--schema-reviewed` 在正式库通过了，说明当时正式库没有向量列。如果那之后有人在正式库跑过 `pgvector.sql`，这次发布会在结构比对这一步被拦下，和这份 SQL 无关。所以执行前多查一句，应当查不到行：
```sql
SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'embedding_vec';
```
查到了就先停，找统筹定怎么处理（发布工具目前不支持向量列）。

**回退**：旧代码 `02e0f208` 不读新表和新列，留着不影响回退发布，不要因为回退去删表。

## 2. 发布机测试库：不用手动同步

发布工具在备用机上跑全量测试，连的是同一个 RDS 上的 `junshi_migration_test`（`/etc/junshi/release-test.env`）。`cluster_remote.py` 的 build 用 `npm test` 跑全量，而 `server/package.json` 里有 `pretest`：`prisma db push --skip-generate --accept-data-loss`，读的是同一份 `.env.test`。所以每次发布跑测试之前，测试库的表结构会自动同步到目标版本，不需要人工先跑一遍。2026-12-12 首次上线就是这样过的（全量 2331 项，2329 通过、2 项原有跳过）。本文的早期版本写过「要先手动同步」，那是没看到 `pretest`，已更正。

`release-test.env` 里的账号不是 `junshi_app`，库名也不是 `junshi_prod`，发布工具自己会核对这两点；`--accept-data-loss` 只会落在测试库上。

**备用机内存**：构建前工具要求备用机可用内存不少于 3 GiB（`/proc/meminfo` 的 `MemAvailable`），不够就在预检停下，不切流、线上不变。B 机只有 7.4 GiB、没有 swap，还跑着账号中心和声量AI 的热备。2026-12-12 第一次发布就停在这里（差 140 MB）：B 上的军师备用进程连续跑了 17 天，占 1.2 GB。处理办法是用发布工具自己的锁、停领单和排空流程（`Cluster.acquire_lock` / `drain`）把这个零权重的备用进程按原版本重启一次，确认在途请求和未完成任务都是零、探活通过，再重新发布。不要为了过预检去改 3 GiB 这个门槛。

## 3. 发布代码（运维）

```bash
bash scripts/deploy-prod.sh --plan            # 先看计划：会提示 schema 变了
bash scripts/deploy-prod.sh --schema-reviewed
```

- `--schema-reviewed` 只读对比 RDS 和目标结构（`cluster_remote.py` 的 `schema_check`，就是 `prisma migrate diff --from-url <运行账号的 DATABASE_URL> --to-schema-datamodel prisma/schema.prisma --exit-code`），不执行 DDL。§1 没做完，这一步会拦下来，不会切流。
- 服务端新依赖 `@temporalio/client` 1.28.0（纯 JS，不含原生模块，不需要系统包），随 `npm ci` 安装。API 进程**启动时不连** Temporal，只在参谋运行时名单里的开通发消息时才连（`advisorRuntime.ts`）。
- 发布后两台 API 和 A 机定时进程会多出 5 个定时任务：`ops-plan-topics`、`ops-plan-swap`、`ops-plan-outbox`、`ops-plan-register`、`ops-plan-biz-import`。开关关着时它们每轮只读开关、空跑一次，每小时大约多 32 行 `[scheduler] … ok` 日志。

## 4. 开关全关时，现有用户看到什么

结论：小程序、H5、PC 工作台、运营后台对现有用户**没有可见变化**。下面是逐项核对代码的依据。上线准备时发现的两处不一致（企业资料接口没挂开关、开关缓存把默认值串给别的调用方）已在同一个 PR 里修掉，见本节最后。

**由开关管住的**
- `routes/opsPlan.ts` 的 46 个接口一开头都调 `requireOn`：用户接口回 404 `OPS_PLAN_DISABLED`，服务间接口在鉴权之后回 503（`opsPlanEnabled()`，`services/opsPlanGrant.ts:39`；开关行不存在也算关）。
- `routes/businessProfile.ts` 的 14 个企业资料接口在插件级 `onRequest` 钩子里先判断 `opsPlanEnabled()`，关着回同样的 404 `OPS_PLAN_DISABLED`（先于鉴权、套餐闸和读 body）。连同 `opsPlan.ts` 里同前缀的 diagnosis、plan-rank，`/api/business-profile/*` 全部挡住。无套餐放行名单（`app.ts` 的 `ALLOW_NONE_PREFIX`）保留：开关开了以后，没买套餐的用户照旧能建档。
- 五个定时任务（`ops-plan-topics/swap/outbox/register/biz-import`）一律以默认 `false` 读开关。
- 套餐闸里新加的「有生效开通就放行」只对 `/api/ops-plan/` 路径生效，这些路径本身都是 404。
- 登录时领取挂起的开通（`identityProvisioning.ts`、`studioWeb.ts`）会先判断 `opsPlanEnabled()`。
- 军师调声量AI（`services/opsOutbox.ts`、`opsRegister.ts`）先判断开关，再判断 `OPS_STUDIO_API_BASE` / `OPS_STUDIO_S2S_TOKEN` 是否都配了，两个条件都满足才发请求。
- 参谋运行时：`advisor-runtime` 开关不在时，名单为空（`services/advisorFlag.ts`），一律走老的参谋团对话。

**由数据决定、现有数据下结果不变的**
- 会话列表和搜索加了 `opsGrantId: null` 条件（`routes/sessions.ts`、`routes/search.ts`）。现有会话这一列全是 null，结果和以前一样。
- 案卷视图加了「不显示运营方案的未来任务」（`casefile.ts`）。现有军令这一列全是 null，条件恒为真。
- 普通对话组上下文时多查一次 `ops_plan_grant`（`context.ts` → `opsBiz.ts`）。没有开通时经营数据块的文字和以前逐字相同，只多一次数据库往返。
- 生成链路的运营方案分支只由 `opsPlan.ts` 传入的 `ops` 触发，普通对话的计费、额度预扣不变。
- 账号注销会多清几张新表，没有数据时什么都不删。

**上线准备时修掉的两处（2026-12-12）**
1. **企业资料接口原来没挂开关**。第一段契约 §22 原本决定「军师这边全是新增接口，小程序不调，不加开关」，统筹改了这个决定：这组接口唯一的调用方是声量AI 的运营方案页面；不挂开关的话，任何登录用户（包括没买套餐的）都能直接调 parse-text / parse-file / diagnosis，花主模型的钱，还会改写小程序读的档案。现在全部挂在 `ops-plan` 后面。parse 接口的单独限流还没做，记在 13-todo。
2. **开关缓存把默认值串给别的调用方**。`services/featureFlag.ts` 原来缓存的是「套过默认值的布尔」。开关行不存在时，定时任务 `ops-plan-topics`、`ops-plan-swap` 以默认 `true` 读一次，就把 `true` 写进缓存，之后 60 秒内运营方案的接口以默认 `false` 读也拿到 `true`。等于没有开关行时，运营方案接口随定时任务时开时关。现在缓存只存行的状态（有行时的 enabled，或「没有行」），默认值由各调用方读出来之后自己套；两个定时任务也补上了 `false`；SQL 第 1 段显式建关着的开关行。全仓核对过：修之前同一个 key 用不同默认值读的只有 `ops-plan`。守卫 `server/test/featureFlagDefaults.test.ts`。

**只在运营后台能看到**
- 模型路由页多了一个「参谋运行时（advisor）」用途，显示未配置。
- 成本页多了一类 kind 标签。
- 新接口 `GET /admin/ops-plan/grants/:id/chat-usage`（只查管理员）。后台导航没改。

## 5. 配置清单

### 5.1 环境变量（两台 `/etc/junshi/junshi-prod.env`）

| 变量 | 默认 / 没配时 | 这次要配成 | 依据（代码） |
|---|---|---|---|
| `JUNSHI_PLAN_GRANT_ENABLED` | 不是 `true` 就不放行：所有 s2s 接口（代售套餐和运营方案）回 503 `PLAN_GRANT_DISABLED` | 已是 `true`（2026-11-25 打开），不动 | `services/externalPlanGrant.ts:43` |
| `JUNSHI_PLAN_GRANT_AUDIENCE` | `junshi-plan-grant` | 不配（用默认） | 同上 `:44` |
| `JUNSHI_PLAN_GRANT_CLIENT_ID` | `aistar-junshi-grant` | 不配（用默认） | 同上 `:45` |
| `OPS_STUDIO_API_BASE` | 空：军师要发给声量AI 的通知只进 `ops_plan_outbox` 排队，不发；配好后定时任务补发 | 声量AI 后端的根地址（不带 `/api`，例如 `https://<声量AI 后端域名>`），由声量AI 给 | `services/opsOutbox.ts:82-87` |
| `OPS_STUDIO_S2S_TOKEN` | 空：同上 | 和声量AI 的 `AEP_OPS_PLAN_S2S_TOKEN` **同一个值**，由声量AI 生成后两边各存一份，不进仓库 | `services/opsOutbox.ts:82-90`、`server/.env.example:53` |
| `TEMPORAL_ADDRESS` / `TEMPORAL_NAMESPACE` / `ADVISOR_TASK_QUEUE` | `localhost:7233` / `default` / `advisor`；只在参谋运行时名单里的开通发消息时才用 | 这一次**不配**，放到参谋运行时上线时 | `services/advisorRuntime.ts:49-55` |

`SPECIALIST_BILLING_READY` 不是环境变量，是代码里写死的常量 `false`（`services/opsTeam.ts:100`）。和声量AI 的「冻结 / 结算 / 释放」三个接口（第五段契约 §6）对齐之前，专项参谋一律不开放（卡片 `open:false`，申请接口回 409 `OPS_SPECIALIST_CLOSED`），后台的 `specialists` 配置也打不开它。要开放得改代码再发布。

### 5.2 声量AI 调军师（入站，机器令牌）

全部用账号中心的机器令牌，**和代售套餐同一个客户端、同一个 aud、同一个 scope**。`aistar-junshi-grant` 在 2026-11-25 已经上线，不用新登记客户端（`services/externalPlanGrant.ts:34`、`authorizePlanGrantCaller`；第二段契约 §1）：

- 客户端 `aistar-junshi-grant`，`client_credentials`，`aud=junshi-plan-grant`，`scope=junshi:plan.grant`。

| 接口 | 用途 | 开关关着时 |
|---|---|---|
| `POST /api/s2s/ops-plan-openings` | 开通通知（按 `source + orderNo` 防重） | 503 `OPS_PLAN_DISABLED` |
| `POST /api/s2s/ops-plan-openings/revoke` | 撤销 | 503 |
| `POST /api/s2s/ops-plan-openings/settings` | 改设置（整份覆盖，只收更大的版本号） | 503 |
| `GET /api/s2s/ops-plan-openings/:source/:orderNo` | 对账 | 503 |
| `POST /api/s2s/ops-plan-receipts` | 制作回执（按 `source + receiptId` 防重） | 503 |

### 5.3 军师调声量AI（出站，静态令牌）

`Authorization: Bearer <OPS_STUDIO_S2S_TOKEN>`，地址 `{OPS_STUDIO_API_BASE}` 加下面的路径。失败按指数退避重试，最多 12 次，间隔最长 6 小时（`services/opsOutbox.ts`）：

| 路径 | 用途 | 依据 |
|---|---|---|
| `/api/s2s/ops-plan/productions` | 登记制作任务 | `services/opsRegister.ts:18` |
| `/api/s2s/ops-plan/plan-adjustments` | 计划调整后把做好的内容放回待确认 | `services/opsOutbox.ts:40` |
| `/api/s2s/ops-plan/upcoming-pauses` | 暂停同步（整份暂停 key + revision） | `services/opsOutbox.ts:41` |

### 5.4 运营开关（`feature_flag` 表）

`ops-plan`、`advisor-runtime` 不在运营后台功能开关页的目录里（`routes/admin.ts` 的 `FEATURE_FLAG_CATALOG`），后台拨不了，建行和开关都用命令（§6）。行由建表 SQL 第 1 段显式建好，`enabled=false`。

| 开关 | 行不存在时 | 打开后 | payload 字段（不填用默认） |
|---|---|---|---|
| `ops-plan` | 关（所有读法都以默认 `false` 读） | 运营方案全部接口、定时任务、军师调声量AI | `advisorRequireJunshiPlan`（默认 `false`：参谋团对话不要求军师套餐、不扣军师 token）· `advisorDailyMessages`（默认 50/天）· `lobbyDailyMessages`（默认 20/天）· `specialists`（被 `SPECIALIST_BILLING_READY=false` 压住，填了也不生效） |
| `advisor-runtime` | 关 | 只有 `payload.grants` 名单里的开通走新运行时 | 见 `docs/ADVISOR_RUNTIME_DEPLOYMENT.md`；这一次不开 |
| `biz-profile-context` | 关 | 企业资料注入对话上下文 | 第一段契约 §21；这一次不开 |

## 6. 打开顺序、验收、回退

**打开顺序**
1. §1–§3 做完，两台 API 健康、ALB 就绪，开关都关着。先在线上确认 §4 的现象：机器令牌调 `POST /api/s2s/ops-plan-openings` 得到 503 `OPS_PLAN_DISABLED`；用户令牌调 `GET /api/ops-plan/current` 得到 404。
2. 两台配 `OPS_STUDIO_API_BASE`、`OPS_STUDIO_S2S_TOKEN`（改前备份 env 文件），重启后核对进程环境。开关还关着，这一步什么都不会发。
3. 在 A 机当前版本的 `server/` 目录下用运行账号打开 `ops-plan`（payload 先不动，按默认）。各进程缓存 60 秒，等一分钟再验：
   ```bash
   cd /opt/junshi/releases/<当前完整 SHA>/server
   node --env-file=/etc/junshi/junshi-prod.env --input-type=module -e "
     const { setFeatureFlag } = await import('./dist/services/featureFlag.js');
     const { prisma } = await import('./dist/db.js');
     await setFeatureFlag('ops-plan', true);
     console.log(await prisma.featureFlag.findUnique({ where: { id: 'ops-plan' } }));
     await prisma.\$disconnect();"
   ```
   关掉就把 `true` 换成 `false`。这条命令没在线上跑过；`setFeatureFlag` 只做一次 upsert，不动 payload。
4. 通知声量AI 打开入口（只给内部测试账号）。

**验收**（内部测试账号）
- 声量AI 开通一份 → 军师 200 `applied`，或者用户还没进过军师时 202 `pending`，进军师后领取；同一订单号重放返回 `replay:true`。
- `GET /api/ops-plan/current` 能读到这份开通，计划里有本周任务。
- 10 分钟内 `ops_plan_outbox` 里 `register` 的条目变成已发送，声量AI 那边能看到登记的任务；改一次暂停，`pauses` 当场发出。
- 声量AI 发一条制作回执 → 对应任务状态更新；同一个 `receiptId` 重放返回第一次的结果。
- 撤销这份开通 → 未做完的未来任务被删掉，`status='revoked'`。
- 三个服务 15 分钟内没有新的 error 日志。

**回退**
- 先让声量AI 关掉入口。
- 军师侧用上面的命令把 `ops-plan` 设成 `enabled=false`。不要删行：现在删行也是关（所有读法默认 `false`），但留着行，payload 里的配置就还在。之后声量AI 的通知收到 503，按它的重试或人工流程处理；`ops_plan_outbox` 里没发出的留着，重新打开后补发。
- 代码要回退就照常发布旧版本：新表和新列留着不影响旧代码。

## 7. 上线前的演练记录

见 `docs/CHANGELOG.md` 2026-12-12 那一条：SQL 在临时 PG18 上的演练结果，以及 main 头在发布机同款命令下的全量测试结果。
