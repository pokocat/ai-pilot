# 军师 · 工程变更日志（CHANGELOG）

> 本文件承接原 `AGENTS.md` §14 的历史变更日志，按最新在上维护。
> 任何代码 / 配置 / 接口 / 数据结构变更，都必须在同次提交中更新受影响文档，并在本文顶部追加一条 `YYYY-MM-DD · 改动 · 影响面`。
> `AGENTS.md` 只保留工程执行必需信息与本文入口，以降低新 agent 初始加载上下文。

## 变更日志

### 2027-01-01 · 参谋可通过私有配置复用官方 DeepSeek · 影响面：模型路由、参谋进程和开通检查

- 运营后台保存固定引用。只有参谋进程和开通检查使用私有环境里的密钥，限定单个官方 deepseek-flash 端点。普通探活不读取，缺少配置时不调用。其他已配端点沿用原规则。
- 补了缺少密钥、改网址、换型号、换协议、跨用途和后台回显的回归测试。切换顺序与恢复步骤见参谋部署手册第 6 节。

### 2027-01-01 · 新版军师预发走查，补上资料上传的网关上限（未发布） · 影响面：`deploy/nginx.conf.example`、预发机

- **网关**：「资料」页上传（`/api/business-profile/library/files`）和建档传介绍（`/api/business-profile/onboarding/parse-file`）没有进放宽名单，页面写着不超过 20 MB，超过 10 MB 就会被 Nginx 拦下。模板里并入 `/api/knowledge/upload` 那条，上限 25 MB，超了返回 JSON 提示。**生产两台 Nginx 要随发布一起改**，这次没动。
- **验证**：在预发机上用临时 Nginx 跑这份模板，9 / 12 / 20 MB 三个接口都放行，26 MB 返回 413 和中文提示，没列出的接口仍是 10 MB。现有预发网关没改，12 MB 仍是 413。
- **预发**：`f094a180` 装在 `/opt/junshi-preprod-studio/releases/f094a180`，库是旧预发库的副本 `junshi_preprod_f094a180`，原库没动。建表脚本换成预发的库名和角色后执行，核对段全部通过。走查记录在声量AI 仓库 `docs/releases/junshi-crew-preprod-20270101.md`。
- **没有验证的**：Temporal 用的是命令行版加 SQLite，按生产方式装在 PostgreSQL 上没有演练；生产用的文字模型没有跑过；录音转写没有接真实服务。

### 2026-12-31 · 军师多段对话、待确认汇总、资料专区（未发布） · 影响面：`/ops-plan/conversations*`、`/ops-plan/grants/:id/{chat,pending,advisor/*}`、`/business-profile*`、`/knowledge/upload`、套餐禁写闸、参谋运行时 worker、表结构

2027-01-01 合入 main，没有发布。给声量AI 新版「军师」页面用，老页面和小程序现有版本的接口行为不变（下面单独标出的除外）。

- **多段对话**（契约 `docs/OPS_PLAN_SEGMENT5_CONTRACT.md` §12）：每份方案固定一段「日常安排」，另外可以新建多段；改名、置顶、删除（有没完成的任务时不能删）、标题搜索；开通前的对话单独成一段只读。新表 `ops_conversation`，`advisor_message` / `advisor_task` 加 `conversationId`。
- **待确认汇总**：`GET /ops-plan/grants/:id/pending`。建议放了 7 天，或说的那件事已经变了，读的时候标 `expired`，不能再确认。
- **资料专区**（契约 `docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md` §10）：文件、图片、录音、粘贴的文字上传后自动整理成一条条资料，用户核对后才对其他对话和制作生效；和现在的内容不一样时选更新或保留；删除文件时选保留或一起删；证件号、银行卡号隐去。新表 `biz_finding`，`knowledge_item` 加 7 列。
- **企业资料**：目录加 7 项（称呼、身份、从业经历、擅长、不能出现的画面、营业时间、毛利最高的产品），汇总接口带回分组、目录外的资料、全部待核对、一段「诸葛对你的了解」。
- **对话里用资料、记资料**：五位参谋都能用 `search_files` 查已核对文件的原文；诸葛直接接话时也有 `read_profile`。诸葛和另外几位用 `remember` 记老板说的事：企业资料的项目没填过就生效，和现在的不一样记为待核对；其他的记进「诸葛记下的」，声量AI 的制作团写内容时也读得到。没读出文字的文件不占每月整理份数。
- **行为变化（现有页面也受影响）**：
  - 参谋记企业资料（`record_profile`）：原来没填的直接填入，可以撤销；和现在不一样的才等确认。原来一律待确认。
  - 给参谋的【企业资料】只列已确认的，没确认的单独列出并写明不能当事实用。
  - 方案到期的用户仍可以改名、删除对话，修改、核对和下载资料；原来回 403 `PLAN_EXPIRED`。
  - 参谋运行时追问时只带同一段对话里的附件。
- **配置**：`AI_TRANSCRIBE_BASE_URL` / `AI_TRANSCRIBE_API_KEY` / `AI_TRANSCRIBE_MODEL`（OpenAI 兼容的录音转写）。不配就不收录音，页面不显示录音格式。
- **发布前**：先执行 `deploy/sql/2026-12-31-conversations-library.sql`；API 和参谋进程 `junshi-advisor` 同一提交一起换。脚本要 PostgreSQL 16 以上（用到 `pg_has_role(…, 'SET')`），只认生产库名 `junshi_prod`、属主 `aibuzz`、应用角色 `junshi_app`。两台 Nginx 也要按模板放宽上传，见下一条。
- **验证**：2027-01-01 本机用真实文字模型走通对话和资料从上传到核对；后端、参谋运行时、app、admin 回归通过。`cards.test.ts` 的送卦用例写死了 2026 年，跨年后失败，改为取当前年份。
- **没有验证的**：看图没有用真实模型跑过；录音转写没有接真实服务；~~SQL 没有在预发库执行过。~~ 2027-01-01 已在预发副本库执行并走完流程，看图也用真实模型读过价目表，见下一条。

### 2026-12-17 · 诸葛对话带图片和资料上线，图片上传网关放宽到 45MB · 影响面：A/B 两台 `junshi-api`、A 机 `junshi-scheduler`、两台 Nginx

时间均为北京时间。来源 main `ed64bb5509076accc230ce90357833a96c5ef9dd`（PR #64 合并后），上一版两台都是 `22869086`（2026-12-12）。没有表结构变化。

- **发布（12:12–12:30）**：`deploy-prod.sh`，预检两台健康、结构没变。B 上构建并验证：全量 2332 项，2330 通过、2 项原有跳过、0 失败；`test:profile` 12/12；admin 108/108。产物 `adb522dcdbbc2f0f7d57dcc7258e969db0d42162ec4c98aff4b8f998fc27912f`。12:26:27 B 换版，12:26:36 流量切到 B；12:29:54 A 换版，12:29:58 定时进程换版，12:30:04 流量切回 A（A=100、B=0）。
- **网关（约 12:33）**：对话图片业务上限是 40MB（超过 10MB 的由军师压缩），但网关对 `/api/chat/image-upload` 用的是全站 10MB，10MB 以上的图被挡在网关。经用户同意，两台 `/etc/nginx/junshi-common.conf` 单独加一条 `client_max_body_size 45m`，超过时回 413 `IMAGE_TOO_LARGE`。原文件备份在两台的 `/root/nginx-backups/junshi-common.conf.20261217-image-upload`。`deploy/nginx.conf.example` 和 `docs/DEPLOYMENT.md` 同步。
- **核对**：公网健康检查 200；两个上传接口不带令牌回 401；11MB 请求能到军师，46MB 回 413 `IMAGE_TOO_LARGE`，其他接口仍是 10MB。两台重启次数 0，换版后日志没有警告和报错。
- **合并前的检查**：同一提交跑了两遍后端回归，其中一遍 `claudeStreamPersistence` 的「空正文」用例失败（领任务那一步返回空，没走到这次改的代码），重跑通过。发布机上的全量也通过。
- **没有验证的**：没有在线上真实发消息；参谋团对话带附件没有在页面上真实联调。`advisor-runtime` 开关仍关着，参谋运行时没有发布。
- **回退**：发布上一版 `22869086`，没有表结构要处理。网关那条可以保留。

### 2026-12-17 · 开通前的诸葛对话能带图片和资料 · 影响面：`POST /ops-plan/lobby/chat`、套餐禁写闸、资料引用、`OpsChatMessage`

- 原因：声量AI 网页 12-17 起把诸葛对话作为「今天」的默认对话，它没有上传入口，接口也不收附件；而没买军师套餐的人连上传接口都会被 403 `PLAN_REQUIRED` 拦下。
- `OpsLobbySend.refs` 收图片和资料（最多 9 份）；禁写闸对账号中心令牌（`aud` 含 `junshi-api`）放行 `/chat/image-upload`、`/knowledge/upload`，只在 `ops-plan` 开关开着时生效，额度不变；小程序老登录态不变。
- 对话历史带回附件（`OpsChatMessage.refs`，参谋团老对话同样有）。
- 资料传完就能发：回答前由军师等正文取好（`waitForFreshDocs`，最多 25 秒，三种对话都走）；正文已落库、还在切片的直接用。
- 诸葛和参谋团老对话里追问时，最近一批资料的全文继续给模型（`earlierDocRefs`）。原来只有带附件的那一句有全文，后面只剩检索到的 120 字片段，会答「资料里没写」。
- 图片和资料一起发时，看图那一步不再误报「只收到一张图」（`imageObservation.ts`）；没有文字的扫描版 PDF 按读不出处理，不再把页码标记当正文（`docParse.ts`）。
- 参谋团新版后台（Temporal）同样：追问时带上前 10 条里最近一批资料和长文字附件（`advisorAttachments.earlierDocs`），只改 activity，不改流程代码，在跑的流程不受影响。
- 诸葛和参谋团老对话的材料里写明这条消息带了哪些附件（`generationWorker.attachmentList`）。只给正文时，真实模型会答「没收到」。
- 提示词 `ops-lobby.md`：先说清从图片、资料里看到了什么，读不出的直说。
- 不改表。上线顺序：军师先发，声量AI 网页后发。契约 §11.4，守卫 `test/opsPlanSegment5.test.ts`。

### 2026-12-12 · 运营方案代码上线，开关全关（正式库建表 + 主备滚动发布） · 影响面：正式库 `junshi_prod`、A/B 两台 `junshi-api`、A 机 `junshi-scheduler`、`docs/OPS_PLAN_LAUNCH.md`、`docs/DEPLOYMENT.md` §5.4a

时间均为北京时间。来源 main `063673023e648a6c5b27f22aedab45df328eaa15`（PR #62 合并后），上一版两台都是 `02e0f208`（2026-11-25）。

- **建表（10:05）**：执行前核对 RDS `pgm-bp1gp4819mbs30z3` 最近一次全量快照成功（12-12 05:06 结束）、日志备份开启；库里没有超过 1 分钟的事务，没有 `embedding_vec` 列，没有 `ops-plan` / `advisor-runtime` 开关行；四张老表都很小（`memory` 1846 行最大）。临时高权限账号 `junshi_ddl_20261212` 经 A 机转发连库，执行 `deploy/sql/2026-12-12-ops-plan-advisor.sql`，一秒内跑完，没有报错。第 4 段核对：16 张新表属主 `aibuzz`、`junshi_app` 读写四项全是 `t`；老表新列 casefile_order 15、memory 1、session 1、user_journey 2；两个老表索引 `indisvalid = t`；开关行 `advisor-runtime`、`ops-plan` 都是 `f`。临时账号名下没有任何对象，已删除并核对不在账号列表里。
- **第一次发布停在预检（10:06）**：备用机 B 的 `MemAvailable` 是 2.86 GiB，比工具要求的 3 GiB 少 140 MB，工具没有构建、没有切流，线上不变。B 上的军师备用进程从 11-25 起连续运行，占 1.2 GB。用发布工具自己的锁、停领单和排空流程把它按原版本 `02e0f208` 重启了一次（10:09:54；在途请求 0，generation / creative / video / clone / effects 未完成数全 0；重启后探活和 ALB 就绪通过），B 可用内存升到 3.8 GiB。这一步在常规发布流程之外，做法写进了 `docs/OPS_PLAN_LAUNCH.md` §2。
- **发布（10:10–10:27）**：`deploy-prod.sh --schema-reviewed`。B 上构建并验证：全量 2331 项，2329 通过、2 项原有跳过、0 失败；`test:profile` 12/12；admin 108/108。产物 `bd046480b8eab6f91b1c68291db4fde22b38a56dbfc597c29fe810da33970893`。结构只读比对通过。10:24:06 B 换版，10:24:16 流量切到 B；10:27:35 A 换版，10:27:40 A 机定时进程换版，10:27:48 流量切回 A（A=100、B=0）。两台排空时在途请求和未完成任务都是 0。回执在发布机本地 `.deploy-logs/cluster-06367302-7be64a6a2ae9/state.json`。
- **发布后核对**：公网 `/api/health`、`/api/health/ready` 200，`/api/plans` 正常，`/admin/` 200。`GET /api/ops-plan/current`、`GET /api/business-profile`、`GET /api/business-profile/diagnosis` 都回 404 `OPS_PLAN_DISABLED`；不带令牌的 `POST /api/s2s/ops-plan-openings` 回 401。两台 `junshi-api` 和 A 机 `junshi-scheduler` 都跑在新版本目录，重启次数 0，换版后的日志没有 error / warn，没有 `does not exist`、`P2021`、`P2022` 之类的缺表缺列报错，5xx 为 0。定时进程登记了 24 个任务，含 5 个 `ops-plan-*`；10:39 再看，`ops-plan-outbox`、`ops-plan-biz-import` 各跑过两轮、`ops-plan-register` 一轮，都是 ok（开关关着，空跑几毫秒），`ops-plan-swap`、`ops-plan-topics` 间隔长还没到；上线 12 分钟内 API 没有 error 日志、没有 5xx，两个进程重启次数都是 0。运行账号只读查库：两个开关行都是 false，`ops_plan_grant`、`ops_plan_outbox`、`advisor_message` 和带 `opsGrantId` 的会话都是 0 行。
- **没有验证的**：周六上午真实用户请求很少，A 换版后头几分钟里非探活请求只有个位数；没有登录小程序或后台实际操作；运营方案功能在线上没跑过（开关关着）；回退没有演练。
- **文档更正**：`docs/OPS_PLAN_LAUNCH.md` §2 原来写「发布前要手动给发布机测试库同步表结构」，不对：`npm test` 的 `pretest` 会在跑测试前对测试库执行 `prisma db push`。这次没有手动同步，发布工具自己过了。`docs/DEPLOYMENT.md` §5.4a 同步更正。
- **还没做**：手册第 4 步起（两边环境变量、打开 `ops-plan`、验收），以及参谋运行时。

### 2026-12-12 · 开关缓存不再把默认值串给别的调用方；企业资料接口挂上运营方案开关 · 影响面：`services/featureFlag.ts`（所有功能开关）、`/api/business-profile/*`、定时任务 `ops-plan-topics/swap`、`deploy/sql/2026-12-12-ops-plan-advisor.sql`

- **开关缓存（所有开关）**：`isFeatureEnabled` 的 60 秒缓存原来存的是「套过默认值的布尔」。开关行不存在时，定时任务 `ops-plan-topics`、`ops-plan-swap`（以默认 `true` 读）一跑，就把 `ops-plan` → true 写进缓存，之后 60 秒内运营方案的 46 个接口（以默认 `false` 读）也是开的，等于时开时关。新测试在修之前的代码上复现出来了：定时任务读过之后 `opsPlanEnabled()` 返回 true。现在缓存只存行的状态（有行时的 enabled，或「没有行」），默认值由调用方读出来后自己套；两个定时任务也补上了 `false`。全仓核对过：修之前同一个 key 用不同默认值读的只有 `ops-plan`，其余 key 行为不变。守卫 `test/featureFlagDefaults.test.ts`（无行时先以默认 true 读、再以默认 false 读，结果必须是 false）。
- **企业资料接口**：`/api/business-profile/*` 的 14 个接口原来按第一段契约 §22 没挂开关。统筹改了这个决定，现在都先过 `ops-plan`，关着回 404 `OPS_PLAN_DISABLED`。挂在插件级 `onRequest`，先于鉴权、套餐闸和读 body。无套餐放行名单保留。parse-text / parse-file 的单独限流这次不做，记 13-todo。
- **建表 SQL**：第 1 段末尾显式建开关行 `ops-plan`、`advisor-runtime`，`enabled=false`，已有的行不动；第 0 段遇到这两行已存在且开着就停。理由：运营后台功能开关页不管这两个 key，建不了行。上线手册 §6 改成用命令开关，不走后台。
- 验证（Mini，Node 24.12.0，独立 PG18）：`tsc --noEmit` 0；涉及开关、企业资料和运营方案的 29 个测试文件 606/606；`test:profile` 12/12；SQL 演练重跑，`migrate diff` 无差异、`schema_check` 通过、两行开关都是关，已开着的开关行会被第 0 段拦下。没有重跑全量。

### 2026-12-12 · 运营方案首次上线的建表 SQL 与上线手册 · 影响面：`deploy/sql/`、`docs/OPS_PLAN_LAUNCH.md`、`docs/DEPLOYMENT.md` §5.4a、`docs/agents/13-todo.md`

- 新增 `deploy/sql/2026-12-12-ops-plan-advisor.sql`，正式库从 `02e0f208` 升到 main `d1e86217`。DDL 由 `prisma migrate diff --from-schema-datamodel <02e0f208 的 schema> --to-schema-datamodel prisma/schema.prisma --script` 生成后原样照抄，内容是 16 张新表加 28 个索引、4 张老表加可空列（共 19 列）、老表上 2 个索引；没有 DROP、没有改类型。照 2026-11-24 的做法，由临时迁移账号 `SET ROLE aibuzz` 执行，再给 `junshi_app` 授读写。全文分五段：第 0 段只读检查，不过就停；第 2 段改老表，单独一个事务，`lock_timeout 5s`，挑低峰执行；第 3 段的老表索引用 `CONCURRENTLY`；第 4 段是执行后核对。这次没有执行，也没有连线上。
- 新增 `docs/OPS_PLAN_LAUNCH.md`，按真实顺序写了：建表 → 同步发布机测试库 `junshi_migration_test` 的表结构（发布工具不会给测试库建表）→ `deploy-prod.sh --schema-reviewed` → 配 `OPS_STUDIO_API_BASE` / `OPS_STUDIO_S2S_TOKEN` → 打开 `ops-plan` → 验收 → 回退。另有对照代码逐项核对的配置清单，以及开关全关时对现有用户影响的依据。参谋运行时排在它之后，按 `docs/ADVISOR_RUNTIME_DEPLOYMENT.md` 上。
- 只读核对发现两处和「开关全关就没有影响」不一致，已记入 13-todo，等统筹拍板。代码没改。① `/api/business-profile/*` 的 14 个接口按第一段契约 §22 没挂开关，发布即开放。② `ops-plan-topics`、`ops-plan-swap` 两个定时任务在开关行不存在时当作开，所以关运营方案只能设 `enabled=false`，不能删行。
- Mini 临时 PG18（18.6）演练（Node 24.12.0）：用 `02e0f208` 的 schema `db push` 建库，模拟属主 `aibuzz`、运行账号 `junshi_app`、临时迁移账号。执行 SQL 之前，发布工具的 `schema_check`（`cluster_remote.py` 原样调用）不过，这是对照；执行之后 `prisma migrate diff --from-url … --to-schema-datamodel <main> --exit-code` 退出码 0、无差异，`schema_check` 返回 `schema_matches_database: true`。16 张表属主都是 `aibuzz`，`junshi_app` 读写都通；重跑整份文件、或用不能切到 `aibuzz` 的账号跑，都在第 0 段被拦下，没有改动。这台 PG18 没有 pgvector 扩展，所以向量列用 tsvector 列加索引来模拟：`migrate diff` 返回 2，要求删掉。也就是说，正式库只要有向量列，结构比对就会拦下（11-25 那次通过了，说明当时没有）。手册里加了执行前的检查。
- main 头（`8937ffa9`，含 `d1e86217`）按发布机的同款命令在 Mini 上跑（Node 24.12.0、独立 PG18 测试库、仓库 `.env.test`，没有任何运营方案开关）：`npm ci` → `prisma generate` → `npm run build` → 全量 2327 项（2325 通过、2 项原有跳过、0 失败）→ `test:profile` 12/12 → `scheduler.mjs --check` 通过（24 个任务，比之前多 5 个 `ops-plan-*`）。运营后台这次只改了 2 行，没有另外跑。

### 2026-12-12 · 参谋运行时上线准备评审补丁：周六必红的用例、批复不回 503、日志轮转、install.sh 切换

- 用例「名单里的开通不跑老的定时选题，名单外照旧」北京时间周六、周日 18:00 前必红：方案前 2 天是准备期（`OPS_PREP_DAYS`），周六开的方案第一条内容落到下周一、本周没有内容，而老的定时选题周末 18:00 前只出本周——产品规则如此，不是缺陷；用例用「现在」开方案又按「现在」扫，才随日子变。改成方案 2026-12-07（周一）开始、`runWithNow` 钉在周三 10:00 扫。修好后北京时间周六 00:36 在 Mini 上跑 36/36。
- 批奏折时通知流程失败不再回 503：库里已批，流程每 `approvalPollMinutes` 自己读库，只记日志、照常返回奏折（回 503 页面会把成功的批复当失败）。发消息那条仍是 503 + `saved:true`。
- `deploy/cluster/junshi-advisor.logrotate`：两份新日志按天、超 100 MB 提前、留 14 天、`copytruncate`；手册首次上线加「日志」一步（先查 A 机有没有通配规则，再装；SLS 采集配置加这两个文件；Temporal 启动时的 `shard status unknown` 不要触发告警）。
- `install.sh` 切 `current`：按 `uname` 分 GNU `mv -T` / BSD `mv -h`，切完核对 `readlink`，不再靠报错区分系统。
- numHistoryShards 保持 512（Mac mini、PG 18.6 实测，启动 5 分钟后）：512 分片常驻 273 MiB、空闲 CPU 单核 2.7%；64 分片 166 MiB、2.1%；都远低于「1 GB / 单核 10%」的改小门槛。手册加「上线前在 A 机核对可用内存」。日志实测：启动头几分钟约 4.8 MB，之后空闲约 2.4 KB/分钟；`config.yaml` 的日志级别改成可由 `TEMPORAL_LOG_LEVEL` 覆盖（默认仍 info）。
- 影响面：一条测试、批复接口失败路径、部署文件和手册。

### 2026-12-11 · 参谋运行时上线准备：自建 Temporal、编译后的 worker、发布接入、连不上时补发

- 新手册 `docs/ADVISOR_RUNTIME_DEPLOYMENT.md`：按第一次上线顺序写（库和角色 → 装 Temporal → namespace → 加表 → 带 worker 发布 → 路由和名单 → 开开关 → 发一条验收），含回滚、排查、连接数预算、改流程代码的规则。本次只写代码、脚本和文档，没碰线上。
- Temporal：A 机自建 1.32.3 单实例。`deploy/temporal/install.sh`（版本和 sha256 写死，不可变版本目录，库属主建表，只许逐个小版本升，不随发布重启）、`create-databases.sql`（RDS 管理账号建 `junshi_temporal` 角色和两个库，不需要超级用户）、`config.yaml`、`junshi-temporal.service`、env 样例。
- worker：`advisor/scripts/build.mjs` 编译到 `dist/`、引用改到 `server/dist`、流程代码预打包；SIGTERM 优雅关停（等手上的活最多 300 秒），JSON 行日志；`deploy/cluster/junshi-advisor.service` + env 样例（连接 3 条，不起 scheduler）。
- 发布：`production.json` 加 `advisor` 段（`enabled:false`，装好 Temporal 后评审提交再开）；`deploy_cluster.py` / `cluster_remote.py` 构建 advisor、切流前用新流程包重放在跑的流程（`dist/replayCheck.js`，失败停发布）、两台 API 之后换 worker、`--plan` 列 worker 与 Temporal 状态和流程代码是否变化；`test_release.py` 加 9 例（31 例全绿）；Temporal 探针用 A 机装的 `temporal` CLI，不依赖正在跑的旧版 API。
- Temporal 连不上：503 `ADVISOR_RUNTIME_UNAVAILABLE` 带 `saved:true` + `seq`（契约 `AdvisorSendUnavailable`，只加类型）；worker 每分钟补发 24 小时内没回的老板消息（`advisor/src/recovery.ts`）。
- 开开关：`server/scripts/advisorEnable.ts`（`npm run advisor:enable`）默认只读，`--add/--remove/--on/--off` 要 `--apply` 才写，名单只能显式传；`--on` 前检查表、路由、名单、Temporal 和 worker 在线。模型路由走运营后台现成的「参谋运行时」用途。
- 验证（Mac mini，devq 任务内临时起、结束即停）：临时 PG 18.6 上用「非超级用户 + CREATEDB/CREATEROLE」的管理账号跑 `create-databases.sql` 通过；`install.sh --no-systemd` 核对官方 darwin_arm64 包 sha256、库属主跑 setup/update-schema 到 1.19 / 1.14、属主自己建出 `btree_gin`，重复 `--first-install` 被拒、再跑幂等；temporal-server 1.32.3 起在 PG18 上、建 namespace（168h），空闲连接 25 条；advisor 测试 36 例连这台真服务端跑 35 过（唯一失败是北京时间周六零点后必红的「名单外照旧出选题」，原因和修法见下一条）；`npm run build` 出 `dist/` + 流程包，`NODE_ENV=production node dist/main.js` 连上并有 poller，SIGTERM 退出码 0；`dist/replayCheck.js`、`advisorEnable.ts`（只读、`--on` 检查不过拒绝）跑通，`advisorEnable.ts` 类型检查 0；`test_release.py` 31 例全绿、`bash -n` 通过。PG18 不在 Temporal 官方测试矩阵（只到 PG16），以上是我们自己实测。没在 Linux/systemd、RDS 上跑过。
- 影响面：新部署文件与脚本；API 发消息 503 多带两个字段；worker 运行方式。线上没有任何改动。

### 2026-12-11 · 参谋运行时：人设几项合成一本奏折；对老板称「你」

- `adjust_persona` 加 `items`（一次多项）：老板一句话交代的人设、口头禅、出镜方式一本奏折批一次，批准一起记成已确认；奏折标题收短成「定人设：人设、口头禅、出镜方式 3 项」，新内容放卡片正文。
- 契约 `AdvisorPersonaCard` 加 `entries: { itemKey, label, value }[]`（新类型 `AdvisorPersonaKey`）；`itemKey` 改为第一项，保留给只看一项的页面。
- 「说给老板听」补一句：对老板称「你」，不说「老板」。
- 人设写完回给模型的结果带 `note`：批过的已是已确认、收尾不提再确认；直接做的才提醒去企业资料确认。
- 影响面：advisor 工具参数、鸣璋提示词、人设卡契约（只加字段）。

### 2026-12-11 · 参谋运行时联调修正：驳回按改法重做一次、收尾只对老板说、「写进计划」不说「已交给制作」

- 老板驳回并写了原因：参谋照着改一次再交（不涉及要批的直接出卡；还涉及再递一本，摘要写明按哪句改的）；一件事最多一次，没写原因不重做。重做那一遍的回复只有写出具体的数或优惠承诺才再递（「价格私信我」直接出卡）；第一遍凡说到价格照旧要批。
- 所有给老板看的参谋消息（对话回复、干活说明、收尾）都加「说给老板听」：只说结果和老板下一步，不写「给诸葛的结论」「诸葛那边可以收了」；收尾话另由 `dropHandover` 去掉交接小句兜底。
- 诸葛加读工具 `read_todo`：老板这边的待办（说明生意、人设没定 / 待确认、企业素材提醒、待批、待确认、要拍、待回填），老板问「我要做什么」先读它。
- `write_script` / `swap_topic` / `campaign_retopic` 的回话和工具说明改成「脚本已写进计划，发布前一晚由 Agent 制作」，和页面「已排期」一致。
- 诸葛提示：老板说的和计划对不上时先查、告诉老板现在排的是什么、问要不要换，老板明确要换再派。
- 影响面：advisor 流程与提示词；契约不变。

### 2026-12-11 · 参谋运行时本机联调脚本

- `advisor/scripts/devStack.ts`（`npm run dev:stack`）：一个前台进程起本机 Temporal 开发服务（127.0.0.1:7233 / default，控制台 :8233）和参谋 worker，收信号两个都收干净；只用于本机联调。
- `server/scripts/advisorDevPrepare.ts`（`npm run advisor:dev-prepare -- <开通 id>`）：给联调库配 `advisor` 路由（指到 OPENAI_* 环境变量的端点）、开 `advisor-runtime` 并加名单、打印五位参谋权限；幂等，不动结构、不删业务数据、不打印 key。
- 影响面：只加脚本和 npm script，运行时代码不变。用法见 `docs/agents/11-build-run-verify.md` 参谋运行时一节。

### 2026-12-11 · 参谋运行时第二步 B：鸣璋、青衍、墨言接上，诸葛自己做复盘和调整，回填叫醒诸葛，转手和同时干活有上限 · 影响面：`advisor_task.source` 多 `event`、`advisor` 收五位、多 `sourceSeq`；`advisor_message` 多 `rev`；`ADVISOR_DEFAULTS` 多 `taskConcurrency` / `maxConsults` / `queuePollSeconds`；名单里的开通不再跑 `ops-plan-topics` 和回填后的老自动复盘；`loadOpsPrompt` 多找 `../server/prompts`；新提示词 `server/prompts/advisor-{ip,grow,copy}.md`

- 五位都接上：对话里 @ 谁由谁直接接，没 @ 由诸葛接、问到谁那一摊移交给谁（`transfer_to_<key>`）；诸葛 `assign_task` 派给任意一位（含自己），另外四位 `take_task` 自己接。去掉「还没接上」的说法。
- 写工具按参谋分（`TOOL_RULES`）：诸葛 `make_week_review`（`weekly_review` → `generateWeekReview`）、`apply_adjustments`（`adjust_plan` → `applyWeekAdjustments`）；鸣璋 `check_tone`（只出卡）、`adjust_persona`（直接做记待确认 `putChatValue`，批过记已确认 `putUserValue`）；青衍 `suggest_campaign`（只出卡）、`campaign_retopic`（`campaign_adjust` → `draftTopics` + `writeTopics`，同老对话 retopic）；墨言 `write_replies`（说到价格走 `price_replies`，否则 `reply_comments`，只出卡）、`write_copy`（只出卡）。只出卡的不改计划、不登记制作。`putChatValue` 的会话 id 放宽为可空。
- 回填叫醒：`PUT …/weeks/:week/fill` 写成功后，名单里的开通建一件诸葛的事（`source=event`，去重 `review:<周>`，周六以前 / 暂停 / 已生成不建），失败只记日志不影响回填，起流程失败留在排队、第二天到点开工补起；名单外照旧。老板贴评论让墨言回没有现成入口，只走对话。
- 名单里不重复做：`scanOpsTopics` 跳过名单里的开通（选题只由易谋按到点开工写），回填后的老自动复盘改走诸葛；`ops-plan-swap` 等固定规则照旧。
- 一件事里可以 `ask_colleague` 请别人看一眼：最多 3 次，记「谁请谁看」和回话，用量算进这件事；帮忙看的只给读工具、只回文字。每份开通同时干活的事最多 3 件，超了排队。
- 一件事只交一次：同一件事里同一个写工具、同样参数已经递过奏折的不再递第二本；提示里要求交付物只交一次。复盘卡文案改成「N 项指标，达标 M 项」。
- 读消息流多 `rev` / `updated`，请求可带 `changedSince`：奏折在别处批复、到期后，按 `after` 轮询的页面也能知道旧的那条变了（`advisor_message.rev`，契约 `AdvisorMessagesView`）。
- 对话里派出去或自己接下的事记 `advisor_task.sourceSeq`，开工时把老板那条消息的附件（存下的看图结果、文字附件）拼进给参谋的材料；`AdvisorTaskView.sourceSeq` 带出。
- 到点开工从今天起看（换内核后当天还空着的没人补）；同时补起 3 天内所有来源还在排队的事。回填叫醒起流程失败隔 1 秒重试一次，还失败才等到点开工。
- 诸葛复盘、按复盘调整、青衍按活动重出选题的模型调用记成 `kind=advisor`（`UsageMeta.auxKind`，`agentKey=advisor:<参谋>:<哪一步>`）；老网页路径照旧 `aux`。
- 人设结果卡（`AdvisorPersonaCard`，原来混在 `AdvisorTextCard` 里）多 `itemKey`、`confirmed`：页面在卡上放「去确认」入口，不用按标题猜改的哪一项。
- 墨言提示：老板没让说的价格、优惠不主动提（真实模型复跑 3 遍，回地址不再报价）。
- 真实模型（本地，同一 key / 模型，2026-12-11）：五位都走过对话，诸葛回填 → 复盘 → 调整奏折 → 批准 → 计划改了的链路通了；跑出来的问题（帮忙看的自己出卡、批过的又递一本、一件事交三张卡）已按上两条修，数字和内容问题见 13-todo。
- 缺陷：`loadOpsPrompt` 只按当前目录找提示词，worker 在 `advisor/` 下跑，诸葛复盘、青衍换方向都会报「提示词缺失」。多找一处 `../server/prompts`。守卫「回填叫醒诸葛」。
- 守卫：`advisor/test/advisor.test.ts`「鸣璋、青衍、墨言」「墨言写的回复说到价格」「回填叫醒诸葛」「名单里的开通不跑老的定时选题」「请别人看一眼」「同时干活的事有上限」；「@ 参谋」改成 @ 谁就由谁接。

### 2026-12-11 · 参谋运行时第二步 A：给页面用的接口——附件、往前翻、未读、有用 / 没用、快捷问题、结果卡种类 · 影响面：新表 `advisor_reader` / `advisor_feedback`（注销和重置都清）；`shared/contracts.d.ts` 参谋运行时一段；新接口 `POST …/advisor/read`、`PUT …/advisor/messages/:seq/feedback`、`GET …/advisor/quick-asks`；`GET …/advisor/messages` 多 `before` / `limit`

- 附件：老板发消息可以带 `refs`（同老对话：图片、知识、报告、项目、记忆；最多 9 个，图片只认自己的，不存在回 422 `REFERENCE_NOT_FOUND` + `missing`）和 `texts`（长文字附件，最多 3 份、每份 30000 字；正文仍限 2000 字，长的粘贴由页面转成文字附件）。参谋回话前先读材料：图片走老对话的看图规则（`chatImage` + `gateway.observeImageBatch`，结果存在那条消息上，重试不重读），文字附件每份给前 8000 字、合计 16000 字，截了就在材料里写明给了多少、还有多少没看到。读消息流原样带回 `refs` / `texts`。
- 往前翻：`before=<seq>` 拿更早的一页，`hasMore` 说还有没有；不带参数拿最新一页。
- 未读：每份开通一个「老板读到第几条」，`POST …/advisor/read` 只往前走；读消息流带 `unread`（条数 + 最新一条参谋消息是谁、前 40 字），老板自己的消息不算。
- 有用 / 没用：`PUT …/advisor/messages/:seq/feedback`，`value` 为 `up` / `down` / `null`（取消），只能标参谋的消息；读消息流带回 `feedback`。
- 快捷问题：`GET …/advisor/quick-asks`，用老参谋团的 `quickAsks` 按当前计划拼，按参谋分组。
- 结果卡加 `type`（script / topics / review / plan_change / copy / reply / campaign / persona / tone / note），老的脚本卡读出来补 `type:'script'`；奏折视图多 `seconds`（附议，这一步恒为空数组，只占位）。
- 守卫：`advisor/test/advisor.test.ts`「附件」「往前翻、未读、有用 / 没用」「快捷问题」；`server/test/accountDeletion.test.ts` 覆盖新表。

### 2026-12-11 · 参谋运行时第一步按评审改：写入与结果卡同一事务、等批按小段读库、@ 五位参谋、谁在干什么、易谋自己接活、对话收费开关 · 影响面：新表 `advisor_presence`；`GET …/advisor/messages` 多 `activity`、消息多 `to`；消息 kind 去掉 `decision` / `status`；`to` 收五位核心参谋；worker 连接池与并发

- 缺陷：写进计划和结果卡原来分两步，中间进程没了，重试会把写成的说成「没执行」（写脚本看到已有选题、换题指纹对不上）。改成同一个事务；重试看到结果卡直接返回并再排一次登记。守卫「写进计划之后、活动返回之前出错重试」。
- 缺陷：批复先写库再发信号，信号丢了流程会一直等到奏折到期才执行。改成每 `approvalPollMinutes`（默认 10 分钟）醒一次读库，信号只是让它早醒；到期按奏折的到期时间判断。守卫「批复的信号丢了」。
- 接口：`to` 收五位核心参谋（原来 @ 鸣璋直接 400）；@ 易谋由他直接接，@ 还没接上的由诸葛照实说；`to` 随消息存进消息流。读消息流同时带 `activity`（正在输入 / 正在写脚本 / 正在整理），存在新表 `advisor_presence`，调模型前写、干完 / 递奏折 / 失败清，5 分钟没续就不算。批复和过期不再另写消息，状态在奏折上。
- 对话里的易谋能用 `take_task` 自己接活（记「易谋接下这件事」，权限和奏折照旧），提示词去掉「请老板让诸葛派给你」；一件事做完不再调模型问诸葛（每件省一次请求）；到点开工不再跳过要拍的内容。
- 对话收费跟老参谋团同一个开关 `advisorRequireJunshiPlan`：开着时要套餐和额度，回完按真实 token 扣一次；任务不扣。
- worker 自己的 Prisma 连接池默认 3 条、活动并发默认 4（`docs/DEPLOYMENT.md` §5.4）。
- 测试：`advisor/test/advisor.test.ts` 18 例全绿（Mac mini Node 24，新加写入后重试、信号丢失、@ 参谋、易谋接活、谁在干什么、收费开关）；server / advisor tsc 0 错；server `accountDeletion` + `aiRoutes` 22/22。顺带修了假模型认不出工具成功的问题（原来所有「交回」都走了「没执行」那一支，旧用例没断言到）。
- 真实模型（本机测试库，OneToken `deepseek-v4.1-flash`，本机 Node 25）：到点开工 → 奏折 → 批准 3/3（13.6–17.6 秒，4 次请求，约 1.06 万输入 / 0.8–1.3 千输出，诸葛不再多一次）；对话移交 3/3（14.6–15.6 秒，3–4 次，4.9–6.8 千输入）；@ 易谋 → 易谋接活 → 奏折 → 批准 3/3（23–27 秒，对话加任务共 7–8 次，1.56–1.84 万输入 / 2.0–2.5 千输出）。补一句提示词（写工具 ok=true 就是已经写好）后又各跑 2 遍全过，交回里不再出现「等老板批」。

### 2026-12-11 · 参谋运行时第一步（诸葛 + 易谋，名单内的开通）· 影响面：新包 `advisor/`（独立 worker）；三张新表；`/api/ops-plan/grants/:id/advisor/*` 四个接口；模型新用途 `advisor`；`token_usage.kind='advisor'`；FeatureFlag `advisor-runtime`

- 照声量AI 仓库 `docs/advisor-agent-architecture.md` §12.1 做：OpenAI Agents SDK（TS，0.22.0）+ Temporal 1.28 + `@temporalio/openai-agents` 2.0.0，独立进程 `advisor/`（要 zod 4），API 进程只加 `@temporalio/client`。工程约束见 `docs/agents/08-backend.md` §8.5。
- 对话：每份开通一条流程，诸葛可移交给易谋（易谋直接回）或派活（交接单五行）；另外三位参谋没接，诸葛照实说。任务：易谋读资料、读计划、写脚本 / 换题；`confirm` 递奏折等批（批准、驳回、过期），`auto` 直接做留卡；批的时候计划变了就不执行。每天 09:00 到点开工（Temporal Schedule，暂停的跳过）。
- 新表 `advisor_message` / `advisor_task` / `advisor_memorial`，进 `resetBusinessData`，注销 purge 随开通删（`docs/agents/10-database.md`）。契约 `shared/contracts.d.ts`「参谋运行时第一步」。运营后台模型页多一个用途「参谋运行时」（只接 OpenAI 兼容方言），Token 用量页非用户用量多一栏。
- 只对 FeatureFlag `advisor-runtime` 的 `payload.grants` 名单开放，名单外 409 `ADVISOR_NOT_ENABLED`、老参谋团对话照旧；Temporal 连不上 503 `ADVISOR_RUNTIME_UNAVAILABLE`，不回落。
- 测试：`advisor/test/advisor.test.ts` 12 例（本地 Temporal 开发服务 + 假模型：移交、派活批准、重复批复、驳回、过期、等批时重启、干到一半重启、到点开工含暂停、模型失败、请求数上限、名单外、Temporal 连不上），Mac mini Node 24 全绿；server `accountDeletion` + `aiRoutes` 22/22；server / advisor tsc 0 错。
- 真实模型（本机测试库 `junshi_test_advisor`，OneToken `deepseek-v4.1-flash`，本机 Node 25）：「到点开工 → 易谋写脚本 → 奏折 → 批准 → 写进计划、登记进发件箱」3/3，每遍 14–17 秒、易谋 4 次请求、约 1.02 万输入 / 0.8–1.3 千输出 token，另有诸葛收到做完通知 1 次（约 490 输入，回「无」不说话）；「对话里诸葛移交给易谋」3/3，9–14 秒、3–4 次请求、3.5–5.2 千输入 / 0.6–0.7 千输出 token。三条脚本的标题、5–6 镜和讲的卖点都来自企业资料，没编数字。
- 还没做 / 没验的记在 `docs/agents/13-todo.md` 顶部。

### 2026-12-09 · 运营方案：军师在服务端登记制作记录给声量AI · 影响面：新定时任务 `ops-plan-register`；发件箱多一种 `register`；`casefile_order.opsRegisteredHash`（纯加法，需 `db push`）

- 统筹定：制作记录不再等用户打开页面才登记。今天起 8 天内、出好选题、还没发布的任务，由军师调声量AI `POST /api/s2s/ops-plan/productions`（声量AI 2442d739d，§14.10）登记，周日 21:00 就能开周一的工。每条的写法照抄声量AI 前端 `toRegisterTasks`，两边发同一份内容。
- 出选题（含退回后重出）、周调整采纳、参谋团换题、改当天发布时间、没传素材顺延之后马上排；定时 10 分钟兜底（进入 8 天窗口、马上排失败的）。声量AI ba2a2556e 起前端登记只补缺，已有记录的改动只认军师这条。改当天发布时间是同步的：返回前当场登记（前端随后重读声量AI），声量AI 失败时时间照改、接口照常 200、发件箱补发。内容指纹变了才再排；发件箱只存任务 id，发时现拼，失败退避、4xx 不重试。第三段契约 §5.3；守卫 `opsPlanSegment3.test.ts`「登记制作记录」。
- 声量AI 的 400 `OPS_PLAN_TASK_INVALID` 整批拒：发前按它的规则先筛（标题照 Java `strip` 连控制字符一起去）；仍被拒就拆成单条重排，坏的那条单独失败、记错误日志，其余照常登记。错误码读 `error.code`（联调发现原来读顶层 `code` 永远为空、不拆）。
- 发前就被筛掉的记 `skipped:<指纹>`：同一份内容只打一次错误日志，不再每轮扫描都打，内容变了再查。
- 指纹只在登记成功后记：已在发件箱的不重复排，失败的下一轮定时再排，被永久拒绝的记 `rejected:<指纹>` 不反复发（联调发现原来排队就记，整批失败后好的那条要等内容再变才重排）。
- 上线前要配好 `OPS_STUDIO_API_BASE` / `OPS_STUDIO_S2S_TOKEN`（同计划调整那把），否则只排队不发。

### 2026-12-09 · 运营方案三边联调的两处修正：<ask> 标签追问；选题看老板在对话里说过的 · 影响面：参谋团对话和开通前的诸葛对话的追问解析；出选题给模型的材料多一段

- 联调（deepseek-v4.1-flash）里模型学着 `<ops>` 把追问写成 `<ask>{"q":…,"options":[…]}</ask>`，原样进了正文、asks 为空。参谋团和开通前对话改用 `opsAsks`：```ask 照旧，`<ask>` 标签（单个对象、数组或 `{asks}`）一并解析，标签（含没写完的尾巴）一律从正文去掉；提示词写明用 ```ask。原军师对话的 `extractAsks` 不变。
- 老板只在开通前对话里说过做美甲、资料行业是「美业」，第 1 周干货写成了美发。出选题的材料加【老板在对话里说过的】（这份开通对话里老板最近 10 条，含开通前并进来的），提示词要求先看资料再看对话，只有大类时停在大类、不自己挑细分。
- 制作回执 `produced` 多一个 `reason:'revision_failed'`（声量AI 13ac4b284 加）：修改没做成、回到上一版待确认。原来 `reason` 只认 `plan_adjusted`，这种回执会 400；现在照收、状态改回 `review`，`production.reason` 记下，前端据此不提醒「有内容待确认」。军师对 `produced` 本来不发提醒。第三段契约 §5.1 / §5.2。
- 第 2 周第一次只出 1/7、第二次 7/7：已知，靠定时补，150 秒问题已进 `docs/RELEASE_SOP.md` §5 第 6 条。
- 守卫 `test/opsPlanSegment5.test.ts`。选题的改动没再跑真实模型，联调时复测。

### 2026-12-09 · 运营方案：前端对画板要的字段（话题、发布平台、参谋团进展、快捷问题）；按条回填的咨询数进合计 · 影响面：`OpsPlanTask.topics/channels`、`OpsTeamView.advisors[].progress`、`OpsChatView.quickAsks`、SETTINGS 可带 `settings.channels`、线索来源多一种 `posts`；出选题提示词多要 topics

- 3.3 话题：选题和话题同一次模型调用出（`server/prompts/ops-plan-topics.md` 加 topics：2–4 个、不带 #、不编店名品牌），存进选题，去 #、去重、每个 ≤15 字、最多 5 个；早先出的选题为 null。
- 3.3「计划发布到」、3.2「提醒你发布到抖音和视频号」：已发布的用回执里实际发到的。没发布的，统筹定归军师从企业资料读，声量AI 设置通知不带平台（`settings.channels` 只为兼容保留）。企业资料这一期没有发布平台这一项，所以为 null、前端不显示，等画板 2.3「发布账号」上线再接（分册 §13）。
- 3.1 / 3.2 参谋团进展：`progress {kind, label, text}`，只从真实状态推（正在回你、动作执行中、待你确认、易谋的制作中 / 待上传素材 / 待出选题、诸葛本周排期、本周做完的最后一件），推不出为 null；鸣璋的人设状态等「选择人设」上线。
- 6.1 快捷问题：按当前计划拼，每位最多 2 条，只用计划里真有的标题和阶段、不带数字，画板上的美甲示例不照抄。
- 3.2「需要你填写咨询数」用第四段按条回填（`metrics.leads`）。核对时发现原来按条的咨询数不进合计：现在这周没按周填、也没每天填时，第一步线索用各条合计（`source:'posts'`），复盘、数据页、周回填预填、对比同一口径；三种不相加。周复盘给模型的数字里，没填的步骤逐项写进数据缺口，咨询只来自各条合计时另注一句（原来三步全没填才写一句）。
- 契约：第三段 §1、第四段周回填与数据页、第五段 §2 / §3 / §3.1；守卫 `test/opsPlanSegment4.test.ts`、`test/opsPlanSegment5.test.ts`。

### 2026-12-09 · 运营方案：开通前的诸葛对话；选题耗时进上线核查 · 影响面：新接口 `GET/POST /api/ops-plan/lobby/chat`；套餐禁写闸放行 `POST /api/ops-plan/lobby/chat`；开通落地时把开通前的对话并进参谋团对话；`docs/RELEASE_SOP.md` §5 第 6 条

- 统筹定：网页开通前左栏（画板 1.1–2.3）照画板做诸葛引导。固定话术和按钮归前端；军师出老板自由提问的接口：只有诸葛，带企业资料、诊断、当前页面和页面上的方案做上下文，流式，同参谋团对话一套 SSE。未开通用户每天限条数（`ops-plan` 开关 `payload.lobbyDailyMessages`，缺省 20），不要求军师套餐、不扣 token 额度、不卖军师套餐。提示词 `server/prompts/ops-lobby.md`：不编数字和案例，价格照抄页面上的方案。
- 存储：会话 `opsGrantId = lobby:<userId>`，不进现有会话列表；开通落地（通知或领取）同一事务改挂这份开通，开通后参谋团对话前面就是这段问答（画板 3.1）。开关关着两个接口 404，原军师对话不变。第五段契约 §11；守卫 `test/opsPlanSegment5.test.ts`。
- 真实模型核对的遗留：选题超过 150 秒会失败，记进 `docs/RELEASE_SOP.md` §5 第 6 条，上线前用正式模型、关思考重测。

### 2026-12-09 · 运营方案：改当天发布时间；参谋权限开通后归军师 · 影响面：新接口 `PUT /api/ops-plan/grants/:id/tasks/:taskId/publish-time`；`casefile_order` 加 `opsPublishTime`（纯加法，`db push`）；任务 `publishAt` 不再恒为 19:00

- 统筹定：确认成片页「提醒时间 · 修改」只改这条当天几点，日期不动；换日期 409 `OPS_TASK_DATE_FIXED`，已发布、时间已过、方案已撤销都拒。改完前端照常重新登记到声量AI，军师不另发通知。第三段契约 §1.1；守卫 `test/opsPlanSegment3.test.ts`。
- 统筹定：开通后参谋权限归军师参谋团页管，声量AI 的改设置只改提醒时间、显示权限读 `GET …/team`；军师的接收逻辑不变（只清掉和上一版不同的权限），写进第五段契约 §3.1。

### 2026-12-09 · 运营方案：接收声量AI「改设置」通知 · 影响面：新接口 `POST /api/s2s/ops-plan-openings/settings`；`ops_plan_grant` 加 `settingsRevision`、`settingsAt`（纯加法，`db push`）

- 统筹定方案 A：用户开通后在声量AI 改提醒时间和四个权限，声量AI 发整份设置带版本号；军师只收比已存大的版本，回 `applied` / `stale` / `revoked`（都是 200），对不上的开通 409、没有的 404。不追溯，之后的动作和下一次周复盘按新的走。
- 四个权限在军师参谋团页也能改，哪边最后改算哪边：声量AI 这一版改动了的权限清掉军师页的对应改动。契约第五段 §3.1；守卫 `test/opsPlanSegment5.test.ts`。

### 2026-12-09 · 运营方案：真实模型核对与据此的修正 · 影响面：选题超时、周复盘给模型的数字与判断校验、表格导入单位换算、参谋团材料与协议、企业资料识别提示词

- 用 OneToken deepseek-v4.1-flash 把选题、脚本、下周调整、周复盘、每条点评、截图识别、表格识别、参谋团（谁接话、回答、@、交接）、几句话识别企业资料各真跑 5 次以上，记录 `docs/OPS_PLAN_REALMODEL_CHECK_2026-12-09.md`（只在这个模型上验过）。
- 改：选题超时用 `CHAT_TIMEOUT_MS`（150s）、写明「共 N 条一条不能少」、不许编从业年限等；周复盘没填的整周漏斗写「-」、带经营形态、三类判断缺一走纠错；表格表头「万元 / 千元」由代码换算；参谋材料加【系统里记着的经营数据】、说「记下了」必须带动作、协议块前的 ```ask 剥掉；企业资料没说难处不填问题、只在网上卖货选电商。
- 剩下的（OpenAI 协议关不掉思考、复盘视图没填显示 0、点评长度、截图账号级数字、选题漏条、参谋自拟价格）记在 §13 顶部。守卫 `test/opsPlanSegment4.test.ts`、`test/opsPlanSegment5.test.ts`。验证脚本 `server/scripts/ops-realmodel-check.ts` 只许连本机库，key 只从环境变量读。
- 与声量AI 后端对齐：放回待确认的 `requestId` 截到 60 位（对方前面加 `pa-` 当操作编号，第三段契约 §6.5）；专项参谋扣积分接口按对方已实现的口径记进第五段契约 §6（402 只看状态码、未开放 503、180 分钟清理后 commit 409 当没收到钱、没有退款所以成功后才 commit），军师侧仍未接（`SPECIALIST_BILLING_READY=false`）。

### 2026-12-09 · 运营方案：经营数据表格导入（xlsx / csv） · 影响面：新接口 `POST/GET /api/ops-plan/biz/imports[/:id]`；数据页 `sources[]` 加 `busy` 与 `file`；新表 `ops_biz_import`、定时任务 `ops-plan-biz-import`；`docParse` 的受限 Worker 多一种「读表」模式

- 照画板 4.3「上传截图或表格」与「《11 月流水.xlsx》AI 整理中」：上传当场读表（类型、5MB、2000 行、50 列当场报错），原文件进私有存储，整理在后台跑。模型只回答每一项在哪个格子（总额类可以按一列加起来），数由代码从格子里取；读出的记成待确认、来源是文件，对不上的不写。与截图识别共用每天 20 次。契约第四段 §4.3；测试 `opsPlanSegment4.test.ts`。没用真实模型验过（见 13-todo）。

### 2026-12-09 · 运营方案：计划调整改到已做好的内容放回待确认；两份经营数据谁为准 · 影响面：周复盘采纳 `…/review/apply` 的可改范围与返回（`applied[].reopened`、`reopen[]`）；制作回执加可选 `reason`；新表 `ops_plan_outbox` 与定时任务 `ops-plan-outbox`；对话上下文【经营序列】对有运营方案的用户改读运营方案已确认的经营数据

- 统筹定：采纳下周调整时，被改到的任务里已做好、还没发布的（待确认 / 已确认）也改选题，内容不重做、不扣额度，通知声量AI 放回待确认；正在制作、已发布、制作失败的照旧不动。通知走发件箱（与改选题同一事务），定时任务 5 分钟发一次，失败退避重试，调声量AI `POST /api/s2s/ops-plan/plan-adjustments`（运营方案专用服务令牌 `OPS_STUDIO_S2S_TOKEN`）；没配 `OPS_STUDIO_API_BASE` / 令牌时只排队不发（第三段契约 §6.5）。声量AI 放回后发 `produced` 回执带 `reason: 'plan_adjusted'`（只加不改），军师照现有先后规则改回待确认。
- 两份经营数据这一期不合表：有生效中运营方案的用户，对话上下文以 `ops_biz_metric` 已确认的值为准，没有的项回落 `/biz-metrics` 周报；没有运营方案的用户、小程序一字不改，不双写（第四段契约 §4.1）。测试 `opsPlanSegment3.test.ts`、`opsPlanSegment5.test.ts`。

### 2026-12-09 · 运营方案第五段：参谋团对话与参谋团页（军师后端） · 影响面：新接口 `/api/ops-plan/grants/:id/chat*`、`/team*`、`/specialists/:key/requests`；`/api/ops-plan/current` 加 `diagnosed/sellJunshiPlan`；套餐禁写闸对 `/api/ops-plan/` 放行有生效中开通的用户；`session.opsGrantId`、两张新表；全在开关 `ops-plan` 后

- 照画板 6.1 / 6.2：一份开通一个参谋团对话，复用现有持久生成链路和 SSE（`no-transform`），多一个 `advisor` 事件。一次只有一位参谋在想；用户能 @ 五位核心参谋；没 @ 时代码定谁接（关键词只命中一位才算，否则一次辅助档模型，失败由诸葛接），不是诸葛接时带交接说明；结果在建单时冻结。消息带参谋，能按人筛选。
- 参谋的人设和说话方式在 `server/prompts/ops-advisor-*.md`（五位核心 + 八位专项 + 分配 + 回答协议），名字、职责、权限项在 `server/src/data/opsAdvisors.ts`。参谋能读企业资料、诊断、方案阶段、本周和下周任务、回填和复盘；回答末尾的 `<ops>` 协议块由服务端解析成接话、可复制的一段、动作。动作只有换选题、采纳复盘调整、提交修改意见、记企业资料、记经营数据五种，走已有服务，不碰钱和额度；按参谋团页的权限决定直接做还是先问你。
- 参谋团页：每位两项权限（开通时的四个权限作初值）、通知频率、本周做完的事、今天的协作、接下来 7 天（可暂停）。诸葛「你回填后生成周复盘」是直接做时，按周回填保存后接着生成复盘。
- 计费照统筹定的 A：方案在期内不要求军师套餐、不扣军师 token 额度（有军师套餐的在参谋团里也不扣），每份开通每天 `payload.advisorDailyMessages` 条（缺省 50），到上限说「明天 0 点恢复」、不引导买套餐；`payload.advisorRequireJunshiPlan: true` 切到 B（要套餐、扣额度），建单时冻结。套餐禁写闸放行有生效中开通的用户写 `/api/ops-plan/`。参谋团对话的模型用量按开通汇总：`GET /api/admin/ops-plan/grants/:id/chat-usage`。
- 现有会话列表和搜索不显示参谋团对话；`/generate` 不能往参谋团对话里写。契约 `docs/OPS_PLAN_SEGMENT5_CONTRACT.md`；测试 `server/test/opsPlanSegment5.test.ts`。

### 2026-12-09 · 运营方案第四段补：按账号填整周（MFill）、每条点评、经营数据待确认 · 影响面：`/api/ops-plan/grants/:id/weeks/:week/fill`、`/comments`、`/api/ops-plan/biz*`；数据页 `posts/funnel/business` 字段变化；全在开关 `ops-plan` 后

- 照画板 3.7 支持按账号填整周，和按条回填并存，同表 `ops_post_metric` 用 `scope` 标粒度。一周里账号整周数有的项覆盖按条加起来的，两者不相加；数据页、复盘、行业对比同一条规则。线索三步预填「今天」每天的合计，用户改了以按周的为准（`ops_plan_week_review.funnelJson`）。
- 画板 4.3「诸葛的点评」：模型只写话，依据是这条的回填、同周平均和阶段达标线；点评里有依据之外的数字就丢掉不出；回填改了旧点评不再显示。每天 5 次，提示词 `server/prompts/ops-plan-post-comment.md`。
- 经营数据照画板按经营形态出几项，带已确认 / 待确认（新表 `ops_biz_metric`）；对话里记下的是待确认，确认要带 ref。数据页不再读 `/biz-metrics`，那个接口本身不动。
- 测试：`opsPlanSegment4.test.ts` 新增 6 条。点评的真实模型效果未验。

### 2026-12-09 · 运营方案第四段：回填、截图识别、数据页、行业对比、复盘接回填 · 影响面：`/api/ops-plan/grants/:id/tasks/:taskId/metrics`、`/metrics/recognize`、`/data`；周回填与复盘视图；`structuredMetered` 可带图片；全在开关 `ops-plan` 后，小程序接口不变

- 每条内容、每个平台各一份回填，每次填写追加一条（新表 `ops_post_metric`），没传的项沿用上一条；任务上的 `opsMetricsJson` 改为各平台合计的缓存（计数相加、比例按播放加权）。第三段周回填写进同一张表（不带平台记为「未分平台」），`consults` 照收存成 `leads`。
- 截图识别：图存现有私有对象存储、库里存 key（新表 `ops_metric_recognition`），模型只读看得见的数字，读不出为 null、单位不对的当没读出；结果不入库，用户确认后带 `recognitionId` 走回填才入库。没接真实模型 503、一项没读出 502、每份开通每天 20 次。提示词 `server/prompts/ops-plan-metrics-recognize.md`。`structuredMetered` 加可选 `images`，不传时行为不变。
- 数据页 `GET …/data?range=week|stage|all`：卡片（含本周达标、比上周、近 5 周趋势、来源）、每条、线索三步（叫法按经营形态，取「今天」页每天填的合计）、经营数据（现有经营周报，只读）、行业对比、六类数据来源、最近一份复盘的第一句判断。数字全由代码算，不调模型。
- 行业对比只有两种来源：同行业同经营形态的其他开通用户近 4 周的中位数（至少 10 人），或运营录入的 `IndustryBenchmark`；都没有就是「暂无对比」并写明原因。方案达标线不当行业中位数用。
- 复盘：阶段指标里按经营形态写的 key（`local_store.leads` 等）按对应一步判断、叫法按经营形态（第三段漏了）；视图加 `missing / missingFollowers / funnelLabels`，提示词照实写缺哪几条，不拦复盘。通用三步叫法改为线索 / 跟进 / 成交（同声量AI 取值表）。
- 资料页（4.2）沿用第一段接口，不加接口。
- 测试：`opsPlanSegment4.test.ts` 新增 7 条；相关 5 个文件 71 条全过；截图识别与复盘的真实模型效果未验。契约 `docs/OPS_PLAN_SEGMENT4_CONTRACT.md`。

### 2026-12-09 · 运营方案制作回执定稿为 receipts 版（统筹最终拍板） · 影响面：`/api/s2s/ops-plan-receipts`；`/api/s2s/ops-plan-productions` 不再存在

- 统筹最终定为声量AI §14.4 的 receipts 版：`receiptId + event`，含 `production_failed`，之后不再改。8e08785d（回到 productions 版）整体撤回，代码与文档回到 9db9b549。中间来回是两边与统筹的消息交错，没有别的原因。

### 2026-12-09 · 运营方案第二段本地三边联调通过（军师 587a63c0） · 影响面：无代码改动

- 联调环境：声量AI 前端和后端、本地账号中心、军师（模型 OneToken deepseek-v4.1-flash）。
- 换票、建档、跳一题诊断都通过，诊断由真实模型出结果，3 条结论里 2 条有据、1 条按一般情况。方案排序和文字识别正常。
- 开通通知三单都生效，每单排 78 条，第一条在第 3 天。军师重启期间，声量AI 第 3 次重试送达。
- 退款撤销后开通变为已撤销，未来任务清空。今天页的「补资料」提示、准备期、本周任务和页面对得上。
- 第三段（选题、周复盘、制作回执）没在这一轮里，真实模型也还没验。

### 2026-12-09 · 运营方案第三段：选题、素材标记、计划页、每周调整、制作回执（军师后端） · 影响面：新增 `/api/ops-plan/grants/:id/{topics,weeks/:week/*}`、`/api/s2s/ops-plan-receipts`，两个定时任务 `ops-plan-topics`/`ops-plan-swap`，新表 `ops_plan_receipt`/`ops_plan_week_review`，`casefile_order` 加九列、`ops_plan_grant` 加三列；`/ops-plan/current`、`/schedule` 的任务字段扩展

- 契约 `docs/OPS_PLAN_SEGMENT3_CONTRACT.md`（照统筹定的方向直接实现，对不上的列在第 9 节）。全部在 FeatureFlag `ops-plan` 后面，关着时用户接口 404、服务间 503、两个定时任务直接返回；小程序现有接口不变（回归同一串 27 个请求逐字一致）。
- 选题：一周一次模型调用（`server/prompts/ops-plan-topics.md`），方法规则按 `scope` 拼进去；条数、日期、类型、素材由代码定，模型只写标题、排期原因、要点、拍摄要求。失败不写、不合格的那条保持「待出选题」，只写还没开始制作的任务；同一份开通每天最多调 5 次。定时每 2 小时补本周、周末 18 点后出下周，每周每天最多自动试一次。
- 素材：开通排任务时按类型标 `shoot`/`ai`（照 Plan 画板），声量AI 据此决定自动制作还是等素材；拍摄要求由模型写。没传素材到发布前一天 20:00，与同阶段之后最近的 ai 任务对调日期，每条一次，记审计。
- 周复盘：网页按条回填数据，数字和达标与否由代码算（按播放加权、没数据不算未达标），模型只写三句判断和至多 3 条「某类内容的选题方向怎么改」；采纳时重出下周这类、还没开始制作的任务的选题，条数日期类型不变，留改前改后记录，幂等，模型失败整批不改。
- 制作回执（与声量AI §14.4 一致）：`POST /api/s2s/ops-plan-receipts`，事件 production_started / produced / approved / returned / published / production_failed；`(source, receiptId)` 防重、同号不同内容 409，按 `at` 判先后（旧的只存档），撤销是一条更晚的回执照改（离开已发布时取消完成）；退回清掉选题、同一个任务重出；同一任务的回执串行。
- 任务给声量AI 登记用的字段补齐：`script`（易谋的分镜脚本，和选题同一次模型调用出）、`form/durationSec`、`publishAt`（默认 19:00）、`needsMaterial/materialHint`。
- 守卫 `server/test/opsPlanSegment3.test.ts`（规则、权限、并发）。选题和周复盘**没有用真实模型验过**，见 `docs/agents/13-todo.md`。

### 2026-12-09 · 运营方案第二段：诊断标依据、接收开通通知、按方案排任务（军师后端） · 影响面：新增 `/api/business-profile/{diagnosis,plan-rank}`、`/api/ops-plan/*`、`/api/s2s/ops-plan-openings*`，新表 `ops_plan_grant`，`casefile_order` 加三列、`user_journey` 加一列，小程序案卷视图不列未来的方案任务

- 契约 `docs/OPS_PLAN_SEGMENT2_CONTRACT.md`（照统筹定的方向直接实现，对不上的列在第 9 节）。全部新入口在 FeatureFlag `ops-plan` 后面，缺省关：用户接口 404、服务间 503。
- 诊断：调一次模型（提示词 `server/prompts/ops-plan-diagnosis.md`），每条结论的依据由服务端核对，只留真实的企业资料项 / 本人上传文件 / 本人会话，什么都不剩标 `general`（按行业一般情况）；每人每个北京时间自然日一次，失败不算。方案目录由网页带摘要，排序代码算，模型只从前 5 个候选挑一个写理由，不信客户端价格。
- 开通通知：机器令牌同代售套餐，`(source, orderNo)` 防重、同单号不同内容 409、同一 uid 已有在用方案 409、没进过军师挂起首登领取；撤销删掉未做完的未来任务、今天及以前和做完的保留，撤销先到也不再排。落地按快照代码排任务（阶段按天数、类型按配比最大余数法取整、广告上限、交错、第一阶段前留 2 天），合计恒等于方案条数，写进现有案卷，没有就按方案建一份。不改军师套餐。
- 小程序：`GET /casefile` 不再列日期晚于今天的方案任务；没有开通的用户返回与改动前一致。
- 验证：Mini 上 tsc 0；新测试 `test/opsPlan.test.ts` 11/11（含「同一开通通知发两次只排一次」「撤销后不再排新任务」「配比取整后总条数等于方案条数」400 组随机样例），相关 10 个测试文件 112 通过 0 失败（独立库 `junshi_test_ops_plan`）。小程序回归：开关打开、同一组 27 个请求（第一段 21 个 + 案卷认可 / 读 / 标完成 / 日报卡）与第一段提交相比，返回逐字相同。**未验**：真实模型出的诊断质量（本机 key 是占位）。开通通知字段已照声量AI §13.3 对齐。

### 2026-12-09 · 运营方案第一段：企业资料汇总与可跳过的建档（军师后端） · 影响面：新增 `/api/business-profile/*`、`user_journey`/`memory` 各加一列、`/facts` 与客户硬事实块

- 按已确认的契约 `docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md`（第 8 节全部按建议）实现。企业资料一个读接口拼出六块；逐项填、改、确认、删；建档四题按经营形态出选项，每题可跳过、可补答，老用户带出已有七项确认；「用几句话说明 / 上传介绍」经模型网关识别成建议，不落库，没模型或失败明确报错。
- 不新建资料表：名称、行业、最想先解决的问题写现有列（与 `PUT /api/me`、`PUT /api/profile` 同一处），其余写 `UserFact`（`biz.*`）；品牌资产包、案卷目标、营收段只读带出。数据库两列纯加法：`UserJourney.bizOnboardingJson`、`Memory.confirmedAt`，发布前先在预发 `db push`。
- 行业包加 `shortLabel`（画板短名），小程序问卷选项不变。建档类写接口加进套餐闸的无套餐放行，过期照拦。`GET /api/facts` 过滤 `biz.*`，`/facts/:id/confirm` 不处理它们；`biz.*` 进对话由 FeatureFlag `biz-profile-context` 控制，缺省关，关着时注入内容与改动前一致。
- 验证：Mini 上 tsc 0；新测试 22/22，相关 12 个测试文件 212 通过 2 跳过 0 失败（独立库 `junshi_test_ops_plan`）。小程序回归：同一组 21 个请求（`/survey`、`/profile` 读写、`/quickscan` mock、`/facts`、`/me/memory-library`、`/knowledge/pipeline`、无套餐与无 token）改动前后去掉 id 与时间后逐字相同。**未验**：真实模型识别（本机模型 key 是占位，见 `docs/agents/13-todo.md`）。

### 2026-11-25 · 声量AI 接军师正式上线（军师侧） · 影响面：正式 RDS、军师 A/B、小程序开发版

- 正式 RDS `junshi_prod` 新建 `external_plan_grant` 与三个索引（`deploy/sql/2026-11-24-external-plan-grant.sql`，临时迁移账号执行，属主 `aibuzz`，`junshi_app` 读写，临时账号已删除）；执行前核对最近全量快照成功、日志备份开启。
- 已部署 `02e0f208` 到 A/B 两节点 API 与 A 唯一定时进程（`--schema-reviewed`），A100/B0，两节点 ALB 就绪；备用机全量 2244 项（2242 通过、2 既有跳过、0 失败）、profile 12/12、运营后台 108/108。第一次发布 `42a3877f` 因回传 SSH 半开卡住，未改任何节点，已取消并释放 A 上本次的发布锁，修复见上一条。
- 两台 `/etc/junshi/junshi-prod.env` 打开 `JUNSHI_STUDIO_WEB_ENABLED`、`JUNSHI_PLAN_GRANT_ENABLED`（改前备份 `.before-studio-web-20261125`），运行进程环境已核实。账号中心换票与 `aistar-junshi-grant` 已先上线（aibuzz-id `d6bff06`）。
- 线上验收：主站 Origin 预检放行、其他 Origin 无 CORS 头；机器令牌（aud=junshi-plan-grant、300 秒）调 `/api/s2s/plan-grants`、`/api/s2s/users/:uid/plan`、单笔查询 200/200/404，用户接口拒收机器令牌；三个服务 15 分钟内 0 个 error 日志。未验：真实手机号账号的网页换票全链路、SSE 经 ALB 不缓冲、真实代售付款。
- 小程序 `0.2.58` 已上传为开发版（`02e0f208`），未转体验版、未提审。

### 2026-11-25 · 正式发布工具的 SSH 加保活 · 影响面：`scripts/ops/deploy_cluster.py`

- 发布 `42a3877f` 时，备用机 B 上构建和全量测试（约 12 分钟没有输出）已经通过，回传结果的 SSH 却被 NAT 掐成半开连接；本机 ssh 没有保活，察觉不到，一直挂着，同时占住 A 上的发布锁和本机 devq 唯一重任务槽 1 小时。流量始终在 A，新版没装到任何节点。现在所有 ssh/scp 都带 `ServerAliveInterval=30`、`ServerAliveCountMax=6`：连接断了约 3 分钟内退出，走既有的失败路径（不切流、保留原主）。守卫 `scripts/ops/test_release.py::test_ssh_transport_keeps_idle_connections_alive`。

### 2026-11-24 · 声量AI 接军师：正式发布准备 · 影响面：`docs/STUDIO_WEB_API.md` §0/§6/§7、`deploy/sql/`、`docs/agents/13-todo.md`

- 契约 §6 改成账号中心的实际做法：网页用 RFC 8693 换票拿 `aud=junshi-api`、`azp=web-aiavatar` 的 600 秒票，机器客户端 `aistar-junshi-grant`（aibuzz-id `dev/distracted-mirzakhani-78baa2`），不再推荐新登记 `web-junshi-studio`。新增 §7 上线步骤：先建表、再发布、账号中心上线、开两个开关、验收与回退。
- 新增 `deploy/sql/2026-11-24-external-plan-grant.sql`：`external_plan_grant` 的纯加法 DDL（由 `prisma migrate diff` 生成），发布工具不执行 DDL，须在 `deploy-prod.sh --schema-reviewed` 之前由 DDL 账号执行。

### 2026-11-24 · 图片上传统一由系统处理格式与大小 · 影响面：聊天图片、海报素材、头像、爱速拍照片/素材、声量AI 参考图；小程序与 H5 选图

- 用户要求：能由系统处理的不交给用户，且军师所有上传入口一致。新增 `services/imageNormalize.ts` 统一处理：HEIC（新依赖 `heic-decode` 2.1.0，ISC；其依赖 `libheif-js` 为 LGPL-3.0，仅服务端运行）、AVIF、TIFF 等自动转 JPEG/PNG，超过入口上限自动压缩；入口本来接受的图片原样不动。只有不是图片/解不开（400 `IMAGE_DECODE_FAILED`）或原始文件超过 40MB（413）才报错。五个上传入口与声量AI 参考图都改为调用它。
- 小程序聊天与海报选图、H5 聊天选图的前置上限从 10MB 放到 40MB（与服务端读取上限一致）；爱速拍照片训数字人走直传 OSS，服务端碰不到文件，改为端上 `wx.compressImage` 逐级压到 10MB 以内，压不下来才提示。小程序改动需随下一个版本上传才对用户生效。

### 2026-11-24 · 参考图格式由系统转换，不再交给用户 · 影响面：`/api/studio-web/references/:id`、`intent` 的 `available`、小程序声量AI 草稿上传

- 用户要求：能由系统处理的格式问题不交给用户。`getStudioReferenceImage` 对 GIF/WebP 等非 JPG/PNG 原件自动转换（透明转 PNG、否则 JPEG q90、GIF 取首帧、超 10MB 逐步缩小长边），JPG/PNG 原样不变。网页制作单的 `available` 不再因格式为 false；小程序草稿以前会把这类图记成「需要原始 JPG 或 PNG」并跳过，现在也会转换后上传。守卫 `server/test/externalPlanGrant.test.ts`。

### 2026-11-24 · 网页制作方案受理时校验参考图 · 影响面：`POST /api/studio-web/intent`

- 本轮 `refs` 里的图片不存在或不属于本人时，受理即返回 422 `REFERENCE_NOT_FOUND`（带 `missing`），不调分类模型；格式不在受理时判断（上传也收 GIF/WebP，带这类图问问题不能被拦），GIF/WebP 进了制作单标 `available=false`。以前会照收，出了带着这张图的制作单，用户点生成时前端取图才失败（联调第四轮发现）。制作单的 `references[]` 新增 `available`，标出沿用自更早轮次、之后被删的图。小程序 `/studio/intent` 不变。守卫 `server/test/externalPlanGrant.test.ts`。

### 2026-11-24 · 网页状态接口补「本次领取」与最近一笔代售开通 · 影响面：`GET /api/studio-web/status`

- 先付款、后进军师时，挂起单在建档/换票阶段就已到账，`externalGrants.claimedNow` 却恒为 0，军师页把「刚付款开通」说成「在小程序开通过」（联调验收发现）。现在 claimedNow 计入建档阶段领取的笔数；另新增 `externalGrants.lastApplied`（orderNo、planName、appliedAt、`pendingFirst`、`isCurrentPlan`），页面据此判断开通来源，不依赖哪个请求先到。开通记录新增 `pendingFirst` 标记。守卫 `server/test/externalPlanGrant.test.ts`。

### 2026-11-24 · 本地种子不再写空 key 的模型配置 · 影响面：本地/测试机 seed、模型配置读取日志

- `prisma/seed.ts` 不再建 `ai_setting(default)`。这行 provider=openai、apiKey 为空，优先于 `server/.env`，导致本地配好的模型不生效、对话和制作意图判断静默降级成模板（声量AI 本地联调实测踩到）。没有这行时直接用 env。
- `aiConfig.ts` 读到「声明真实 provider 却没有可用 key」的旧配置行时，每进程告警一次，写明正在降级、env 是否被覆盖、怎么处理；不输出密钥。降级行为本身不变。生产不跑 seed，不受影响；已有本地库里的空 key 行需手动删除或填 key。

### 2026-11-23 · 声量AI 网页直连军师与代售套餐到账 · 影响面：军师 API、数据库（新表）、跨域

- 新增 `POST /api/s2s/plan-grants` 及按订单号/条件查询：声量AI 后端用账号中心机器令牌（`aud=junshi-plan-grant`、`azp=aistar-junshi-grant`、scope `junshi:plan.grant`）通知开通。按 `(source, orderNo)` 防重，重放返回第一次结果；同单号异内容 409；用户还没有军师账号时挂起，首次带令牌进军师时领取；会缩短现有权益的记 blocked 待人工。内部复用 `applyPlanPurchase`，升级结转与后台手动开通同口径。退款暂不自动回收。新表 `external_plan_grant`（`prisma db push` 纯加法）。
- 新增 `GET /api/s2s/users/:uid/plan`：同一机器令牌按 uid 查军师当前套餐，供声量AI 付费弹窗判断已开通与预判降级。
- 新增 `GET /api/studio-web/mini-code`：网页扫码回手机小程序问策，全站一张 scene=`web=chat` 的码（不带邀请码），成功缓存 12 小时、失败 60 秒，失败回 `dataUri:null`。
- 新增 `/api/studio-web/status`、`/intent`、`/references/:id`：只认 `aud` 含 `junshi-api` 的账号中心令牌。制作方案与小程序同一判断，明文返回、不发票据；小程序 `/studio/intent` 不变。
- 跨域 `origin:true` 收成白名单（`CORS_ALLOWED_ORIGINS` 或内置清单，非 production 放行 localhost）；SSE 不再写死 `Access-Control-Allow-Origin: *`，`Cache-Control` 改为 `no-cache, no-transform`。
- 新开关全部默认关闭：`JUNSHI_PLAN_GRANT_ENABLED`、`JUNSHI_STUDIO_WEB_ENABLED`。需账号中心登记两个客户端（见 `docs/STUDIO_WEB_API.md` §6）。只在本地测试库与本机服务验证，未部署。

### 2026-11-21 · 声量AI草稿正式联动与点选授权修正 · 影响面：军师会话、正式 API、RDS

- 军师正式主备和独立定时任务上线声量AI草稿桥接。正式业务仍使用迁移后的 RDS `junshi_prod`，本次新增 `studio_open_intent` 与所需索引，运行账号仅获该表业务读写权限，临时迁移账号已回收。主备和公网健康均已核对。
- 正式辅助模型实测受限流影响，草稿召回通过 `JUNSHI_STUDIO_INTENT_MODEL` 单独使用已发布的对话模型。真实模型通过生图、宣传片、普通咨询、多图追问和指定第一图五种召回探测。
- 微信开发者工具在正式联调发现模型有时把图片的上传轮误标为授权轮。模型已决定建稿时优先使用本轮明确选择，再查指定的历史用户授权轮。图序不匹配仍在原对话澄清。回归覆盖点选第一张且模型指错轮次，以及模型返回另一张时拒绝转交。
- 真正承流的军师 API 和独立定时任务均已更新到 `f61c5d3f`。隔离 PG18 测试 2213 项通过、2 项跳过，服务 profile 测试 12 项通过；两节点健康，主用 A 恢复承流。微信开发者工具验证双图先追问，点第一张后 MCP 草稿回读仅保留该原图。点击草稿触发正式打开和网页新会话授权（200、204），直接进入图片编辑，原提示词与参考图保留，留空补充要求时生成按钮可用。本次验收到编辑页，手机真机和收费生成未执行。

### 2026-11-21 · 声量AI草稿确认语义和参考图选择 · 影响面：军师创作召回、原生补充需求卡

- 建稿执行 AI 已冻结的方案。确认本轮需求时沿用新描述，明确选用历史脚本时按消息和版本保存对应原文。多张参考图指代不清时复用问答卡，用户选定后再调 MCP，避免转交未确认的素材。
- 原生端收到完整选图追问时立即显示问答卡，避免短回复的打字机结束回调与 SSE 收尾交错后丢失选项。
- 预发 `24fa59b6` 生效。微信开发者工具复测确认当前海报需求、沿用上一条分镜原文、明确只带第一张图，以及多图指代不清时先选择再建稿。核对脚本原文摘要与实际参考图 ID，并免登录打开参考图草稿。使用指南已发布到[声量AI 产品手册](https://aistar.aibuzz.cn/wiki?doc=McJUwzkofiEGXikFkPbcTXlZnbd)。

### 2026-11-21 · 多轮 AI 召回声量AI创作技能 · 影响面：原生对话、预发识别、草稿授权

- 模型用近期对话区分普通聊天、制作追问和草稿制作，支持图片、AI 短剧、企业宣传片与 IP 内容制作。原生只在模型判定可制作时获取微信凭证，服务端冻结确认的创作需求，沿用本人授权与 MCP 建稿。对话内显示召回后的追问、草稿准备进度与可打开的草稿卡。
- 预发已部署 `4ffeff7b`，创作召回走 Qwen3-VL-32B-Instruct。开发者工具用本人账号重放原四轮，前三轮保留创作追问，第四轮确认生成本人 MCP 图片草稿并在小程序内打开。确认真实草稿版本、品牌、藏青和右下角标志出现在原制作需求里。对话活动与可展开结果沿用 beUI 的交互结构，适配为原生小程序。

### 2026-11-21 · 对话接续声量AI图片与视频草稿 · 影响面：军师原生小程序、持久生成、统一身份委托

- 总军师在原对话读图、写稿、改稿。从明确的制作请求选择当前会话原稿和用户指名的参考图，保存到本人声量AI草稿，回读后持久化版本、原图引用、补充项和打开入口。渲染与付费确认由声量AI专区承接。
- 开启联动后，手机号快捷登录会同步本人中心映射；已有映射的军师用户可直接制作，未映射的历史用户在原对话核验同一个手机号，授权成功后继续原稿。点击草稿另行签发打开授权。专用 WebView 只进入固定主站，提交军师账号注销时一并清除待确认的网页授权。原生确认页校验同一窗口、同一聊天登录令牌和中心事务，返回保留原会话。桥接默认关闭，正式业务域名和 iOS、Android 首次免登录待真机验收。
- 本地微信开发者工具验收通过。两张图进入对话，用户只选第一张做 15 秒竖屏视频。MCP 上传字节与第一张原图的 SHA-256 相同。清空声量AI测试登录态后，原生确认页自动往返，编辑页显示原脚本、该图与 9:16 规格，返回原对话。图片指令也进入图片编辑页并显示原提示词和指定原图。
- 开发工具使用本地 WebView 地址、测试模型回包和隔离的账号/MCP 接口。另以真实账号中心签名、声量AI验签和草稿数据库验证本人读写、跨账号拒绝及积分流水零变化。V103 已在独立 PostgreSQL 测试事务执行并回滚。线上域名、真实微信用户和付费生成未参与这轮验收。
- 隔离预发已发布 `174563b4` 到 `https://wxapi.aibuzz.cn/api_preprod`，使用原预发库的独立副本和加法结构更新，保留原向量列及索引。A/B 各自的预发代理与正式健康均返回 200。公网已验证预发小程序能力开关、私有 OSS 上传及原字节回读，以及预发 Qwen3-VL-8B-Instruct 从合成图片识别标记并完成脚本。账号中心机器令牌 RS256、aud 与 scope 已复核，声量AI接入页公网 200。微信开发者工具刷新确认声量AI业务域名已生效，通过真实 wx.login 连接公网预发并登录成功。正式军师仍为 `b448b09f`，手机微信首次免登录打开草稿待测。

### 2026-11-13 · 战局页排版整理 + 问策页补「新对话」入口 + 预览台补回设计 token · 影响面：原生小程序战局 / 今日 / 问策 tab、桌面预览台

- **战局竖向节奏**：判断牌→三势→天时条→风险卡→出令卡之间实测是 24 / 4 / 0 / 16 / 0px（三势贴着天时条、风险卡贴着出令卡）。根因是统一间距那条规则写成 `.pad.home.execution`，而战局根节点没有 `execution` 类，一直没命中。改为 `.pad.home` flex + gap 12、子块外边距归零；expanded 档 grid 的 row-gap 是 0，主栏子块改用 `margin-bottom: 12px`。手机与 1008 档实测各块间距均为 12。
- **细节**：判断牌两个按钮并排靠左、等高 32；三势卡头拆成「名 + 强弱签」，签与强度条按强/中/弱着色（原先条子按天/市/人着色，人势恒红、市势恒黄，与强弱无关），去掉 `min-height:150` 造成的文字与强度条之间的空档，结论限 4 行；「现在不能做」从写死的 `#F0EFE9` 灰板 + 白卡阴影改为极淡危险色底、正文回墨色、图标改危险色；出令卡的「出令」从一行小字改成实心按钮；献策日期为空时不再留一个孤零零的「·」。
- **样式归位**：`pages/home/index.scss` 里 08-18 IA 回归遗留的执行区样式（周打卡条、军令卡、兵器条、复盘入口等）战局一条不用，但今日页 `@use` 了这份文件、仍在消费——原样挪进 `pages/execution/index.scss`、紧跟 `@use` 之后，层叠顺序不变。
- **问策「新对话」**（用户反馈「好像不支持新建会话」）：2026-08-10 连续会话后主线永远续接同一条，唯一的新建入口藏在对话分包页的「更多」菜单里，问策 tab 本身无路可走。页头新增「新对话」（仅登录态；桌面常驻左栏时也保留，那里没有这个入口），原地卸掉 chat-core、按 general 起空会话，首句发出时服务端才建 Session，下次冷进自然续接它；旧对话留在历史。生成中拦住并提示，避免断掉在途订阅。开发者工具自动化实测：三个入口在 390 宽内放得下（入口区 138–372px），点击后换成开场白。
- **预览台**：`app.wxss` 的设计 token 全挂在 `page {}` 上，预览台既没改写 `page` 选择器、HTML 里也没有这个根节点，卡片无底色、文字全黑、危险红不见，截图与真机不符。现在 `page` 改写成 `x-page` 并在每个舞台里包一层；顺带修了 `@charset "UTF-8";` 与第一条选择器落在同一段、整段被跳过的问题。
- 验证：`cd app && npm test` 通过；`build:weapp:server` 通过（之后已重建回 mock 包）。真机与桌面微信未看，需在开发版里确认。

### 2026-11-12 · 修复桌面微信双栏排版：滚动区右溢、顶部空白、页头入口重复 · 影响面：原生小程序问策 tab、对话分包页、登录层、桌面预览台

- **现象**（开发版 `0.2.50` 桌面微信实拍）：问策的正文和问答卡整体往右偏了约 150px，右半截被窗口裁掉；五个 tab 与左导航顶上空出约 80px；常驻会话栏顶上已有「军师团 / 历史会话」分段器，页头又挂了一份同名入口。
- **根因**：微信渲染层给 scroll-view 宿主的默认样式是 `display:block; width:100%`（基础库 3.16.2 实摘）。`.wence-scroll` / `.chat-scroll` 是 fixed + `left/right` 撑宽，width 有值时 right 被丢弃，桌面档 `left:392`（对话页 `left:72`）之后宽度仍是整窗。预览台把 scroll-view 换成普通 div，没有这条默认值，所以 09-05 那轮六页全绿。顶部空白是 PC 上 `getMenuButtonBoundingClientRect` 照回手机式坐标，可 PC 的胶囊长在窗口标题栏里、根本不压页面。
- **修复**：两条滚动区显式 `width:auto`（手机上 left/right 都是 0，与 100% 等宽）；`services/page.js` 新增 `isDesktopClient()`，按 `getDeviceInfo().platform ∈ windows/mac/linux` 让 `capsuleMetrics()` 只留 16px 顶距（按平台不按宽度：iPad 横屏也是 expanded，胶囊真的压在页面上）；登录层关闭键在 PC 上不再按胶囊坐标左推；`railOn` 时页头入口不渲染，未读角标挪到分段器上。
- **预览台**：scroll-view 落成自定义标签并补回基础库默认样式（scroll-view `width:100%`、image 320×240）；每页 CSS 用 `@scope` 圈在自己的舞台里（原先六页拼一份，对话页的 `.chat-stream{width:100%}` 漏进问策）；问策/对话两页塞一轮长句 + 三题问答卡再抓。反证：撤掉 `width:auto` 后预览台量出的正文起点是 548，与实拍一致。960/1008/1152/1280/1440 五档几何体检无右溢、无越出父容器。
- **验证**：app `npm test` 261 + 109 全绿（新守卫「桌面微信：fixed 滚动区清掉宿主默认宽度、顶部不按手机胶囊让位」会扫五 tab + 对话页所有 fixed + left 的 scroll-view），`build:weapp:server` / `build:weapp` 通过。**PC 顶距 16px 还没有在真实桌面微信里看过**：webview 从标题栏下沿开始画这件事是按微信 PC 的窗口结构判断的，没量过；需要传开发版到桌面微信核对页头没被标题栏压住。

### 2026-11-07 · 修复 Claude 异常流正文保留与失败用量记录 · 影响面：后端 provider/gateway、诊断契约、持久生成用量

- 初始 content block 中的正文在流事件回调里快照，避免 SDK 原地累积造成重复；缺结束标记不再吞成空文本或完成，有正文按“未写完”保留，无正文显式失败；异常续写仍累加已报告用量，不自动重放故障请求。
- 补流事件计数、内容类型、结束标记/停止原因与 finalMessage 异常元数据，存入可选 `LlmContextTrace.streamDiagnostics`，不保留原始流或思考内容。失败 usage 穿过 gateway 包装，落 trace / token_usage 并传到 Worker；既有保守结算规则与历史账务不变。
- 新增 provider 与 trace/usage/任务持久化回归。前端扩展检查发现固定日期夹具只替换 Date.now 的既有问题，改为同时冻结无参 Date 构造器，保留原断言；原生 mock 的 DST 运行边界另记 §13。
- 本地 Node24 验证：server TypeScript 通过，全量 2210 项（2208 通过、2 既有跳过、0 失败），Quickreel profile 12/12；provider/请求 ID 定向 17/17、持久化专项 3/3。app 260 + 109 项通过，原生 server 包及 H5 构建通过；admin 单测及含 UI lint 的构建通过。使用本聊天独立测试库，未改共享测试库或生产数据。
- 已提交并部署 `b448b09fece493c9d61e4b9e6755d37889d86334` 到 A/B 两节点 API、Quickreel BFF 与 A 唯一定时进程；发布任务 `023dabb5f457` 退出 0。发布机 Node24.14.1 + 独立 PG18 全量 2210 项（2208 通过、2 既有跳过、0 失败）、profile 12/12；GitHub 后端/前端/部署安全三组检查通过。未执行 schema DDL 或发布前端静态资源。
- 部署代码在双节点完成 4 次离线异常回放，正文保留与空流失败均带回 357 output token；真实 OneToken 短句采样 3/3（A 两次、B 一次），每次出站硬限 128 token、禁止重试，实际均 7 字/11 output token、end_turn、message_stop，耗时 1.66/3.42/1.81 秒，增量与最终正文一致。没有重放历史业务请求，也没有为合成测试写入生产用量或任务。
- 发布时旧 A 的在途指标残留 5：逐条匹配到已消失的历史请求端口，切流后 3398 条新请求全部结束、持久任务为 0。保持 B100/A0，仅对旧 A API 做优雅重启并立即停止后台领单；指标回零后发布工具重新完成三次空闲观察，再切换新版本。未清改业务状态或手动绕过排空判定；响应断连计数缺口单列 §13，未混入本次解析修复。
- 最终 A100/B0，双节点同一校验和产物，scheduler 仅 A active；三个生产环境文件指纹在两节点均未变化。公网两域名 200/db up；两个临时演练组探活仍关闭、正式组开启。监控验收与运行状态记录在本机 `.deploy-logs/stream-fix/`，发布回执在 `.deploy-logs/cluster-b448b09f-c57e7b65ccdb/state.json`。

### 2026-11-06 · 清理已停用演练服务的 ALB 探活并排查模型空正文 · 影响面：演练后端组健康检查、线上诊断文档

- 继续排查：在已登录 OneToken 控制台匹配两条账单（合计 ¥0.089868），确认供应商用量字段有输出但不提供原始流。用户授权的 1 次真实流式诊断硬限 256 输出 token，实际输出 12 token/7 字、thinking token=0、end_turn，费用约 ¥0.012。Node24 离线回放 7/7：发现正文只在 content_block_start 且缺 message_stop 时，本地 finalMessage 异常被吞会制造假空回复；尚无证据证明两次历史请求就是此形态，未修复或发布生产代码。
- 关闭 `identity-stage` 与 `aistar-pg-rehearsal-20261104` 两个演练组的健康检查，停止请求已关闭的 18091 / 18084；恢复参数和云端异步操作回执保存在本机 `.deploy-logs/probe-cleanup-20261107T073120Z/record.json`。未重启应用，未删除历史日志，正式组的探活保持开启；回读确认两组已关闭，A 节点原连接拒绝日志停止更新。停用后 A 节点最近 1500 条访问无 5xx、无旧端口请求，两节点及公网 API/BFF 健康，Prometheus targets 全部 UP、无活动告警。
- 两次空正文均落在 OneToken `claude-opus-5` 的 Anthropic 流式路径：输出计数 2280 / 357 token，耗时 36,063 / 9,225 ms，没有正文进入任务快照。已核对线上源码与本地一致、思考关闭、正文预算 8000、原生流和 finalMessage 正文兜底；历史事件元数据不足，未将供应商内部原因写成定论。
- 错误 trace 丢失 usage、失败任务按既有规则估算消耗额度的事实与后续诊断缺口已记入 §13；仅执行上述经授权的单次测试，未重试失败业务任务、未调整既有结算。详见 [调查记录](LLM_EMPTY_RESPONSE_INVESTIGATION_2026-11-06.md)。

### 2026-11-05 · 微信支付公钥配置与实际验签验收 · 影响面：军师/爱速拍正式配置、主备滚动流程

- 经同商户核对及真实微信 API 响应签名验证，正式运行配置使用 AIStar 已配置的微信支付公钥与公钥 ID；只同步该公钥对，不复制或更换商户私钥、APIv3 密钥、AppID、支付回调、订单和运营目录。
- 公钥模式的自动平台证书下载可返回 `RESOURCE_NOT_EXISTS`；部署验收改为核对实际进程加载的公钥及 ID，并让在用 `verifyNotifySignature` 接受真实官方响应、拒绝篡改正文和过期时间戳，不能用商户字段齐全或健康探针替代。
- 新集群配置变更遵守发布锁、root 私有备份、systemd 同配置文件实际解析、B→A 排空与滚动；保持现有不可变应用版本和 A 唯一 scheduler，最终恢复 A100/B0。特别记录 PEM 换行必须经过 systemd 实读校验，JSON 解码成功不足以证明进程加载正确。
- 本次仅做只读官方接口与密码学验收，不创建支付、退款或补发权益；小额实付和回调到账闭环仍需独立授权或真实用户验收，不能据此宣称已经完成真实付款验收。

### 2026-11-04 · ALB 证书续签与主备滚动发布自动化 · 影响面：部署工具、迁移 SOP、定时任务退出

- ALB 证书通过 DNS-01 重新签发，保留既有 14 个 SAN，实际绑定及两个 VIP/域名校验通过，有效期至 2027-02-02；新增可复用的续签和 DNS 挑战清理工具，不保存云账号长期 AK。
- API 提供仅本机发布流程使用的 SIGUSR2 排空信号，先停止后台领单，保留 HTTP 连接，再由发布工具观察在途请求与持久任务；定时任务提供发布排空：停止周期触发后等待当前执行与已排队任务完成，再退出；独立 scheduler 入口随固定归档发布，避免日常升级截断业务事务。
- 默认上线入口改为新集群主备滚动流程，迁移 SOP、验证结果与使用方法随工具一并维护。
- 验证：PG18 后端全量 2200 项（2198 通过、2 既有跳过、0 失败），profile 12/12、admin 108/108；部署/证书安全用例 21 项通过。独立 scheduler 注册表核验包含全部 18 项任务；干净归档显式生成 Prisma client。前端验收核对索引及 JS/CSS，保留 /admin/、/quickreel/ 基础路径。

### 2026-11-04 · PostgreSQL / Tair / ALB / SLS 集群迁移 · 影响面：军师 API、爱速拍 BFF

- 正式库迁到 PostgreSQL 18 UTF8；冻结源库后，100 张表行数及双内容指纹一致。旧库保留只读，后续以新 RDS 为唯一正式库。
- API 与 BFF 在两台 ECS 独立运行，当前 ALB 为 A 主用、B 常驻备用，频繁发布时逐台更新并切换流量，起量后再开启双机分流；定时任务仅一个专用进程。Tair 提供共享限流及 LLM 缓存，SLS 采集应用与 ALB 日志。
- 配置 REDIS_URL 时套餐写权限从数据库读取，避免另一进程付款、撤销或到期后仍命中 30 秒本地缓存；新增开通/到期/撤销及配置切换回归。同步修正 Quickreel scheduler 测试漏列 identity-outbox 的旧断言。
- 最终验收：运行代码 3c407f54；独立 PG18 全量 2199 项（2197 通过、2 既有跳过、0 失败），权限专项 15/15、Quickreel profile 12/12；正式入口 28 项通过，四个监控实例 UP，Tair 跨机读写与 SLS 两类日志入库已验证；迁移后 RDS 手动备份成功。手机真实登录、真实付款与付费生成未执行。
- 发布与恢复约束见 [集群部署](CLUSTER_DEPLOYMENT.md)；旧单机脚本遇迁移标记必须拒绝发布。此次不改前端及支付、模型、运营配置，不迁 ClassVibe。

### 2026-10-10 · 统一身份事件消费发布验收 · 影响面：军师后端与爱速拍 BFF

- 身份代码 efafbcaa，最终 b9886f49 已部署两个生产实例；机器客户端 quickreel-server 与两实例环境配置启用，仅 quickreel scheduler 消费共享 PG。
- 持久 UID 墓碑/事件时钟/游标、令牌版本、锁内复查；注销/合并提交后回执，合并先重报存活 UID 链接。已知失败不跳游标，解除停用不恢复旧凭据，不搬业务权益。
- Node24 全量 2197：2195 通过、2 既有跳过、0 失败；公网 health DB up，旧注销/合并 JWT 401，游标30、回执完成。完整备份与证据见 [发布记录](IDENTITY_RELEASE_2026-10-10.md)。
- 小程序 abfc3aa 开发版0.1.1已上传；正式发布/真机验收需用户在微信公众平台完成。此前“未发布/缺消费方”的记录为初检历史，已由本次部署取代。

### 2026-10-10 · 统一认证资料与后台全量账户检索复核 · 影响面：军师后端、爱速拍 BFF（本地完成，未发布）

- 每次请求按 UID 重读本地映射；已有账号也校验手机号验证状态，并按合法 userinfo 更新手机号、昵称、头像。标准验证字段优先，拒绝主体不一致、脱敏号和号码冲突；只更新资料，保持本地 ID、租户、套餐及授权。
- userinfo 按令牌摘要合并并发读取，成功最多 5 分钟/令牌到期、失败 15 秒；UID 与旧资料条件更新保护并发修改，旧缓存不能覆盖新令牌已同步的资料。已有号码账号首次绑定 UID 也回报产品链接。
- 后台保持既有全数组响应，移除最新 300 个账号截断，修复更早用户无法搜索/详情 404；301 个新用户之外的旧用户已回归。
- Node 24 编译通过；独立 PostgreSQL 测试库全量测试 2190 项，2188 通过、2 项既有跳过、0 失败。新增身份与跨 300 用户门测覆盖号码换绑、主体/验证冲突、scope 与缓存竞态。
- outbox 与生产机器客户端缺口尚未补齐，不能宣称完整接入通过；详见 §6 分册及 §13 待办。本次未上线、未补写生产用户或充值。


### 2026-09-09 · AGENTS.md 瘦身：各章正文原样拆进 `docs/agents/` 分册，入口文件只留规则 + 骨架 + 索引 · 影响面：文档维护流程（§0 落点表）、所有引用「AGENTS.md §N」的代码注释与文档（章节号不变，落点改为分册）

**为什么**：`AGENTS.md` 长到 379 KB / 1048 行，每个新会话都整份加载；§7 前端 81 KB、§8 后端 99 KB、§13 TODO 64 KB 全是按日期追加的约束账本与历史基线（提交 SHA、预发基线、Notion 待补），真正每次都要看的规则被淹在里面。根因是 §0 第 1 条「每次变更都更新本文件」——文件只增不减。

**改了什么**：
- `docs/agents/04-run-modes.md`、`05-contracts.md`、`06-account-isolation.md`、`07-frontend.md`、`08-backend.md`、`09-admin.md`、`10-database.md`（含「✦ 企业事务操作系统」）、`11-build-run-verify.md`、`13-todo.md`：原 §4–§11、§13 **逐行原样**搬入（脚本校验每一行都在），章节号与小节号不变，文件头注明维护方式。
- `AGENTS.md` 重写为 ≤ 40 KB 的入口：§0 改成「落点表」（新约束写分册、日期条写 CHANGELOG、延后项写 13-todo、只有铁律/入口命令/结构/索引才动本文；基线 SHA 与一次性验收记录只进 CHANGELOG），新增三条一直在分册里反复出现但没上升为全局规则的原则（对外数据归运营不归代码、空态 ≠ 读失败、测试全绿 ≠ 体验验收）；§4–§11 各留铁律摘要 + 分册链接；§12 保留全文；附录 A 是「AGENTS.md §N」→ 分册的索引表。
- `PRODUCT.md` 顶部一句话补上分册位置。
- **膨胀防线（机器闸门）**：新增 `scripts/check-agents-doc.mjs`（整文件 ≤ 40 KB / 320 行、单节 ≤ 6 KB、单行 ≤ 1400 字、顶层骨架固定、禁止基线/SHA/NRestarts/Notion 待补/TODO 复选框/「**标题（日期）**：」账本形态、附录 A 与 `docs/agents/` 一一对应、分册保留 `## N.` 锚点）；`app/scripts/agents-doc.test.mjs` 把它挂进 `cd app && npm test`（CI frontend-unit 覆盖）；`.claude/settings.json` 加 PostToolUse 钩子，Claude Code 每次写 AGENTS.md 立即校验；根 `npm run check:agents-doc` 可手动跑。**闸门红了不许抬上限。**

**不变的**：所有约束内容一字未删、未改写（要找原文按章节号进分册）；代码注释里的「AGENTS.md §7.2 / §13 / §0 / §8.4」照旧有效。

### 2026-09-05 · 爱速拍脚本 AI 全部收回军师自己的 LLM 网关（WP-A3）· 影响面：`POST /api/video/projects/:id/script/ai-rewrite`（**实现换人，响应形状不变**）、新增 env `VIDEO_SCRIPT_ENGINE`

**背景（为什么必须改）**：`script/ai-rewrite` 一直是透传 aidrama，而上游 `ClipScriptService.rewrite` 的**第一行**就是「非 mock 网关 → 503 `CLIP_SCRIPT_ENGINE_NOT_CONFIGURED`」——clip 域根本没接 LLM，只有确定性占位引擎（`scope:'segment'` 是给原文拼一句固定尾巴，`scope:'all'` 是把指令切成短句轮流塞）。也就是说**生产环境用户点一次「AI 改写」拿到的是 503，不是降级文案**。爱速拍端已把「全篇改写」改走 `script/generate`，剩下的单句改写这次一并收回。

**改了什么**：`services/video/scriptGenerate.ts` 从「只有一句话生成全片」扩成脚本 AI 的统一收口，三种意图共用同一条整稿链路（`brief` 生成 / `rewrite` 按指令改写 / `polish` 无指令润色，后两者的提示词里带各段**原文**，否则模型会把「润色」做成「重写一份没见过的稿」），另加单段改写 `rewriteClipSegment`。路由层两个 scope 的新行为：

- `scope:'segment'`：BFF 网关改这一句，**保留该段 `role`、`hint`、字数目标**，并把相邻两段原文一起给模型做语气参照（单句改写最容易翻车的就是改出来的那句和上下文不像同一个人在说话）。**不落库**——与历史行为一致：结果进端上编辑框，用户可能还要改也可能放弃，落盘交给端上现有的 `saveProject` 防抖。
- `scope:'all'`：复用 §1.3 的整稿链路，`text` 当改写指令、**空则「润色全篇」**；只在模板骨架内写（段数、role、hint 一律不动），过审后 `PUT` 项目落库。
- 响应形状**一个字段没改**（端上 `packages/video/api.js` 的 `aiRewrite` 在用）：`segment → { scope, no, text }`，`all → { scope, segments, shots }`。
- 入参闸补齐：两个 scope 的 `text` 上限 500 字（与上游旧口径一致，不无声收紧端上输入）、`no` 必须是正整数否则按缺省处理。**入参不合法或机审不过时既不读也不写上游项目**。产出不可用一律 502 `CLIP_SCRIPT_AI_INVALID`，绝不返回空壳冒充成功。路由加限流 30 次 / 10 分钟（与 `script/chat` 同档）。
- `script/chat` **本来就在 BFF**（上游 `ClipController` 压根没有这条路由），本次只补注释说明：它是**对话**，模型不可用时保留原稿 + `applied:false` 如实回一句，与 `ai-rewrite`/`script/generate`「一次性动作就显式报错」的口径**有意不同**。

**新增开关 `VIDEO_SCRIPT_ENGINE=bff|aidrama`**（`server/.env.example` 已登记）：默认且生产必须是 `bff`。配 `aidrama` 只退回旧透传，仅供与上游确定性引擎（`AEP_CLIP_FORCE_MOCK=true`）对拍——**生产配它必拿 503**，注释与测试里都写死了这句警示。

测试：`server/test/videoOneLiner.test.ts` 补五组（未登录 401 / 入参闸五连且不碰上游 / 机审命中禁用词 422 `CLIP_CONTENT_BLOCKED` 且不碰上游 / 默认引擎下三种调用都 502 且既不打上游 `ai-rewrite` 也不写回项目 / `VIDEO_SCRIPT_ENGINE=aidrama` 才透传且上游 503 经网关收成 502 但业务码原样透出）。`cd server && npm test` 2076 项全绿，`npx tsc --noEmit` 干净。**真实产出质量未验**（测试环境 `isAiTestMode()` 恒不接 provider），已记入 AGENTS.md §13。

### 2026-09-05 · 套餐闸放行爱速拍 + 配音预览两种 404 分流 · 影响面：**商业化禁写闸的准入语义**、`/api/video/projects/:id/tts-preview`、全栈契约

同日「军师 BFF 接受统一账号中心令牌」的收口（WP-A2），三处改动。

**① 套餐禁写闸对爱速拍开口（安全语义变化，只对 `quickreel-api` 生效）**：爱速拍按**钻石**计量、不卖军师套餐，而账号中心首登建出来的新账号必然无套餐，照旧走 `PLAN_WRITE_GATE` 会把整条出片链路 403 `PLAN_REQUIRED` 拦死。现在 `aud` 含 `quickreel-api` 的**已验签**账号中心令牌，写 `/api/video/**` 时免这道闸。放行面刻意收到最小，三条**同时**满足才免：① 路径在 `/api/video/**`；② 身份出自已验签的账号中心令牌（`identifyRequest` 的 `aud` 只可能来自验过签的 JWT，端上伪造不了）；③ 该令牌 `aud` 含 `quickreel-api`。**军师自己的令牌行为一个字节不变**——老 `x-user-id`（`aud` 恒为空数组）与 `aud` 只有 `junshi-api` 的账号中心令牌照旧被拦；同一枚爱速拍令牌写军师业务路径（`/api/projects` 等）也照旧 403。免的**只是套餐**这一道：钻石余额 `INSUFFICIENT_CREDITS`、内容审核、限流、各路由自身的 401/403 全部照常。配套地，`identifyRequest` 现在把令牌 `aud` 一并带出来，并把 `identityContext` 的判断挪到 `x-user-id` **之前**（`attachIdentityUser` 成功后会把内部令牌写回 `x-user-id`，先读那个头就会丢掉 `aud`；真·老链路请求永远不会有 `identityContext`，顺序对它没有影响）。**定价上「爱速拍新用户初始钻石怎么来」仍待运营拍板，代码里刻意不给默认赠送**，对应 TODO 已在 AGENTS.md §13 改写。

**② 配音预览的两种 404 必须分流**（对齐 aidrama WP-D 的实现口径）：上游 404 且响应体 `code === 'CLIP_TTS_PREVIEW_NOT_FOUND'` 表示「这一版文案还没有预览结果」，是正常业务流（端上据此重新 `POST` 触发生成），现**原样 404 + 原码**透传；只有上游路由不存在（404 不带该码）或 405 才映射成 503 `CLIP_TTS_PREVIEW_UNAVAILABLE`（功能没上线，端上退回内部计时器）。此前两种 404 一律吞成 503，端上永远不知道该重新触发。另外上游是全局 non_null 序列化，`errorCode` / `errorMessage` / `segments[].audioUrl` 为 null 时字段直接消失，端上会拿到 `undefined` 而不是 `null`；新增 `normalizeTtsPreview` 统一补成 `null` / `null` / `''`，`credits` 缺失补 0 并**恒透传**（约定 `> 0` 才表示调用方需先 hold 钻石），其余字段原样透传。

**③ 契约注释收紧**：`shared/contracts.d.ts` 的 `ClipTtsPreview.segments[].no` 与 `ClipJobView.segments[].no` 明确写成**镜头号**（对应 `ClipShot`，多句共用画面时与 `ClipSegment.no` 不同，端上按 `shots[{startNo,endNo}]` 映射回原句）；`ClipTtsPreview.credits` 由可选改为**必填**（恒 ≥ 0）。

测试：`server/test/identity.test.ts` 补三组套餐闸用例（quickreel 令牌无套餐写 `/api/video/**` 放行、同一令牌写军师路径仍 403、junshi 令牌与老 `x-user-id` 仍 403、老 token 同时带爱速拍令牌也蹭不到放行、`identifyRequest` 的 `aud` 取值）；`server/test/videoOneLiner.test.ts` 补两种 404 分流、405 与 non_null 字段补齐共四组。

### 2026-09-05 · 军师 BFF 接受统一账号中心令牌 + 爱速拍「一句话」与预览四条契约 · 影响面：后端鉴权链路、限流与套餐闸、`/api/video/**`、`User` 表、全栈契约

爱速拍端上已切到统一账号中心 aibuzz-id（`id.aibuzz.cn`）登录，拿的是 RS256 JWT；军师 BFF 此前只认自己 HS256 的 `x-user-id`，于是登录得上、业务请求全 401。本次让 BFF 同时认这两种凭据。

**验签与建档**（`server/src/services/identity.ts` / `identityProvisioning.ts`，口径抄 AIStarEcosystem 已上线的 `com.aistareco.aep.identity.*`）：只用 Node 内置 `crypto`（JWK → `createPublicKey({format:'jwk'})` → `verify`），不引 jose 或任何新依赖。验 `iss` 逐字符等于 `ID_ISSUER`、`exp` 未过（允许 60s 时钟偏差）、`aud` 含 `ID_AUDIENCES` 之一；JWKS 取 `${ID_ISSUER}/oauth2/jwks`，进程内缓存 10 分钟，遇未知 `kid` 立即刷新一次。**`ID_ISSUER` 留空 = 本能力整体关闭，RS256 令牌一律 401**——不存在「没配就放行 / 本地伪造 uid」的降级路径，生产 issuer 非 https 同样按关闭处理。`sub` → 新增的 `User.identityUid`（可选唯一）：命中即用；未命中且令牌 `phone_verified !== true` 直接 403 `PHONE_BINDING_REQUIRED`（军师的账号键是手机号，`User.phone` 是 NOT NULL 唯一键，绝不建无手机号账号）；有手机号则用同一张用户令牌读 `${ID_ISSUER}/userinfo` 取 `phone_number`，按手机号回填 `identityUid`（已被别的 uid 占用 → 409 `IDENTITY_CONFLICT`），没有则走建号路径。并发首登靠唯一键回读赢家，只建一行。

**老链路一个字节不改**：接入点是 `app.ts` 的 `attachIdentityUser` onRequest 钩子——只在「没带 `x-user-id` 且带了 `Authorization: Bearer`」时才动作，把账号中心令牌换成一枚短时内部 `x-user-id` 令牌，之后 200 多处 `resolveUser(req.headers['x-user-id'])` 完全不用改。两个头同时在时以 `x-user-id` 为准；军师小程序行为不变。限流 `keyGenerator` 与商业化禁写闸改为共用 `identifyRequest(req)`（纯计算不查库：老 token→`u:<userId>`（桶键不变），账号中心→`id:<sub>`）。建号实现从 `routes/auth.ts` 抽到 `services/accountProvision.ts`，登录路由与账号中心首登共用同一份，避免建出两种形状的账号。

**爱速拍四条契约**：`POST /video/projects/:id/script/generate` 一句话生成全片——读过上游实现后确认 aidrama `script/ai-rewrite` 的 `scope:'all'` **根本不读 `text`**（只给每段拼一句固定尾巴，且非 mock 网关直接 503），所以按契约备选方案走军师自己的 LLM 网关，**只在模板骨架内填 text，不改段数、不改 role**；`POST /video/intake/extract` 从一句话抽 `subject/goal/audience/salutation`，拿不准给空串、不编造。两条都过现有机审，产出不可用一律显式报错，绝不返回空壳冒充成功。`POST|GET /video/projects/:id/tts-preview` 透传上游配音预览时间线（`credits` 原样透传给端上做扣费提示；上游尚未上线时的 404 换成 503 `CLIP_TTS_PREVIEW_UNAVAILABLE`，不冒充「项目不存在」）；`GET /video/jobs/:id` 的段级 `segments` 随上游透传。`shared/contracts.d.ts` 补 `ClipTtsPreview` / `ClipJobSegmentStatus` / `PreparedClip` / `PreviewRender` / `ClipIntakeExtract`。

新增环境变量：`ID_ISSUER`、`ID_AUDIENCES`（默认 `quickreel-api,junshi-api`），以及可选的机密客户端 `ID_SERVER_CLIENT_ID` / `ID_SERVER_CLIENT_SECRET`（只用于首登后 best-effort 回报产品链接，不配就 WARN 一次跳过）。新增集成测试 `server/test/identity.test.ts`（现生成 RSA 密钥对 + 假 JWKS，覆盖手机号闸、首登建档、并发只建一行、手机号回填与冲突、`aud`/`iss`/签名/过期拒绝、关闭态一律 401、换钥刷新、老 `x-user-id` 不受影响、`identifyRequest` 分桶键）与 `server/test/videoOneLiner.test.ts`（四条新端点的入参闸、失败形态与透传）。未做的账号中心 outbox（合并/注销事件）已记入 AGENTS.md §13 TODO。

### 2026-09-05 · 桌面双栏落地：左导航条替代底栏，四个主 Tab 分主/副栏 · 影响面：微信 PC / iPad 六个页面（五 tab + 对话分包页）、底栏显隐机制、断点、容器、预览台与守卫测试

接上一条（撤回官方分栏）：单栏铺满窗口之后，桌面上仍是一列手机排版。本轮按 `docs/design/weapp-desktop/` 的蓝图落地方案乙。

**断点**：expanded 门槛 1100 → **960**。1100 是拍脑袋的数，实测微信 PC 默认窗口约 1008pt，按 1100 永远进不了双栏档；960 是倒推的下限（72 导航 + 40 页边距 + 24 栏间距 + 320 副栏 = 456，留给主栏 504，刚好放下一张完整军令卡）。

**导航**：桌面档用既有的 `store.setOverlay(true, 'desktop-rail')` 把官方 `custom-tab-bar` 整条隐藏（key 独立于问策的 `'wence-isle'`；`syncDesktopChrome` 成对且幂等，`baseData()` 冷启动与 `syncViewport()` 拖窗都拨，缩回 <960 底栏自动回来），导航换成自绘 `components/nav-rail`（72px 通高左栏，五个 tab + 对话分包页各挂一次）。不搬 custom-tab-bar 本体——微信把它放在自己的固定容器里，拉成整列高之后命中区没保证；自绘的附带好处是二级页也能挂（官方 tab bar 只在 tabBar 页渲染）。tab 表、图标、切换动作全部收进 `services/tabbar.js#switchToTab`，底栏与导航条同源；去重按**当前真实路由**而不是高亮项——Codex 审出对话分包页高亮问策却点不回去。

**容器与骨架**：`.viewport-expanded .pad` 改 `width:100%; max-width:1280px; padding:0 20px`（border-box，内容盒 1240）：主栏 = 窗口 − 456，撞上限后定格 896、正文轴 840 左右各留 28，正文行长在任何显示器上一样；`.native-scroll` 吃 `padding-left:72px` 让出导航；没有底栏之后 `.tabbar-space` 24px、`.native-bottom-fade` 隐藏、环境角标贴回左下。

**副栏**：`.pad.has-aside` 在 expanded 档变 2 列 grid，`.aside` 是一个 wrapper 落第 2 列并 `grid-row: 2 / span 200` 纵跨，两列各自独立的纵向节奏（grid 显式放置会让行高跨列耦合）。**副栏只收手机上本来就相邻的块**——包一层就意味着它们在窄屏只能出现在一个位置：战局 = 今日献策 + 建档提示（天时留主栏，否则手机上会被顶到判断之上）；今日 = 今天出了什么 / 经营结果 / 今晚复盘 / 锦囊（前两块仍套 `segment===0`，两个段的渲染顺序与改前逐节点相同）；图籍 = 配额 + 阶段筛选（主 CTA 留主栏页尾）；主公 = 三组菜单（游客分支不进）。`has-aside` 的挂载条件与 aside 的实际渲染条件同源（`authed && coreStatus==='ready'` / `authed && segment===0` / `authed`），空副栏不会留一条 320 的空列。窄档 wrapper 逐节点透明，今日页自己补了 `.exec-page .aside` 的 flex gap 与子块 margin 归零。

**踩到的坑**（全部钉进 `native-weapp.test.mjs`）：① `.pad.has-aside > *`——WXSS 不支持通配选择器，且是硬编译失败：wcsc 报 `error at token '*'`，整份 app.wxss 编不出来、小程序白屏，自动化侧 `pageStack` 恒空；改按标签枚举 `> view, > text, > button, > scroll-view, > image`。② `span 200` 的隐式轨道会生成（原注释说不会，错），高度 0 但 row-gap 加在每对轨道之间，今日页 `gap:14px` 拖出约 2800px 空白（预览台实测 `.tabbar-space` 在 3497、主栏底 849）；expanded 档 `row-gap: 0`，主栏纵向节奏改由子元素 margin 供给。③ 页头必须通栏（`<tab-header class="pad-head">`），否则 grid 的 sparse 自动放置会把主栏第一块回填到页头右边那格。④ `.viewport-expanded .think-tabs` 只写 `margin-right:auto` 会让 grid 子元素 stretch 失效缩成 83px；`.exec-seg` 用 `align-self:center` 会在 `coreStatus` 变 ready、`.pad` 变 grid 的瞬间横跳一下，两处都改成靠主栏左沿。⑤ 既有 `.viewport-expanded .account { max-width: 840px }` 在 grid 里会连副栏一起框住把主栏压到 496，撤掉（medium 保留）。

**预览台**（`npm run preview:desktop`）：六页抓取时 `prepare` 打开 `isExpanded` 让 nav-rail 渲染进快照、<960 档再藏回去；组件样式（nav-rail 等）一并内联；CSS 标签选择器随 WXML→HTML 的 TAG_MAP 改写——此前 `.pad.has-aside > view` 在预览里不命中、间距与溢出结论不可信（Codex 审出）。

**验收**：`npm run build:weapp` + `npm test`（typecheck 在内）全绿；预览台 390 / 720 / 960 / 1008 / 1280 / 1440 六页逐档核；390 档四个 wrapper 透明性以 DOM 几何核过（今日 aside `flex/gap 11px`、战局 aside 普通 block、渲染顺序与改前一致）。Codex 只读审阅七项：WXSS 兼容 / overlay 配对 / 手机透明 / has-aside 同源 / nav-rail / 问策公式 均未发现问题，P1（span 200）与三条 P2（路由去重、测试切片到 EOF、预览台选择器）已修。**导航条与底栏隐藏本地验不了真机**（模拟器只有手机宽度），需传体验版在桌面微信上实看。

### 2026-09-05 · 撤回微信官方分栏，桌面大窗口改由自家断点排版 · 影响面：微信 PC / iPad 五个主 Tab、问策桌面形态、桌面排版验收链路

桌面版微信打开小程序只用得上左边一条手机宽的窄栏、右边一整块空白，原因是 `app.json` 里的 `frameset:true`。官方分栏（仅 Windows 微信 3.3+）一旦开启就把窗口钉成左右两栏：左栏固定放 tab 页，右栏要等 `navigateTo` 出来的次级页面才有内容，在五个 tab 之间浏览时它自始至终是空的（官方只提供 `frameset/placeholder.png` 一张兜底图）。连带后果更隐蔽——每一栏的宽度都够不到 720 / 1100 断点，2026-08-18 那套 `viewport-medium / expanded` 响应式在桌面上从来没有被点亮过一次。

现在只保留 `resizable:true`：单栏铺满窗口，窗口宽度就是排版宽度，Windows / macOS / iPad 走同一条路径。`services/page.js#viewportData` 增加 `isExpanded`，档位判据仍然只有这一处。

expanded（≥1100px）档三处落地：

- **问策**把「军师团 / 历史会话」从半屏抽屉抬成 320px 常驻左栏（`railOn`）。用的是**同一棵 `.wd-sheet`**、同一份 `councilRows / historyRows`，没有第二套侧栏结构，也没有额外取数；页头那两个入口在侧栏在时只切分段，不再压 overlay、不再有遮罩，提示 pill 因此照常出现。窗口收窄到 1100 以下自动落回抽屉。页头/滚动区/浮岛/pill 四个 fixed 层靠根节点 `rail-on` 让出左栏宽度，正文轴仍是 840px——桌面上变宽的是「同时看得见多少东西」，不是行长。`.as-rail` 必须显式 `transform: none`：抽屉在 expanded 档本来是 `left:50% + translateX(-50%)` 居中，只覆盖 left/width 会让整根侧栏左飘半个自身宽度（实测 160px，行文被窗口边裁掉）。
- **今日**是一条带「优先级 1 / 2 / 3」的有序待办流，**不做双列**（分两列等于让人从两个方向读同一个顺序）。要收的是被 `.pad` 拉到 1080px 的行宽：正文轴回到 860px、段控回到 520px，一张只装七八个字的军令卡不再横着拉满一屏。段控居中用 `align-self` 而不是 `margin: auto`——`.exec-page` 是 flex 纵列，交叉轴上的 auto 外边距会把它压成内容宽（实测缩成 50px、「近七日」折成两行）。
- 战局的三势格、图籍的目录列数、主公的 840px 账户轴维持原状，本轮实测在 1280 / 1440 下没有被拉变形。

新增 `app/scripts/desktop-preview.mjs`（`npm run preview:desktop`）：从开发者工具抓五个 tab **真实渲染后**的 WXML，配 `dist-native` 的编译产物 WXSS 拼成一张可任意拉宽的 HTML，用来在 390 / 720 / 900 / 1100 / 1280 / 1440 各档核桌面排版——模拟器只给手机宽度，微信 PC 的真实窗口本地驱动不了，此前这套响应式实际上没有验收手段。桌面专属节点靠 `prepare` 钩子改页面自己的 data 打开，抓到的仍是真渲染的树；改 SCSS 时 `--reuse` 可跳过开发者工具。

`native-weapp.test.mjs` 把 `frameset` 缺省、侧栏复用同一棵树、遮罩只跟 `drawerOpen` 走、`transform: none`、今日的 860 / 520 与 `align-self` 全部钉死。开发者工具自动化实测：390 → `railOn=false`、1280 → `railOn=true` 且侧栏渲染、900 → 落回、缩回 390 → 落回且点「历史」照常开抽屉。`app` 全量 257 + 109 用例绿。

### 2026-09-02 · 修复后台 StrictMode 骨架屏与刚写入记录短暂不可见 · 影响面：运营后台取数、调用诊断、审计工作台、时间筛选回归

`useResource` 原先用组件级 `alive` ref 管理异步响应，只在卸载 cleanup 置为 `false`。React 18 StrictMode 在开发环境会执行 mount → cleanup → mount，第一次 cleanup 因而把该 ref 永久烧死，第二次挂载发出的请求无论成功、失败还是 finally 都被丢弃：数据始终为空、loading 永远为 true，所有后台页面只剩骨架屏。现改为每一轮 effect 的局部 `cancelled` 标记，cleanup 仅作废本轮请求；跨筛选请求仍以递增 `reqId` 保证旧响应不能覆盖新结果。新增真实 `react-dom/client + StrictMode` 回归，覆盖成功、失败、403、旧请求晚回与卸载后到货。

后台滚动时间筛选此前将查询上界严格钉在 Node 的 `new Date()`，而 `createdAt` 由数据库 `now()` 生成；两者同毫秒时，`lt` 会稳定排除刚落库的一行，运营刷新「调用诊断」或审计工作台会短暂看不到刚发生的记录。滚动预设现把仅供查询的开区间上界越过当前 60 秒，对外展示的结束时间和天数仍以真实现在为准；自定义日期范围不加余量，避免越界查入后一天。缺省 trace 查询不再多加 `lt now`。后端回归连续 12 次验证 trace / 审计「写入后立刻可见」。

### 2026-08-29 · 修复定时任务连接池饿死并清理支付/注册噪音告警 · 影响面：后端调度器、Prometheus 规则、Grafana 业务大盘、运营功能开关

生产只读证据确认，「支付自动对账停止」不是支付资损：近 7 天没有支付订单、没有已付未发放订单，真正故障是多个定时任务在同一秒并发启动。每个任务先占一个 Prisma 连接持有 PostgreSQL advisory transaction lock，随后任务本体又通过全局 Prisma 申请第二个连接；生产池上限为 5 时，五个以上任务会把连接全部占成“拿着锁等连接”，最终一起报 `Timed out fetching a new connection`，还会短暂拖累健康检查。

调度器现改为进程内严格 FIFO 串行队列，同名任务已排队或运行时去重；跨实例 advisory lock 保留，因此既不会单机自锁，也不会多实例重复执行。新增统一任务指标（周期、启用态、健康锚点、最近成功/失败/耗时、在途和结果计数）与 `JunshiSchedulerJobStalled`，超过 `max(3 个周期, 15 分钟)` 未成功才提示。支付规则改成「确有待处理订单 + 对账连续未成功」才告警；没有订单时只看通用调度健康，不再冒充 P1 资损。

「72 小时零注册」增加默认关闭的 `monitor.public-launch` 阶段闸门，运营后台显示为「正式开放增长监控」；产品尚未完全开放时零注册只进看板，上线或开始投放后由 owner 显式开启才通知。真实故障信号（已付未发放、LLM 鉴权失败等）不降级、不隐藏。Grafana 支付卡同步改为显示对账距上次健康锚点的秒数。完整回归另暴露审计工作台原生 SQL 裸绑 `Date` 的既有时区缺陷：北京时间“今天”可能漏掉刚写入的日志，现统一改用 `utcTimestamp` 与 Prisma UTC naive 列对齐。验证：后端 TypeScript 构建通过，调度/指标/规则 41 条定向测试全绿，Prometheus 2.53 `promtool` 校验四组 58 条规则全部成功。

### 2026-08-28 · 修复真机点 Tab 小程序直接退出 · 影响面：问策页 chat-core 生命周期

用户真机上点底部 Tab，小程序整个退出（不是跳转、不是白屏）。根因：**微信 tabBar 页切走只触发 `onHide`，页面被缓存、`onUnload` 根本不跑**，而问策页把 chat-core 的全部拆解绑在 `onUnload` 上。`chatCoreUnload()` 是唯一把 `_alive` 置 `false` 的地方，而 `_alive` 是所有 `safeSetData` 的总闸——切走之后它仍是 `true`，那个每 180ms 一次的自动滚底 `setInterval` 就在一个看不见的页面上继续跑，一秒五次 `toBottom()` + `setData`，每回一次问策页再叠一层。真机内存吃满被系统杀掉；开发者工具内存宽裕看不出来。

修法不是在 `onHide` 调 `chatCoreUnload()`——那会 abort 流式、递增 epoch 作废在途请求，变成「切个 tab 对话就断」。新增一对 `chatCoreHide()` / `chatCoreShow()`：切走只停自动滚底，流式继续收；切回来若仍在打字就接上。顺带补了 `_searchTimer`（原来也只在 `onUnload` 清）。另外四个 tab 页查过，均无 `setInterval`、生命周期未失衡。

**排查过程里两条弯路值得记。** ① 唯一的现场日志 `21 listeners of WindowInfoChanged` 是**无害的**：基础库阈值 20，微信自身注册点正好占满 20 个且全在冷启动模块求值期，本项目对这个桶的贡献是 0，而且它在开发者工具里同样会打——它是唯一线索，但不是病根。② 当时用 `reLaunch` 逐个开 tab 的自动化验证得出"五个 tab 全正常"，这条证据**无效**：`reLaunch` 走 `onUnload`，恰好把要查的泄漏清干净了，那套方法在结构上就复现不了。

回归由 `native-weapp.test.mjs` 新增用例守：扫所有 tabBar 页，`onUnload` 里每处清理动作，`onHide` 必须有对应收口；做过变异验证（撤掉修复即变红）。

### 2026-08-28 · 快出片界面文案去 AI 味（shuorenhua skill） · 影响面：分包 14 页全部界面文案与术语

用第三方 skill [shuorenhua](https://github.com/MrGeDiao/shuorenhua) 过了一遍 14 个页面的界面文案。判定：场景 `chat`、档位 `minimal` 为主、**scope `in-place`**（界面文案一句一个位置，删了就是开天窗）。127 条逐条改写走 `FILE/FROM/TO` 精确替换，另做「分身 / 数字分身 → 数字人」术语 sweep 32 行。

**最该记的一条是冲突怎么裁的。** skill 的「去 AI 味」和方案 §3.7.2 的「标签/按钮/状态/分类一律用行业通用词」会正面打架——skill 自己规定项目 style guide 优先，所以**去 AI 味不等于改得更土**。实测 agent 把状态词改成了「已经开始生成了 / 出好了 / 这次没算出来 / 封面没下载完」，全部退回 §3.7.2 的映射表（`做好了 → 已完成`、`没做成 → 生成失败`）。同理「登录已过期」退回 §0 第 7 条固定的「登录态已失效，请重新登录」——同一种鉴权失效出现两套口径，排障时会分不清。

**术语 sweep 只落一半比不改更糟。** 第一遍漏了 `clone/index.js` 与 `api.js`，还把「在『我的数字分身』里随时删除」写进了删除说明——而那个页面这一轮已经改叫「我的数字人」，等于把用户指向一个界面上不存在的页面。补扫后 wxml 里只剩文档正式名《数字分身素材使用说明》（受保护，不动）。

**「出镜」是两个意思，不能一刀切。** 用户本人出镜（「不用出镜」「上传你的出镜视频」）保留本义；指数字人时长的一律限定成「数字人出镜 N 秒」——光秃秃的「出镜 32 秒」会被店主读成「要我自己讲 32 秒」，恰好是首页承诺他不用做的事。

**Protected spans 全部保住**（Codex 逐项复核）：法律授权声明正文、文档正式名、朗读脚本、以及 AGENTS 已固定的全局文案。另修一处完成态前移——`onPhase('processing')` 时还没拿到 `accepted`，原改写说「军师正在安排训练」等于宣布已受理，改回「军师正在受理」。

改了 6 条测试断言，都是断言把旧文案当标记钉住（`/固定视频 · {{item.seconds}} 秒/`、`/关联声音会自动带入/`、e2e 的 `GATE_CASES` 等），已逐条注明它守的是什么、措辞可变；Codex 复核确认无一条是放宽守卫。验证：`npm test` 255 + 109 全绿，真机 e2e 46/46。

### 2026-08-27 · 快出片主链补页面行为测试；作品页把「没读到」说成了「已成片」 · 影响面：快出片分包成片页、前端测试基座、Swiper 安全补丁

**主链第一次被端到端跑通。** 此前快出片只有两层测试：纯函数（模板真值、报价、镜头切分）和开发者工具自动化（布局契约，且只走到模板详情、换机后因新 profile 无登录态跑不起来）。中间「页面 JS 的真实行为」这一层是空的——改文案、配画面、确认扣费、出片、作品这条用户唯一在意的路，没有任何测试走过。现补 `app/scripts/weapp-runtime.mjs`（最小微信运行时，让原生页面在 Node 里真跑）与 `video-chain.test.mjs`，逐页走通首页→模板专区→模板详情→改文案（真改一句并断言跨页存活）→配画面（走真实 `pickAsset` 入口，按文案选「从相册选」）→确认→出片→作品，覆盖取数、状态流转、按钮 handler、跳转参数与页面栈生命周期。跑源码而非 `dist-native`：构建器对 JS 是逐字节搬运，跑源码等于跑产物且改完立刻生效，也避免在并行测试里写共享产物抢文件。

**跑通链路当场抓到成片页三处状态谎报。** ① 作品详情读失败时 `work` 为 null、`loading` 关掉，而「生成完成 · 你的故事，已经成片」这块是无条件渲染的——一次网络失败、401 或作品不属于当前账号，都会被显示成出片成功，且没有任何重试入口（原来只有一个三秒消失的 toast）。现读失败是独立分支，说明原因并给「重试」。② 成片没有可播地址时只铺一块装饰底纹，用户对着「已经成片」和一个黑框自己猜；契约里 `videoUrl` 本就可空，后端下载口对同一状态给的是 `CLIP_WORK_NOT_READY「成片还没有准备好」`——**下载路径诚实、观看路径沉默**。现给出说明，并明确不在本页对扣费下结论（详情接口只透传作品、不做结算，结算在任务轮询那条路径上，本页无从判断这一单结没结）。③ 「生成完成 · 你的故事，已经成片」对任何取回来的作品都无条件渲染，而契约允许 `status: 'generating'`（深链或从作品列表点进来都会撞上，mock 里 `cw_mock_1` 就是），「字幕已生成」「已扣 N 积分」也跟着一起说出去——没出好的单子扣费未必已结算。现按 `done`（done / published）收口，生成中给自己的版式。三处都与首页「读失败不能说成你还没有」同一条原则：不能把取不到、没好显示成正常。另外读失败按原因分流。401 尤其不是一种而是三种——`services/request.js` 的 `unauthorized()` 会挂 `hadToken` / `authHandled` / `staleAuth` 正是为此：只有 `hadToken=false` 的游客 401 归本页弹登录门；`authHandled` 说明全局 `onAuthLost` 已经清态并准备 reLaunch，本页再弹一次就是第二次打扰；`staleAuth` 是旧请求晚到，用户可能**已经重新登录**，弹登录门等于把登录好的会话盖住（AGENTS §0.7 铁律）。403/404 不摆必然失败的「重试」，只有网络与 5xx 才给——与 `services/api-error.js` 的 `retryable` 分类一致。登录成功后自动重载本页。生成中同时收口保存与代发：`saveToAlbum()` / `publish()` 补完成态防御，「保存到相册」按钮与整个「下一步」区块（保存 + 代发）都按 `done` 隐藏——没出好的片子点下去只会拿到 `CLIP_WORK_NOT_READY`，一个点下去必然失败的主按钮本就不该摆在那儿。**真机走查又改出两处**：兜底文案原本不分上下文，对一条 `done` 的片子也说「成片还没有准备好」，与头部的「生成完成」当场打架——现按 `done` 分成「这会儿放不出来（片子已经出好了，只是取不到播放地址）」与「还没出好（还在生成）」；读失败的「重试」原本被父级拉成 286px 通栏橙条，一个错误恢复动作长得比主 CTA 还重，改为内容宽度居中（实测 84px）。这两处都是 40 条断言全绿之后、看截图才发现的——**断言能守住不塌，守不住难看和自相矛盾**。

**随后对 12 张真机截图做了四视角走查（文案 / 版面 / 状态一致 / 陌生用户），逐条对源码复核后又修出六处。**最讽刺的是走查排在第一位的那条「404 却说网络没通」是**假的**——它是 e2e 夹具的产物：拍那屏时只翻了 `canRetry` 没换 `loadError`，生产里跑不出这个组合。同类夹具失真还有两处：gate 三态从不登录（导致 `01-home-guest` 与 `02-gate-missing` md5 逐字节相同，「已登录但没分身」这一态从未被走查过），采集页未登录被登录浮层盖住而路由断言照样通过。三处都已修。

**真缺陷六条**：① 登录浮层对快出片用户说「军令」——`execute` 那句是军师案卷模型的词，而分包 26 处登录门全传 `execute`，等于这条链上每一次登录都说一遍；现加 `video` 档，`requireLogin` 默认值也改掉（漏传时会静默退回军令那句）。② 403/404 藏掉「重试」后什么都不剩，用「不给假动作」换来一条死路；补「看我的作品」。③ 成片取不到播放地址时 `retryLoad()` 早就存在，兜底块却只说「过一会儿再来」；补「刷新试试」。④ 游客态标题写「还没有数字分身」、按钮写「去创建」，而后端从没查过这个账号、按钮实际弹的是登录浮层；副文早分了 `guest`，标题和动作没分。⑤ 训练中的图标落在告警红（只有 ready 被单独覆写），正常等待态穿告警色会诱发重复创建。⑥ 兜底文案的地域口语（「这会儿」）改书面。e2e 同步扩到 46 条。

**Swiper 原型污染补丁已静默失效。** `patch-swiper-security.mjs` 写死两条嵌套路径 `node_modules/@tarojs/components{,-react}/node_modules/swiper/...`；npm 把 `swiper` 提升到顶层后这两条路径不存在，脚本一个文件都没打到——而它只在「一条都没找到」时才抛，那恰好也是它被跳过的方式。配套测试红成 ENOENT，看起来像陈旧路径而非护栏失效。实测顶层 `swiper@6.8.0` 中带修复模式的文件数为 **0**，而 Taro 解析到的正是它，即 GHSA-hmx5-qpq5-p643 的防护完全没有生效。现新增 `scripts/swiper-targets.mjs` 按 Taro 自己的解析规则定位，已回移修复 11 个文件；测试改为断言「解析到的那份里已无脆弱写法」而不是「某条路径存在」，npm 提升与否都不再影响。

### 2026-08-23 · 命盘统一法定钟表时间并保留 23:00 子初换日 · 影响面：排盘引擎、全端生辰录入与报告、存量命盘升级、提示词及边界测试

- 根据用户确认的统一流派，排盘引擎升 `paipan-v6`：直接使用出生证明上的法定钟表时间，保留准确分钟，不再按出生地/经度换算真太阳时；出生地区仅作档案信息，旧 `longitude` 与 `matchedCity` 字段只保留兼容、不得影响四柱。
- 换日规则固定为 `23:00–23:59` 自动按第二天子时排盘，`00:00` 已是新公历日的早子时；边界回归逐分钟锁定 `22:59` 当日亥时、`23:00/23:59` 次日子时、次日 `00:00` 同日早子。
- 开源源码交叉审查后补强紫微边界：每次调用 `iztro` 前显式固定 `dayDivide=forward`，并用“先污染为 current、再立盘”的回归测试锁定晚子盘与次日早子盘十二宫完全一致，避免依赖默认值或进程级全局配置漂移。
- 存量 v3/v4/v5 首次读取按原始出生钟表时间惰性重算为 v6，清除经度计算标记；v1/v2 历史快照继续保留。报告档头固定展示「法定钟表时间 / 子初换日 · 23:00」，不再暗示补出生地可提高时柱准确度。

### 2026-08-23 · 出生时间精确到分钟并修复真太阳时子初边界误排 · 影响面：全栈排盘契约、建档/命盘/天时/速写卡录入、存量命盘升级、报告档头与回归测试

- 用户反馈复盘确认根因不是 `23:00` 子初规则失效，而是四个前端入口只保存时辰小时、丢失真实分钟：瑞安 `1987-03-16 23:30` 被提交成 `23:00`，经经度与均时差校正后落到 `22:53`，因而被排成亥时和当日盘。
- 排盘引擎升 `paipan-v5`，全端改用系统时间选择器提交准确 `hour + minute`；该案例现按真太阳时约 `23:23` 排为 `1987-03-17`、农历二月十八、`乙丑`日、`丙子`时。准确 `23:00` 则仍按约 `22:53` 排为三月十六、`甲子`日、`乙亥`时，边界语义由回归测试锁定。
- 存量 v3/v4 若档案没有分钟，不再武断补 `:00`，而按原时辰档位中点重算并升级 v5；报告同时展示出生钟表时间、真太阳排盘时间、最终时辰，并标记「旧记录分钟待确认」，让用户可直接修改后重新立盘。v1/v2 历史快照继续保留。

### 2026-08-22 · 快出片暂停原型迭代，方案回归文档化交互规格 · 影响面：产品 SSOT、端到端交互、异常状态、资产关系、原型使用边界

- 根据用户评审，V1/V2 SVG 均降为未采纳探索稿：V1 过于像六步向导，V2 又用“三步口号”过度压缩复杂业务；两者不得作为产品评审、设计验收或开发依据。
- 方案升为 v4，新增七阶段端到端交互规格，逐阶段明确用户看到什么、最少动作、系统自动处理、什么情况下才打断，以及产生/更新哪些核心对象。
- 新增四层评审框架：用户任务主链、系统自动化链、异常与付费分支、数字资产链；以后不能再只用页面数量或按钮数量判断“是否简单”。
- 补充叙事口播与视频带货的确认内容差异，以及首次/已有资产/外部任务/恢复草稿、部分就绪、素材缺失、余额不足、模糊受理、单片段失败和回传失败等移动端状态基线。
- 视觉原型恢复的前置条件调整为：规格稳定后选择一个具体场景、具体资产状态和具体任务做页面级验证。本次仅更新文档边界，未修改现有代码、接口或数据契约，也未删除历史 SVG。

### 2026-08-22 · 快出片原型 V2 收敛为用户感知三步 · 影响面：移动端创作流、自动准备、素材适配、数字人选择、预览与计费表达

- 新增 `docs/prototypes/VIDEO_STANDALONE_MOBILE_FLOW_V2.svg`，将 V1 六屏向导改为“说需求 → 看预览 → 发出去”三步；取消独立等待页，自动准备只作为创作工作台里的后台进度。
- 首屏把外部任务、用户一句话、AI 自动提取结果和唯一待确认问题放进同一连续对话；商品、品牌、门店和来源 APP 已知信息自动引用，不再要求重复填写。
- 预览页成为唯一创作工作台：一个播放器承接效果示意、准确秒数、时间线当前段定位、文案/数字人/样式三个调整入口和最终报价，所有修改就地完成。
- 原型下半部明确七项系统后台动作，并补齐四类操作细节：长短素材自动处理、快速 AI 形象/固定场景分身两类选择、准确预览与效果示意边界、免费装配与生成费用一次汇总及片段复用。
- 方案文档升为 v3，并记录 V1 被替代的原因与 V2 真机验证目标。本次仅新增 SVG 和规划记录，未修改现有小程序实现或数据契约。

### 2026-08-22 · 快出片形成首版六屏移动端 SVG 原型 · 影响面：产品方案、移动端主流程、预览交互、资产归档表达

- 新增 `docs/prototypes/VIDEO_STANDALONE_MOBILE_FLOW_V1.svg`，以“创作首页 → AI 理解确认 → 自动准备 → 整片预览 → 当前段调整 → 作品完成”六个状态表现首期核心流程。
- 视觉沿用快出片暖橙人文纪实体系：橙色表示生成式片段、蓝色表示已有素材、绿色表示可准确预览；所有底层预览能力仍由一个播放器承接，不让用户选择技术模式。
- 原型突出“40 秒准确预览 · 5 秒效果示意”、自动准备阶段未调用付费生成、按成本排序的当前段解法，以及完成后的商品/剧本/数字人/素材自动归档。
- 方案文档新增原型入口、六状态说明与下一轮真机验证问题。本次仅新增 SVG 和规划记录，未修改现有小程序实现或数据契约。

### 2026-08-22 · 快出片预览改为“生成与装配解耦” · 影响面：产品方案、手机预览、代理合成、计费时点、最终复用

- 修正上一版“看整片前先生产全部数字人/AI片段”的高成本路径：默认先由手机按真实时间线连播已有素材并叠加字幕/声音，再由自有后端 FFmpeg 自动升级 360p/540p 代理；这两层不调用付费生成供应商。
- 尚未生产的数字人口播用固化形象样例等时长示意，AI b-roll 用参考图/分镜卡示意，并在播放器与扣费区按秒标记口型、动作或画面仍待生成；例如“40 秒准确预览 · 5 秒效果示意”。
- 高保真生成试片降为按段可选动作，用户也可基于已披露的装配预览直接确认最终生成；提前生成的 `PreparedClip` 强制复用于最终成片，未生成槽位只在首次最终任务中生产，避免重复生成和重复扣费。
- `PreviewRender.fidelity` 调整为 `device_timeline | assembly_proxy | exact_proxy`，规划补充占位槽、确定性 hash 与示意确认时间；手机端不承诺本机编码完整 MP4，后台代理承担稳定音画合成。本次仅更新方案文档，未修改现有实现或契约。

### 2026-08-22 · 快出片确立“试看片即质量控制界面” · 影响面：产品方案、预览语义、分段生成、计费复用、最终导出

- 吸收现有子应用试用反馈：静音素材连播、声音试听和数字人口型 demo 只能验零件，不能让用户预知字幕、裁剪、音乐、转场、片头片尾与最终时长；默认总览升级为可播放的低清成片试看片。
- 试看片必须消费实际时间轴与已准备片段，除分辨率/码率外与高清导出所见一致；仍含未生成占位时只能叫结构预览，禁止让用户直接签字导出。
- 新增方案对象 `PreparedClip / PreviewRender`：数字人和 AI 片段先生成一次并固化复用，装配型修改只重做低清代理，生成型修改只重做受影响片段；最终 `ExportJob` 强校验已批准的 `previewRenderId + timelineHash`，项目改动后必须刷新预览。
- 试看片代理总装默认不另收费或仅限合理次数；昂贵片段按真实供应商成本先报价并直接计入最终可复用素材，不能同时虚假承诺“完全免费、完全真实、片段又尚未生成”。首片补贴和免费生成型重做次数留待成本实测。本次仅更新规划文档，未修改现有三层预览实现或接口。

### 2026-08-22 · 快出片手机操作再次收敛：槽位退居底层、时长弹性适配 · 影响面：产品方案、默认制作页、异常处理、模板时长

- 将上一轮完整的槽位/补位决策从默认手机界面撤下：用户默认只检查“讲什么、谁来讲、用什么画面”三项并点击一次生成；只有事实不确定、关键资产缺失或新增付费生成才阻断。
- 引入“默认结果层 → 问题处理层 → 细节调整层”三级披露；系统无法处理时只显示一张问题卡、一个不增费推荐动作和一个“其他方式”，裁剪、原声、拆并段等收进主动调整。
- 模板秒数由硬槽位改为 `min/ideal/max` 弹性目标：例如约 45 秒可随素材和真实 TTS 自适应到合理区间，先重排叙事节拍、数字人口播和相邻素材，只有严格投放规格或无法安全适配时才让用户处理秒数。
- 普通用户不设置 AI 预算上限；多个付费缺口在生成前只做一次增量费用确认，预算上限仅保留给批量、企业和合作方配置。本次仅更新规划文档，未修改现有实现或契约。

### 2026-08-21 · 快出片明确低成本模板混剪与素材时长适配 · 影响面：产品方案、模板槽位、素材动线、成本交互

- 全片生产从“数字人 + AI b-roll”进一步收敛为低成本混剪：优先用户上传、资料库、官方素材、图片动效和已有数字人，昂贵的 AI 视频仅用于高价值镜头或明确素材缺口，且按槽位展示增量价格后再生成。
- 方案级镜头模型由单一 `shot → assetId` 升级为 `TimelineSlot → SlotItem[]`：10 秒槽位可由多段上传/数字人/生成/图文素材共同填满，并区分旁白绑定、保留原声和纯音乐三类时长真值。
- 明确长素材智能选取最佳时间窗、短素材按缺口分级适配；约 1 秒差值可由轻微调速/转场吸收，明显缺口优先推荐已有素材或低成本补位，人物动作和推镜默认禁止硬循环。
- 制作中可原地“AI 补 N 秒”，异步完成后回填当前槽位并作为项目衍生素材，可收藏进资料库；本次仅更新规划文档，未修改现有单素材镜头实现或接口契约。

### 2026-08-21 · 快出片独立产品方案升级为持续讨论 SSOT · 影响面：产品定位、移动交互、数字资产、多 APP 连接、模型策略

- 将 `docs/VIDEO_STANDALONE_MINIAPP_PLAN_2026-08-19.md` 从“军师快拍拆分 + 通用生成工具”重构为持续演进方案：快出片独立运营，军师只是首个 Connector，同时支持其他 APP 以中立 `CreationRequest` 接入。
- 首期范围收敛为“数字人口播/叙事”和“数字人带货”两条模板主链；移动端从五 Tab 收敛为“创作｜资料库｜作品”，输入改为语音/一句话、商品自动提取、外部任务带入和逐步确认。
- 补齐商品、剧本、数字人/声音、媒体、模板、项目/任务/作品、官方素材与授权预留的关系模型，以及合作方身份映射、费用/作品/素材归属和结果回传。
- 结合 Sora、Veo、Runway、Seedance 等公开 API 的单次时长约束，明确长片采用音频主时间线、稳定数字人口播主干、短 AI b-roll、多镜独立生成与统一总装；本次仅更新产品与工程方案，未修改接口或代码。

### 2026-08-20 · 运营后台完整性重构：会话工作台、审计链与任意时间区间 · 影响面：admin、后台只读 API、共享契约、审计元数据

- 新增「观测 → 会话工作台」：跨用户按日期/状态/会话/用户/手机号/租户/顾问/项目检索，列表回显消息角色、生成/失败/在途状态和最近消息；详情用游标读取更早消息，并同屏查看生成任务、额度结算与 LLM trace。
- 新增分页版 `/admin/audit-view`：日期、行为范围、成功/失败、关键词、用户与 metrics 开关均在服务端筛选，返回精确总数；正式透出 request/session/operator，并提供同请求链、关联会话、关联用户下钻。新 `admin.http` 记录操作者类型/用户名/角色，不记录凭证；旧 `/admin/audit-logs` 保留兼容。
- `services/adminRange.ts` 统一概览、Token、trace、会话和审计的时间边界；支持 7/30/90/365 天与北京时间自然日自定义区间（最长 3660 天）。概览改为所选区间对比前一等长区间，Token 日桶改按上海时区。
- 前端按 `product-ui-completeness` 补齐 loading/empty/error/retry、服务端分页、长内容、移动响应式、原生按钮语义与 `useDialogFocus` 焦点闭环；审计方案见 `docs/ADMIN_CONSOLE_REFACTOR_2026-08-20.md`。
- 验证与发布范围：server/admin build 通过，server 全量 1971/1971、admin UI lint + 79/79、后台工作台定向 31/31 通过；生产发布仅包含 server + admin，不含 H5/微信包。当前环境没有 Notion 连接器，里程碑日志待连接恢复后同步，已记入 AGENTS §13。

### 2026-08-20 · 修复：小程序码端点路径写错一个斜杠，两条码链一直静默无码 · 影响面：邀请码、B 级卡片页脚码

生产部署 `7f26c72` 后按 SOP §4.2 在线上直接跑真实函数验收，发现 `inviteQrcode()` 恒回 `null`。
真因不在凭据也不在页面：打的 URL 是 `wxa/getwxacode/unlimit`，**这条路径不存在**，
微信对任何入参（不传 page、scene 只给一个字符）都回 `{"errcode":40066,"errmsg":"invalid url"}`。
官方路径没有斜杠：`wxa/getwxacodeunlimit`。同 token 对照打 `wxa/getwxacode` 与
`cgi-bin/wxaapp/createwxaqrcode` 均正常返回 PNG，据此排掉了 appid / access_token / 未发布线上版本。

**为什么没人发现**：两处调用都遵循「失败一律降级成无码」的铁律——不抛错、不打日志，
页面只是安静地少一张码。所以 `miniCodeDataUri`（B 级卡片页脚回流码，早就在线上）大概率
**从未成功过一次**。这正是 SOP §5.3 那条「静默失败必须有 null 分支日志」的同类坑，
只是这次靠「上线后打真实链路」逮到的。

**改法**：两处收成 `wechat.ts` 的 `WXACODE_UNLIMIT_URL` 常量（这条路径要么全对要么全错，
不该有第二个写法），测试钉住确切字符串并显式排掉 `/unlimit` 写法（server 1931 → 1932）。

**线上验收**（生产 `dff9c45`、真凭据）：default/card/store 三个物料位各取到真实 PNG
（130 KB / 126 KB / 147 KB），同 `(code, slot)` 二次调用 0 ms 命中缓存；顺带验了卡片页脚码
也回 PNG（70 KB）。

### 2026-08-20 · 邀请二维码：静态传播链（转发到不了的地方靠它） · 影响面：小程序新页、主公页入口、server 新端点、契约

转发依赖微信会话（人传人、有社交成本）；二维码是**离线锚点**——名片、门店台卡、提案封底、
展会物料、课程讲义，转发到不了的地方它能到。归因链路本来就通（`invite.js` 早就认 `ic:` 前缀的
scene），缺的只是「生成并给用户这张码」。

**服务端**：新增 `services/inviteQrcode.ts` + `GET /invite/qrcode`。
不复用 `wechat.ts` 的 `miniCodeDataUri`，因为那个是给 B 级卡片页脚用的（scene 写来源标识、
刻意不传 page 落主页）。邀请链两点不同：① 必须带 `page=pages/sessions/index`——扫码的是**陌生游客**，
落主页再自己找一遍会掉转化，而问策 tab 是公开内容不撞登录门；② 必须缓存——`getwxacode/unlimit`
有频率限制而邀请页会被反复打开，同一 `(code, slot)` 的码恒定所以缓存天然安全（复用
`services/cache.ts`，TTL 12h，**失败不缓存**免得把一次限流抖动放大成 12 小时无码）。
另外 `line_color` 设墨色 `#16191D`（默认黑偏冷）、`width` 430（280 在名片尺寸下扫不动）。

**物料位**：`slot` ∈ default/card/store/deck/event，scene 形状 `ic:<码>[:<位>]`，
受微信 **32 字符硬限制**（`ic:JS2K7P:card` 仅 13 字符）。白名单外的脏值一律落回 default——
scene 是要印出去的，拼进未知字符串等于印一张归因不了的码。这也带来转发通道给不了的信息：
「这个客户从哪块物料来的」。

**端上**：新增 `packages/work/invite`（第 55 个路由），主公页邀请码那行变成可点入口。
主动作是**存图**而非转发（存下来要能进 PPT、发给设计做物料）；复用 gift 页现成的
`canvas.render/save/share`。出图刻意做了两件事：二维码四周留 34px **静区**（贴满边扫不动）、
邀请码用大字**重复一遍**（物料被拍照或印花时人还能手输）。

**降级**：服务端 `dataUri` 可能为 null（凭据未配/限流/测试环境），此时页面与出图都改成
「邀请码大字 + 说明可手输」，不给裂图。读数（已邀请/已开通）取不到显示「—」而不是 0。

**测试**：server +5（1926 → 1931），实测变异均红——去掉 `ic:` 前缀报「必须带 ic: 前缀」、
脏 slot 照单全收报「未知位必须落回 default」。覆盖 scene 形状与 32 字符上限（含码变长余量）、
slot 白名单、失败降级回 200 而非 5xx、未登录 401、邀请码惰性生成落库。

**顺带修**：`weapp-share` 里还有一处写死单张底图的断言（上一轮漏改，图池 3 套后随机会取到 B/C）；
两处路由数守卫 54 → 55（守卫本意就是「路由变了来审计分享覆盖」，按预期触发）；
新页与主公页的图标改用项目 Lucide 映射里的 `back` / `arrow`（`chevron-*` 不在表里，
仓库要求功能图标统一走 native-icon）。

### 2026-08-20 · 分享底图换成 AI 生成的三套暗调大片 + 文案改钩子式 · 影响面：分享底图、文案库

**底图**：codex imagegen（内置 image_gen）生成三套「有压迫感的东方质感」，各两幅（5:4 转发 / 1:1 朋友圈）：
- **A 墨落**：一滴浓墨落入砚池、在水中炸开成丝状卷须，逆光让墨丝透出金色光晕
- **B 金石**：深绿墨玉砚台局部特写，边缘一道锐利金高光，砚心一汪未干的墨反射一点光
- **C 破雾**：强光束斜切浓雾（丁达尔），照亮下方一小片深绿山脊轮廓

方向上刻意排除两类「炫」：赛博朋克霓虹 / 电路板 / 蓝紫渐变，以及廉价商务风的握手 / 上升箭头 / 金币。
配色守品牌：深绿 #143726 与墨黑 #16191D 占大面积，金色只作金属边缘光与光束。
**图上无任何文字**（标题由 onShareAppMessage 另配，AI 出中文字几乎必然错字），
主体极大（聊天流里只有约 210pt 宽，细密纹理会糊成一团）。

处理：按目标比例**居中裁切再缩放**（不拉伸变形），逐步降质压到 100KB 以内。
实际六张 21~50KB、合计 212KB，主包压缩后 0.96M（上限 2M）。
1.5M×6 的原始大图**不入库**（放在 weapp-native 下会被整目录拷进包）。

**文案改钩子式**（12 条）。原来那批只陈述痛点、不给「点开会得到什么」的悬念，
且句式雷同（清一色「先…」「值得…」），12 条扫过去像同一句。改用四种打法：
① 反常识（「客户越来越贵，多半不是因为你投得少」）② 具体数字（「10 分钟，拆成三步」）
③ 未完成（「同行悄悄在改的那件事」）④ 精准处境（「每天在救火，没人陪你看全局」）。
仍不承诺收益数字（合规）、不用盘面黑话。

### 2026-08-19 · 分享底图换成真实素材（Unsplash，可商用） · 影响面：分享底图池、分享守卫测试

原底图是构建期用代码画的纯色块（750×600 / 600×600，各 2~3KB），用户评价「很丑」。
codex 的 imagegen 撞额度、本机无 `OPENAI_API_KEY`，故改为从 Unsplash 取真实素材。

**三套六张**（转发 5:4 + 朋友圈 1:1 各一张，图上均无文字——文案由 `title` 承载）：

| 套 | 内容 | 出处 | License |
|---|---|---|---|
| A 墨山 | 浓墨山石、留白足 | Unsplash `PIiPQ8eEOOo`（The Walters Art Museum，Yoshizawa Setsuan 1876） | Unsplash License，可商用、无需署名 |
| B 竹林 | 竹影与远山，雅致清透 | Unsplash `photo-1684871430852` | 同上 |
| C 棋盘 | 落子前的停顿（唯一实物照，与两张水墨互补） | Unsplash `LcfVtKRnKT8`（Kyle Hinkson） | 同上 |

**统一后处理**：轻降饱和（0.82）+ 往米底 `#FBFAF6` 偏 6% + 微提对比，让三套看着像一个系列
而不是三张不相干的库图；按 5:4 与 1:1 分别裁切（不是同一张裁两次）；逐张压到 100KB 内
（50~84KB），因为本地图占主包额度。

**图池 1 套 → 3 套**，与 12 条文案独立随机 = 36 种组合。

**包体积**：分享图合计 423KB，主包 0.75M → **1.16M**（上限 2M，余量充足）。

**测试**：修了三处「写死单张图」的断言（图池变 3 套后随机会取到 B/C），改为验「取自图池」+
「埋点 art 序号对应本次实际用图」。另修正一条**测试自己的错误期望**：原用例只覆盖了
`onShareAppMessage` 就断言朋友圈走兜底，而 `onShareTimeline` 仍来自 mixin（自带随机图、
走不到兜底）——现在分别验 mixin 随机图与兜底图两条路径。weapp-share 34/34。

### 2026-08-19 · 修小程序主包顶穿 2MB 上限（H5 字体被误打进包） · 影响面：小程序构建脚本、包体积守卫

准备 `0.2.48` 审核包时发现**主包压缩后 2.54MB，超过微信 2MB 硬上限**，这个包传上去会被平台拒。

**根因**：`scripts/build-native-weapp.mjs` 用 `fs.cpSync(ASSET_ROOT, …, { recursive: true })`
把 `app/src/assets/` 整目录拷进包，连**给 H5 用的** 1.79MB 中文衬线字体
（`junshi-serif-{400,600}.woff2`）一起带上了。而小程序侧**从来不读包内字体**——
`services/font.js` 走 `wx.loadFontFace` 拉远程 `https://wxapi.aibuzz.cn/fonts`（微信自己缓存），
字体放仓库的本意只是让 H5 同源引用、躲开 CORS（见该目录 README）。
所以这 1.79MB 是纯白占，且占掉了主包 2.54MB 中的 70%。

**实测归因**（微信按压缩后算，用 zip 近似）：
| 包 | 修复前 | 修复后 |
|---|---|---|
| 主包 | **2.54M ✗** | **0.75M ✓** |
| packages/main | 0.16M | 0.16M |
| packages/work | 0.19M | 0.19M |
| packages/video | 0.19M | 0.19M |

顺带纠正一个误判：`du` 显示 `assets/native-icons` 占 2.5M，但那是文件系统块开销的假象
（628 个小 SVG），压缩后只有 0.22M，不是问题。**判包体积必须看压缩后，不能看 du。**

**改动**：构建时排除 `assets/fonts/`，留 `WEAPP_BUNDLE_FONTS=1` 逃生开关
（真机万一验出老基础库 `loadFontFace` 加载不上时可打回包里，但那时必须同步挪进分包或做更小子集）。

**新增守卫**（`scripts/weapp-build-meta.test.mjs`）：按主包/分包分别算压缩后体积，
阈值 = 上限的 85%（留余量）；另加「`assets/fonts` 不得进包」的定点断言。
这类问题只有上传到微信后台才会报错，本地 tsc 与单测都看不出来，所以值得钉死。
实测变异：`WEAPP_BUNDLE_FONTS=1` 重建 → 当场报「主包 2.51MB 超出预算」。

**验证**：远程字体两个 URL 均 200 且字节数与本地一致（930468 / 943552），加载路径通；
产物 `FONT_BASE` / `FONT_FAMILY` / `FONT_WEIGHTS` 配置正确；
weapp-build-meta 10/10、native-weapp 92/92、weapp-share 34/34。
⚠️ **字体是否在真机上仍正常渲染需要真机复验**——本次只验证了 URL 可达与配置正确。

### 2026-08-19 · 分享文案改文案库 + 每次随机（埋点带序号保可排查） · 影响面：小程序分享 mixin、分享埋点、分享守卫测试

- **文案库**：内置素材从 4 条扩到 **12 条**，并把「文案」与「底图」拆成两个独立池
  （`BUILTIN_COPY` / `BUILTIN_ART`）。运营可能只想换文案不换图，绑成一套就必须整套替换。
  两池独立随机，组合数是相乘的（12 × N）。文案分通用 2 / 获客 3 / 现金流 3 / 用人 2 / 方向 2，
  每条带 `title`（递给你看的语气）与 `timelineTitle`（广而告之的语气）。
- **改随机**：原先按本地自然日轮动（同一天全站同一套）。产品要求改随机——同一个人一天分享
  几次，卡片一模一样会显得很假。`dayIndex()` 与旧 `posterIndex()` 一并删除。
- **可排查性没有丢**：`share_expose` 埋点改报本次选中的 `copy` / `art` 两个序号，
  线上照样能还原「他当时看到的是哪条配哪张」。**随机与可追溯并不冲突，只要选择结果被记下来。**
- **埋点必须报「本次真正用掉」的序号**（这次改动最容易写错的一处）：旧写法是在埋点函数里
  再算一次序号——按日轮动时期那样还算对（同一天恒等），改随机后就变成「埋点自己又摇了一次」，
  报上去的不是用户看到的那张，等于埋点说谎。现在序号由回调结果经内部字段 `__pick` 透上来，
  且**返回微信前必须 delete**（分享回调返回值有固定契约，不该夹带内部实现）。
- **wrapper 时序改为「先执行回调、再上报」**：序号只有回调跑完才知道。原来「先报」图的是
  「回调抛错也不丢曝光」，这条保证没丢——`catch` 里照样报一次（只是没有序号），且不吞页面异常。
- 测试 33 → 34，三条断言方向随口径反转后重写，并**实测变异均红**：
  ① 埋点自己再摇序号 → 报「埋点序号必须对应本次实际用的文案」；
  ② 退回确定性选择 → 报「文案必须是随机的，80 次只出现了 1 种」；
  ③ 不删 `__pick` → 报「必须在返回微信前删掉」。
  另新增文案库口径守卫（条数、双语气、不出现盘面黑话与品牌红线）。
- **底图仍是待办**：`card-friend.png` / `card-timeline.png` 目前还是构建期用代码画的纯色块，
  用户已明确「很丑」要换。codex imagegen 撞额度、本机无 `OPENAI_API_KEY`，
  现定方案是找开源图（只用 Unsplash / Pexels / CC0，商业用途不能用 CC BY-NC），
  换图时把出处与 License 记在这里。交接见 `docs/[HANDOFF]SHARE_ART_AND_COPY_POOL_2026-08-19.md`。

### 2026-08-19 · 安全与可靠性审查缺陷集中修复 · 影响面：账号注销、生产鉴权、过载保护、视频计费、报告/上传、依赖、scheduler、Graph、运行时基线

- 账号注销改为“立即停用与撤销公开分享 + 至少 30 天隔离保留 + 到期清除/匿名化”：无套餐账号可注销，旧 token 与重新登录立即失效；统一清理任务覆盖本地敏感表、OSS/PDF 与 AIStar owner 数据，订单/同意记录按审计政策去标识保留；并发重复注销幂等复用同一清理任务；H5、原生端、mock 与隐私政策已统一保留期口径，不再误称请求成功时已永久删除全部数据。
- production 鉴权改为 fail-fast：强制高强度 JWT、只认 JWT、至少一个完整登录通道；短信通道必须真实验码，生产支付硬化回归也改用签名 JWT，避免旧裸 token 在鉴权层被正确拒绝后误报支付断言失败。未捕获异常与未处理 Promise rejection 都改为限时优雅关闭并非零退出；入口过载计数在响应、错误与客户端断连上统一一次性释放。
- H5 流式与自定义下载统一进入全局 401 竞态处理；视频提交增加 `unknown` 模糊状态和按 `clientRequestId` 上游查单/同号重试，禁止超时即退款；成片代理增加上游超时、响应体上限与客户端断连取消。
- 报告 diff 增加正文/章节/矩阵预算并在超限时退化为线性比较；用户文档解析迁入资源受限 worker，移除存在已知漏洞的 `xlsx`，XLSX/PPTX 增加结构与解压预算，旧 `.xls` 明确拒绝。
- scheduler 增加 PostgreSQL advisory lock 多实例选主，视频模糊提交/克隆卡死对账也移入选主任务，不再由每个 API 实例重复扫描上游；知识图谱写入按租户串行且跨项目实体可见，并发关系替换保持唯一有效边。Node 统一固定 24.x；三端依赖升级，Taro 内置 Swiper 回补上游官方安全修复并以 postinstall/test 锁定。
### 2026-08-19 · 注销不再删邀请关系链，只抹个人字段 · 影响面：注销清理、关系链账本、两条注销用例

原实现（08-18）在注销时删掉「本人的上级边 + 直接指向本人的边」并用一条 raw SQL 重算后代的
lv2/lv3。**那个口径是错的**，改为只抹个人可识别字段：

- **邀请关系是邀请人的账本**：A 邀请了 B，B 注销跟 A 的业绩无关。删边等于让 A 的直邀数/已开通数
  凭空缩水，还会截断 A→B→C 的三级链条（C 的 lv2 变 null）。
- **`Referral` 表里没有个人可识别数据**：只有内部 cuid、邀请码、时间戳。`user` 行一删，那些 cuid
  就是无意义标识符，**它天然已经去标识化**，不需要任何处理——所以整表一行不动，重算 lv2/lv3 的
  raw SQL 整段删除（不删边就不用补路径，逻辑反而更简单）。
- **与本仓既有口径对齐**：账本类（paymentOrder / subscriptionContract / tokenUsage / clientEvent /
  auditLog / moderationLog）一律去标识保留，只有个人内容（reportHtml / profile / userAgent）才删。
  原实现对 referral 用「全删」与这套规矩不一致。
- **唯一处理的是 `ReferralAttribution.clientIp` / `userAgent`**：网络与设备标识符，属个人数据，
  隐私政策承诺「期满后删除或匿名化」。置 null 而**不删行**——邀请码、outcome、时间、双方 id 全留，
  归因历史完整。业务零损失：这两个字段只服务风控视图的「同 IP 批量注册」，那是实时判断，
  30 天前的 IP 对风控已无价值。`InviteActivationOutbox` 同样保留（无个人数据）。
- 函数随语义改名 `removeUserReferralData` → `scrubUserReferralPii`。
- 两条注销用例方向反转（原来断言「边必须删除」）：现在断言关系链与三级路径一行不动、归因行保留、
  只有 IP/UA 为 null。实测双向变异均红：scrub 变空操作 → 报「clientIp 必须抹掉」；退回删边 → 报
  关系链断裂。

### 2026-08-19 · 生产发布增加 schema 保守旁路 · 影响面：生产部署脚本、数据库安全门

- 线上只读核对发现 `generation_job.priority` 为历史额外列（`0=209`、`9=6`），当前生产归档与代码均不读取它；本次不删除、不接受数据损失。
- `scripts/deploy-prod.sh` 增加显式 `SKIP_DB_PUSH=1`，仅供确认本次无数据库变更的代码热修复保留线上额外 schema，常规 schema 变更仍必须走 Prisma 预检。
- 生产后端已发布 `1d4469d` 并通过公网 health/监控 smoke；原生小程序 `0.2.45` 已按生产 API 与构建身份校验后上传微信开发版，包体 2,346,872 B。

### 2026-08-19 · 修复邀请归因的客户端伪造、代理 IP、失败不可恢复、注销误删后代链与支付补记易失问题 · 影响面：邀请捕获/登录契约、小程序分享来源、账号注销、支付激活 outbox、Prisma schema 与回归测试

- 新增公开 `POST /auth/referral-capture`：按服务端时钟签发 HMAC 捕获凭证，登录只信 token 内的 `capturedAt/source`，旧 `inviteCodeAt` 即使伪造未来时间也不能建边；验签在生产密钥暂缺时 fail-closed 为不可归因而不阻断登录。归因 IP 改读 Fastify 的可信代理解析结果，不再直接取可伪造的 XFF 首段。
- `LoginResult.referralOutcome` 明确可恢复结果；小程序对 `no_timestamp|config_unavailable` 保留邀请码，上次签名请求已失败时在下一次登录前自动重签；服务端仅允许“首次注册已有同一码失败留痕”的账号重试，普通存量账号仍禁止追认。好友/朋友圈/海报分别写 `share_friend/share_timeline/poster_qr`，不再全部硬记好友分享。
- 注销账号在独占与多人租户分支都调用同一清理函数：只删除本人边和直接指向本人的失效边，保留仍有效的后代直邀关系并重算 lv2/lv3；涉及本人的归因留痕与邀请激活 outbox 同步删除。
- 新增 `InviteActivationOutbox`：支付权益事务内持久化补记意图，提交后异步处理，`pay-reconcile-sweep` 定时续扫并退避；进程在支付响应后退出也不会永久漏掉 `ActivationEvent(source='invite')`，重复通知与并发仍幂等。
- 回归新增服务端签名/未来时间/XFF/失败恢复/来源区分/两条注销分支/链路重算/outbox 重启恢复，以及小程序捕获 token 与来源断言；目标测试、构建和全量校验见本次交付记录。

### 2026-08-18 · 快出片声音训练模型切换为 2.0 · 影响面：军师 BFF → AIStar 声音训练、直传与旧 multipart 兼容链路

- 声音相关 clone 请求统一向 AIStar 传 `model: "2.0"`；照片分身不创建声音，因此不传该字段。
- 修复成片详情页用旧 `videoUrl` 拦截保存：现在始终调用军师同源下载接口，由 BFF 刷新上游短签名后再返回视频流。
- 同步更新快出片技术方案，并补回归断言覆盖模型字段与下载前置条件。

### 2026-08-18 · 微信桌面端自动分栏与大窗口响应式适配 · 影响面：原生小程序五个主 Tab、桌面微信、iPad

- 按微信官方能力在原生 `app.json` 开启 `resizable:true` 与 `frameset:true`：Windows 微信 3.3+ 可把首栏与后续页面自动左右展开，PC 窗口支持拉伸/最大化，iPad 支持旋转；不支持分栏的客户端继续单栏运行。
- 五个主 Tab 统一接入官方推荐的 `Page.onResize`，实时重算当前栏宽高、`compact / medium / expanded` 布局档位与胶囊安全区；没有使用官方不推荐的全局 `wx.onWindowResize`。分栏中的每一栏按自己的真实宽度判断，不会把半屏误当整块桌面。
- 大窗口不再把手机版等比例拉宽：正文限制舒适行长，问策页头/消息/输入浮岛同轴，军师列表在超宽栏展开双列，战局核心判断和三势放大，今日提高任务与作品密度，图籍目录展开三列，底栏与半屏 sheet 居中收窄。手机端断点以下的结构、底栏安全区、键盘与 overlay 行为保持不变。
- 新增构建回归，锁定官方配置、五个主 Tab 的 `onResize` 接入、窗口变量和宽屏样式，防止后续只保留视觉 CSS 却丢掉运行时尺寸同步。

### 2026-08-18 · 微信开发版切回生产接口 · 影响面：微信后台开发版、内部真机验收环境

- 尾号 9999 用户截图经生产/预发双库审计确认：生产账号套餐、余额、288 条消息、209 条记忆与 76 份资料均完整；异常来自设备打开了指向 `https://wxapi.aibuzz.cn/api_preprod` 的开发版 `0.2.46`，并在预发库新建同手机号空账号，不是生产数据丢失。
- 已用正式发布闸门先 dry-run、再上传开发版 `0.2.47`：构建身份 `native-weapp / server / https://wxapi.aibuzz.cn/api / e9c5edd`，AppID `wx810ebe6dfef8e75f`，DevTools 上传成功，包体 2,413,152 B。
- 本次仅替换微信后台开发版，尚未转体验版、提交审核或正式发布；包含同一失效 token 并发 401 只执行一次退出/跳转的客户端修复。

### 2026-08-18 · 修掉功能开关 payload 的整块覆盖写（运营改一个数值会静默抹掉同 flag 的其他配置）· 影响面：`server/src/services/featureFlag.ts`、`server/src/routes/admin.ts`（number / arms 两个分支）、`server/test/featureFlagPayload.test.ts`（新）、`services/referral.ts` 与 `routes/adminReferral.ts` 的注释订正

**问题**：`PATCH /admin/flags/:id` 的 number 分支写 `setFeatureFlagPayload(id, { [payloadKey]: v })`，而那个函数是 `prisma.featureFlag.upsert({ update: { payload } })`——**整块替换 payload 列**，不是合并。A/B 权重分支（`{ arms }`）同形。于是同一个 flag 的 payload 上只要有第二个键，运营在「功能开关」页改任一数值就会把其余键静默清空。最贴近的一处是 `services/referral.ts` 在 `referral` payload 上预留的五个奖励键（`rewardInviter` / `rewardInvitee` / `rewardOnPaid` / `dailyCap` / `ladder`）：今天全是 null，所以线上看不出任何异常——**等奖励机制真上线，第一次改归因窗口就是一次查不出来的配置丢失**。这类 bug 的代价全在未来，所以趁没人踩先修。

**修法**：新增 `mergeFeatureFlagPayload(key, patch)`，只覆盖 patch 带的顶层键。实现是**一条 `jsonb ||` 的 upsert**而不是「先读后写」——两个运营同时保存不同键也不会互相覆盖（先读后写在这里会丢更新）；旧值不是 JSON 对象（历史脏数据写过标量/数组）时按空对象起算，避免 `||` 退化成数组拼接；`updatedAt` 显式写 `now() AT TIME ZONE 'UTC'`，raw SQL 绕过了 Prisma 的 `@updatedAt`，不这么写会按会话时区落库、跟其他行差一个时区。`admin.ts` 的 number 与 arms 两个分支改走它。

**`setFeatureFlagPayload` 刻意保留整块覆盖语义**，没有「顺手统一」：`artifactPricing.updateArtifactPrices` 靠「不写某个键 = 删掉它 = 回退默认」来清掉一个已配的规格价（`delete entry[variant]`），`creative/config.ts`、`video/pricing.ts`、`video/storagePlan.ts` 同样是自己先读全量再整块落库。把它改成合并，运营就再也删不掉一个配错的价。两种语义各自的适用场景写进了函数注释，并**都在测试里钉住**——任一边被统一掉就红。

**测试**：新增 `server/test/featureFlagPayload.test.ts`（8 例）：合并保键 / 写完立刻读到（payload 缓存已清）/ 行不存在时新建且 enabled 取库默认 / 脏数据旧值不抛 / 并发写不同键两边都留住 / `setFeatureFlagPayload` 仍整块覆盖 / 路由 number 与 arms 两个分支不再抹掉同 payload 其他键。已验证反向红：把两处调用换回 `setFeatureFlagPayload`，那两条路由用例即失败。

**`referral-window` / `referral-risk` 继续各占一个 flag id**：当初拆开就是为了躲这条 bug，但修完也不合回去——一个 flag 一个数，运营后台各自一行、审计各自一条，语义本就更清楚。相关注释已订正为「当初为躲整块覆盖写而拆开，该行为已修掉」，不再把它描述成现行行为。

### 2026-08-18 · 运营后台「邀请增长」三视图（本体 Schema / 邀请关系树 / IP 风控二部图）· 影响面：`admin/src/views/referral.tsx`（新）、`admin/src/nav.ts`、`admin/src/api.ts`、`admin/src/styles/admin.css`、`server/src/routes/adminReferral.ts`（新）、`routes/admin.ts` 开关目录、`app.ts` 注册、契约新增、AGENTS §9.0/§9.1/§13

**为什么要做**：`Referral` 的物化路径 `lv1/lv2/lv3` 从第一天就写全，理由就是「运营侧的邀请关系树要看完整链路」——但在此之前运营侧**一个视图都没有**，那三列冗余字段谁也用不上；`ReferralAttribution.clientIp/userAgent` 同理，采了却没人看。这次把三个投影落到后台，那些列才第一次兑现价值。

**视图选型（这是本次主要的判断，不是审美偏好）**：

- **① 本体 Schema 用 UML 类图，刻意不用力导向图**。这一屏回答「模型长什么样」，读者要看的是字段与基数；力导向图实例一多就是毛球，且每次刷新布局都不一样，没有稳定的阅读逻辑。类框与连线写死几何（说明的是模型，不随数据变），**唯一动态的是行数**——一张说明图旁边不给真实行数，读者无法判断「这些表到底有没有在跑」。另外把归因结果分布也放在这屏：`unknown_code` / `expired` / `already_bound` 这些**失败留痕**本来就是这张表存在的理由（推荐人问「我的客户为什么没归到我」时的唯一凭据），不给出来等于白采。
- **② 邀请关系树用从左到右的层级树**。邀请关系天然有方向（谁邀谁）和层级（L1→L2→L3），树布局可预测、可折叠、可下钻。布局选的是**「每个可见节点占一行 + 直角折线」**而不是父节点居中的 tidy tree：后者展开一个节点会整屏重排、上下文跳掉，前者只在下面插入行；而且一行一个节点**天然不会重叠**（同一行不可能有两个节点），这一点是量出来的——全展开后逐个 `getBBox()` 比过，文本两两不相交、也不压节点。编码：半径=直邀人数（sqrt 压缩，免得大 V 把小节点压成看不见的点），底色=开通状态，**红环=风控标记且与底色正交**（一个已付费用户同样可能被标记，压成同一维会丢信息）。
- **③ 风控用 IP ↔ 新号二部图**。正常用户分散在各自 IP、一个 IP 一两个人；刷号聚集成一个 IP 连一串新号的扇形——扇形宽窄一眼可比，散点或表格都做不到。
- **④ 转化漏斗本期不做，只留位**。原因不是没时间：曝光/落地两段要读 `ClientEvent`，而它至今**只写不查、没有聚合读端点**；开通来源那一段本来就在「处方漏斗」页（按 `ActivationEvent.source` 分组）。在这里再造一个漏斗必然与那页口径打架，所以第四个 tab 只放说明并指向那一页，同时写明 `invite` 桶与 `prescription/catalog/market` 三桶**重叠不可相加**。

**零图表依赖怎么守**：`admin` 的 dependencies 只有 react/react-dom，三张图全手写 SVG。约束是**颜色一律在 `admin.css` 的 `.rf-*` 组件类里用 token 定义，`.tsx` 里只算几何**（x/y/r/width）——`lint:ui` 会阻断 `:root` 外的 hex，而且这样三张图的配色只有一处可改。踩到并修掉的两个具体坑：① 最后一列右侧没留够标签宽度时，**L3 的元信息会被 viewBox 直接裁掉**（现在由 `T_TAIL` 兜住，并用 `getBBox()` 断言无越界）；② 树节点原来第三行放「下级超出三级视野」，行距只有 38px，实测与下一行标签相撞，已压进元信息同一行。宽图统一裹在 `.rf-scroll` 里自己横滚，实测四个 tab 在 375px 宽下 `documentElement.scrollWidth === clientWidth`（页面主体不横滚）。

**端点为什么单独成文件**：`routes/adminReferral.ts` 自挂**同一把** `requireAdmin`（口径与 `admin.ts` 一字不差，没有新发明）。理由是 `admin.ts` 已 2900+ 行，而三个投影各自要做一次成形；前端刚把 2841 行的 App.tsx 拆成 `views/`，没道理在服务端把同一笔债重开一次。

**取数形状（避免 N+1 是硬要求）**：树接口用**物化路径一条 `OR`（`lv1/lv2/lv3` 各有索引）一次取全三级子树**，配合一次 `groupBy(lv1)`（给出任意深度都准的直邀数——第三级节点的下级不在本次结果里，但它的直邀数在这张表里，所以树末端**不会谎报成 0**，而是显式标「下级超出三级视野」）+ 一次 `findMany` 补名字/套餐，全程 4 条查询、没有逐层展开的回头请求。风控接口把聚集判定**整体下推到 SQL**：一条 `GROUP BY clientIp HAVING COUNT(DISTINCT newUserId) >= 阈值` 直接出组（同一条里带出 `group_total`），名单用 `DISTINCT ON (clientIp,newUserId)` 取每人最早那条、再 `ROW_NUMBER() OVER (PARTITION BY clientIp)` 按组限量。~~原先是「`groupBy(clientIp)` 拿候选 → 只对候选拉明细、在内存里按 `newUserId` 去重」~~——那个写法配着全局 `take: 5000` 会让某个 IP 的重复旧留痕把另一个真实聚集组**整组挤没**，页面显示「没有聚集」（第三轮复核判为阻断：风控视图唯一的价值就是看见聚集）。**行级上限已彻底删除**，截断只发生在组数上且如实透出 `groupTotal`。

**阈值归运营，不写死**：聚集阈值是功能开关 `referral-risk` 的 `payload.ipMin`（默认 5，区间 2~200，单位「个新号/IP」），区间与默认值由 `routes/adminReferral.ts` 导出、`FEATURE_FLAG_CATALOG` 引用，「开关页能改的范围」与「视图判定用的范围」是同一份。**刻意另立一个 flag id 而不是复用 `referral` 的 payload**：`PATCH /admin/flags/:id` 的 number 分支当时是 `setFeatureFlagPayload(id, { [payloadKey]: v })`——**整块 payload 覆盖写**，两个数值挤同一个 flag，运营改完归因窗口就会把阈值抹掉（**该覆盖写已于同日修掉，见本文顶部条目**；两个 flag id 的安排保留不变）。读阈值走 `{ fresh: true }` 绕过 60s 缓存（运营改完当场要能验证，否则会以为改动没生效）。

**读失败不许伪装成空**：三个端点里没有任何兜底 catch，配置或查询失败一律 5xx 交给 `useResource`/`ViewState` 渲染成「加载失败 + 重试」。空态则给**显式零计数**——风控还回 `scannedIps`，让「近 30 天扫过 214 个 IP、没有一个达标」与「一条数据都没有」在界面上是两句不同的话（前者是正常形态，后者才要去查链路）。

**口径同源**：「已开通付费」复用 `planGate` 的判定（有 `planId` 且 `isExpired(planExpiresAt, now())` 为假，时钟走 `clock.now()` 而非 `new Date()`），与「我的邀请」的 `activatedCount`、与套餐页是同一个答案，套餐到期会如实回落成「仅注册」；树上的风控标记与二部图用**同一批超阈值 IP 组**，两屏不会各说一套。**公理 5「风控预警不阻断」**：这一页没有任何封禁/拉黑/停发奖动作，端点也只有 GET（用例直接钉住 POST/PATCH/DELETE 一律 404）。

**验证**：`admin` 的 `npm run lint:ui` 与 `npx tsc -b` 全绿；server `npx tsc --noEmit` 零错误、`npm test` **1877/1877 全绿**（含本次新增的 14 例）；新增 `server/test/adminReferralViews.test.ts` 14 例（无凭证 401 / 已登录非管理员 403、物化路径 A→B→C→D 分层为 depth 1/2/3 且第三级不再展开、节点大小=直邀数、状态着色含到期回落、租户可筛、只回超阈值组且改运营配置就改结果、按去重新号数算聚集、树与二部图同源、风控端点无写方法、空作用域 200 + 显式零计数、查询打断回 5xx 不伪装成空）。三张图另用桩数据在真实构建里逐个量过（`getBBox()` 断言不裁切/不重叠、375px 下页面不横滚）。**一条环境坑记下来**：开发机若 shell 里导出了 `TEST_DEFAULT_PLAN_NAME`（本机是「入门版」），新注册用户会自动开通套餐，断言「仅注册」的用例必须显式把 `planId` 清掉，否则在有 / 没有该变量的两台机器上一红一绿。

### 2026-08-18 · 邀请漏斗四段接上写入方（`ActivationEvent.source='invite'` 终于有人写了）· 影响面：契约 `ClientEventName`、`routes/wence.ts` 埋点白名单、`services/activation.ts`、`services/wechatPay.ts` 支付收口、原生小程序 share/invite、admin 开通来源读数口径、AGENTS §7.2/§7.6/§8.1/§13

**为什么要做**：08-18 那一批把 `invite` 加进了 `ACTIVATION_SOURCES`，也写下了「漏斗四段」的方案，但**四段一段都没接**：`share_expose` / `invite_landing` 两个事件不存在，`ActivationEvent.source='invite'` 有枚举值却**没有任何写入方**。结果是「分享 → 落地 → 注册 → 首开通」这条链在库里断成两截，运营问「邀请到底带来了多少开通」时算不出来——不是数字不好看，是根本没有数字。

**这次的四段口径（三段落库、一段复用既有账本）**：

- ① `share_expose`（新事件名）：用户点开「转发给朋友」/「分享到朋友圈」时报。落点刻意在 `services/share.js` 的 `withShare` **wrapper** 里，不在两个 mixin 里——那 4 个成果型分享页（速诊 / 命盘 / 天时日历 / 成片）是**整体覆盖** mixin 的，埋在 mixin 里它们一条都不报，而它们恰好是最活跃的几页（这正是上一轮 `imageUrl` 兜底踩过的同一个坑的另一面）；埋在 wrapper 里则 54 页统一一条、且不可能双报。props 只有 `channel`（`friend`/`timeline`）与 `poster`（当日素材序号），**不带页面路径 / 页面内容 / 邀请码**：带上页面就等于把「谁在账本页点了转发」写进埋点库，与「分享内容与页面解耦」自相矛盾。
- ② `invite_landing`（新事件名）：`captureInvite` 捕获成功即报，props 只有 `channel`（`query`=分享卡 / `scene`=小程序码）。**每次捕获都报**，含 `onShow` 那次重复进入——同一个人被同一张卡拉回来几次本身就是漏斗要看的数据，端上不偷偷合并。这条几乎全是**游客**上报（点开卡的人此刻还没有账号），正是漏斗分母的来源，`POST /events` 鉴权可选恰好为它而设。
- ③ 注册段**不占事件名**：从 `ReferralAttribution` 算（每次带码进线一行，**八种** outcome 全留痕：bound / self / cycle / unknown_code / expired / already_bound / config_unavailable / no_timestamp——按文档只聚合六种会漏掉后两类「判不了所以没建关系」的进线）。再补一份客户端埋点只会造出「端上报了、库里没有」的对不上账，服务端账本比端上准。
- ④ 首开通段：新增 `services/activation.ts` 的 `recordInviteActivation`，在**付费入账成功后**判该用户有无推荐人（查 `Referral`），有则落一条 `source='invite'`。

**④ 为什么挂 `markPaidAndApply` 而不是 `applyPlanPurchase`**（这是本次唯一需要判断的挂点问题）：`applyPlanPurchase` 还被三条**非付费**路径共用——注册测试期自动开通（`routes/auth.ts`，`source='test_default_grant'`）、演示购买（`routes/plans.ts`）、运营手工开通（`routes/admin.ts`）。挂那里有两个方向都错：正向会把免费白发算成邀请开通，**开着注册自动开通时被邀人「注册当场即首开通」，「注册 → 首开通」这一段永远 100%**，漏斗直接失去意义；反向那条路径跑在建号事务内，而关系绑定是建号提交**之后**才另开小事务做的，那一刻 `Referral` 还不存在、查推荐人必然为空，连该记的也记不到。`markPaidAndApply` 是真金入账的唯一收口（plan 与 sku 两条分支都在它里面，已有 `outTradeNo` advisory lock + `appliedAt` 幂等锚点），所以 invite 判定就贴着既有的 `recordActivation` 走。

**`source` 冲突怎么判的（写错会让运营后台处方位开通数凭空变少）**：`prescription/catalog/market` 回答的是「从哪个位子成交的」，值来自下单请求、随 `PaymentOrder.attrSource` 存档；`invite` 回答「这个人是被谁带来的」——**两个维度，不是一组互斥枚举**（被邀请来的人照样可能从处方位下单）。所以选择**再落一行**、绝不覆盖。代价必须明说：按 source 分组的各桶从此**重叠、不可相加**，这条口径就地写在读数侧 `admin/src/views/revenue.tsx`，那格也标成「邀请（重叠口径）」，免得有人把几个数字加起来当总开通数。推荐人 id 刻意**不冗余进 `refId`**——`Referral` 是不可变更账本（userId 主键 = 单推荐人），按 userId join 一步就得，冗余一份只会漂移。

**顺手堵了一个能被端上刷的口子**：`parseAttribution` 原本照 `ACTIVATION_SOURCES` 全量放行，也就是说任何客户端在下单请求里写 `source:'invite'` 就能凭空给邀请漏斗刷开通数（而且会被下面的「一人一条」去重当成真的、把真实那条挤掉）。现在前端可声明的来源收窄为三项，`invite` 一律回落 `catalog`——**它是服务端按账本判定的事实，端上说了不算**。

**幂等与「绝不阻断」的实现方式**：invite 行**按人去重**（一人最多一条 = 首次付费开通，因为漏斗问的是人数不是订单数：续费、加购、买第二个 SKU 都不该再进分子），靠 `activation:invite:{userId}` 事务级 advisory lock 串行化 check-then-insert（`ActivationEvent` 上没有唯一约束，不上锁的话同一用户两笔订单并发到账会双写）。整段跑在支付事务**提交之后**、自带小事务、内部吞掉全部异常（永不 reject，只记 warn）。**塞进支付事务里是错的**：Postgres 事务内任一语句失败即整体 aborted，`.catch(() => {})` 也救不回来（`services/referral.ts` 的 P2002 分支已经踩过一次），一次 DB 抖动就能回滚一笔已经算成功的入账——漏一条统计远好过让一笔真钱卡在未入账。选择 `await` 而不是像到账订阅消息那样 fire-and-forget，是因为它只有~~两条本地查询且永不抛，await 既不增加失败面又免得进程被回收时丢统计~~——**这个判断在第四轮复核里被否掉了**：它实际是 BEGIN + advisory lock + 查 Referral + 查重 + insert + COMMIT，连接池拥塞或锁等待时会把支付回调卡到微信超时重投（丢一条统计远好过让一笔真钱卡着重投）。**已改为不 await**：生产路径 fire-and-forget，另留 `pendingInviteActivations()` 把「响应确实没等补记」钉成断言，并加一层 catch 兜住 unhandledRejection（不 await 的 promise 一旦 reject，Node 会终止进程 = 把支付回调进程赔进去）。「进程回收时丢统计」这个代价现在由重投兜：`already_applied` 分支也会派发一次补记。

**端上两条埋点如何做到不拖累分享与启动**：都走既有的 `api.track`（裸 `wx.request` + 空回调，失败完全静默，**刻意不走 `request()`**——那条路上「带 token 的 401」会触发全局 `onAuthLost`，一条统计请求把正在打字的用户踢出对话）。`onShareAppMessage` / `onShareTimeline` 的返回值是微信**同步**取走的，所以埋点不 await、整段 try 住，**连 `require('./api')` 都在 try 里**（share.js 被 54 页在模块顶层引入，加载链断了不能连带把分享弄哑）。`invite.js` 里是**函数体内懒 require**：`services/api.js` 顶层就 `require('./invite')`（登录统一带邀请码），顶部引用直接成环——CJS 环不报错，但先加载的一侧拿到**半初始化**的 exports，症状是静默变哑，属最难查的一类。

**验证**：server `npm test` **1877/1877 全绿**（`test/referral.test.ts` 新增 5 例：有推荐人开通落 invite 且位子归因一条不少 / 无推荐人不落 invite / 重复回调+第二笔订单+并发两笔都只留一条 / `applyPlanPurchase` 三条非付费路径不落 invite（这条钉住挂点选择）/ 端上伪造 `source:'invite'` 回落 catalog）；`app/scripts/weapp-share.test.mjs` 从 19 例增到 **25 例**（两通道各报一条且返回值一字不变、自定义分享页也上报且不双报、`track` 抛与 `require` 抛两种极端下回调都不抛错且 title/path/imageUrl 全对、落地埋点重复进入照报且脏码不报、埋点炸了 `captureInvite` 照常返回码并写 storage、**事件名必须同时在契约与服务端白名单里**）；`native-weapp.test.mjs` 90/90、两端 `tsc --noEmit` 零错误、原生构建通过。

**残留（已记 §13）**：四段埋点齐了，但**漏斗还没有取数口**——`ClientEvent` 至今只写不查、没有任何读端点，前两段目前只能直接查库；要在后台看漏斗得先补一个按 `name + createdAt` 的聚合查询（`ClientEvent` 只有 `@@index([name, createdAt])`/`@@index([userId])`，想按 props 里的 `channel` 下钻要么加索引要么先物化）。`ClientEvent` 也仍无留存策略，而这两条事件放量后会是最大的写入源（游客照发、每次 onShow 重复进入都报），应与清理/分区任务一并规划。

### 2026-08-18 · 全站可转发 + 邀请关系链（只记关系不发奖）· 影响面：原生小程序全部页面、server 注册链路、Prisma 新增两表、契约、AGENTS §5/§7/§10

**为什么以前不能转发**：不是被谁禁掉的，是微信规则——页面不实现 `onShareAppMessage`，右上角 ··· 里的「转发给朋友」就置灰。改动前 54 个原生页面只有 4 个实现了（天时日历 / 命盘 / 速诊 / 快拍成片），5 个主 Tab 一个都没有，所以用户在主界面看到的转发永远点不动；`onShareTimeline` 全站为零，「分享到朋友圈」菜单项根本不出现。另外 `app/src/**/index.config.ts` 里那三处 `enableShareAppMessage: true` 是 **Taro 的注册开关、对原生产物无效**，看到它以为已经开了是个真实误判点。而且原来那 4 处返回的是裸 path、`app.js` 的 `onLaunch()` 连 `options` 都没接，所以即便转发出去也记不下谁带来了谁。

**这次的产品口径（用户拍板，见 `docs/[OPUS5]WEAPP_SHARE_REFERRAL_PLAN_2026-08-18.md` v2 §7）**：① 全站可分享，但分享内容与页面**解耦**——固定内置海报素材（图 + 文案）按日轮动，落地页统一；② 关系链**数据存满三级**，激励与呈现口径**只看一级**；③ **奖励机制后定**，本期只记关系 + 预留运营配置栏位；④ 文案切**真实经营痛点**，不用「宜攻宜守」这类盘面黑话（对真实经商的人没有代入感）。

**前端**：新增 `weapp-native/services/share.js`（`withShare` 用 `Object.assign` 而非 `Behavior`——页面级 behaviors 的生命周期合并语义随基础库版本漂移，而分享回调漏挂是**静默失效**：按钮变灰但不报错，review 看不出来）与 `services/invite.js`（捕获 + 形状校验 + 末次触点覆盖）。54 页全挂，三种 require 深度逐个核对（写错是运行时才炸）。落地页定为 `/pages/sessions/index`，**刻意不用速诊页**：它 `onLoad` 就 `setData({ showLogin: true })`，陌生访客点开分享卡第一屏会是登录弹层，既伤转化也踩 2026-08-05 整改口径。朋友圈按 9 页白名单开（其余只开转发），因为 `onShareTimeline` 的落地页被微信强制为当前页、只能带 query 改不了 path，私密页开朋友圈就是把陌生人丢在账本或登录门上。素材按**本地自然日**确定性轮动（禁随机；不用 `Date.now()/86400000`，那个按 UTC 切日会在东八区早上 8 点换素材）。原有 4 个成果型分享页保留自己的实现，只把 path 包上 `pathWithCode()`。

**后端**：新增 `Referral`（`userId` 主键 = 单推荐人公理）+ `ReferralAttribution`（**五种 outcome 全留痕**：`bound|self|unknown_code|expired|already_bound`，带 IP/UA 作风控原料）。判环**沿 `referrerId` 递归上溯**而不是只比物化的三级——A→B→C→D 链上 A 拿 D 的码时，只比 lv1/lv2/lv3 会漏判并建出环（测试里专门造了这条深链）。归因窗口读运营配置（`FeatureFlag.referral.window`，缺省 30 天，越界/脏值回落默认），奖励类栏位（`rewardInviter`/`rewardInvitee`/`rewardOnPaid`/`dailyCap`/`ladder`）**只占位不生效**，代码里不留任何业务数值。`ActivationEvent.source` 加 `invite`（服务 D-1 漏斗，与发奖无关）。`/me.referral` 读失败回 `null` 而不是零值对象，前端据此显示「—」，与「真的还没邀到人」区分开。

**两个必须记下的技术取舍**：① **绑定放在建号事务之外**——方案原本写「与建号同事务但绑定失败不回滚注册」，这两件事在 Postgres 下**互斥**：事务里任何一条语句失败就把整个事务置为 aborted，`try/catch` 只抓到 JS 异常、租户与用户仍会一起回滚。所以关系绑定放在注册成功之后单独跑，失败只落一行日志（账号一定建成，关系可按 attribution 留痕人工补绑），**别为了「原子」把它挪回事务里**。② **已注册用户登录不追认推荐人**（存量用户互相填码是最容易被薅的口子），只有 `isNew === true` 才绑。

**顺带修了 3 处过期断言**（`app/scripts/native-weapp.test.mjs`，都是本次改动的必然结果、不是实现 bug）：全站页面包进 `Page(withShare({...}))` 后收尾由 `});` 变 `}));`（credits 页文件尾断言）、`onLaunch()` 变 `onLaunch(options)` 且体内多了注释（字体断言的形参与窗口）、成片页 path 经 `pathWithCode()` 包装（成片转发落地页断言）。三条断言的**意图都没变**，只更新匹配式并写清原因。

**验证**：server `npm test` **1851/1851 全绿**（含新增 `test/referral.test.ts` 12 例：五种 outcome、深环、窗口配置回落、物化路径平移、脏码不打断登录、老用户不追认、`/me` 读数），app 侧 `scripts/*.test.mjs` 201 例 + `src/**` 97 例全绿（含新增 `weapp-share.test.mjs` 11 例，最值钱的一条是**从 `app.json` 遍历**断言 54 页零漏挂，新增页面忘挂会红），原生构建通过。**已知**：`app` 的 `tsc` 有 1 个既有错误（`src/services/wechatSubscribe.ts` 缺 `clip` 场景），来自主仓一处未提交 WIP，与本次无关、未动。

**codex-cli 结对复核（同日，两侧各一轮）判定「不能合」，据此又改了这些**——记下来是因为其中几条正是「看起来对、真机才炸」的类型：

- **素材图留空 = 隐私事故**：原实现「图为空就不下发 imageUrl、让微信截图兜底」，而微信截的是**当前页**——从账本 / 档案 / 订单页转发，缩略图直接把个人经营数据带出去。现固定用两张品牌底图（`app/src/assets/share/`，2.6KB/2.2KB，随 `src/assets` 拷进产物），并加了「必须带 `/assets/share/` 图且文件真实存在」的行为级断言。
- **朋友圈白名单从 9 页收到 3 页**：自审先发现 5 页（速诊 / 作品廊 / 生态市场 / 图籍及详情）`onLoad` 就对游客弹登录，与「转发落地页刻意不用速诊」自相矛盾；codex 又指出成片页与资料详情依赖 `workId`/`id`，朋友圈只能带 query、回不去。最终只留问策 / 命盘 / 天时日历，并把「白名单必须游客友好」钉成守卫。
- **速诊自己的分享落回了会弹登录的页面**：它保留成果型标题，但 `path` 改成统一公开页；`calendar`/`mingpan` 落自己的页（`onShow` 不弹登录）、成片落快拍入口，四页的落地目标现在逐个钉死在测试里。
- **断网假登录会清掉邀请码**：`login-sheet` 在 `NETWORK_ERROR` 时造 `local-<手机号>` 的本地假登录，原来照样触发清码，网络恢复后真注册已经没码了——分享来的新用户恰恰最容易在弱网下注册。现在只有真实 token 才清。
- **素材轮动不是严格逐日**：`年*372+月*31+日` 在 2/29→3/1 只差 3，对 4 套素材取模会撞成同一套。改用本地年月日构造 UTC 零点算天数，严格 +1 且不受时区影响。
- **无环检查是 fail-open 的**（注释写着「到顶保守拒绝」，代码却 `return false` 放行）：跑满 hop 上限现在一律**拒绝**；上限从 10000 降到 64（这段递归跑在注册路径上，每跳一次一条查询，真有环时上万次查询会把注册拖成超时）。成环也从复用 `self` 改为独立的 `cycle` outcome——运营看到 `self` 会以为用户在拿自己的码，排查方向完全不同。
- **脏归因参数会把登录打成 400**：`inviteCodeAt: "abc"` / 负数 / `inviteCode: 123` 原本直接被 zod 拒掉。改为 `.catch(undefined)` 兜住任何脏值；同时**带了码但形状非法现在也留痕**（`unknown_code`），否则用户说「我填了码怎么没算给他」时运营手上没凭据。
- **建边与留痕未同事务**：两次独立写会出现「有关系、没归因行」。现在收进一个**不含建号**的小事务；并发主键冲突（P2002）翻译成 `already_bound` 如实留痕，而不是抛给上层记日志。
- **`ReferralAttribution` 缺 `tenantId`**（与 schema 顶部「所有业务表均含 tenantId」冲突，这批含 IP/UA 的记录无法按租户限定）→ 已补字段与索引。
- **过期与已开通判定改用 `services/clock.ts` 的 `now()`**，与 `planGate`/`getPlanStatus` 同一把时钟，沙箱 `x-test-now` 快进时口径才一致。邀请码字母表改为直接引用生成侧的 `INVITE_ALPHABET`，避免两处各改一份、造出「合法但永远归不了因」的码。
- **配置读失败不再静默**：仍回落默认值（把归因可用性绑死在配置读取上代价更大），但必须打一行 warn——否则「运营改了没生效」与「压根没读到」在线上长得一模一样。

**第二轮复核又抓出一处假闭环（同日修）**：mixin 自己返回了固定图，但那 4 个成果型分享页
（速诊 / 命盘 / 天时日历 / 成片）的 `onShareAppMessage` 是**整体覆盖** mixin 的，它们没写 `imageUrl`
——于是这几页转发时微信照旧截当前页，命盘、成片这类页面等于把个人内容贴进聊天窗。
而第一轮新增的行为级断言只执行了 mixin，没执行页面自己的回调，所以「全绿」是假的。
修法**不是逐页补图**（那样以后新增自定义分享页还会再漏），而是在 `withShare` 里统一兜：
页面回调返回的对象缺 `imageUrl` 就补品牌底图，自带图则不覆盖，回调返回空也不抛。
对应加了两条断言（兜底生效 + 4 页确实经 `withShare` 包装），并实测「把兜底那行删掉就会红」。

**第三轮复核（针对前两个提交 + d3f2ca5）又出 7 条阻断，其中三条是修复自己引入的**——记全是因为这批最能说明「改对一半更危险」：

- **fail-closed 反而误伤合法用户**：上一轮把无环检查改成「跑满上限即拒绝」，但链长**恰好等于**上限时，游标其实已经走到链顶（干净），代码却照样 `return true`，把第 65 代正常用户记成成环、还留一条假 cycle 告警。改为循环后判 `cursor !== null`。
- **`.catch(undefined)` 成了绕过归因窗口的后门**：为了「脏参数不打断登录」给 zod 加了 catch，结果把两种情况混成「没传」——`inviteCode: 123` 连 `unknown_code` 都不留痕；更糟的是合法码配 `inviteCodeAt: "abc"` 时时间戳被抹掉，随后走进「没时间戳按不过期」的分支，**建出一条不可变更的永久关系**。现在 zod 用 `z.unknown()` 原样收下，由 `attributionOf` 区分三态；缺/脏时间戳落新 outcome `no_timestamp` 并**拒绝建边**（运营人工补绑 `source='manual'` 不受限）。
- **P2002 之后在同一事务里 trace 是写不进去的**：Postgres 唯一约束一失败，整个事务即进入失败态，后续 attribution insert 同样失败并被整体回滚——留痕反而丢了。而上一轮的并发用例传的是裸 `prisma` 不是生产用的 `tx`，所以「通过」是假的。现在 P2002 抛 `ReferralAlreadyBound`，由调用方在**事务外**补留痕；用例改成用 `prisma.$transaction` 跑并接受两种合法时序。
- **配置读失败回落默认值会造成不可逆错误**（这条我上一轮判断错了，采纳 codex 的意见）：配置是 7 天、故障时按 30 天算，就会建出一条本不该存在的**永久**关系，事后告警也改不回来。现在读取失败抛 `ReferralConfigUnavailable`，落 `config_unavailable` 并跳过本次绑定——注册照常成功，「这次不绑」是可恢复的（用户再点一次分享，或运营按留痕补绑）。
- **归因窗口其实没有运营入口**：文档写着「归运营后台」，但 `referral` 不在 `FEATURE_FLAG_CATALOG` 里，`PATCH /admin/flags/referral` 返回 `FLAG_NOT_FOUND`，只能直接改库。已登记为「邀请归因窗口」数值项（1~365 天，默认 30）。
- **注销与测试清理漏了两张新表**：被邀人注销后，带 IP·UA 的归因记录仍永久留库，且邀请人的 `directCount` 会继续把已注销账号数进去（违反注销接口「彻底删除账号及其数据」的口径）。`DELETE /me` 现在连带删除**所有涉及本人**的关系边（含「我作为别人上级」的那些，它们的 `referrerId`/`lv1~lv3` 里写着我的 id）与归因行；`prisma/resetBusinessData.ts` 也补上这两张表，否则测试之间互相污染。
- **文档与代码冲突**（本仓判定为缺陷）：AGENTS 还写着旧的 `年*372+月*31+日` 与「素材图为空」，契约还写着「非法码当没传」，服务注释还写着「调用方传建号事务」——三处都已订正为实际实现。

**验证**：server `npm test` **1858/1858 全绿**，新增用例专盯这批漏洞：缺时间戳不建边、五种脏时间戳都不得建关系（`no_timestamp` 留痕）、`inviteCode: 123` 仍留 `unknown_code`、并发走事务形态只建一条边且两条路径都有留痕、注销后关系与归因都清干净。

**保留的分歧与残留**：① codex 建议「配置读失败应让绑定失败」，未采纳——配置一抖动就全站归因失效，代价大于收益，改为回落+告警；② hop 上限的边界用例（造 65 级链）未测，成本过高，代码改成 fail-closed 后风险已收敛；③ 同手机号并发注册可能 500 是**既有**行为（`loginOrRegisterByPhone` 本就没有 P2002 兜底），不在本次范围，已记 §13。

**复核后验证**：server `npm test` **1854/1854 全绿**（新增脏参数矩阵、并发绑定、cycle 具体 outcome、过期套餐不计入 activatedCount 等断言）；app `scripts/*.test.mjs` **207 例全绿**（`weapp-share.test.mjs` 从 11 例增到 17 例，含 6 条**行为级**断言：真正 require 模块执行分享回调与邀请捕获）。三条关键守卫都实测过「改坏就会红」：清空素材图 → 报「素材缺图」；速诊落地页改回自己页 → 报「必须落到统一公开页」；轮动改回手算式 → 报「2/29 → 3/1 不是相邻一天」。

### 2026-08-18 · 修复「今日」Tab 并发 401 导致连续闪退式跳转 · 影响面：原生小程序、H5 登录态失效处理

- 预发日志确认服务保持 `active/running`、`NRestarts=0`，用户点中间「今日」Tab 时业务 GET 均正常返回；异常来自客户端同屏并发请求共享一个失效 token，每条 401 都各自执行清登录态、提示与 `reLaunch`，一次点击会连续跳转多次。
- 原生与 H5 请求层现在只允许“当前 storage 仍等于该请求的 `tokenAtRequest`”的第一条 401 触发全局退出；其余旧响应标记为 `staleAuth`。页面错误收口识别 `authHandled/staleAuth`，不再重复清状态或跳路由。
- 同时堵住更危险的竞态：旧请求若在用户重新登录后才返回 401，不得清掉刚写入的新 token。原生与 H5 回归测试都覆盖同 token 双并发 401 与旧响应晚到两种时序。
- 补齐 H5 微信订阅 `clip` 场景的成功文案「已订阅一次成片完成提醒」，保持 `WechatSubscribeScene` 穷举映射与共享契约一致，解除完整类型检查阻塞。
- 微信开发版 `0.2.46` 已上传 AppID `wx810ebe6dfef8e75f`，构建身份为 `native-weapp / server / https://wxapi.aibuzz.cn/api_preprod`，用于预发真机回归；尚未转体验版、提交审核或发布。

### 2026-08-18 · 快出片「先看看」三件套：预览解耦为画面/声音/出镜三条独立链路 · 影响面：AIStar clip、DAP 模型、契约、原生小程序

产品口径（用户拍板）：不做按需试镜，改成**训练完成时预生成 + 固化**，三件事互相解耦，任一失败不影响其余两件。

| 预览什么 | 形态 | 何时生成 |
|---|---|---|
| 画面顺序、节奏 | 纯画面拼接，静音无字幕 | 端上实时，零后端 |
| 声音像不像本人 | 固定样例文案的 TTS | 声音训练完成时固化一次 |
| 口型、构图 | 带声音的短片 | 形象训练完成时固化一次 |

- **为什么固化而不是按需**：点开就响（不用等三五秒合成）、成本可预测（每条声音/每个形象各一次，我们承担，不必靠限流防薅）、口径一致（所有人听到的是同一句，好横向比较）。按需合成仍保留给「我想听自己那句难念的」，两者并存：端上样例句直接播固化产物，改过一个字才落回合成。
- **为什么是后台扫表补齐而不是在 ready 那一刻生成**：`engineStatus` 变 `ready` 的地方有五处（形象刷新、声音刷新、克隆回调、重训回调…），逐个挂钩必漏一个，而漏掉的那条路径上的用户就永远看不到样例。`ClipDemoWorker` 只有一个入口，天然幂等，失败下一轮还能再来，也不拖慢任何请求路径。每轮限 3 条，绝不和用户正在等的出片抢供应商配额。
- **失败不阻断**：样例是锦上添花，形象 ready 就是 ready。`demoAttempts` 到上限后放弃，避免对着一条坏素材无限重试白烧点数；「还没有可用声音」不消耗次数，用户之后补录声音会自然补上。
- **数字人样例短片是砍掉试镜后唯一能验口型的地方**：形象预览帧只能证明「是我」，证明不了「说起话来自不自然」。分身管理页新增「看出镜效果」，用真实 9:16 容器。
- **全片预览补封面**：连播里给封面 2 秒并明说「成片里只占第一帧，用作平台缩略图，不占正片时长」；只在真开启时才放，别让「没设置」看起来像「设置了但没生效」。尾卡本来就在镜头列表里，已覆盖。
- **顺手修**：上一批把 `ClipRenderWorkerState` 构造函数加了参数却只跑了 `mvnw compile`，测试编译是断的；已补齐并纳入 `mvnw test`。
- **codex 第三轮审阅修掉的 7 条**（逐条回代码核实成立）：
  - **迁移 V21 整个删掉**。`dap_voice`/`dap_avatar` 根本不在 Flyway 基线里，一直由 `ddl-auto=update` 管；Flyway 跑在 Hibernate 建表之前，ALTER 必然撞「表不存在」（新库 51 个 context error 即此）。而且生产是 MySQL，`ADD COLUMN IF NOT EXISTS` 和 partial index 都是 PostgreSQL 语法。新字段随实体定义由 `ddl-auto` 补齐，与这两张表的既有列同一路径。
  - **样例短片改两阶段**。`HttpShiliuGateway.createVideoByText` **恒返回 `processing` + `outputRef=null`**，任务号在 `task.id()`。原实现既不存任务号也不轮询，等于每轮重新提交、烧三份点数还永远拿不到成片。现在提交时存 `demoVideoTaskRef`，下一轮 `query()` 取结果；attempts 只在提交时消耗，轮询不消耗。
  - **认领挪出业务事务**。CAS 与供应商调用同在一个 `@Transactional` 里时，供应商异常会把 attempts+1 一起回滚，退避形同虚设。拆出 `ClipDemoClaims`（`REQUIRES_NEW`）——不能写成同类私有方法，Spring 事务是代理织入的，类内自调用不走代理。
  - **关联声音查错了字段**。分身关联的声音 id 存在 `avatar.voiceName`，不是 `voice.avatarId`；后者只在「从形象视频提原声」那条路径上有值。原实现让**所有复用已有声音的分身**都被判成「没有可用声音」，永远拿不到样例。口径已对齐 `ClipAvatarService.linkedVoice`。
  - **素材变了要作废旧样例**。重训声音、更换形象、改关联声音之后，旧 key 仍非空 → worker 认为「已经有了」不再生成 → 用户一直听到旧音色、看到旧形象。比没有样例更糟，因为它看起来是对的。三个入口都挂上 `invalidateXxxDemo`。
  - **删除分身要清样例文件**。样例短片也是用户本人的肖像和声音，不能删了分身还留在 OSS。
  - **`clone` 页的 `voiceDemoUrl` 是个从没定义过的死绑定**，快路径在那一屏形同虚设。已接上数据来源；同时说明白：轮询到 ready 就停，固化多半还没好，那一屏走按需合成是**正确行为**。
  - **签名 URL 一小时过期**：页面开着超过一小时再点，播的是过期地址。改成静默回落按需合成（只回落一次），而不是甩一句「播放失败」。
- **验证**：AIStar 编译 + 全量测试通过（含 `ClipDemoServiceTest` 12 项）、`check:api-contract` 通过；小程序构建 + 187 项测试通过。

### 2026-08-18 · 快出片按群反馈重做出片前可控性与错误闭环 · 影响面：原生小程序、军师 BFF、订阅通知、积分状态机、AIStar clip

来源：主理人公社 AI 学习群真实反馈，逐条编号与方案见 `docs/[OPUS5]VIDEO_PREVIEW_FEEDBACK_PLAN_2026-08-18.md`（F01–F16 / V01）。

- **请求标识只在「原单确实结束」时才换**：`CLIP_RENDER_CREATING` / `CLIP_CLONE_CREATING` / `CLIP_CLONE_ACCEPTING` 都表示上一单还活着，此时换号会再建一笔 hold 和一个上游 job（克隆还会让用户重传一遍文件）。出片确认页此前的 `renderRequestId` 只在 onLoad 生成一次，撞上 `CLIP_RENDER_REQUEST_CLOSED` 后整页永久无法出片。
- **出片失败后项目不再锁死**：`ClipProjectService.save` 只放行 `draft`，而全仓没有任何一处把状态改回去。worker 失败与用户取消现在统一走 `ClipRenderService.releaseProject`，并带活跃 job 守卫（旧 job 不得重置已被新 job 占用的项目）。
- **积分状态单向**：`settleVideoJob` 禁止 `refunded → settled`。此前取消/删除刚退完款、撞上并发的一次 succeeded 查询就会把账面写回已结算，而退款流水已经发生。
- **出片完成通知**：新增 `clip` 订阅场景（复用「服务进度通知」模板，不申请新模板）+ 进度页订阅入口 + `clip-render-notification` 后台 job。该 job 同时补上一个洞：`settleVideoJob` 此前只在小程序轮询 `GET /video/jobs/:id` 时触发，用户中途退出的话，出片失败的积分永远退不回来。推送幂等靠 hold 上的一次原子认领（`submitted → notifying`），并加进程内互斥。
- **声音试听脱离 project**：新增 `POST /me/clip/voices/{id}/preview` 与军师 BFF 透传（不扣钻石，5 次 / 5 分钟 + 80 字），端上新增分包内 `voice-preview` 组件，训练完成页 / 我的声音 / 分身管理三处入口。此前唯一入口在文案页，必须先建项目才听得到。
- **配画面页**：合并相邻段可选保留上/下段素材；「这段要念 N 秒 · 视频或图片都行」改成事前预算；素材库入口前置；「预览」正名为「分镜清单」；新增素材连播（纯端上、无音频无字幕、以真正开始播放为起点计时）。
- **封面**：成片页单列可保存的封面图并说清它只是第一帧与平台缩略图；确认页区分「没设置」与「填了没开启」。`COVER_DURATION_SEC` 保持 0.04 不动。
- **计费口径**：端上删掉 b-roll 一档——服务端权威报价 total 只有 tts+avatar+assemble，`ClipProperties` 连该价键都不存在。
- **验证**：小程序构建 + 181 项测试通过；server `tsc` 通过、`video.test.ts` 24 项通过（全量 1804/1822，18 项失败是测试库缺 `generation_job.priority` 的既有 schema drift，与本次改动无关）；AIStar 编译与 `check:api-contract` 通过。

### 2026-08-18 · 快出片单次直传、异步受理与成片保存修复 · 影响面：原生小程序、军师 BFF、AIStar clip、积分幂等、相册权限

- **先止损**：生产 `AIDRAMA_CLIP_TIMEOUT_MS` 从 60 秒临时提高到 240 秒并重启验活，旧版小程序在治本版本发布前不再于 60 秒固定报“没反应”。
- **上传治本**：本人形象/声音/照片先向军师领取精确限制的 OSS V4 短票据，再由手机一次直传；AIStar 用持久化 uploadId HEAD 核验后异步深检/受理，军师按同一 clientRequestId 幂等预扣与结算。弱网超时、OSS 成功响应丢失及 180 秒仍在受理都保留原请求号，禁止重复上传或重复创建供应商任务；域名配置未生效时仅在文件确定未离开手机的错误上兼容回退旧链路。
- **iPhone 编码兼容**：AIStar 对 HEVC/H.265 形象视频先转 H.264/AAC，再进入既有 ffprobe、预览帧和石榴训练，避免用户上传完成后才因编码被打回。
- **保存相册**：新增鉴权同源 `/api/video/works/:id/file` 流式下载，刷新上游短签名并避开 OSS downloadFile 合法域名问题；端上检查 HTTP 状态、展示下载进度，并分别处理相册权限拒绝、视频格式与存储空间错误。

### 2026-08-18 · 第三 Tab 定名「今日」并收拢经营结果填写 · 影响面：原生小程序底栏/页头/分段/复盘抽屉/每日战报、服务端复盘口径

- 第三 Tab 用户可见名称由「执行」统一为「今日」，页头同步改为「今日 / 今」；为避免 Tab 与首段重名，页内时间段按既定候选规则改为「今天 / 近七日」。工程路由继续使用 `pages/execution` 与 `gotoExecution(today/week)`，不改接口和历史落地兼容。
- 今日主流移除常驻的「线索/咨询/成交」三栏表单，改为一行「今日经营结果」状态入口；表单收进复盘抽屉顶部，并独立于复盘详情接口的加载/失败，用户有结果再记、不强迫每日填 0。本周行业化填报正名为「本周关键指标」；每日战报与复盘上下文同步由「数据回填」改称「经营结果」。底层 `CasefileMetric` 和既有每日战报/复盘/处方归因链路保持兼容。
- 修复真机点击经营输入框时 fixed 复盘抽屉被微信默认键盘避让二次上推、输入区飘到页面顶部：每日三项与本周动态指标统一关闭 `adjust-position`，由 `keyboardheightchange` 驱动抽屉等量上移和缩短，内部滚动区只滚到当前输入；关闭抽屉主动收键盘并清高度。

### 2026-08-18 · 原生小程序恢复独立执行 Tab，锦囊降为伴随入口 · 影响面：weapp-native IA/战局/军令/锦囊/导航/徽标/埋点、订阅落地

- 五 tab 改为「问策 / 战局 / 执行 / 图籍 / 主公」：新增 `pages/execution`，迁入今日军令、兵器、打卡、经营回填、近七日执行与复盘；战局回归纯判断，并按「今日有令 / 有判断无令 / 无判断 / 读取失败」桥接行动。
- 执行页按产品完整度拆成 core、今日战果、复盘抽屉三个独立状态机；今日战果 v1 只读当日海报，失败局部重试、缺图回插画，严禁触发慢 `videoWorks()`。锦囊三路作品缓存提升为模块级 90 秒 TTL + single-flight，与执行共享 posters 槽；缓存按当前 token 隔离，旧账号慢回包不能覆盖新账号缓存。
- 锦囊保留业务内容但摘掉 tab 身份：补返回与无栈执行兜底，移除 syncTabBar/coach/底栏留白；全仓禁止 `switchTab` 到 pouch。新增一次性「锦囊搬到这了」提示，studio 老路径与订阅消息默认落地统一转执行。
- `gotoExecution(today/week)` 使用一次性内存 intent；显式点击执行进今日，无 intent 返回保留原段与滚动位置。reviewDue 红点移到 index 2，并在常规底栏、问策浮岛和冷启动生产链保持同位。
- 新增执行到达、军令完成、回填、复盘、兵器、锦囊曝光/点击事件（先更新 `shared/contracts.d.ts` 再同步服务端白名单）；coach 升 v3。原生守护测试更新到 54 路由并补执行慢接口、缓存、路由、失败态与红点回归。

### 2026-08-17 · 修复生产大文件被 Nginx 误挡并补清晰 413 提示 · 影响面：生产 Nginx、数字人视频上传、知识资料上传、原生/H5 错误提示

- 生产实证：同一用户约 31.6MB 的数字人视频在 13:24–13:28 连续 7 次被 `wxapi.aibuzz.cn` 全站 `client_max_body_size 10m` 直接返回 413；请求未进入军师 API、未调用 AIStar、未产生 `VideoCloneHold`。客户端/后端允许 100MB 与生产网关 10MB 不一致是根因，不是训练引擎失败。
- Nginx 模板改为路由级放宽：知识上传 25MB（业务上限仍 20MB），数字人 `avatar/consent|clone` 与素材上传 120MB（形象视频业务上限仍 100MB），普通 API 保持 10MB；413 由 HTML 改为带业务码的 JSON，避免全站放大攻击面。
- 原生/H5 错误映射新增数字人 100MB、资料 20MB 专属提示；即使旧环境仍返回纯 HTML 413，也会明确说明「文件太大」并给出压缩/拆分动作，不再显示模糊的「上传未能完成」。
- 生产已备份 `/etc/nginx/conf.d/junshi.conf.bak-codex-20260818-upload-limits`，`nginx -t` 通过后平滑 reload；31.6MB 无效鉴权探针已穿过网关到达 API 401，121MB 视频与 26MB 资料分别返回专属 JSON 413，公网 health 正常，Nginx/军师 API 均 active、`NRestarts=0`。

### 2026-08-17 · 报告标题完整展示与 PPTX 上传失败闭环 · 影响面：server 报告生成/文档解析、原生小程序报告分享图/智库上传、H5/PC 格式入口

- 报告生成新增标题收口：模型标题统一去掉悬空连接词、换行和超长解释，工具提示同步要求标题为完整短语；分享图移除固定 14 字截断，按画布实测宽度自动换行和缩字号，长标题完整绘制。
- 文档解析新增 PPTX：复用现有 OOXML ZIP 读取能力，按 `slide*.xml` 页序提取文本，智库批次类型标为「演示文稿」；原生、H5、PC 的上传格式入口同步加入 `.pptx`，旧版 `.ppt` 明确引导另存新版格式。
- 智库批量上传补前置格式/20MB 校验、文件选择器失败提示与逐文件错误汇总；全失败/部分失败都保留红色状态并弹出原因，不再被末尾「已送达」覆盖。新增报告标题、分享长标题、PPTX 文本提取及上传失败提示回归。

### 2026-08-17 · 生成 worker 有界并发 + 套餐优先级调度 + 排队位次透出 · 影响面：server 生成链路/schema/契约/小程序对话

- **worker 并发**：`generationWorker` 生产路径改为滚动 pump（`GENERATION_WORKER_CONCURRENCY` 默认 4，设 1 回退旧串行），槽位释放即补位；`tickGenerationWorker` 保留串行语义作测试驱动器；`stopGenerationWorker` 停止续领（stopped 标志挡三个入口，至多再领一单——进行中的 claim await 收不住，照常跑完）。单机对话吞吐从 1 并发解锁到默认 4。
- **付费优先级**：`generation_job.priority`（0-9，入队按 `Plan.tierRank` 快照封顶，不进幂等指纹）；claim 按虚拟到达时间 `createdAt - priority × GENERATION_PRIORITY_AGING_SECONDS`（默认 30s/级，封顶 4.5 分钟插队上限防饥饿；0=严格优先级）排序，并列以 createdAt、id 稳定化。档位映射归运营后台，代码零档位表。
- **排队可见**：`GenerationView.queue.ahead`（契约新增），GET `/generations/:id` 与 SSE 快照在 queued 期间透出排位；SSE 对 status/phase 变化独立推帧（claim 不递增 snapshotVersion，否则「排队中」会挂到首 token）；COUNT 按 ~1.4s 节流。小程序 `generationProgressText` 显示「排队中·前面还有 N 位」。
- 新增回归：`test/generationPriority.test.ts`（8 例）、`test/generationWorkerConcurrency.test.ts`（6 例）。llmGate 不加优先级队列（worker 并发 ≤ 车道槽位时是死代码）；跨实例并发预算、档位→端点映射见 AGENTS.md §13 相关 TODO 语境。

### 2026-08-17 · 运营后台按产品完整性补齐交互与失败恢复 · 影响面：admin 登录/命令面板/账户菜单/弹层/开关/顾问与用户操作

- **状态不再说谎**：登录状态探测失败不再猜成“已初始化”，初始化/账号/密钥登录与改密网络异常都能解除 busy 并展示原始错误；命令面板找人、技能目录、已学记忆失败与真空结果分开，保留明确重试。
- **键盘与读屏主链**：新增共享 `Switch` 与 `useDialogFocus`，26 个鼠标专用开关、计费/接入/评测分段、变量插入、主用户卡与技能/知识卡改为原生按钮语义；确认/改密/用户操作弹层支持首次聚焦、Tab 圈定、Escape、焦点归还和长内容视口内滚动。账户菜单移除 button 内嵌交互节点，补 `role=menu`；toast/error 分别补 status/alert。
- **可读性与护栏**：次级文字灰提升对比度，白字主动作统一使用深金；状态色全部进入 `:root` token。`lint:ui` 新增阻断 `:root` 外 hex、字面量 z-index、`div.sw` 和空 catch，防止同类回退。未改 admin API、服务端或数据契约。
- **验证**：admin UI lint、TypeScript、79 项测试与 Vite 生产构建通过；本地 Vite HTTP 200，并对 1440×900 登录形态做 Chromium 截图走查。

### 2026-08-17 · 生产发布 `8d69210` 并上传微信小程序 `0.2.38` 开发版 · 影响面：production server/admin、微信开发版

- **后端先行**：发布前将生产库备份到 `/tmp/junshi-db-backup-20260817T101051Z.dump`（45,400,645 B、172 张表），Prisma 预检只有 `generation_job.thoughtSummary TEXT NOT NULL DEFAULT ''` 一条纯加法；`scripts/deploy-prod.sh` 成功把生产从 `4162adf` 切到 `8d69210`，`.deploy-history` 同时记入 `switched/ok`。
- **线上验收**：`junshi-api` active、`NRestarts=0`，数据库 schema diff 为 `No difference detected`，公网 health 为 `{"ok":true,"db":"up"}`，域名 `/admin/` 与现有 H5 均 200、裸 IP `/admin/` 保持 404；Prometheus 57 条规则、智能体行为漂移 0。生产运行时实算 2025-03-16 23:30 得到排盘日 2025-03-17、农历二月十八、乙酉日，公开思路摘要解析仍先于正文且不泄漏协议标签。
- **微信上传**：在 `8d69210` 的独立干净 worktree 中先 dry-run，再以 `0.2.38` /「命盘子时换日、地区选择与对话思路提示」上传到 AppID `wx810ebe6dfef8e75f`；构建锁定 `native-weapp / server / https://wxapi.aibuzz.cn/api`，总包 2.2 MB（2,321,514 B）。开发版已进入微信后台；`develop` 显示生产环境角标，`trial/release` 强制隐藏。
- **平台边界**：CLI 不会自动转体验版、提交审核或发布；仓库记录的经营主体/备案/联系方式与微信后台隐私指引仍待负责人补齐，因此本次没有越过该合规门槛提交审核。部署期 Prisma generate 仍打印既有 `.env EACCES` 告警（文件保持 `junshi:junshi 0600`），随后由运行用户完成 db push、构建、重启与全部 smoke，不影响本次上线，但历史部署脚本权限时序问题仍未消失。

### 2026-08-17 · 修复 durable 对话只在收尾显示思路摘要 · 影响面：GenerationJob 快照、SSE 兼容流、原生/H5 断线续接

- **预发真请求抓到缺口**：模型输出和最终 `ChatReply.thoughtSummary` 都正确，但 durable worker 只快照正文，`/generate` 因而只有 `snapshot/token/chat/done`、没有生成中的 `thought`。
- **思路也做权威快照**：`generation_job.thoughtSummary` 独立保存最多 600 字的公开摘要；worker 以更短节奏递增写入，SSE 兼容层先统一首尾空白再只补发新增片段，避免最终 `trim` 后把摘要全文重复一次；终态/截断回填仍保留摘要。供应商隐藏 reasoning 继续丢弃，不改变安全边界。
- **断线可续显**：`GenerationView.thoughtSummary` 进入全栈契约；原生小程序与 H5 轮询恢复会整体对齐最新摘要，不重复追加，首次连接仍走独立 `thought` 事件流。
- **回归**：新增 durable 两段思路快照 → 两段 `thought` → 正文 `token` → `done` 的数据库/SSE 回归，防止再次退化为“回答结束后才出现摘要”。

### 2026-08-17 · 开发版增加真实后端环境角标 · 影响面：原生小程序五个主 Tab、运行环境识别、真机预览验收

- **四种环境一眼可辨**：五个主 Tab 复用原 MOCK 角标位置，按当前真实请求链路显示 `MOCK / LOCAL / PREPROD / PROD`；不只看构建 mode，因此 mock 包落入真实附身 JWT 后也会同步显示实际服务端环境。
- **只在开发版显示**：读取微信 `getAccountInfoSync().miniProgram.envVersion`，仅 `develop` 渲染；`trial / release` 与身份读取失败均安全隐藏，体验版和正式版不会露出调试角标。
- **保留 mock 验收能力**：`MOCK` 角标仍可点按切换「经营中 / 空态」，server 环境角标只作标识、点击不产生数据副作用。补齐四种地址分类、版本显隐和五 Tab 接入回归。

### 2026-08-17 · 对话增加安全的流式「思路摘要」 · 影响面：模型提示词、LLM 流式网关、ChatReply 契约、原生小程序/H5/PC 对话 UI

- **澄清旧状态**：「正在梳理上下文」仍是读取上下文、等待 provider 与收尾阶段的状态提示，不再把它包装成模型真实思维过程。
- **公开摘要独立成流**：普通对话允许模型先在可见输出通道撰写 1–3 行公开思路摘要；网关可跨任意 token 切分识别 `<public_thought>` 块，向客户端下发独立 `thought` SSE，正文不再出现内部标签。非原生流、mock 降级和最终完整回复沿用同一结构。
- **安全边界**：公开摘要只写事实核对、判断维度或回答路线；供应商隐藏的 `thinking_delta` / `reasoning_content` 不转发，系统提示、工具参数、密钥、安全规则和隐藏 chain-of-thought 均不进入客户端。
- **端上体验**：原生小程序、Taro H5 与 PC 在生成中展开摘要并显示呼吸状态，正文完成后折叠成「思路摘要」；`ChatReply.thoughtSummary` 随消息落库，退出重进仍可展开。旧客户端忽略新 SSE 事件也能继续消费正文和完整 `chat` 事件。
- **回归**：新增完整抽取、标签跨块解析、无协议不吞字、提示词安全边界与历史回复字段守卫；服务端构建、原生构建、app typecheck 与 app 全量测试通过。

### 2026-08-16 · 命盘地区改为三级滚轮并统一 23:00 子初换日 · 影响面：原生小程序/H5 生辰录入、排盘引擎、存量 v3 命盘、命盘报告与天势注入

- **地区录入**：命盘页的自由文本出生城市改为省/市/区三级滚轮，整行 48px 点击区、明确未选择态；选中后提交完整行政区文本，服务端长度上限由 20 调整为 40，仍按保守城市表识别经度，未命中会明确提示按北京时间排盘。
- **子初换日**：排盘引擎升 `paipan-v4`，`lunar-typescript` 固定 `sect 1`。真太阳时校正后的 23:00–23:59 统一按次日排日柱，报告公历、农历与日柱共用同一有效日期；命盘档头改显「子初换日 · 23:00」，时辰选项改为「子正 0-1 / 子初 23-24（换日）」。
- **例证锁定**：公历 2025-03-16 23:30 固定输出排盘公历 2025-03-17、农历二月十八、乙酉日、丙子时，与 3 月 17 日 00:30 同柱。
- **存量一致性**：命盘报告本就按当前引擎现算；为避免对话/天时仍读旧快照，存量 `paipan-v3` 首次 `loadChart` 时惰性重算并落 v4，v1/v2 继续保留原盘。服务端构建、原生小程序构建、前端 typecheck 及 22 项排盘/命盘报告回归全绿。

### 2026-08-16 · 修复 P0 告警失真与抖动 · 影响面：AI 端点定时探活、Prometheus 指标与规则、飞书告警卡片、注册静默告警

- **端点探活按线上事实执行**：调度器不再扫描所有带 Key 的历史端点，只取启用用途路由的实际承载成员；`single` 只探 primary、`pool` 探全部启用成员。文本用途仍走 chat 组装链，embedding/rerank 改走各自真实协议，避免用错误协议把健康端点测红，也避免闲置端点持续计费。
- **模型清单不是健康硬门**：生产首轮验收确认 qnaigc 的聊天与 Thinking 均成功，但可选 `GET /models` 返回 404；现将 404/405/501 记为 skipped，不再反推端点不可用，鉴权/限流/5xx 仍失败。修复前已持久化的此类假失败不会恢复进 latest gauge，而会在下一轮立即按新语义重测覆盖。
- **告警定位到具体对象**：新增 `junshi_ai_endpoint_probe_{ok,last_run_timestamp_seconds,interval_seconds}`，并为 counter/histogram 补 `endpoint/label/purpose/kind/source` 标签；手动检测不进入线上规则，route 下线会清掉进程内旧失败态。端点表中的探活历史改为按 kind 合并，修复 10 分钟 connectivity 覆盖 1 小时/24 小时结果、导致低频探针调度失真的问题；进程重启后从持久结果恢复 latest gauge，避免低频探针到期前出现监控盲窗。
- **抑制告警风暴**：`JunshiAiEndpointProbeFailing` 改为 endpoint×purpose×kind 最新状态持续 25 分钟才触发，并 `keep_firing_for: 15m` 吸收单轮恢复/失败；飞书卡片直接展示端点、用途和检测项。
- **注册告警改读数据库事实**：新增 60 秒缓存的 `junshi_user_registrations_72h` 与最后注册时间 gauge；`JunshiNoRegistrations72h` 不再依赖进程内 counter 的 `increase()`，避免首个 channel 样本没有 0→1 基线而误报零注册。无数据库连接时不伪造 0，由既有 API/PG 告警承接。
- **回归守卫**：补用途→探针协议、端点维度指标、规则语义与数据库事实指标测试；同步更新监控与部署口径。无接口契约、数据库结构和客户端改动。

### 2026-08-16 · 海报确认页改为「军师推荐组合默认、零次必答」（server 侧） · 影响面：PosterBriefDraft 契约、brief-draft 抽取提示词与兜底、回归测试

- **契约**：`PosterBriefDraft` 增加 `recommendation { tier, directionKey, templateKey, reason }`，确认页据此预选整套组合，用户可改。此前确认页逼用户做「方式 / 方向 / 版式」三次选择，而这三项的差别用户感知不到。
- **不新增环节**：推荐由 brief-draft **既有的那次**抽取调用顺带产出（提示词新增 tier / directionKey / recommendReason 三个字段），不多一次模型调用、不多一个页面。
- **规则写死在提示词里**：只有画面必须靠人物 / 产品 / 场景的实拍质感才立得住时才推 premium，「更好看」不构成理由，默认 standard；版式按内容密度推（一句观点 → airy、有卖点 → balanced、活动议程 → dense）；方向按语义推。
- **服务端永远兜底**：模型输出过白名单（方向 / 版式 / 档位枚举）与一致性校验——方向必须与档位同档、`requiresPortrait` 方向必须真有本人照、premium 必须过 `premiumTierAvailable`，不可用时降级 standard 并换掉已不成立的理由；缺失或非法值按确定性规则逐项合成，理由截到 60 字。因此 `recommendation` 键恒在，无 provider 也给得出可直接下单的组合。
- **回归**：新增纯函数用例（正常路径 / 逐项回退 / 密度映射 / premium 降级 / 肖像约束 / 理由截断 / 脏输入穷举）与打桩 provider 的真实抽取分支用例；`test/creative.test.ts` 78 项全绿。

### 2026-08-15 · 清除宿主机内存泄漏源并把预发改为原子、限额发布 · 影响面：Dify、deploy-preprod.sh、AIStar Clip 部署脚本、运维文档

- **根因实证**：部署 8925cc2 到预发时宿主 `8.136.36.175` 的 `/tmp` tmpfs 已被 AIStar Clip 历次不清理的时间戳 JAR 推到约 2.97GiB Shmem，`MemAvailable` 只剩约 670MiB且无 Swap；预发 `npm ci` 随后把 CPU 推到约 84%，Prometheus、SSH、HTTP 在 22:42–22:46 陆续失联。重启后预发因在线 `server/` 已被覆盖、`dist/index.js` 缺失陷入 3 秒崩溃循环，补建后恢复。AIStar `deploy-clip-preprod.sh` 现用远端 `trap` 成功/失败都删除当前 `/tmp/aistareco-clip-*.jar`，预检再清超过 60 分钟的同 owner 残留。
- **释放常驻资源**：用户确认 Dify 已停用；已对 `/opt/dify/docker` 执行 Compose `down --remove-orphans`，移除 12 个运行容器与网络，未带 `-v`，`/opt/dify` 约 290MiB 持久化数据保留。`MemAvailable` 当场从约 4.0GiB 升至约 5.2GiB，军师生产/预发、AIStar Clip、Nginx、Docker 均保持 active。
- **原子发布**：`deploy-preprod.sh` 改在磁盘 `/opt/junshi-preprod/releases/release-*` 构建候选版本，在线 `/opt/junshi-preprod/server` 在候选 `dist/index.js` 就绪前不变；最终以符号链接原子切换，服务启动或本机 health 失败自动回滚上一目标，部署版本只在健康后落盘。
- **硬资源闸**：构建前 `MemAvailable <3GiB` 直接拒绝；`npm ci`、`prisma generate`、`npm run build` 全部进入 transient systemd cgroup，限制 `MemoryMax=2G`、`MemorySwapMax=0`、`CPUQuota=100%`、`Nice=19` 与 idle IO。Swap、迁出预发/AIStar、ECS 扩容按用户决定暂缓，已写入 AGENTS §13。

### 2026-08-15 · 手机号成为唯一用户身份，第三方身份改为附着绑定 · 影响面：登录契约、原生小程序与 H5 登录层、错误码文案、回归测试与文档

- **新身份口径**：账号身份识别只认手机号；openid/unionid 降级为附着在账号上的第三方绑定。`/auth/wechat-phone` 一律按本次授权手机号定位账号，第三方身份自动跟随迁绑；`LoginPhoneBinding.status` 改为 `matched / placeholder_upgraded / wechat_relinked`，`mismatch` 及其「登录进原账号但不改号」的解释链路删除。该接口不再返回 `PHONE_TAKEN` / `WECHAT_ACCOUNT_CONFLICT`，显式换绑 `/auth/bind-phone` 的 409 `PHONE_TAKEN` 不变。
- **端上改动**：原生登录层 `login-sheet` 与 Taro `Login` 把 `mismatch` 弹窗换成 `wechat_relinked` 的非阻断说明（「已按授权手机号登录」，并指路用原手机号验证码找回原账号）；登录层可见文案继续零平台名，审核红线断言保持并通过。Taro 纯 code 登录遇到 404 `PHONE_LOGIN_REQUIRED` 不再弹错误，直接切到手机号验证码阶段，登录成功后第三方身份自动附着；两套错误码表补 `PHONE_LOGIN_REQUIRED` 兜底文案。
- **占位号**：`wx_<openid>` 占位手机号停止新增，存量仅允许首次补真实号时升级。

### 2026-08-15 · 预发矩阵验收抓到生图假二维码，收紧 actionZone 措辞与 no-text 子句 · 影响面：styleLibrary、imagePrompt

- **发现**：8 版式 × 6 方向真实矩阵（48 单全部成功）验收中，photo_product 方向 3-4 张主视觉被 Seedream **画上了假二维码**（brief 未含任何码）。根因：`actionZone` 骨架措辞点名了 "for an overlaid QR code"，扩散模型见词起意把码画进主视觉。假码扫出来是空的，违反「绝不画假二维码」铁律。
- **修复（两道保险）**：12 档 `actionZone` 改为只描述「空」（保留 action area 语义供叠层避让，不点名任何会被画出来的物体）；`NO_TEXT_CLAUSE` 扩为 `no text, no qr codes, no barcodes anywhere in the image`，恒为正文最后一句、任何层不可覆盖。守卫测试同步，creative 四件套 233/233 绿。
- **顺带观察（待收口）**：无二维码时叠层 LLM 曾自拟「请添加军师参谋部企业微信」——brief 里没有这个渠道，属「多造信息」；photoHowTo 需补一条「行动区没给码时只写 CTA 原文，不得发明联系渠道」。

### 2026-08-15 · 海报版式池扩到 8 套并按信息密度分档，每套版式增设贴码行动区 · 影响面：模板渲染器、模板白名单/目录、/creative/status 契约、运营后台版式启停、渲染量测回归

- **实证缺陷**：三套 540×720 版式（`person_hero` / `editorial` / `business_launch`）密度高度雷同——都是「标题 + 副标 + 三条卖点 + CTA」，只有配色与图带位置不同。用户想要「只说一句话」或「把议程说清楚」时，没有任何一套版式能承接，反馈集中在"看起来都一样"。
- **新增 5 套，按密度补齐三档**：`manifesto_min`（airy，一句宣言大字 + 落款）、`quote_card`（airy，引号排印 + 署名 + 头像位）、`data_stat`（balanced，从卖点抽一个主数据撑画面）、`info_list`（dense，编号卖点清单 + 行动条）、`agenda_event`（dense，时间/地点/议程结构位 + 显著行动区）。老三套 key 与结构不动，只补标 density（airy / balanced / balanced）。`TEMPLATE_CATALOG` 仍是名称/描述/密度的唯一真源，白名单校验、显式请求停用模板 422、scene 回退等既有规矩一律不变。
- **贴码行动区（模板路径这半）**：每套版式都定义了码位，且**二维码在与不在占同一块面积**——有 `qrUrl` 渲染真码（带 `data-role="qr"` 供量测验可扫性），无 `qrUrl` 渲染浅色贴码位 + 「贴码位」角标，用户可自行把码贴在那块已留好静区的白底上。「没传码就不画」会让有码/无码变成两套版面预算，而长文案下只有一套被验证过。绝不画假二维码的铁律保持。事实位落 `resultJson.qrReserved`，成品页据它提示「可自行粘贴二维码」。
- **二维码外框 76→80px**：原尺寸减去两侧 6px 静区后码本体恰好 64px，正卡在量测下限上；亚像素取整会让"恰好合格"在不同渲染环境里随机变成不合格，留 4px 余量。
- **契约**：`PosterTemplateOption` 新增可选 `density`（`airy|balanced|dense`），由 `/creative/status` 随启用清单一起下发；老客户端读不到该字段时行为不变。运营后台版式启停列表同步展示密度（后台仍保留本地目录：`/creative/status` 只发启用中的，而后台要能把停用的重新打开）。
- **量测守卫**：新增「版式池 · 真实渲染量测」用例组（无头 Chromium + `canvasMeasure`），8 套 × 长短文案 × 有码/无码共 32 种组合零违规（不越界 / 不压字 / 字号 ≥10px / 二维码静区达标），并按三档密度断言留白率与信息行数；贴码位单独量了尺寸、静区与白底。头一轮量测即抓出 3 类真实缺陷：满宽 + 左右 padding 的文字块包围盒仍贴画布边（`margin` 违规，改用 margin 内缩）、小号码位内框只有 56px、以及密集版式富余高度堆在清单中段。常规回归另有一组不起浏览器的结构断言（自包含 / AI 标识 / 码位分支 / 文案缺失降级）。
- **文案缺失降级**：`info_list` / `agenda_event` 的条目数严格跟随实际卖点数，一条不足也不留空编号行；富余高度按「有主视觉给图带、无主视觉给清单居中」分配，两种情形都不会在中段留死白。`data_stat` 抽不到数字时整块数据区去掉、主标题接管画面，**绝不编造数字**。

### 2026-08-15 · 海报「方案优先」重构：影像风格档字段化，聊定的画面承诺真正进入生图提示词 · 影响面：影像风格库、宣言、prompt 拼装器、画布引擎、brief 草稿 designNote、任务视图契约、回归测试

- **实证缺陷**：预发真单 `cmsucfvax0se` 的宣言承诺「沉稳深灰 + 柔暖光」，模型自选 `styleKey=editorial_black_gold`，而该档的 `imagePromptSkeleton` 是一整段写死的英文——`black seamless backdrop / rich true black point / pure unbroken black`。宣言的色彩承诺从头到尾没有任何一处能进入生图提示词，用户看到的方案与产出**结构性脱节**；两边各自都「正常」，没有日志会报错、没有测试会红。
- **风格骨架降级为「结构 + 可覆盖缺省」**：12 档各拆成 `structure`（`opening`/`camera`/`negativeSpace`/`actionZone`/`negatives`，不可覆盖）与 `defaults`（`backdrop`/`lighting`/`palette`/`material`/`props`/`mood`/`figure`，可覆盖），缺省值逐条从原骨架文案里忠实拆出。`negativeSpace` 一并去掉全部颜色词、改为指代 `backdrop tone`——否则覆盖了背景也会被留白子句拽回原色。新增 `actionZone` 结构位，让二维码/CTA 在生图阶段就有一块与主体错开的落点。
- **合成器一套机制两条路线**：`mergeArtDirection` 逐字段取「方案有值用方案、空用缺省」，`composeImageBody` 拼正文；no-text 恒为正文最后一句、负向框与 `3:4` 与 structure 一样不可被方案改写。graphic 路线共用同一个合成器，输出中文摘要注入画布提示词。宣言不新增 LLM 阶段，只在既有产物里多要一个结构化 `artDirection`（每字段 `{zh,en}`，只给中文时按词表补英文，命中不了原样透传）。
- **承诺同源**：`zh` 原样念给客户、`en` 原样进 prompt，出自同一个对象。宣言与 brief 抽取的提示词都写死「没聊到的字段必须留空」，中文摘要只念方案真的聊过的字段（缺省是骨架的事，念出来就是替方案许它没许过的诺）。`briefDraft` 把 AD 确定性序列化进 `visualDirection` 往下游走，designNote 的画面句改由服务端从终值拼、不再让模型自由发挥配色。`CreativeJobView` 新增 `styleName`（读 `resultJson.styleKey`，只有真走了影像路线才有值）。
- **守卫**：新增 `LEGACY_CLAUSES` 等价还原快照（旧骨架关键子句逐字摘录，钉住「方案什么都没说时必须还原出语义等价的提示词」）、覆盖优先级（`backdrop=沉稳深灰` → 含 charcoal 且 `pure/true black` 全部消失）、留空回落逐字相同、structure 与合规位不可覆盖、行动区存在性、负空间无颜色词、AD 值卫生与词表透传。`creativePhotoRoute.test.ts` 60 项全绿。

### 2026-08-15 · 修复真机声音增强上传被 multipart 字段上限截断 · 影响面：服务端上传基座、快出片声音/形象克隆、回归测试

- **真机证据与根因**：预发真机两次 `POST /api/video/avatar/clone` 均在 3–9ms 内返回 422，未进入 AIStar。计费版克隆上传会发送 7 个 multipart 字段（微信连空的可选字段也会逐项发送），但 Fastify 全局上限仍为 5；排在最后的 `clientRequestId/expectedCredits` 触发 `ERR_STREAM_PREMATURE_CLOSE`，英文技术错误被端上安全降成“上传未能完成”。
- **修复与守卫**：全局 multipart 字段上限提高到有界的 16，容纳当前完整契约及少量演进余量，不放开文件数和大小限制。新增与微信真实字段形状一致的七字段上传回归，修复前稳定复现 422，修复后必须进入克隆上游并按确认报价预扣。

### 2026-08-14 · TC-L 并发冒烟恢复自足并修正 Journey 首次并发竞态 · 影响面：服务端测试隔离、动态 Token 预留、UserJourney 状态迁移

- **根因不是过载闸**：`structuredBilling.test.ts` 为计费回归写入的 AI v2 OpenAI 路由会跨进程留在 `junshi_test`；`cleanBusiness()` 刻意不清运营配置，导致随后单跑 integration 时 `generationQuotaReserveTokens` 把每次预留从 mock 的 2,000 提到 136,000，入门版 40 万额度只有 3 个并发请求成功，其余返回 402 `INSUFFICIENT_QUOTA`。复现确认不是 429/503，也与登录改动无关。
- **污染源与消费方双保险**：`structuredBilling` 在 `after` 清理 AI v2 四表；全程 mock 的 `integration.test.ts` 在套件开始/结束也显式复位 AI v2 配置，因此旧测试异常退出留下脏库时，单跑 TC-L 仍可自愈。TC-L 失败断言现在直接打印请求序号、status、code 和错误，不再只给“全部应成功”。AI v2 是运营配置，不能塞进生产 seed 共用的 `resetBusinessData()` 清理范围。
- **并发旁路一并修正**：8 路首次对话还暴露 `UserJourney.upsert()` 的首次建行唯一键竞争；改为 PostgreSQL `createMany(skipDuplicates)` 后再读取，所有并发事件都能继续迁移，不再依赖 best-effort 吞掉 P2002。补 16 路首次事件回归。

### 2026-08-14 · 真实用户作品域与内部海报夹具硬隔离 · 影响面：CreativeJob 数据模型、C 端作品/详情/资产/派生动作、方向样例、运营任务台、原生 mock 与回归测试

- **不再把测试内容当用户作品**：`CreativeJob.audience=user|internal` 成为可见性真源；C 端列表、详情、改文字、换方向、取消和资产文件只认 user，内部任务统一 404。运营任务台显示归属，并允许 owner 把 E2E/人工验收显式切 internal 或恢复 user，全部留审计，不再靠标题和 id 前缀猜测试数据；方向样例来源另标 `sampleSource`，在样例仍存在时禁止恢复 user。
- **方向样例必须先归类再复制**：只有已在任务台显式标 internal 的成功任务可以生成公开样例；未归类的真实用户作品返回 `SOURCE_JOB_NOT_INTERNAL`，服务端绝不在建样例时自动隐藏客户作品。字段上线前已经存在的样例来源通过 `CreativeDirectionSample.sourceJobId` 在列表、详情、派生动作与资产文件继续兼容拦截。
- **原生 mock 不再自动塞两张海报**：删除经营中档案的两张预置成品，读时清理已有 storage 的 `mock-poster-seed-*`；mock 作品库只显示当前 mock 账号亲手创建的任务，真实 JWT 仍强制走 server。生产只读核查没有活跃用户海报；预发明确 E2E/人工验收任务待部署后由运营标 internal，本次未修改线上数据。

### 2026-08-14 · 手机号快捷登录停止静默换绑，账号归属回到不可变用户 ID · 影响面：登录契约、服务端身份关联、原生微信/H5 提示、审计与回归测试

- **根因与边界**：旧 `/auth/wechat-phone` 在 openid 已命中账号、但本次授权手机号不同且未被占用时，直接覆盖 `User.phone`，导致同一 `userId` 在不同手机号登录下看到完全相同的快出片与海报内容；这不是作品串租户，而是两个号码先后进入了同一个账号。只读生产审计在 8 个手机号快捷登录用户中发现 2 个账号有多个脱敏手机号且无显式换绑记录，本次没有修改生产数据。
- **新身份规则**：账号归属只认不可变 `User.id`；同 openid/unionid 继续进入原账号。只有历史 `wx_<openid>` 占位号首次补真实号时允许自动升级；已有真实号与本次授权号不同则登录照常成功、数据库不改号，并通过 `LoginResult.phoneBinding=mismatch` 下发两侧脱敏号码。原生端在登录完成后做非阻断解释并引导到设置验证新号，H5 同步消费契约；显式设置换绑仍验证新号码，`PHONE_TAKEN` 保持不变。
- **冲突与审计不再含糊**：旧微信关联逻辑不再吞掉所有异常；可识别的 openid/unionid 唯一键竞争返回 409 `WECHAT_ACCOUNT_CONFLICT`，真实数据库故障继续抛出。显式换绑成功审计同时记录新号和旧号的脱敏值，便于后续追溯。
- **遗留策略**：历史日志只有脱敏号，且手机号存在运营商回收风险，因此不自动复原旧号、不建立永久占号；需要恢复时按微信身份与当前号码验证人工处理。后续若真实量级扩大，再单独设计有验证状态和释放策略的凭证历史表。

### 2026-08-14 · 海报双路线预发与微信开发版 0.2.33 验收完成 · 影响面：预发部署、微信开发版、真实方向样例与端到端验收

- **预发基线**：海报双路线、免费改字复用、六个真实方向样例和真机可读方向卡已部署到预发 `795a9c1`；开发者工具问题面板为 0，标准路线从表单、10 钻扣费、worker 到成品页已真实跑通，且只产生 `poster_png`、没有主视觉供应商资产。
- **开发版已上传**：`0.2.33` 已通过正式发布守卫上传到 AppID `wx810ebe6dfef8e75f`，总包 2,278,938 B；构建 API 固定为 `https://wxapi.aibuzz.cn/api_preprod`，仅供次日真机验收，未提交审核或发布。

### 2026-08-14 · 微信开发者工具 TypeScript 诊断归零 · 影响面：app tsconfig、H5 图标与 mock 文案替换、开发者工具代码质量面板

- **兼容内置语言服务**：小程序侧 `tsconfig` 从 ES2021 收回到微信开发者工具 TypeScript 4.1.2 能识别的 ES2020，并移除该版本不支持的 `moduleDetection`；两处 `replaceAll` 改为等价的 `split/join`。不改变运行结果，消除命令行全绿但开发者工具常驻 2 个配置错误、进而掩盖真实问题的噪声。

### 2026-08-14 · 海报方向选择真机可读性与录音声明校正 · 影响面：原生微信/H5 海报确认页与换方向面板、原生 app.json、开发者工具告警与回归守卫

- **方向样例不再挤成三列**：确认页与收费「换方向」面板统一改成横向 3:4 大缩略图卡，一屏保留约两张半作为可滑提示；名称、方向说明与「AI 演绎非本人」提示提升到真机可读字号，真实样例不再被正方形裁切。
- **移除无效录音声明**：微信官方当前 `app.json.permission` 只支持 `scope.userLocation`，原 `scope.record` 会被开发者工具明确报 invalid。录音仍在用户主动点击后走 `getSetting/authorize`，用途在小程序管理后台《用户隐私保护指引》申报；新增原生守卫防无效配置和三列小卡回归。

### 2026-08-14 · 海报双路线合并前复审补漏：操作类型、样例完整性、评审指标与换方向刷新 · 影响面：CreativeJob request 快照、worker 成本闸、方向样例存储/发布、Prometheus、小程序任务详情与回归测试

- **计费动作不再靠扣费时间猜**：`requestJson.operation=create|revise|regenerate` 成为 worker 的显式真值。不限量用户和运营把高级档定为 0 时都可能 `chargedAt=null`，但 regenerate 仍须重新调用图片供应商；只有 operation=revise 才走免费复用硬闸。存量在途单按父链来源资产、幂等键前缀与名义成本兼容推断。零价任务不再伪造 `chargedAt` 或进入退款语义。
- **方向样例全链补完整性闸**：生成草稿除 brief 档位/方向外，还核对 `resultJson.aiMode/visualAssetId/degraded/directionKey` 的实际交付路线；上传或落 key 任一步失败都会补偿删除对象与 draft 行；发布前必须确认非空 key、对象存在且能被 sharp 解码，空 key 永不交给 OSS SDK 签名。样例私有对象带 10 分钟客户端缓存头，与窗口对齐签名 URL 同口径。
- **可观测性与端上死选项**：`junshi_creative_critique_total` 正式进入 `/metrics` 输出与测试 reset；任务详情刷新模板/方向后继续复用 `tier ∩ portrait` 过滤，不会把没有本人照片时必 422 的「本人形象」重新放出来。
- **回归**：新增不限量 regenerate、显式零价 regenerate、历史孤儿 revise、样例实际路线错配、上传失败补偿、空/丢失/损坏样例发布、评审指标导出/reset 与刷新照片门禁用例；专项 72/72、原生守护 71/71、server TypeScript build 通过。

### 2026-08-14 · 海报从“标准/高级”重构为双路线内三种创作方向，并封死免费重生图与跨档降级 · 影响面：shared 契约、CreativeJob/方向样例数据模型、worker 路线与 revise、宣言/看图评审、小程序与 H5 确认/换方向、运营后台、测试与工程文档

- **背景与线上发现**：原产品把价格档位与生成方式混在一起，用户只能看到抽象的“标准/高级”；同时生产只读核查确认 `layoutEngine=ai`、旧 `aiMode=auto`，4 个 standard 任务里 3 个实际带主视觉，说明标准价任务会机会式调用图片供应商。代码审计还发现默认 AI 排版下 premium 的免费 revise 会重新生图，以及 `layoutEngine=template` 可绕过 premium 的“不降级”保护。这不是单纯换文案，而是路线契约、成本与体验已经漂移。
- **tier 成为唯一生成来源契约**：standard 对外名「创意排版」，AI/模板/回落全路径只走 graphic、零图片供应商；premium 对外名「主视觉大片」，必须生成或复用全幅无文字主视觉，AI 与模板两种排版引擎下都不得降为纯排版交付，失败走既有重试与幂等退款。`layoutEngine` 只管排版，旧 `aiMode` 配置、后台旋钮与配置契约退役；图片熔断只由 `visual.enabled` 控制。standard 的 `CreativeJob.provider` 不再因系统“配了供应商”而误记成本。
- **免费改字资损修复**：revise 沿版本链解析并钉死 `sourceVisualAssetId/styleKey/subject`，AI 与模板排版都只读取原主视觉真实字节，不再重跑图片供应商或重新抽风格；源文件缺失时返回 `SOURCE_VISUAL_MISSING`，引导用户走收费 regenerate。换创作方向沿用 regenerate，按目标档位重新计费。
- **六种创作方向与正向美术指导**：创意排版含「强标题视觉 / 品牌图形 / 本人形象」，主视觉大片含「人物意象 / 产品大片 / 场景叙事」。方向不是质量等级，而是可理解的视觉母题；`directions.ts` 将母题、构图骨架、密度与 premium 风格子集注入 manifesto/canvas prompt。本人形象要求真实 portrait；人物意象明确为 AI 演绎非本人。既有反 AI-slop 负向清单保持不动。
- **审美闭环可控增强**：`visualCritique` 从自由文本升级为结构化 `pass/needsRebuild/rebuildReason/notes`。只有明确缺少视觉主角且仍有预算才在既有最多 3 次 HTML 调用内重构一次；不加轮次、不无限循环，重构引入机器违规即退回旧的干净版。`resultJson.rebuildTriggered/directionKey` 留痕。
- **真实缩略图资产管线**：新增不绑定用户/租户的 `CreativeDirectionSample`。运营只能从已成功任务的 `poster_png` 复制草稿，确认路线与方向后审核发布；同方向新发布自动归档旧样例，`/creative/status.directions[].previewUrl` 只下发 published 真实成品。运营后台补生成/预览/发布，C 端确认页与收费“换方向”面板显示三方向缩略图；未发布时诚实显示「样例待发布」，不再依赖小程序包内不存在的死图片。
- **方向选择的两处死路补齐**：① `CreativeJobView` 增 `hasPortrait`（只下发布尔事实、不下发 assetId，素材本体仍不进视图），详情页「换方向」按 `tier ∩ (!requiresPortrait || hasPortrait)` 过滤——此前只按 tier 过滤，给没传照片的单也摆出「本人形象」，选中提交必 422 而那页没有上传入口。② 确认页方向不再恒钉 tier 第一项：本人照片**刚选定**时自动切到「本人形象」并给一句轻提示，清除照片（或切到主视觉大片）时回落该 tier 第一项；只在这两个时刻拨，用户之后手动改选一律尊重。修掉「传了照片却停在强标题视觉」——那条 art direction 要求视觉主角是主标题本身，和 `{{PORTRAIT_URL}}` 在同一张画面里互相打架，服务端 `defaultDirectionKey` 的 hasPortrait 分支也因此成了死代码。
- **验证**：新增 `creativeDirectionSamples.test.ts`，并补 tier 在 AI/template 两种排版引擎、premium 不降级、standard 零生图、premium revise 真实主视觉复用、结构化评审、单次重构与违规回退等回归。server 全量 **1674/1674** 后，新增“资产行存在但文件丢失”守卫并专项 **37/37**；app 原生 **165/165** + H5/共享层 **103/103**、admin **76/76** 全绿。
- **上线前审查修复（同日，8 角度审查 + 逐条对抗验证后落码）**：① 存量在途单兼容——`loadJobExecutionInput` 补 `directionKey` 归一（按 brief 自身 tier/scene/portrait 推默认方向），`directionFor` 对未知 key 不再裸下标，改动前建的 pending 单不会在宣言阶段崩掉（premium 老单原本会失败退款、standard 老单会静默降模板）；② `aiMode` 旧值兼容读——payload 残留 `aiMode='graphic'`（运营熔断锁）视同 `visual.enabled=false`，运营下次保存配置旧字段自然消失；③ worker 侧免费单硬闸——`parentJobId` 非空且未扣费的单在两条排版路径上都禁调图片供应商（在途老 revise 单可绕过建单侧闸门，防线必须收在 worker）；④ 方向样例安全——公开取图路由只发 `published`（样例源自真实客户成品），id 从手搓时间戳+`Math.random` 改回 cuid，后台预览 draft 走带管理鉴权的专用路由；⑤ 样例性能——方向清单 60s 进程缓存（发布/生成即失效）、签名 URL 按 10 分钟窗口对齐（同窗口逐字节相同，小程序图片缓存能命中）、入库时 sharp 缩短边 360（原 1080×1440 原图直发 124px 宫格）；⑥ 看图评审解析宽收严出——剥导语/围栏、布尔字符串收编、缺 `needsRebuild` 默认 false、缺 `rebuildReason` 降级保留 notes 而非整份丢弃，解析失败在 metrics 里独立记 `unparsed`（与「没配 provider」分桶）；⑦ 机会式重构补两条准入——首版产物就干净、且重构后至少剩一轮补救（原实现修复轮出的干净图也能触发、重构可落在最后一轮白烧）；⑧ 恢复 premium 终态退款断言（原唯一断言随 `describe.skip` 停用且类型已烂，整段删除并在活跃套件重写：扣 25 → 耗尽重试 → failed + refundedAt + 零资产）。修复后全量：server **1693/1693（零 skip）**、app **268/268**、admin build 通过，`tsc` 三端无错。server build、生产 server 模式原生小程序构建、H5 server 构建、admin build + `lint:ui` 与 `git diff --check` 通过；H5 仅保留仓库既有的 bundle/font 体积警告。

### 2026-08-13 · 新增单次购买增购包（算力/钻石），档位由运营后台自建 · 影响面：server 计费与 SKU 体系、运营后台单次付费视图、小程序算力明细页与异常屏、shared 契约、部署需 db push

- **SKU 体系扩两种 kind**：`credits`（钻石增购包）、`quota`（算力增购包），数量放 `Sku.metaJson.amount`（沿 storage 包 `metaJson.bytes` 先例，不加列）。下单/入账/退款复用既有 PaymentOrder 幂等底座与 metaJson 快照——运营改数量只影响新订单。
- **算力包永久有效直到用完（pack-in-balance）**：`TokenWallet` 加 `packBalance` 列（纯加列带默认值，**部署带 `cd server && npm run db:push`**）；pack 并在同一 `balance` 里，扣费热路径零改动，剩余按 `packRemainingOf` 派生（先吃月度后吃 pack）。保 pack 的同步点：跨周期重置、过期冻结、`setQuota` 硬覆盖、套餐退款回退（`revokePlanEntitlement` 两处原会把单独买的 pack 抹掉，已修）、admin `restore-plan`。用量 % 只算月度；月度用满但 pack>0 不报 exhausted。
- **钻石包与套餐赠送合池**（流水 reason 标来源）；**不限量余额（-1）用户禁买**：下单口 409 `CREDITS_UNLIMITED`、入账兜底跳过发放（审计 `skippedUnlimited`），防 `grantCredits` 把不限量降成有限值。
- **退款按实际发放量**：增购包 `SkuEntitlement.quantity` 记实际发放量（跳过发放=0），`revokeOrderGrant` 以 entitlement 量回收、快照量兜底；quota 包只追回未消耗部分（`revokeQuotaPack`），credits 包沿保守口径 `min(余额, 发放量)`。
- **运营后台自建档**（对外定价归运营不归代码，不进 seedConfig/sync）：新增 `POST /admin/skus`（仅 credits/quota，key 服务端生成，0 元拒建）、`PATCH` 扩 `amount`（仅增购包）、`DELETE`（有订单 409 `SKU_IN_USE` 引导停用），全部 requireSuper+审计；「单次付费」视图支持建档表单/数量编辑/删除，读失败与空态分离（ViewState）。`token-quota-detail` 增 `packBalance`。
- **端上**：算力明细页新增增购区块（复用 PaySheet mode='sku'，H5+weapp-native 双端镜像；游客走动作级登录门；`creditBalance<0` 隐藏钻石包）、月度进度下展示「增购算力剩余」（`/me` 新增 `tokenQuota.packRemaining`/`usage.packRemaining`）；异常屏 `power`「去购买算力」接到算力明细页；PC 主公区只展示+引导回手机端。
- **契约**：`SkuKind` 扩两值、`SkuView.amount`、`AdminSku(.amount)/AdminSkuUpdate/AdminSkuCreate`、`TokenQuotaView.packRemaining`、`PublicUsageView.packRemaining`。
- **验证**：server 全量 1578 例全绿（新增 `test/skuPacks.test.ts` 26 例：合池入账、钱包首建快照、跨期保 pack、续费/过期保 pack、部分消耗退款、快照量入账、不限量禁售/兜底/退款不追扣、admin CRUD 守卫、usageView 口径）+ tsc 绿；admin lint:ui/tsc/vite 绿；app weapp/h5/pc 三端构建绿 + 原生 mock 测试断言补增购包；H5 mock 截图级实测购买/余额/过滤链路。

### 2026-08-13 · 海报设计师换成真正的设计 skill；确认页从填表改成「看设计说明 + 选档位」 · 影响面：海报设计师提示词、需求单预填、确认页信息架构

- **提示词整份重写**（`POSTER_DESIGNER_PROMPT`，**不是在 seed 模板上打补丁**）。旧版只讲流程不讲手艺——模型知道该问什么，但不知道什么样的海报算好。新版写进三样东西：
  - **三秒法则**作为总纲：路过的人给三秒，必须接住「讲什么 / 跟我有关吗 / 我该做什么」。由此推出「一张海报只讲一件事」与「删是设计动作，不是妥协」。
  - **五条通用设计原则落到可执行口径**（抽象原则模型执行不了）：对齐＝视觉对齐优先于数学对齐；分组＝组内间距必须明显小于组间间距（比加分割线管用）；识别性＝缩略图大小下主标题仍可读、层级靠字号级差不靠加粗加色；颜色＝一主一辅一强调、强调色只用在最该被看见的那一处；风格统一＝整张图只有一套形状语言。
  - **替客户挡坑清单**（真实客户一定会提、模型不预先知道就会照做）：都放上去等于一条没说 / logo 只需被认出不需被看见 / 空是花钱买的 / 行动路径只留一条 / 大面积高饱和会压掉所有信息。
  - 另含文案手艺：主标题 12 字内、动词开头、说结果不说品类；卖点三条必须不同维度。以及一条硬规矩：**绝不问客户「想要什么风格」**——问了只会得到「高端大气上档次」。
- **新增 `PosterBriefDraft.designNote`**：抽取时顺带产出 2–3 句「这张海报会长什么样」，写作要求同样按五条原则来。**抽不出就不下发这个键**（不是空串）——空串与键不存在对前端是两种行为，`showForm` 初值直接由它决定。上限 240 字。
- **确认页信息架构重排**：设计说明卡 → 档位选择 → 「这些细节要改吗」→ 折叠的表单。档位从「画面长什么样」里搬到主视图——它是用户在本页做的主要决定，不该埋在折叠段里。抽不出说明时表单自动摊开，不会留一片空白。
- 测试：server 1632 全绿。designNote 的 240 字截断走**真实抽取分支**验证（`AI_ALLOW_REAL_PROVIDER=1` + stub fetch，仓库既有手法），不是单测私有函数；另实测 `DRAFT_SYS` 加长后五条原则标记与尾部 JSON 契约完整送达、首次即解析成功。⚠️ 后者只证明**管道扛得住这个长度**，证明不了真实模型不会在更长提示词里走神——`fetch` 被拦在模型之前，这一点在密封测试里无法验证。

### 2026-08-13 · 海报设计师不再产出方案报告：改成短对话问需求，brief 从整段对话抽 · 影响面：海报设计师提示词与产出形态、出图入口、需求单预填、确认页配色

- **拿掉方案报告**：poster 的 `deliverableKey` 置空。此前它配着 `'海报设计'` 且 `skillsConfig` 没写 `deliverableMode:'on-demand'`，于是 `willDeliver` 恒为真——用户第一句「帮我做个营销海报」就吐出一整份带「军师 敬上」「下一步 save_to_library / export_pdf」的结构化报告卡，跟总军师一模一样。海报是**图**不是文档。⚠️ 别再配回去：`outputIntent` 的 `OUTPUT_NOUN` 白名单含「海报」，哪怕改成 on-demand，「帮我做个海报」也会命中报告意图照样出卡。
- **提示词重写**（`POSTER_DESIGNER_PROMPT`，不再走 `creativePrompt()` 模板）：砍掉总军师的通用商业顾问前缀与报告式产出要求；改成只问四件事（要促成什么 / 给谁看 / 最大那句话 / 行动那句话）、一次最多问两个、客户答不上来时替他拟选项、视觉气质由设计师提议而不是反问客户。手艺判断（层级 / 留白 / 克制 / 密度 / 文字即图形）移植自 `creative/canvas-design/SKILL.upstream.md`，与服务端出图链路同源。
- **brief 改从整段对话抽**：`buildPosterBriefDraft` 不再要求 `messageId` + `role='report'`，改为 `resolveDraftSession` + `loadConversationText`（末尾 24 条、6000 字上限、按时间正序）。抽取提示词补两条口径：客户改过主意以**最后一次**为准；设计师替客户拟的措辞若无反对视为已确认。无上下文 → 回空草稿 `{brief:{}}`，不再 422。**归属校验对 sessionId 与 messageId 两个分支都做**（越权用例带对照组钉死）。
- **出图入口换宿主**：报告卡没了，改为海报会话内输入框上方常驻一条；只带 sessionId。还没发过第一句时拦住——那时对话是空的，抽出来必然是空表。
- **确认页配色**：档位/版式的选中态原先只把背景换成 `--surface-2`，与米白页面底明度差极小，叠上 accent 描边后重点色与背景糊成一片。改为**不用背景色**：2px 重点色描边 + 标题转重点色，重点色只落在线与字上。
- **档位对比图位**：两档各留一张**固定模板图**（`/assets/tier/{standard,premium}.jpg`），说明两档差异，不是每次生成的预览。图未就位时 `binderror` 收起该图退化成纯文字，不留破图框；补图进包即生效，代码不用再动。
- 测试：server 1628 全绿（新增跨用户越权 sessionId + 空会话 / 只有 user 消息 / 超长会话三条边界）；app 140 + native 103 全绿。两条钉死旧契约的用例已改为钉新契约（headline 不再兜成果标题、越权与缺参一律 200 + 空草稿并用 deepEqual 兜住字段泄漏）。

### 2026-08-13 · 计费拆成两条轴：对话走 token、产出物按「技能×规格」走钻石 · 影响面：全部智能体的对话计费、海报定价存放位置、运营后台计费编辑、对话页计费提示

- **对话轴**：所有对话一律扣月度 token 额度 × `Agent.billingRatio`。`Agent.meterUnit` 就此**不再参与任何计费判定**（三处扣费点：`sessions.ts` 同步与流式、`generationRequest.ts`）。旧行为是 `meterUnit='image'` 的智能体按**对话轮次**扣钻——线上 poster 8 钻/轮、ip 3 钻/轮且完全不吃 token，聊 5 轮 40 钻，而成品图在另一条链路上另收一次。`diamondCost` 恒为 0；`reserveCredits(…0…)` 在 credits.ts 里是显式空操作，下游结算/退款/余额回显形状不变。
- **产出轴**：新增 `services/artifactPricing.ts`，钻石价按 **`技能 key × 规格`** 存（FeatureFlag 行 `artifact-pricing`）。刻意不挂 agent：同一个 `canvas_design` 被多个军师用时，价必须是同一个，否则同一张海报在不同入口卖不同价。
- **回退链三层**：产出物价格表 → `creative-poster` 旧价字段 → 代码默认常量；后台改价**只写价格表**，旧字段只读不写（迁移期安全绳，跟着写就等于没有）。`artifactPrice()` 未配置返回 `null` 不是 `0`，回退用 `??` 不用 `||`——0 是"免费"的明确业务含义。
- **后台修掉一个挡住需求的 bug**：`AgentDetailPanel` 保存时 `nextRatio = meterUnit === 'text' ? ratio : 1`，即只要计费单位是「图片」，倍率在保存的瞬间被强制打回 1——而 poster/ip 正好都是 image，**「海报对话设成 5 倍」在旧代码下根本存不进去**。现在倍率对所有智能体生效，「计费单位」标注为已废弃并写清新口径。
- **计费提示**：对话页标题行显示「额度 N 倍」（只在 >1 时出现）。刻意不放锦囊卡面——那条「不卖、不标价」的分发铁律不破；H5 智库页的倍率提示去掉了 `meterUnit !== 'image'` 这个过滤（否则库里仍是 image 的军师会把自己的倍率藏起来）。
- **待运营执行**（代码已不读 meterUnit，但库里的值会误导下一个人）：poster/ip 改 `free / price=0 / meterUnit=text` 并设好 `billingRatio`；copy/promo/shortvideo 的 unlock 解锁费按「启用不收费」改成 free。
- 测试：新增 `server/test/billingArtifactPricing.test.ts`（25 条：价格表纯函数、三层回退、配 0 不被打回、改价不动旧字段、durable 建单里 `creditReserved=0`/`quotaReserved>0` 的字段级证据）；`integration.test.ts` 的 V7 从断言旧行为改为断言新行为并加强（补「单价非零」前提 + `tokenQuota` 非空）。server 1624 全绿，app 140 + native 103 + admin build 通过。

### 2026-08-13 · 内联 SVG 的 data URI 被静态审计误杀（标准档回落模板的主因） · 影响面：AI 排版引擎成品率与画面密度

- `canvasSanitize.allowedUrl` 的允许规则写成 `^data:image/(...);`，媒体类型后面**钉死了分号**。RFC 2397 里 `;base64` 是可选的，非 base64 的内联 SVG（`data:image/svg+xml,%3Csvg...`，CSS 里最常见、比 base64 短得多）走的是逗号，于是被整份打回。改成 `[;,]`。
- 这条与系统提示词**直接矛盾**：提示词第 5 条写着「你自己写的 data:image URI（如内联 SVG）」是合法来源。模型照做 → 连挂三轮 → 静默回落模板，任务仍是绿的。属「不可观测的降级」那一类。
- 预发同一份 brief 实测（真实模型，标准档）：**修前 5 次挂 4 次**（2 次死于本条，2 次为模型侧 `out_of_bounds`）；**修后 4 次成功 3 次**，唯一失败是 `text_overlap`。画面密度同时明显回升（成品 PNG 从 ~154KB 到 750KB–1.4MB，四角裁切标记 / 侧边竖排标注 / 点阵纹理这类靠内联 SVG 的细节回来了）。
- 放行的同时补一道闸：百分号编码会把 `<script>` 藏成 `%3Cscript`，文档级 `<script>` 正则看不见它——对 `svg+xml` 先 `decodeURIComponent` 再查脚本 / `on*` / `javascript:` / `foreignObject`，解码失败按有问题处理。渲染层的 `javaScriptEnabled:false` 与请求拦截白名单仍是后两道。
- 遗留（未修，模型侧版面问题）：`text_overlap` / `out_of_bounds` 在 3 轮回喂后仍偶发——回喂带了精确 selector 与实测数值，但模型倾向保留同一套构图去微调，改不动根因。下一步是让 `fixDirective` 对重叠给出**结构性**指令（拆到不同垂直区间 / 删掉装饰性数字层），而不是继续加轮次。

### 2026-08-12 · 锦囊改为游客不可见（个人私产页口径统一） · 影响面：锦囊页游客态

- 锦囊装的是「军师替你出的成品」，游客本来只能看到一排空架子与零计数的宫格。改为整页一屏登录引导，与图籍同一口径；游客态不取任何数（连 `/agents` 都不请求，少一次请求）。
- **登录门铁律仍然守住**：微信整改要求的是「不得强制登录才能使用」，主线仍留给游客——问策本地开场、发送才登录；战局有游客引导空态。个人私产页（锦囊 / 图籍）要求登录不属于强制注册。
- 实拍核对游客态与登录态；守护测试 64 条全绿、mock 编译通过。

### 2026-08-12 · 兵器挂军令：绑定改由拆军令那一轮 LLM 产生（1:1，不再按位置凑） · 影响面：shared 契约、CasefileOrder 表、拆军令提示词、战局页兵器条

评审确认「按方案 A 做」。核心变化是**绑定的产生时机**：

- **为什么不能在方案轮绑**：军令文案不是方案里的 `orders[]` 原文——`structureOrders` 会再跑一轮 LLM 把方案重新拆成军令并改写文案。所以「处方指向 orders 下标」这条路对不上号。改为在**拆军令的同一轮**里让模型顺带从【可开方工具表】选一个 `toolKey`：同一次调用既产出军令文案又选工具，绑定天生 1:1。
- **契约（SSOT 先行）**：`shared/contracts.d.ts` 新增 `OrderWeapon`（key/name/line/kind/appId/path），`OrderStructuredFields.weapon?`。展示物料一律服务端填、模型只发 key——文案与定价口径归运营，工具停用后立刻不再下发。
- **服务端**：`CasefileOrder.toolKey` 新列（nullable，`db push` 加列）；`ordersSystem()` 按 `toolMenuLines()` 注入工具表（与开处方共用同一份白名单，两处不许各自维护）；落库前过 `toolWhitelist()`，表外 key 丢弃；`casefileView` 读时 `resolveWeapons()` 解析——停用/改名立刻生效，`external` 缺 `appId` 不下发（免得端上出一个点了没反应的卡）。
- **端上**：战局页兵器条改认 `order.weapon`，删掉「第 N 条处方贴第 N 条军令」的位置拼接（那是展示层凑数：处方讲的问题和军令可能毫不相干）。点击按 `weapon.kind` 分流——`agent` 进这位军师的对话并带上军令原文当开场，`external` 走 `navigateToMiniProgram`。处方仍保留为军令之后的独立兵器条（问题导向），且已作为某条军令兵器出现的工具不再重复列。mock 同步给出 `weapon` 字段，否则本地永远走不到这条分支。
- 守护测试：server 新增 `test/orderWeapon.test.ts`（5 例：agent/external 解析、停用与缺配置不下发、表外 key 丢弃、工具表注入）；小程序侧新增四条断言挡「按位置拼」回退。
- 验证：server 全量 1590/1590（带 `.env.test`）、`tsc --noEmit`；小程序 64 条守护测试全绿、mock 编译通过。
- 仍未做：对话兵器卡 `ChatReply.weapon`（下一期，注意不能走尾部围栏，会被 ask 的兜底解析截住）。

### 2026-08-12 · 按重构 review 评审补做：时运回主流程、写脚本、已办限量、复盘红点、过载闸豁免 · 影响面：战局页、store 角标、server 过载闸与 aidrama 网关

评审意见来自飞书 review 文档的 9 条评论，逐条落地：

- **命盘 / 时运回主流程**：只留主公菜单「藏太深不好找」。战局三势行下加一行时运条（本月攻守 + 拐点月，右侧入命盘报告，整条点进天时日历），`fortuneOn` 时常驻，未录生辰给引导；主公菜单两行保留，两个入口并存。命理仍只调节奏、不参与经营结论。
- **补回「帮我写脚本」**：原在点兵横滑卡组上，随卡组被砍。改挂在待执行军令卡上（与兵器条并列的次级动词），带该条军令原文进 IP 军师对话。「让军师出新方案」按评审意见不补。
- **已办军令限量**：当天已办最多内联 3 条，其余与历史日期收进归档行（可展开）；展开/收起只切本地视图，不重新取数（派生素材放 `this`，由 `applyOrderView` 单点组装）。
- **复盘红点接上产出方**：`custom-tab-bar` 一直在消费 `reviewDue`，但小程序侧从来没有产出方（只有 H5 的 `store.ts` 有），红点从不亮、此前把索引 2→1 是空操作。现在 `services/store.js` 按与 H5 同源的判据产出（账本取到过 + 今日未复盘 + 已过 21:00，15 秒节流 + 单飞 + 失败静默），`syncTabBar` 下发，战局页 onShow 触发拉取。
- **`/api/video/*` 纳入过载闸豁免**：它是到 aidrama 的同步 BFF 代理（上游预算 60s），此前漏在 `isLongRunning` 名单外；作品页升成一级 tab 后每次进入都打一次，上游一慢就能把 `MAX_IN_FLIGHT=200` 的在途槽位耗光、连带把无关快接口打成 503。同时对齐超时：`aidramaJson` 支持 per-call `timeoutCapMs`（只收紧不放大全局预算），`/video/works` 取 10s，端上对应 12s——服务端先于端上放手，槽位及时释放。新增 `test/overloadGateExempt.test.ts` 钉住豁免与超时关系。
- 验证：server 全量单测 1583/1583（带 `.env.test`）、`tsc --noEmit` 通过；小程序守护测试 64 条全绿、mock 编译通过。
- 评审中标记「暂记 TODO」的一项（EcoTool 外跳工具在原生端无 `navigateToMiniProgram` 渲染器）保留在 §13，理由是目前还没有真实的外部小程序。

### 2026-08-12 · 新增高级海报档（图片大模型出主视觉）+ 供应商方言 · 影响面：海报定价与产物形态、图片供应商配置、小程序确认页、运营后台

- 新增**档位** `PosterBrief.tier`（`standard` | `premium`，缺省 standard，老客户端不带这个字段行为一字不变）。高级档先由图片大模型（Seedream / GPT Image）出**全幅无文字主视觉**，再由渲染器排中文/Logo/二维码。**不是**让图片模型把整张海报连字画出来——§4.1 原则未变。
- 高级档三条不变式：不可用一律 **422 而非静默降标准**（`PREMIUM_UNAVAILABLE`；可用性判断 `premiumTierAvailable()` 一处实现，同时供 `/creative/status` 的 `premiumAvailable` 与建单闸门）；**与本人照片互斥且在建单时就拦**（`PREMIUM_PORTRAIT_CONFLICT`，不先扣钱再退）；**失败不降级交付**——photo 链走不通 / AI 引擎未产出 → 整单失败 + 全额退款（`PREMIUM_VISUAL_FAILED`），与标准档的三层回落链刻意相反。
- 定价独立：`premiumPricePerPoster` 默认 25 钻（不是倍率——倍率会在改标准价时把高级价带偏），`priceForTier()` 是唯一口径，create/regenerate 共用，revise 不计费不设门禁。
- **图片供应商方言** `visual.dialect`：`ark_seedream` 强制 `watermark:false`（方舟默认加水印，且该字段刻意不接受 `extraParams` 覆盖）+ 原生 `negative_prompt` + `optimize_prompt:false`；`gpt_image` 绝不发 `response_format`（gpt-image-1 收到直接 400）；`openai` 保持原行为。`buildVisualBody()` 是纯函数，三家差异由单测钉死。
- **主视觉尺寸写入口校验**（`assertVisualSize`，宽高比须在 0.6–0.9）：⚠️ 生产实况是 `1440x2560`（9:16）而画布是 3:4，**每张影像主导海报都在被上下裁掉一大截且完全静默**（渲染成功、任务全绿、图是坏的）；同时 `extraParams.size='2K'` 从未生效（显式 `size` 覆盖它）。缺省值 `1024x1024` → `1440x1920`。此项需运营在后台改一次，代码不代改线上配置。
- 三端同步：运营后台加两档单价与方言选择器（含那三条差异的说明）；小程序 H5 与原生确认页加档位选择（`premiumAvailable` 为假时整块隐藏），两端 mock 同契约。
- 测试：server 1583 例、app 108+103 例、admin 75 例全绿；新增高级档门禁/定价/status 下发、`buildVisualBody` 三方言、`assertVisualSize`、`normalizeTier`、路线强制与「高级档失败不降级交付」等用例。
- **预发真调 Seedream 验证过的两件事**：① 方言适配器接得通 —— 主视觉 27s、1728×2304、无水印、画面内无文字、顶部留白正好落在排版安全区；② 高级档宣言**不能给模型选路线** —— 实测它会自选 graphic 且 subject 留空，导致一张已付高级价的单在路线归一处直接判失败。已改成 `forcePhoto`：不给选择、只给要求（mode 固定 photo，styleKey/subject 不许空），门禁与失败退款仍是兜底。
- **HTML 轮关掉思考**（实测后定）：线上是 adaptive 档，`max_tokens` 管的是「思考 + 正文」总量，实测出现「接口成功返回、正文是空串」→ 引擎判「模型不可用」→ 整单回落模板，**全程无异常无日志**。同时 `rawText` 开思考时改用 `chatMaxTokens` 换算净正文预算（provider 的 `maxTokensForThinking` 只在 `enabled` 档加预留，adaptive 原样返回）——海报虽已关思考，这条对未来任何开思考的 raw 调用方仍成立。思考也没换来质量：同一提示词「关 42.6s→9416 字符 / 开 37.6s→7724 字符」。
- **已按授权订正生产配置**：`visual.size` `1440x2560`（9:16）→ `1728x2304`；删掉从未生效的 `extraParams.size='2K'`（请求体里显式 size 覆盖它），`extraParams.watermark` 保留。生产开关此前已是开启状态、Seedream 也早已配好。

### 2026-08-12 · 海报 AI 排版引擎补上「看图打磨」闭环 · 影响面：成品图画质、创作成本与时延、LLM 网关参数、可观测性

- 补上此前缺失的一环：整条链路**没有任何环节在评审审美**——`canvasMeasure` 量的是越界/重叠/字号这类事故，审美只由模型盲写那一次决定。新增 `services/creative/visualCritique.ts`：把渲染出的 PNG 交回模型做艺术总监评审，产出「判定 + 最多 5 条具体意见」逐条回喂；**打磨轮本身也带着那张图发出去**，让作者看见自己画成了什么样。
- 评审是**顾问不是闸门**：调用失败或判定解析不出来一律按「没有评审」继续，退回 2026-07-29 的老行为（无条件打磨一轮即交），绝不让一单因评审失灵而失败。评审判定也**不能跳过**那一轮无条件打磨——首轮判达标也照打，否则等于用一个宽松的评委退化既有行为。
- 预算随之上调：HTML 轮次 3 → 4（`MAX_HTML_CALLS`），看图 ≤2 次（`MAX_VISION_CALLS`，独立计数），整段 180s → 300s（`AI_ENGINE_BUDGET_MS`，仍稳在 `STALE_RUNNING_MS` 10 分钟内），单次 HTML 产出预算 6000 → 12000 token。**单次渲染超时改取 `min(后台 timeoutMs, 引擎剩余预算)`**，堵住「渲染超时配到 480s 就能顶穿 sweep 判卡死阈值 → 同一单跑两遍出两张资产」这条既有隐患。
- `gateway.completeText` / `rawText` 新增两个**缺省关**的可选参数 `images` 与 `allowThinking`（两端 provider 的 raw 出口本就支持图片，只是网关没透出来）。海报创作与打磨显式开启思考；依赖尾部格式约定的调用方（ask 块那类）不得开启，既有辅助抽取行为一字未变。
- 创作提示词新增「反廉价清单」负向约束（卡里套卡 / 均匀铺满 / 处处居中 / 强调手法叠加 / box-shadow 浮起来的卡片 / 纯平色块），管的是量测器量不出来、却一眼露怯的那类特征。
- 新增指标 `junshi_creative_critique_total{verdict=pass|revise|unavailable}`，`unavailable` 的斜率即「看图打磨在生产悄悄失效」的告警信号；留痕另加 `resultJson.visualCritiques` / `critiquePassed`。
- **预发实测抓出一条既有隐患：海报 LLM 调用此前走全局 `OPENAI_TIMEOUT_MS=60000`**（生产同值），而一整页手写 HTML/CSS 开了思考、上万 token 产出、打磨轮还带一张成品图作输入，根本跑不进 60s → `completeText` 返回 null → 引擎判「模型调用失败」→ 整单回落模板。**画质最高的那条路径被一个与画质无关的全局旋钮悄悄掐死，现象只是「图变模板了」。** 现在 `completeText` 支持按调用方覆盖 `timeoutMs`（缺省不传 = 老行为，不动全局那 60s——它罩着对话等所有链路）：HTML 轮 `min(150s, 剩余预算)`、评审轮 `min(60s, 剩余预算)`，剩余不足 60s 即不再开新一轮，保证任何一轮都不跨过 deadline。
- 预算随之重算：整段 180s → 360s，HTML 轮次 3 → **3**（曾提到 4，当天实测后改回：单轮挂钟 1–2.5 分钟，第 4 轮在预算里排不下，留着就是不会兑现的承诺），worker 的 `budget()` 下限 30s → 90s（否则 photo 烧穿预算后 graphic 那次重排一轮都开不了，三层回落链的中间那层等于不存在）。最坏 360+90+40+15 ≈ 505s，仍在 `STALE_RUNNING_MS` 10 分钟内。
- **禁止自画二维码**（三方出图对比实锤）：没给二维码素材时，改动前后两版引擎都自己用 SVG 方块阵画了个「像二维码」的图案，扫出来是空的——对外物料上的假码是信任事故。量测器拦不住（`qr_quiet_zone` 只认 `<img data-role="qr">`），只能在提示词里堵，并加守卫用例。
- 测试：`server/test/creativeCanvas.test.ts` 增至 70 例（新增视觉评审解析纯函数组 + 看图打磨闭环组，含「评审不可用 → 完全退回老行为」「首轮达标也不许跳过 second pass」「脏图不请艺术总监看」「按评审改坏了照样退回干净图」「每轮 HTML 调用必须自带超时」五条不变式）；全量 `npm test` 1569 例通过。
- 预发已部署验证（`https://wxapi.aibuzz.cn/api_preprod`）：同一份固定 brief（`test/fixtures/posterBriefs.ts` 的酒店 OTA 场景）跑通旧/新两条闭环并出图对比，新闭环 288s / 3 轮 / 1 次看图，旧闭环 200s / 3 轮。探针为一次性脚本，不建任务、不计费、不入库，跑完已从预发机移除。
### 2026-08-12 · IA 重构合入前全量 review 收口：状态覆盖、登录门、死代码与失效文案 · 影响面：小程序五个 tab 页、军令详情、能力目录页、共享构建守卫

前后端各做了一遍审计（服务端 / shared / admin 本次零改动），修掉的是审计确认、且由本次重构造成或放大的问题：

- **取数失败不再伪装成空态**：战局与图籍的 `loadFailed` 判据从「两条主干都挂」改成「任一挂」（只挂案卷时页面会说「还没有案卷 / 还没有军令」）；锦囊从「三条全挂」改成「任一挂」，且失败时不再同屏渲染「还没有作品」空态卡；**主公补上 `loadFailed` 与重试条**——`/me` 挂掉时整页会退化成「0 案卷 / 尚未开通 / 完整度 0%」，与真实空账号无法区分。
- **loading 期不冒充空态**：战局的「三势还没断 / 还没有军令」、图籍的四处 `stage-empty` 都加 `!loading` 前置；战局 `load()` 补并发闸（onShow 与六处写操作都会触发，原先可叠加发车）。
- **图籍游客态**：原先游客早退后仍渲染假额度卡（`200/200MB`、`0 / 30`）＋「还没放资料进来」，把「未登录」说成「功能还没上线」。现在整页出一屏登录引导；同时补两处漏掉的登录门——`refreshForces`（服务端重算三势并落库，战局侧一直有门，两页口径不一致）与 `deepFirst`（SKU 扣费路径）。
- **锦囊细节**：置灰格取不到 agent 时不再静默失效（给 toast）；登录门 reason 从 `save` 改 `purchase`（本页唯一门禁是启用创意军师=扣费）；三条作品通道加 90 秒缓存，压低对 `/api/video/works`（同步 BFF 代理、未纳入过载闸豁免）的调用频次，正解记 §13。
- **失效跳转与旧 tab 文案**：军令详情 `topics` 动作原本跳「图籍能力中心」——该区块已删，现改指锦囊手艺；`upload` 文案「智库」→「图籍」；`report-card` 与军令详情的「执行页」→「战局」；作品库按钮「去找海报设计师」→「去锦囊挑手艺」（落点已是锦囊）；能力目录页的 `placement` 六处旧 tab 名对齐（该页是主公「已启用的兵器」的落点，直接渲染这些字）。
- **死代码清理**：战局删死字段 `dossierSource` / `pendingDecisions`（随横滑卡组与执行信号删除后无渲染方）；战局 scss 去掉整份 NextStepCard 导入（下一步卡已删，55 行全死）与 `.nsc` / `.ml-go`；图籍去掉三条宿主已删的补丁；**锦囊不再 @use 任何页面级 scss**（原先导入战局 392 行 + 点兵 488 行只命中一个 `.section-label`，已内联）——`pages/pouch/index.wxss` 从 25.6KB 降到 5.7KB，实拍确认视觉零变化。
- **守卫收紧**：服务端路由扫描的正则原先要求引号紧跟 `/`，`server/src/services/wechatSubscribe.ts` 下发的无斜杠 `pages/studio/index` 因此逃过检查；已放宽，并在 §13 记明删 studio 注册前必须先改它。
- 已知未修（记 §13 / H5 文档）：`/api/video/works` 的过载闸豁免与端上 30s vs 上游 60s 超时对齐属服务端改动；`/reports` 无分页；`PATCH /modules/:key` 死路由；H5/PC 侧 21 处 tab 分叉（已排期随 H5 移除）；复盘红点 `reviewDue` 在小程序端从来没有产出方（本次索引 2→1 是空操作）。
- 守护测试 64 条全绿；mock 与 server 双模式编译通过；`npx tsc --noEmit` 通过。

### 2026-08-12 · 补回 IA 收敛时丢掉的两样：创意军师启用链、日/周计划打卡机制 · 影响面：战局军令区、锦囊手艺格、mock 案卷种子

- **创意军师启用链接回**：置灰手艺格原先只跳问策导览，而问策列表明确过滤 `type !== 'creative'`，导致全端再无处启用创意军师——付费链断在这里。现在点置灰格开 `agent-unlock`（登录门在前），启用成功后由 `agentUnlocked` 带进这位军师的对话（第一次仍由军师带着做）。卡面仍不标价，价格只在启用层那一刻出现，守护测试同时锁「卡面无价格」与「启用层可达」。
- **日/周计划恢复**：战局军令区加回 `今日军令 / 本周` 两段（复盘仍在抽屉，不回三段）。周计划重做为打卡机制：**七日连续条**（按日历固定七格，实心=全办完 / 半实=办一半 / 空心=有令未动 / 虚线=当天没出令，今日带光圈）+ 连续复盘天数 + 本周完成 x/y + 按天军令记录（每天带 done/total）。原来的扁平七天列表只能回看，撑不住「别断」的压力。
- **mock 案卷种子补历史**：只种今天的话打卡条六格全虚线，等于看不见机制。现在昨天全办完、前天办一半、三天前有令未动、四天前无令、五天前全办完，四种态一次看全。注意案卷按账号持久化且「经营中」优先用存储真值，走查要看新种子需先清 `junshi.dossier.<userId>`。
- 「下一步」卡（journey）按产品决定不恢复；`api.journey` 在小程序端仍无消费方（见 §13）。
- 守护测试 64 条全绿（含新增的日/周两段与七日条断言）。

### 2026-08-12 · 五 tab UI 走查修复：插画手艺格、战局节奏收敛、图籍新图标、mock 档案开关可点 · 影响面：小程序五个 tab 页、共享 app.scss、底栏图标资产

- **锦囊手艺格接插画**：`app/src/assets/craft/{clip,poster,report,agent}.jpg`（imagegen 生成、裁紧压到 180px/合计 29KB，随 ASSET_ROOT 拷进产物，与生成头像同一条资产路子）。手艺格改「插画贴片 + 名称 + 两行角色 + 计数」，宽高全部写死、标题单行截断、角色行定高两行，长文案不撑卡；置灰格插画去饱和、结构与正常格一致。
- **「最近做的」加缩略图**：海报取 `poster.previewUrl`（600 秒签名，故本页不缓存）、成片取 `thumbnailUrl`，取不到或加载失败（`binderror`）落回该类型插画，不留破图。
- **战局页节奏收敛**：容器改 flex + 统一 gap，直接子元素上下 margin 归零（合并页来自两份 scss，各带 margin 是「间距乱」的根因）；页头留白 22→2px、今日献策压成单行带省略；三势强度条 `margin-top:auto` 贴卡底对齐；无军令时不再单列兵器条（「还没有军令」引导卡下面跟两张兵器卡＝一边说没事做一边推工具），有军令时富余处方最多补 2 张。
- **手动加军令改 showModal**：页内 input 在长滚动页里被键盘顶走焦点（用户反馈「页面跳走了」），改为点按开 editable 弹层。
- **图籍换专属图标**：新增自绘 `codex`（两册线装书 + 装订线 + 封印）替换借用的 `muster`（打勾名册语义是点检不是档案），登记进 `CUSTOM_TAB_ICONS` 并发射十一个主题态 SVG。
- **MOCK 角标变成真开关**：原先 `pointer-events:none` 且钉在状态栏下——位置够不着、事件也被吃掉。改到底栏胶囊上方左侧、28px 命中区、半透明压深；五个 tab 页统一显示当前数据档案并可点切换。
- **问策输入区空白栏**：提示问题 pill 是 fixed 定位不占布局，滚动区却无条件预留 36px，浮岛上方常年悬一条纸色空栏。改为 `.pill-on` 按需预留，判据与 pill 的 `wx:if` 逐字同源并由守护测试锁死。
- **主公老师/班级群未分配占位**：两个 sheet 不再在入口处转跳社群页，未分配时展示占位框、说明与「先去军师社群」；三个 sheet 补 `store.setOverlay`（历史欠账：二维码底下压着一排 tab）。
- **上轮 P2 收口**：五页补底部渐隐遮罩（悬浮胶囊底栏与屏幕底缘之间那条带子会半切内容）、`pointer-events:none` 不吞点击；战局/锦囊/图籍主干取数全失败时给可重试提示条（空态与读失败必须分得开）；锦囊游客态不再摆一排「—」。
- 守护测试 62→64（新增 pill 判据同源、渐隐层与角标可点两条），全绿。

### 2026-08-12 · 五 tab 信息架构重排：战局合并 / 锦囊改作品 / 图籍接家底 · 影响面：小程序全部 tab 页、tabbar/nav/coach 基建、跨页跳转面

- tab 定稿：问策｜战局（沙盘+点兵合并，`pages/home` 吸收 studio 全部执行区块，判断在上军令在下）｜锦囊（新建 `pages/pouch` 作品页）｜图籍（原 thinktank 收窄为资料+数据源）｜主公。`services/tabbar.js`（图标复用：brocade 归锦囊、muster 归图籍）、`nav.js` TAB_ROUTES、`app.json`（pages/tabBar/preloadRule，video 分包预下载改挂 home 与 pouch）、custom-tab-bar 复盘红点索引 2→1 同步。
- 三个能力货架全部拆除（战局关联模块卡、点兵创意 agents 宫格、原锦囊能力中心），分发规则「第一次归军师，第二次起归锦囊」：军令处方条（rx-strip）随执行区迁入战局；锦囊手艺格只亮已用过的，置灰格不标价、点击跳问策军师导览。`/modules` 系接口暂无 UI 消费方（见 §13 TODO）。
- `pages/studio` 降为过渡跳转页（onShow switchTab 战局），接住老分享卡；全仓 10 处 `/pages/studio/index` 跳转按语义改指战局或锦囊。server `journey` 下发的 `'studio'` 语义键在战局页内改为锚点滚动到军令区。
- 图籍页删除能力中心与方案存档两个 segment（方案归锦囊），游客兜底 segment 2→0；深度整理依赖的 `openSkuPurchase`/`waitSkuApplied`/`api.skus` 保留。
- 主公：资产组「作品库」行改指锦囊 tab；系统组模块管理行改口径「已启用的兵器 · 管理与续费」；fortuneOn 时档案组补「天时日历」行（命盘/时运从战局首屏迁出，战局三势 sheet 保留情景入口）；游客菜单「军师能力目录」改指锦囊。
- coach 引导升 v2：STEPS 文案对齐新 tab；键位 v1→v2 + legacyDone 兜底，走完过 v1 的老用户自动补一轮迁移引导，只补一次。
- H5（`app/src/app.config.ts` 等三处）未同步改版，tab 配置自此与小程序分叉——H5 已排期移除，记录见 `docs/H5_REMOVAL_TODO_2026-08-10.md`。

### 2026-08-12 · 明确快出片跨服务器生产拓扑与配置归属 · 影响面：部署说明、环境命名、视频服务运维边界
- 明确 `8.136.36.175` 是军师生产宿主机；其上的 `aistareco-clip-preprod :8081` 是与军师预发配套的“共宿主逻辑预发”，不具备独立预发服务器的物理隔离，但也不能按宿主位置冒充 AIStar 生产。
- 记录当前生产真实链路：`8.136.36.175 / junshi-api` 通过 `https://api.aibuzz.cn` 跨服务器公网调用 `47.98.162.120 / aistareco-server`；预发才走同机 `127.0.0.1:8081`。两台 ECS 实际已在同一 `/20` VPC，目标应改为私网回源并保留两机资源隔离。
- 记录容量边界：军师宿主为 4 核 / 7.3 GiB、无 Swap、可用内存约 1.4 GiB，现有 Clip 预发 Java 常驻约 644 MiB；当前不应再叠加 Clip 生产与 FFmpeg 峰值负载。
- 补齐配置边界：军师 BFF 持有接入、用户/积分、审核、脚本 AI、微信通知和审计配置；AIStar Clip 持有 clip 数据、石榴供应商、渲染/质检/存储及其运行参数。小程序不持有服务端密钥，两边只成对配置 service token。

### 2026-08-12 · 测试阶段允许生产素材审核双开关旁路 · 影响面：快出片素材上传、启动护栏、审计与生产配置

- `CLIP_MEDIA_MODERATION_BYPASS=true` 在 production 不再单独生效；必须同时显式设置 `CLIP_MEDIA_MODERATION_ALLOW_PRODUCTION=true`，避免历史或误配值静默放开。
- 临时放开只跳过外部图片/视频/语音机审，MIME、大小和后续 AIStar ffprobe 质量门不变；每个素材仍写 `user.video.media.moderation.bypassed`，production 的 provider 标为 `operator-bypass`。
- 正式媒体机审接入后必须同时关闭两个开关；该测试旁路不代表审核、备案或发布合规完成。
- 已部署生产 `ae99c3e` 并打开双开关：服务 active、`NRestarts=0`，公网 health/运营后台/H5 源站为 200、裸 IP 后台为 404、无新增错误日志；720×1280 本地探针图片上传与随即删除均为 200，审计 provider=`operator-bypass`。探针不创建训练/出片任务，不调用石榴、不消耗点数。

### 2026-08-12 · 快出片全链路合并并部署生产 · 影响面：军师小程序、军师 BFF、AIStar clip 域、模板、数字人、作品与 iOS 资料补全

- `ai-pilot` 主分支已合入并部署 `cb786ea`，`AIStarEcosystem` 主分支已合入 `49cb2086`，AIStar 生产 release 为 `49cb2086-20260812T112519Z`；两端服务均为 active、`NRestarts=0`，数据库结构无漂移，AIStar Flyway 已到 V15。
- 生产军师通过短时 JWT 只读探针成功读取 `ct_shouyi / ct_kaimen / ct_shiti` 三套内置模板；API、运营后台、H5 源站与 AIStar 公网健康检查均为 200，裸 IP `/admin/` 保持 404。新版问策开关在生产、预发均为 `chat=100%`。
- 石榴生产地址与凭证仅在服务端落盘，军师到 AIStar 使用独立 service token；本次只验证配置、鉴权和模板读取，没有创建训练或生成任务，不消耗供应商点数。生产媒体机审尚未配置，上传入口继续 fail-closed，未以测试旁路冒充生产闭环。
- 微信小程序开发版 `0.2.32` 已上传 AppID `wx810ebe6dfef8e75f`，生产 API 为 `https://wxapi.aibuzz.cn/api`，总包 2,049,556 B；已进入微信后台开发版，按测试阶段约定未提交审核或发布。
- 里程碑的产品可读结论与验收边界已同步到 Notion「军师 · 工程变更日志（持续更新）」。

### 2026-08-11 · 修复 iOS 注册补档点击失效并统一微信头像昵称组件 · 影响面：注册补全、问策对话、独立对话、个人设置、老板页头像入口

- 登录补全层打开时，问策 Tab 与独立对话页都会卸载底层 `fixed + always-embed` 原生 textarea，并主动收起键盘，避免 iOS 独立原生输入层继续截获头像、昵称与保存区域的触摸。
- 注册头像组件未返回临时地址时改为明确提示，不再静默无响应。
- 个人设置头像从普通 `wx.chooseMedia` 统一为平台 `chooseAvatar`，称呼输入改为 `type="nickname"`；头像仍上传到现有 `/me/avatar`，昵称与公司仍经 `PUT /me` 保存。老板页已有头像也可直接点进设置。
- 增加静态回归测试，锁定两个对话宿主页的登录门卸载、头像失败反馈，以及设置页的头像昵称组件和保存链路。

### 2026-08-11 · 预发全量开启新版问策页 · 影响面：预发功能开关、问策首屏、真机预览

- 预发此前没有 `wence_entry` 行，服务端按默认关闭下发 `control`，因此真机仍展示旧军师列表。现已显式写入 `enabled=true` 与 `arms={control:0,dock:0,chat:100}`，游客和登录用户均全量进入新版“对话即 Tab”。
- 重启 `junshi-api-preprod` 清除普通开关 60 秒内存缓存；服务 active、`NRestarts=0`，本机与公网 `GET /wence/hints` 均返回 `guestForm=chat`。
- 原生 server 包 `9078b02` 已指向 `https://wxapi.aibuzz.cn/api_preprod` 并 auto-preview 到 AppID `wx810ebe6dfef8e75f`；本次只调整预发配置，没有修改生产开关。

### 2026-08-11 · 作品集补生成时间与删除闭环 · 影响面：作品列表、军师 BFF、AIStar 作品契约与任务状态

- `ClipWork` 新增任务开始时间 `createdAt` 与真实成片时间 `generatedAt`。作品卡按设备时区显示到分钟：生成中展示“开始生成”，完成/发布展示“生成时间”，同日多次出片也能快速区分。
- 每张作品卡新增独立 44px“删除”命中区与二次确认，点击不再冒泡打开作品；删除成功后立即重算“全部 / 生成中 / 已完成”数量并从当前筛选移除。
- 军师新增 `DELETE /api/video/works/:id` BFF 转发；AIStar 删除时取消该项目全部活跃生成任务、返回实际取消的 jobId，再将项目移入既有 30 天回收区；军师只按这些 jobId 逐单幂等退回对应预扣，已完成或已结算成片删除不退款。针对性测试只使用 mock/Mockito，不调用石榴、不消耗点数。
- 已部署隔离预发：AIStar `f5e21ee5-20260812T031204Z`、军师 `0c902ad`，两服务均 active、`NRestarts=0`，AIStar `force-mock=false`；删除重试可继续返回原取消 jobId，避免响应中断时漏退积分。只读模板返回 3 套，军师公网 health 为 `ok/db up`、pgvector 存量向量 `2/2`。`0c902ad` 原生 server 包已指向 `https://wxapi.aibuzz.cn/api_preprod` 并 auto-preview 到 AppID `wx810ebe6dfef8e75f`；发布验收没有创建石榴任务。

### 2026-08-11 · AI 生成水印改为默认关闭 · 影响面：出片确认、作品预览、发布提示、AIStar 总装

- `ClipProject.subtitleStyle.aiWatermark` 成为可见水印唯一开关；新项目显式写入 `false`，历史项目缺字段也按关闭处理。确认页提供可保存开关，只有用户主动开启后才在预览和最终成片右上角显示“AI 生成”。
- AIStar 字幕层与固定尾卡不再无条件烧录水印；正式总装和不耗点数的测试总装都消费同一项目偏好。测试总装仍永久保留独立“测试演示”标识，避免测试片被误认成真实生成。
- 作品 DTO 新增 `aiWatermark`，作品页角标和发布确认文案据此展示；模板预览角标改为“智能模板”，不再误导为默认成片水印。自动化只验证本地叠加层和契约，不创建石榴出片任务。
- 同步修正多数字人卡片回归：每个形象重新展示关联声音的来源、训练百分比/失败状态与增强完成时间，原有声音训练守护测试按多资产 `item` 口径更新并恢复全绿。
- 已部署隔离预发：AIStar `dcf5f37d-20260812T023005Z`、军师 `9285a9b`，两服务均 active/running、`NRestarts=0`，AIStar `force-mock=false`；军师 pgvector 列与存量向量 `2/2` 正常。`9285a9b` 原生 server 包已指向 `https://wxapi.aibuzz.cn/api_preprod` 并 auto-preview 到 AppID `wx810ebe6dfef8e75f`。全程未创建石榴任务。

### 2026-08-11 · 作品默认全量、模板固定视频与多数字人闭环 · 影响面：作品、模板、配画面、分身管理、声音复用、AIStar BFF

- “我的作品”默认进入“全部”，生成中和已完成改为筛选；已完成包含 done/published，列表直接显示真实成片缩略图和播放入口。
- 模板详情不再使用独立营销时长：固定片段、模板总时长和创建后的工程都来自同一模板骨架与 `tailClips` 配置；固定片段明确显示视频封面、名称和秒数，点封面可直接播放，AIStar 内置三段竖屏视频作为缺省素材，运营配置后不覆盖。
- 数字分身升级为多条可管理资产：每个形象有名称、预览和关联声音；新建可复用已有 ready 声音，形象可单独更换或删除。配画面页增加数字人选择器，切换时自动保存对应 `avatarId/voiceId`，确认页继续展示本片所选形象。
- 军师 BFF 新增多分身、声音清单和按 ID 删除路由；AIStar 渲染链严格使用项目选中的形象/声音引用。测试仅使用桩和本地媒体，不创建石榴训练或出片任务。
- 已发布隔离预发：AIStar `296756a9-20260811T180005Z`、军师 `20be475`，两服务均 active/running、`NRestarts=0`；三套模板固定视频/封面/时长和多分身/声音空清单路由只读通过，军师公网 health 正常、pgvector 2/2 完整。发布未上传本人素材，未创建任何石榴任务。

### 2026-08-11 · 修复 AI 改稿假成功 · 影响面：文案对话、结构化模型预算、失败反馈、预发回归

- 预发证据确认两次“换成煎饼果子（摊）”请求均返回 200 / `applied=true`，但实际走了结构化输出失败兜底，只把原修鞋稿重新合并后冒充“已更新”。根因是改稿沿用辅助调用默认 700 token，6–10 段 JSON 容易被截断，`llmJson` 又将解析失败静默收成 `null`。
- 改稿改用 Zod 结构化输出与一次校验修复，输出预算提高到 2400 token；提示词明确“换成/改成品类”必须重写整稿并清除旧行业、旧商品和旧动作。
- 真实模型两轮仍无法产出合法新稿时返回明确错误并保持原稿，禁止再返回假成功；无真实模型的测试环境同样标记 `applied=false`。定向测试覆盖“失败不冒充成功”和“换品类后旧主体不残留”。
- 修复已部署军师预发 `3b0ea28`；公网与本机健康检查均为 `ok/db up`，服务 active/running、`NRestarts=0`。部署后 `knowledge_chunk.embedding_vec` 已由 `pgvector.sql` 恢复为 vector，2/2 条存量向量完整。本轮没有主动调用模型，留给真机实际改稿验收。

### 2026-08-11 · 修复竖屏成片与逐句字幕并重排快出片首页 · 影响面：首页、开拍门槛、草稿、模板、成片预览、AIStar 总装

- 成片页播放器改为独立宽度容器内的真实 9:16 比例，删除把竖屏容器强行覆盖为 420px 横卡的固定高度；视频使用 `object-fit=contain`，封面与播放过程都不再被横向裁切。
- AIStar 将合并画面段继续拆成逐句 caption cue：同一素材仍只生成/使用一次，但字幕按每句估算时长相对真实段音频等比换算，依次烧录，不再把三句合成一张两行省略字幕。
- 首页按 `mobile-app-ui-design` 的“前置条件先于主任务、首屏暴露高频入口、渐进披露”重排：作品与素材成为首屏双入口，数字分身状态先于模板且未就绪时阻止进入制作，返回页面会同时刷新分身和草稿；草稿压成进度行，模板改横向紧凑卡，产品说明压成一张轻量横卡。
- 交互命中区保持至少 44px，未创建/训练中/已就绪三种分身状态均给出唯一明确动作。自动化覆盖分身先于模板、作品入口不藏导航、横滑模板、9:16 容器和逐句字幕时间窗；不创建石榴任务、不消耗点数。
- AIStar v0.126 已发布隔离预发 `3560b942-20260811T170602Z`，force-mock 关闭、服务 active/running、`NRestarts=0`、3 套模板通过；server 真机包 `385c863` 已指向 `https://wxapi.aibuzz.cn/api_preprod` 并 auto-preview 到 AppID `wx810ebe6dfef8e75f`。

### 2026-08-11 · 补齐素材封面与可播放预览 · 影响面：素材库、配画面卡、出片预览、AIStar 素材契约

- 素材库网格由纹理占位改为真实 `previewUrl` 封面；浏览态点整卡直接打开，挑选态点整卡继续完成选择，同时封面上保留独立“播放 / 预览”入口。
- 配画面已选卡拆分基础交互：点封面或素材信息打开原媒体，点“更换”才进入拍摄/相册/素材库；出片预览中的配画面缩略图也可再次点开核对。
- `ClipAsset.contentUrl` 返回原始媒体的短期签名地址，视频列表仍只加载 JPEG 封面，只有用户主动预览才加载视频；图片使用大图预览。三处弹层都避让安全区并保留 44px 关闭/操作区域。

### 2026-08-11 · 专属声音训练状态可见 · 影响面：分身管理、声音增强、训练轮询、订阅提示

- `ClipAvatarView` 新增 `voiceSource=video|dedicated`，分身管理能区分“形象视频自动提取的基础声音”和“用户主动补录的专属声音”，不再把两者都显示成“提升”。
- 声音卡直接展示训练百分比、失败原因或完成时间；停留页面时每 5 秒只读轮询已有任务，完成后自动切为“已增强 / 重新录制”，训练中禁止重复提交，避免重复消耗石榴点数。
- 按 `mobile-app-ui-design` 的单卡单任务和 44px 点击区原则保持紧凑层级；同时补齐 H5 端 `avatar` 订阅成功提示，使全量 typecheck 与原生链路口径一致。
- AIStar 预发已发布 `fb94dee0-20260811T163943Z`，服务 active/running、`NRestarts=0`；既有账号只读验收返回形象与专属声音均 ready、`voiceSource=dedicated`、进度 100%。server 真机包 `82dbf89` 已指向 `https://wxapi.aibuzz.cn/api_preprod` 并 auto-preview 到 AppID `wx810ebe6dfef8e75f`。

### 2026-08-11 · 修复配画面素材展示与出片预览遮挡 · 影响面：素材上传、画面卡、出片预览、AIStar 素材缩略图

- 配画面卡不再两处重复显示微信 `tmp_*` 临时文件名；统一显示“我的视频素材 / 我的图片素材”等可读名称，并以单行省略和最小宽度约束阻止横向溢出。
- AIStar 为上传视频抽取约 0.5 秒 JPEG 缩略图，图片直接使用自身预览；历史视频素材在读取时 best-effort 补图。配画面页同时读取素材清单与分身预览，素材段和分身段都展示真实画面。
- 出片预览改为固定头部、独立滚动列表和带安全区的固定底部确认区；确认按钮不再压住最后一个画面段，关闭按钮恢复可见的中性色。
- 本轮按 `mobile-app-ui-design` 的任务聚焦、44px 点击区、8 点间距和内容优先原则收口，没有改变镜头组合、报价或生成逻辑。

### 2026-08-11 · 数字分身展示用户视频预览帧 · 影响面：形象上传、分身接口、首页能力卡、分身管理

- 上传形象视频时由 AIStar 在调用石榴训练前抽取约 0.5 秒的 JPEG 预览帧并持久化，`ClipAvatarView.imagePreviewUrl` 通过军师 BFF 原样返回；首页能力卡与“我的数字分身”主卡优先展示用户真实画面，不再只显示通用人形图标。
- 已存在的形象若还没有预览帧，读取分身时会从保留的源视频 best-effort 补抽并写回；删除分身会同时清理源视频和预览帧，避免遗留个人素材。
- 预览图片按容器 `aspectFill` 展示，横竖视频都能以人物为视觉中心；抽帧失败会在创建石榴任务前明确失败，不消耗供应商点数。

### 2026-08-11 · 修复数字分身更换路由与删除后复活 · 影响面：分身管理、克隆入口、AIStar 删除语义

- 更换形象路由的显式 `mode=avatar` 现在优先于旧版 `step=1` 兼容判断，不会再被默认 step 误送到声音录制页。
- AIStar 删除从“只删最新一条形象/声音”改为清理该用户全部未删除的石榴 Avatar 与 Voice 版本，避免旧声音或旧形象在最新记录删除后重新成为当前分身。
- 分身管理补齐 `imageStatus=none` 的真实空态：显示“还没有创建形象 / 上传形象视频”，不再把未采集状态写成“正在云端训练”。原生 68 项与 AIStar 删除服务 3 项针对性测试通过。

### 2026-08-11 · 「快出片」单视频创建数字人并新增训练通知 · 影响面：创建主链、分身管理、石榴契约、微信订阅消息

- 纠正上一版仍把声音放在 Avatar 前置步骤的问题：石榴 `/avatar/create` 的 `speakerId` 是用于 demo 的选填参数，普通用户现在只需上传/录制一段视频即可立即进入形象训练；`authId` 同样保持选填。AIStar 无可用音色时 best-effort 从视频提取原声创建基础 V2 声音，失败不阻断或回滚形象，专门录音下沉为分身管理中的可选增强。
- 依据 `mobile-app-ui-design` 将创建页收成“上传视频 → 云端训练”两步，把分身管理从两张同权窄卡改为“全宽形象主卡 + 专属声音增强行”；主次动作保持 44px 点击区和统一对齐。竖屏视频继续用紧凑容器与 `object-fit=contain` 完整展示。
- 新增 `avatar` 微信订阅场景：用户在训练页直接点击“训练好通知我”触发一次性订阅，后台任务仅轮询最近 24 小时已订阅的既有训练，不创建供应商任务；形象 ready/failed 后按 32308「服务进度通知」的 `thing13/phrase16/thing5/time12` 字段发送一次。声音状态不再影响“数字分身训练完成”。
- 自动化继续只用 HTTP 桩和本地媒体验证，禁止创建真实 speaker/avatar/video 任务，避免消耗石榴点数。已部署军师预发 `6ca6a64` 与 AIStar `e9e8e43c-20260811T153721Z`；两服务 active、`NRestarts=0`，requirements 仍为 `authorizationVideoRequired=false / avatarMin=5 / voiceMin=3`，微信 avatar 模板在线可见。server 包 `c6c11ae` 已 auto-preview 到 AppID `wx810ebe6dfef8e75f`。预发 db push 再次短暂重建 `knowledge_chunk.embedding_vec`，随后 `pgvector.sql` 已从 JSON 回填，2/2 条向量恢复；生产未修改。

### 2026-08-11 · 「快出片」数字分身创建对齐石榴直传逻辑 · 影响面：克隆向导、竖屏预览、石榴 avatar 训练契约

- 真机补丁：补齐 `scope.record` 用途声明与“检查现状 → 首次授权 → 拒绝后去设置”的完整麦克风权限链；录音 UI 只在 `RecorderManager.onStart` 后开始计时，启动失败显示实际短错误，不再出现点击“开始录制”无反馈。
- 删除会把用户阻断在 403 的“授权视频先行”产品硬闸。石榴 Train Avatar Model 的 `authId` 是可选校验项，普通创建现在按“先克隆声音 → 上传形象视频 → 云端训练”完成；历史账号已有 authId 时后端仍兼容携带。`ClipCaptureRequirements` 新增 `authorizationVideoRequired=false`，回归测试禁止恢复 `CLIP_CONSENT_REQUIRED`。
- 声音克隆同时支持页面内照稿录制和上传现有音频；形象相机不再要求朗读固定授权稿，微信原生全屏录制只承担拍摄。形象上传区压缩为 176px，选中后的播放器固定 238px 并使用 `object-fit=contain`，横竖视频都完整显示，不再出现 380px 大空框。
- 依据 `mobile-app-ui-design` 的任务优先、单主动作、44px 点击区和 8 点间距重新组织页面：三步进度只显示真实任务，拍摄指南压为两列，素材使用权改为轻量声明且保留删除能力。自动化只走 HTTP 桩和本地媒体策略，没有创建真实 speaker/avatar/video 任务、没有消耗石榴点数。
- 已部署军师预发 `b0c647d` 与 AIStar `83670b5e-20260811T144740Z`；两服务 active、`NRestarts=0`，在线 requirements 为 `authorizationVideoRequired=false / avatarMin=5 / voiceMin=3`。麦克风权限热修 `67f0fb1` 无需重启服务，server 包已重新 auto-preview 到 AppID `wx810ebe6dfef8e75f`，构建身份为 `native-weapp / server / https://wxapi.aibuzz.cn/api_preprod / 67f0fb1`。

### 2026-08-11 · 「快出片」采集时长按石榴官方硬门纠偏 · 影响面：分身采集提示、端上前检、AIStar 媒体校验

- 修正把质量建议误做成强制门槛的问题：声音由至少 20 秒改为服务端严格 `>2s`、端上按整秒提示至少 3 秒；形象视频由至少 15 秒改为至少 5 秒。8–15 秒声音和 10–20 秒形象只作为效果建议，短素材不再被产品侧拦截。
- 声音示例朗读稿缩短为约 10 秒，录音时长保留小数，避免 2 秒边界附近被四舍五入误判。server requirements、原生 fallback、mock 与页面文案保持同口径；格式、大小、H.264、分辨率、音轨等真实媒体校验保持不变。
- AIStar 采集策略 4/4、军师原生 94/94、共享前端 103/103 通过。已部署军师 `f6cb58d` 与 AIStar `b5140a8a-20260811T132756Z`；两服务 active、`NRestarts=0`、force-mock 关闭。AIStar 与公网 BFF requirements 双层验真一致；server 包已 auto-preview 到 AppID `wx810ebe6dfef8e75f`，构建身份为 `native-weapp / server / https://wxapi.aibuzz.cn/api_preprod / f6cb58d`。本轮未创建石榴计费任务。

### 2026-08-11 · 「快出片」对齐石榴采集与数字人真实链路 · 影响面：分身采集、授权、训练进度、视频生成与预发验收

- 新增 `/api/video/avatar/requirements`，由 AIStar v0.116 返回石榴官方资源限制、军师产品质量门、建议采集区间与固定授权口播；端上不再写死供应商规格。授权/形象只接 MP4/MOV H.264，声音产品链只接 WAV/MP3/OGG/M4A/AAC；供应商虽支持 24k 单声道 PCM，但当前小程序明确不把它列为可上传格式。
- 授权视频、形象视频与声音样本先在军师 BFF 校验 MIME/大小，再由 AIStar 用 ffprobe 验证真实时长、编码、分辨率与音轨，失败在调用石榴前给出可操作提示。授权 `authId` 统一表述为“声明已提交并受理”，不冒充独立实名认证；上游受理后我方删除临时授权原片。
- 声音固定使用石榴 V2.0 克隆；所有非尾段先生成同一 V2 speaker 的段音频，b-roll 直接使用，数字人段改走 `/video/createByVoiceV2`，不再混用文本直出内嵌 TTS。训练页显示上游真实进度/失败原因，并支持只重拍形象或只重录声音，不要求已经成功的另一项重做。
- 自动化只覆盖 HTTP 桩、媒体策略、worker、契约与离线构建，不创建真实 speaker/avatar/video 任务。已部署军师预发 `9a1700b` 与 AIStar clip `458246e1-20260811T124030Z`，两服务均为 active、`NRestarts=0`；AIStar 已关闭 force-mock，requirements 经 AIStar/BFF 两层验收。石榴只读权益探针为 `code=0 / 12000 点 / 0 分身 / 0 音色`，没有消耗点数。server 包已用 DevTools `auto-preview` 推到 AppID `wx810ebe6dfef8e75f`，构建身份为 `native-weapp / server / https://wxapi.aibuzz.cn/api_preprod / 9a1700b`。后续只有用户在真机提交本人素材才会创建真实任务并扣石榴点数。

### 2026-08-11 · 「快出片」改稿助手悬浮化并重做段落组合 · 影响面：视频文案页、画面段编辑、镜头纯函数与真机交互

- 文案页移除会把真机消息压成竖条的内嵌深色工作台，改为底部右侧 62px 圆形「AI 改稿」入口；点开 82% 屏高独立对话抽屉，消息固定纵向堆叠，快捷建议和输入框各自占一行，关闭后 AI 更新的成稿继续留在原文区域。新全屏业务层以 `video-script-ai` 成对登记/释放 overlay，不再被宿主导航遮挡。
- 配画面不再要求用户从整篇脚本猜起句和止句：首屏直接显示系统默认分好的画面段，每段提供「调整组合」和「与下一段合并」。调整层只展示当前段的句子，默认全选；取消勾选的句子自动单独成段，保留勾选必须连续，也可一键全部拆开。合并已配不同素材的相邻段会先确认并清空冲突素材，避免静默串错画面。
- 镜头纯函数新增当前段重组与相邻段合并，锁住完整连续覆盖、非连续勾选阻断、全取消拆分和冲突素材清空；原生测试 93/93、共享前端测试 103/103 通过，server 包构建指向 `https://wxapi.aibuzz.cn/api_preprod`。本轮没有调用生成接口，不消耗石榴点数。

### 2026-08-11 · 「快出片」按移动生产力产品重做视觉层级 · 影响面：视频分包设计令牌、首页、模板、文案、配画面、确认、生成与成片页

- 依据 `mobile-app-ui-design` 的任务优先、拇指区、8 点间距和 60/30/10 色彩原则重建设计系统：底色收成轻暖灰，主文字改为中性墨黑，暖橙只用于主动作和分身，蓝色只用于素材画面；卡片统一 20px 圆角、软暖阴影和至少 44px 点击区，不再用满屏米黄与密集细边框制造同权重信息。
- 首页首屏只解释“选模板 → 聊文案 → 配画面”的核心价值，返回用户紧接上次进度；模板成为主任务，数字分身下沉为增强能力。模板详情改为竖屏海报与关键信息同屏，三种成片结构按 01/02/03 扫读，底部仅保留一个主按钮。
- 文案页移除占高的固定工具栏，以深色 AI 对话工作台作为第一视觉焦点，快捷改写下沉为次级动作；稿件统一称“段”，阅读态像文章、编辑态才展开操作。配画面页把报价移出固定页头，画面卡按范围顶对齐，圈选入口和当前方案形成清晰两级结构。
- 确认页用“准备完成 → 成片摘要 → 费用明细 → 确认扣费”建立高风险动作的信任顺序；生成页补云端运行状态、可见进度条和阶段卡，成片页用完成反馈承接 peak/end moment。继续保持预发 mock 媒体，不为 UI 走查触发石榴生成。
- 原生端测试 90/90、共享前端测试 103/103 通过；server 包已用微信开发者工具 `auto-preview` 推到 AppID `wx810ebe6dfef8e75f`，构建身份为 `native-weapp / server / https://wxapi.aibuzz.cn/api_preprod / 79e6a9e`。本轮只有端上视觉与进度派生调整，军师/AIStar 预发服务无需重部署，也未发起视频生成。

### 2026-08-11 · 「快出片」文案改为 AI 对话共创，画面支持连续多句共用 · 影响面：视频项目契约、原生分包、军师 BFF、AIStar worker/报价/总装

- 文案页新增可持续追问的「AI 文案搭档」：结合模板、当前稿与最近对话追问信息或直接生成 6～10 个完整语义段；用户/助手消息与应用状态随项目保存，生成后仍可逐段手改、试听和继续对话，不再只有一次性整段改写。
- `ClipProject` 将文案 `segments` 与视觉 `shots` 分层：shot 用 `startNo/endNo` 表示连续句范围。配画面页默认把相邻实拍内容每 2～3 句组成一段，并支持点起句/止句圈选合并、拆开、整段切换分身/实拍和整段选素材；原文句子不会因编排被合并或丢失。
- AIStar v0.115 新增唯一 `ClipShotPlan` 投影层；旧草稿无 shot 时防御性生成，显式范围必须完整、连续、无重叠覆盖全部句子。报价、preflight、TTS/数字人 worker、测试媒体与正式 ffmpeg 总装统一消费聚合后的生成段，确保同一素材连续承接多句话，而不是只改前端展示。
- AI 对话调用军师现有 LLM 路由，不调用石榴；本次自动化与预发验收继续保持 `AEP_CLIP_FORCE_MOCK=true`，不得为界面测试消耗石榴点数。
- 已部署军师预发 `78260bd` 与 AIStar clip 预发 `e9ff7fc5-20260811T104108Z`；两服务均为 active、`NRestarts=0`，公网健康与未登录 401 鉴权探针正常。新 server 包已用微信开发者工具 `auto-preview` 推到 AppID `wx810ebe6dfef8e75f`，构建身份为 `native-weapp / server / https://wxapi.aibuzz.cn/api_preprod / 78260bd`；本轮未发起视频生成。

### 2026-08-11 · 「快出片」打通隔离预发测试媒体全链路 · 影响面：视频 BFF、媒体上传、AIStar 回源、预发验收

- 军师预发新增显式 `CLIP_MEDIA_MODERATION_BYPASS=true` 测试旁路：只允许非生产环境，上传仍校验媒体类型并写独立审计；production 启动时与模拟支付等测试开关一起硬拒绝，不能误带上线。
- AIStar clip 预发新增显式测试媒体模式：保留真实石榴配置但只在隔离预发强制生成确定性素材，作品仍真实经过逐段 ffmpeg、字幕、常驻 AI 标识、固定尾卡、音轨归一、质量门、封面和存储，并永久烧录「测试演示」，不再以状态假成功替代成片。
- 该模式用于测试阶段先走通上传、授权、分身、报价、积分预扣/结算、生成、作品与发布状态等产品链；真实石榴本人素材、机器审核和四平台发布仍是生产放量门槛。
- 已部署军师预发 `718a9f1` 与 AIStar clip 预发 `1dc23695-20260811T095733Z`。公网 BFF 实测一笔任务扣 10 个预发测试积分并成功结算，得到 44.05 秒、720×1280、H.264/AAC、1,072,189 字节成片与缩略图；抽帧确认「测试演示」「AI 生成」和字幕均已烧录，抖音 mock 发布状态已回写。测试引擎未请求石榴、未消耗供应商点数。
- 新 server 包已用微信开发者工具 `auto-preview` 推到 AppID `wx810ebe6dfef8e75f`，构建身份为 `native-weapp / server / https://wxapi.aibuzz.cn/api_preprod / 718a9f1`。本次部署仍出现既有预发专属 `knowledge_chunk.embedding_vec` 丢列警告；生产库与生产服务未修改。

### 2026-08-11 · 「快出片」预发补齐固定尾卡与成片音画质量闸 · 影响面：AIStar clip 总装、预发验收、跨仓状态文档

- AIStar clip v0.113 在缺运营素材时生成三套模板各自的固定品牌尾卡，最终音轨统一归一到 -16 LUFS / -1.5 dBTP；入库前用 ffmpeg `signalstats + loudnorm` 校验平均亮度、综合响度和真峰值，静音、黑白片、过轻/过响、爆音或解析异常全部失败关闭。
- `deploy-clip-preprod.sh` 现在上传前读取远端 env 中的 ffmpeg/ffprobe 路径并硬检 `signalstats`、`metadata`、`loudnorm`，防止缺滤镜的宿主带病发布；版本 `1eaa2c4d-20260811T090307Z` 已部署隔离 clip 预发，3 模板公网 BFF 验收为 200，生产发布号保持 `89941f4`。
- 预发宿主完成 180 秒 720×1280 合成长片探针：单音轨、94.78 MiB、平均亮度 125.50、-16.05 LUFS、180 个亮度采样均可解析；该探针只验证基础设施，不替代本人授权素材的质量/时延/成本验收。Chrome 复查仍是目标账号族下 RAM 用户，但缺 `yundun-greenweb:GetAuditUserConf`，媒体上传继续 fail-closed。

### 2026-08-11 · 「快出片」补齐阿里云多模态机器审核适配器 · 影响面：视频 BFF、媒体上传、本人授权、预发配置

- 新增阿里云内容安全增强版真实适配器：本地图片、视频、语音先使用官方临时 OSS 凭证隔离上传；图片同步审核，视频/语音按 `280/288 → 200` 轮询任务结果，全部在小程序 180 秒上传预算内收口。
- 风险等级只放行 `none/low`；`medium` 因当前没有人工复核队列而与 `high` 一样阻断。配置缺失、权限/欠费、返回结构异常、网络错误和轮询超时全部 fail-closed，并落不含素材正文与密钥的审核审计。
- 新增 `CLIP_MEDIA_MODERATION_PROVIDER` 与 `ALIYUN_GREEN_*` 完整配置面；默认仍为 `none`，不会误用现有文本审核或其它阿里云账号的 OSS/SMS 密钥。当前正确阿里云账号的内容安全尚未开通、Chrome 登录 RAM 身份无开通/配置权限，故预发仍显式返回 `CLIP_MEDIA_MODERATION_NOT_CONFIGURED`，待主账号开通并授予专用 RAM 身份后再落凭据实测。
- 增加 7 组单测，覆盖三类媒体、队列/处理中轮询、风险放行边界、权限错误、返回缺字段、超时、大图和不支持格式；原视频 BFF 积分/幂等回归保持通过。

### 2026-08-11 · 真机预览 skill 修正 DevTools CLI 项目根 · 影响面：原生小程序 auto-preview、静态 preview、worktree 验收

- 实测当前微信开发者工具 CLI 直接以 `app/dist-native/` 为项目根会在文件实际存在时仍报 800059 `app.js, file not found`；改为以外层 `app/` 为项目根，由 `miniprogramRoot=dist-native/` 打包。
- 全局 helper 与仓库内 `weapp-auto-preview` 说明同步修正；仍先校验 server/mock 构建身份与 API，只把 CLI 项目根切回外层目录，手工 IDE 导入 `dist-native/` 的兜底不变。

### 2026-08-10 · 「快出片」接入石榴官方真实链路并部署隔离预发 · 影响面：视频 BFF、本人授权、AIStar 回源、预发运维

- 军师 `/api/video/avatar/consent` 从前端布尔桩改为真实 multipart 授权视频 + 固定口令；原生端使用前置摄像头录制后上传，未获石榴 `authId` 不得进入克隆步骤。
- AIStar clip 后台按石榴官方 API v1 接入授权、音色/形象训练、TTS、文案/音频出片、轮询与删除；上游时效成片立即转存我方持久存储，并内置「为实体发声 / 今天开门了 / 这门手艺」三套模板。
- 新增 `clip-preprod` 隔离实例：只监听预发机 `127.0.0.1:8081`，与军师预发用独立高熵 service token 互通；公网只开放 `/clip_preprod/cdn|files/`，AIStar 生产服务与生产库未触碰。
- 石榴 key 已做只读验真且只保存于 0600 运行时 env；账号当前 12,000 点、没有已训练 speaker/avatar。真实图片/视频/音频机器审核尚未配置，因此预发可以浏览模板与验证 BFF/权限边界，但本人采集和完整真成片继续 fail-closed，不能用 mock 冒充验收。

### 2026-08-10 · 「快出片」收紧真机导航并内置三套完整模板 · 影响面：视频分包 UI、模板目录、mock 全流程

- 11 个视频页面统一复用微信胶囊导航几何，返回、标题和右侧动作落在同一导航层；删除原先 `navInset + 50px` 的重复占位，并统一标题左对齐、胶囊避让、返回按钮和导航分隔线。流程页固定底栏改为 `border-box`，并拆开会被旧基础库整条丢弃的 `constant()` padding shorthand，不再让时长贴边或把按钮推出屏幕。
- 新增包内 `catalog.js` 模板事实源；「为实体发声」「今天开门了」「这门手艺」分别内置 14/8/10 句独立脚本、镜头提示与固定尾段，首页明确显示内置模板数量。
- 首页模板接口失败或返回空列表、详情接口暂不可用时仍可浏览包内目录；mock 的列表、详情、建项目和重置脚本统一从目录生成，避免模板消失或三张卡实际共用同一脚本。
- 新增模板结构、防御性副本与 11 页单层导航回归测试；真实 BFF 登录态仍不静默回退 mock，创建和出片继续服从运行时数据源边界。
- 纯 mock 视频会话补 200 点演示额度，默认无套餐的新 mock 账号不再在确认页被 0 余额挡住；演示额度只在 `api.isMock()` 生效，附身 JWT 与 server 包继续使用真实军师余额。
- 同步修正视频素材注释：`wx.chooseMedia` 不是主包新增 API，本线新增的是 video mediaType 与相关权限/大文件真机验收面。

### 2026-08-10 · 智能体启用弹层不再被自定义底栏遮挡，真机预览 skill 对齐原生构建 · 影响面：原生弹层、custom tabbar、开发验收工具

- `agent-unlock` 随弹层数据成对登记/释放 `store.setOverlay('agent-unlock')`，组件销毁时兜底清理；微信独立 custom tabbar 在弹层打开期间会真正隐藏，不再压住启用按钮与底部内容。
- 原生守卫新增解锁弹层 overlay 生命周期断言；真机预览 skill 改读 `dist-native/`、`WEAPP_APP_*` 与可覆盖 worktree 路径，删除 Taro `dist/`、`TARO_APP_*` 等过时指令。

### 2026-08-10 · 「快出片」视频子应用完成可审计 M1 工程骨架 · 影响面：原生小程序分包、视频 BFF、积分、跨系统身份与合规闸

- 点兵新增「快出片」入口与独立分包，补齐模板、文案、逐段配画面、权威报价确认、克隆、素材、任务、作品和分身管理；页面只经 `host.js` 接宿主，真实模式只连军师 BFF，不向第三方发送军师 JWT。
- 服务端新增 `/api/video/**`、AIStar service-token 网关、外部属主隔离、文本/媒体审核闸、路由限流及积分 hold/settle/refund；服务端报价变化或并发重复提交不会重复扣费、建单或错误退款。
- AIStar 侧新增独立 clip 类型、四表迁移、模板/preset 管理、项目与素材、克隆授权、报价/预检、数据库租约 worker、stale reaper、作品与四平台发布契约；真实石榴契约、媒体审核、ffmpeg/CDN 总装和平台发布均失败关闭，不以 mock 产物冒充生产结果。
- 当前未部署、未上传微信平台。上线仍受微信类目/深度合成备案、石榴 M0 十项尽调与商务条款、真实媒体机审、真实发布接入及 iOS/Android 真机验收约束。

### 2026-08-10 · PC 问策支持上传资料 · 影响面：问策输入框、文档上传、消息引用与历史回显

- 回形针从占位提示改为浏览器文件选择和拖放，支持 PDF、Word、Excel、CSV、MD、TXT；与移动端共用 20MB/份、9 份/轮、60MB/批边界。
- 每份资料走现有 `/knowledge/upload` 真链路，显示上传进度并支持取消、失败重试和移除；上传中不能抢跑发送。
- 上传成功后以 `MessageRef(kind='knowledge')` 随当前 `GenRequest.refs` 发给军师；只附资料不输入文字也能发送自然请求，历史用户气泡保留资料签。
- 生产静态站已更新应用提交 `1e999ef` 到 `https://copilot.aibuzz.cn/`，首页、当前 JS 资源与同源 `/api/health` 公网验收通过。

### 2026-08-10 · PC 独立生产域名发布能力 · 影响面：PC 构建基址、窄屏分流、Nginx 与 HTTPS

- PC 构建基址新增 `PC_BASE` 覆盖：默认仍为移动站 `/pc/`，`copilot.aibuzz.cn` 可构建为根路径，不影响原部署方式。
- 独立域名构建必须设置 `VITE_PC_MOBILE_ORIGIN=https://wxapi.aibuzz.cn`，窄屏访问会回移动 H5，不在独立 PC 域名内自循环。
- 登录协议、未桌面化长尾页和移动支付入口共用同一移动站地址；独立域名不再把这些链接错误地打开成另一张 PC 登录页。
- 新增 `deploy/nginx.copilot.conf.example`，固定同源 `/api` 反代、SSE、字体复用、静态缓存、SPA fallback、ACME 验证和 HTTPS 证书路径。
- 生产已发布应用提交 `146cff5` 到 `/var/www/junshi/copilot`；阿里云 DNS A 记录 `copilot → 8.136.36.175` 生效，`https://copilot.aibuzz.cn/` 与同源 `/api/health` 公网通过。Let’s Encrypt 证书有效期至 2026-11-08，systemd 每日续期检查已启用且 dry-run 成功。

### 2026-08-10 · PC 工作台改为强制登录 · 影响面：PC 首屏、登录态验真、线上数据访问边界

- PC 未登录时不再渲染导航轨、五区内容或游客公开目录，只显示手机号 + 短信验证码登录屏；登录层没有关闭按钮，遮罩与 Esc 均不能绕过。
- 存量 token 先用线上 `/me` 验真，完成前只显示核验状态；失效 token 自动清理并退回登录，网络失败停在可重试页，避免个人工作区短暂闪现。移动 H5 与微信小程序的游客浏览策略不变。
- PC 启动不再提前请求公开军师目录或个人接口，成功登录 / 验真后才加载；新增源码守卫锁定硬登录门与禁止游客预拉。

### 2026-08-10 · PC 工作台沙盘、点兵、主公完整落地 · 影响面：PC 五区主界面、桌面执行闭环、账户权益与响应式

- 沙盘从占位切为真实三视图：经营战局读取军师档案、战略案卷、结构化三势、证据计数、待补事实、决策账本与当日经营回填；可刷新三势、打开全解抽屉、认可判断并生成今日军令。时运策/命盘分析按命理开关与真实命盘分态，不用假数据填空。
- 点兵补齐今日战役卡组、第 0 号军令、桌面军令表、单条/批量完成与删除、战果回填、手动新增、CSV 导出、经营日回填、动态内容出品；周计划支持四层目标写回与近 7 天记录，复盘接三势自评、决策验证、行业周指标、复盘账本与提醒。后端没有军令改期接口，「顺延到明天」明确标「施工中」且绝不假写成功。
- 主公补齐账户服务大卡、权益三格、年度谶语、案卷/方案/资料统计、战略段位、档案工作台抽屉和档案/资产/系统全部菜单；新增方案与权益、算力账本两个 PC 子视图，购买能力严格服从 `planOptions.canPurchase`，微信支付交回既有移动支付链。
- 跨区的案卷补问与复盘上下文通过内存草稿预填问策，不写 URL/本地存储、不代用户发送；创作军师沿用 `pc/portraits.ts` 立绘，字体沿用仓库 `/fonts`，未复制设计项目素材。
- 修正工作区重复套 `Stage` 导致的滚动继承/双抽屉：外壳只保留单层 Stage，切区/子视图回到顶部。新增 PC 区域真数据源与边界脚本守卫；mock 浏览器已验 1440×900、1024×768，无整页横向溢出，军令表在窄主区内独立横滚。

### 2026-08-10 · 军师连续主线、真人教练感与渐进交付闭环 · 影响面：总军师对话、长期事实、报告路由、多图、摘要与监控

针对用户反馈“隔天再问同类方案时不像以前聪明、少了理解感和人情味”，完成方案 A0～D：先消除会话断链，
再把事实可信度、输出意图、复杂交付和多图处理做成可恢复的工程链路；server/admin/H5 已部署生产，
小程序代码已提交但尚未上传微信平台，主观体验仍以真机盲测为准。

- 总军师闲置 24 小时默认继续同一 Session，只在真实用户消息前画可重算章节；详情尾页 100 条并用
  `(createdAt,id)` 游标向上翻。逃生开关关闭时改建新 Session，但仍用 lineage + handoff 继承决策与最近脉络。
- 摘要从含糊 `caughtUp` 升级为六态覆盖信息，接近 350 项滚动合并并用数据库版本锁防多实例覆盖；新增
  pending/capped/compaction 指标、Prometheus 告警和默认只读的存量摘要预热脚本。
- 提示词运行时边界增加真人教练式表达：接住具体处境、说清做得好与风险、给明确路径，惊喜来自因果连接和
  反直觉洞察；评测默认 rubric 同步检查客户事实、教练感、具体性和 AI/客服腔。
- 报告否定意图优先且全链只用一个解析真源；`requestedOutput` 与 `deliveryMode` 分离，复杂候选的模型评分
  作为 job 下 classification attempt 留痕，失败默认单次交付；后续阶段只有用户点击才幂等建单。
- 新增可审计 `UserFact`：用户原话直接 asserted；资料抽取和军师新推断只进 pending，并以下一轮独立确认卡
  核对；确认/修改/仅本次不会制造聊天消息，更正会 supersede 旧事实。Memory 强化不再改写原始 `createdAt`。
- 单条图片上限开放到 9，服务端每批最多 4；原件保留并生成最长边 2048px 推理副本，按 12MB/批、24MB/轮
  二次闸门。阅图 attempt 持久化观察和 usage，重启只补缺失批次，单批失败明确图号并继续其余图片。
- Schema 全为加法；发布前置、`sharp` Linux 安装、摘要预热、逃生开关与不可逆删表禁令已写入 DEPLOYMENT。
- 全量回归补齐摘要告警卡知识与 `UserFact` 清库顺序，并修复 Agent 自定义 OpenAI 接入在全局池开启时被
  悄悄改路由的问题：探活与真实生成现都 `poolBypass`，trace 不再误归因到全局端点。
- 发布口径收紧：自动化全量为 server 1530/1530、app 63/63 + 100/100、admin 75/75；开发者工具载包成功
  只证明包可运行，不等于新后端已在真机生效。真实模型新旧盲测与 1,000+ 消息真机滚动列为放量硬闸。
- 生产首次摘要预热暴露两层韧性缺口：辅助模型 700 output token 可能截断批量 JSON，且任一条 kind/source
  格式不规范会被顶层严格 Zod 放大成整批失败。失败批次按设计不推进游标、不覆盖原摘要；抽取与滚动合并
  现分别显式给 4,000 / 8,000 token，并逐条容错后再走不变的 kind/文本/来源真实性闸，坏条丢弃、好条保留；
  服务器内脱敏复现最终确认主因是模型把客户原话双引号写进 JSON string 时未转义，统一解析器现先严格解析、
  仅语法失败时用 `jsonrepair` 修复，再执行 Zod 与来源闸。
  生产 schema 为纯加法，发布前备份 `/var/backups/junshi/junshi-2026-08-10-1932.sql.gz`
  已校验 80 张表；最终业务修复版本 `5f3ae26` 已部署，schema diff 为空、API 与数据库健康、
  admin/H5 公网 200、Prometheus 57 条规则已加载。全部 23 条长主线预热均达到 `caught_up`，
  0 失败；小程序仍未上传微信平台，不将服务端上线冒充为真机主观验收。

### 2026-08-09 · 全系统错误语义与重试规则收口 · 影响面：原生/H5 请求与上传、对话、全局提示、运营后台

从服务端业务码反查三端后确认：此前全局层只认识登录、网络和未开通方案；额度/算力、方案到期、限流、
审核、参数、冲突、404 等会被页面 fallback 盖成「操作失败/请重试」，原生 5xx/SSE 还可能暴露服务端原文，
H5 文档上传会丢 `code/statusCode`。运营后台另有少量写操作吞掉 403 的具体权限原因、读取失败误装成空数据。

- 原生/H5 新增镜像 `api-error` 分类器，统一 message/action/retryable；方案、额度与算力给可执行入口，
  审核/参数/限流/冲突/不存在不再给必失败的立即重试，网络/超时/可恢复服务异常才允许重试。
- JSON、SSE、四类 H5 multipart 上传和原生上传统一 HTTP 降级：408/504 超时、429 限流、5xx 安全文案，
  业务 `code/data` 继续透传，技术原文只留 `technicalMessage`。
- 核心 C 端路由（会话、军师、案卷、方案、记忆）的 4xx/404 补齐中文业务原因与机器码；流式链路把
  `code/statusCode` 一路带到错误卡，避免 H5 在 SSE/HTTP 失败时重新退化成只看文案。
- 修掉“失败却报成功/空数据”的写入与读取：手动存方案、处方状态、入局档案/天势保存不再吞错；
  品牌资产、下一步与专项建议加载失败均与真实空态分开并可重试，速诊问卷断网使用本地兜底。
- 运营后台评测测试集与用户服务区分失败/空态，所有本轮审出的写操作 catch 透出服务端 `e.message`，
  保留 403 owner/agent 权限原因；新增 `docs/ERROR_HANDLING.md` 作为错误矩阵与新增码检查清单。
- 双端新增分类、402、算力、限流、参数和 5xx 回归；聊天错误卡扩展「查看算力」入口。

### 2026-08-09 · 对话额度错误改为可执行提示 · 影响面：原生问策 + H5 对话失败态

真机 402 原本显示「请求失败（402）+ 重新回答」；额度已经耗尽时原样重试必然再次失败，既没解释原因，
也把用户引向死循环。另一个直接原因是微信 `enableChunked` 在部分基础库把 4xx JSON 作为
`ArrayBuffer` 返回，原生请求层未解码，导致服务端 `INSUFFICIENT_QUOTA` 业务码丢失。

- 原生请求层为字符串、`ArrayBuffer` 与 TypedArray 统一解析 JSON，保留 4xx 的业务错误码。
- 原生与 H5 新增对话错误语义映射：额度耗尽 / 未开通 / 已到期改为明确原因 +「查看方案（与权益）」；
  网络、超时等可恢复错误才显示重试，内容审核失败要求修改内容而非原样重试。
- 新增双端回归，锁定「402 不退化成 HTTP_402」「额度耗尽不可重试」「网络错误仍可重试」。

### 2026-08-09 · 修复停止回复后续发持续 402 · 影响面：原生问策对话 + 持久生成额度结算

真机复现：AI 回复到一半点停止，紧接着再发消息会报「请求失败（402）」，点「重新回答」仍失败。
根因不是新消息内容，而是 `running` 任务的软取消只写 `cancelRequestedAt`；其 Token 预留要等 worker
最终收尾才释放。旧任务若恰好占完可用额度，新任务虽然已获会话让位，仍会被冻结预留拦截。

- `requestGenerationCancel` 对运行中任务改为在 job 行锁事务内：标记取消并立即释放未结算预留；job 的
  `quotaReserved` 归零但保持待结算，worker 随后仍按 provider 真实 usage 扣费，避免“停止免单”。
- 原生 `chat-core` 保存取消请求 Promise；停止后立即续发时先等服务端取消事务确认，避免 cancel/send
  两条请求在网络上乱序。
- 扩展 `generationJob` 集成回归：构造旧任务占完余额，验证停止返回即恢复可用额度、下一轮建单成功，
  且旧任务最终实际消耗仍准确入账；原生静态闸门同步锁定取消确认顺序。

### 2026-08-08 · 老板页服务双卡对齐修正 · 影响面：profile 双卡样式（H5 与原生共用）

真机：「老师微信」与「班级群」两卡没对齐——右卡标题偏高、左卡图标偏高。根因是**结构不对称**：
群卡横排（图标对「标题+次行」整块垂直居中），老师卡纵排且图标参与首行排版，首行被 26px 图标
撑高 → 标题中心比群卡低约 4.5px、图标中心又高约 2px。

- 老师卡图标改为绝对定位、对整卡垂直居中，两行文本由卡片 `padding-left: 42px` 给同一条左基线
  （删掉两处 `padding-left: 33px` 的行内缩进）——**不动 DOM**，H5 与原生共用同一份 scss，一处修两端。
- 两个图标底盒统一为 26px / 圆角 9 / 居中；群卡去掉「四点码眼」时代残留的 `padding: 4px` 与
  `flex-wrap`，群图标 18→16 与消息图标做光学配平；原生侧的 `.sa-qr` 局部覆盖随之删除。
- 新增静态断言钉死「双卡内部节奏一致」；app 静态 62 + src 93 全绿，原生与 H5 构建均通过。

### 2026-08-08 · 首次入局教学层适配问策终态浮岛 · 影响面：coach-marks + 问策终态

真机：五步教学层的面板下半截（含「下一步」按钮）被底部浮岛盖住。根因是教学层的底部留白按
66px 旧底栏写死（`padding-bottom: safe-area + 122px`），而终态浮岛约 159px，且浮岛 z=100 高于
教学层 z=90。

- `coach-marks` 新增 `coachstate` 事件，开合广播给宿主页。
- 问策终态收到后：浮岛收成**纯 tab 行**（输入行 + 细线让位）、提示 pill 收起、对话区底部留白同步收紧；
  tab 行保留——教学箭头指的就是底栏，这也是原设计「底栏必须可见可点」的口径。
- 静态断言：新增教学层让位一测；顺带把两条过脆的断言改为「条件集合/允许条件渲染」写法
  （原先逐字匹配整串 `wx:if`，每加一个隐藏条件就误红）。
- app 静态 61 + src 93 全绿；`build:weapp:server` 绿。

### 2026-08-08 · 微信审核驳回整改：登录页去除平台品牌元素 · 影响面：原生登录弹层 + 协议页 + 静态闸门

驳回原文：「登录页面或弹窗（调用手机号快速验证组件的前置页面），存在混淆腾讯官方的元素，包括但不限于
『微信』字样、微信官方 logo，请去除相关元素，如：将手机号授权登录提示修改为『手机号快捷登录』」。

- 登录弹层：主按钮文案「微信手机号一键登录」→「手机号快捷登录」，去掉品牌 SVG 图标；
  返回入口「返回微信账号登录」→「返回手机号快捷登录」；补档页去掉「使用微信头像/昵称」表述；
  JS toast 文案一并中性化。**能力未降级**——主按钮仍是 `open-type="getPhoneNumber"`。
- 删除 `weapp-native/assets/brand-icons/`（两个 Simple Icons WeChat SVG）。
- 协议页同步按钮新名（登录弹层链出去的页面同受约束）；隐私政策里对第三方服务的事实披露保留。
- **推翻旧约定**：AGENTS.md 原「登录页必须使用固定版本 Simple Icons WeChat 品牌 SVG」已作废，
  §7.2 改为反向红线；`npm test` 的对应用例同步反转为「登录弹层不得命中『微信』且不得存在品牌图形」。
- app 静态 56（原 54，反转 1 条 + 保留其余）+ src 93；`build:weapp:server` 绿，产物实测零命中。

### 2026-08-08 · 修复运营后台存量套餐保存时 `null.trim()` 崩溃 · 影响面：server 套餐后台 API + 回归测试

`Plan` 的商业字段为兼容迁移期仍允许数据库存 `null`，但 `GET /admin/plans` 先前直接透传 Prisma 行，违反 `AdminPlan` 的非空契约；运营编辑存量档后保存时，表单对 `planFamilyKey` / `usageLabel` 调 `.trim()` 因而在浏览器崩溃。后台套餐响应现统一复用 `planRules` 补齐 family、档位、用量等级/名称和状态阈值；新增 nullable 存量行的列表与回填保存回归测试。无需改库，正常保存该档后会把补齐值写回。

### 2026-08-08 · 问策终态真机三修（停止后卡死 / 历史行铺屏 / 资料库混入附卷） · 影响面：生成任务让位逻辑 + 问策终态 + 资料库

真机走查三条反馈，根因各不相同：

- **【P0】发送 → 停止 → 再发送，石沉大海**：`running` 态取消是软取消（只写 `cancelRequestedAt`，
  落终态等 worker 那一拍），窗口内重发被 `GENERATION_IN_PROGRESS` 挡回。改为：`createGenerationJob`
  对已请求取消的在途任务**让位**（清 `activeGenerationId` 放行新任务，老任务 finalize 的条件更新抢不回会话）。
  端上配套：thinking 阶段按停止时移除那条空气泡（否则与下一轮 thinking 点叠成两个「军师 ···」）；
  仍收到 409 时接管该 generation 而不是报错。新增服务端用例钉死「取消未终结不得挡住下一条消息」。
- **【P1】历史抽屉行文字铺满半屏**：CSS 三行省略是对的，但微信 `<text>` 把内容里的 `\n` 当真换行渲染，
  `white-space:nowrap` 管不住。改在数据层折行（`oneLine()` 统一空白），省略仍交给 CSS。
- **【P1】资料库混进对话粘贴的长文**：粘贴归卷本就写 `sourceType='paste'` 的 KnowledgeItem，服务端也一直
  在返回该字段。端上按来源分组：主列表只放主动上传，附卷收进可展开的「对话附卷 · N 份」——**不隐藏**
  （它们仍被会话引用，用户得能找到和删除）。存量无字段的按标题启发式归类，不写迁移。
- 测试：app 静态 54（+3 回归闸门）+ src 93；server 1480（+1）；`build:weapp:server` 绿。

### 2026-08-08 · 问策终态第二轮产品反馈：主线会话过期 + 会话标题 LLM 摘要 · 影响面：weapp-native 问策 tab（纯端上）+ server 会话标题服务（**需要重新部署服务端**）

用户反馈两条：「会话有没有过期一说？很多 app 过段时间再进就另开新会话了」「历史会话不显示标题，常见 AI app 是根据用户第一个问题抽象成会话标题」。

- **主线会话过期（纯客户端，`pages/sessions/index.js`）**。服务端不引入过期概念——旧会话原封不动躺在历史抽屉里，
  只是端上冷进时不再自动续接。规则：`SESSION_IDLE_HOURS=24`，`updatedAt` 闲置超 24h **且 `unreadCount===0`** → 走
  「无会话」分支重开（`proactiveSession()` 对已有会话用户回 `exists`，是**预期结果**，照常回落 greet 空会话）；
  闲置超 24h **但有未读仍续接**——军师主动说了新东西，连续性比新鲜感重要。**只在 `bootChat` 判、`refreshChat` 绝不判**：
  切 tab 回来时判会让人聊着聊着跨过 24h 整点就被切走。判定天然只发生在冷启动/杀进程重进（依赖 `_chatBooted` 缓存
  「同一次生命周期只 boot 一次」），正好对上「过一段时间再进去」的语义。
- **会话标题改成首轮问答的 LLM 摘要（`server/src/services/sessionTitle.ts`）**。原来是首问前 18 字硬截断，
  历史列表里一排「我想请教一下今年餐饮门店到底」认不出哪条是哪条。改动要点：
  - 触发点从**建会话那一刻**挪到**首轮回复落库之后**（旧的 `refineSessionTitle` 在建会话时就调，那时根本没有回复可用）。
    提炼素材 = 首条 user + 它后面第一条 assistant/report：很多开场是「帮我看看」这种没信息量的一句，
    只喂 user 文本会拟出与内容无关的标题。
  - 挂在**所有**完成路径：持久任务的 `title` post-effect（`generationWorker`）+ 内联 `/generate-sync`、`/generate`
    的八个落库点（`sessions.ts` 的 `bumpSessionTitle`）。一律 `void ... .catch()` 即发即忘，函数自身也整体 try/catch。
  - **只在首轮改**（user 消息恰好一条 + 其后已有回复），后续轮次不再动——标题反复横跳比截断更难用。
    幂等靠「标题还是占位吗」判、不建标记列：占位只有 `'新对话'` / 首条 user 前 18 字 / **主动消息注入会话的模板前 18 字**
    三种形状，第三种让 proactive 会话也能在用户首次回复后取到名。用户改过名的标题一律不覆盖。
  - `summarizeSessionTitle(userText, assistantText)` 走辅助档，预算固定 200 token；`normalizeSessionTitle` 剥引号/书名号/
    句末标点**剥到不动为止**（`《…》。` 的书名号被句号挡在里面），上限 12 字。无真实 provider（测试 / 未配 key 的 mock 降级）
    走 `fallbackSessionTitle` 确定性兜底，真实模型在位却失败则静默保留现状，不拿兜底顶替真结果。
- **历史抽屉版式（`pages/sessions/index.wxml|scss`）**。终态抽屉的历史行改为：主行=会话标题（宋体 15 加粗）+ 未读角标，
  辅行=军师花名 · 相对时间，第三行=snippet；三行都单行省略（抽屉固定 46vh，任一行换行把可见条数压掉一半）。
  **control 形态那棵历史列表一个节点都不动**，仍读 `preview`（`${title} · ${snippet}`）。
- 测试：server `test/sessionTitle.test.ts` 重写（12 例：mock 确定性 / 幂等不重写 / 只在首轮 / 改过名不覆盖 /
  proactive 同规则 / 失败静默 / TC-G 跨用户）→ 1479 例全绿；app 静态断言补过期常量与新版式 → 93 + 40 例全绿。

### 2026-08-08 · 问策终态首轮真机反馈修复（ask 协议块漏进正文 / 提示 pill 太频繁） · 影响面：weapp-native chat-core 流式收口 + 问策 tab pill（**纯端上，服务端零改动、不需要重新部署**）

上线后首轮真机反馈两条，都在 `weapp-native`；第一条 **chat 分包页同病**（同一份 chat-core，只是以前没人盯着看），一处修复两页同治。

- **ask 协议块漏进可见正文**。根因是三件事叠在一起：① SSE `token` 流是**模型原文**，尾部 ```ask 协议块原样流出——
  剥离只发生在完整结果处（`server/src/llm/schema.ts` 的 `extractAsks`，gateway 注释写的就是「前端流式期间负责隐藏」，
  而端上从来没做这件事）；② towxml 打字机**只增不减**（`c` 单调递增、`allText` 只累加），协议块一旦被打出来，
  done 之后 `setMdText` 喂再短的文本也收不回去，`setStreamFinish` 的收尾还会把已打出的残段再解析一遍，
  于是气泡底部留下被当代码渲染的 `[{"q":"你做的是什么行业/品类？","o`；③ done 时的替换源其实**已经是**服务端清洗后的正文，
  但因为 ② 那次替换等于无效。两道都补：
  - **流中扣尾**：新增 `services/chat-reply.js` 的 `streamVisibleText()`，喂给 `setMdText` 的累计正文先扣掉尾部疑似协议块
    （```ask 围栏含没写全的开头；独占一行开头的裸 `[{"q"…` / `[{"question"…` / `{"asks"…`——判定特征镜像服务端 `extractAsks`，
    流式期间只拿得到半个开头所以做前缀比对），被后文证伪自动放行。扣掉的永远是后缀 → 可见正文恒为最终正文的前缀。
    只操作打字机缓冲，**没有**回到「token 到达整段 setData」。
  - **收尾替换**：done 以服务端正文（落库版本）为准重渲染；已打出的字不是它的前缀（`extendsShown()` 为假）、
    或打字机压根没开口（还停在 think-dots）时，`stopImmediatelyCb` + 清空 `streamRenderId`，整条换回 `markdown-text`。
    顺带修好一个潜伏缺陷：done 早于首字时，旧代码会把 think-dots 永久留在屏幕上。
  - 中断（`markStreamInterrupted`）与 `/generate-sync` 兜底（`finishResult`）也改成只落已下发正文 / 服务端正文，
    不再把含协议块的 `_streamText` 原文当正文写进气泡；兜底替换前先停掉被替换掉的打字机。
- **提示 pill 出现太频繁**（用户原话「一直出现也挺困扰的」）。pill 的职责只是降低**首次开口**门槛，
  却只在草稿非空/生成中/键盘弹起/抽屉打开时隐藏，热聊中也常驻。改成**冷会话专属**：本会话存在任何 user 轮即永久收起，
  判据直接复用 chat-core 的 `chipsSpent`（与 chips 完全同源，没另造标记），老用户带历史会话进来 = 永不出现；
  轮播定时器同步在 `chipsSpent` 为真时停掉。
- AGENTS §7.2 两处补写（流式打字机的「只增不减」两道硬约束、pill 的隐藏条件）。
- `cd app && npm test` 全绿（49 + 93，新增静态断言：扣尾函数行为与接线、done 换渲染器、pill 条件含 `chipsSpent`）；
  `npm run build:weapp:server` 绿。

### 2026-08-08 · 问策入口改版 WP5（运营配置页） · 影响面：admin 导航/问策入口页/共享 CSS 一处修复

- 新增「问策入口」独立页（`settings` 组，`admin/src/views/wence.tsx`）：hint / proactive 双池 CRUD
  （文案、chips ≤4 条、启停、整段重排 sort）+ 灰度开关卡（chat 占比单滑杆 + 0/10/50/100 快捷档、
  dock 保留臂如实提示、急停说明）。权重展示归一化到 100%，与服务端 `effectiveArms` 同一口径。
- 修存量缺陷：`.flag-num` 与 `.ai-input` 同特异性且后者靠后，数值输入撑满整行挤垮同行按钮；
  改 `.ai-input.flag-num` 提升特异性，功能开关页的数值项一并修复。
- admin tsc / vite build / lint:ui 全绿；`npm test` 75/75（基线 61 + 本包 14）。

### 2026-08-08 · 问策入口改版 WP3'（终态：对话即 tab） · 影响面：weapp-native 问策 tab / chat-core / 埋点通道 / `GET /wence/hints`

规格 `docs/[FABLE5]WENCE_ENTRY_INTERACTION_SPEC.md`（其中「分两步走 / A-B 过渡」的节奏描述已作废，
端上直接做终态）。背景：很多人不知道「在总军师里聊天就 OK」。北极星＝进入问策 → 首次发消息的转化率。

- **`pages/sessions` 按 `/me.features.wenceForm` 分形态**。`'chat'` 走终态「总军师对话即 tab」；
  `'control'` / `'dock'` / 字段缺失 / 取数失败一律落回**现状军师列表，一个节点都不动**（灰度回退的前提，
  两棵树在同一份 WXML 里 `wx:if / wx:else` 并列）。形态初值取本地缓存 `junshi.wenceForm.<token>`，
  默认 control，免得 chat 用户每次冷启动先闪一屏列表。
- **终态结构**：自绘合一页头（固定不滚，kicker 位换成「总军师玄衡 · 在线」+ 大字问策 + 谋印 +
  右侧「军师团 / 历史」双入口）+ chat-core 消息流 + 提示问题 pill + 底部合体浮岛（composer 模板 + 细线 +
  与 `custom-tab-bar` 同源的五 tab 行）+ 军师团/历史半屏抽屉。**这个页头是新模式，不是 TabHeader 实例**，
  与「tab 页头零按钮」不矛盾——那条约束的是 TabHeader 组件与它「用途小字」的语义（AGENTS §7.2 已立段说明）。
- **会话装载**：已登录续接 `agentKey='general'` 最近会话 → 没有就 `POST /sessions/proactive` 注入主动消息 →
  `injected:false`（exists / empty-pool / disabled）走 greet 空会话。游客走新加的
  `chatCoreLoad({ localPrelude })` 本地开场序列（**零服务端写入**，文案在 `weapp-native/data/wence-defaults.js`），
  发送动作才弹登录门（reason='chat'，可关、不丢输入）。切走再切回只同步角标与已读，不重复装载、不重复注入。
- **towxml 跨包异步接线**（本包最关键的技术点）：主包页面用 `require.async('../../packages/main/vendor/towxml/globalCb.js')`
  取流式回调，`index.json` 给 towxml 配 `componentPlaceholder: view`。**顺序铁律：先 `useStreamRenderer` 再
  `chatCoreLoad`**，反过来第一轮流式的 `setMdText` 会打进 no-op。拿不到也不许白屏：chat-core 新增
  `hasStreamRenderer()` 记账，没接上就不发 `streamRenderId`，模板退回 `markdown-text`，正文以 120ms 节流回写。
- **chat-core 四项新能力**（chat 分包页自然继承 chips）：`localPrelude`、`SessionMessage.chips` 快捷回应
  （点击即代发，本会话出现过 user 轮就整排作废）、`sendText(text, entry)`（有草稿拒发；**未登录写
  `_pendingPrompt` 而不是 `_draft`**，否则登录回来是「空输入框 + 发送键亮着」）、`chatCoreEvent` 事件出口
  （核心只发事件，映射与上报都在宿主页；核心自己不碰 `api.track`）。
- **提示 pill 是「点击即代发」，不是原型的「点选即填」**：textarea 铁律禁止绑定 `value`，程序化回填在原生
  没有实现路径；代发与 chip 同语义，也少一步「填进去还得自己点发送」。词池 `GET /wence/hints`，
  空池/失败回退本地兜底池，3s 轮换，有草稿/生成中/键盘/抽屉时隐藏。
- **未读三层引导链**：① 浮岛问策角标＝全会话聚合（`store.syncUnread`）② 「军师团」按钮右上＝除 general 外
  各会话未读之和 ③ 抽屉行内各自角标。装载 general 会话后（服务端写 `lastReadAt`）本地缓存就地掉掉这份未读，
  专业军师的一条不动。
- **埋点通道 `api.track(name, props)`**：裸 `wx.request` 发 `POST /events`，fire-and-forget、失败完全静默、
  游客照发。**刻意不走 `request()`**——那条路径上「带 token 的 401」会清登录态 + `reLaunch`，一条统计请求
  能把正在打字的用户踢出对话。埋点位：`wence_enter` / `proactive_show` / `chip_tap` / `hint_tap` /
  `first_message_send`（ttfm_ms + entry）/ `drawer_open` / `attach_open` / `tab_switch`。
- **服务端只改一处**：`GET /wence/hints` 增加 `guestForm: 'control'|'chat'`（开关关 → control；开且
  `effectiveArms().chat > 0` → chat）。游客没有 `/me` 也没有稳定 userId，不做三臂分流，只回答「chat 臂开没开」；
  顺路搭在游客必发的这条请求上，省掉一次专为判形态的往返，也就没有「先渲染 control 再跳 chat」的闪烁。
  `shared/contracts.d.ts` 的 `WenceHintsResult` 同步。
- **底栏 tab 表抽到 `services/tabbar.js`**：`custom-tab-bar` 与浮岛那排 tab 同源（顺序/图标/主题态/角标口径），
  样式也直接 `@use` `custom-tab-bar/index.scss`，不许再抄一套。
- **浮岛刻意不上 `backdrop-filter`**（`custom-tab-bar` 那条有）：它会建立 fixed 定位包含块，把 composer 模板里的
  附卷全文预览 / 引用资产选择器两个全屏层裁进 26px 圆角小盒子。底色从 `.9` 提到 `.96` 补足遮挡。
- **其它**：`custom-tab-bar` 本体在终态下由 `store.setOverlay(true,'wence-isle')` 隐藏，`onHide/onUnload` 与
  切 tab 前成对释放；`CHAT_TEXTAREA_TARGETS` 加入 `pages/sessions/index.wxml`（§7.2 新宿主页义务）；
  CoachMarks 第一步文案改成两形态通用口径；mock 平价（`/me.features.wenceForm='chat'`、`wence/hints`
  带 `guestForm`、`sessions/proactive` 按账号隔离持久化且二次调用回 `exists`、读详情清未读、`events` no-op）。
- **测试**：`app` 48 + 93 全绿（新增 4 测：分形态与终态结构、埋点静默通道、chips 生命周期、mock 主动消息隔离；
  既有断言一条未删，tab 表断言改指真源 `services/tabbar.js`）；`server` **1459/1459**（新增 guestForm 用例）。
  三端构建 `build:weapp` / `build:weapp:server` / `build:h5` 全绿。

### 2026-08-08 · 问策入口改版 WP2'（对话核心抽到主包 chat-core） · 影响面：weapp-native 主包/分包结构 · 原生构建闸门 · 原生静态测试

为下一包「问策 tab 内嵌总军师对话」做准备。分包可以引用主包、反向不行，所以先把
`packages/main/chat`（分包）的对话核心抽成主包内可复用结构，**chat 分包页行为零变化**。

- **新增 `weapp-native/chat-core/`（主包）四件物**：`behavior.js`（Page Behavior，基础库 2.9.2+）承载
  消息加载/规范化、发送、SSE 流式对接、生成态/停止/重试、键盘避让、粘贴归卷、asks 问答卡、成果卡闭环；
  `message-list.wxml` / `composer.wxml` 是 `<template name>` 模板库；`chat-core.scss` 是可共享样式。
  方法体、WXML、SCSS 全部逐行搬运，未改写实现。
- **chat 分包页只剩 33 行**：导航参数解析（解析完交给 `chatCoreLoad(config)`）、页头、返回键、页头菜单、
  滚动容器。`scroll-into-view` 特意留在宿主页——放进模板会让流式期间 180ms 的自动滚底把整张消息列表
  也带进重算。
- **towxml 不动**（568K，仍在 `packages/main/vendor/towxml` 分包）。主包的 chat-core 不得反向 require 它，
  改由同包宿主页 `useStreamRenderer({ setMdText, setStreamFinish, stopImmediatelyCb })` 注入；
  调用点一字未改，新宿主页不注入就没有流式打字机（下一包要处理）。
- **输入铁律的静态校验跟着模板走**：`build-native-weapp.mjs` 顶部新增 `CHAT_TEXTAREA_TARGETS` 显式列表
  （`chat-core/composer.wxml` + chat 页），**列表里的文件缺失本身就让构建失败**，防止「只扫分包页 → 文件搬走
  → 铁律静默失效」。两种失败模式都实测过会 throw。
- **测试只挪目标不删断言**：`native-weapp.test.mjs` 里 21 处 chat 四件套读取改为读
  `chat-core + chat 页` 的并集（`chatSource/chatMarkup/chatStyle`），原有正则一条未改；新增一测
  `对话核心抽到主包 chat-core，分包页只留页头与导航`，硬保 chat-core 四件物存在、主包不反向引用分包、
  模板 handler 名与 behavior 方法一一对应、模板用到的组件被宿主页注册齐、构建器扫 composer 模板。
  `app` 静态测试 43 → 44 全绿；`npm run build:weapp:server` / `build:h5` 通过。
- **体积**：主包 810,966 → 923,345 B（+112,379），`packages/` 分包 1,026,350 → 937,712 B（−88,638）。
  主包增量里有 19,599 B 是构建把 `chat-core.scss` 也编译成了独立 `chat-core.wxss`——宿主页走 Sass `@use`
  内联，这个独立产物当前无人引用（与既有 `styles/subpage.wxss`、`pages/shared-stage.wxss` 同类）。

### 2026-08-08 · 问策入口改版 WP1（契约 + 服务端） · 影响面：SSOT / Prisma / server 路由与服务 / 运营后台 API

规格见 `docs/[FABLE5]WENCE_ENTRY_INTERACTION_SPEC.md`。本包只做契约与服务端，端上改造留给后续包。

- **SSOT**：`WenceForm('control'|'dock'|'chat')` 挂进 `/me.features.wenceForm`；`SessionMessage` 加可选
  `chips?: string[]`；新增 `WenceHint/WenceHintsResult`、`ProactiveResult`、`ClientEventName/ClientEventRequest`、
  `AdminWenceTemplate*`。
- **两张新表**：`WenceTemplate`（kind='hint'|'proactive' 的运营模板池）与 `ClientEvent`（埋点原始事实）。
  **模板池禁止 seed**——对外内容归运营（同定价权益原则），空池是合法状态：`/wence/hints` 回 `[]`、
  proactive 回 `empty-pool` 且不建会话。`ClientEvent` 的 userId/tenantId 无外键（游客为空），
  已按 `CreativeJob` 同口径加进 `prisma/resetBusinessData.ts`；`WenceTemplate` 作为运营目录刻意不加。
- **实验分桶**（`services/wence.ts`）：`wence_entry` 开关登记进 `FEATURE_FLAG_CATALOG`，payload 存
  `{ arms: { control, dock, chat } }`。`resolveWenceForm` 用 **sha1(salt+userId) 稳定哈希**分桶，
  绝不用 `Math.random`——否则用户每次进 tab 形态都在跳、A/B 也无从归因。**降级分两档**：开关**关闭** →
  `control`（零改动现状，实验没开）；开关**开启**但 payload 缺失 / 权重全 0 / 形状不对 → `DEFAULT_ARMS`
  三臂均分兜底，**不回 control**——「开关拨开了却静默零分流」会让运营以为实验在收数据，比误开实验更坏，
  因为它失败得无声（写入端的 arms 校验已挡住非法权重入库，故均分兜底安全）。生效权重唯一真源是
  `effectiveArms()`，**后台展示与运行时分桶共用它**，避免运营照着假数字调实验。开关目录新增 `arms` 类型：
  实验开关**未落库时默认关**（既有开关仍默认开），PATCH 可单独提交 `arms` 且只改 `enabled` 不清权重。
- **`POST /sessions/proactive`**：军师先开口。判据「已有 general 会话 → `exists`」同时就是每用户至多一次的
  频控幂等，不另建标记表。会话 + 首条 assistant 消息**同事务**落库（半截状态会让主动消息永远注入不成），
  且**刻意不写 `lastReadAt`**——未读角标必须亮。三种 `injected:false` 都回 200，端上静默降级为 greet-only。
- **`GET /wence/hints`**、**`POST /events`**（`routes/wence.ts`）：两条都**不要求登录**（微信整改红线：
  问策 tab 对游客完整可浏览）；带了 token 仍严格校验，无效 token 401 而非静默降级成游客。
  `/events` 有八项事件名白名单（非白名单 400 且不写库），props 序列化超 2KB 截断但事件本身不丢。
  `/api/events` 已加进 `app.ts` 商业化禁写闸的放行前缀——生产新注册用户默认无套餐，
  不放行等于把要观测的那批人从漏斗分母里静默切掉。
- **`/admin/wence-templates` CRUD**（照献策库范式 + `recordAudit`，支持 kind 过滤 / enabled / sort / chips 编辑）。
  UI 留给后续包。
- 测试：`server/test/wenceEntry.test.ts` 26 用例（分桶稳定性、proactive 幂等与空池降级、unreadCount=1 与
  snippet、chips 透出、TC-G 跨用户隔离含 ClientEvent 归属、hints 游客可访问、events 白名单与截断、后台 CRUD）。
### 2026-08-08 · 修复完整部署在 H5 复制阶段中断 · 影响面：生产部署脚本 + 工程/部署文档

主分支 `205b4d9` 走 `DEPLOY_H5=1 bash scripts/deploy-prod.sh` 时，server、schema 与 admin 均已成功构建并更新，但 H5 构建成功后脚本仍执行 `cp dist/.`；微信端迁为原生运行时后 Taro H5 产物早已固定到 `app/dist-h5/`，因此发布在复制阶段报 `cannot stat 'dist/.'`，版本标记、Nginx/监控验收也随之中止，线上 H5 继续保留旧包。现生产脚本改为只复制 `dist-h5/`，并在 AGENTS/DEPLOYMENT 固化这条产物边界；后续完整部署必须跑到 `DEPLOYED <sha>` 与公网 smoke，不能把“Webpack 编译成功”当作 H5 已上线。

### 2026-08-08 · 三期收尾：后台直接写归一化表，旧表降为只读 · 影响面：server（删旧 CRUD + 新写路径）+ admin（模型页重写）+ shared + 测试重组 + docs

三期此前只建了四张表、读路径带开关，**后台仍写旧表、V2 靠 `syncV2FromLegacy` 投影**——于是三笔债一笔都没收，反而多了一层拷贝（净负）。本次把写路径也搬过去，三笔债一次性收掉。

**① 消掉拷贝。** 删除 `aiConfig` 里整套旧 CRUD（`setAiConfig` / `addModel` / `updateModel` / `deleteModel` / `activateModel` / `syncActiveSetting` / `ensureSeededModels`），**删掉而不是留着不用**——两套写路径并存，下一个人迟早往错的那套加东西，一分叉「后台改完线上没变」就以新形态回来。「生效」现在是 `AiRouteMember.primary` 一个指针，`setPrimary` 不复制任何字段（回归逐行比对端点表证明这一点）。投影函数 `syncV2FromLegacy` 随之删除。

**② 一把 key 喂多个端点。** 新增 `services/aiV2Admin.ts`：凭证**按 key 隐式去重**——运营在端点表单里照常填 Key，填一把已存在的就复用那条凭证。不要求运营先建凭证再建端点（那是把内部结构强加给使用者）。轮换走 `PATCH /admin/ai-credentials/:id`，改一处、下面所有端点一起生效；旧结构要挨个改，漏一个就是那个端点静默失败。

**③ 用途化落到界面。** 后台模型页按真实结构重排为三层：**接入点**（一行一个上游，属性与操作都在这行）/ **路由**（六个用途结构同构，用同一个 `RouteRow` 组件——旧版嵌入/重排是另写的一套 UI）/ **凭证**（换 Key 的唯一入口）。辅助抽取从此是后台里一个正常配置项，不再只能改 `AI_AUX_*` 环境变量。

**读路径默认切换。** `AI_CONFIG_V2` 默认值从 `false` 改为 `true`——旧表已不再被写，继续读它就是读一份不再更新的快照。保留 `=false` 作为切换当天的应急逃生口，但它只能救急：关掉后读到的是**历史快照**而非真相。

**review 后继续加固写路径**（都属「不报错但结果不对」或会留下半写状态）：
- **写完没人清 `aiConfig` 的 4 秒缓存** —— 旧的 `setAiConfig` 顺手做的 `cache = null`，删掉那套 CRUD 后没人接手。后果是运营改完配置、页面显示已保存，运行时最多 4 秒仍用旧值且无任何报错。现由写路径的 `invalidate()` 统一清掉，并有回归（**不传 `force`**，走线上真实读法）。
- **费率表仍读 `ai_model`** —— 单价现在配在端点上，不改的话运营填的价一分钱进不了成本核算，只会看到成本恒为 0。
- **探活结果仍写 `ai_model`** —— 切到 V2 后运行时读端点表，能力回填（「这个模型不支持思考」）到不了运行时，「能力靠测」的闭环恰好断在最要紧的一环。现 `probeEndpointById` 直接写端点表并清路由缓存。
- **路由删旧成员与重建不在同一事务** —— 中途失败会留下空路由；现改为原子事务，并验证回滚、预算写入/清空与唯一 primary。
- **只校验当前按钮对应端点** —— 会漏掉变更后的完整池内协议、厂商能力、重复/缺失 primary；现保存路由、入池、切 primary、端点更新统一复核完整关系集合。
- **迁移待确认凭证可直接进入新路由** —— 现必须先在凭证层确认 vendor；embedding/rerank 还要求 OpenAI 协议与厂商能力同时成立。
- **非池用途保留旧成员** —— 辅助抽取/嵌入/重排切换端点时现替换旧成员，不再让无效成员静默残留。

**契约同步**：`AiDialectMeta.thinkingOff` 补上二期就加了却漏同步的第四档 `explicit_when_configured`（类型检查抓出来的）。`AiV2View` 顺带下发接入商预设与方言目录，前端建端点少两次往返。

**测试重组**：删除 `aiModelUpsert` / `aiTemperatureConfig` / `aiV2Writeback` 三个只测旧 CRUD 与投影的文件，覆盖点由新增的 `test/aiV2Admin.test.ts`（30 例，覆盖三笔债、事务、关系校验、用途预算与凭证确认）接手；`aiProbe` 改测端点；`aiCredentialStorage` 的旧密文迁移部分显式走 `AI_CONFIG_V2=false`（V2 已是默认读路径，不显式关就测了个寂寞）；`integration` 的 TC-H 改为 V2 口径。新增 `test/aiLegacyReadOnly.test.ts` **扫源码**钉死「运行时不得再写旧表」——这类回退不报错也测不出来，只能结构性防。

**验证**：独立数据库 `junshi_test_v2` 上 server 提交前 **1427/1427**，rebase 到主线、重新生成 Prisma Client 后再跑 `npm run build && npm test` 为 **1442/1442（237 套件，0 fail / 0 skip）**；admin `lint:ui` + `tsc -b` + `vite build` + **61/61**；app TypeScript + 原生构建脚本 **43/43** + H5 测试 **93/93**，H5 与原生微信 mock 包均构建成功（仅既存 bundle 体积警告）。全程在 `git worktree`（`/Users/donis/dev/ai-pilot-v2`）里做，主工作区已有未跟踪文档未受影响。**未做**：生产迁移与发布、旧列删除（仍按 `npm run ai:check-drop` 的结论 + 观察一个发布周期）、后台登录态实机走查；Notion 里程碑日志因本会话无可用连接器待补，已记 AGENTS §13。

### 2026-08-08 · 周期 tab 按实际配出来的档展示 · 影响面：原生小程序 + H5 方案页

运营只配了年付档时，方案页仍固定渲染「月付 / 年付」二选一且默认停在月付，用户开屏就是
一片「暂无这一周期的方案」——本地验收时第一次打开就撞上了。现在两端都改为按实际数据决定：
某个周期下**一条都排不出来就不给它 tab**，只剩一种周期时整个切换器收起（一个选不动的二选一
是纯噪音），当前选中的周期没货时自动落到第一个有货的周期；一档都没有时不出切换器、交给空态文案。

关键点是「哪个 tab 有货」与「tab 里实际显示什么」**复用同一个筛选器**（H5 传 `visiblePlanOptions`
的计数进 `availablePeriods`，原生用同一个 `filter` 判空），不另写一套「有没有月付档」的规则——
两套规则一旦漂移就会出现「tab 点得进去、里面空着」。因此面议档（在每个 tab 都展示）会让两个
周期都算有货，与实际渲染一致。H5 用派生值而不是在 load 里 setState 修正，避免先渲染一帧空列表再跳；
原生把 tab 文案与 `showPeriodSwitch` 预计算进 data（WXML 不能调函数）。两端各加静态/纯函数用例钉住。

### 2026-08-08 · 折扣展示移植到原生小程序端 · 影响面：app/weapp-native 方案页

去 Taro 迁移后微信端从 `app/weapp-native/` 出包，而折扣 UI 此前只写在 Taro 侧（现为 H5 专用），
线上小程序拿到服务端的 `promotion` 字段却整个忽略——用户只看得到 ¥3,980，看不到划线原价、
折扣角标与立省。本次把同一套版式落到原生页：`normalizeOption` 增加 `promo`（`promoView()` 预计算
`discountLabel/kickerText/listPriceText/saveText/deadlineText`）与 `priceUnitText`，报价对象补 `quote.promo`；
WXML 用大号现价 + 周期单位替换标题行右侧的小字价，优惠档叠加右上角实心折扣角标、活动名 kicker、
划线原价、立省胶囊、可选截止日，并整卡换本命色描边 + 顶部晕开底；确认弹层补「挂牌价 → 活动名·折扣 -¥X」
两行并给折扣行强调色，自动续费说明补一句「优惠结束后不会按原价自动扣款」。

关键约束与 H5 一致且新增静态用例钉住（`app/scripts/native-weapp.test.mjs`）：折扣率与立省金额只用服务端
下发的 `promotion` 字段，端上不得相减或相除；**WXML 不能调函数**，所有文案必须在 `setData` 前算完，
模板里不得出现价格算术；促销色只用 `--accent*` token（本命色 6 套主题，写死红会在其中 5 套里显脏）。
原生 mock 增加一档带 `promotion` 的夹具，本地 mock 包即可走查排版。

### 2026-08-08 · 套餐挂牌价/优惠价与生效时间（小程序显示折扣费率） · 影响面：SSOT 契约 + prisma schema（纯加法）+ server 定价读路径 + 运营后台「商品 · 套餐」+ 小程序方案页

运营侧新增三件可配项：**挂牌价**（原 `Plan.price`，语义收敛为标价）、**优惠价** `promoPrice`、**生效时间窗** `promoStartsAt/promoEndsAt`，另加只展示的活动名 `promoLabel`。窗口到点自动切换，不需要人工二次改价：未到生效时间按挂牌价卖（可预约调价），过了结束时间自动回挂牌价。后台列表行直接回显「现价 + 划线挂牌价 + 折扣角标 + 生效状态」，运营不用自己心算用户看到的是几折。

服务端把「此刻该收多少钱」收进 `services/planPricing.ts` 一个出口：`withEffectivePrice()` 把 `price` 换成成交价、把挂牌价挪到 `listPrice`、并算好用户侧折扣对象 `promotion`（含 `discountLabel`「1折」、`savedFen`、`endsAt`）。理由是报价、条款哈希、权益账本快照、委托代扣授权额读的都是同一个 `plan.price`，逐处判断必漏。已接入 `GET /plans`、`/plans/options`、`/plans/:id/quote|order|contract-order|purchase`、`quotePlanChange` 的在册档、`buildOrderSnapshot` 与 `scanAutoRenewals`。**开发期被新用例抓到一处真实资损路径**：订单快照 `buildOrderSnapshot` 原样存挂牌价，回调入账优先读快照，导致 `PlanEntitlement.listPrice` 记成 ¥39800——按 ¥3980 买的档在后续升级里能抵掉 ¥39800；已改为快照冻结下单时的成交价。

护栏：`1 ≤ promoPrice < price` 且只允许配在正价档（`price>0`）上，写入口 400 拦截、读出口再兜一次底。这保证生效价恒为正，`price<=0`（免费层不设到期）与 `price<0`（面议档禁止自助购买、档位置顶）的语义不会被优惠翻转，调用方无需为优惠新增分支；`withEffectivePrice` 同时固化 `tierRank`，避免空 tierRank 的存量档因优惠掉档位、把升级判成降档。已开自动续费的档配优惠时，优惠结束后 `scanAutoRenewals` 发现成交价 ≠ 授权金额会转 `cancel_pending` 停扣并等用户重新确认，不按挂牌价静默续（用户侧确认页也写明这一点）。

折扣率只有服务端一份实现（中式「折」，一位小数，深折下限 0.1 折、浅折写「限时优惠」不写「10折」）；小程序 `promotionKicker/promotionSave/promotionDeadline` 与后台列表都只做文案拼装，不按价格自己算——避免「显示 1 折、下单扣原价」。

小程序方案卡的价格区按促销转化重排：价格从标题行右侧的小字提为整卡主角——所有档共用同一套结构（大号现价 + `/年` 周期单位），优惠档在同一行接上划线原价与「立省 ¥X」胶囊，上方是活动名 kicker，下方是配了结束时间才出现的「优惠 X 月 X 日 截止」；整卡换成本命色描边 + 顶部晕开的浅色底，右上角一枚实心折扣角标（全屏唯一的高对比色块）。**不给优惠档另换一种排版**——同一列表里两种版式看起来像坏了，促销感靠角标、底色与原价/立省的对比拉出来。颜色全部走 `--accent*` token：本命色有 6 套主题，写死促销红会在其中 5 套里显脏。确认支付弹层保持清单式（挂牌价 → 活动名·折扣 -¥X → 方案价格 → 本次实付），只给折扣行上强调色，不做角标底色——付款前的界面越吵，用户越要停下来重读。游客列表、登录后列表、确认弹层三处一致。测试：新增 `server/test/planPromotion.test.ts`（15 例，覆盖折扣率算法、生效窗左闭右开、报价/订单/账本三处金额一致、后台护栏与审计）与 `app` 两条纯函数用例。部署带 `cd server && npm run db:push`（4 个可空列，纯加法）。
### 2026-08-08 · 问策底栏改用 Lucide 双对话气泡 · 影响面：原生微信/H5 底栏

撤销军师帽图标及其全部自绘 SVG、构建分支和尺寸补偿，问策改用固定版本 `lucide-static@1.27.0` 的 `messages-square` 双对话气泡，直接表达会话、交谈与持续问策。原生微信由构建器从 Lucide 官方包生成全部本命色资源，H5 同步使用该官方图标的原始路径；显示尺寸回归通用 22px，与军情、军令和老板保持同一线宽与图标体系。静态回归同时禁止自绘帽子重新进入源码或构建产物。

### 2026-08-08 · 问策军师帽统一为 Lucide 风格单线图标 · 影响面：原生微信/H5 底栏

问策底栏原品牌帽使用实心矢量描摹，小尺寸缩放后每个形体会露出内外两条边缘，与其余 Lucide 单线图标明显割裂。现严格沿原稿比例保留左侧立边、拱形帽身、三道弧形帽骨、右侧内卷纹和矩形帽座，只把每个有厚度的填充形体收成中心单线；成稿为 24×24、2px、圆角端点与圆角连接的纯描边 SVG。未选中与六种本命色选中态共用同一结构，仅替换颜色。原生底栏显示尺寸由补偿旧稿大留白的 28px 收回 24px，与其他 22px Lucide 图标按实际笔画做光学校准；H5 同步使用同一源图。新增静态回归，禁止军师帽重新变成实心填充或无描边素材。

### 2026-08-08 · 微信手机号绑定前置为一键注册登录 · 影响面：原生微信登录与新账号补全

原生微信主入口由“微信账号登录 → 第二页再绑定手机号”收成一次官方授权动作：用户先主动勾选协议，主按钮才切换为 `open-type=getPhoneNumber`；点击后同步取得手机号 `phoneCode` 与 `wx.login` 的 `loginCode`，调用既有 `/auth/wechat-phone` 直接注册/登录并关联微信身份。拒绝授权时继续提供短信验证码登录/注册，不阻断用户。新账号随后的“先让军师认得你”只补称呼和可选头像，不再重复出现手机号表单；原生 mock 同步走稳定手机号的一键登录真值。未勾协议时不会提前弹手机号授权，避免平台授权先于用户同意。原生与 H5 的用户协议、隐私政策，以及微信后台隐私申报清单同步改为真实的手机号授权口径，明确需申报 `getPhoneNumber`，不再沿用“微信登录不收手机号”的旧说明。

### 2026-08-08 · 新注册补齐手机号绑定，附件允许无文字直接发送 · 影响面：原生微信/H5 登录与对话

微信新账号的“先让军师认得你”注册补全页新增手机号绑定硬闸：优先使用微信 `getPhoneNumber` 一键绑定，拒绝授权或平台能力不可用时可用 `scene=bind` 短信验证码兜底；手机号登录创建的账号直接显示已绑定。称呼与手机号完成后才进入本命色和首判仪式，头像继续可选；老账号不被重复强拉，设置页仍可更换手机号。原生 mock 同步按账号保存绑定结果并返回契约完整字段，便于本地预览走完注册主链。

对话发送条件由“必须有文字”改为“文字或附件任一存在”：图片、文件、案卷、方案或资料引用上传完成后发送键立即可用；用户未输入文字时，客户端会生成一条自然可见的“通读附件并给出关键判断”请求，与引用一并发送，避免向后端提交空 text。上传/长文归卷尚在途或失败时仍维持原硬拦，原生微信与 H5 同口径。

### 2026-08-08 · 修复军师提问协议 JSON 泄漏到正文 · 影响面：对话生成网关 + 原生微信/H5 历史消息

模型偶发漏掉 `ask` 围栏、直接在回复末尾输出问题数组时，旧网关会把该数组当普通 Markdown 正文保留，随后兜底抽取又生成结构化问答卡，用户因此同时看到 JSON 代码和正常选项。现服务端统一识别标准 `ask`、合法 `json` 围栏和单独成行的裸 asks JSON，只有能严格归一为问题与选项时才从正文剥离并作为 `ChatReply.asks` 交付；普通业务 JSON 与行内代码保持原样。原生微信与 H5 的历史消息收口层同步兼容已落库旧数据，且只在尾部 JSON 与结构化问答卡完全一致时清理，确保问答卡成为选项唯一可见出口。

### 2026-08-08 · 原生军师回复接入开源流式 Markdown 打字机 · 影响面：原生微信对话渲染 + 分包体积 + 本地验收

原生对话此前把服务端每个 SSE token 直接整段 `setData` 到不断增长的消息文本，并在同一 token 上反复触发滚底与 Markdown 尾段更新；微信逻辑层到视图层的桥接频率随网络突发节奏抖动，所以视觉上会成批跳字而不是稳定打字。现固定引入 MIT 的 `towxml-stream-typewriter@1.0.3`（commit `5b64114d...`）到 `packages/main` 分包，只替换普通军师回复的“正在输出”文字层：SSE 只更新组件缓冲，组件按 6ms 稳定节奏局部解析新增 Markdown 并复用旧节点，滚底收敛为 180ms；网络完成、停止与页面卸载分别走组件既有 finish/stop 生命周期。历史消息、方案卡、问答选项、资料引用、登录和后端协议保持不变。

上游许可证、版本和 commit 已随源码保存；本地仅把已弃用 `selectable` 改为 `user-select`，并清空未启用的 LaTeX/YUML 外部 HTTP 地址，组件不新增第三方网络请求。新增静态回归，锁定组件来源、事件生命周期，并禁止 SSE token 路径重新整段 `setData`。未上传微信开发版，继续由本地 DevTools/真机长回复确认真实帧率与滚动手感。

### 2026-08-08 · 微信端从 Taro 完整切换为原生小程序运行时 · 影响面：app 微信端 + H5 构建隔离 + 发布工具 + 本地验收

微信端新增 `app/weapp-native` 原生 Page/Component、WXML/WXSS/JS 实现，覆盖 `app.json` 的 38 条主包/分包路由；`build:weapp*` 改由 `build-native-weapp.mjs` 输出 `dist-native`，Taro/React 仅保留 H5 并输出 `dist-h5`。发布元数据升级为 schema 2 + `runtime=native-weapp`，release/upload 会拒绝旧 Taro 微信包；构建校验路由四件套、JS 语法、产物无 Taro，以及聊天 textarea 不得绑定 `value`。原生聊天只把输入写入普通 JS 草稿，编辑时不 `setData` 回灌，规避华为手机 + 百度输入法语音转文字重复、光标跳尾和连删后文问题；SSE 流式、停止生成、附件、登录与主要业务 API 均接入原生服务层。

五个主 Tab、聊天、登录、设置、首次入局、协议与方案管理复用既有视觉 token/页面 SCSS，头像和背景资产沿用原资源。问策底栏保留品牌定制军师帽，微信登录使用固定版本 Simple Icons WeChat 品牌 SVG（CC0-1.0），除此之外的导航、操作、状态和返回图标（包括搜索框清除键）统一使用 `lucide-static@1.27.0` 的 ISC 授权 SVG，构建产物附带来源与许可证；自动测试拦截 Unicode/emoji 字符图标，避免局部又混回手写符号。原生可复制文本统一改用 `user-select`，不再触发微信已弃用 `selectable` 的警告。微信开发者工具 RC 对外层 `miniprogramRoot` 热重建存在旧索引残留，构建同时生成可直接导入的 `dist-native/project.config.json`；本地已用生产 API server 包逐页编译并打开五 Tab 与聊天，未执行 preview/upload。新增原生路由、输入法守卫、图标口径和产物隔离测试，工程与部署文档同步改为原生微信 + Taro H5 双实现口径。

按真机截图继续收口组件样式隔离细节：`TabHeader` 在组件自身建立定位上下文，背景「我 / 令 / 势」完整落在微信胶囊下方；登录全屏层通过 overlay 真值隐藏 custom tabbar，关闭按钮改为高对比白色 Lucide；游客老板页登录按钮显式定高并垂直居中。登录主按钮移除迁移期「微」字圆标，恢复 21px 微信双气泡品牌图形，手机号登录页返回入口同步恢复 15px 浅色品牌图形；两个协议选择框都改为浅米白底 + 深绿 Lucide check，不再出现白勾落在浅底上而肉眼消失。军令页今日战役卡不再直接倾倒方案长文，统一去除 Markdown 标记和拼音前缀、展示紧凑摘要/来源/日期/进度，并补回提醒节奏卡；近 7 天军令按真实日期窗口筛选。默认 mock 下 38 条原生路由已按游客、已登录与未建档状态逐页加载，零页面异常；应用测试共 39 条原生/构建脚本断言与 85 条 H5 纯函数断言全绿。

同轮继续按开发工具截图修复三个原生默认样式回归：军情的经营战局/时运策/命盘分析点选项恢复本命色文字与边框；天时日历、命盘报告的「打开 + Lucide 箭头」固定同一行；方案卡与支付确认的原生按钮清除默认内边距/描边并以 flex 双轴居中，续期、升级、购买文字不再偏上。新增对应静态回归断言。

继续按对话与设置截图收口：原生对话标题改为与微信胶囊同排，右侧操作按胶囊宽度避让，消息区顶部由 133px 收紧到 99px；两个非受控 textarea 和问卷输入的 `adjust-position` 改为真实布尔 false，避免系统自动顶起与手动键盘高度叠加，键盘出现后只滚到最新、失焦归零。底栏按 SVG 实际笔画包围盒放大留白较多的军师帽与锦囊图标，非选中态视觉高度统一；设置页保存身份、绑定手机号、删除账号和色盘确认按钮统一清除原生默认内边距/描边并双轴居中。

老板页经营统计三卡补回迁移时遗漏的并列 `card` 类，重新复用 Taro 原稿的 `--line-strong` 实边与双层卡片阴影；案卷、方案、资料三格不再与页面底融成一片，并新增通用类完整性回归断言。

老板页服务双卡重新对齐 Taro 原稿层级：老师卡恢复“图标与名称 / 微信号或分班入口”上下两行，班级群恢复“群组图标 / 标题与服务状态”左右两列，删除迁移时额外塞入并挤乱排版的卡尾箭头；老师卡深绿图标底改用白色 Lucide 消息图标，避免绿底绿图视觉消失，并增加结构回归断言。

全局收口原生自定义导航顶部空间：此前非 Tab 页把微信胶囊 `bottom` 先渲染成整段空白，再另起 48–52px 返回/标题行，算力、设置、协议、资料、方案、海报等页面因此普遍多出一层假导航。现由 `capsuleMetrics()` 统一输出胶囊 `top/height/right/bottom`，36 个页面根节点透出同一组 CSS 变量；普通详情、native-safe、form、report、settings、plans、legal 与 onboarding 标题均直接和微信胶囊垂直同排，正文从单层导航底部开始。五个主 Tab 的品牌大标题仍从胶囊下缘起排，不侵入系统命中区。新增静态回归，防止任何一种旧页头重新叠回第二层高度。影响面：原生微信全部自定义导航页面与首次入局；H5 不变。

按公司与事业架构页实拍二次校准非 Tab 导航：返回按钮最小行高统一为 36px，并与微信胶囊按视觉中线对齐；按钮底部至分隔线固定保留 10px，修复边框与按钮贴边。二级页标题不再按扣除右侧胶囊后的剩余区域伪居中，统一在返回按钮后左对齐；form/report/settings/plans/legal 与普通 safe header 同口径，右侧真实操作仍保留、空配平占位统一移除。新增导航几何与标题对齐回归断言。

按原生多行对话框实拍恢复 Taro 原稿的上下两层输入结构：非受控 textarea 独占上方正文区，附件加号与发送/停止键进入独立底排并左右对齐，不再绝对定位到段落两侧；多行文字增长时两个操作保持稳定基线，字数提示随发送键同行。按钮同步清除微信原生描边，composer 仍由实际高度驱动消息区避让，不改华为 + 百度输入法的非受控输入铁律。新增结构与定位回归断言。

恢复在游客浏览改造中被删掉的新账号注册与入局主链，并同步迁入原生端：微信/手机号认证后若缺称呼，先进入历史“先让军师认得你”身份页，称呼必填、微信头像可选且走真实 `/me`/头像上传；权威未建档账号保存称呼后自动进入入局仪式。原生 onboarding 不再使用迁移期简化的“圆角四步顺序题”替代页，改为与 Taro 原稿同结构的六色卡与批语、三题 chip 云/其他自填、公司选填、Profile 保存硬闸门、quickscan 初步军情打字机、主要矛盾和今日一事，完成后继续五 Tab 功能点亮。已入局老账号不重复进入，中途退出由战局说明卡续做；H5 登录同样恢复身份页与自动导航。原生 mock 新账号同步移除“主公”假称呼，确保本地预览也真实经过身份补全；新增跨原生/H5 的注册主链回归断言。

里程碑日志尝试同步 Notion：页面在现有 Chrome 登录态可打开，但自动编辑连续超时；为避免盲写或重复插入，本次未提交远端文档，待补内容已明确记入 `AGENTS.md` §13，仓库本条仍为当前完整真源。
### 2026-08-08 · 补三期的写回缺口：切到 V2 后后台改配置必须真的生效 · 影响面：server（迁移体从 scripts 挪进 src）+ 新增 1 个测试文件 + docs

**这是三期我自己埋进去的缺陷，复盘时才发现。** 切到 `AI_CONFIG_V2` 之后，运行时读的是 `ai_route`，而后台写的仍是 `ai_model` / `ai_setting`——中间没有任何东西把改动投影过去。表现是：运营在后台改完配置，页面显示已保存、审计日志有记录、旧表里确实变了，**但线上纹丝不动，且没有任何报错**。所有东西看起来都对，是最难排查的一类故障；要恢复只能有人手动重跑一次迁移脚本，而没人会知道该重跑。

**修法：投影而不是另写一套同步。** 新增 `services/aiRoutes.syncV2FromLegacy()`，直接复用迁移体——它本来就是幂等的（端点按 `legacyModelId` upsert、凭证按 key 去重、路由成员全量重放）。另写一份同步逻辑迟早会和迁移分叉，而分叉的那天就是这个故障重新出现的那天。挂在五个写路径上：`setAiConfig` / `syncActiveSetting`（切换生效模型）/ `addModel` / `updateModel` / `deleteModel`，以及 `PUT /admin/ai-routing`。V2 没开时是空操作；投影失败只记日志不抛——配置已经写进旧表了，投影失败不该让后台的保存请求变红。

**顺带修掉迁移的一个不完整**：此前只做「按旧表算出该有什么」的增量，没有清理**孤儿端点**——运营在后台删掉一个模型后，它对应的端点仍留在路由里继续接流量。现按 `legacyModelId` 反查并清理。

**迁移体从 `scripts/` 挪进 `src/services/aiConfigMigrate.ts`**：它现在是运行时代码（投影函数），不再只是一次性脚本；`scripts/migrateAiConfig.ts` 退化成薄 CLI 壳。tsc 的 `rootDir` 也要求这么放。

**顺着同一条线索又查出两处断线（同类缺陷，都已修）**：
① **探活的能力回填到不了运行时**——`probeModelById` 写的是 `ai_model.capsJson`，切到 V2 后运行时读的却是 `ai_endpoint.capsJson`，中间同样没有投影。于是「探活证伪 → 校验器拦截 → 请求不再发 thinking」这个闭环恰好断在最后一环，而它正是二期的核心主张。现在探活写完也调 `syncV2FromLegacy()`。
② **`model_scope` 探活把查回来的模型清单扔掉了**——`MODEL_OUT_OF_KEY_SCOPE` 这条规则等的就是它，而取数层读的是 `capsJson.modelScope` 这个从来没有人写过、且 `EndpointCapsSchema` 是 `.strict()` 根本不接受的字段。一根线的两头从来没接上，规则写了却永远不会触发。现在 caps schema 收下 `modelScope`，探活写入、校验器读取（迁移会把 caps 一起带进 V2，两种模式都通）。

**验证**：新增 `test/aiV2Writeback.test.ts` **10 例**——改模型 / 改温度与思考模式 / 新增 / 切换生效 / 删除（含孤儿清理）/ V2 关闭时不写新表 / 投影失败不阻断保存 / 探活 caps 投影后真的影响请求组装 / 模型范围规则能被触发 / 没探过时不误报。server `tsc` 0 错、`npm test` **1409/1409**。

**这三处是同一类缺陷**：写路径改了旧表、读路径已经切到新表，中间少一次投影——共同特征是**不报错**，页面、日志、旧表全都显示正常。三期引入双表并存就必然带来这类风险，凡是「写旧表」的地方都要问一句「投影了吗」。

### 2026-08-07 · 重设计收尾：修掉 D1 的第三个入口 + 切换彩排 + 决策点证据收窄 · 影响面：server + admin + docs

针对「哪些还没做」的复盘，把四条待办里能做的都做掉，并在过程中发现一个一期漏修的缺陷。

**D1 还有第三个入口（新发现，已修）**。一期只修了 `/admin/ai-models/test` 与 `/admin/ai-config/test`；`gateway.pingAgentRuntime`——智能体自带接入（`providerMode=openai`）的探活——**同样自己拼 cfg + 调 `pingModel`**，在 `routingMode=pool` 下同样被端点池整体改写，测的不是这个智能体的端点。现补 `poolBypass: true`，并按设计稿决策点 5 的 B 项让它过 `validateEndpoint` 的 error 级校验（此前 Agent 这条路径完全不校验，`baseUrl` 粘成 `/v1/chat/completions` 也照测不误）。回归两例。这条正好印证了当初「唯独不要 C（明确不管）」的判断：盘点了五处配置只修三处，漏掉的那处就是缺陷藏身的地方。

**切换彩排（`test/aiCutover.test.ts`，6 例）**。生产迁移与 `AI_CONFIG_V2` 切换属运维动作、需要窗口，但**切换真正的风险可以先在测试库上按生产形态跑掉**：两个 claude 端点直连七牛、池开启、粘性开启、adaptive 思考、四档单价。`aiMigrate` 验「写出来的行对不对」、`aiRoutes` 验「读出来的配置对不对」，而这里验的是**第三件、也是真正会出事的那件**——切过去之后运行时拿到的配置跟切之前是不是同一份。逐字段比对运行时配置、比对组装出的 thinking 参数（方言不能在迁移里丢）、比对池成员的数量/权重/tier、比对四档单价，以及关掉开关后的回滚等价性。任一字段在迁移中丢失，两边各自的单测都还是绿的，只有这个文件会红。

**决策点 1 / 2 的证据收窄**（都没有据此改生产配置或记账常量——推断不是确认）。① 生产在用的 `/bypass/anthropic` **在七牛任何公开文档里都查不到**：FAQ 只讲 `https://api.qnaigc.com/v1`，官方 `qiniu/coding-helper` 写死 `ANTHROPIC_BASE_URL=https://api.qnaigc.com`。② 七牛模型广场的价目表**确有「缓存输入」档**（DeepSeek-V4-Pro 标「缓存输入 0.000025 元/K」），说明缓存读分开计价；但**没有单独的缓存写档位**——若七牛按输入价结算缓存写，我们默认的 `×1.25` 就是系统性高估 25%。两条都落成校验器 info 提示（`QINIU_ANTHROPIC_UNDOCUMENTED_PATH` / `PRICE_CACHE_WRITE_UNSET_QINIU`），让运营在改配置时当场看见，而不是躺在文档里。

**旧列删除自检（`scripts/checkAiLegacyDrop.ts`）**。「观察一个发布周期」是时间条件、压不掉，但「能不能删」不该靠人凭印象拍板：现在一条命令检查读路径是否真的切过去、每行 `ai_model` 是否都有对应端点、chat 路由有无可用成员、旧表开着的能力在新表有无对应路由、有无待确认 vendor 的凭证。**全绿也不等于现在就删**——仍需人工确认已观察满一个周期且期间没回滚过开关，脚本会把这两条打印出来。

**后台展示逻辑从组件闭包提成纯函数并补测**（`admin/src/modelGateway.ts` + 12 例）。运营后台的登录态实机走查我做不了——该页在管理员鉴权之后，登录要往表单里填 `ADMIN_TOKEN`，这是我不做的事。**这一条只能由你或运维完成**。能做的是别让判断逻辑处于零覆盖：方言展示（已固化 vs 推断中）、检测态展示（本次结果优先于历史值、从没测过要如实说「从未检测」）、嵌入/重排的保存前拦截，现在都是可单测的纯函数，JSX 只剩取值绑定。

**验证**：server `tsc` 0 错、`npm test` **1399/1399**；admin `tsc -b` 0 错 + `lint:ui` + `build` 通过 + `modelGateway.test.ts` **26/26**。

### 2026-08-07 · 大模型接入配置重设计二期 + 三期：方言表 / 互斥校验器 / 检测体系 / 四表归一化 · 影响面：server + admin + shared + Prisma（纯加法列 + 四张新表）+ 监控规则 + 新增 5 个测试文件 + docs

承接同日一期。设计稿 `docs/[OPUS5]AI_CONFIG_REDESIGN_2026-08-07.md`。**默认零变化**：`AI_CONFIG_V2` 不开就完全走旧表；方言表与校验器对既有两条生产链路逐位不变，由全矩阵等价测试锁死。

**二期① · 方言表：把「猜」变成数据（`llm/dialects.ts`）**。根因是 `provider: 'mock'|'claude'|'openai'` 一个字段同时扛四件事（厂商 / 协议 / 方言 / 就绪），信息丢了只能靠 `if (provider==='claude' && !baseUrl.trim())` 和 `/claude/i.test(model)` 两处推断补回来。现拆成 `WireProtocol`（请求形状）+ `Dialect`（同协议下的细节写法）+ `VendorCaps`（有没有这个能力）三个正交维度。**关闭思考有四种写法且各家不同**：Anthropic 官方整体省略、七牛等网关显式 `{type:'disabled'}` 且不得带 `budget_tokens`、OpenAI 协议**仅当运营开过时**才显式发（`explicit_when_configured` —— 这条极易在重构中丢掉：运营开过说明网关认这个扩展，工具/成果请求必须显式按下去，否则网关带着思考进多轮工具调用会破坏强制 `emit_deliverable` 收口）、以及压根没有该字段。`AiModel` 加**可空 `dialect` 列**（纯加法）——没有这一列，推断只是从三处 `if` 集中成一处，根因要拖到三期；后台端点行展示推断结果并提供「固化方言」一键写回。推断收敛到全仓唯一的 `inferDialect()`，且**严格复刻历史判据**（claude + baseUrl 空才算官方直连，非空一律网关——不「优化」成按域名认 `api.anthropic.com`，那会改掉既有端点的请求组装）。另加 `capsJson` 能力三态：探活证伪后 `caps.thinking='no'` 立刻压过模型名正则。**等价性由 `test/dialects.test.ts` 用 315 组全矩阵比对锁死**——把历史逻辑原样抄成 oracle，新旧任一组合不一致即红；两条刻意差异（`openai_official` / `mock` + claude 系模型名）登记在 `KNOWN_DELTAS` 并论证了不可能命中存量配置。

**二期② · 互斥校验器收口（`llm/validate.ts` + `services/aiValidation.ts`）**。此前「保存端点 / 入池 / 切换生效 / 保存路由 / 探活」五处各写各的 `if`：池协议校验在 `routes/admin.ts` 抄了三遍、判据还都是 `AiSetting.provider` 这个**拷贝值**；而 thinking 的约束根本没有保存期校验，后台能存下运行时必然 400 的配置。现收成一个纯函数（事实由取数层查好传入），五个入口共用，返回 `error/warn/info` 三级：error 拒绝保存、warn 可存但后台常驻黄标。规则含 `THINKING_UNSUPPORTED_DIALECT`、`THINKING_CAP_NO`、`THINKING_BUDGET_IGNORED`（DeepSeek 的 Anthropic 端点收下 `budget_tokens` 但忽略取值——不提示的话运营以为调大预算就想得更深）、`BUDGET_EXCEEDS_MAX_TOKENS`、`BASEURL_HAS_ENDPOINT_PATH`（七牛 FAQ 点名过的错法）、`AUX_ORIGIN_PROTOCOL_MISMATCH` / `AUX_VENDOR_UNSUPPORTED`（**两条独立否决**，只判协议会漏掉七牛 OpenAI 入口那种「协议合法但厂商没有嵌入」）、`POOL_PROTOCOL_MISMATCH`（判据换成**成员自身的方言**，不再用任何全局拷贝值）等。`test/aiValidate.test.ts` 30 例，重点覆盖每条规则「不该误伤」的那一侧——校验器最容易出的事故不是漏拦，是把正常配置拦住让运营改不动线上。

**二期③ · 检测体系（`services/aiProbe.ts`）**。从前只有一个按钮、一次 `'ping'`，只能回答「网络通不通」；而线上真正会炸的都不在覆盖里。现为 8 个独立检测项：`connectivity` / `model_scope`（`GET /v1/models` 验七牛 model groups）/ `thinking`（**按被测端点自己的方言真发一次**——2026-07-27 那次 400 只有真发才知道）/ `tools` / `streaming` / `long_output` / `embedding` / `rerank`。三条铁律：必须 `poolBypass`、必须与真实请求同一条组装路径、探活是真实计费请求故按 `kind='probe'` 单独记账并留 `AI_PROBE_SCHEDULED=false` 一键全停。结果落 `lastProbeAt/lastProbeOk/probeJson` 并**回填 `capsJson`** —— 探活说「不支持思考」，校验器下一秒开始拦截，这是「能力靠猜 → 能力靠测」的闭环。定时任务 `ai-endpoint-probe`（连通性 10min / thinking 1h / 模型范围 24h）+ `junshi_ai_endpoint_probe_*` 指标 + Alertmanager 规则 `JunshiAiEndpointProbeFailing` + 飞书卡片知识条目。注：该规则**不带 `signal` 标签**——本仓库 `signal` 的语义是成对 warning/critical 的抑制键，探活是先行指标只有一档。

**三期 · 四表归一化（`ai_credential` / `ai_endpoint` / `ai_route` / `ai_route_member`）**。消掉三笔结构债：① **双真相源**——「生效」不再是把 8 个字段拷进 `AiSetting`，而是 `AiRouteMember.primary` 一个指针；② **key 复制 N 份**——key 提到凭证上，一把 key 喂多个端点，换 key 只改一处；③ **用途混用**——新增 `purpose` 维度（chat / deliverable / aux / embedding / rerank / moderation），各有各的端点、权重与预算，**辅助档从此不再只能用 `AI_AUX_*` 环境变量配**（运营在后台看得见、测得了）。迁移脚本 `scripts/migrateAiConfig.ts`（`npm run ai:migrate` 预演 / `ai:migrate:apply` 写入）：幂等（`legacyModelId` 唯一键 + 凭证按 apiKey 去重，可反复跑）、只增不删（旧表一个字段都不动）、**vendor 推断不出时只标黄不阻断**（在这里拦住会把 chat 路由迁成空的＝把线上 AI 关掉，比 vendor 标错严重得多）、算不出任何 chat 成员时宁可不迁。读路径由 `AI_CONFIG_V2` 切换（默认关），**且只有该用途真有可用路由时才走新表，否则静默回落旧路径**——迁移没跑完、路由被清空、数据库刚恢复都不该让 AI 停摆；回滚＝把开关关掉。`llmPool` 的池成员在 V2 下来自 chat 路由；`getAiConfig` 把嵌入 / 重排路由投影回原字段，让 `services/{embedding,rerank}` 零改动。新增 `GET /admin/ai-v2-status` 与后台只读分区（切换故意不做成一键开关：这是需要迁移窗口 + 观察期的读路径切换）。

**验证**：server `prisma generate` + `tsc --noEmit` 0 错、`npm test` **1391/1391 全绿**（新增 `test/{dialects,aiValidate,aiProbe,aiRoutes,aiMigrate}.test.ts` 共 85 例）；admin `tsc -b` 0 错 + `lint:ui` 通过 + `vite build` 成功；app `tsc --noEmit` 0 错。**未做**：运营后台的登录态实机走查（该页在管理员鉴权之后，登录需填 `ADMIN_TOKEN`）；生产迁移与 `AI_CONFIG_V2` 切换（需迁移窗口，属运维决定）；旧列删除（按设计稿应观察一个发布周期后再做）。设计稿 §8 的五个决策点仍待拍板。

### 2026-08-07 · 大模型接入配置重设计一期：修四个已确认缺陷 + 补七牛预设 · 影响面：server + admin + shared + Prisma（纯加法一列）+ 新增/扩展 4 个测试文件 + docs

设计稿见 `docs/[OPUS5]AI_CONFIG_REDESIGN_2026-08-07.md`（六维度归一化目标结构、26 条互斥规则清单、检测体系、三期迁移路径）。本次只落一期：**不改数据结构语义，只修已实测确认的缺陷**，二期（方言表 + 校验器 + 检测体系）与三期（表结构归一化）另行排期。

**D1 · 「测试连接」在 `routingMode=pool` 下测的不是被测端点（已实测复现）。** 探活走 `pingModel → claudeRaw/openaiRaw → withEndpoint → resolveCandidates` 这条正常外呼链路，而传进去的表单配置**没有 `poolBypass`**，于是被 `llmPool.toCfg()` 整体改写：实测输入 `baseUrl=being-edited / model=model-being-edited / apiKey=sk-being-edited / temperature=0.3 / thinking=enabled·4096`，实际发出的第一候选是 `pool-a / pool-model-a / sk-pool-a / 0.9 / disabled·1024`，**无一字段相同**。后果：刚粘错的 key 照样返回「连通 ✓」；想确认某端点是否恢复却测到另一个；探活没有 `affinityKey` → HRW 的 key 恒为 `'anon'` → 永远命中同一个池成员，多测几次也发现不了。**这是「配置改完看着没问题、上线却出事」最直接的来源。** 修法：`mergedTestConfig()` 与新提取的 `mergedConfigTest()` 一律返回 `poolBypass: true`（与 `AI_AUX_*` 辅助档同一个 bypass 通道）。**两个入口必须一起改**——`/admin/ai-models/test`（模型表单探活）与 `/admin/ai-config/test`（全局配置探活）此前各写一份合并逻辑，只修一个另一个照样被劫持，故把后者的合并整块提进 `aiConfig.mergedConfigTest()` 收成同源纯函数。

**D2 · `POST /admin/ai-models` 静默丢弃池参数。** 路由层为 `poolEnabled` 做了协议校验（不匹配返回 409 `AI_POOL_PROVIDER_MISMATCH`），但 `addModel()` 的 `data` 里根本没有 `poolEnabled/weight/tier/maxConcurrency` 四个字段——校验通过后写库时被丢掉。契约 `AiModelUpsert` 声明支持、实际只有 `PATCH` 生效，于是「新增时勾了入池」静默变成未入池。修法：补写四字段，并把 clamp 提成 `clampWeight/clampTier/clampConcurrency` 三个常量供 `addModel`/`updateModel` 同源使用（`weight≥1` 是硬要求：0 会让 HRW 打分恒为 0，等于悄悄踢出池）；同时补上 `addModel` 后的 `__resetLlmPool()`，与 `updateModel` 同口径。

**D4 · 缓存写单价这一档在库里不存在。** `data/modelPrices.ts` 的 `ModelRate.cacheWrite` 有读取逻辑、注释也写着「运营需显式填 `rate.cacheWrite`」，但 `AiModel` 没有这一列、后台没有输入框、`buildConfiguredRateMap()` 也不产出这一档——**实际永远走硬编码的 `CACHE_WRITE_MULTIPLIER = 1.25`**，而这个 1.25 的前提（上游透传 Anthropic 缓存计价）至今未向七牛确认。修法：`AiModel` 加 `priceCacheWrite Float @default(0)`（**纯加法列，`db push` 安全**）+ 后台第四个输入框 + `buildConfiguredRateMap` 产出该档并**纳入同名模型的一致性判定**（四档只要有一档不一致就整体退回未校准，维持既有确定性回退口径）。**向后兼容**：未填/历史行 → `cacheWrite` 为 `undefined` → 折算继续按 `in × 1.25` 推导，与加这一档之前逐位相同。

**D5 · 嵌入 / 重排的「留空＝复用对话模型」是必错的默认值。** 服务端回退是 `cfg.xxxBaseUrl || cfg.baseUrl` + `cfg.xxxApiKey || cfg.apiKey`，而请求路径是 OpenAI 风格的 `${baseUrl}/embeddings`、`${baseUrl}/rerank`。**两条独立的否决理由**：① 对话端点走 Anthropic 协议时（生产正是如此），baseUrl 是 Anthropic 协议根，拼出的路径**协议上就不存在**；② [七牛官方 FAQ](https://developer.qiniu.com/aitokenapi/12897/how-to-use-ai-token-api) 明示「暂未提供文本向量/Embedding 模型」——**这一条协议上是合法的**（`api.qnaigc.com/v1` 是标准 OpenAI 兼容），所以只判协议会漏掉它。修法：新增 `admin/src/modelGateway.ts` 的 `auxReuseBlock(provider, baseUrl)`，两条理由都判；命中时后台禁用「留空」、把 baseUrl/Key 标为必填、给出具体原因，并在保存前拦截。**不改任何运行时行为**——只加闸门与文案（生产 `embeddingEnabled` 现状待确认，见决策点 3；若从未开启则 D5 是陷阱而非现役故障）。域名清单是一期的临时兜底，二期由 `VendorPreset.caps.embedding` 取代。

**D7 · 生产在用的厂商不在预设表里。** `AI_PRESETS` 12 项里没有七牛，默认值还指向已不在用的 Agnes（`baseUrl=apihub.agnes-ai.com/v1`、label「Agnes 2.0 Flash」），运营接七牛只能手打 bypass 路径。修法：**一个厂商可能要占两条预设**——同一家的 OpenAI 协议与 Anthropic 协议是**两个不同的 baseUrl**（七牛 `…/v1` vs 根路径、DeepSeek `/v1` vs `/anthropic`、火山 `/api/v3` vs `/api/coding`），选错入口就是上线后 404/400，协议不是「模型名的属性」。新增 `qiniu-anthropic` / `qiniu` / `deepseek-anthropic` / `volcengine-anthropic` 四条，note 里写明各家方言差异（七牛 `disabled` 不得带 `budget_tokens`、DeepSeek 的 `budget_tokens` 被忽略、火山那条来自 Coding Plan 形态需直测）。**model 只在已实测可用时才预填**（七牛 Anthropic 填 `claude-opus-4-6`，2026-07-27 生产直测过），没验证过的一律留空并把查法写进 note——预填一个不存在的模型名，失败时看起来像我们的 bug，比留空更糟。`AiSetting` 的 Agnes 默认值改为 `mock`/空（未配 key 时 `effectiveProvider` 本就降级 mock，这里只是让库里的值与事实一致；`agnes` 预设本身保留，不动既有环境）。

**验证**：server `prisma generate` + `tsc --noEmit` 0 错、`npm test` **1306/1306 全绿**（新增 `test/aiProbeBypass.test.ts` 6 例含一条**反向锁**——先证明不带 `poolBypass` 时确实会被池改写，再证明修复生效；新增 `test/aiModelUpsert.test.ts` 9 例覆盖池字段落库/clamp 同源/缓存写档存取/预设完整性；扩 `test/aiRates.test.ts` 至 9 例覆盖第四档）。admin `tsc -b` 0 错 + `lint:ui` 通过 + `vite build` 成功 + `modelGateway.test.ts` **10/10**（新增 7 例锁住两条否决理由、子域名命中、相似域名不误判）。运营后台页面本身未做登录态实机走查——该页在管理员鉴权之后，登录需要填 `ADMIN_TOKEN`，未做。**未做**：二期（`dialect` 列 + 方言表 + 互斥校验器 + 检测体系）、三期（四张新表归一化）；决策点 1–5 待拍板。

### 2026-08-06 · 监控告警整体梳理并升级高信息量飞书 Card 2.0 · 影响面：server + Prometheus/Alertmanager + 运维配置/文档

API 时延与错误率完成生产 SLO 重定基线：生产 24h 数据显示原“普通接口”P95 的 0.49 秒主要来自 `/api/alerts/webhook` 同步等待飞书回执，并非用户页面变慢；旧规则还缺最小样本门槛，低流量下单个慢请求或单个 500 会被放大成 P2/P1。现统一改为“用户交互接口”口径，剔除生成/流式、上传、webhook、callback、metrics、health 等天然长耗时或控制面路径，阻断“通知接口慢 → 再通知”的自激风险；P95 与 5xx 均使用 15 分钟窗口且要求至少 20 次请求。生产 P95 默认线由压测容量护栏 200ms/500ms 改为线上体验 SLO 800ms/2s（预警持续 10m、严重持续 5m），5xx 严重线保留 1% 但同样加样本门槛。Grafana API 总览同步改为相同筛选、窗口和色阶；后台新增“接口告警最小样本量”配置项。首次发布验收同时发现 Grafana 容器的 dashboard bind mount 为空，界面仍在使用数据库中的旧看板；部署脚本现对比看板目录哈希、校验主机/容器 JSON 数量，变化或不一致时强制重建 Grafana，避免看板代码已更新但线上未生效。生产最终部署 `15647b7`：Grafana 自动重建并确认挂载 4 个看板，Grafana API 返回“用户接口 P95（15m）/ 用户接口 5xx 率（15m）”及新查询；Prometheus 51 条规则全部加载，三条 API 新规则 health=ok，运行阈值为 800ms/2000ms/最少20次，当前用户接口 P95 约 24ms且无活动告警，API/DB 健康、近 10 分钟无 warning/error。

告警口径按可处置性再次收紧：`JunshiChatUsageEstimated` 只是正常兜底统计，没有独立人工动作，已撤出 Alertmanager 并继续保留为 Grafana 指标；真正需要通知的“模型用量数据缺失”与“对话生成任务异常接管”拆开说明成本报表影响和用户体验影响。用户可见摘要统一改为自然中文，不再直接暴露 `provider / usage / fallback / sweep / GenerationJob` 等实现词，并增加回归测试防止重新引入。

飞书通知由一行 text 升级为 Card 2.0：Alertmanager 改按 `category + severity` 聚合同领域关联信号；卡片标题直接写具体故障，副标题固定 `P1/P2/P3 + 业务领域 + 当前信号`，结论区展示环境与时间。全局态势保留状态/信号数/持续或恢复耗时，每个信号新增“当前指标 / 告警条件 / 超限状态”三栏指标区，超限幅度或状态按级别高亮，恢复时明确显示已回落至告警线内；下方再展示现象、业务影响、处置建议、影响对象和 Grafana 看板按钮。告警风暴最多展开 8 条并明示剩余数量，外部标签与注解进入 Markdown 前统一转义。新增 `services/alertCard.ts` 告警知识字典，所有 alertname 都有中文标题、阈值解释、影响和动作；规则侧强制 `category/current/summary`，对账测试会阻止“只有 PromQL、没有可读卡片”的新规则进入。生产发布后用后台“发测试消息”向当前飞书机器人发送完整卡片作为验收，不以代码已合并代替线上渲染确认。

规则从 41 条补到 51 条可处置告警：新增 API 限流激增、模型调用错误率/P95/队列拒绝、模型日预算 100% 红线、支付自动对账停跑、创作失败率/AI 排版模板回退、主机文件句柄、数据库死锁与监控采集目标离线；动态阈值从 18 项扩为 20 项（API 限流频次、模型调用 P95）。成对预警/严重规则新增 `signal`，critical 只压住同信号 warning，避免不同告警因缺标签被误抑制；info 重复提醒降为 12 小时。四块 Grafana 看板从 81 个补到 95 个面板，新增采集目标/飞书转发自检、模型错误率/P95、支付自动对账心跳和创作失败/回退定位。后台“发测试消息”同步改为完整卡片验收，`server/.env.example` 新增环境名、Grafana 地址和卡片时区。

生产首次实发捕获到飞书 webhook `10002 invalid background_style`：Card 2.0 文档声明可用的 `rgba(...)` 在机器人入口被拒绝。三格态势分栏已去掉该非必需背景字段，保留分栏、留白和全部信息层级；回归测试禁止卡片重新带入 `background_style/rgba()`。最终生产部署为 `097069a`，`junshi-api` 健康、Alertmanager 配置通过、Prometheus 实际加载 51 条规则；后台实发测试卡获得飞书成功回执 `sent:true`。飞书 macOS 客户端可视验收确认：红色 P1 卡片标题为“普通接口延迟严重（测试）”，指标区完整显示“接口 P95 0.82 秒 / 严重线 0.50 秒 / 高于告警线 64%”，超限幅度按严重等级高亮，未退化为纯文本且无截断。Notion 工程变更日志因当前浏览器无可用登录会话暂未更新，已在 AGENTS §13 明确记录待补内容。

### 2026-08-06 · 生产发布 `9f7167e` 并上传微信小程序 `0.2.29` 开发版 · 影响面：production + server/admin/H5 + 微信开发版

生产已部署游客浏览与动作级登录调整：服务端、运营后台和 H5 均由提交 `9f7167e` 构建并切换，线上 `.deploy-version` 与该提交一致；`junshi-api` active、`NRestarts=0`、健康检查数据库正常，发布后 15 分钟无 warning/error。匿名 `/api/modules` 返回 10 项公开目录、匿名 `/api/plans` 返回 4 个方案，无效 token 请求公开模块仍严格返回 401；H5 与 `/admin/` 均返回 200。小程序按生产 server 模式重建并核对生产 API、版本与 Git SHA 后，以 `0.2.29` /「游客浏览与动作登录优化」上传成功，包体 1.3 MB（1412678 B）。本次只进入微信后台开发版；经营主体/备案/联系方式等外部事实与微信后台隐私指引尚未补齐，因此未提交审核或正式发布。

### 2026-08-06 · 登录关闭按钮动态避让微信胶囊 · 影响面：app 登录层

登录全屏层不再用固定 `right:18px` 摆放关闭按钮。打开时读取微信 `getMenuButtonBoundingClientRect()`，让按钮与原生胶囊垂直居中并保持左侧 12px 间距，避免不同机型上被右上角原生功能按钮遮挡；H5 与旧基础库保留 safe-area 兜底，同时补齐关闭按钮的可访问名称。

### 2026-08-06 · 游客页去权限解释文案，统一业务空态 · 影响面：app 五个主 Tab + 登录 + 方案页

删除 C 端「不登录也能看」「游客浏览」「公开浏览」「浏览不需要登录」「先随便看看」等自我解释型文案。问策页与锦囊页直接展示真实目录，不再额外挂游客说明卡；军情、军令、老板页改为「还没有战局判断 / 还没有军令 / 尚未登录」轻量空态，动作只写「去问策 / 登录」；方案页去掉公开浏览说明卡，购买按钮回归「购买 / 咨询」，点击后再由登录层说明本次目的。登录层保留右上角和遮罩退出，移除底部浏览提示；建档退出文案收敛为「稍后再建档」。动作级 `AuthReason` 继续保留，避免用户触发发送、购买、保存时不知道为何需要登录。

### 2026-08-06 · 小程序卡片层级与页面节奏精调 · 影响面：app 五个主 Tab + 对话 + 公开方案

按微信开发者工具 iPhone 12/13 Pro 逐页走查游客问策、军情、军令、锦囊、老板、总军师对话和公开方案后，收敛出三级间距语义：同组卡片 12px、独立内容块 16px、章节切换 24px，并在 weapp/H5 token 中同步定义；问策搜索/快捷卡/军师列表、军情登录提示与判断卡、军令三步卡与登录卡、锦囊导航/提示/能力列表、老板游客卡/登录卡/菜单分组均按该节奏重排。三列指标卡改为明确 8px gap + 等分伸缩，不再依赖 `31.8% + space-between` 产生只有约 5-6px 的偶然缝隙；对话开场气泡与四问卡、公开方案卡之间同步拉开。

通用 `.card` 修正为 `--line-strong` 实边，`--line` 继续只用于卡内分割线；快捷卡、四问卡和方案卡等未完全继承通用卡片的表面也同步补齐实边。登录全屏保持原有留白重心，不为追求统一而硬塞卡片或压缩品牌区。同步统一游客态页面 `Login / GuestNotice / AsyncState / Sheet / CoachMarks` 的组件样式导入顺序，避免 common chunk 覆盖关系随入口变化。

### 2026-08-06 · 小程序登录改为游客可浏览、动作级触发，手机号降为可选 · 影响面：app + server + 合规文案

冷启动与五个主 Tab 不再自动弹全屏登录；问策、军情、军令、锦囊、老板和军师对话均新增真实公共内容或诚实空态，游客可浏览军师人设与开场白、每日一句、能力目录、公开套餐价格、协议/隐私与客服。发送、历史/搜索、上传/保存、执行、购买和档案维护才按 `AuthReason` 打开登录层；登录层补齐右上角关闭、遮罩关闭和「先随便看看」，关闭后保留原页面及对话输入。`GET /modules` 新增严格匿名目录：无 token 返回公开价格与详情、有效 token 返回个性态、无效 token 仍 401；方案页游客改用公开 `/plans`，购买时再登录。

微信 `wx.login` 成功即完成账号登录，不再串强制绑手机号、头像昵称或建档；手机号验证码保留为主动替代登录，设置页新增可展开、可取消的短信绑定。首次入局建档改为自愿入口，恢复返回键并在三步均提供稍后退出。401 语义按请求发出时的 token 快照分流：有凭证失效仍全局清态并回登录入口，无凭证游客只由当前动作承接，不再误报「登录态已失效」。运营附身入口已从登录首屏移除，仅保留设置页长按版本号。

协议正文同步改正手机号、自动续费、隐私收集和退款实现口径，并清除业务规则类 `【待确认】`；经营主体/备案/地址/邮箱/管辖地仍需主体负责人给出权威事实，微信后台《用户隐私保护指引》也需运营完成，二者已记入 AGENTS §13，未补齐前不得提审。新增动作理由与匿名 401 纯函数测试、公开模块服务/HTTP 测试；app 85 例、server 全量 1280 例、server 公开模块 9 例均通过，app H5/server、小程序 server、server 与 admin 构建全绿。隔离 `junshi_test` 服务已完成 DevTools 游客五 Tab、对话输入保留、公开套餐与购买登录理由的运行验收，并将同一 server 包 auto-preview 推送到手机；手机端最终点击录屏仍由有设备的验收人完成。

同日完成 P0-9 实际接口复核并收紧隐私口径：当前包没有 `getPhoneNumber/getUserProfile/getUserInfo/getDeviceInfo`、剪贴板读取或位置接口；真实能力为用户主动触发的头像选择、相册/相机、微信聊天文件、保存相册、一次性订阅消息、客服会话，以及只写不读的剪贴板。隐私政策不再笼统声称采集“设备标识”，改为如实列明 IP、User-Agent/基础运行环境与访问日志，并在整改方案追加可直接对照微信后台的调用点/目的矩阵，防止多报或漏报。

### 2026-08-05 · 生产发布 `279fa6c` 并上传微信小程序 `0.2.28` 开发版 · 影响面：production + server/admin/H5 + 微信开发版

生产已完成纯加法 GenerationJob 数据结构迁移、AI 模型凭证明文化、server/admin/H5 构建与切换，线上部署版本为 `279fa6c`；API 健康、数据库、运营后台与 H5 均返回 200，`junshi-api` active，AI 历史密文字段为 0，Prometheus 41 条规则已加载。小程序按生产 server 模式与 `https://wxapi.aibuzz.cn/api` 重建，类型检查和构建元数据校验通过后，以 `0.2.28` /「断连续生成、内嵌战报与命盘军令修复」上传成功，包体 1.3 MB（1407403 B）。本次只进入微信后台开发版，尚未提交审核或正式发布。

### 2026-08-05 · 修复军令页未定义日期变量导致的运行时白屏，并给小程序构建补类型闸门 · 影响面：app + build

预发真机点击「军令」后路由已切换、相关 `/casefile`/`/me`/`/decisions` 请求也全部 200，但页面没有挂载任何节点。根因是战役卡引用了未定义的 `dateStr`；Taro/Babel 只做转译仍显示 `Compiled successfully`，真机首次渲染才抛 `ReferenceError`。现由 `todayDate` 明确派生月日文案，并新增 `npm run typecheck`：app 单测、weapp/H5 正式构建、生产与预发专用构建均先执行 `tsc --noEmit`，同类未定义变量不再进入预览或上传产物。

### 2026-08-05 · 命盘修改生辰入口与编辑区同位 · 影响面：app（命盘报告）

修复命盘报告里「生辰录错了？修改并重新立盘」入口位于命主档头、编辑表单却渲染在整份长报告页尾的问题。表单现紧跟命主档头展开，并在从档头、真太阳时提示或报告中段补时辰入口进入时自动滚到编辑区；表单字段、原始生辰回填和主动重排 `paipan-v3` 口径不变。

### 2026-08-05 · 取消 AI 模型凭证存库加密，保留旧密文无停机迁移 · 影响面：server + deployment + docs

按产品决策，`AiSetting` 的对话/Embedding/Rerank API Key 与 `AiModel.apiKey` 新写统一明文存库，不再让真实 AI 运行依赖 `APP_ENCRYPTION_KEY`；运营 API 仍只返回 `hasKey`，不向前端下发明文。新增 `aiCredentialStorage` 作为唯一读写口径：读路径兼容历史 `enc:v1`，写路径遇到旧密文先解开再落明文；新增幂等 `npm run secrets:decrypt-ai`，所有字段先成功解密后才在同一事务写入，错钥/缺钥 fail-closed，不会留下半迁移。

生产部署在服务重启前执行同一迁移，旧版本本就兼容读取明文，因此数据库切换不要求停机。预发仍从生产复制 `ai_setting/ai_model`，但不再把生产 `APP_ENCRYPTION_KEY` 持久写入预发；兼容窗口仅通过迁移进程环境临时传入旧钥，并在重启前硬验 AI 密文为 0。`secrets:encrypt` 同步移除 AI 表，避免后续运维命令反向加密；Agent/Dify/技能库/告警/图片供应商等其它业务密钥仍走 `secretBox`。接受的取舍是数据库读权限与备份持有者可见模型凭证，须继续以最小权限、备份 0600 和主机访问控制收口；无接口/数据库结构变化，小程序无需因本项单独发版。

### 2026-08-05 · 对话生成可靠性方案落地，并完成每日战报内嵌化与排盘 v3 · 影响面：shared + Prisma + server + app + monitoring + deployment + docs

新增持久化 `GenerationJob / GenerationAttempt / GenerationEffect`：新客户端以稳定 `clientRequestId` 建单，同一用户请求只落一条 user message、一次额度预留和一个生成任务；worker 用租约、心跳与 `leaseVersion` fencing 跨进程接管，按权威全文快照续流。页面退出、切后台、弱网或 HTTP 断开只结束订阅，不再取消后端任务；会话列表展示生成阶段，进入原会话按 `generationId + snapshotVersion` 恢复，不强制跳页，只有显式停止才写持久取消。生成中的输入仍锁定，服务端同时禁止同会话并发。同步兼容入口超过等待预算返回 202 后转轮询，不再空白收尾。

生产兼容旧客户端时，即使请求没有 `clientRequestId`，服务端也会生成一次性 `legacy-<uuid>` 并强制进入持久任务链路，避免旧包继续触发“断连即退款/丢结果”和旧结算分支；跨 HTTP 重传幂等仍只由升级后的客户端稳定 key 保证。

预发首次真实生成冒烟又发现部署脚本只复制生产 `ai_setting/ai_model` 密文，预发 `.env` 却没有生产 `APP_ENCRYPTION_KEY`，于是数据库校验显示 4 个带 key 模型、运行时仍全部解密失败并返回 `AI_UNAVAILABLE`。当时先补了同步且不回显地对账配置解密钥匙的止血；随后产品决定取消 AI 模型凭证加密，已由上方新条目的“临时解密迁移、预发不持有生产旧钥”替代。JWT、微信、支付等其它生产凭据始终不复制，预发真支付隔离仍保持。

同轮补正 `deploy-preprod-aicopy.test.sh` 中环境变量紧邻中文右引号却未加 `${...}` 的 Bash 展开歧义；旧写法在当前 locale 下把右引号字节并入变量名，导致回归脚本还没测到复制逻辑就因 `set -u` 退出。

用量改为按真实 provider attempt 统一结算：完成、截断、失败、取消、租约恢复与推荐选项补生成均累计 provider usage，缺失时保守估算；纯 mock、缓存命中及 provider 前审核拦截为 0。主回复先持久化，再用独立 `ask_recovery` attempt 在 3 秒预算内补推荐选项；补出的可见文本纳入用户/租户/会话成本归因、输出审核和禁用词审计，失败只少选项。进程若在 `finalize` 阶段退出，接管者只恢复推荐项与终态，不重新调用主 provider、不改写已交付正文；重进端也持续锁定输入直到 job 真正终态。结果终态与 `GenerationEffect` outbox 同事务登记，失败/stale effect 后续补偿投递；业务目标仍按 at-least-once 语义自行幂等。

同时完成相关止损与产品项：provider AbortSignal、首事件/流中空闲窗与续写墙钟、工具路径续写、残文/usage 保全、OpenAI 端点命中后再构造 body；长文归卷 uploading/failed 均禁止发送，失败不覆盖新草稿；每日战报改为 `GET /cards/daily` + `packages/work/daily` 登录态内嵌页，旧 canvas/发布入口已删除或 410、历史 daily 公开页 404；排盘升级 `paipan-v3`，新排/主动重排写 v3，存量 v1/v2 不改。补齐生成生命周期/首字/恢复/估算指标与告警，provider 前无 attempt 的确定 0 不误报为估算；部署脚本对监控单文件挂载做哈希重建，并把已存在但 exited 的监控容器拉起后做 readiness/SHA/规则数硬验收。已部署预发并完成真实断连续跑/重进恢复验收，生产尚未发布；生产发布后仍须按 `docs/CHAT_STREAMING_RELIABILITY_PLAN.md` §12.4 连续观察 24 小时。

### 2026-08-05 · 附件卡视觉层次重做：新增 --line-strong / --shadow-card 两个 token + 渐隐式深度 · 影响面：app（app.scss + app.h5.scss token；chat 页卡片/弹层样式 + 两个渐隐层）

**现象**（真机反馈）：粘贴长文卡「颜色太像了，比如边框」。

**定量核过，反馈准确**——问题是三块近似色叠在 60px 之内，且唯一的分隔线几乎没有对比度：

| 组合 | 对比度 | 结论 |
|---|---|---|
| `--line` on `--surface-2`（卡的边） | **1.12:1** | 画了等于没画 |
| `--accent-soft` on `--surface-2`（图标底） | **1.04:1** | 比边框更糊，图标像浮在虚空里 |
| `--surface-2` vs `--surface`（卡底 vs dock 底） | 1.13:1 | 卡与下方同色输入框读成一整块灰 |
| `--line` on `--paper`（已发出的 `.uref-card` 边） | 1.22:1 | 发出后的附件卡同样是一片糊白 |

**新增两个 token**（`app.scss` + `app.h5.scss` 双写，H5 无 `page` 节点）：
- `--line-strong: #D2CBB9` —— 卡片/附件的**实边**（白底 1.62:1 / `--surface-2` 1.43:1 / `--paper` 1.55:1）。看得见，又不至于变成硬黑框。**分割线继续用 `--line`，没有整体替换**。
- `--shadow-card` —— 三层递进 + 负 spread 的漫射阴影，给「浮在同色底上的卡」用。白卡压白底只靠边框会贴死在底上。

**卡片层次三件套**（`.paste-card`）：底色离开 `--surface-2`（改白，与下方输入框分开）→ 边走 `--line-strong` → `--shadow-card` 浮起。再加左侧 2px **本命色脊**，一眼认出「这是要带上的资料」，且随设置里的本命色走（六色已逐一验过脊与柔光环都跟 `--accent`/`--accent-glow`）。图标内核补一圈 `--accent-glow`。三种状态拉开距离：常态本命色脊 / 重复高亮改用柔光外环 + 淡底（不改尺寸、不引起重排）/ 在途脊不上色 + 压低阴影 + 徽标呼吸动画（原来的虚线边在 3px 直角上只显得潦草）。`.uref-card` 同步换边并给更轻的 `--shadow-sm`——已发出是「落定的引用」，输入区那张是「此刻要带上的」，层级上后者更亮。

**深度用渐隐，不用 backdrop-filter**：反馈提到「加一些模糊效果」，但 `backdrop-filter` 在小程序 WebView 不可靠，且 dock 本身不透明、底下没有东西可虚化，真正起作用的是渐变。新增两处 `pointer-events:none` 的渐隐覆盖层——`.dock-fade`（对话内容滑进输入区前先化掉，改前问卷卡正好被齐平裁在附件卡上沿）与 `.paste-body-fade`（预览弹层正文滑到动作条前化掉，改前切在半个字上）。两处同一手法，本组件不再另立第二种。用真实 `View` 而非伪元素（小程序端伪元素支持面窄），absolute 定位在 `.composer-dock` 盒外，不影响它的 `boundingClientRect`（`jump-latest` 靠它测高）。

**顺带**：弹层动作按钮的边也从 `--line`（白面板上 1.27:1）换成 `--line-strong`，并在正文与动作之间压一条分隔线；卡片按下与重复高亮都改成 `cubic-bezier(.32,.72,0,1)` 插值，瞬切读成「闪了一下故障」，插值才读成「回应了这一下」。

**新发现的既有问题已记 §13 TODO**：`app.h5.scss` 基础 token 块选择器带 `#app`（特异度 1,0,0）压过主题类 `.theme-*`（0,1,0），**H5 上切本命色完全无效**；weapp 端基础块是 `page`（0,0,1），主题类正常，线上无影响。是全局 token 级联的根，须单独开任务，不并入本次。

app 83 例全绿；weapp / H5 均 Compiled successfully；H5 面板走查：常态/重复/在途三态一屏对比、预览弹层、两处渐隐、六色本命色跟随均已确认。

### 2026-08-05 · 粘贴长文归卷的前端交互重做：卡面露内容 + 可点开看全文 + 按内容去重 + 用户轮改纵向栈 · 影响面：app（chat 页 + 新增 services/pasteAbsorb + 8 例单测）

**现象**（真机实拍两张）：主公把腾讯会议记录粘进对话框，输入框随即清空，上方只留一枚写着「粘贴长文 ✕」的小签——没有字数、没有内容、点一下反而把它删了。主公判定粘贴没成功，隔约一分钟又粘了一遍，于是挂出两份 2612 字的重复附卷；发出后气泡与附件卡还并排挤在同一行，排版彻底散掉。

**根因四处，逐一归位**：

1. **空窗期（最要紧的一处）**：`settlePaste` 同步清空输入框，但引用签要等 `await api.createKnowledge` 回来才 `setRefs`。弱网下（实拍第二张信号从 4 格掉到 2 格）这中间就是「框里的字没了、卡片还没来」，唯一提示是 1.5 秒就消失的 toast。改为**先落一张 pending 占位卡再打网络**——清空与卡片出现同帧，成功后原地换成真引用签，失败照旧回填全文。
2. **卡面信息量倒挂**：`refCardParts` 把 `粘贴长文·2612字` 按「·」拆成 title/meta，而输入区的 `.ref-chip` 只渲染 title——发出后的卡片反而比发出前更清楚。粘贴长文改走独立的 `.paste-card`：图标 + `粘贴长文 · 2612字` + **首行内容摘要**（`pasteExcerpt` 压掉换行取开头 42 字）。对齐 ChatGPT / Claude 的 pasted-text 附件卡，两家都在卡上露内容。
3. **点卡片是删除**：整张 chip 的点击走 `toggleRef`，想核对内容一点就把长文删了。改为**点卡片 = 打开预览浮层**（全文可滚可选中 + 复制全文 + 移除这份），全文取本地 `pasteTextRef`，零网络、点开即有；删除只留右侧 `✕`（`stopPropagation`）。这是 Claude 的可展开附件预览；ChatGPT 那侧「看不到内容、无法核对」正是其社区里最集中的抱怨，照抄它反而会继承缺陷。
4. **去重口径不对**：旧规则是「10 秒窗口 + 长度和首尾 32 字指纹」。实拍那条两头都不满足——隔了约一分钟（超窗），且第二次粘贴前先打了「还有会议记录：」，被 diff 裹进 pasted 段后指纹全变。改为**按内容去重、不设时间窗**，作用域 = 当前这一轮 composer（发出或撤掉卡片即忘）：去空白后互为前缀/后缀且短段占长段九成以上即判同一段，命中则不新建第二份，只 toast +高亮已在的那张卡。在途那一份也先按占位 key 记进账本，免得第一份还在打网络时又粘一遍照样出两份。

**排版**：`.msg.u` 原是 `display:flex; justify-content:flex-end` 的**行**方向，气泡与 `.uref` 成了并排的两个 flex 子节点——这就是实拍第二张里正文被挤成窄条、附件卡贴在右侧的直接原因。改为纵向栈（`flex-direction: column; align-items: flex-end`），并把附件卡渲染到正文**之上**：与输入区「卡片在上、输入框在下」同序，也与 ChatGPT / Claude 的用户轮一致。`.uref` 同时要 `width: 100%`——纵向栈里它若按内容收缩，子卡的 `max-width: 82%` 没有确定参照宽度可算，会被压到刚好裁掉元信息尾字（实测「3622字 · 附卷」缺 4px）。

**另外**：首次触发自动归卷时在卡下给一次性说明（`chat-paste-hinted` storage 标记），toast 一闪即逝教不会人。**未做**：不提供 ChatGPT 的「Show in text field」（把附件放回输入框）——本页发送硬上限 2000 字，把 2000+ 的长文塞回去必撞上限，是死路。

纯判定逻辑抽到 `app/src/services/pasteAbsorb.ts`（`diffPasted` / `pasteExcerpt` / `pasteNorm` / `isSamePaste`）并配 8 组单测，其中一例直接锚定实拍那条漏判路径。app 83 例全绿；weapp / H5 构建 Compiled successfully；H5 面板实测走查：单份卡面、重复粘贴只出一张、预览浮层、发出后两份附件的纵向栈排版均如实呈现。

### 2026-08-04 · 提问选项（```ask 块）在长回复里丢失：协议移到提示词最末 + 服务端兜底抽取 · 影响面：server（llm/schema + gateway + 两个 provider + metrics + tests）

**现象**：军师提了问题，端上不出可点选项。

**线上定位**（生产库只读查证，两条真实测试消息）：一条 2845 字的长回复结尾问了三个问题，`asks` 为空、正文里连半截 ```ask 围栏都没有（`truncated` 也为空 → 正常收尾），即**模型压根没输出这个块**；同一会话下一条 727 字的短回复正常带上了块，但把选项在正文里又用 Markdown 列表抄了一遍。ask 协议的代码链路（提示词注入 → `extractAsks` 剥离 → SSE 下发 → 端上 `ask-card` 渲染）逐环核查完好，不是链路故障。

**根因分两层**。①「回复越长、越容易丢块」是长期存在的模型遵从性问题：近 14 天「结尾提问的回复」带 asks 比例与平均长度明显负相关（1076 字 → 74%，3168 字 → 29%），规律贯穿本次部署前后。② 上一次「对话撞输出上限改为自动续写」（94f6ae6）把 `chatMaxTokens` 从写死 8000（thinking 与正文共用总闸）改成正文净额 + 思考预算叠加，线上 `thinkingMode=adaptive` 下即 8000+7000=15000。改动前 adaptive 的 thinking 会吃掉大半预算，长回复物理上写不出来；改好之后长回复第一次能正常产出，于是把①这个既有缺陷从「被截断掩盖」变成了天天可见。另外 `adaptive`/`enabled` 都被 Anthropic 强制 `temperature: 1`，格式约定的稳定性本就更差。

**改动**：
- `ASK_OPTIONS_DIRECTIVE` 从 `buildSystemParts` 的 stable 段（业务守则之后）移出，与 `CHAT_STYLE_GUIDE` 合成新的 `CHAT_TAIL_DIRECTIVE`，由对话路径拼在系统提示词**最末尾**（dynamic 段之后）。原先它前面还压着体例约束和整个 dynamic 段——线上一轮 dynamic 能有两万多 token 的参考资料/长期记忆/会话快照，指令离生成点太远。stable 段仍是独立 `cache_control` 块，缓存前缀不被打断；反而比原先「体例约束拼进 stable」更好——改体例不再废掉缓存。顺带收益：成果/工具路径不再收到对话专用的 ask 协议。
- 体例约束里「严禁输出 `[{"type":...}]` 形式的结构化 JSON」显式豁免 ```ask 块（ask 块本身正是 `[{...}]` JSON，这条排在协议之后，等于在禁止它）；「先给纲要再问用户展开哪一部分」补上按协议附块的回指；协议本身按线上两种失败形态各加一条（长回复复查、不要在正文重复列选项）。
- `claudeAdaptive` / `openaiAdaptive` 此前只拼 hint、**完全没有**体例约束与 ask 协议，一并补上 tail。
- 新增服务端兜底：`recoverAsks` 在「正文尾部像在提问 + `asks` 为空」时走 `completeJson`（辅助路径、已关思考、几百 token）把末尾问题抽成 asks，归一化与 `extractAsks` 共用抽出的 `normalizeAsks`。抽不出/超时/上游不可用一律静默返回原 reply——兜底失败绝不能让整轮对话失败。mock 降级路径不兜底（上游已不可用，再发一次只是白等）。触发闸门 `looksLikeAsking` 只看末 300 字，避免长回复中段的修辞性反问白烧调用。
- 新增指标 `junshi_chat_asks_recovered_total{outcome=recovered|miss}`：这是**模型对 ask 协议遵从率的反向指标**。涨说明提示词层失效了，该回去调协议措辞或考虑改 tool use；归零说明模型自己守约，兜底可以收窄触发面省钱。

**未做 / 留给后续治理**：
1. **ask 块改 tool use** 是最可靠的解法（模型对 tool schema 的遵从性远高于「在末尾追加代码块」），但 `chatCompleteStream` 要求 `!tools.length` 才走 provider 原生流式，加 tool 会把普通对话踢出流式路径、失去逐字体验。等上面那条指标能证明提示词层不够用了再做这个取舍。
2. **提示词缓存完全没命中**：本次三条 trace 的 `cachedInput` 全是 0，单轮 input 27379 / 29008 token 全价买。与 ask 无关，但是笔实钱，需单独查（端点亲和是否生效、stable 段是否真稳定、第三方网关是否透传 `cache_control`）。
3. **adaptive thinking 下的延迟离超时线不远**：本次实测单轮 94s / 96s，其中一条 96 秒、4057 output token 的请求走了 `clientGone`（退预留、不落库），用户白等且拿不到内容。流超时 150s、客户端 180s 的余量需要复核。

测试：server 1253 例全绿（新增 3 例：`normalizeAsks` 与 `extractAsks` 同口径、`looksLikeAsking` 只看尾部、`CHAT_TAIL_DIRECTIVE` 装配顺序回归闸）。

### 2026-08-02 · 微信官方自动续费完整接入并保留单次购买 · 影响面：app + server + admin + shared + Prisma + tests + deployment docs

方案购买确认页新增用户主动二选一：「单次购买」只买当前周期、到期后手动续费；「自动续费」使用微信支付委托代扣支付中签约，默认从不勾选。当前方案卡展示签约确认/已开启/关闭中状态和下一续费时间，并允许随时关闭；全局权限、APIv2 Key、回调或套餐模板任一未配置时自动隐藏该选项，现有单次购买不受影响。运营后台逐套餐配置是否开放及模板 ID，并显示“可用/待配置”；用户用量下钻可见真实订阅状态。

后端新增 `SubscriptionContract`，扩展 `PaymentOrder` 区分签约首单与周期扣款；接入官方 `/pay/contractorder`、`/pay/pappayapply`、`/papay/deletecontract`、`/papay/querycontract`、`/pay/paporderquery` 及支付/签解约 XML 回调。APIv2 MD5/HMAC 签名、XML 实体/XXE 防护、响应验签，以及按各回调实际字段执行的 mchid/openid/模板/协议号/金额一致性校验和既有权益锁共同 fail-closed；签约回调不错误强求官方未下发的 appid，18 位请求序列号严格落在 int64 范围内，重复 ADD/DELETE/到账通知均幂等。签约回调迟到或丢失时，scheduler 用正式开放的“查询签约关系”补激活；未付款保留 2 小时支付窗口，已付款待签约保留 6 小时回调/查关系窗口，不再 30 分钟误判失败。签约首单复用既校验订单状态与安全窗口，也逐项核对同一购买意图的套餐、金额、报价指纹和条款哈希；只有完全相同的可支付重试才复用原 `prepay_id`，终态、过期或载荷变化均 409，同意图并发也只允许一个请求外呼微信。scheduler 在权益到期前 24 小时申请续费，单周期最多两次；普通明确失败才延后再试，`SYSTEMERROR`、网络超时、响应验签/解析失败等“可能已受理”结果一律保留原单等待查单，绝不直接换单造成双扣。用户关闭续费时立即清空下一扣款时间；远端解约结果不确定则保持 `cancel_pending` 停扣并由 scheduler 重试，不恢复 active。代扣订单主动查单只作获权后的补偿链路，未开放灰度权限时仍以官方异步回调为主。用户只付款未签约、手动换档、改价、退款、远端协议已不存在及待解约协议均有明确收口，后台改价不会沿旧授权静默扣新价。新增 V2 XML/签名篡改、配置降级、自动续费下单/并发幂等、签约身份不一致、签约关系主动补偿、主动解约、签约/支付重复回调、失败通知、未知结果不换单与系统错误防双扣集成测试及部署配置清单；端上新增默认单次购买与不可用时强制回落单次的回归。

### 2026-08-02 · 方案购买与月度权益全链路重构：稳定档位、账本报价、支付幂等、退款状态机与不透明额度 · 影响面：app + server + admin + shared + Prisma + tests + deployment docs

小程序新增独立「方案与权益」页，当前方案固定置顶，只展示用量等级、服务端百分比状态、恢复日、有效期与手动购买口径；升级、续期、转年付、降档提醒、企业顾问、待支付继续和到账处理中均由 `GET /plans/options` 的服务端 relation/action 驱动，不再按名称或价格猜测，也不渲染 Token、精确咨询次数、点数/月或顾问数量。确认购买先取账本报价，显示原价、剩余价值抵扣、实付与新有效期；同一购买意图复用 `clientRequestId`，报价变化返回 `QUOTE_CHANGED`。订单页展示真实继续支付截止时间和退款中间态，支付文案按业务限制、取消、创建失败、支付失败、到账中分流；方案页新增到期提示、基于公开用量状态的轻量推荐和分阶段漏斗审计。

后端新增 `planFamilyKey/tierRank/usageLevel/usageLabel`、`PlanEntitlement/MonthlyCreditGrant/TokenQuotaAdjustment` 与订单报价/退款字段：商业档位与公开用量表达彻底分离，月付/年付同档月度权益后台原子同步；升级折抵优先按真实来源权益账本计算，退款只撤对应成功退款的来源。订单回调增加用户级权益锁，不同订单并发到账正确累计；同 intent 并发的唯一键竞态与关旧单误关自身均已收口。续期和同档转年不再刷满当月钱包，年付钻石按激活锚点逐月幂等补发。退款申请保留 PROCESSING/CLOSED/ABNORMAL，只有 SUCCESS 全额退款才写终态并回收权益，定时任务主动查退款补偿。回调验签改为 fail-closed，支持平台证书轮换、匹配序列号的静态证书和微信支付公钥，强校验五分钟时间窗及交易必填字段；所有微信 HTTP 请求统一 5 秒超时，production 发现任一免支付开关即拒绝启动。

运营后台套餐表单可配置 family、档位、公开用量名与状态阈值，并校验 standard/5x/20x 真实倍率；用户额度处置改为带原因、可选失效时间的临时增减和保留已用量的恢复标准。新增 `db:backfill-plan-commercial` dry-run/apply 脚本与测试矩阵，存量原始额度字段仅为旧版小程序兼容保留，新版客户端不读取。完整实施方案与验收映射见 `docs/SUBSCRIPTION_PURCHASE_UX_PLAN.md`、`docs/SUBSCRIPTION_PURCHASE_TEST_MATRIX.md`。

额度并发边界同步收口：跨激活锚点月度周期的惰性重置与预扣共用 `quota:<userId>` 事务锁，另一请求已重置后不再二次刷满。运营改档的损失保护继续返回 `daysLost`，不因新的用户权益事务锁而丢失既有提示契约。

预发支付隔离同步改为部署脚本硬保证：`scripts/deploy-preprod.sh` 每次都删除全部 `WECHAT_PAY_*` 真商户凭据，强制 `NODE_ENV=development` + `PAY_MOCK_SUCCESS=true`，同时关闭 `PAY_SANDBOX/ALLOW_DEMO_PURCHASE`，并在重启前 fail-closed 检查。这仅影响预发：可验真实订单、回调入账与权益状态机，不触发微信真扣款，不修改生产服务或生产库。
预发首次 dry-run 还抓到回填脚本误用不存在的 `Plan.createdAt` 排序；已改用 `sort + id` 稳定排序，保证 dry-run/apply 在真实 Prisma schema 上可执行且输出一致。

### 2026-08-02 · 后端 GitHub Actions 对齐 Node 24，消除 Node 20 异步测试误取消 · 影响面：CI（`server-integration.yml`）+ 工程测试基线（`AGENTS.md`）

`Server Integration` 的 build、Prisma schema sync 与业务断言均已通过，但 Node 20.20.2 的 `node:test` 会在 gateway provider 的 500 分支和 LLM 队列计时分支仍有待决 Promise 时提前结束事件循环，使 19 条测试被标记 `cancelledByParent`、job 以 exit 1 结束。这不是产品逻辑回归：同一组 28 条针对性用例在 Node 24.13.0 全部通过（0 cancelled）。后端 workflow 现使用与前端 CI 一致的 Node 24；禁止后续因“后端原先是 20”而降回该不稳定组合。

### 2026-08-01 · 资料预览统一为纯内容视图，修复溢出与 HTML 源码直出 · 影响面：app（智库资料确认页）+ server（文档解析/资料整理预览）+ 回归测试

确认前预览统一为纯内容文本，不再按原始文件的样式渲染：PDF、Word、Excel、CSV、TXT 使用其提取文本；Markdown 去掉标题/加粗/链接/列表等标记；HTML/HTM 文件去掉 doctype、标签、样式和脚本，仅保留标题与正文，并纳入可上传格式。服务端在入库时完成归一化，客户端对历史响应重复兜底，预览区使用原生纯文本而非 Markdown 渲染。预览滚动区按父卡片计算宽度、长链接/代码自动断行，最大展开高度从 300px 收紧到 220px；公共 Markdown 正文、列表、表格和代码块也补上同一断行保护。不再出现预览框越过卡片右边缘、长内容挤压确认操作的问题。新增前后端回归测试覆盖 HTML、Markdown 清理与预览长度边界。无接口或数据契约变更。

### 2026-08-01 · 修复默认不送套餐后新账号首判被商业化禁写闸误杀 · 影响面：server 门禁 + 新用户入局 + 首判回归测试 + docs

`/quickscan` 本身已有 `grace:'quickscan'` 每日 1 次获客保底，但全局 `PLAN_WRITE_GATE` 会在路由执行前把无套餐用户拦成 `PLAN_REQUIRED`；同一门禁还会让「立案卷」的 `PUT /profile` 先于首判失败。现仅对 `state=none` 精确放行新用户入局所需的身份/本命色/头像/建档路由及 `POST /quickscan`，其他业务写能力仍锁定。无套餐首判仍只保底 1 次/日，第 2 次返回 402，已过期账号仍返回 `PLAN_EXPIRED`。新增真实无套餐账号集成回归，锁定「建档 + 1 次首判可用、第 2 次与其他写能力仍受限」。无 API 或数据库契约变更。

### 2026-08-01 · 小程序全站文案终稿本地落地：军师人格、操作词与状态词统一，补安全的文案镜像和后台窄字段编辑链路 · 影响面：app + server + admin + shared + docs

按 `docs/文案优化终稿.md` 完成仓库侧落地：14 位军师的 `greet/memText/learnText`、默认回复模板、战局/执行/智库/我的/对话/资料/套餐等页面文案统一改为更自然的中文；用户动作收敛为「就按这个来」，状态与描述收敛为「定了」，生成态统一为「容我想想…」，并补齐 onboarding、上传进度、提醒和无障碍文案等全量检索漏项。`PRODUCT.md` 与 `AGENTS.md` 同步更新产品口径。

新增 `server/scripts/syncAppCopy.ts`（`npm run copy:sync` / `--check`），只从服务端源同步 app 镜像中的 `greet/memText/learnText` 与 `REPLIES['默认']`，明确不触碰 `enabled/owned/billing/price/deliverableKey` 和 `DELIVERABLES` 全表；新增回归测试锁定幂等性与行为字段不变。`AgentDetail/AdminAgentUpdate` 补齐 `memText/learnText`，后台智能体详情可编辑三项公开文案并采用 dirty-field PATCH，只发送实际改动字段；后端继续做权限、审计与 `draftDirty` 重算，发布前不会夹带未编辑的 prompt、模型、权益或运行参数。

生产仅做只读前置检查：14 位 agent 当前均无脏草稿，4 位下架状态未变；`general/poster` 已有发布版本，其余首次发布项以开工前干净草稿快照作为完整字段基线。未执行生产写入、智能体发布或小程序上传，标题继续保留「终稿候选」，待四类环境和真机验收后再转终稿方案。

全量回归同时暴露并修正两处过期夹具：`gatewayProvider.test.ts` 的新注册用户没有 Profile，过去只因测试运行日早于首次入局上线日而偶然绕过补档案流程；上线日过去后，10 条 provider 用例里 9 条被首次入局提前接管。绕过入局后又发现该测试仍只改 `Agent` 草稿，而当前 C 端运行时读取已发布 `AgentVersion`，因此仍走旧快照。现由测试显式创建已入局 Profile、发布测试端点配置，并在结束时发布恢复配置，确保它只验证 Gateway，不再随日历日期或历史版本数据变红。

验证：文案镜像 `--check` 通过；server/admin TypeScript 构建通过，admin `lint:ui` 通过；weapp server 包与 H5 server 包编译通过（H5 仅保留既有 bundle 体积告警）；app 36 项、admin 38 项、server 1188 项测试全绿。

### 2026-08-01 · 定价真相源迁到运营后台：删掉两个会打回线上价的脚本 + 套餐后台可建可删 + 计价字段列为「运营所有」 · 影响面：server（删 `scripts/{syncPlans,bumpFreeQuota}.ts`、`scripts/syncAdminContent.ts`、`prisma/seed.ts`、`src/routes/admin.ts`、`src/data/seedConfig.ts`、`package.json` + 新增 `test/pricingOperatorOwned.test.ts`）+ admin（`api.ts` / `views/catalog.tsx`）+ shared（`contracts.d.ts`）+ docs（`AGENTS.md`）

**起因是一个 dry-run**：生产入门版实价是运营在后台改的 ¥99/月，而 `seedConfig.PLANS` 里写着 6800，`scripts/syncPlans.ts` 按 name 做全字段 upsert —— dry-run 打印「更新 入门版」，也就是说**任何一次全量同步都会把线上价静默打回 ¥68**（30% 的价，全站在售）。这不是新发现：`docs/[FABLE5]PRELAUNCH_AUDIT_2026-07-22.md` 第 64 行早就写过「`db:sync-plans` 会把 seedConfig 覆盖回 DB（运营在 admin 改价后跑它=回退），固化『价格真相源』流程」——当时只记了风险，没定流程，十天后就踩上了。

**这次定的流程：线上定价的真相源是运营后台，代码只有夹具。** 不是「把 6800 改成 9900」——那只是把同一个陷阱重设一遍，下次运营再改价还是会被打回。

**① 删掉两个能改真实数据的脚本。** `syncPlans.ts` 连 `db:sync-plans` 一起删除。顺带查出同类第二个：`bumpFreeQuota.ts` 写死 `PLANS[0]`，而 2026-07-28 砍掉免费体验档后 `PLANS[0]` 已经变成**付费入门版**——这个脚本现在跑一次就把付费用户的 token 钱包 `quota/balance` 重置成夹具值（40 万），一并删除。`seedConfig.PLANS` 改名 `DEV_PLANS` 并在文件头写清「本地/测试夹具，改它不影响线上、也别指望能改线上」——改名是刻意的，`PLANS` 这个名字被当成过生产真相源。

**② 套餐后台补齐 CRUD，否则「后台配置」是句空话。** 原先 admin 只有 `GET` + `PATCH`，且 PATCH 白名单里连 `period`/`hidden`/`sort` 都没有——年付档和隐藏档**只能靠脚本建**。脚本删了不补 CRUD，全新部署会起来一个套餐都没有，而无套餐用户被 `planGate` 全局禁写 → 付费转化路径直接断。新增 `POST /admin/plans`（requireSuper + 审计；同名 409 `PLAN_NAME_EXISTS`——同名会让 `TEST_DEFAULT_PLAN_NAME` 这类「按 name 找档」的存量逻辑撞车；`price=-1` 面议档放行，其余负数 400；`period` 只认 month/year，野值回落 month 而不是写进库，它参与到期日推算与升级折算；`sort` 缺省排末尾，不抢第一档位置）、`DELETE /admin/plans/:id`（**有用户在册一律 409 `PLAN_IN_USE`**，文案带确切在册人数并指路「改 hidden 停售」——引用计数守卫从被删的脚本里搬过来，Plan 被 `user.planId` 引用且在册用户的续费/折算都要回读该档）。PATCH 补 `period`/`hidden`/`sort`，审计的 before/after 快照跟着补这三个字段。运营端「商品 · 套餐」页补新建表单、删除确认弹窗、周期下拉、主推/隐藏开关与排序。

**③ 同一缺陷在 `admin:sync-content` 里还有两处。** 它的 update 分支无条件回写 `sku.priceFen` 和 `agent.price`，而这两个字段都在运营后台的 PATCH 白名单里（`AdminAgentUpdate` / `PATCH /admin/skus/:key`）——运营调完价，下一次同步照样打回。改为沿用本文件已有的 `OPERATOR_OWNED`（提示词）约定：计价字段 **create 写初值、update 默认不碰**，`--force-pricing` 才回写。agent 侧 `gift/billing/price/billingRatio/meterUnit`、sku 侧 `name/desc/priceFen/sort` 归运营；`kind`/`grantsModuleKey`/`metaJson` 仍是仓库真相源（必须与 `data/modules.ts` 的 moduleKey 对齐，漂移会让支付后发不出权益）。

**④ `db:seed` 加生产护栏。** 它对套餐/智能体/格言/问卷都是 `deleteMany` + 重建，此前只靠「别在生产跑」的口头约定。现在 `assertNotProduction()`：`NODE_ENV=production` 一律拒绝（`--i-know` 也救不回来），`DATABASE_URL` 的 host 不是回环地址则拒绝（连远程测试库的正当场景才加 `--i-know`）。同时给 seed 加 `isDirectRun` 守卫——`import` 它取护栏函数做回归时不能顺手把库 seed 一遍（写这条测试时就踩到了）。

**未改（明示取舍）**：`DEV_PLANS` 里入门版仍是 6800。它现在只喂本地 seed 和 `test/helpers.ts`，而 `wechatPayMockFlow`/`planExpiry` 的折算金额断言都钉在这个形状上（¥68→¥198 抵 ¥34 实付 ¥164）；把夹具改成 9900 只会为了「看起来和线上一致」去动一批与线上无关的断言，而线上价本来就不该从这里读。**代价说清楚**：`GET /admin/plans` 才是线上现价的唯一答案，本地起的库价格与线上不同是预期行为。另外没给套餐做「改价前后影响面预演」（改价不影响已购用户的锚点，续费才按新价）——现有审计已能回答「谁把价从多少改成多少」，预演等有真实客诉再说。

**测试**：新增 `test/pricingOperatorOwned.test.ts` 20 例——建档 201 + 落库 + 审计、operator 越权 403 且套餐不动、缺名 400 / 同名 409 / 负价 400、面议档可建、非法 period 回落、sort 排末尾、PATCH 三个新字段 + 审计 before/after、DELETE 无人在册可删并留痕 / 有人在册 409 且库不动 / 迁走后可删 / 404 / 越权 403、seed 护栏四个方向、sync-content 默认不动 sku priceFen 与 agent price、结构性字段照常同步、`--force-pricing` 才覆盖、`--dry-run` 连 force 都不落库、计价字段清单完整性（漏一个就等于留一条静默打回的路）。另有两例钉死「syncPlans.ts / bumpFreeQuota.ts 与对应 npm script 不得复活」「`PLANS` 这个导出名不得回来」——这类脚本复活等于线上价随时会被打回。`npm test` **1185 全绿**、server tsc 0 错、admin `tsc -b` + `lint:ui` 0 错。

### 2026-08-01 · 文案终稿二次工程复核：收紧生产草稿、发布与离线镜像保护 · 影响面：docs（`文案优化终稿.md`）

纠正初稿中会误导实施的执行路径：不再用 `--dump-prompts` 把完整提示词写进仓库，也不再建议通过全量 `admin:sync-content` 更新 `memText/learnText`；改为仓库外仅备份草稿/已发布公开文案和版本状态，先扩窄字段契约与后台编辑能力，再逐个核草稿 diff、沙盒验收并发布。同步策略收敛为只处理 `greet/memText/learnText` 与默认回复的文案字段专用同步器，避免顺手改变 mock 目录、权益与行为字段；同时补齐服务端 journey、执行页和 mock 目录遗漏的「认可」文案台账，并把 `systemPrompt` 验收从字符数升级为内容哈希。仅文档调整，不改变当前运行时文案。

### 2026-08-01 · 文案优化终稿完成工程校正：补运行时真相源、统一声音分层并收敛过度人格化表达 · 影响面：docs（`文案优化终稿.md`）

将原“可直接执行的终稿”调整为待运行时台账验收的终稿候选：明确智能体文案必须覆盖数据库 `Agent` 草稿与已发布 `AgentVersion`、服务端模板、前端自动生成离线镜像和页面 fallback，不能只改 `app/src/data`；把声音规则改为“表达者 + 场景”双维度，Toast 只报告结果，军师叙述才使用第一人称；禁词由全仓单字归零改为用户可见短语审查，保留「产出额度 / 已启用 / 专项能力」等既有产品名词；收敛「坐。」「把故事圆上」「哪块是虚的」「掰扯」等命令感、误导性或过度市井表达；新增 weapp server、weapp mock / 离线、H5 server 与生产智能体版本四类验收矩阵。仅文档调整，不改变当前运行时文案。

### 2026-07-31 · 支付/权益四处收口：同周期升级解禁 + 套餐购买补索权 + 付款人 openid 硬化 + 运营改档不烧时长 · 影响面：server（`services/{wechatPay,proration,scheduler}.ts` / `routes/{plans,sku,admin}.ts` / `scripts/pay-e2e.ts` + `test/{planExpiry,wechatPayMockFlow,payMockSuccess,adminOps}.test.ts`）+ admin（`api.ts` / `views/users.tsx`）+ app（`components/Plans/index.tsx` / `services/api.ts`）+ docs（`AGENTS.md` §6 支付段）

真机在预发实测触发的一串连锁排查。**四个 bug 里有三个属于同一类：失败无人可见。**

**① 同周期跨档升级被守卫拦死**（真机：持决策版年付点任何套餐都 409，`payment_order` 生产表 0 行 —— mock 支付一次都没被摸到，此前误判为「mock 没生效/没部署」）。根因：升级规则在**两处各写一份**——`routes/plans.ts` 写死 `curPlan.period==='month' && plan.period==='year'`，`proration.ts` 规则 5 同义重复。于是入门版¥68/月 → 决策版¥198/月这种**真升级、同为月付**被误伤，付费用户想升同周期更高档只能等到期。修法：折算触发推广到「任何真升级」= 月→年 **或** 同周期涨价；`computeUpgradeProration` 成为「是不是真升级」的**唯一判定源**，路由改读 `applies`。降级/同价横切/同套餐续费仍不折算 → 守卫继续 409（那条守卫本身是对的：降级会烧掉剩余时长且不支持退现）。反套利五条一条未松：按**老套餐自己的日单价**折未消耗天数、双重封顶 `min(新单原价, 老套餐实付)`、只抵现金不退现、credits/token 不参与。顺带：付费但无到期日的历史不限期档，409 文案不再报「还有 0 天」。

**② 套餐购买从不申请到账提醒授权**（真机：订单全 `applied`，但 `wechat_notification_log` 里 payment 记录 **0 条**、`wechat_subscription` 里**没有 payment 场景**）。根因：`components/Plans`（套餐路径）整条链路从未调用 `requestWechatSubscribe('payment')`，而 `PaySheet`（SKU/算力）有 —— 微信订阅消息是**一次授权一条配额**，没授权就没配额，服务端 `sendWechatSubscribeMessage` 查不到配额直接 return。修法：照 PaySheet 模式在本函数**首个 `await` 之前**同步索权（微信要求订阅弹窗由点击手势直接唤起，先 await 网络请求会丢手势上下文、真机上弹窗静默不出），拒绝或失败不阻断购买；免费档不索权。**并给 `notifyPaymentApplied` 加 `logSkipped: true`** —— 此前「无配额」这一跳连日志都不落，于是「到账通知从未发出」在库里**完全无痕**，这才是它上线至今无人发现的真正原因。

叠加同日修的模板字段键与生产缺配模板 ID，结论是：**军师上线至今，套餐到账通知从来没有成功发出过一条**，三层原因（生产没配模板 ID → 字段键全错 → 购买路径不索权）缺一层都发不出。

**③ 付款人 openid 可由请求体任意指定**。历史实现 `req.body.openid || user.wechatOpenId` —— 真实支付模式下 openid 决定微信向**谁**收款，绝不能由请求体指定；且已核实小程序端 `api.createOrder/createSkuOrder` 从不传 openid，body 那个入口纯属测试遗留。修法：新增 plans/sku **共用**的 `resolvePayerOpenid()`（不再两处各写一份 —— 本仓刚因此栽过一次，见①），body 值只在等于调用者自己的 openid 时采纳，否则静默忽略 + `console.warn` 留线索。mock 模式下无 openid 的账号（纯短信注册，预发 HTTP E2E 用的就是这类）合成 `mockopenid:<userId>`，且 `createJsapiOrder` 真实 JSAPI 分支加 `isMockPayerOpenid` 兜底断言，保证合成值绝不上路。

**④ 运营手动改档静默烧掉用户剩余时长**（`POST /admin/users/:id/plan` 直调 `applyPlanPurchase`，无守卫无折算；`isRenewal` 只认同套餐，改档即 `planExpiresAt = computeExpiry(now, period)`）。真实投诉形态：「客服帮我升级，结果少了 20 天」。C 端早有守卫+折算，只有运营这条是裸的。修法（保留超级权限，只是不许静默造成损失）：升级/同档 → **结转**剩余天数到新到期日（审计 `carriedDays`）；会缩短的 → 无 `force` 返回 409 `PLAN_CHANGE_SHORTENS`，文案带确切损失天数与两个套餐名、**用户套餐一点不动**，带 `force:true` 才执行并审计 `daysLost`。档位比较用 `planTier(price<0)=+∞` —— **企业版是最高档**，直接比 price 会把「企业版→入门版」判成升级（400 > -1）从而把不限期权益静默换成 1 个月。`planExpiresAt=null` 明确**不当成 0 天**。运营端 409 文案原样透出 + 「确认强制改档」二次确认（换选套餐会清掉该确认，否则强制会打到别的套餐上）。

**顺带修两处「不核实的计数器」**（与②同源的观测盲区）：`scanDueProphecies` 的 `pushed` 统计的是「尝试过的用户数」且 `.catch()` 吞掉了结果、`r.sent` 根本没读 —— 无配额/微信拒收时日志照样宣称「pushed N」；改为只把真送达的计入。`scripts/pay-e2e.ts` 硬编码 `tokenQuota.limit === 1_000_000` 在 2026-07-28 定价改版后恒失败（脚本取的第一个付费月付套餐已是入门版 400k），坏断言会长期掩盖真问题；改为从它实际选中的套餐派生（另两处硬编码同样派生化），`pay:e2e` 回到 **22/22**。

**未改（明示取舍）**：升级按新套餐**足额**发 credits、`setQuota` 硬覆盖 token 额度 —— 「买入门版¥68 → 当天升决策版月付」现金侧密不透风（合计 ¥198 = 直接买的原价），但用量侧多拿 20 点 + 400k token（≈¥69 成本/客）。该形状在**已上线的月→年路径上完全相同**，非本次引入；且不可循环（升完想再来一次须先降级，降级被 409 拦住），最长链条 入门版→决策版月付→决策版年付 即终止。按差额发点数会让「升级后当月可用量少于直接购买同档」，客诉成本大于收益，故保留原口径；月付档位增多、链条变长时再收口。

**测试**：`payMockSuccess` +5、`adminOps` +8、`planExpiry` +4、`wechatPayMockFlow` +1；覆盖伪造/他人 openid 不被采纳（纯函数 + 端到端 + stub fetch 抓包断言「发往微信的 payer.openid 必是账号自己的」）、mock 无 openid 账号可下单到账、真凭据配齐时仍 `OPENID_REQUIRED`、升级结转 20 天、降级无 force 409 且套餐未动、降级带 force 审计 `daysLost`、不限期两个方向、同套餐续费不双算、同周期折算金额 `19800-round(6800/30*15)=16400`、31 天月封顶 `remainingValue<=old.price`、月→年既有金额回归未变。`npm test` **1153 全绿**、tsc 0 错、`pay:e2e` 22/22、`pay:e2e:mock` 19/19、app tsc 0 错、admin `lint:ui` + `tsc -b` 0 错。

**⚠️ 同机并行跑全量测试会互相打断**：多个会话共用 `junshi_test` 库，彼此的 `seedBaseline()` / `plan.deleteMany()` 会打断对方 `login()` 的 `app_user_planId_fkey`（症状是随机文件随机失败、两轮失败集合完全不同，且单跑全绿）。验收请错开，或给每个会话一个独立测试库（`createdb junshi_test_iso && prisma db push && DATABASE_URL=… npm test`）。

### 2026-07-30 · 测试期 mock 支付（`PAY_MOCK_SUCCESS`）：没有商户凭据也把**真实支付管线整条跑通** · 影响面：server（`services/wechatPay.ts` / `services/sandbox.ts` 注释 / `services/metrics.ts` / `routes/{pay,plans,sku,admin}.ts` + 新增 `test/payMockSuccess.test.ts`）+ shared（下单/订单契约加 `mock` 标记 + `PayMockPayResult`）+ admin（`views/revenue.tsx` mock 徽章与营收口径）+ app（`services/pay.ts` 统一 `payOrder` + 4 个支付触点 + PaySheet/Plans/credits/thinktank）+ docs（`AGENTS.md` §6 支付段、`DEPLOYMENT.md` §5、`.env.example`）

**动因**：生产一直没有微信支付商户凭据，回落路径 `/plans/:id/purchase`（演示发放）**整条绕过支付管线**——不建 PaymentOrder、不走 `markPaidAndApply`、不发到账通知。结果是订单状态机、幂等锁、条款快照、权益发放、到账订阅消息这一大片代码**在真实环境里从未被执行过**（同日刚修的 payment 模板字段键就是例证：错了半个月无人发现，因为那条路根本没跑过）。

**做法**：新开关 `PAY_MOCK_SUCCESS=true`，与演示发放正好相反——**只把「调微信」那两步换成本地模拟，其余全走真实代码**。下单仍走既有 `createJsapiOrder`（条款快照 `snapshotJson`、金额、归因 `parseAttribution`、下单频控、关同类旧单一个不跳），只是不请求微信 JSAPI、`pay` 返回占位值并带 `mock:true`；到账由新端点 `POST /pay/mock/pay` 触发**真实的** `markPaidAndApply`（advisory lock + `appliedAt` 终态锚点 + `ActivationEvent` + 到账订阅消息），`source='wechat_pay_mock'`。

**「将来零改动替换」写进了开关本身**：`payMockSuccessEnabled() = PAY_MOCK_SUCCESS==='true' && !payConfigured()`——真凭据一配齐 mock 自动让位，不需要记得去删 env，也不存在「配了真支付却还能白拿套餐」的窗口。函数放在 `wechatPay.ts` 而非 `sandbox.ts`：`payConfigured` 住在前者，放后者会成环（`wechatPay → sandbox → wechatPay`），`sandbox.ts` 头部留指路注释 + 四套「白拿通道」对照表（① 本地 mock 微信网关 ② `PAY_SANDBOX` 仿真回调 ③ `demoPurchase` 演示发放 ④ 本次）。

**三道闸**（`/pay/mock/pay`）：开关（含真凭据让位，在任何库查询之前）→ 订单归属（他人单 404，与 `/pay/orders/:no` 同口径不区分「不存在/不是你的」）→ **只认 mock 单**（真实微信单一律 409 `ORDER_NOT_MOCK`，绝不能被这条端点「模拟」成已付款）。金额自校验复用真实回调那段防串单逻辑。每笔落审计 `pay.mock.paid`（单号/金额/套餐或 SKU）。

**mock 单不污染真实链路**（逐处处理）：标记锚在**下单时写死的** `snapshotJson.mock=true` + `provider='mock'` + `transactionId=mock<纯数字>`（`isMockOrder` 优先读快照 flag，故关掉开关乃至配齐真凭据后历史单仍可正确识别）。① 对账 sweep 与 `reconcileOrder` 跳过且**不标 failed**；② 关陈旧单走本地置 closed，不调微信（测试用 fetch 桩断言全程零出站）；③ 退款跳过微信接口但**本地权益回收照常**（套餐立即到期 + 追回未消耗算力 + 停模块），`wechatStatus='MOCK'`；④ **营收不含 mock**——`notePayApplied`/`notePayRefund` 对 mock 单不计，改计 `junshi_pay_mock_total`；`/admin/payments` 的 `paidAmount`/`paidCount`/`byDay` 与卡单 gauge 全部加 `provider='wechat'` 过滤（否则 mock created 单永不被 sweep 关单 → 只涨不落的假告警）。订单列表/CSV 仍可见并显式标「模拟单」，运营端退款弹窗改口径为「撤销模拟支付并回收权益」。

`transactionId` 形状是 `mock` + 13 位时间戳 + 6 位随机数字，正则 `^mock\d+$` 收得很紧——本地 mock 微信网关给**真实路径**订单发的是 `mocktx_*`，用 `startsWith('mock')` 会把真单误判成模拟单从而跳过真退款（实测在 `wechatPayMockFlow` 退款用例上踩到）。数字为主也是为了到账模板 `number6` 位（微信 number 类型只认纯数字，发送侧抽数字后仍能对回订单）。

**小程序端**：新增统一 `services/pay.ts › payOrder({outTradeNo, pay, mock})`，4 个支付触点各改一行；mock 时跳过 `wx.requestPayment` 直接调 mock 端点，复用既有 `awaitPaymentApplied` 轮询。到账提示明确写「模拟支付已到账（测试期，未实际付款）」——**不伪装成真实支付成功**，避免用户以为自己付了钱。

**顺手修注释**：`demoPurchaseEnabled()` 原注释称「生产恒 false」，但代码只判 `NODE_ENV==='test' || ALLOW_DEMO_PURCHASE==='true'`，并不排除 production。按「不收紧只改注释」处理（收紧会打断在用的演示环境），写清真实语义与生产真正的防线。

⚠️ **启用即任何登录用户可自助领取任意付费套餐/SKU**，仅测试期使用；测试期收口时移除该 env，`snapshotJson.mock` 标记可用于把测试期订单从账目里干净摘出。已知限制：下单仍要求 openid（纯短信注册账号测不了，改动点是路由的 `OPENID_REQUIRED`）、H5 仍被 `ensurePayableEnv()` 拦在下单前（「继续支付」路径已按 `o.mock` 放行）。

**测试**：新增 `payMockSuccessEnabled` 全链路 16 例（下单→模拟付款→权益/到期日/算力真落地 + 到账订阅消息真发；重复付款只发一次；**`payConfigured()` 为真时一律拒绝**；env 未设时拒绝；他人订单 404；真实单 409；sweep 跳过不标 failed；关单/退款零出站 + 权益被回收）。server `npm test` **1080 例全绿**、tsc 0 错；app tsc 0 错 + 33 例绿；admin `lint:ui` + `tsc -b` 0 错。

### 2026-07-30 · 老板页年度谶语并入账户服务卡（去掉夹在档案组里的独立白卡）· 影响面：app（`pages/profile/index.tsx` / `index.scss`）+ docs（CHANGELOG、RETENTION_MECHANISMS #16）

用户反馈：「谶语和上面个人信息栏能不能整合到一起，这块空间排版有点乱。」原谶语卡夹在「档案」组标题与菜单之间，上下都是卡、自成一张白面，视觉上像掉队的一块，且 19px 竖排七言独占约 290px 高度，把段位卡和菜单全顶到折叠线以下。

- **有谶态**：谶语落到深色账户服务卡尾部的**题字带**（`.verse-band`）——一条 `rgba(255,255,255,.16)` 发丝线收口，带子与卡内各行同宽同边距。头行左「年 度 谶 语」右「丙午年 · 军师赠」，中间一句一行居中排成一副对子（16px 宋体，烫金沿用卡内既有的 `#F4D99E`，与 member-pill / 邀请码同色，不新造颜色；`letter-spacing` 末尾多出的一个字宽用等量 `padding-left` 补回中线），末行点谶足迹「已点谶 N 次 · 最近：…」，无点谶记录时落「岁末逐句对账」。原竖排改横排：竖排七言在卡内要占 160px+ 且只能靠边栏摆，会让权益格/服务格/落款各自一个右边界。
- **无谶态**：同一条带子里一行「年度谶语 · 你还没有今年的谶 / 去命盘领一句 ›」，不另起虚线盒子（卡内已有两排盒子，第三个盒子只会更碎）。
- **一卡一套对齐**（第一版侧栏方案的返工原因）：先试过把竖排谶语挂在资料区右侧分栏，实测卡内出现两套右边界——权益格停在竖线、服务动作却通到卡边，落款又悬在左侧空档上，「不对齐 / 有的挤有的空」。改成全宽题字带后卡内只剩一套左右边界。
- **净效果**：我的页首屏少一张卡、约省 190px；战略段位卡与「档案」菜单组回到首屏可见。命理开关关闭时整块不渲染（gating 不变），谶语数据链路与文案口径未动；`verseColumns` 随之更名 `verseLines`（一句一行，仍最多 4 行、>8 字按 7 字再断）。

### 2026-07-30 · 年度谶语升级为「周期陪伴」（点谶/半验/岁验锚点/换谶归档）+ 预言到期订阅消息推送（#1 补上缺失的推送半截）+ **修订阅消息模板字段键（review/payment 两个模板全错，推送全线静默失效）** · 影响面：server（`services/strategicProfile.ts` / `services/scheduler.ts` / `services/wechatSubscribe.ts` / `services/reminders.ts` / `services/reviewLog.ts` / `services/prophecyLog.ts` / `routes/casefiles.ts` / `data/prompts/strat.v6.md` §4.4 + 新增 `test/verseCompanion.test.ts`、`test/prophecyLog.test.ts` 与 `test/wechatMessage.test.ts` 追加）+ shared（`contracts.d.ts` 加 `VerseMoment`/`verseAt`/`verseMoments`，并从可写 Patch 集合 Omit）+ app（老板页谶语卡点谶足迹 + mock）+ docs（AGENTS §services、RETENTION_MECHANISMS #1/#16）

**谶语从「挂一年的一句话」升级为「军师全年主动把真实事件对到谶上的一条线」**（产品意图：贯穿周期的陪伴，军师睿智的体现）：

- **点谶**：`maybeMarkVerseMoment` 在 认可方案（`/casefile/accept`）、复盘落账（`recordReview`——`/casefile/review` 与聊天复盘意图两条路都汇到这）、预言应验（`verifyProphecy` hit 分支）三处 fire-safe 触发；LLM 严判「这件真事与谶中某半句**真切相应**」（含糊/牵强/气氛相近一律不算——点谶的分量全在真切，不能把谶语做成星座运势），命中才落 `extraJson.verseMoments[]`（`{at, clause:1|2, note≤40字}`，年上限 12、同日同来源去重）。全部短路条件（无当年谶/命理关/已满/当日已点/空复盘）都在调模型之前判完；判定期间档案可能被并发写过 → 落库前重读复查守卫，防整块 extraJson 回压。测试注入确定性判官（`judge?` 参数），生产走 `llmJson`。
- **注入块周期上下文**：谶语行升级为「N月获谶 + 已点谶 K 次 + 最近一次（M月：note）」+ 点谶行为指引（引原句半联+一句白话，一次对话至多一次，对不上不硬圆、平时不提）；获谶满 6 个整月且后半句尚无点谶时追加**半验**提示（复盘带出「谶语过半，前半句已有眉目」）。跨年未换谶时只报句子——去年的点谶不当今年的账。增量约 120 字。
- **岁验锚点**：谶语盖章/换句成功即幂等登记一条岁验预言——`ProphecyLog` 无 kind 列，用 `basis='年度谶语·岁验·<谶年>'` 约定值承载，`(userId, basis)` 兼作幂等键（同年升级只 update 文本，跨年才新建）；到期 = min(获谶+1年, 次年 2-04 立春)。到期后自动骑 `prophecy-due-scan`。
- **换谶归档 `verseHistory[]`**：任何真正换句/换谶年的写入都先把旧谶连同它的点谶推进归档（上限 10）——岁验对的是「去年那句」，跨年 auto 兜底谶一落库旧谶就没了，不归档等于把去年的账烧掉。manual 复写原句（老板点保存）不算换谶：不清点谶、不重记 `verseAt`。存量谶下次盖章补记 `verseAt`。
- **prompt**：`strat.v6.md` §4.4 补封面 motto 落位铁律（A 级/交底报告封面 motto 固定写谶语本句，语录放正文）——提高认可时模型谶的捕获命中率。
- **app**：老板页谶语卡尾部一行点谶足迹（已点谶 N 次 · 最近一句白话；无 moments 不渲染）。

**预言到期推送（#1 的缺失半截）**：`scanDueProphecies` 此前只记审计 + 标 `dueNotifiedAt`，用户手机上毫无动静——全体系最强回访事件（预言到期）静默漏掉。补上订阅消息推送：借 review 场景模板（与 reminders.ts 同口径，不新增 scene），同轮同用户至多一条（多条同日到期只打扰一次），岁验预言（basis 前缀识别）用专属措辞「岁验之日·一年前那句话」+ 谶语整句作备注（恰 15 字 ≤ 模板 20 字上限）；best-effort——推送失败/无额度不阻断 `dueNotifiedAt` 锚点，对账候选照常进复盘。公众号模板消息方案经决策**不做**，只走小程序订阅消息。

**同日修复：三个订阅消息模板里两个的字段键全错，对应推送在生产恒 47003 拒发（用户一条也没收到过）。** 对着微信后台三个模板的「详细内容」逐字核对后发现：

- **review（26922「最新分析报告提醒」）曾全错**：模板要 `thing2`(报告类型)/`thing3`(报告名称)/`thing5`(备注)/`time6`(生成时间)，代码发的是 `thing1`/`time2`/`thing3` → 早间军令、每日复盘、周复盘、久不复盘召回、以及本次新接的预言到期/岁验推送**全部静默失效**。已改为真实键，并补一个「报告类型」位（新增 `category` 参数：复盘提醒/军令提醒/周复盘/预言对账/岁验），否则该位只能重复标题。
- **payment（29967「套餐购买成功通知」）曾全错且缺位**：模板要 `thing1`(类型)/`amount2`(金额)/`thing3`(用户)/`time5`(时间)/`number6`(订单号)，代码发的 `phrase2`/`time3`/`thing4` 三个键**模板里根本不存在**，还缺金额/用户/订单号三个位 → 支付到账通知同样恒 47003（用户付了钱收不到确认，会以为没买成）。已补全：金额走 `amount2` 金额型（`¥6888.00`，币种符号 + 两位小数）、用户位取账户昵称（发送侧本来就要查用户，顺带取 `name`）、订单号走 `number6` **数字型（纯数字 ≤32 位）**——我们的商户单号形如 `js{时间戳}{hex}` 带字母，发上去必被拒，故优先发微信自己的 `transactionId`（全数字，也正是用户在微信账单里看到的那个号），回调未回填时退化为商户单号抽数字。
- **report（76218「报告生成通知」）本来就是对的**：`thing1/phrase2/time3/thing4` 与历史写法恰好一致——三条里唯一一直正常的，未改。

根因是这类失败**只落 `WechatNotificationLog`、线上无人翻**，键错了看起来和"用户没授权"一模一样。`wechatMessage.test.ts` 新增一例按 scene 钉死三个模板的键集与各位语义（含带字母单号必须抽成纯数字），文档也补了「改字段键前必读」的警示——这类漂移只有断言拦得住。

**测试**：新增 `verseCompanion.test.ts` 16 例（换谶归档三条路/点谶短路与去重/注入行/omen 幂等/契约字段）+ `prophecyLog.test.ts` 追加到期推送 1 例（额度扣减/岁验措辞/同轮去重/重扫零网络）；server `npm test` **1053 例全绿**、tsc 0 错；app 33 例全绿 + tsc 0 错。

### 2026-07-30 · 报告等待上限提高到 5 分钟，调用诊断记录实际命中端点/model · 影响面：shared 诊断契约 + server（provider 超时、端点命中捕获、trace 落库）+ Prisma 纯加法字段 + admin 调用诊断 + tests + docs

生产报告失败集中暴露了两个独立问题：结构化报告虽然已经异步生成、用户可以退出后再回来，但 provider 仍沿用最低 120 秒等待，长报告会被本服务提前取消；同时 `LlmTrace.model` 过去写的是调用开始前的全局配置，端点池成功记录无法回答「最终究竟命中了哪个端点和模型」。

本次将强制结构化成果（含工具循环终结轮）的上游等待下限从 **120 秒提高到 300 秒**，OpenAI/Claude 两条协议统一复用 `deliverableTimeoutMs()`；配置本来高于 300 秒时仍尊重更高值。**普通对话的超时、转移判定和故障转移体验完全不动**，不把报告的异步容忍度扩散到即时对话。

端点追踪由 `llmPool` 在当前异步调用上下文记录每次真实尝试，gateway 在成功时写最终命中的 `provider/model/endpointId/endpointLabel`，全链路失败时写最后一次实际尝试；single 模式写当前激活模型快照，智能体自定义 OpenAI 端点标为「`<agentKey> 自定义端点`」。`LlmTrace` 新增 nullable `endpointId/endpointLabel`（纯加法），后台「调用诊断」列表与详情同时展示；老记录字段为空时保持兼容。部署需沿用既有流程先执行 `prisma db push` 再重启 API。

验证：Prisma format/generate 与本地测试库 `db push` 通过；server/admin 正式构建通过，app TypeScript 检查通过；端点命中、超时下限、trace API/自定义端点及 provider 超时定向测试 **43/43** 通过；server 全量测试 **1036/1036** 通过；admin `lint:ui` 通过。

### 2026-07-29 · 海报「AI 排版引擎」（第 3 档）：模型自己写整张海报的 HTML/CSS + 量测 refine 闭环 + 模板回落 · 影响面：shared 契约（`AdminCreativeConfig.layoutEngine`、`AdminCreativeJobItem.layoutEngine/rounds/aiEngineError`）+ server（`llm/gateway.completeText`、providers `maxTokens`、`services/reportPdf` 渲染加固、`services/creative/{canvasEngine,canvasSanitize,canvasMeasure,manifesto,renderer,worker,philosophy,config}`、`services/metrics`、`routes/admin`）+ tests（新增 `test/creativeCanvas.test.ts` 45 例 + `test/fixtures/posterBriefs.ts`）+ docs

动因是真机实测那张图很差，且**根因不在"观测缺口"而在画质本身**：给图片模型的只有一句 ≤80 字的 `visualPrompt`，palette / 构图 / 材质全没传（于是墨绿页头压一块大红照片），「留出负空间供排版」被画成了三个空的粉色占位卡片；LLM 算出的六维度视觉哲学模板只消费 `palette + movement`，设计思考全被丢掉。而上游 `canvas-design` 根本不用图片模型——**哲学长文 → 模型用代码在画布上创作 → 强制二次打磨**。本笔把那三步做成自动化等价物。

**新链路**（`layoutEngine='ai'`，**默认**）：`manifesto`（LLM，4–6 段中文宣言 + 色板 + 隐性主题）→ `canvasEngine`（LLM 直接产出 540×720 整页 HTML/CSS，纯 CSS/SVG 作画，不调图片供应商）→ 静态审计 → 占位符替换 + AI 标识兜底注入 → 渲染（`javaScriptEnabled:false` + 请求白名单）+ **量测** → **无条件打磨一轮** → 最多再修一轮。三条不变式：① HTML 相关 LLM 调用 ≤3 次（含宣言整单 ≤4），整段预算 180s；② **打磨轮不许让画面变差**（首轮干净而打磨轮量出违规 → 退回首轮那张，`polishReverted` 留痕）；③ 引擎内部失败一律**返回**而不抛（抛会被 worker 归成 INTERNAL 并退款，而那时用户本该拿到一张模板图）。

**「首轮干净也打磨一轮」是移植的核心机制，不是可选优化**（上游 FINAL STEP：*"The user ALREADY said it isn't perfect… take a second pass."*）。用「LLM 被调 2 次而不是 1 次」的断言把它钉住——这条断言在，任何「干净就直接交付」的省钱优化都会立刻红。

**回落矩阵**（付费任务永不因 AI 引擎失败）：模型不可用 / 宣言不完整或未过审 / 三轮仍违规 / 渲染异常 / 量测拿不到结果 / 超预算 → 全部回落，且**复用同一个 `runTemplatePipeline`**（图片供应商调用、`degraded/visualError` 降级留痕、弹性版面契约、溢出闸这些教训都在那条路径上，抄一份等于把它们作废一次）。回落原因落 `resultJson.aiEngineError` 并在任务台可见——`layoutEngine='template_fallback'` 的斜率就是「AI 排版在生产悄悄失效」的告警信号，新增指标 `junshi_creative_engine_total{engine=ai:Nrounds|template|template_fallback}`。

**把 LLM 写的 HTML 当不可信输入**：静态审计**只拒不洗**（洗一洗再渲染既改变构图意图又给 `<scr<script>ipt>` 这类嵌套留缝，且拒绝可回喂、清洗不可观测）；白名单口径——`<head>` 只放行 `meta charset/viewport + title + style`，图片只放行占位符与 `data:image`，`script/on*/iframe/object/embed/link/base/@import/javascript:/外链 url()` 一律整份打回。渲染层再加两道：CDP 关掉页面脚本执行（**已在真实 Chromium 上实测：内联脚本改不动 DOM，而 `page.evaluate` 照常工作**），请求拦截只放行 `data:` 与 OSS 签名域。

**量测器**（`canvasMeasure.posterScanFn`，puppeteer 页内纯 DOM 扫描）违规码：`html_rejected / overflow / out_of_bounds / margin / min_font / text_overlap / headline_missing / aimark_missing / qr_quiet_zone / placeholder_residue`，每条带 **selector + 实测数值**并逐条回喂——模糊的「有问题请改进」喂回去等于没喂。两个刻意的设计：未提供素材的占位符**不清理**（留成 `placeholder_residue` 违规，否则模型永远不知道自己引用错了）；AI 标识缺失**直接注入**而不回喂（合规是服务端义务，不能取决于模型这一轮听不听话）。

**顺带止血了模板/回落路径**：`composeVisualPrompt()` 把色板主色（转中文色彩词）与负向约束（禁文字/禁 UI 卡片占位框/禁 logo/禁边框）拼进图片提示词，`worker` 那句兜底同步加强。

**踩到并修掉的坑**：`page.evaluate` 是把函数**源码**送进浏览器执行的，`npm test` 走 tsx/esbuild（默认 `--keep-names`）会往函数体里塞 `__name(fn,"name")` helper → 浏览器里 `ReferenceError: __name is not defined`，而 `tsc` 编译的生产产物没有这层，典型的「测试炸/生产好用」错配；现在渲染前用**字符串表达式**注入恒等 `__name` shim（用箭头函数注入会被同一个转译器改写，等于用坏的工具修坏的工具）。另一处：`openaiRaw/claudeRaw` 的 `max_tokens` 硬编码 700（辅助抽取预算），一页 HTML 会被拦腰截断 → 两个 provider 加可选 `maxTokens`，**缺省仍是 700**，`completeText` 传 4000 并 `allowAux:false`（画质任务不该被切到小模型）。

**验证**：`cd server && npm run build` 0 错；`npm test` **1032/1032 通过**（新增 40 例常规 + 5 例真实渲染量测）；量测器那组默认 skip（`NODE_ENV=test` 下 `renderHtmlToPng` 返回 1×1 桩），用 `PUPPETEER_REAL=1 npm test` 跑真实 Chromium，本地 45/45 全绿。`admin npm run build`（含 `lint:ui`）通过——契约新增字段都是只读消费，未破坏编译；后台 UI 暴露 `layoutEngine` 开关与任务台 `layoutEngine/rounds` 列由 admin 那一包跟进。真图对比只能部署后在生产做（本地无模型 key），brief 形状已固化为 `test/fixtures/posterBriefs.ts`（酒店 OTA 获客场景，就是那张差图的输入）。

### 2026-07-29 · 修运营后台与用户端配置脱节：新上架智能体动态可见、技能/知识可钻取、调用来源可辨识、审计降噪 · 影响面：shared 契约 + server（智能体类型、技能元信息、知识归属、LLM trace 来源、audit 过滤）+ admin（智能体/技能库/知识库/调用诊断/审计日志）+ app（对话/执行智能体目录）+ tests

后台新增/上架的智能体不再依赖小程序写死 key：`advisory/custom` 动态进入「对话 → 专业参谋」，`creative` 进入「执行 → 内容出品」，两页 `useDidShow` 都会刷新 `/agents`；后台新增与详情面板补「用户端入口」类型选择，避免 `custom` 智能体上架后无落点。技能库内置项可点开查看中文名称、执行方式和只读参数 Schema；知识库列表补 `userId/姓名/手机号`，可按用户筛选并点开正文与切片，用户知识详情/删除/重嵌 URL 同时收紧为 `userId + itemId` 真归属校验。

调用诊断现在由 `LlmTrace` 的既有 `userId/tenantId/sessionId/agentKey` 回填用户、手机号、租户和智能体名称；界面优先显示「方案生成 / 对话回复」与顾问中文名，`general/deliverable/ip` 等原始值只留在排障标识。HTTP 审计不再记录 `/api/metrics` Prometheus 抓取，历史抓取默认过滤、需要时可点「含监控抓取」查看；分批回读避免历史 metric 把最近 100 条真实用户动作淹没。

验证：按暂存区生成干净源码快照后，server `npm run build`、admin `npm run build`（含 `lint:ui`）、app TypeScript 检查全部通过；server 定向集成 `adminVisibility.test.ts` 4/4、app `npm test` 33/33 通过。

### 2026-07-29 · 年度谶语捕获链路补齐（#16）：模型亲写的谶可入档 + 三来源优先级（auto → llm → manual）· 影响面：server（`services/strategicProfile.ts` / `services/casefile.ts` `DeliverableInput` / `routes/casefiles.ts` / `routes/battle.ts` / `routes/profile.ts` + `test/strategicProfile.test.ts`）+ docs（`AGENTS.md` §services、`docs/[FABLE5]RETENTION_MECHANISMS.md` #16、`docs/[FABLE5]RETENTION_DESIGN_SPECS.md` §5.1/5.3）

承接同日「出谶触发点 `ensureAnnualVerse`」那笔（那笔只解决「卡恒空」，谶语仍是**按盘算出来的兜底句**，不是老板那一份）。本笔补的是**捕获**：`strat.v6.md` §4.4 要求模型在 A 级报告封面写一句七言/五言谶语、§第 6 轮交底仪式当场念给老板听，但 `extractStrategicFacts()` 只认 主要矛盾/定位/赛道/阶段 四种分节标题，**既不读封面 `cover.motto` 也不读任何「谶语/箴言」分节**（`builtin.ts` 的 `withVerseCover` 只把档案里的谶补进渲染入参，是反方向），所以模型亲写的那句从来落不进 `StrategicProfile.extraJson` —— 文档（RETENTION_MECHANISMS #16 / DESIGN_SPECS §5.1）声称的「verse 捕获已在跑」对捕获侧一直不成立。

**捕获**：认可方案（`/casefile/accept`、`battle/commit`）时先认「谶语/箴言」分节，再退到封面 `cover.motto`（`DeliverableInput` 补 `cover` 字段；剥「年度谶语：」前缀与各式引号、半角逗号归一、去句末句号，与 `composeAnnualVerse` 同口径）。**形状闸门**：只收七言或五言两句、两句等长、纯汉字的句子——§4.4 明说封面上谶语与毛选语录并列，而谶语一旦收下就锁一整年，宁可漏收也不能把一句语录当成老板的谶（「一切反动派都是纸老虎」「藏锋，今岁南风助势成」这类一律不收）。抽不到就不给 `verse` 键，避免 undefined 键把库里的谶清空。

**优先级（本笔的真问题）**：兜底谶现在会在老板首访老板页时落库，原来的「一年一句」守卫（`当年已有谶 → 一律不采`）会把随后到来的、真正个人化的交底谶语一并挡死。改为按来源单向升级：`extraJson.verseSource` 记 `auto`（按盘出谶）/ `llm`（模型亲写）/ `manual`（老板手改 PUT），跨年或从未有谶直接立谶，当年已有谶时**只允许 auto → llm → manual 升级一次**，同级/降级一律不采（`forceVerse` 参数由 `verseSource` 取代）。两条护栏：① `manual` 任何时候都压得住自动路——老板的最终解释权不变；② 同一句原样回传时不改来源，免得兜底谶被一次回传镀成「模型谶」白占掉当年唯一的升级额度（认可动线传的 deliverable 来自库里未注入 motto 的原件，本不构成回环，但这条闸门不依赖那个前提）。「一年一句、不改不换」在 llm/manual 落定后仍然成立：同年再认可几份带谶的报告都不换。

**未做（仍是 M2/M3）**：显式「求谶」按钮（当前 auto 那条是读档案时隐式触发，缺仪式感）、ProphecyLog `kind:'omen'` 登记、岁验对账与应验卷、旧谶 `verseHistory[]` 留档。文档三处「捕获已在跑」的表述已按实际实现改写。

**测试**：`test/strategicProfile.test.ts` 新增 3 例（捕获与形状闸门：谶语分节/封面 motto/语录散文不收/五言也收/不留 undefined 键；优先级：auto 可被 llm 升级一次、同句回传不改来源、同年第二句 llm 不换、manual 压全场、跨年重新开局；端到端：录生辰得兜底谶 → 认可带封面谶语的交底全案即升级 → 同年再认可不换），全量 `npm test` **985 → 988** 例通过，`npm run build` 0 错。

### 2026-07-29 · 修「军师 tab 点品牌营销官进对话页整页白屏」（双层：服务端读取端自愈 + app 端渲染防御）· 影响面：server（`routes/sessions.ts` + 新增 `test/sessionReadHeal.test.ts`）+ app（`components/MarkdownText` / `components/ReportCard` / `packages/main/chat` / `services/deliverableSection.ts` + `deliverableSection.test.ts`）+ docs（`AGENTS.md` 接口表 `GET /sessions/:id`）

用户生产真机实测：军师 tab 点「品牌营销官」进对话页**整页白屏**。**不是当天海报成品图两个提交（`d2de9a8` / `c0a7e41`）的回归**——那两笔在对话页新增的代码 brand 会话一行都走不到（`posterEntryOn` 第一个条件就是 `agent?.key === 'poster'`），唯一无条件求值的新表达式 `m.deliverable.creativeJobId` 所依赖的 `m.deliverable`，在它之前早已被既有代码 `!m.deliverable.degraded`（2026-07-28 起）解引用过，没有引入任何新的抛错点。

**根因：渲染期解引用存量脏形状抛错。** 小程序渲染期抛错既无红屏也无堆栈，表现就是白屏。已在 H5 mock 里逐条复现并拿到确切堆栈，三条同形状的 throw 表达式：

- ① `ReportCard` 的 `useState(animate ? 0 : data.sections.length)`（另有 `data.sections.slice` 与 effect 依赖数组）→ 成果消息 contentJson **缺 `sections` 字段** → `Cannot read properties of undefined (reading 'length')`。讽刺的是父级 `chat/index.tsx` 判 `reportReady` 时早就写成 `sections?.length ?? 0`，子组件没跟上——于是「父级判定为已中断卡」和「子组件直接崩」同时成立。
- ② `services/deliverableSection.ts` 的 `cardSection` 把非字符串叶子原样透给 `<MarkdownText>` → `parseBlocks` 首行 `input.replace(...)` → `e.replace is not a function`。脏形状是 section 的 `list` 项 / `b` 是**对象**——早于服务端 `normalizeDeliverableSections`（报告 V2 归一化）落库的历史成果消息就是这个样子。
- ③ 同一个 `parseBlocks` → `role=assistant` 消息 contentJson **缺 `text`**。

**为什么偏偏是品牌营销官**：`/agents` 线上数据已核实，brand 的 agent 记录本身完全健康（chips / memText 齐全），排除配置。但 `retireAgents` 之后线上顾问只剩 `general/strat/growth/ops/brand`，**brand 是「专业参谋」组唯一还在的一行**；而它的开场 chip 发的正是 `营销内容` = 自身 `deliverableKey`，所以 brand 会话是**成果消息为主**的会话，正好是 ①② 的载体。另一条关键事实：`GET /sessions/:id` 的读取端此前**只做 `scrubAssistantContent`、不做 `healDeliverableSections`**（那只用在方案库 / 版本化报告读取路径），脏数据原样到端上——这也解释了为什么同一份报告在「方案库详情」不炸、只在会话成果卡炸。

**第一层（服务端，部署即救线上，不必发版）**：`GET /sessions/:id` 补齐读取端自愈口径，与方案库 / 版本化报告统一。`presentMessageContent` 按角色分流——report 走 `healDeliverableSections`；`scrubAssistantContent` 在原有 section JSON 擦除之外，追加「`text` 一定是字符串」的形状保证；user 原文与未来新增角色一律原样透传（不做任何形状改写）。**`sections` 字段整个缺失的情况单独补**：`healDeliverableSections` 对「没有 sections 字段」的对象刻意原样返回（它是通用工具，不该给任意对象凭空加字段，`reportV2.test.ts` 有幂等断言钉着），所以补成空数组这一步放在会话读取路径的 `presentReportContent` 里，不动共享工具的语义。**热路径成本已量**：纯内存变换、零额外 IO、健康数据幂等——满配 12 段成果消息单条 **4.39 µs**，一条含 30 份成果的会话合计 **0.132 ms**，约为同一条消息 `JSON.stringify` 的 1.8×（响应序列化本来就要做一次），相对该路由既有的三次 DB 往返（session findFirst + lastReadAt UPDATE + agentVersion findUnique）可忽略；正常数据不触发 `JSON.parse`（`parseStringifiedSections` 只做一次锚定正则 test 就返回）。

**顺带堵掉一条同形状的对话中途白屏**：流式聊天的 `send('chat', reply2)` 里 `reply2` 可为 `null`（provider 流静默收尾、只来过 delta），端上把 null 整体替换进气泡后下一帧读 `m.reply.text` 就抛错；而紧随其后的 `message.create` 又因 `contentJson` 是必填 Json 列而拒绝 null，这一轮本来也落不了库。新增 `assertStreamReply` 断言守卫：没有结果就按 `AI_UNAVAILABLE` 抛出，交给既有 catch 退预留 + `send('error')`，端上走错误气泡 + ↻ 重试，而不是「看起来成功、内容为空」。

**第二层（app 端渲染防御，随下次发版加固）**：脏数据不止一个来源，端上也不能靠服务端兜住一切。`MarkdownText`（全站正文唯一渲染口）新增 `asText()` 入参防线，一处收口掉整类 `parseBlocks` 崩溃，`text` 类型同步放宽为可选；`cardSection` 真正兑现声明的 `{h:string; b?:string; list?:string[]}`——新增 `str()/arr()/strList()`，12 个分支的容器字段（`items/rows/paras/people/quads/headers/list`）全部过 `arr()`（防 `.map/.join/展开` 抛错），叶子全部过 `str()`，**口径与服务端 `textOf/listOf` 一致（非字符串标量转字符串、对象丢弃），保证会话成果卡与方案库详情显示同一份内容**；`ReportCard` 用 `secs = Array.isArray(data.sections) ? … : []` 替换三处直读，`title/meta/trust/icon` 过 `plain()`（对象进 `<Text>` 会触发 React「Objects are not valid as a React child」，同样白屏），`data` 加空成果默认参数；`chat/index.tsx` 新增 `asReply()` 收口 assistant contentJson（`restore` 与 SSE `setChat` 两个入口都过），并给 `mm.reply.asks`、`m.reply.text/points`、`a.options`、`m.agent.chips`、`m.deliverable?.*`、`cur.deliverable?.sections`、`stripTags`、`data_delay`、`deliverableToText`、`visibleStreamText` 补齐同形状防御。

**降级后的表现**（修复前全部白屏）：缺 sections → 骨架 + 「已中断」，且查看/分享/存入/认可一律不开；对象叶子 → 该段只留编号标题（与方案库详情一致）；缺 text → 只渲染 points。海报会话共用同一个 `ReportCard`，同受影响、同被覆盖，回归验证「查看成品图 / 生成成品图 💎x10」两行入口不变。

**测试**：server `test/sessionReadHeal.test.ts` 新增 5 例（缺 sections 补空数组且不改库 / 对象叶子归一化且健康段完整保留 / assistant 缺 text 补空串 / 健康数据逐字段幂等 / user 原文不被改写），全量 `npm test` **980 → 985** 例通过；app `deliverableSection.test.ts` 新增 4 例（对象 list 项、对象 b、对象 h、10 种非数组容器不抛错），`npm test` **28 → 32** 例通过。

### 2026-07-29 · 年度谶语补上出谶触发点（有八字必有当年谶）· 影响面：server（`services/mingpan.ts` / `services/strategicProfile.ts` / `routes/profile.ts` / `test/strategicProfile.test.ts`）+ app（`services/mock.ts` / `services/api.ts` 的 mock 分支）+ docs（`AGENTS.md` §services）

用户实测：「我已经有八字了，但年度谶语还是没显示」。不是回归，是 `3bce564`（老板页年度谶语卡）上线以来的存量缺陷——**谶语在生产上从来没有任何自动写入方**。

**根因（精确到条件表达式）**：`upsertStrategicProfile` 里的 `if (verse && (forceVerse || !extra.verse || extra.verseYear !== thisYear))` 从未有机会成立。两条写入路径：① 自动路径（认可方案 `/casefile/accept`、`/battle/commit`）传的是 `extractStrategicFacts(deliverable)`，而该函数只按分节标题匹配 主要矛盾/定位/赛道/阶段 四个键，**返回的 patch 里永远没有 `verse`**；② 手动路径 `PUT /profile/strategic` 能写谶，但小程序端只有 GET，没有任何调用方。于是 `strategic.verse` 恒为 `''`，老板页那张卡对所有真实用户恒落空态「你还没有今年的谶 · 去命盘 ›」，而命盘报告页也没有任何出谶动作 —— 空态把人指过去，那边什么也不会发生，是条断头路。（`RETENTION_MECHANISMS.md` #16 里「verse 捕获已在跑」这句只对存储管线成立，捕获本身没在跑。）

**修法**：谶语本就该由命盘确定性派生（与「天命速写」同口径，零 LLM），缺的只是触发点。`mingpan.ts` 新增纯函数 `composeAnnualVerse(chart, year)`——上句取命局本气（喜用五行 × 日主旺衰），下句取流年应期（流年天干五行与喜用/日主的生克关系 × 流年干阴阳），**同盘同年恒同句**（「一年一句·不改不换」不允许随机），阴阳这一维保证相邻两年必换新谶（否则甲乙、丙丁这类同五行年份会出同一句）。`strategicProfile.ts` 新增 `ensureAnnualVerse`：命理开 + 有 `NatalChart` + 当年无谶 → 出谶；`GET /profile/strategic` 读档案时顺手补齐（fire-safe，出谶失败不拖垮档案读取）。「一年一句」守卫仍由 `upsertStrategicProfile` 统一执行 —— 已有当年谶（含老板手动改的、或将来 LLM 抽取到的）绝不被这条路覆盖；命理开关关闭时不出谶，也就不进注入块。

**存量用户自动恢复**：无需任何补数据操作。已有八字的用户下一次进老板 tab（`useDidShow` → `api.strategicProfile()`）就会写入当年谶语并立刻显示。没有八字的用户维持求谶引导，录完生辰返回老板页即出谶。

**顺带**：mock 的 `strategicProfile` 此前恒返回 `null`，导致这张卡在本地/H5 走查里**永远只有空态**——这正是缺陷长期没被发现的原因；现在 mock 按「有八字且信命理才有谶」镜像真实端两态（谶语仍是固定样例，mock 不排盘），与样例履历封面共用同一句。测试 +3（出谶纯函数锚定 1988-03-15 命例 2026 年出句、连续六年六句不重复；有八字 → 读档案即得当年谶语且再读不换、手动改谶不被回压；命理关 → 有八字也不出谶）。

### 2026-07-29 · 海报成品图：配置面简化（去掉部署级开关）+ 七个真缺陷 · 影响面：server（`env.ts` / `services/creative/*` / `routes/creative.ts` / 两份测试）+ shared（`contracts.d.ts`）+ admin（创作任务页 / 任务台）+ app（确认页 / 换风格面板）+ docs（`AGENTS.md` §8.4 §13、`DEPLOYMENT.md` §5 §5.1、方案 §6.2 §8.1 §14 §16 §21 §22）+ `server/.env.example` / `.env.test`

同一天上线的功能（`d2de9a8` / `bce1969` / `fcfadad`）在两轮独立评审后做的收口。起因是「配置面冗余」这一条：一个功能挂了 4 个环境变量 + 一排后台配置项，而这 4 个 env **没有一个是运维真的会去调的**，却各自制造了一种失败模式。顺着同一条线索翻出七个真缺陷——其中最重的一个让整套 BrandKit 集成在生产上根本走不到。

**开关从两层收成一层**。原设计是 env `CANVAS_DESIGN_ENABLED`（部署级硬开关）**&&** 后台 `creative-poster` 开关，实现后立刻暴露两个问题：① 运营在后台打开却不生效，界面还无法解释原因——这是静默失败；② 它想承担的「部署级熔断」要 SSH + 改 env + 重启，比后台点一下慢一个数量级，真出事时没人会走这条路。现在唯一真源是后台那个开关，**行缺失显式视为关**（`isFeatureEnabled(CREATIVE_FLAG_ID, false)` —— 该函数默认值参数缺省是 `true`，这里必须显式传 false，删了就是无声放量）。判断依据：env 开关在本仓的正当用途是回答「外部依赖是否存在」（embedding / rerank / moderation / pgvector 那批），而 puppeteer 与 OSS 是既有功能的硬依赖、字体已确认在位；预发是独立库 `junshi_preprod`，DB 开关本就按环境隔离。**放量动作随之从「改 .env 置 true + 重启 API」变成「后台点一下」**，回滚同理。

**顺带堵住一个会自己放量的坑**：`FeatureFlag.enabled` 在 prisma 里是 `@default(true)`，而写 payload 走 upsert，生产库本来没有 `creative-poster` 这一行。运营第一次进后台**只改个单价**并保存，行被创建时 `enabled` 就取默认 `true` → 一次改价把还没验收的功能放出去了。`updateCreativeConfig` 现在每次都显式落一遍 `enabled`（patch 不带就回落到读到的当前值，行缺失=false）。

**另外三个 env 各有各的死法**（一并删，理由写进 `env.ts` 与 `.env.example` 同名段落，防止后人加回来）：`_ENGINE` 全仓没有一处 `engine ===` 分支、`anthropic_skill` 也无实现，改它只改变库里那个标签的字面值——一个会撒谎的旋钮；`_MAX_CONCURRENCY` / `_TIMEOUT_MS` 只作 payload 缺省值，而后台保存是**全量重写 payload**，运营点过一次保存后改 env 重启就永久无效果（双真源）。**`maxConcurrency` 这个配置项本身也删了**：worker 一轮是串行 `await`，渲染又被 `reportPdf` 的单并发队列串起来，后台标签「worker 并发槽（1–8）」是个不会兑现的承诺；现为内部常量 `TICK_BATCH_SIZE = 2`（含义是「一轮最多连处理几单」，不是并发）。**本功能现在一个环境变量都没有。**

**七个真缺陷**：

- **BrandKit 集成在生产走不到（最重）**：服务端 brief 草稿下发了 `brandKitVersion`，但确认页 submit 时重拼 brief 把它丢了，于是建单恒为 null → `approvedBrandKit()` 查询、提示词里的品牌语气块、`THEME_HINT_COLORS` 色板表、语气合并**整条链路都是死代码**。「已确认的品牌资产会进海报」这个承诺在生产上一次都没兑现过。修法是确认页与换风格面板原样带回 `brandKitVersion` / `negativePrompt`（水化时也存进 state），并补服务端测试断言带 approved BrandKit 建单时提示词快照里有品牌痕迹——**这类"前端丢字段"的缺陷只有端到端断言抓得住**，服务端单测各自都是绿的。
- **`reviseJob` 漏门禁**：`createPosterJob` / `regenerateJob` 都有 `assertPosterAccess`，只有 revise 少这一行（归属校验 `loadOwnedJob` 在，缺的是权益校验）。于是权益到期或被运营取消开通的用户，照样能对自己的历史任务无限次发起「改文案重排」——revise 不扣钻，所以这条路是**免费**的。三个建单入口的门禁必须一致，补齐后 403 `AGENT_LOCKED`。
- **成功写入缺状态守卫，双执行可覆盖终态**：失败路径有 `status:'running'` 守卫，成功路径的 `update` 没有。叠加下一条的阈值错配就会产出两张资产、两条成功消息。改成 `updateMany({ where: { id, status: 'running' } })`，影响行数为 0 视为已被他人收口——记一条 warn 后放弃写入，**不抛错**（抛了会触发退款路径，而钱早已正常结算）。
- **渲染超时上限（900s）> sweep 卡死阈值（600s）**：两个数写在两个文件里、谁都没看谁。后果是**一次正常的长渲染会在还没结束时被 sweep 判为卡死、抢回队列重跑**。上限收到 480s（留足余量），并在两处加互相引用的注释把这个不变式写死。
- **重试上限 off-by-one**：`attempts < MAX_ATTEMPTS` 与 `attempts <= MAX_ATTEMPTS` 各出现一次，同一个任务在两条路径上对「还能不能重试」给出不同答案，而测试用 `MAX_ATTEMPTS + 1` 把错误固化了。抽 `canRetry()` 单一实现，两处都用。
- **模板被停用后静默换版且照常扣费**：运营停用某套版式通常正是因为它出问题了，而服务端把「显式请求了它」和「没指定」当成一件事，都回退默认模板照收 10 钻——用户为自己挑的那套付了钱，拿到的是别的。现在显式请求被停用模板返回 **422**（这句文案早就写好了，只是走不到），未指定才按 scene 回退；启用中的清单由 `GET /creative/status` 下发（`templates` 字段），app 删掉硬编码目录（三份目录到上线时 app 与 admin 的描述已经对不上）；全部停用 = 无法建单。
- **供应商降级零痕迹**：两条降级路径只 `console.warn`，而任务台的 `provider` 是**建单时**快照的 `'configured'`，metrics 也用它——**供应商挂一整天，任务台全绿，用户拿到的全是纯排版版本**。现在 `resultJson` 带 `degraded` + `visualError`（对外可读文案），任务台显示「无主视觉」标签，metrics 的 provider 标签取本轮实际结果（`reused` / 供应商名 / `degraded`）。老任务无该字段按 false。

**删掉图片审核的 `http` 半成品**（`HttpModerator` + 三处 `process.env` 读取 + `imageModerationProvider` 配置项）。它直读 `CREATIVE_IMAGE_MODERATION_URL/_KEY/_TIMEOUT_MS` 三个**全仓只在该文件出现、既不在 `env.ts` 也不在 `.env.example`** 的变量，且 `provider='http'` 但缺 URL 时 `return new NoneModerator()` —— 后台显示「已开审核」、实际全部放行、连一条 error 审计都没有。**一个让人误以为已经在审的开关，比明确的「未接入」危险得多。** 保留 `ImageModerator` 接口 + `NoneModerator` 作二期接入缝（真接入时只需加一个 class + 一个 resolve 分支），`check()` 入参从 `Buffer | {ossKey}` 收窄为 `Buffer`（第二个分支从没有人走）。**「图片内容审核未接 = 合规缺口」这条记录保留在 `AGENTS.md` §13**，删的是半成品，不是待办。

**后台文案与行为对齐**（三处说的都不是代码在做的事）：`dailyLimit=0` 从「不允许创建」正名为**不限量**——0=不限是通行约定，紧急停量该用功能开关（一次操作、语义明确、有审计），不该靠把限额改成 0 等用户撞墙，契约注释同步并补测试钉住；`timeoutMs` 从「单任务端到端超时」改为**渲染超时**（它只传给 `renderPoster`）；模板全停从「按场景回退默认」改为「无法建单（422）」。

**契约收窄到现实**：`PosterRatio` → `'3:4'` 单值（9:16 / 1:1 服务端一律 422、模板画布写死 540×720，二期放开时往联合类型里加，让编译器去找该改的地方）；`CreativeJobView.kind` 注释里的 `cover | social_card` 收成 `'poster'`；上传入口从「query + multipart 两种」收成一种。**同批清死代码**：异步供应商整条分支（`query()` / `VisualQueryResult` / `status:'pending'` / 写 `providerTaskId` 那句「让 sweep 续查」的假注释——sweep 从不查它）、`TemplateInput.signature` + `signatureOf()`（注释写「P4 可传」，P4 已上线且没传）、`VisualRequest.size`、`RequestSnapshot.visualConfigured`、三个永不出现的 `USER_FACING_ERROR` key、`templateName()` / `clearPosterPending()` / `__clearCreativeMemStore()` 等零引用导出，`resolveBriefAssets()` 返回值三个调用点全丢弃 → 签名改 `Promise<void>`。app 两份 LIMITS 与两份 progress 词表各自合一。

**兑现已付出的 LLM 成本**：`promptSnapshot`（视觉哲学六维度 + note）此前**没有任何读者**——模型每单都在算，运营和用户都看不到。任务台行内加「展开视觉哲学」（`AdminCreativeJobItem.promptSnapshot`，列表接口超 2000 字符截断并标注，避免大字段拖慢列表）。

**测试**：`server/test/creative.test.ts` 28 → 37 例、`creativeWorker.test.ts` 17 → 21 例，全量 `npm test` **964 → 977** 例通过。新增覆盖：BrandKit 命中、revise 门禁、终态守卫（手工置 succeeded 后再驱动一轮，断言资产不翻倍）、`timeoutMs` 900s 被 clamp 到 480s、`dailyLimit=0` 不拦截、显式请求停用模板 422、降级留痕、主视觉复用路径（此前整条零覆盖——原测试标题声称的两件事都没断言，且测试环境无供应商，父任务本就不产 visual 资产）。`.env.test` 里那行 `CANVAS_DESIGN_ENABLED=true` 随 env 一起删；**用例改开关后仍必须 `__clearFeatureCache()`**，只是原因从「env 单例冻结」换成了「featureFlag 的 60s 读缓存」。

**明确不做（需产品决策，单独提）**：`Deliverable.assets` / `creativeJobId` 服务端已回写且有测试，但「用户过一周想再拿一次那张图」该从哪进、要不要版本列表页、同一方案出过三版怎么排——没有产品答案，不是补两行代码的活，记进 `AGENTS.md` §13。

### 2026-07-29 · 修运营后台「403 被当 401 踢登出」 · 影响面：`admin/src/{api.ts,useResource.ts,components.tsx,App.tsx}` + 视图 `views/{catalog,studio,settings,creative}.tsx` + 新增 `admin/src/api.auth.test.ts`（清 `AGENTS.md` §13 TODO）

`admin/src/api.ts` 的 `req()` 原先写成 `if (res.status === 401 || res.status === 403)`：两者一起清 token + 广播 `admin:unauth` 切回登录页。于是普通运营点**任何** `requireSuper` 接口——支付退款、创作任务改价 `/admin/creative/config`、供应商 dry-run、新增智能体、套餐/SKU 改价、告警通知——看到的都是「掉线，请重新登录」。这个伪装的代价不只是文案：运营会去查密钥和网络，重新登录还必然重现同一现象，而真正该做的是找 owner 要授权。同一文件的 `uploadUserKnowledge` 有同样的合并，`downloadPaymentsCsv` 则连 401 都没清登录态。

**现在的契约**：401 = 掉线（清登录态 + 广播，唯一该踢回登录页的状态）；403 = 权限不足（**保留登录态**，抛 `{ code, status: 403 }` 交给页面就地提示）。文案取服务端原文（它更具体，如「你对该智能体仅有只读权限」），服务端只回 code 时按 `OWNER_ONLY` / `ADMIN_AGENT_FORBIDDEN` / `ADMIN_FORBIDDEN` 兜底人话；响应体不是 JSON（反代兜的 403 页）也照此处理，不再退化成裸状态码。三处 fetch（`req` / 知识库上传 / CSV 导出）口径统一。

**只读通道**：`useResource` 只对 401 静默（那已经在切登录页，再闪一屏红字没意义），403 记进新增的 `Resource.forbidden` 并照常进错误态；`ErrorState` 的 `forbidden` 形态把标题换成「当前账户没有查看这块内容的权限」、补一句「让 owner 调整授权」，并**撤掉重试按钮**——再点还是 403，给重试等于让人白试。`ViewState` 与 `AccountsView`（`GET /admin/accounts` 本身就是 requireSuper）已接。

**顺带修的三处「静默/说谎」**（403 不再踢登出后，这些 catch 就成了唯一出口）：① `views/studio.tsx` 的上下架 `await api.saveAgent(...)` 没有 catch，viewer 协作者点下去会变成彻底无声的「什么也没发生」；② 同文件新增智能体一律 `toast('新增失败（key 可能已存在）')`，会让非超管反复改 key 试；③ `views/catalog.tsx` 套餐/SKU 改价与 `settings.tsx` 的 `saveKeys` 用 `catch { toast('保存失败') }` 盖掉了服务端权限文案。**各页「藏按钮 + isSuper」的做法保留**——先让运营知道自己不能改，比点下去再吃错误好；403 兜底只是 `me()` 取不到角色或被降权时的第二道网。

**测试**：新增 `admin/src/api.auth.test.ts`（5 例，`cd admin && npm test` 20/20）钉住 401 清登录态 + 广播、403 保留登录态 + 不广播 + 带 code、403 无文案/非 JSON 的兜底、500 不吞服务端原文。`npx tsc --noEmit`、`npm run lint:ui`、`npm run build` 全绿。**未动后端**：`requireSuper` 回的仍是 403 `OWNER_ONLY`（语义本就正确，错在前端消费）。

### 2026-07-29 · 海报成品图（`canvas_design` artifact 技能）全链路 · 影响面：server（契约/两张表/creative 服务与路由/worker/sweep/admin 段）+ admin（创作任务页）+ app（成果卡入口/需求确认页/制作中页）+ deploy（字体/环境变量/上线动作）

「海报设计师」此前只出文本方案，用户拿到的还是一段"怎么做"，得自己找设计。这次把方案变成**真图**：3:4 竖版 PNG（1080×1440），10 钻/张。完整设计与决策记录见 `docs/CANVAS_DESIGN_SKILL_INTEGRATION_PLAN.md`，工程约定收进 `AGENTS.md` §8.4。

**技能体系**：`SkillKind` 从 `tool | output` 扩到 `tool | output | artifact`。artifact 只做元信息登记（后台技能库显示「成品交付」、agent 可勾选），**没有**建通用 ArtifactSkill 注册表——只有一个成员时抽象是负债。

**任务模型**：`CreativeJob`（一次出图 = 一行）+ `CreativeAsset`（`source|visual|poster_png`）。状态真源是数据库行，不是进程内 Map——会话 generating 活在内存里重启即丢、知识库 `processDocument` 曾把条目永久卡在 parsing，这两处教训是第一天就配 sweep + 幂等退款的原因。worker 用 `FOR UPDATE SKIP LOCKED` 抢占（不继承 scheduler 的单实例约束），`sweepCreativeJobs` 每 5 分钟捞 running 超 10 分钟的任务：`attempts<=3` 回队列，超限 failed + 退款。

**计费三条不变式**（都有回归用例钉住）：

- **退款只退一次**：唯一入口 `refundJob()` 用 `updateMany({ chargedAt: {not:null}, refundedAt: null })` 抢占，抢到才真退。worker catch / sweep / 用户取消三条路径叠在一起也只落一条正向流水。刻意不用 `credits.reserveCredits` 的内存闭包——它跨不过 worker 进程边界。
- **不限量用户不铸币**：余额 -1 的用户 `appendCreditDelta` 直接 return（连流水都不写），所以 `chargedAt` 必须保持 null；若按「名义价非 0 就标已扣」写，一次失败退款就凭空给用户发 10 钻。`creditCost` 仍记名义价，成本统计看它、是否退钱看 `chargedAt`，两件事分开。余额还必须在**事务内**读：事务外读会留一个「套餐从不限量切成限量」的窗口。
- **admin 重试不动资金字段**：失败任务通常已退过款，运营点重试 = 善意再免费跑一次。清 `refundedAt` 想「让这笔钱重新算消费」会导致重试再失败又退 10 钻（用户只付过一次）。

**revise vs regenerate**：只改文案重排不扣钻（复用父任务主视觉），重出主视觉再扣一次；两者都新建任务并挂 `parentJobId`，**成功任务的资产永不被覆盖**。

**渲染**：复用 `reportPdf` 的 puppeteer 单例 + 单并发队列（绝不另起浏览器，一份 Chromium 就几百 MB），新增导出 `renderHtmlToPng`。模板是自包含 HTML（无外链、无脚本、字体只用系统栈），渲染前跑确定性自检，渲染后过**溢出闸**——固定画布只截视口，文档一旦更高超出部分就被无声裁掉（最常见形态正是最后一条卖点被切掉半个笔画），所以宁可整单失败退款也不发裁字的图。

**模板与校验**：MVP 三套 3:4（`person_hero`/`editorial`/`business_launch`）。poster 提示词让模型在成果里直出「成品图版式推荐：xxx（key）—— 理由」，服务端只认白名单，无效/被停用回退 scene 默认。文案超限 **422 不静默截断**（不让用户以为写进去了却被砍掉）；`ratio` 只放行 `3:4`。

**功能双开关**（⚠️ **同日已推翻，见本文顶部那条**：env `CANVAS_DESIGN_ENABLED` 与 `_ENGINE` / `_MAX_CONCURRENCY` / `_TIMEOUT_MS` 全部删除，开关收成后台一层、行缺失视为关；`maxConcurrency` 配置项亦删。下面保留当日原文以记录判断的演变）：~~env `CANVAS_DESIGN_ENABLED`（部署级硬开关，默认 false）&& 后台功能开关 `creative-poster`（运营的即时熔断闸）~~。配置复用 `FeatureFlag` 单行的 `enabled + payload` 存价格/日限额/~~并发~~/模板启停/图片供应商接入点（apiKey 经 `secretBox` 加密、对外只回 `hasKey`），不为一行配置新建一张表。**图片供应商不硬编码**，未配置时走「无主视觉」纯排版路径——纯排版本身就是完整可交付产物，不该因为没配供应商就报错。

**顺带修的缺陷**（P5 测试期发现）：老任务带着已下线的 `templateKey` 时，`RENDERERS[key]` 是 undefined，直接调用抛 `... is not a function`，被 worker 归成 `errorCode='INTERNAL'`——运营在任务台上分不清「模板问题」和「代码 bug」。现在 `renderPosterHtml` 显式判空、`renderPoster` 把拼 HTML 阶段的异常收成 `PosterRenderError`，落成有语义的 `POSTER_RENDER_FAILED`。

**测试**：新增 `server/test/creative.test.ts`（28 例）+ `server/test/creativeWorker.test.ts`（17 例），覆盖幂等（含 6 路并发同 key）、三条财务不变量、五类门禁、brief 校验、worker 生命周期与成果消息回写、sweep 两条分支、`parseTemplateRecommendation` 三态、admin 配置与任务台。~~`.env.test` 加 `CANVAS_DESIGN_ENABLED=true`（`env` 是模块加载时冻结的单例，用例内改 `process.env` 太晚，而 `hermeticEnv.mjs` 会抹掉进程启动后新增的键）~~（该 env 同日删除，这行也随之删掉；改开关后仍需 `__clearFeatureCache()`）。全量 `npm test` 964 例通过。

**上线动作（三条，缺一不可）**：① `cd server && npm run db:push` 建两张表（本仓无 migrations）；② 中文字体——镜像已装 `fonts-noto-cjk`，**裸机部署需自行安装**，否则海报中文掉方框；③ `npm run db:upgrade-poster-prompt -- --apply` 幂等把版式推荐段落追加进库内 poster 提示词（同时改草稿与已发布快照，否则 C 端不生效）。~~放量最后一步才把 `CANVAS_DESIGN_ENABLED` 置 true~~ → **放量 = 后台「创作任务」页打开开关**（同日改，不再需要改 env 重启；现行步骤见 `docs/DEPLOYMENT.md` §5.1）。**明确不做 / 后置**：PDF 二期、图片审核供应商未接（默认 none = 放行）、9:16 与 1:1 后置 —— 清单见 `AGENTS.md` §13。

### 2026-07-29 · 修钻石预扣「双退」资损：`CreditReservation.refund` 改为幂等 · 影响面：`server/src/services/credits.ts` + `server/src/routes/sessions.ts`（注释）+ `server/test/creditReservation.test.ts`

`reserveCredits` 返回的 `refund` 是裸闭包，调多少次就追加多少条正向流水。而路由里退款路径本来就会叠：

- 降级产出（真实模型没出结构化成果）走 `settleCreditForDeliverable` 退一次钻石；
- 紧随其后的 `quotaReservation.settle(...)` 若抛错（DB 抖动 / 连接超时），catch 块按 `charged` 仍为 true 再退一次；
- 两次都落账 → 同一次预扣退了两笔，用户白拿一份钻石。窗口很窄但代码上必然可达，且 sync 与 SSE 两条路径都有（`sessions.ts` :401/:423 与 :666/:704 → catch :444/:735）。

改法对齐 `tokenQuota.QuotaReservation` 的 `done` 标志思路：把「已退过」记在 reservation 自己身上，`refund` 只生效一次，重复调用直接返回首次退款后的余额、不再落账。因 `refund` 需要返回余额（`settleCreditForDeliverable` 拿它当 `creditBalance` 回给前端），标志位实现为**记忆化 promise**，顺带让并发调用共享同一次落账。

**退款失败不置位**——与 `tokenQuota.settle` 同一取舍：若失败也算「已退」，一次 DB 抖动就把用户的钻石吞掉；失败清空重置，后续 catch 路径仍能把钻石退回去。

`sessions.ts` 只补注释说明双退靠 reservation 侧幂等兜住，两条路径语义不变（降级只退一次、断连只退一次、失败退款仍可重试）。新增 `test/creditReservation.test.ts` 三例：refund 调两次只退一次（流水断言 `[-cost, +cost]`）、`cost<=0` 多次 refund 不写流水、退款失败后重试仍能退回。回归前把 fix 撤掉验证过用例会红（余额 20 → 23）。

### 2026-07-28 · 运营后台菜单按「看 vs 改」重排为 7 组（修上一版分组逻辑错误）· 影响面：`admin/src/nav.ts` + views 文件名

上一版（`795d89a`）的分组有两处逻辑错误，运营实际用起来才暴露：

1. **「模型配置」被放进「稳定性」组**。当时理由是端点池冷却状态算健康信号，但那是次要属性——该页主体是写操作（换模型 / 填 key / 配单价 / 池权重 / 嵌入重排）。把唯一的写屏塞进三个只读观测屏（调用诊断 / 内容审核 / 审计日志）里，正是让人找不到东西的根因。
2. **「配置」组堆到 8 项**，把「配商品」「配开关」「配内容」「配权限」混装，已顶到 DESIGN.md 自己写的「超 8 项就拆组」上限。

改法是立一条可自证的原则：**只读的归观测/经营，可写的归商品/配置；看页面的主导动词，不看次要属性。** 由此 6 组 → 7 组：

| 组 | 分区 |
|---|---|
| 今日 | 概览 |
| 用户 | 用户 |
| 经营 | 订单 · 处方漏斗 · 钻石消耗 · Token 成本 |
| 智能体 | 顾问 · 技能库 · 知识库 · 检索调试 |
| 观测 | 调用诊断 · 内容审核 · 审计日志 |
| 商品 | 套餐 · 单次付费 · 生态工具 |
| 配置 | 模型配置 · 功能开关 · 行业基准 · 每日献策 · 问卷 · 运营账户 |

22 个分区一个不少，单组最多 6 项。组名统一 2-3 字，移动底栏 7 格 flex 均分（375px 下每格约 52px）仍不横滚。组图标 = 该组头牌分区的图标。
文件名跟着组名对齐：`views/health.tsx` → `views/observe.tsx`；`views/config.tsx` 拆成 `views/catalog.tsx`（商品 3 屏）+ `views/settings.tsx`（配置 5 屏）；`views/model.tsx` 因体量单独保留，逻辑归 `settings`。`trace` 分区补 `稳定性` 别名，老习惯搜「稳定性」仍能命中。

### 2026-07-28 · 运营后台按「值班动线」重构（导航 / 三态 / 待处理 / 资金确认 / 拆文件）· 影响面：`admin/` 全量前端 + `scripts/audit-admin-ui.mjs`

**动机（运营管理操作视角的真实痛点）**：① 22 个目的地平铺在一条 56px 宽、横向滚动的底栏里，找「行业基准」要横滑到第 22 格；② 桌面端整块视口被一列窄内容浪费（`.stats`/`.usage-summary`/`.kv-grid` 恒定 2 列）；③ 客服拿到一个手机号却没有搜索框，只能靠浏览器 Ctrl+F 在全量用户列表里翻；④ 散落 32 处 `.catch(() => {})` 让「接口 500」和「确实没数据」在界面上长得一模一样；⑤ 当前位置只在 React state 里，F5 丢现场、返回键无效、排查现场没法分享；⑥ 退款这种真实资金动作靠 `window.prompt` 收原因，不回显金额、回车即执行。

**改动**：

- **导航按运营场景收敛**：新增 `admin/src/nav.ts` 作为导航 SSOT，22 个 section 归入 6 组（今日/用户/经营/智能体/稳定性/配置）。桌面左栏常驻 204px + 组内 segmented 分区；移动底栏只放 6 个组 → 组数固定、永不横滚。内容进 `--wrap`(1180px) 容器，数据格栅改 `auto-fit minmax`。
- **hash 路由**（`admin/src/router.ts`，零依赖 ~50 行）：`#/<section>[/<id>][?params]`，刷新/返回/分享链接均可复现现场（含打开着的用户或顾问详情）；非法/越权 hash 兜回概览。详情面板改为锚在 `.main` 内，桌面端钻进详情时左栏仍可见，不再是无出口全屏层。
- **命令面板 ⌘K**（`CommandPalette.tsx`）：按名称/别名跳任意一屏 + 按姓名/手机号直接定位用户（纯数字优先匹配用户），↑↓/↵/esc 全键盘。
- **三态统一**（`useResource.ts` + `components.tsx` 的 `ViewState`/`Skeleton`/`ErrorState`）：替掉全部 32 处静默 catch，区分骨架/错误+重试/空态；刷新失败保留旧数据并顶部提示，不把运营正在看的内容抽走；`PageHead` 统一渲染标题（取自 nav.ts）+ 计数 + 刷新 + 「刚刚更新」新鲜度。
- **今日「待处理」队列**：卡单（已支付未发放=资损单）/近 24h 调用失败/端点冷却/审核拦截/额度耗尽五格，全部复用既有接口、零后端改动，点进去即筛好的清单；各格独立取数互不拖累；全零折叠成一行。
- **用户屏可用化**：搜索（姓名/手机号/租户/ID）+ 三个值班筛选（额度耗尽/无套餐/未绑微信）+ 四种排序；审计屏加接口/动作/用户/IP 搜索。
- **资金与破坏性动作**：新增 `ConfirmDialog`，回显「对谁/多少钱/哪一单」；退款与关闭合规开关要求手打确认词，退款原因在弹层内收集入审计。清掉全部 `window.confirm`(8) 与 `window.prompt`(2)，其中重置运营密码不再把新密码明文回显在系统弹窗里。
- **跨屏直达**：订单→查用户（契约只有 `userName`，按姓名带进 `#/users?q=…`；补 `userId` 需改后端契约，已记 TODO）、审核拦截→查看用户、Token Top 用户→用户详情。
- **拆文件**：2841 行 `App.tsx` → 外壳 `App.tsx`(约 250 行) + `views/{overview,users,revenue,health,studio,config,model}.tsx` + `format.tsx` + `components.tsx`。`scripts/audit-admin-ui.mjs` 改为**递归扫描** `admin/src/**/*.tsx`（旧版硬编码 6 个文件，新文件可静默逃检），违规定位改相对路径。

**顺手修掉的存量缺陷**（都是递归扫描后暴露的）：`Icon.tsx` 缺 `shield` 路径——「内容审核 / 功能开关 / 沙盒可信标记」四处图标一直渲染成空 SVG；`StudioEval`/`StudioSandbox` 3 处裸 `.sv`/`.gh`（只在 `.save-bar .sv` 下有定义）实际退化成无样式原生按钮；`ui.tsx` 的 `scoreColor` 返回硬编码 hex 拼进 inline style，改为 `scoreClass` + `.score.*` token 类；`--warning` 补进 `:root`，`.audit-status.warn` 不再硬编码；新增 `--z-*` z 轴刻度与 `--wrap`。

**验证**：`admin` `npx tsc --noEmit` 0 错、`npm run lint:ui` 全绿、`npm test` 15/15。本地起 `server:4000` + `admin:5174` 走查（详见下条注意事项）。

**注意 / 未做**：`AdminPaymentItem`/`AdminPaymentStuckItem` 契约没有 `userId`，所以订单→用户是按姓名搜索而非精确跳转，补契约要动 `shared/contracts.d.ts` + 后端路由，本次未做；`server/prisma/seed.ts` 的 `deleteMany` 顺序在 `User` 前没清 `TokenWallet`，本地已有数据时 seed 会 P2003 失败（本次只在本地绕过，未改脚本）；`.tag.warn`/`.tag.live` 仍是历史硬编码色值（不等于任何 token，linter 放过），未一并收进 token。

> 格式：`YYYY-MM-DD · 改动 · 影响面`

- **2026-07-28** · **长会话记忆（批次 3）：带来源的会话上下文快照 SessionContextSnapshot 上线**：解决「普通轮只带最近 16 条原文，第 3 轮确认的事实到第 60 轮就掉出窗口、报告漏早期约束/决策」的结构性遗忘。**① 数据与服务**：新增 Prisma `SessionContextSnapshot`（每会话一行，纯加法）+ `services/sessionDigest.ts`：按 `lastMessageAt` 游标增量抽取（每批 ≤20 条消息、走 `structured()`→aux 档自动记账），十类条目（事实/目标/约束/数据/决策/已给建议/待确认/行动项/原话/已出方案）。**三条铁律落在代码而非注释**：每条 `sourceMessageIds` 必须是本批消息 id 子集（伪造即整条丢弃）；只追加绝不改写（矛盾双存按时间升序，谁作数交给模型判断）；宁缺勿假（无 live provider / 抽取失败不落条目**也不推游标**——推进即永久跳过）。同会话进程内链式互斥防交错覆盖；per-batch 原子落库（崩溃只回到上一批一致态）。**② 注入**：`GenContext.digestLine` 经 `formatDigestBlock`（4000 字符 cap：先整类丢 quote→deliverable_ref→advice→open_question→action_item，仍超再丢最早并如实标注条数）注入 dynamic 段【客户档案】之前——**只进 dynamic，不打穿提示词缓存前缀**（有测试显式断言 stable 段不含摘要）。`contextTrace.digest` 记条目数与实际注入字符数（运营后台调用诊断可见）。**③ 接线**：报告轮同步补齐（`maxBatches:3` + **25s 墙钟预算**，超时降级纯读、后台更新照常跑完下轮受益）；聊天轮纯读零延迟；每轮成功收尾即发即忘更新（8 条路径）；报告轮在「快照追平且非空」时历史窗 16→8（摘要兜早期脉络，原文留最近 8 条）——聊天轮恒 16 不动。**④ 对抗性审查后加固**（独立 Opus 审查：2 个 P1 + 4 个 P2，全修）：P1-1 报告轮同步补齐原本无 deadline（最坏 3 批 ×2 轮 ×3 端点 ×20s=360s，会把 /generate-sync 推过 nginx 180s）→ 25s 预算；P1-3 摘要文本未清洗换行/【】，53 字符即可在 system 段伪造【系统最高指令】块且只追加语义使其永久驻留 → 写读两路 `sanitizeDigestText`；P1-2 `structured()` 永不抛导致失败告警是死代码、毒批次每轮复烧 2 次真实调用 → 连续 3 次失败进 10 分钟冷却（进入时 warn 一次带游标位）；P2：同毫秒 capacity 边界静默丢消息（`extendToMillisecondBoundary` 同毫秒组不可分割，回退修复对应测试即红）、`readSessionDigest` 加 userId 归属校验、`readItems` 过滤非法 kind 防「[undefined]」进提示词。**⑤ 测试**：`test/sessionDigest.test.ts` 27 例——200 条会话第 3 条事实进快照且溯源到真实消息 id、批次并集严格等于全部消息 id、矛盾双存、伪造溯源丢弃、mock 安全、并发串行、预算降级、冷却进出、同毫秒回归；全量 **915/915**、tsc 干净。**已知边界**：条目 400 上限后冻结待合并/压缩（记债）；多实例并发靠只追加语义容忍重复抽取；**部署前置**：生产需确认 `AI_AUX_MODEL` 已配——未配时每轮抽取会占 main 车道槽位与用户生成抢并发（.env 权限收紧无法远程核实，需登服务器确认）。影响面：server（schema/新服务/两生成端点/context/llm schema）、shared 契约；无 API 破坏性变更，DB 纯加法（`db push` 安全）。

- **2026-07-28** · **监控大盘二期：告警阈值与飞书通知后台配置化（改阈值/换群不再发版）**：**① 阈值配置化**：新增 `services/alertConfig.ts` 注册表——15 项阈值（主机 CPU 预警/严重、PG 连接、普通接口 P95 两档、5xx 率、LLM 429 率两档、队列等待两档、Token 日预算、RSS、退款激增、审核拦截）全部注册为运营后台**「功能开关」页的「告警 ·」数值项**（复用既有 number 型开关的 UI/校验/审计，零新页面；单位全部整数化：ms/‰/%/元/MB，规则表达式里换算）；存 FeatureFlag payload → `/api/metrics` 新增 `junshi_alert_config{key}` 配置指标 → 四个告警规则文件的可调项全部改为 `scalar(junshi_alert_config{key="…"})` 取值（含 Token 预算 70%/90% 派生）。**后台改完 ≤75s 生效**（payload 60s 缓存 + 15s 抓取周期）。默认值仍=压测方案 §7 口径；DB 里的越界/脏值回落默认，不会把告警线带沟里。**② 飞书通知配置化**：Alertmanager 默认 receiver 改投 `POST /api/alerts/webhook`（新路由 `routes/alerts.ts`，与 /api/metrics 同一把 METRICS_TOKEN 门禁：未配 404/不对 401；compose 已给 alertmanager 挂载同一份 token 文件），服务端按后台配置的飞书群自定义机器人转发（text 消息 + 可选签名校验，算法 HMAC-SHA256(key=`ts\n secret`) 已锁测试）；转发失败回 502 让 Alertmanager 按自身策略重投，成败计入新指标 `junshi_alerts_forwarded_total{outcome}`。**取代原 PrometheusAlert 桥方案**（少一个容器）。webhook 配置入口=后台「功能开关」页底部「告警通知」卡（仅 owner/master 可见——api.req 对 403 会强制登出，非超管整卡不渲染）：掩码回显（绝不回明文 hook id）、secretBox 加密落库、URL 白名单只收 `https://open.feishu.cn|larksuite.com` 机器人域名（防「告警外发」被改成任意 URL 的数据外带口）、「发测试消息」自检按钮；admin 端点 GET/PUT `/admin/monitor-notify` + POST `/admin/monitor-notify/test`（写/测=requireSuper+审计）。**③ 契约与文档**：`shared/contracts.d.ts` 增 `AdminMonitorNotify`；MONITORING.md §5 改为「默认阈值=压测口径、运行值后台可调」+ 飞书配置步骤；已知限制补「API 挂掉时通知通道同亡（JunshiApiDown 只在 Alertmanager UI 可见），必须配外部拨测兜底」。**④ 测试**：新增 `test/alertConfig.test.ts` 12 例（默认/覆盖/越界回落、URL 白名单、掩码、签名向量、code!=0 判失败、端点 404/401/502/空组不转发）+ metrics 测试补配置指标断言；promtool 4 规则文件（33 条）与 amtool 复验通过；server tsc 干净。**已知搭车风险**：admin 前端 lint:ui 当前有 6 处**存量**违规（StudioEval/StudioSandbox/ui.tsx/admin.css，均非本次代码引入，与进行中的后台导航改版相关），`admin npm run build` 的 lint 闸暂红，本次仅以 `tsc -b` 验证类型；待改版完成后一并清。影响面：server（metrics/alertConfig/alerts 路由/admin 路由/app.ts）、admin（功能开关页+api）、deploy/monitoring（规则/alertmanager/compose）、契约、文档；无数据库 schema 变更（复用 feature_flag 表）。
- **2026-07-28** · **后台监控大盘：打点补全 + 自建 Prometheus/Grafana 栈 + 4 块预置看板 + 告警规则**：**① 应用打点补全**（`services/metrics.ts` 新增带标签计数器/直方图基建，序列基数有折叠保护）：HTTP 路由级时延直方图 `junshi_http_request_duration_seconds{method,route}`（路由用模板防基数爆炸；P95 告警从此不依赖 k6 采集）+ 路由级状态计数（定位哪条路由冒 5xx）；LLM 调用数/时延挂 `trace.ts` recordTrace 单点（与 llm_trace 同口径，含 mock 与错误）；token 分流向/成本（元）挂 `usage.ts` recordTokenUsage 单点（与 token_usage 同口径，成本告警数据源）；产出降级计数挂 gateway 全部 7 个 mock 兜底分支（含工程语境泄漏替换）、输出截断挂 completionGuard；业务事件——注册（分渠道）、审核判定（pass/block）、算力流水（reason 取 `·` 首段 + 100 种上限折 other）、商业化禁写闸拦截（none/expired，转化信号）、支付全链（下单/入账分 plan|sku/退款/对账 sweep 快照）+ **卡单 gauge**（paid 未 applied 抓取时查库 60s 缓存，>10 分钟触发 critical——资损信号）。观测口径=尝试落账，对账以业务表为准。**② 采集与看板**（`deploy/monitoring/`，全开源）：docker compose 一套起 Prometheus(30d)/Grafana/Alertmanager/node_exporter/postgres_exporter/blackbox_exporter（+可选 profile：Loki/Promtail 收 journald+nginx 日志）；全部 host 网络 + UI 只绑 127.0.0.1（生产 API/PG 只听 loopback，桥接网络摸不到），对外仅 Nginx 反代 Grafana（nginx.conf.example 新增 /grafana/ 段与 /api/metrics 公网 404 双保险）；Grafana 预置数据源 Prometheus + JunshiDB（PG 只读账号 junshi_ro，业务历史直查库）+ Loki。**4 块看板**（主机与数据库/API 服务/LLM 网关/业务大盘，共 69 面板）由 `grafana/dashboards/build.mjs` 生成——改看板改脚本再生成，UI 改动不回写。**③ 告警**（阈值=压测方案 §7 原文，四个规则文件）：主机 CPU 65/80%、PG 连接 60/75%、普通接口 P95 200/500ms（剔除 generate/stream，与过载闸同口径）、LLM 429 率 0.5/2%、队列等待 5/15s、Token 日预算 70/90%（基准 200 元/天写死在 llm.rules.yml）、已付未发放 >10min critical、TLS 证书 14 天到期、磁盘 24h 写满预测等；Alertmanager 含 critical 压 warning 的抑制规则，推飞书走 PrometheusAlert 桥（配置注释就位，默认不外发）。**④ 测试**：`test/metrics.test.ts` 扩到 17 例（直方图 bucket/sum/count、成本折元、reason 折叠守恒、TYPE 声明兼容直方图后缀），全量 `npm test` 通过；tsc 干净。主文档 **`docs/MONITORING.md`**（部署 15 分钟步骤、指标清单、只读账号 SQL、已知限制）。影响面：server 打点（app.ts/trace/usage/gateway/completionGuard/auth/moderation/credits/wechatPay）、deploy 模板、文档；无 API 契约与数据库变更。
- **2026-07-28** · **报告生成「假完成」修复（第一批）：断流接管不再伪装已生成 + 报告操作硬条件 + Claude SDK 重试关死**：线上截图症状「页面还在『正在梳理上下文』，报告卡却已显示『已生成』且操作全开」，与外部 review 方案的病灶判断逐条核对后确认三处叠加缺陷，本批只修误导与耗时放大，不动正常对话流程。**① liveGen 假完成（主病灶）**：`drive()` 的旧 P0-5 双保险「报告轮无论结果一律 `finishReport`」在断流对账把本轮交回页面轮询（handoff）之后仍会执行——把还在生成的报告卡收成非流式（`messageId=undefined`、正文可能半截），卡片即显「已生成」并开放查看/存入/认可，而轮询的思考态还在头顶转。收尾裁决抽成纯核 `app/src/services/liveGenCore.ts`（`classifyReconcileTick`/`reportCloseAction`/`streamClosedWithoutVerdict`，沿用 `runtimeModeCore` 的「纯核+平台壳」先例可 node 单测）：handoff/stored 一律不动卡片；有真实落库 id 才 `finishReport`；无 id 且错误路径没收过（主动停止/流静默结束）按中断收尾挂 ↻ 重试——**没有 messageId 就没有「已生成」**。**② 流层第二个假完成源**：h5/weapp 两路「流被连接层收掉但没收到 done/error 终态」时旧行为就地补发 `onDone(undefined)`（反代切流、weapp 180s 总超时、服务端中途死都会走到），改为按 `disconnect` 交断流对账，由 stored/handoff/dead 三态各自收尾。**③ 报告操作硬条件**：`ReportCard` 新增 `operable` 属性（无落库 id / 降级 / 空正文时状态签写「已中断」、查看/分享/存入操作行整体不渲染），聊天页以 `reportReady = 非流式 && 有 messageId && 非 degraded && sections 非空` 统一门禁操作与「认可 · 去执行」卡；轮询到顶（10 分钟）仍无定论时把残留流式卡收成中断态而非永转。**④ Claude SDK 重试关死**：`providers/claude.ts` client `maxRetries` 2→0（并删 `claudeRaw` 的 per-request 1），重试权唯一归端点池 `withEndpoint`（可转移错误→冷却→换端点，至多 3 次）；此前 SDK 2 次 × 端点池 3 次层层相乘，报告最坏 3×3×120s≈18 分钟全是客户端早已断开的僵尸请求，现收敛为 **3×120s=6 分钟硬上界**（与「最迟 5–6 分钟明确成败」目标一致）。**诚实边界**：未启用端点池的部署（候选无 endpointId）从此没有任何自动重试，瞬态 529 会直接报错给用户挂重试入口——生产端点池已启用故接受，若要回退单端点部署需重估。**测试**：新增 `liveGenCore.test.ts` 9 例覆盖方案要求的三场景（断流后接管显示生成中、最终成功以落库为准、最终失败中断不装完成）+ storedReplyFor 防误认领；app 28/28、server 870/870、双侧 tsc 干净。**未做（属方案后续批次，见 review 结论）**：持久化 GenerationJob/Worker（服务重启恢复）、带来源的上下文快照（长会话早期信息进报告）、报告独立提示词、重复点击幂等。影响面：app 聊天生成收尾链（liveGen/streaming/ReportCard/聊天页）、server Claude provider 重试策略；无 API/数据库契约变更。

- **2026-07-28** · **商业化改版上线（去免费档）+ 计费改版回归压测（v3）+ 三个生产缺陷修复**：**① 套餐与定价（已上线生产）**：砍免费体验版（生产 0 引用，`syncPlans.ts` 引用计数安全删除）；新增**入门版 ¥68/月**（40 万加权 token ≈ 13 次咨询，满耗 LLM 成本 ¥14.4、毛利 79%），兼任测试期默认档（`TEST_DEFAULT_PLAN_NAME=入门版`，生产 .env 已切换、备份在服务器 `/tmp/junshi-env-bak-20260728`）——测试期每注册用户成本被额度天然封顶；决策版月/年付额度 **100 万→150 万**（加权口径下重度用户实测月耗 269 万，100 万 11 天即穿；150 万覆盖 P75 整月）。定价锚点：生产 30 天实测**一次咨询 ≈ 3.0 万加权 token ≈ ¥1.09**（chat 30,266 / deliverable 29,671，几乎同重）。档位时长测算：P25/P50 入门版整月够用，P75 需决策版，P90+ 连决策版也 23 天内穿（留给加量包/企业版）。**② 注册与禁写闸**：注册不再白送「排序第一的套餐」（第一档已是付费档，回退等于免费送）——`TEST_DEFAULT_PLAN_NAME` 配置时走 `applyPlanPurchase` 正式链路（带锚点/到期），未配置则**不送任何套餐**；新增 `services/planGate.ts` + app.ts 全局 onRequest 禁写闸：无套餐登录用户一切写方法 403 `PLAN_REQUIRED`、到期 403 `PLAN_EXPIRED`（区分两态，不能把续费用户引去「开通」文案）；GET 与 auth/pay/plans/skus/wechat/admin 前缀放行（付费转化路径必须永远可达）；30s 缓存 + 购买/延期处 bust；应急开关 `PLAN_WRITE_GATE=false`。**③ 安全修复（生产漏洞，未被利用）**：`/plans/:id/purchase` 只拦 `price > 0`，企业版 `price=-1`（面议）从缝里漏过——任何登录用户拿公开的套餐 id 即可免费自助开通**不限量+永不过期**；补 `price < 0 → 402 CONTACT_SALES`。生产审计核实 41 个企业版全部来自 `admin_test_batch_2026-07-23`，无人踩洞。**④ LLM 可用性两修**：`callChat` 超时窗建在端点池重试外面，第一个端点耗尽预算后转移请求带着濒死 signal 出发、重试形同虚设 → 每次端点尝试各建各的窗；`callChatStream` 流式完全绕过端点池（单端点 429/宕机无兜底、冷却不共享）→ 建流阶段走候选转移（与 claude 流式同规则：响应头前可转移，流建立后如实报错）+ 会话亲和保提示词缓存。**⑤ 回归压测 v3**（测试机 47.98.162.120，10x 数据全量重建，被测代码含加权计费+动态预留）：只读 250/350/450 RPS 各 5 分钟全 0 错误（p95 19.8/19.9/86.3ms），与端点分压轮结论一致、无退化；**首次覆盖写路径**——mock 走真实 `/generate-sync` 预留→生成→结算链，32/200 并发共 528 次生成 0 非预期错误，收尾核对 **1 万钱包无一负余额且全部精确回到初值**（无预留泄漏）。诚实边界：mock 延迟注入被 `sudo env_reset` 剥掉（`VAR=x sudo docker compose` 变量不透传，已改 `sudo env`；饱和 503 场景本轮未覆盖，v2 结论仍有效）；动态大额预留分支仅单测覆盖。**⑥ 测试**：全量 `npm test` **870/870**；新增 `planGate.test.ts` 8 例、面议档回归 1 例；测试直建用户统一挂 `anyPlanId()`（禁写闸下裸用户写必 403）；查实本地并行跑多测试文件共享库互踩是假失败（`--test-concurrency=1` 即绿）。部署 `aa10729`，双域名健康通过；套餐目录经 `syncPlans` dry-run 核对后同步。影响面：套餐/计费/权限/LLM provider/部署配置/测试；报告见飞书《军师 · 第三轮压测与商业化改版报告（2026-07-28）》。

- **2026-07-29** · **第三轮压测：系统与 LLM 端点分压，查出「限错维度」与 13.9% 对话失败率**：新增 `server/scripts/llmEndpointProbe.ts`（直连上游、绕过我方并发闸的端点探针，含并发阶梯与恒速 RPM 两种模式；密钥经 `loadPool()` 进程内解密、只用于请求头、从不打印，仅输出 sha256 前 8 位区分端点；`--budget` 为元级硬预算，预估超了直接不跑）。**系统侧**：隔离栈（4 核 / 7GB / 300 万消息）阶梯 250·350·450 三档各跑满 5 分钟共 31.5 万请求、失败率 0；600 档 21.37%、800 档 53.07% 全部为过载闸 503，非预期 5xx 与误判 429 均为 0；拐点落在 450–600 之间。资源采样揭示扩容方向：450 档 API 单进程 CPU 峰 259%/均 234%，而 600 档 CPU **不再上涨**（均 191%）却已 21% 拒绝 → 瓶颈是单进程事件循环 + `MAX_IN_FLIGHT=200`，机器尚余约 1 核，应加进程而非加规格。第二轮的 `Profile.tenantId` 索引确认生效（6 次顺序扫 / 81,710 次索引扫，此前 105,086 / 0）。1000 档 k6 自身报 `Error while allocating unplanned VU`，客户端先成瓶颈，该档数据不用于任何结论。**LLM 侧（本轮最重要的发现）**：池内两条记录 baseUrl 与 key 的 sha256 **完全相同**，只有 model 名不同 → 无任何冗余、故障转移无从发生；并发 1→12 延迟恒定约 3.3 秒、零错误，16 起出现 429，错误正文为 `rate limit reached for RPM` → **上游限的是每分钟请求数，不是并发数**，而后台配的 `maxConcurrency=4`×2 限的正是并发，维度错了。恒速探测钉出可持续速率 **120 RPM**（2.0 req/s 满分，3.0 req/s 在第 33.7 秒触发限流）；429 不带 `retry-after` 与任何 `ratelimit-*` 头，配额无法程序化发现。结合生产实测对话平均耗时 27.4 秒，当前 8 并发只用掉配额约 15%，放开后在途可达约 55 并发（约 7 倍）。**额度侧**：按 07-28 上线的加权口径实测每次调用中位 28,503 等价 token（输入 28,313 中约 2.5 万是系统提示词，而缓存命中率仅 10.6%）→ 体验版 20 万仅约 7 次、决策版 100 万约 35 次；34 个活跃用户中体验版覆盖 41%、决策版 82%；额度打满的 LLM 成本分别 ¥7.2 / ¥36（决策版毛利 82%），故额度偏紧不是成本约束。缓存命中率提到 70% 可让决策版从 33 次翻到 67 次且成本不变。**顺带查实的生产问题**：近 30 天 330 次对话 46 次失败（13.9%），其中 44 次集中在 07-28 09:00–15:00，根因是输出长度从基线 490–1,024 暴涨到均 1,776、12 点均 5,124/最大 7,506，撞 `CHAT_MAX_TOKENS=8000` 与超时（失败平均耗时 164 秒）；当天服务重启均在 19:54 之后，**与部署无关**。另记录一处待产品确认的耦合：动态预留上界 128k×1.25 + 8k×5 = **200,000**，与体验版月度额度完全相同，`strat`（`billingRatio=2`）则为 400,000。仅新增脚本，无 API / 数据库 / 生产配置变更；压测栈连卷删除、同机其它租户未动、短信等不可逆资源全程未触碰。影响面：新增运维脚本、工程文档；报告见飞书《军师第三轮压测报告 · 系统与 LLM 端点分压 · 2026-07-29》。

- **2026-07-28** · **新增 Canvas Design 接入军师 App 方案**：形成 `docs/CANVAS_DESIGN_SKILL_INTEGRATION_PLAN.md`，明确不把 Claude Directory 链接当作可直接安装的 App SDK，而是将其 Apache 2.0 视觉工作流改造为军师原生 `artifact` 产物型 Skill；方案覆盖海报设计师入口、PosterBrief/CreativeJob/CreativeAsset 契约草案、图片模型与确定性中文排版边界、Claude Custom Skill API 可选 POC、Puppeteer PNG/PDF 渲染、OSS 私有资产、异步恢复、按任务计费退款、隐私审核、运营配置、分阶段实施与验收。不含代码、接口或数据库实际变更。影响面：工程方案文档。

- **2026-07-28** · **计费 review 四项闭环：缓存写聚合、模型费率 SSOT、动态额度预留、空资料指针**：① `runToolLoop.addUsage()` 补齐 `cacheWrite` 累加，Claude 多轮工具调用不再把缓存创建量静默丢掉并按普通输入 1× 少算；测试样本同步带缓存写，锁定四档 Usage 聚合。② 端点池价格明确为 **model 级 SSOT**：模型名大小写归一，同名多端点只有输入/输出价完整且三档一致才校准；冲突或半配置记一次 error 并确定性回退（成本 0、用户额度裸 token），不再由无序查询最后一行随机覆盖；`billableTokenEquivalents` 本身也对 `out=0` 做裸 token 兜底，避免输出被免费送掉。③ 用户可见真实生成不再固定只预留 2k：新增 `generationQuotaReserveTokens()`，按 128k 最大输入、8k 最大输出、最高已校准模型输出权重及缓存写 1.25×计算动态悲观占额；mock/测试仍为 2k，自定义 OpenAI 智能体强制动态预留。预留上界超过余额时只占满余额到 0，让其它并发被锁内拦下，预留动作本身不再制造负余额；余额≤0 的复盘/速诊保底也只预留基础 2k，完成后再按真实加权用量追扣。④ 底座使用 `{知识库}`/`{引用资料}` 而本轮为空时，dynamic 段显式注入“无相关知识/无引用资料”，稳定指针不再指向不存在的章节。新增模型费率 SSOT、动态预留、空资料、缓存写聚合回归；无 API/数据库契约变更。影响面：server 模型计费、Token 并发门禁、提示词组装、测试与工程文档。

- **2026-07-28** · **算力扣减改为按后台单价加权，修掉长输出用户被系统性少扣**：原实现 `creditCost = ceil((输入 + 输出) × ratio)` 把输入输出等价合并，而输出比输入贵约 5 倍（¥180 vs ¥36 / 1M）。**先用生产近 30 天真实数据量了影响再动手**：`chat`（占 93% token）只 **+2.9%**——因为缓存读的 0.1× 折扣大幅抵消了输出溢价；`deliverable` **+31.8%**；单用户最差 **+46.3%**（其余 +30% / +19% / +17% / +14%）；`aux` 虽 +54.8% 但无 `userId`、不扣用户额度，与计价无关。**改法**：新增 `billableTokenEquivalents(usage, rate)`，把一次调用折成「**输入 token 等价量**」——以 `rate.in` 为基准，各档权重自然是 未缓存输入 1 / 输出 `out/in`（约 5）/ 缓存读 `cachedIn/in`（约 0.1）/ 缓存写 约 1.25。选 `rate.in` 做基准的好处是**量级几乎不变**（输入占 token 约 97%），老用户余额观感基本不动，只有长输出场景才被正确加价；且权重自动跟着后台单价走，换供应商价目表无需改代码。**关键约束：扣减与记账必须同源。** 加权只能在 gateway 的 `maybeRecord` 里做——只有它同时握有**实际生效的 model**（端点池会换 model，路由拿不到）和后台单价；算好后回填到 `usage.billableTokens`，路由侧统一经 `billableOf(usage)` 读取而**不重新计算**，保证「实扣额度」与「`token_usage.creditCost`」永远是同一个数。改了 9 处 `settle()` 调用点（`sessions.ts` 8 处 + `battle.ts` 1 处，均为传真实 usage 的路径；`knowledge`/`brandKit`/`quickscan`/`graph` 传的是结构化操作的固定估算 token，无输出/缓存分档可加权，保持原样）。另修一个会让改动**静默失效**的类型陷阱：两处 SSE 路径写 `let usage = { inputTokens: 0, outputTokens: 0 }`，TS 由初值推断出窄类型，`done` 事件整体替换后运行时虽有 `billableTokens`、类型上却已消失 → 额度会悄悄退回旧口径；已显式标注为 `Usage`。**兜底与回滚**：`rate.in <= 0`（未配单价）或单价解析失败（DB 抖动）→ 回落裸 token 求和，与旧口径逐位一致，绝不因记账问题拖垮产出；`CREDIT_WEIGHTED=false` 可**不改代码即时回滚**整个计价变更。新增 `test/billableTokens.test.ts` **14 例**：各档权重、权重随单价变动、生产 chat 形态的变化幅度、未配单价不除零、开关关闭后与旧口径逐位相同、读+写超总输入不产生负数、`billableOf` 对 NaN/负数回落而 0 是合法值。验证：`tsc` 0 错、定向单测 **135/135** 全绿、`npm run build` 通过。⚠️ **这是用户可见的计价变更，部署即生效**：`deliverable` 用量大的少数用户（最差 +46%）会感到余额消耗变快，是否给一次性补偿或宽限需产品侧定；`CREDIT_WEIGHTED=false` 是即时退路。影响面：`data/modelPrices.ts`、`llm/schema.ts` 的 `Usage`、`llm/gateway.ts`、`services/usage.ts`、`routes/{sessions,battle}.ts`、新增测试；无 API 契约变更、无数据库变更。

- **2026-07-28** · **修掉三个 agent「stable 段其实不稳定」导致提示词缓存永不命中**：提示词缓存是前缀匹配——`cache_control` 断点之前的字节变一个，整段前缀就失效；而 `buildSystemParts` 的 stable 段恰在断点之前，`fillPlaceholders(base, ctx)` 却会把 `contextValues` 里**逐轮变化**的占位符一并填进去。登生产核对：`strat`/`growth` 的底座含 `{长期记忆}`（随对话累积）、`intel` 含 `{知识库}` + `{引用资料}`（每轮 RAG 召回不同），**这三个 agent 的缓存命中率恒为 0**；主力 `general`（占大头流量）不含，故此前 10.6% 的整体命中率主要由它贡献。**改法**：新增 `VOLATILE_PLACEHOLDERS = ['{用户消息}','{知识库}','{引用资料}','{长期记忆}']`，出现在 base 时在 stable 段**降级为稳定指针**（如「（见下方「参考资料」中的知识库召回）」——只删不留指针会让模型以为该项缺失），真正内容一律走 dynamic 段（断点之后）。**内容不能丢是硬约束**：`{知识库}`/`{引用资料}` 在 dynamic 段本就有对应块（属重复注入，剥掉即可），但 **`{长期记忆}` 是记忆进入提示词的唯一通道**（无独立 dynamic 块），故剥离后在参考资料段补回 `【长期记忆】`，且**只对原本用了该占位符的 agent 注入**——给其他 7 个 agent 凭空加一段会改掉它们既有的提示词行为。另加一次性 `console.warn`（按 agentKey+占位符组合去重，不按请求刷屏）提示运营把这些占位符从后台底座移除，避免以后再犯。新增 `test/promptStable.test.ts` **12 例**：四个占位符各自的跨轮字节一致性、多占位符同时出现（intel 真实形态）、稳定占位符仍被正常填充、stable 段不残留占位符原文、记忆不丢、未用该占位符的 agent 不被加段、`general` 形态不受影响。验证：`tsc` 0 错、定向单测 **121/121** 全绿、`npm run build` 通过。⚠️ 注意这只修了**我方**让前缀失效的部分；供应商侧的后端扇出（同一段提示词被分发到不同上游后端、各自独立缓存）仍是命中率的主要制约，需向七牛确认固定后端。影响面：`server/src/llm/schema.ts`、新增 `test/promptStable.test.ts`；无 API 契约变更、无数据库变更、不改后台提示词内容。

- **2026-07-28** · **全仓排查「缺失被当成 0」这一类缺陷，修掉两处生产请求路径上的高危项**：承接同日缓存写计价那条里的观察——短期内连续三次遇到同一根因（`deploy-preprod.sh` 管道取错退出码、备份脚本让坏备份触发轮转、缓存写并档丢失），共同点是**把语义不同的量合并、或把缺失当成 0，再按其中一个规则处理**。按四类模式全仓扫了一遍：

  ① **shell 管道退出码**——9 个脚本全部已有 `pipefail`，并逐个复核了 `bash -c` / `bash -s` 的**内层子 shell**（`pipefail` 不继承，这正是 `deploy-preprod.sh` 当初有 pipefail 仍静默失败的原因）；`copy_ai_table` 的管道已用 `if ! …; then` 显式判成败。**这一类干净。**

  ② **`Number(process.env.X ?? 默认值)`**——`??` 只挡 `undefined` 挡不住空串，而 `.env` / docker-compose 里「设了但留空」极常见，`Number('')` 是 **0** 不是 NaN，默认值形同虚设。`llmGate.ts` 早前已为此写了安全的 `num()` 但**没被复用**。两处在**生产请求路径**且失败方向相反：`MAX_IN_FLIGHT=""` → 0 → 被 `if (maxInFlight > 0)` 判掉，**过载闸静默关闭、保护消失**；`RATE_LIMIT_MAX=""` → `max: 0` → **每个请求都 429，等于全站宕机**。现把安全解析提升为 `env.ts` 的 `envNum()`（未设置/空串/非有限数/负数 → 默认值；显式写 `0` 才真的是 0），替换 `app.ts` 两处 + `env.ts` 内 8 处（`PORT`、`OPENAI_TIMEOUT_MS`、`SKILL_TOOL_TIMEOUT_MS`、`SMS_*` 四项、`AEP_CDN_OSS_TIMEOUT_MS`——其中 `SMS_MAX_ATTEMPTS=""` 会让验证码一次都验不过，`PORT=""` 会让服务起在随机端口）。

  ③ **provider 未回传 usage 被当成 0 消耗**——`openai.ts` / `dify.ts` 的 `usageOf` 用 `?? 0` 归一，网关不回传 `usage` 时得到 `{0,0,0}`，随后 `recordTokenUsage` 的 `if (totalTokens <= 0) return` 把整条记录丢掉：**真实付费调用花掉真金白银，却在 `token_usage` 里查不到任何行、也不报警**。原注释的理由（mock / Dify 无 usage）只覆盖良性情况，没区分真实供应商漏报。现保持不写垃圾行，但新增 `/metrics` 计数器 `junshi_usage_unreported_total{provider,model}`（mock 不计），且**无漏账时导出 0 而非省略整条指标**——否则告警无法区分「没漏」和「没采到」。生产当前走 claude（会回传 usage），故该缺陷**休眠**，切到任何 OpenAI 兼容端点即刻生效。

  ④ **多档合并计价**——除已修的缓存写，另发现 `gateway.ts:164` 的 `creditCost = ceil((input + output) × ratio)` 把输入输出等价合并，而两者单价差 **5 倍**（¥36 vs ¥180/1M）。按实测：`chat` 的输出占 token 2.8% 却占成本约 13%、`deliverable` 占 token 10% 却占成本约 36%，即输出被系统性低配约 3.6 倍。**此项未改**——算力作为对用户简化的计量单位是产品决策而非缺陷，留待产品侧定。

  新增 `test/silentZero.test.ts` **9 例**锁定 `envNum` 的六种输入与漏账计数的导出形态。验证：`tsc` 0 错、定向单测 **109/109** 全绿、`npm run build` 通过。影响面：`server/src/env.ts`（新增 `envNum` + 8 处替换）、`server/src/app.ts`（2 处高危）、`services/{usage,metrics}.ts`、新增 `test/silentZero.test.ts`；无 API 契约变更、无数据库变更。

- **2026-07-28** · **修掉缓存写少算 25% 的计价缺陷：输入 token 从两档拆为三档**：承接同日那条更正里点出的唯一真缺陷。`ModelRate` 原本只有 `in/out/cachedIn`，**没有缓存写这一档**；而 `providers/claude.ts` 的 `usageOf()` 把 `cache_creation_input_tokens` 并进 `inputTokens` 且不单独记，于是 `estimateCostMicros()` 把缓存写的 token 按 **1.0× 基础价**计——Anthropic 官方是 **1.25×**（5 分钟 TTL；1 小时 TTL 为 2×），**每次缓存写少算 25%**，且该用量不落库、事后无法量化差多少。**改法**：输入 token 明确拆三档、各按各自单价累加 —— 命中缓存 `cachedIn`（约 0.1×）、写入缓存 `cacheWrite`（缺省 `in × CACHE_WRITE_MULTIPLIER`，常量取官方 5m TTL 的 **1.25**，运营可显式填 `rate.cacheWrite` 以支持 1h TTL 的 2×）、其余未缓存 `in`（1×）；`Usage` 新增 `cacheWrite` 字段并由 `usageOf()` 独立上报（`inputTokens` 语义明确为**三档之和**）；`TokenUsage` 与 `LlmTrace` 各新增 `cacheWrite Int @default(0)`（**纯加法列**）并由 `recordTokenUsage()` / `recordLlmTrace()` 写入，此后缓存写用量可直接按 SQL 量化。**向后兼容是硬要求且已锁定**：provider 不报 `cacheWrite` 时（openai / dify / mock 及全部历史记录）第二档为 0，折算结果与旧的两档拆法**逐位相同**——新增 `test/modelPrices.test.ts` **12 例**覆盖三档混合、全命中、全写入、显式覆盖 1h TTL 单价、`cachedIn` 未配时回退 `in`、未配单价仍计 0、以及读+写之和超过总输入时未缓存档不算成负数（逐档 clamp）。⚠️ `CACHE_WRITE_MULTIPLIER = 1.25` 的前提是**上游透传缓存计价**；若七牛按统一单价结算，该常量应改为 1，否则会高估成本——这与「缓存能省 51%」是同一个待向供应商确认的前提。历史缓存写用量因从未记录，**无法回溯补算**，只能从本次上线起累积。验证：`prisma generate` + `tsc` 0 错，定向单测 **100/100** 全绿。影响面：`server/src/data/modelPrices.ts`、`llm/schema.ts` 的 `Usage`、`providers/claude.ts` 的 `usageOf`、`services/{usage,trace}.ts` 落库、`prisma/schema.prisma` 两张表各加一列（纯加法，`db push` 安全）、新增 `test/modelPrices.test.ts`；不改 API 契约，不动 admin 前端。

- **2026-07-28** · **按官方价刷入生产单价并核准成本口径；更正「低估 5.2 倍 / modelPrices.ts 需校准」两处错误结论**：着手校准时先发现 **`data/modelPrices.ts` 里本来就没有价表**——它只有 `estimateCostMicros()` 折算函数（元/1M → 微元整数），单价来自数据库 `AiModel.priceInput/priceOutput/priceCachedInput`，由运营在后台填、经 `resolveModelRate()`（最长前缀匹配 + 短缓存 `rateCache`）解析。**其次发现历史缺口的成因不是缺陷**：生产两个 claude 端点其实已配 `35/150/20`（元/1M），用这组价重算近 30 天得 ¥754.89，而按官方价重算 ¥759.81 —— **两者只差 0.7%，单价基本是准的**；但系统 `costMicros` 只记了 ¥78.56。按周拆开即见时间模式：06-29 / 07-13 / 07-20 三周准确度均约 **3%**，07-27 那周跳到 **78%**，且 `costMicros=0` 的行数为 **0**（排除「查不到单价 → 计 0」）——即**单价约在 07-27 才被配上**，此后记账就基本正确。故真实历史缺口约 **9.5 倍**（¥78.56 vs ¥745.57）而非 5.2 倍，且属历史数据陈旧而非在线缺陷。**本次动作**：按 Anthropic Opus 4.6 官方列表价（input \$5 / output \$25 / 缓存读 0.1×＝\$0.5，每 1M）× 汇率 7.2 刷库，两行 claude 端点 `priceInput` 35→**36**、`priceOutput` 150→**180**、`priceCachedInput` 20→**3.6**（原值中 input 已准、output 低 17%、缓存读高 5.6 倍——¥20 既不合官方价也不合任何一致加价率）；改前值已在事务中留档可回滚，`rateCache` 短缓存自动过期无需重启。**核准后的权威口径（近 30 天）**：合计 **¥745.57 ＝ \$103.55**；`chat` 623 次、均输入 28,417 / 输出 829 token、缓存命中率 10.6%、**\$0.1493/次**；`deliverable` 60 次 \$0.1488/次；`aux` 500 次仅 **\$0.0032/次、合计 \$1.60（占总成本 1.5%）**——再次印证 2026-07-27 那条「拆辅助抽取省 token」被高估的自我更正。缓存全命中理论下限 **\$0.0349/次**，扣除不可缓存动态段后现实目标约 \$0.073，**约省 51%**（与此前 49% 估算吻合）。**仍存一个真缺陷（未修）**：`ModelRate` 只有 `in/out/cachedIn`、**无缓存写字段**，而 `providers/claude.ts` 的 `usageOf()` 把 `cache_creation_input_tokens` 并入 `inputTokens`，导致缓存写按 1.0× 基础价计而非官方 1.25×（1h TTL 2×），且 `cacheCreate` 不落库、事后无法量化；修法为 `ModelRate` 加 `cacheWrite`、`Usage` 加 `cacheCreate` 并持久化。口径说明：我们实际付款对象是七牛而非 Anthropic，本次刷的是**官方列表价**（权威参照与成本下限），拿到七牛价目表后应替换并反推加价率。影响面：生产 `ai_model` 两行单价（数据变更，可回滚）、`AGENTS.md` §13、飞书压测报告成本章节；**无代码改动**。

- **2026-07-28** · **更正「生产零备份」并修掉备份脚本一个会自我清空历史的缺陷**：准备给生产加备份时发现**已经有了**——systemd `junshi-pgdump.timer` 自 2026-07-23 起每日 03:30 跑 `pg_dump`，落 `/var/backups/junshi/*.sql.gz`，保留 14 天，约 12MB/份（库 49MB），抽验 6 份全部 `gunzip -t` 通过、63 张 `CREATE TABLE` + 63 个 `COPY` 段齐全、体积单调增长。故 `AGENTS.md` 与压测报告里「当前零备份」的描述**已过时**，一并更正。**但该 unit 未纳入版本管理（手搓在服务器上，机器重建即丢），且有一个与 `deploy-preprod.sh` 同类的缺陷**：`ExecStart` 是一行流 `pg_dump junshi | gzip > f.sql.gz && find ... -mtime +14 -delete`——管道退出码取自 `gzip` 而非 `pg_dump`，无 `pipefail`，故 pg_dump 失败（库不可达/权限/磁盘满/OOM 被杀）时 gzip 仍成功写出残缺或空的 gz、整条命令返回 0、systemd 判定成功，**紧接着 `&&` 后的轮转照常按 14 天龄删除旧备份**；连坏两周即把历史清空，全程无任何报错。本地实证对比：原一行流在 pg_dump 失败时**退出码 0 且产出 20 字节空 gz（能过 `gunzip -t`）**，新脚本退出码 1 且不产出任何文件。现纳入 `deploy/junshi-pgdump.{sh,service,timer}` + `deploy/README-backup.md`，改为 `set -Eeuo pipefail`、先写 `.partial`、经**三项校验**（gzip 完整性 / 体积下限 / `CREATE TABLE` 计数 ≥ 10）全过才原子 `mv` 落地、**轮转移到校验之后**、并清理历史残留 `.partial`；service 加 `IOSchedulingClass=idle` + `Nice=10` 避免与线上请求抢 IO，timer 加 `RandomizedDelaySec=300`。首次部署踩到一个自伤：内容校验原写 `zcat | grep -q`，而 `grep -q` 命中即关管道使 `zcat` 收 SIGPIPE 退 141，被 `pipefail` 判为整体失败 → 明明有表却误报「缺少 CREATE TABLE」（journal 里是 `gzip: stdout: Broken pipe`），改用 `grep -c` 读完全部输入并补 `|| true`。该次失败**未产出文件、未触发轮转、6 份旧备份完好**，正是「校验后才轮转」的设计意图。已在生产安装并手动跑通一次（新增 `junshi-2026-07-28-1646.sql.gz`，12MB，63 表校验通过），旧 unit 存为 `.bak-20260728` 可回滚，timer 仍武装（次跑 2026-07-29 03:32）。**仍缺三样已写入文档**：无异地副本（备份与库同盘，实例损毁即全失，最大缺口）、无 PITR（最坏丢 24h）、从未做过恢复演练。影响面：新增 `deploy/junshi-pgdump.{sh,service,timer}`、`deploy/README-backup.md`，更正 `AGENTS.md` §13 与飞书报告；生产 systemd 配置已更新，无应用代码或数据库变更。

- **2026-07-28** · **定调提示词真相源：后台是唯一事实来源，`prompts/*.md` 降级为种子文件**：此前 `prompts/README.md` 第 21 行与 `agents.ts` 顶部注释**同时**写着「线上库 `agent.systemPrompt` 仍是运行时事实来源」和「此后提示词变更走 git 版本管理（改文件 → 同步线上）」——两句互相矛盾，一个说以库为准、一个说以文件为准。这正是 `admin:sync-content` 会静默用旧文件覆盖线上调教的根源：脚本按后半句实现，而现实按前半句运行。**现统一为前者**：数据库 `agent.systemPrompt` → `agent_version` 已发布快照是唯一运行时事实来源，`server/prompts/*.md` 仅用于新环境初始化（seed / sync 的 create 分支），**不做定期回灌对齐**。实测支持该选择——9 个专业 agent 与仓库逐字节一致、从未被改过，只有 `general` 被持续微调（多 24 行，相似度 98.1%），说明真实工作流本就是「后台微调 general、其余不动」。相应地 `sync-content` 默认跳过 `systemPrompt`/`greet` 是**有意设计而非遗漏**，README 中已如此标注。另修 README 两处失效内容：① 取回命令查的是 `key='strat'`，但 V6.0 已于 2026-07-03 迁到 `general`（`strat` 回归专业模板），该命令实际取不到主提示词，改为指向新增的 `--dump-prompts`；② 长度记录仍是 2026-07-02 的 41,711 字节 / 16,168 字符，已更新为实测值并补上字节/字符对照表与 SQL_ASCII 陷阱说明。新增两条硬约束：**md 全文即提示词，不得在文件内写任何说明文字或注释**（`loadPromptFile` 只做 `trim()`，`<!-- -->` 对模型同样是正文）；量长度必须区分字节与字符。影响面：`server/prompts/README.md`、`server/src/data/agents.ts` 顶部注释、`AGENTS.md` §13；无逻辑改动，`tsc` 与 `syncAdminContent` 10 例回归通过。

- **2026-07-28** · **更正：「提示词漂移 2.85 倍」是单位错误，实际仅 9–13%，且只有 `general` 一个 agent 漂了**：2026-07-27 那条生产探查结论里，`general` 的 49,094 取自 `SELECT length("systemPrompt") FROM agent`，而生产库 `server_encoding = SQL_ASCII`——**该编码下 PG 的 `length()` 返回字节数、恒等于 `octet_length()`**，中英混排约 2.5 字节/字符。拿它与仓库文件的**字符数** 17,230 相比，等于字节比字符，于是把 9% 的差算成了 2.85 倍。**同口径复核**：`general` 生产 49,094 字节 / 19,486 UTF-8 字符，仓库 `prompts/strat.v6.md` 44,959 字节 / 17,232 字符 → 实际 **+9.2%（字节）/ +13.1%（字符）**；把线上提示词逐个 dump 下来与 `src/data/agents.ts` 按字符比对，**其余 9 个 agent（strat/growth/intel/fund/model/org/brand/ops/promo）全部 0.0% 差异、逐字节一致**——此前「生产 1,650–1,764 vs 本地 620–670」同样是字节比字符造出的假象。仍然成立的是版本内自比（同为字节口径）：v1 41,710 → v2 45,342 → v3 44,957 → v4 49,094，三周 +18%。**结论修正后风险量级下调但性质不变**：跑同步仍会把 `general` 回退约 2,250 字符的调教且无 diff 无确认，护栏依然必要；但「推平三周三个版本的调教」这个描述过重，实际只影响一个 agent 的一次增量。同步更正 `AGENTS.md` §13 与飞书压测报告 §8.1。**通用教训：SQL_ASCII 库上做任何长度统计都必须显式区分 `length()` 与字符数**，跨系统比长度前先对齐单位。影响面：仅文档结论；无代码改动。

- **2026-07-28** · **给 `admin:sync-content` 加提示词覆盖护栏——拆掉一颗会推平三周调教的雷**：`scripts/syncAdminContent.ts` 的 upsert **update 分支原本无条件写 `systemPrompt: a.systemPrompt`**，无 diff、无确认。而生产提示词早已漂离仓库：`general` 线上 **49,094 字符**、仓库 `prompts/strat.v6.md` 仅 **17,230**（2.85 倍，v1 41,710 → v4 49,094，三周 +18%），其余 agent 线上 1,650–1,764、本地 620–670。运行时读 `AgentVersion` 已发布快照所以同步不立刻生效，但草稿被换成旧版后，**之后任何一次「发布」就把三个版本的调教推平且不可恢复**——这是一条随时可能被误触（人、脚本或未来的 agent）的不可逆数据风险。**改法沿用本脚本已有的约定**（`syncSurvey`/`syncSkus` 早就写了「不动 enabled，保留运营启停」，`systemPrompt` 恰恰是最该受此保护却漏掉的字段）：新增 `OPERATOR_OWNED = ['systemPrompt','greet']`，create 时写初值（新 agent 需要）、**update 默认跳过**；`--force-prompts` 才允许覆盖，且仓库版本比线上短超过 20%（`SHRINK_REFUSE_RATIO`）时**直接拒绝并以退出码 1 结束**——「短很多」正是「仓库是旧快照」的特征，需再加 `--allow-shrink` 才执行。另加 `--dry-run` 预演（全程不写库）与 `--dump-prompts <目录>`（把线上现行 systemPrompt/greet 导出成文件 + index.json，供回灌仓库时人工比对，只读）。所有提示词字段的处置逐条打印，因为这是本脚本最危险的部分、必须可见。决策逻辑抽成纯函数 `decidePromptWrite()` 并由 `test/syncAdminContent.test.ts` **10 例**锁定（默认跳过、库空写初值、仓库空不清空、内容一致不写、force 遇缩水仍拒绝、force+allow-shrink 才写、小幅修订放行、greet 同等受保护等）；`main()` 改为仅直接执行时运行，import 进测试不触发副作用。**尚未完成的另一半：把线上 v4 回灌进仓库文件对齐**，在此之前仓库那份旧稿不是提示词真相源。影响面：`server/scripts/syncAdminContent.ts`、新增 `server/test/syncAdminContent.test.ts`、`AGENTS.md` §13；无数据库结构变更、无 API 契约变更、无运行时行为变更（该脚本不参与请求路径）。

- **2026-07-28** · **补齐 LLM 闸门实际压测与确定性 429 冷却验证**：此前真实 OpenAI 兼容最小探针以 401/零 token 按护栏停止，未猜测或复用生产凭据；新增 `loadtest/k6-llm-queue.js` 以隔离 mock `/generate-sync` 覆盖 8/12/20/40 并发，实测 40 个同时到达请求全成功、最大排队 28、最长等待 9.64s，未越过 15s 队列超时。`mock` provider 在显式 `AI_MOCK_LATENCY_MS>0` 时走真实 `llmGate`，新增 `AI_MOCK_429_FIRST_N` 只用于隔离环境确定性注入前 N 次 429；实际验证首个 429 触发冷却、下一请求等待后恢复。`monitor.sh` 增加 LLM 闸门 CSV，Compose 透传该测试开关，README 固化本机网络/0600 token 与 S5 运行方式。补测后已清理隔离 Compose/卷并恢复测试机原服务。影响面：`server/src/llm/providers/mock.ts`、`loadtest/{docker-compose.yml,k6-llm-queue.js,monitor.sh,README.md}`、压测报告与工程说明；无 API 契约或数据库变更，真实供应商并发仍需独立限额 key 复测。

- **2026-07-27** · **复测前置一次性补齐：源码 NUL 字节、preprod 静默失败、`/metrics`、mock 过闸、压测栈同构**：为下一轮压测把「确定的修复 + 可观测性」清掉，六件事。① **四个源文件含字面 NUL 字节**（`llm/gateway.ts` 缓存键分隔符、`services/embedding.ts` 两处嵌入缓存键、`services/llmPool.ts` 的 HRW 哈希键、`services/docParse.ts` 一句讲 NUL 的注释里真嵌了个 NUL）。运行时完全正常，但 `file(1)` 因此把它们判成 `data`，grep/ripgrep/ugrep 一律按二进制**静默整文件跳过**——也就是说 LLM 网关和刚建的端点池对所有基于 grep 的检索（代码搜索、批量重构、安全扫描）是隐形的，且没有任何报错提示你漏了。全部改为转义序列（运行时值完全等价），并新增 `test/sourceHygiene.test.ts` 扫描六棵源码树防复发（这条测试当场就抓出了后三个文件）。② **`scripts/deploy-preprod.sh` 的 AI 配置复制不再静默谎报**：旧实现 `pg_dump --column-inserts | psql >/dev/null 2>&1` 叠了三个问题——管道退出码取 psql、psql 不带 `ON_ERROR_STOP` 时每条语句报错也退 0、stderr 被丢掉，于是生产库比 preprod 多一列时每行 INSERT 全失败却照样打印「已从生产复制」，preprod 静默回退 mock。改为只复制**两库共有列**（Prisma 的 camelCase 列名逐个加双引号，否则 PG 折成小写直接 `column does not exist`）、显式判管道成败而不依赖调用处 `set -e`、复制后校验「ai_setting 恰好 1 行 + 至少一个带 key 的 ai_model」，不通过即中止（此时新代码尚未构建重启，旧服务照常在跑）。新增 `scripts/test/deploy-preprod-aicopy.test.sh`：造出真实列漂移场景，先证明旧实现「报成功但复制 0 行」，再验新实现正确复制、预发新增列由默认值补齐、真失败时非零退出（**7/7**，且它抓出了新实现最初的两个 bug）。③ **新增 `GET /api/metrics`**（Prometheus 文本，32 个业务指标 + 启用 Prisma `metrics` 预览特性带来的 18 个 `prisma_*`，含 `pool_connections_busy/idle/open`、`client_queries_wait`）：在途请求（全量 + 过载闸两套口径）、事件循环延迟分位数、RSS、LLM 各车道并发/队列深度/排队等待/429/冷却、端点池模式与逐端点冷却态。鉴权**必须配 `METRICS_TOKEN`**，未配则整个端点 404——不能退化成内网 IP 白名单：本部署是 Nginx 反代且按 P0-0 开了 `trustProxy`，`req.ip` 取自可伪造的 `X-Forwarded-For`，真实 TCP 对端又恒为 Nginx 的 `127.0.0.1`，公网流量与本机 curl 在 IP 层无法区分。指标输出经测试断言不含 apiKey/baseUrl。④ **mock provider 支持模拟真实上游**（`AI_MOCK_LATENCY_MS` / `_JITTER_MS` / `AI_MOCK_429_RATE`，默认全 0 行为逐字节不变）。关键点是压测方案 §3.2 只写了「给 mock 加延迟」，但**mock 在 gateway 里是被直接调用的、根本不过 `llmGate` 并发闸**（只有真 provider 才过），所以只注入延迟队列深度照样恒为 0，S5「LLM 闸门与队列」等于什么都没测——而闸门和端点池正是本轮新建的核心。现在开启后 mock 会占一个真实槽位，并发上限/排队/排队超时降级/429 整窗冷却全部可复现且零 Token 成本。只套在「mock 就是配置的 provider」的 5 个分支，真 provider 失败后的 6 个降级兜底一律不套（故障路径本该尽快返回）。⑤ 新增 `SCHEDULER_ENABLED`（默认 true 行为不变）：压测栈切到 `production` 后定时任务会真跑，周期性全量扫库并尝试推送，给容量测量掺进无关背景负载；这个开关也是 AGENTS §13「选主没做完不许加第二个进程」在拆出 cron worker 前的过渡形态。⑥ **压测栈按 V2 §0 逐项同构**：`NODE_ENV` 切 `production`（此前 `test` 会让 `isAiTestMode()` 为真、**限流插件根本不注册**，「入口层只有约 5 RPS」这类缺陷结构上不可能被发现）、接隔离 Redis（此前 `REDIS_URL=""`，限流退化为单实例内存计数）、真实 HS256 JWT（新增 `loadtest/prepare.sh` 生成 0600 的压测专用密钥 + `server/scripts/mintLoadtestTokens.ts` **直接 import 服务端 `signUserToken` 并自检验签回原 userId**，不另写一份签名实现以免口径漂移变成运行期全站 401）、CPU 配额从主 compose 移到 `docker-compose.limits.yml`（默认不设，因为上一轮观测到的 CPU 229% 是 cgroup 配额跑满，却被读成「Node 单进程到顶」）、15 个 `LT_*` 参数化开关、API 4000 端口只绑 `127.0.0.1:14000` 供 monitor 直连抓指标（走 nginx 会把观测流量算进被测容量）、k6 改用真实 JWT 并按 VU 带稳定的合成 `X-Forwarded-For`（限流按用户/IP 分桶，匿名请求全挤一个 IP 会把限流层测成「一撞就 429」）。`loadtest/.env` 与 `tokens.json` 已 gitignore。验证：server `tsc` 0 错、定向测试 **79/79**、admin **15/15**、app **19/19**、shell 回归 **7/7**、两个 compose 文件 YAML 与变量解析核对通过。影响面：`server/src/{llm/gateway.ts,llm/providers/mock.ts,services/{metrics,embedding,docParse,llmPool,scheduler}.ts,routes/metrics.ts,app.ts}`、`server/prisma/schema.prisma`（仅 generator 加 `previewFeatures=["metrics"]`，**无 DDL**）、`server/.env.example`、`scripts/deploy-preprod.sh`、`loadtest/*`、`.gitignore`、新增 4 个测试文件；无 API 契约破坏、无数据库迁移、小程序无需发版。

- **2026-07-27** · **Thinking 温度无损化、辅助抽取强制关闭思考，并收紧 OpenAI 兼容默认参数**：修复四条同源配置污染。① `AiSetting/AiModel`、端点池与后台表单不再在开启 Thinking 时把 temperature 永久覆写为 `1`，始终保存运营原值；只有 provider 组装实际 enabled/adaptive 请求时临时使用 `1`，关闭后可恢复。② 结构化成果与多轮工具请求强制关闭 Thinking 后使用保存的原温度，不再被主聊天的有效温度 `1` 污染。③ `rawText` 收口的记忆抽取/标题汇总/图谱等后台轻量任务无论是否配置 `AI_AUX_MODEL` 都强制 `allowThinking=false`，`max_tokens` 固定回 700；同时用输入摘要生成稳定亲和键，让匿名辅助任务在双端点间分流而不全部粘到同一端点。④ OpenAI `/chat/completions` 默认关闭时完全省略非标准 `thinking` 字段，只有运营显式启用 Claude 网关扩展后才发送；真正启用 OpenAI 兼容 Claude 前仍须直测。后台文案明确区分“配置温度”与“思考请求实际温度”。验证：server build 通过，Thinking/配置/端点池/辅助档定向测试 **58/58 全绿**。影响面：`server/src/{services/aiConfig.ts,services/llmPool.ts,llm/gateway.ts,llm/thinking.ts,llm/providers/{claude,openai}.ts}`、admin 模型表单、相关测试与工程文档；无数据库迁移、无 API 契约变化，小程序无需发版。

- **2026-07-27** · **生产双 Claude 端点实测修复 Thinking 关闭协议**：按生产冗余扩容验收先分别直测 `dj-claude-4.6-opus` 与 `claude-opus-4-6`；带 `dj-` 端点成功，不带 `dj-` 端点确定性返回 400 `thinking.disabled.budget_tokens: Extra inputs are not permitted`。七牛 Claude API 文档规定 `budget_tokens` 仅在 `type=enabled` 时必填，故将第三方 Anthropic 网关的关闭参数从 `{type:'disabled',budget_tokens:0}` 修正为 `{type:'disabled'}`；官方 Anthropic 直连仍按既有逻辑省略整个 thinking 字段，enabled/adaptive 行为不变。同步更新请求组装回归、AGENTS 协议约束；修复发布并让两个端点各自探活通过后，才允许开启生产端点池。影响面：`server/src/llm/thinking.ts`、Thinking/Claude baseUrl 测试、工程文档；不改数据库与前端契约。

- **2026-07-27** · **Claude/七牛端点池上线前加固，并合并 Thinking 配置链路**：在当前端点池分支合并 `origin/main` 的 Claude Thinking 与后台测试连接修复，保留 `thinkingMode=disabled|enabled|adaptive`、预算与 temperature=1 约束，并确保池内按每个端点自己的配置组装请求。补齐四个生产高优边界：① **禁止跨协议混池**——解析层只选与激活模型相同 `effectiveProvider` 的端点，后台在启用池、手动修改全局协议、新增/修改入池项、切换激活模型等入口均提前返回 `AI_POOL_PROVIDER_MISMATCH`；② 显式 `AI_AUX_*` 辅助档标记 `poolBypass`，抽取任务不再被主池改写模型/账号；③ 达到尝试上限的最后/唯一端点发生 429、5xx 或超时也写 Redis/本地共享冷却，避免其它请求继续撞同一坏节点；④ `llmGate` 只有完整成功才清连续 429 并推进恢复爬坡，失败释放不再错误重置退避。新增/扩展回归锁住协议过滤、辅助档隔离、端点 Thinking 配置继承、末节点冷却与 429 状态保持。验证：server `prisma generate` + `tsc` 通过；定向测试 **56/56 全绿**。按产品决定，当前未使用的 OpenAI 兼容流式转移与非流式跨端点独立 `AbortSignal` 延后并记录到 `AGENTS.md` §13。影响面：`server/src/services/{aiConfig,llmPool,llmGate}.ts`、`server/src/routes/admin.ts`、Claude/OpenAI provider 合并、admin 模型配置、相关测试与工程文档；数据库字段仍为纯加法，端点池默认 `single` 不改变未配置环境。

- **2026-07-27** · **修复 `admin` 测试基座停摆 + 前端单测进 CI**：承接同日端点池那条里「已单开任务」的 `admin` `npm test` 报 `Cannot find package 'tsx'`。**根因是本地 `node_modules` 半装**，不是清单漂移——`admin/package.json` 与 `admin/package-lock.json` 里 `tsx@^4.19.2` 都在（lock 有完整 `node_modules/tsx` 条目），只是本地 39 个包的 `node_modules` 里没装上；`cd admin && npm install` 补 3 个包即修复，`package-lock.json` 未变（`git diff` 空），另跑 `rm -rf node_modules && npm ci` 全新重建复核，两次 `npm test` 均 **12/12 全绿**（`src/ui.sandbox.test.ts` 覆盖 `sandboxSection` 9 种类型化 section）。`app` 侧同批复核 **11/11 全绿**，未受影响。**真正的问题是没人会发现它坏了**：`.github/workflows/` 此前只有 `server-integration.yml`，AGENTS.md §11 把 `cd admin && npm test` 列进构建校验基线却全靠人工执行，于是这套基座停摆了一段时间无人察觉。故新增 **`.github/workflows/frontend-unit.yml`**——`admin` / `app` 两个 matrix job 跑 `npm ci` + `npm test`（用 `npm ci` 而非 `npm install`，严格按 lockfile 重建，正是为了挡住这种半装状态）。落地时踩实两个坑并写进 §11：① **CI 固定 node 24，必须 >= 22**——`src/**/*.test.ts` 不是 shell 展开的（npm 用 `/bin/sh`，不支持 globstar，原样透传），而是 `node --test` 自己 glob，该能力 Node 22 才有，照抄 `server-integration.yml` 的 node 20 会直接找不到用例；② **`node --test` 匹配到 0 个文件时退出码仍是 0**（实测确认，只打印 `tests 0`），测试文件被挪走/改名也会一片绿，故 CI 那步额外断言 `pass` 计数 > 0，守卫已按 0 用例与正常用例双向验证，且对 spec / tap 两种 reporter 都成立。影响面：新增 `.github/workflows/frontend-unit.yml`、`AGENTS.md` §11；无源码改动、无依赖版本变化、无 API 契约破坏。

- **2026-07-27** · **端点池接入 claude 协议 + 运营后台配置面**：承接同日的端点池，补齐两块使其对现网真正生效。① **claude provider 全部 5 处调用点接入故障转移**——生产走的正是 claude 协议直连七牛，此前只有 openai 兼容路径覆盖到。非流式 4 处（`claudeDeliverable`/`claudeChat`/`claudeRaw`/`claudeStep`）改走 `withEndpoint`，请求体在闭包内按选中端点组装，转移时能按新端点原样重发；`claudeStep` 新增 `affinityKey` 参数，保证工具循环的多轮落在同一端点（否则每轮换端点、缓存与工具上下文都乱）。**流式路径**（`claudeChatStream`）按「只在未吐出任何 delta 前才允许转移」实现——已经 yield 过内容再换端点意味着重新生成，前面吐给用户的半句话会和新内容对不上；建流阶段和首个 delta 之前的 429/5xx 都能救回来，之后如实报错。② **`getClient` 从单槽缓存改为 Map**（上限 16）——接了端点池后相邻请求会在不同 `(apiKey, baseUrl)` 间交替，单槽缓存等于每次都重建 Anthropic client、丢掉底层连接池，这是接池后必然踩到的性能坑。③ **运营后台端点池配置面**（`admin/src/App.tsx` ModelView）：模型列表行新增「入池/在池中」按钮与池参数摘要；新增「端点池（多路分流 · 故障转移）」分区——启用开关、会话粘性开关（附「关掉会打散上游提示词缓存、成本上升」的说明）、每端点的权重/备份层/每实例并发上限输入，以及**实时冷却态展示**（哪个端点正被限流、几点恢复）。SSOT 新增 `AiRoutingStatus`；`admin/src/api.ts` 新增 `aiRouting` / `saveAiRouting`。验证：`server` `tsc --noEmit` 0 错 + `npm test` **754/754 全绿**；`admin` `tsc -b` 0 错 + `npm run lint:ui` 通过 + `npm run build` 成功；`app` `tsc --noEmit` 0 错。（`admin` 的 `npm test` 报 `Cannot find package 'tsx'`，把本次改动 stash 掉照样失败，属既有环境问题、与本次无关，已单开任务。）影响面：`server/src/llm/providers/claude.ts`、`shared/contracts.d.ts`、`server/src/llm/schema.ts`、`admin/src/{App.tsx,api.ts}`；无数据库变化、无 API 契约破坏。**仍未做**：openai 兼容协议的流式转移（`callChatStream`）。

- **2026-07-27** · **上游端点池：多路分流 + 故障转移（分布式安全）**：解决「后台只能配唯一生效端点、该端点一被限流全站 AI 停摆」。`AiSetting` 新增 `routingMode`（`single` 默认／`pool`）+ `stickyRouting`；`AiModel` 新增 `poolEnabled`/`weight`/`tier`/`maxConcurrency`（全部带默认值，纯加法，`db push` 安全）。新增 `services/llmPool.ts`：**加权 Rendezvous 哈希（HRW）+ 会话粘性**做路由，**不是轮询**——生产实测提示词缓存已只剩 12% 命中、系统提示词占单次输入约 95%，轮询会把同一会话打散到不同端点从而把缓存归零（上游缓存按账号隔离）。HRW 同时给到四个必需性质：无状态无需协调（各实例独立算出同样结果，多实例天然一致，不需要共享计数器或选主）、会话粘性、成员变化只重映射 1/N、支持权重。**分布式健康态**走 Redis（`llm:pool:cool:<id>`，TTL=冷却时长），确保一个实例撞 429 后所有实例都停发该端点——否则上游的滚动窗口惩罚会被其它实例持续续期；无 Redis 时退化进程内。`tier` 支持降级备份（0=同质对等，1+ 仅当低 tier 全冷却才启用；跨模型降级会改变回答质量，故默认全 0）。转移判定：429/5xx/超时转移并冷却，4xx／`AI_BUSY`／审核拦截／输出截断不转移。`llmGate` 车道键从固定枚举泛化为任意字符串，端点池下每端点一条独立车道（并发与冷却按端点隔离），并支持 `setLaneMaxConcurrency` 覆盖。**明确不做跨实例精确并发计数**——`maxConcurrency` 是每实例上限，理由见 `AGENTS.md` §8.3。新增 admin API `GET/PUT /admin/ai-routing`（切 pool 前校验池内确有可用端点，否则 409）；`ai-models` 的增改接受池字段。**默认零变化**：`routingMode` 默认 `single`，不配就是旧行为；`resolveCandidates` 在未启用池时原样返回传入 cfg（引用相等）。验证：`tsc --noEmit` 0 错；`npm test` **754/754 全绿**（新增 `test/llmPool.test.ts` 15 例，锁住分布式一致性、会话粘性、最小重映射、权重分布、tier 降级、转移边界）。影响面：`shared/contracts.d.ts`（SSOT 先行）、`server/prisma/schema.prisma`（纯加法）、新增 `services/llmPool.ts`、`services/{llmGate,aiConfig}.ts`、`llm/providers/openai.ts`（非流式路径接入转移 + 会话亲和键）、`llm/schema.ts`、`routes/admin.ts`。**未做**：运营后台前端表单（池开关/权重/tier 的 UI）、claude provider 的 5 处调用点接入转移（openai 兼容路径已覆盖，生产当前走 claude 协议直连七牛，需后续补）、流式路径转移。

- **2026-07-27** · **生产只读探查：提示词漂移 2.85 倍 + 缓存 88% 未命中 + 成本低估 5.2 倍（仅文档，无代码改动）**：登生产机 `8.136.36.175` 只读核对，推翻了此前基于仓库文件的三处判断。① **提示词漂移**：`general`（总军师）生产 `Agent.systemPrompt` 是 **49,094 字符**，仓库 `prompts/strat.v6.md` 只有 17,230，运行时用的已发布快照 `AgentVersion` v4 = 49,094（v1 41,710 → v2 45,342 → v3 44,957 → v4，三周 +18%）；其余 agent 生产 1,650–1,764 字符 vs 本地 620–670，同样漂移。**`npm run admin:sync-content` 的 update 分支会用文件覆盖 `systemPrompt`，无 diff 无确认**——运行时读已发布快照所以不会立刻生效，但草稿会被换成旧版，之后任一次「发布」即推平三个版本的调教，**跑同步前必须先把线上版本回灌对齐**。② **提示词缓存 88% 未命中**：30 天 580 次 chat 中 509 次 `cachedInput=0`，白付 13,740,038 输入 token。排除了 TTL（71.6% 相邻对话在 5 分钟内；只看窗口内的 415 次命中率仍仅 15.2%）与本仓库代码（`stable` 段无随时间变的值，`buildSystemParts` 稳定段在前）；指向 `api.qnaigc.com/bypass/anthropic` 中转在多上游账号间轮询而 Anthropic 缓存按账号隔离（两个模型标签命中率 9.4% / 17.5%，呈零星脉冲，符合 1/账号池规律）。③ **成本按 Anthropic 官方价重算**：Opus 4.6 input $5/1M、output $25/1M、缓存写 5m TTL $6.25/1M、缓存读 $0.5/1M —— 近 30 天实际 **≈$95.28**，而系统 `costMicros` 只记 18.36，**低估 5.2 倍**，`data/modelPrices.ts` 需校准，运营后台「算力消耗」与成本告警目前不可信。修好缓存约省 **$46/月 = 总账单 49%**（$0.164/次对话 → $0.084），但**前提是七牛透传缓存定价**，若按统一单价结算则只改善延迟不省钱。④ 同时修正此前两处估算错误：辅助抽取扇出实测只有 **0.69 次/条消息**（不是 2–3 次）、占输入 token 仅 **0.8%**，此前「拆走能翻 2–3 倍」的说法高估了一个数量级（该改动仍有效，但价值在隔离后台任务与 429 冷却，不在 token）；系统提示词占单次输入约 **95%**，账本块是零头。影响面：`docs/[OPUS5]LOADTEST_OPT_PLAN_2026-07-26.md` §2.5 全节重写为实测口径、`AGENTS.md` §13 新增四条；**无代码改动**，生产全程只读（`sudo -u postgres psql` 查询，未碰 `.env`、未改任何配置）。

- **2026-07-26** · **辅助抽取拆到小模型 + 并发闸双车道；修复闸门默认值失效**：承接压测瓶颈归属分析（LLM 比本机紧 6–20 倍，且是账号级配额、加 ECS 无效）。核对代码发现**一条用户消息实际触发 3–4 次模型调用**——主生成 + `extractInsights`（记忆学习，每轮）+ `extractProphecies`（预言抽取，有命盘用户每轮）+ 首条消息的 `summarizeSessionTitle`——它们原来全走同一个 `getAiConfig()`，同账号同模型，等于**上游 8 个并发槽位里有 2–3 个被后台任务占着**，而这些任务既不需要主模型质量也没人在等其延迟。① 新增**辅助档** `services/aiConfig.resolveAuxConfig()`：配 `AI_AUX_MODEL` 把抽取切到小模型（temperature 归零、超时收紧到 ≤20s）；再配 `AI_AUX_BASE_URL` / `AI_AUX_API_KEY` 指向独立账号时，还会切到独立并发车道。只换模型名不换账号则车道仍是 main——同账号配额本就共享，分两个计数器等于把限额悄悄放大一倍。**收口点是 `gateway.ts` 的 `rawText()`**（所有抽取都经它或 `rawJson` 落地，新增路径自动继承）；调用方显式指定 `model` 时（评测评委用独立模型避免自评）通过 `allowAux:false` 保护不被覆盖。② `services/llmGate.ts` 从单例状态改为 **main/aux 双车道**，各自独立的并发上限、队列、429 冷却与统计（aux 默认 4 并发 / 5s 排队超时，刻意低于主车道）；`llmGateStatsAll()` 供后续 `/metrics`。原设想的「单队列加优先级」由双车道更彻底地覆盖。③ **修复上一条提交里的真 bug**：`llmGate` 的 `num()` 用 `Number(process.env[k] ?? '')` 判默认值，而 `Number('')===0`（不是 NaN），导致**未设 `LLM_MAX_CONCURRENCY` 时并发上限被算成 1 而不是 8**、排队超时被算成 1s 而不是 15s，且零报错——由新增的车道测试暴露，已加回归用例锁定。**默认行为零变化**：`AI_AUX_MODEL` 留空时 `resolveAuxConfig` 原样返回主配置（引用相等），对话与成果生成永远走主配置，**提示词一个字节没改**。验证：`tsc --noEmit` 0 错；`npm test` **739/739 全绿**（新增 `test/aiAuxConfig.test.ts` 9 例 + `test/llmGate.test.ts` 增至 18 例）。影响面：`server/src/services/{aiConfig,llmGate}.ts`、`llm/gateway.ts`、`llm/providers/{claude,openai,dify}.ts`（传车道）、`server/.env.example`；无 API 契约与数据库变化，小程序无需发版。**未做**：提示词模块化省 input（机制 `llm/promptAssembly.ts` 已就绪但 `prompts/strat.v6.md` 无标记，17,232 字符底座每轮全发、约占单次输入 45%——产品侧要求对话效果不受影响，需先定切分方案 + 评测基线，见 §13）。

- **2026-07-27** · **修复测试环境不自足：开发机 `server/.env` 渗进测试进程，用例红绿取决于谁的机器**：`cd server && npm test` 在本机长期 722 例中挂 2 例（`wechatMessage`「订阅消息 accept 后累计一次额度」期望模板列表只有 `[['review','tpl-review']]`、实得多出 `report`/`payment` 两条真实模板 ID；`reminders`「三条提醒节奏（逐字文案）」的 `subscribeReady` 期望 `false` 实得 `true`），而 CI 全绿——不是业务缺陷，是**测试环境不自足**：`npm test` 用 `node --env-file=.env.test` 注入测试变量，dotenv 系「不覆盖已存在的 process.env」只保住了 `.env.test` **已声明**的键（`DATABASE_URL` 因此始终指向 `junshi_test`，从未误碰 dev 库），`.env` 里那些 `.env.test` **没声明**的键（`WECHAT_SUBSCRIBE_*_TEMPLATE_ID`、OSS、短信…共 26 个）照样被注入。排查中发现注入源有**两个**，只堵 dotenv 不够：① `src/env.ts` 的 `import 'dotenv/config'`；② **`@prisma/client` 自己也会读 `server/.env`**，且在「模块 import」与「每次 `new PrismaClient()`」两个时机各注入一遍（路径 `relativeEnvPaths.schemaEnvPath` 烤进生成产物、是绝对路径、与 cwd 无关；已 grep 确认 Prisma 5.22 runtime 没有任何 opt-out 开关）——所以第一版只改 `env.ts` 时两例仍然失败。修复按「通用、不 pin 变量名」的口径分三层：① `src/env.ts` 改为 `NODE_ENV=test` 时**整体跳过** dotenv，并导出 `dotenvLoaded` 供守卫核对；② 新增预载模块 `server/test/hermeticEnv.mjs`（`test` 脚本加 `--import ./test/hermeticEnv.mjs`，node 会把 execArgv 透给 test runner 派生的每个子进程，与既有 `--import tsx` 同理）：记下**进程启动那一刻**的键集合（= 真实 shell 环境 + `.env.test`，故本机 shell 里导出的同名变量不会被误伤），主动引一次 `@prisma/client` 让 import 期注入落地后立即抹除，并把 `scrub()` 挂到 globalThis；`src/db.ts` 在 `new PrismaClient()` 的**下一行**调该钩子（全仓唯一构造点；钩子只在测试预载时存在，生产进程是 no-op，实测抹除后 Prisma 查询正常、`DATABASE_URL` 因属启动键而保留）；③ 新增守卫用例 `server/test/envHermetic.test.ts`（2 例）：断言 `dotenvLoaded===false`，并读一遍 `server/.env` 的键、断言「本文件没声明、shell 也没导出」的键一个都没漏进 `process.env`——通用断言，往 `.env` 里加任何新键都罩得住。三层机制**逐层拆掉都验证过会失败**（去掉预载 → 守卫报「未被预载」；去掉 `db.ts` 钩子 → 守卫 + `wechatMessage` 双挂；恢复 `env.ts` 旧行为 → 守卫 + `reminders` 双挂）。顺带修正 `.env.test` 里「dotenv 不覆盖已存在变量所以安全」的过时注释（不覆盖 ≠ 隔离）。验证：`server` `npx tsc -p tsconfig.json --noEmit` 0 错；`npm test` **724/724 全绿**（722 既有 + 2 守卫），并在「有 `server/.env`」与「把 `.env` 移开模拟 CI」两种条件下**各跑一次、结果一致**——即本机与 CI 从此同真值。影响面：`server/src/{env,db}.ts`、`server/package.json`（test 脚本）、`server/.env.test`（注释）、新增 `server/test/{hermeticEnv.mjs,envHermetic.test.ts}`、`AGENTS.md` §11 与 `docs/TESTING.md`（新增「测试环境自足」小节，并把两处过时的用例数 215/57 更新为 724）；不改 API 契约、不改数据库结构、不影响生产运行时（生产/开发仍由 `env.ts` 的 dotenv 正常加载 `.env`）。

- **2026-07-26** · **压测后确定性优化项落地（入口层 5 RPS 天花板 / 上游并发闸 / 过载保护 / 连接池显式化）**：按 2026-07 隔离压测报告执行「证据等级 A/B 级」优化项（数据直接证明 + 读代码确证、不依赖复测的部分），产出 `docs/[OPUS5]LOADTEST_OPT_PLAN_2026-07-26.md`（优化计划 + 证据分级）与 `docs/[OPUS5]LOADTEST_PLAN_V2_2026-07-26.md`（复测方案）。① **修生产入口层约 5 RPS 的隐藏天花板**：`app.ts` 建 Fastify 实例时从未设 `trustProxy`，`req.ip` 取 socket 对端地址，而生产 Nginx 从 `127.0.0.1` 反代 → 所有用户折叠成同一个 IP，`@fastify/rate-limit` 默认按 `req.ip` 分桶，全站因此共用一个 300/min 的桶；新增 `trustProxyOption()`（默认 `'loopback'`，只信任本机反代的 XFF，避免进程直接暴露时客户端自报 IP 绕过限流；`TRUST_PROXY` 可覆盖为 CIDR/跳数/false），限流 `keyGenerator` 改为「已登录按用户 / 未登录按 IP」，阈值提到 600/min 可配，配了 `REDIS_URL` 时用 Redis store 跨实例共享。该缺陷压测**结构上测不到**——压测栈跑 `NODE_ENV=test`，`app.ts` 的 `if (!isAiTestMode())` 直接跳过了限流插件注册。② **新增上游模型全局并发闸** `services/llmGate.ts`（此前全仓 grep semaphore/concurrency/p-limit/queue **零命中**，所有调用点直接打上游）：默认 8 并发 / 12 突发，排队超 15s 降级 `AI_BUSY(503)`，队列有界；**429 走整窗冷却**（压测实测 20 并发触发 429 后紧接着的 12 并发复测 48/48 全挂，说明上游是滚动时间窗限额，故收到 429 即整窗停发、优先采信 `Retry-After`、否则指数退避，冷却后从低水位爬回），显式速率窗口默认关闭留待线上 429 率校准；挂在 `llm/providers/{claude,openai,dify}.ts` 的真实外呼处（gateway 有 17 个动态 import 调用点，挂 provider 层才不漏），流式手动持槽到整条流消费完，mock 不过闸故测试/演示零影响。③ **过载主动降级**（压测实测 450 RPS 交付 450、800 RPS 只交付约 366，过载时有效吞吐不升反降）：Nginx `limit_req` + 应用层在途非流式请求上限 `MAX_IN_FLIGHT`（默认 200，SSE 与探活不计入）。④ **生产 Nginx 模板回流压测调优**：此前 `deploy/nginx.conf.example` 既无 `worker_connections`、也无 upstream 块与 keepalive（每请求新建一条到 Node 的 TCP），比压测里那档失败 46% 的「默认 Nginx」还差；改为 A 主配置（8192 连接 + `limit_req_zone`）+ B 站点（`upstream junshi_api` + `keepalive 64` + `Connection ""`）两段式，`nginx -t` 已实测通过。⑤ **连接池显式化**：`connection_limit` 此前只在压测栈设过（报告写的「80/实例」是压测专有值），生产完全未设、走 Prisma 的「容器 CPU 数×2+1」推导，扩容时连接总量不可预算；`deploy/docker-compose.yml` 显式设 15 + `pool_timeout`，`index.ts` 加生产启动告警。⑥ 顺带：健康检查拆 `/health/live`（不碰 DB）与 `/health/ready`（含 DB），DB 探测结果加 1s 短缓存；SSE 补 `X-Accel-Buffering: no`（换 ALB/多层反代的前置条件）；Redis 客户端抽到 `services/redis.ts` 供缓存与限流共用。验证：`server` `tsc --noEmit` 0 错；`npm test` **720/722**（新增 `test/llmGate.test.ts` 12 例全绿，另 2 例失败为改动前既有的 `.env` 泄漏到测试环境所致，与本次无关，基线同样是这 2 例）；`trustProxy` 修复用独立脚本实测复现「旧行为两个客户端折叠成 127.0.0.1、修复后分别计数」。影响面：`server/src/{app,index}.ts`、`routes/{meta,sessions}.ts`、`llm/gateway.ts`、`llm/providers/{claude,openai,dify}.ts`、新增 `services/{llmGate,redis}.ts`、`services/cache.ts`（客户端外移）、`deploy/{nginx.conf.example,docker-compose.yml}`、`server/.env.example`；无 API 契约变化、无数据库 schema 变化、小程序无需重新发版。**未做**（等复测或需运维前置）：同机多进程（收益因压测容器 `cpus: 2.25` 配额而未被测量）、scheduler 选主、Puppeteer 出进程、`/metrics`、PG 迁 RDS——见 AGENTS.md §13。

- **2026-07-26** · **新增隔离服务器压测工具链**：新增 `loadtest/` 专用 Dockerfile/Compose/内网 Nginx/k6 只读场景、真实 LLM 最小消耗探针，以及 `server/prisma/loadtestSeed.ts` 确定性测试数据生成器；压测栈使用独立 PostgreSQL volume、仅回环监听，通过 Docker internal network 硬断 API 公网出口，并固定 mock AI、console SMS、禁用微信/支付/OSS/embedding/rerank，避免消耗型资源和生产数据；隔离 Nginx 显式提高连接上限与 upstream keepalive，避免默认 1024 连接上限污染 API 容量判断；LLM 探针固定一个字符输入和 `max_tokens=1`，逐档核算并受 Token 护栏约束。影响面：仅压测/运维工具与工程文档，不改变产品运行时。
- **2026-07-27** · **后台补齐 Claude Thinking 开关、预算与温度联动**：模型配置新增 `Thinking=关闭/手动预算/自适应`，同时兼容 Anthropic 原生与 OpenAI 兼容的 Claude 模型别名；手动预算按七牛/Anthropic 约束限制为 1024–7000，开启思考时 temperature 自动锁为 1，测试连接与普通聊天统一携带当前 Thinking 配置。关闭时七牛等第三方网关显式发送 `thinking.type=disabled`，不再受网关默认思考模式影响；Anthropic 官方直连按官方协议省略 thinking。结构化成果和多轮工具调用因 Anthropic Thinking 只允许 `tool_choice=auto/none` 且要求跨轮保留 thinking block，继续显式关闭思考以保护既有强制成果工具链。新增共享契约字段、`AiSetting/AiModel` 数据列、请求参数归一化及 server/admin 回归测试。影响面：admin 模型配置、server OpenAI/Claude provider、数据库纯加法字段；小程序无需发版。

- **2026-07-27** · **修复 Claude“测试连接”未携带 temperature 导致错误配置假绿**：保留后台模型级 temperature 参数；线上历史 trace 确认 qnaigc `dj-claude-4.6-opus` 在 OpenAI thinking/adaptive 兼容链路下使用 `0.7` 会返回 400、要求固定为 `1`。OpenAI 探活原本已通过统一 `callChat` 携带 temperature，Claude 探活 `claudeRaw` 却遗漏该字段，导致测试请求与真实聊天不一致；现抽出可回归的 `claudeRawRequest` 并显式携带当前配置值，后台连接测试会按表单/已存 temperature 暴露真实错误，不再假绿。影响面：server Claude provider 与模型连接测试；不改 API/数据库结构，不改小程序。

- **2026-07-27** · **修复后台“完全自主定义”误配 Claude 网关后 404**：线上确认 `provider=claude + qnaigc /v1 + dj-claude-4.6-opus` 会被 Anthropic SDK 再次补成错误的 `/v1/v1/messages` 路径，探活返回 404；同一 key 改回 `openai + /v1 + dj-claude-4.6-opus` 及 `claude + /bypass/anthropic + claude-opus-4-6` 均实测连通。运营后台现对 Claude 同样展示 baseUrl 输入，并按协议明确区分 OpenAI `/v1/chat/completions` 与 Anthropic `/v1/messages`；服务端统一裁掉 Claude baseUrl 尾部 `/v1`/`/v1/messages` 后再交给 SDK 补路径，避免历史或手工配置重复拼接。新增 admin 指引与 server URL 规范化回归测试。影响面：admin 模型配置、server Claude provider、共享契约注释；无 API 字段和数据库结构变化，小程序无需发版。

- **2026-07-25** · **修复老用户重复弹首次入局与五 Tab 功能引导**：根因有三处——冷启动时本地无 `junshi.onboarded` 会在 `/me` 返回前被直接当成未建档；服务端登录与 `/me` 仅用“是否存在 Profile 行”判断，历史账号缺行即误判新人；CoachMarks 只看本机 `done` storage，老账号升级/换机后也会补弹。前端 store 新增 `onboardingKnown` 水合态，问策/军情只在服务端权威状态已知且明确未入局时跳转；入局页若迟到的 `/me` 确认老用户会自动退出，Profile 保存失败改为留页显式重试。服务端新增统一 `hasCompletedOnboarding`：Profile、2026-07-21 前存量账号、已有企业身份或真实业务资产任一命中均视为已入局，登录与 `/me` 同口径。五 Tab 引导新增 `armed` 门禁，仅真正完成首次入局的出口启用，老账号缺 storage 不再补弹。新增 3 项前端门禁测试及 2 项后端回流集成用例；app 19 项测试/tsc/正式 weapp 构建、server tsc 与全量测试全绿。影响面：app 首次入局/功能引导状态机、server 登录与 `/me` 的 onboarded 判定；无接口字段、数据库结构变化，需同时发布 server 与新小程序版本后生产生效。

- **2026-07-25** · **小程序新增 mock 可见标识与发布硬守卫**：五个主 Tab 在 mock 构建中常驻红色「MOCK · 本地数据」，设置页版本改为显示 `版本 · MOCK/正式 · commit`；app 包版本从长期滞后的 `0.1.6` 对齐当前 `0.2.21`。weapp 构建新增 `junshi-build-meta.json`（mode/api/version/gitSha），正式上传统一收口到 `npm run release:weapp -- --version x.y.z --desc "说明"`：强制重建生产 server 包并核对模式、生产 API、构建/上传版本一致后才调用 DevTools CLI（`--dry-run` 可只验不传）；miniprogram-ci 与旧上传脚本同步执行元数据校验。实测 mock 构建被拒、server 构建放行、版本不一致被拒；新增 3 项上传守卫测试，既有 16 项 app 测试、tsc、mock/server 构建全绿。影响面：app 构建配置、主 Tab/设置页、上传脚本与发布文档；不改服务端/API/数据结构，本次未再次上传微信后台。

- **2026-07-25** · **小程序 `0.2.21` 已上传成功**：附身登录修复提交 `85a6ae1` 已按正式 server 模式构建，16 项 app 测试通过，产物确认只含生产 API；恢复开发者工具登录后通过 DevTools CLI 上传成功，微信侧包体 1.2 MB（1219012 B）。影响面：微信后台新增 `0.2.21` 开发版本，尚未自动提交审核或发布上线。

- **2026-07-25** · **修复附身登录始终误报“令牌无效”及 mock 包假附身**：生产日志确认后台附身令牌均签发成功（200），但小程序验令请求未到 `/api/me`；根因是当前 mock 构建把 `verifyImpersonation` 错分流到 `mock.me()`，未登录时无论粘贴何种线上有效令牌都会本地失败。附身验令现作为运维特例始终携传入 token 直连真实 `/me`：server 包复用当前生产/预发 API，mock 包优先使用显式 `TARO_APP_API`、否则验生产 API；继续保持“校验通过前不覆盖当前登录态、不触发全局 401 登出”。验令通过并落地三段 JWT 后，新增运行时数据源选择会让该会话的普通 API、上传、流式对话、案卷和支付守卫全部切到同一真实服务端，避免只验令成功、后续仍显示 mock 用户；退出或换回 `mock-*` token 自动恢复本地模式。新增验令选址与整会话切换回归测试。影响面：app 附身登录、运行时数据源与配置文档，无接口/数据结构变化。

- **2026-07-25** · **年度谶语、支付到账订阅与底栏待办角标收口**：战略档案契约新增 `verseYear`，自动抽取按「一年一句」守卫（同年不换、跨年才更新，老板手动校准可强制改谶）；老板页在命理开关开启时展示年度谶语竖排卡和干支落款，无谶引导去命盘，报告封面缺省箴言时仅在渲染入参补当年谶语、不污染成果存档。支付确认点击在微信手势内优先申请一次「到账提醒」订阅，拒绝或失败不阻断支付。自定义底栏新增问策未读数字与 21:00 后未复盘军令红点；会话页就地同步未读、复盘落账后立即熄灭，并由全局 15 秒节流单飞刷新避免 tab 切换重复请求。影响面：`shared/contracts.d.ts`、app 战略档案/支付/底栏、server 战略档案/报告渲染与回归测试；无数据库 schema 变化。

- **2026-07-25** · **五个 tab 页头统一移植最新原型（小字用途 + 大字 tab 名 + 背景大字 · 页头零按钮）**：新增 `app/src/components/TabHeader`，页头改为「一行小字用途（本命色，字距 .3em）+ 宋体大字 tab 名 + 背景一枚本命色大字（100px/.1，贴右上、整字露出不裁字脚——字号与 `.tab-head` 下方留白配套，标题区不加 `overflow:hidden`；再放大就会压到下方第一块内容，而五个 tab 有三个是深色不透明主卡、做不成半透明透字，故以「整字放得下」为字号上限）+ 底部细线」；问策·有事问军师·谋 / 军情·看今日判断·势 / 军令·做今天的事·令 / 锦囊·存你的家底·库 / 老板·你自己·我（背景字取表意的字，不用「囊/板」这种单看无义的；我的页大标题由「我的军师系统」改为与底栏一致的「老板」）。原型页头右侧的「行业 tag」是装饰，按定稿去掉，`TabHeader` 也不设 `right` 插槽；原页头五个入口按 reachability 逐个定去向：军令页「复盘」删（同屏 `exec-seg` 与「复盘提醒」卡已两处入口）、军情/军令页「案卷」删（老板 tab 有我的案卷菜单 + 案卷统计卡）、军情页刷新下移到「三势判断」段头做「重算」（它调 `refreshForces` 重算三势，`useDidShow` 不做这件事，属唯一入口）、问策「历史」下移到搜索行右侧（旧线程唯一入口，与搜索同属「找东西」）、老板「设置」进「系统」菜单组首行（此前只有用户卡姓名块能进，标签看不出是设置）。五份各自复制的页头样式（`exec-nav/battle-nav/messages-head/think-nav/account-nav`）删除，`Screen` 的 `.tab-page-head` 从固定 56px 改为内容撑开 + 裁切外壳，顺带解掉 `sessions` 与 `thinktank` 对 `.mh-t/.mh-s` 的全局类名冲突。影响面：app 五个 tab 页头（视觉 + 文案）与三处入口位置，无接口/数据结构变化；weapp + H5 构建与 tsc 全绿，H5 逐 tab 视觉校验，并实测「历史」切换、「重算」（toast 军情已刷新）、「设置」菜单行均生效。

- **2026-07-24** · **测试期注册默认高级套餐 + 存量安全升级**：服务端新增 `TEST_DEFAULT_PLAN_NAME` 注册开关；启用时微信/短信/本机号等所有注册入口统一在建号事务中通过 `applyPlanPurchase` 开通指定套餐，完整写入套餐有效期、钻石流水与 token 钱包；未启用时严格保留体验版自然月额度的原注册口径。新增 `db:grant-test-plan` dry-run/apply 脚本，只升级无套餐、低档或已过期用户，保留有效同档与企业私有化用户，支持线上存量测试账号安全补开。影响面：`server` 注册、环境配置、运维脚本与集成测试；无数据结构变化。

- **2026-07-23** · **修复业务快捷入口新建短会话后遮住原对话线程**：生产只读核验确认发布前已有的 45 条会话、872 条消息均仍在库，受影响用户原总军师主会话 116 条消息完整；实际问题是执行页「生成今日军令」等快捷入口固定携带 `fresh=1` 新建短会话，而对话首页点击军师只续接更新时间最新的会话，短会话因此成为默认入口，让旧主线程看起来像“丢失”。战局、执行、智库、速诊、数据源、能力市场及 mock 搜索中的军师快捷入口现统一改为 `continue=1`，先还原该军师最近线程再自动发送问题；仅保留用户明确「新对话」、参谋室主动派单及项目新会话的 `fresh=1`。影响面：app 对话路由入口；不改数据库、接口和已有会话，历史页仍可打开全部旧线程。

- **2026-07-23** · **修复超长对话撞模型输出上限后被误判为完整回复**：生产核验确认一条用户可见回复以半句“把”结束，落库正文 9,589 字、Claude trace 输出恰好 4,000 token，根因是普通聊天预算固定为 4,000 token 且 provider 层未检查 `stop_reason=max_tokens`，导致残缺正文仍按成功落库并继续展示「军师印象已更新」。OpenAI/Claude 普通聊天预算现统一提升至 8,000 token；新增统一 completion guard，非流式、原生流式及工具循环均识别 Claude `max_tokens` / OpenAI `length`，命中后抛出 `AI_OUTPUT_TRUNCATED`，不落 assistant 消息、不学习残缺上下文、不触发记忆更新，并向用户显示「内容较长、尚未完整写完，可重试或分段继续」；OpenAI 请求阶段不再通过 `max_tokens` 数值猜测，避免聊天与成果同为 8,000 时误用错误超时口径。新增纯 guard 与 OpenAI 流式上限回归测试。影响面：server Claude/OpenAI provider、gateway 错误保真、会话用户提示；不改 API/数据库结构，无需更新小程序包。

- **2026-07-23** · **对话退出重进后续显军师思考态并自动接回结果**：此前“正在思考”只存在聊天页 React `busy` 状态，退出页面后即丢失；客户端新增带 TTL 的 `chatPending` 短标记桥接“发送→服务端登记”的极短网络窗口，服务端按 `sessionId` 维护在途生成计数，并在会话列表/详情新增 `generating` 权威真值，列表摘要同步显示「军师正在思考…」且留在列表时会自动刷新为最终摘要/未读。聊天页重进生成中的会话会立即恢复思考图标和输入锁，按先快后慢节奏刷新详情，回复落库后自动更新对话，无需反复退出确认；重进页面不展示无法实际中断旧请求的假停止键，异常结束且尾条仍为用户消息时给出可重试提示。验证覆盖服务端生成态列表/详情/并发清理回归。影响面：shared 会话契约、server 会话生成状态与接口、app 对话页/列表摘要；不改数据库结构。

- **2026-07-23** · **例行 QA 独立审计：功能点亮引导卡直接点底栏切 tab 会与实际页面错位 + gantt 刻度无上限可撑爆 PDF 渲染队列**：① `CoachMarks`（功能点亮五步引导）的 `evaluate()` 只从 storage 读取上次持久化的 `step`，从不核对「当前实际停留在哪个 tab」——`0dd5611` 把底栏 `z-index` 提到引导遮罩之上正是为了让箭头能指向真实底栏，代价是底栏在引导期间仍可正常点击（`CustomTabBar.switchTo` 对引导态毫无拦截，这是有意保留，不能反过来直接屏蔽点击）；结果用户若不点「下一步」而是直接点别的 tab，`Taro.switchTab` 正常跳转，但新页面挂载的 `CoachMarks` 渲染的仍是旧 `step` 对应的文案与箭头位置——引导卡内容与用户实际所在页错位（如站在「锦囊」tab 却看到指向「问策」tab 的箭头和文案）。修复：新增 `currentRoute()`/`stepForRoute()`，`evaluate()` 优先按「当前页面路由」反查对应步骤号（找不到才回退用持久化值），并回写 storage 保持后续一致；`advance()`/正常按「下一步」流程行为不变（目标页路由与写入的 step 本就一致）。② `server/src/llm/schema.ts` 的 `gantt` typed section：`from`/`to`/`total` 只保证 `from<=to`，从未设过上限——`reportHtml.ts` 的 `ganttHtml()` 直接拿 `total` 当 `Array.from({length:total})` 的数组长度铺刻度行，LLM 若吐出数值合法但异常大的 `to`/`total`（如四位数），会在 Puppeteer 单并发 PDF 渲染队列里产出巨型 HTML，卡住/耗尽内存并拖住排在后面的所有用户。修复：`from`/`to`/`total` 统一 `clamp` 到 120（同 `gauge.score` 的 clamp 同规格兜底），覆盖常见「周/旬/月」排期场景（120 周≈2.3 年）。验证：`app` `npx tsc --noEmit` 0 错 + `npm test` 11/11 + `npm run build:weapp` 编译成功；`server` `npx tsc --noEmit` 0 错 + `npm test` **647/647 全绿**。影响面：`app/src/components/CoachMarks/index.tsx`、`server/src/llm/schema.ts`（gantt 分支）；不改 API 契约、不改数据库结构。

- **2026-07-23** · **例行 QA：承接 #47 后回归测试发现 `extractOrders` 军令提取被合成 list 污染 + phases/gantt 兜底分支永远不命中**：承接 2026-07-22 的 `casefile.ts` typed-section 修复（本身承接自 #46）时，本地全量跑 `npm test` 发现既有测试 `extractOrders：白卡 list 缺位时兜底 phases.actions，再兜底 gantt 行 label` 回归失败——根因两处：① 承接的 `normalizedSections` 把每个 section 整个替换成 `cardSection()` 的 `{h,b?,list?}`，原始 `type`/`items`/`rows` 字段被丢弃，导致 `extractOrders` 里 `sections.filter(s => s.type === 'phases')`/`'gantt'` 两条兜底分支从此永远匹配不到任何 section（恒为空数组）；② 即使不考虑①，`phases`/`gantt` 类型化 section 经 `cardSection` 会合成出带「〔序号〕标题」「· 」项目符号的展示用 `list`，标题未命中「行动/计划」等关键词时，旧的兜底顺序会把这份**装饰过的** list 当成任意分节兜底选中，军令文本里混入 `〔第一阶段〕止血` 这类标题行与项目符号前缀，而不是干净的动作句。修复：`normalizedSections` 改为保留原始字段与归一化 `h/b/list` 合并返回（`{...s, ...cardSection(s)}`）；`extractOrders` 调整兜底顺序——标题命中关键词才用该分节的（可能合成的）list，未命中时依次尝试 `phases.actions`/`gantt` 行 label 的干净兜底，最后才退到「任意分节的 list」。验证：回退本次两处改动会让上述既有测试重新失败（已手工验证）；`server` `npm test` **647/647 全绿**（较承接基线 624 净增，含本仓库既有测试首次跑通）；`app` `npx tsc --noEmit` 0 错 + `npm test` 11/11 + `npm run build:weapp` 编译成功；`admin` `npx tsc -b` 0 错 + `npm test` 12/12 + `npm run build` 成功。影响面：`server/src/services/casefile.ts`（`normalizedSections`/`extractOrders` 内部实现，函数签名与对外行为不变，仅修正被污染的提取结果）；不改 API 契约、不改数据库结构。

- **2026-07-22** · **修复 Android 真机输入文字不可见/漂到页面顶部，并恢复反问卡原交互**：确认根因是微信原生输入层与纵向 `ScrollView`、fixed 弹层的坐标体系冲突；执行页切换为原生页面滚动，目标编辑改为目标阶梯下方就地展开；对话反问卡「其他」恢复卡片内输入外观，卡片用 View/Text 实时显示草稿，真正接收键盘字符的透明 Textarea 移到聊天 ScrollView 外，避免原生文字层随聊天滚动错位；未采用微信端不存在的 `enableNative=false`。影响面：app Screen/KbInput、执行页目标与任务回填、对话反问卡键盘捕获 + AGENTS/CHANGELOG。

- **2026-07-22** · **例行 QA：认可方案核心执行闭环（案卷/军令/风险锁/战略档案）对报告 V2 类型化 section 系统性失效**：`2026-07-21` 修过报告 V2 typed section 在「方案库详情」页与运营「调教沙盒」被剥空，但那两处都是纯前端展示；本轮排查发现同一根因（`shared/contracts.d.ts` 把 `h`/`b`/`list` 以「可选」形式挂在所有 section 变体的公共基上，只保证类型层面兼容，不代表运行时有值）在**服务端**同样存在，且波及面更大：`server/src/services/casefile.ts`（`extractOrders`/`extractRisks`/`firstJudgment`/`deliverableText`，被 `POST /casefile/accept` —— 认可方案生成/更新案卷 —— 直接消费）与 `server/src/services/strategicProfile.ts`（`extractStrategicFacts`/`extractForceVerdict`）此前都直接读 `sec.h`/`sec.b`/`sec.list`；用真实 V2 数据验证：`stats`/`roster`/`table`/`phases`/`timeline` 的实际内容在 `items`/`people`/`rows` 等专属字段读不到，`quote`/`letter` 干脆没有 `h`（`deliverableText` 会把 `undefined` 当文本喂给 LLM 拆军令/目标阶梯提示词）——用户认可一份现代报告 V2 方案后，案卷的军师判断/军令/风险锁/目标阶梯可能被静默清空或取到错位内容（如把风险提示误判为主判断）。同一模式还存在于 `server/src/routes/sessions.ts`（`harvestText`，喂给「预言账本」抽取，quote/letter 类型会漏采具体预测）与 `server/src/services/evals.ts`（`deliverableToText`，喂给运营「调教沙盒」评测打分的 LLM 评委，评分→建议定价档位因此可能系统性失真）。修复：新增服务端共享工具 `server/src/services/deliverableSection.ts`（`cardSection`，与 `app/src/services/deliverableSection.ts` 同口径的类型化 section 归一化映射），`casefile.ts`/`strategicProfile.ts`/`sessions.ts`/`evals.ts` 四处读取前统一先过一遍归一化。新增回归测试 `server/test/casefileTypedSections.test.ts`（4 例：喂真实 V2 typed sections，断言 `extractOrders`/`extractRisks`/`firstJudgment`/`extractStrategicFacts` 均能正确提取，已用「仅读裸 `s.h`/`s.b`/`s.list` 的旧实现」手工验证过会失败）。**2026-07-23 承接时同步补齐**：`20c0951`（同为 2026-07-22，报告模板新增 gauge/matrix/gantt 三种类型化 section）落在本修复分叉之后，`app`/`server` 两侧共享的 `deliverableSection.ts` 与 `admin/src/ui.tsx` 的 `sandboxSection` 都还没有这 3 种类型的归一化分支，会重新剥空——已一并补上（口径对齐 `ReportCard` 原有实现），避免修复自身引入新的 section 类型 drift。验证：`server` `npx tsc -p tsconfig.json --noEmit` 0 错 + 本地真实 PostgreSQL 16 跑通 `npm test` **624/624 全绿**（较基线 620 净增 4 例）。影响面：`server/src/services/{casefile,strategicProfile,deliverableSection,evals}.ts`、`server/src/routes/sessions.ts`（读取报告 V2 sections 的方式，不改 API 契约/数据库结构）；`app/src/services/deliverableSection.ts`、`admin/src/ui.tsx` 补 gauge/matrix/gantt。

- **2026-07-21** · **例行 QA：报告 V2 类型化 section 在「方案库详情」页与运营后台「调教沙盒」仍被静默剥空**：`e193b13`（2026-07-19）修过「V2 typed section 被剥空」，但那次只堵住了 SSE 流式传输通道（`streaming.ts`/`chat/index.tsx`）——`ReportCard`（成果卡）从报告 V2 落地（`f16d517`）起就靠 `cardSection()` 正确处理全部 9 种类型，本身没有这个问题。本轮排查发现另外两个独立展示位从未接入过等价的映射，仍在直接读 `sec.h`/`sec.b`/`sec.list`：① `app/src/packages/work/report/index.tsx`（**用户可见**的「方案库详情」页——内容 tab 的编号章节、版本 diff 的标题栏与改前/改后预览）；② `admin/src/ui.tsx` 的 `DeliverableView`（**运营可见**的「调教沙盒」试跑结果预览，`StudioSandbox.tsx` 复用）。`shared/contracts.d.ts` 把 h/b/list 以“可选”形式挂在所有 section 变体的公共基上，这类代码能通过类型检查、`tsc` 不会报错，但 stats/roster/table/phases/timeline 的真实内容在 `items`/`people`/`rows` 等专属字段，quote/letter 干脆没有 `h`——用真实数据验证：这两处对 quote/letter 会渲染成完全空白的章节（连标题都没有），对 stats/roster/table/phases/timeline 只剩标题（若有）、正文和列表全部消失。「调教沙盒」是运营发布配置前唯一的预览工具，这个坑意味着任何产出报告 V2 内容的智能体配置在发布前实际上无法被正确预览。修复：把 `cardSection` 从 `ReportCard/index.tsx` 提到共享的 `app/src/services/deliverableSection.ts`（新增 `cardSectionText` 供 diff 一行预览复用），`ReportCard` 与 `report/index.tsx` 都改为导入这份唯一实现；`admin/src/ui.tsx` 独立实现同口径的 `sandboxSection`（admin 与 app 是两个独立构建，不跨目录共享运行时模块，遵循仓库既有的「两端各自维护同口径实现」惯例）。为验证与固化这两处此前完全没有测试覆盖的纯函数，给 `app/` 与 `admin/` 各自补上此前缺失的最小测试基座（`node --import tsx --test`，与 `server/` 同一套工具链）：`admin/package.json` 新增 `test` 脚本 + `tsx` devDependency + `admin/tsconfig.json` 排除 `*.test.ts`（避免污染 `tsc -b` 生产编译门，浏览器端项目没有 `@types/node`）；`app/` 同理。新增 `admin/src/ui.sandbox.test.ts`（12 例）+ `app/src/services/deliverableSection.test.ts`（11 例），覆盖全部 9 种类型化 section + 旧版白卡兼容 + 未知 type 降级，均已用「仅读 `s.h`/`s.b`/`s.list` 的旧实现」手工验证过会失败（quote/letter 返回 `{}`）。验证：`server` `npx tsc --noEmit` 0 错 + 本地真实 PostgreSQL 16 跑通 620/620；`app` `npx tsc --noEmit` 0 错 + `npm test` 11/11 + `npm run build:weapp` 编译成功；`admin` `npx tsc -b` 0 错 + `npm test` 12/12 + `npm run build` 成功（含 `lint:ui` 设计系统合规）。影响面：`app/src/components/ReportCard/index.tsx`（改为导入共享函数，行为不变）、`app/src/packages/work/report/index.tsx`（方案库详情页可见渲染修复）、`app/src/services/deliverableSection.ts`（新增共享工具）、`admin/src/ui.tsx`（调教沙盒预览可见渲染修复）、`app/tsconfig.json` + `admin/tsconfig.json`（排除测试文件）、`app/package.json` + `admin/package.json`（新增 `test` 脚本与 `tsx` devDependency）；不改接口契约、不改数据库结构。

- **2026-07-20** · **初诊完成 CTA 去固定轮次化**：速诊结果页按钮由「想要完整作战方案？进参谋室聊 6 轮」改为「继续问策，完善这份判断」，继续进入总军师完整诊断，但不再把内部轮次机制当作用户任务。影响面：小程序速诊结果页可见文案；不改诊断流程、路由或服务端逻辑。

- **2026-07-20** · **小程序 WebView 滚动区与系统信息 API 告警清理**：对话流和参谋室横滑栏不再把 `padding` 直接写在 `ScrollView` 上，统一迁到内层容器，避免微信 WebView 模式忽略留白导致内容贴边；登录平台、安全头、分享卡 DPR 与对话窗口高度改用 `getDeviceInfo/getWindowInfo`，移除 4 处已废弃的 `getSystemInfoSync`；工程约束补充上传/提审前必须恢复合法域名、web-view、TLS 与 HTTPS 证书检查，本机 `urlCheck:false` 仅限局域网临时预览。验证：`npx tsc --noEmit` 0 错；清理旧 `dist`/Taro 缓存后 `npm run build:weapp` 成功，业务分包产物不再含 `getSystemInfoSync`，ScrollView 本体不再输出 padding。影响面：app 登录、安全头、Canvas 分享卡、对话页滚动布局与小程序发版检查；不改接口、数据结构或正式基础库版本。

- **2026-07-18** · **长对话“有记忆但本轮没带入”修复**：生产排查确认客户账号已有长期记忆、模型调用正常，但同一主会话超过 100 条消息时服务端只注入最近 8 条，且模糊的“之前聊过/你忘了吗”仅做 Top5 语义召回，导致较早的社群服务细节未进入本轮上下文。生成链路现改为最近 16 条（12,000 字符预算）；识别回忆意图后额外扫描同会话较早 160 条、按中文业务词重合度带回最多 6 条原始摘录（4,500 字符预算），长期记忆同步扩至 Top12。运行时守卫要求先复述已知事实、只问缺失项，禁止向客户声称“每次对话上下文不会自动带过来”。`LlmTrace` 新增 `contextJson`，记录历史窗口及召回记忆 id/score/source/时间但不存正文，后台调用详情可直接诊断。影响面：server 会话上下文/长期记忆召回/模型提示/trace 数据结构、shared 诊断契约、admin 调用诊断；生产部署需执行 `prisma db push` 后再重启服务。

- **2026-07-18** · **首登建档弹层恢复真机纵向滚动**：`components/Picker` 原先用普通 `View + overflow-y:auto + max-height` 承载长问卷，该组合在 H5 可滚、微信真机却不会形成可靠滚动视口，导致下方问题和提交按钮无法触达。弹层卡片现改为 92vh 定高的原生纵向 `ScrollView`，保留遮罩防穿透、圆角、安全区和现有视觉；会话页同步统一 `Picker`/`Sheet` 依赖导入顺序，消除 weapp 公共样式抽取的顺序警告。影响面：首次登录 30 秒建档、天势档案、“我的本命色”弹层及小程序公共样式构建。

- **2026-07-18** · **军师提问卡输入框随键盘保持可见**：修复真机上填写多题反问卡「其他」答案时，键盘弹出后对话仍贴在最下方、正在输入的题目被遮住的问题。每道自填题现在有稳定滚动锚点，输入框聚焦及键盘高度变化后都会将对应题目滚入对话可视区；键盘高度继续由页面统一接管，收起后清理定位状态，不改底部聊天输入框行为。影响面：小程序对话页军师反问卡多题自填交互。

- **2026-07-18** · **小程序流式对话延长客户端总超时**：线上确认 server 已在 73.6 秒正常完成 `/generate`，但微信 `wx.request` 未设 `timeout`，默认约 60 秒先触发 `fail`，前台遂显示「网络连接中断」。`app/src/services/streaming.ts` 为 `enableChunked` 请求显式设为 180 秒；用户主动停止仍走 `RequestTask.abort()`，真实中断仍保留重试入口。影响面：小程序流式对话客户端；需重新编译/上传小程序包后生效，不改 API 或服务端。

- **2026-07-18** · **模型网关超时从累计时长改为空闲时长**：排查线上 `qnaigc / dj-claude-4.6-opus` 两次 `This operation was aborted` 后，确认均由服务端 60 秒 `AbortController` 触发，而非小程序取消或 Nginx 超时。OpenAI 兼容流式调用现在把 `OPENAI_TIMEOUT_MS` 作为首包及相邻字节空闲上限：每收到一个上游字节即续期，持续输出的长回复不再在累计 60 秒被截断；强制结构化成果（含工具循环终结轮）自动取至少 120 秒预算。超时归一为 `AI_TIMEOUT`，诊断日志记录网关 host、模型、阶段、配置上限、实际耗时，不记录 prompt 或密钥。影响面：server OpenAI provider / gateway 错误映射 / 环境变量说明 / 工程运行口径；不改接口和数据结构。
- **2026-07-18** · **例行 QA：carry forward 周报提醒时区修复 + AGENTS §13 陈旧 TODO 清理 + progress.test.ts 时区嫌疑排查结案**：① 沿用 2026-07-16 例行 QA（PR #42）对 `server/test/reminders.test.ts` 的修复（裸 `Date#getDay()` → `clock.ts` 的 `weekdayOf()`），本轮用本地真实 Postgres 实跑 578/578 全绿复核，并额外用 `clock.ts` 直接仿真复现了 CI 实际失败时刻（UTC 2026-07-16 17:33，`weekdayOf()`=周五 vs 裸 `getDay()`=周四）证实根因，比原 PR 仅凭 CI 日志推断更进一步。② 清理 `AGENTS.md` §13 陈旧 TODO「测试库纪律缺口（2026-07-11）」——该项描述的问题（仓库无 `.env.test`）已被同日晚些的 commit `d9cca13`（P1-7）修复（`.env.test` 入库 + `pretest` 自动 `db push`），且 `docs/CHANGELOG.md` 当时已记录，但 §13 的 TODO 条目未随之移除，属于本仓库自己 §0.3「TODO 完成即移出」纪律的一次遗漏（文档与代码不一致 = 缺陷）。③ 结案 PR #42 记录的另一条「强怀疑但未证实」——`server/test/progress.test.ts` 的 `isoDaysAgo()` 同样用裸本地时区取日期，怀疑与 reminders bug 同根同源：本轮用 `clock.ts` 直接仿真扫描整个 UTC 风险窗口（16:00-23:59）及边界时刻，证实 `reviewStreak()`（`reviewLog.ts`）「今天未打卡就退一天再起算」的既有容错设计恰好完全吸收了 UTC↔Asia/Shanghai 之间恒 ≤1 天的日历偏移，streak 计算在任何时刻都不会算错——**结论：不是同类 bug，判定为已排查确认安全，不改代码**，仅在 `isoDaysAgo()` 处补充注释记录排查结论，避免后续 agent 重复怀疑同一疑点。影响面：`AGENTS.md`（删一条陈旧 TODO）、`server/test/progress.test.ts`（仅注释）、`server/test/reminders.test.ts`（carry-forward，无新改动）；无 API/schema/契约变更。

- **2026-07-16** · **体验版额度与产品路演交付**：体验版月 token 配额由 100,000 提升至 10,000,000；新增 `server/scripts/bumpFreeQuota.ts` 与 `npm run db:bump-free-quota`，支持先试运行、再按需把已有体验版用户的钱包 quota/balance 刷到新额度；新增 `docs/roadshow/junshi-roadshow.html` 路演页及 `.claude/launch.json` 本地静态服务启动项。影响面：套餐同步与存量体验版钱包迁移、产品演示资料；不改数据库结构。

- **2026-07-15** · **例行 QA：聊天流式失败兜底误判导致重复追答 + 下单频控 TOCTOU 竞态 + 基准 CSV 导入朴素分列**：① `app/src/packages/main/chat/index.tsx` 的 `canStreamChat` 分支：`generateStream` 在绝大多数失败场景（SSE `error` 事件、HTTP 非 2xx、fetch 异常、mid-stream 网络中断）返回 `false` 之前都已经调用过 `onError` 把错误话术 + 重试按钮渲染进了这条聊天气泡，但原代码把 `!streamOk` 一律当作「什么都没展示的静默失败」处理，无条件调 `api.generate` 兜底重发一遍——用户会在已展示的错误气泡后面看到一条自动补发的重复回复，且后端真的被多打了一次 LLM 请求（对高频的默认聊天路径尤其浪费）。对照下方 `canStreamReport` 分支已有的 `!reportStarted && !chatStarted` 护栏（同一份代码里已验证过的正确写法），说明这是遗漏而非有意设计。修复：新增本地 `chatErrored` 标记（在 `onError` 回调里置位），兜底重发改为 `!streamOk && !chatErrored`，只有 `onError` 从未触发的真正静默失败（如 weapp 请求还没吐出任何内容就 `fail`）才走兜底。② `server/src/services/wechatPay.ts` 的 `assertOrderRate`：原实现是无锁 `count()` 后再判断，与随后的 `paymentOrder.create` 不在同一事务里，属于经典 TOCTOU——并发下单请求可以一起读到同一份「未过 10 单」的计数，一起放行超出 `ORDER_RATE_MAX`（10 单/10 分钟）的下单量，各自触发真实出站调用微信 JSAPI 下单接口（与已修复的证书拉取节流绕过是同一类漏洞，但在下单这条路径上此前没有一并堵上）。修复：把频控判定挪进 `pg_advisory_xact_lock(hashtext('orderrate:'+userId))` 锁住的事务里，与订单落库合并为一次原子操作，锁随事务提交/回滚释放（不包住后续调微信 API 的出站请求，避免长时间占用 DB 连接）。③ `admin/src/App.tsx` 的行业基准 CSV 批量导入 `onImport`：用朴素 `line.split(',')` 分列，`note`/`source` 等自由文本字段一旦包含逗号（如从 Excel 编辑后再导出的常见情况）会让后续列全部错位、静默产出错误的 `p25/p50/p75` 数值而非报错。修复：新增最小 RFC4180 单行 CSV 解析 `parseCsvLine`（支持 `"..."` 包裹字段与 `""` 转义引号），替换朴素 `split`。验证：`npx tsc -p tsconfig.json --noEmit`（server，含 `prisma generate`）0 错；`npx tsc -b`（admin）0 错；`npx tsc --noEmit`（app，仅原有 2 条与本次改动无关的 `moduleResolution`/`baseUrl` deprecation 警告，非 error，exit 0）。影响面：`app/src/packages/main/chat/index.tsx`（仅 `canStreamChat` 分支内部状态跟踪，不改契约）、`server/src/services/wechatPay.ts`（`assertOrderRate` 签名内部化为接收 `Prisma.TransactionClient`，仅内部调用点改动，不改 API/契约）、`admin/src/App.tsx`（仅 CSV 导入解析逻辑，不改导出/契约）；不改数据库结构。

- **2026-07-14** · **例行 QA 安全修复：支付回调证书拉取节流可被绕开（放大攻击）+ admin 导出 CSV 公式注入**：① `server/src/services/wechatPay.ts` 的 `fetchPlatformCertificates`：`/pay/wechat/notify` 是 `permitAll` 的公开 webhook，`verifyNotifySignature` 遇到缓存里没有的 `wechatpay-serial` 头就会以 `force=true` 强刷证书；但原逻辑 `force=true` 会同时绕开「缓存新鲜度」与「失败退避 5 分钟」两条短路，等于攻击者每次带一个伪造/随机 serial 都能触发一次真实出站请求打微信证书接口——放大攻击且可能拖累微信侧对本商户真实证书请求的限流。修复：新增 `lastAttemptAt`，不论 `force` 与否，距上次尝试不足 `CERT_RETRY_MS`（5 分钟）一律短路返回缓存，彻底堵死重复伪造 serial 的放大路径；`resetPlatformCertCache` 同步重置。② `server/src/routes/admin.ts` 的 `GET /admin/payments/export`：CSV 转义函数 `esc` 只转义双引号，未中和以 `=`/`+`/`-`/`@` 开头的字段——而导出行包含用户昵称（`routes/meta.ts` `PUT /me` 允许任意 20 字内自由文本，无字符限制），攻击者可把昵称设为 `=HYPERLINK(...)` 之类公式，运营用 Excel/Numbers/Sheets 打开导出的 CSV 时会被动执行该公式（经典 CSV/公式注入，可用于数据外泄）。修复：`esc` 对以 `= + - @` 开头的字段值加前导单引号中和，Excel 按纯文本渲染，不影响正常内容可读性。验证：`test/wechatPayMockFlow.test.ts` 新增 2 例回归测试（均已确认在修复前失败、修复后通过：证书节流用 `globalThis.fetch` 计数断言 3 次伪造 serial 强刷只触发 1 次真实出站；CSV 注入用恶意昵称下单后导出断言字段带前导单引号中和）；server 全量 563/563 绿（新增 2 例）、tsc 0 错。影响面：`server/src/services/wechatPay.ts`（导出的 `fetchPlatformCertificates`/`resetPlatformCertCache` 行为收紧，无 API/契约变化）、`server/src/routes/admin.ts`（仅 CSV 转义逻辑，响应结构不变）、`server/test/wechatPayMockFlow.test.ts`；不改数据库结构、不改契约。

- **2026-07-14** · **例行 QA：普通聊天气泡在小程序端网络中断时永久卡在「产出中」**：`app/src/services/streaming.ts` 的 SSE 流终态兜底（`state.finished`）此前只覆盖了 H5 fetch 路径正常读流结束的场景；weapp 端 `wx.request({..., fail: () => resolve(false) })` 的失败回调从不调用 `onDone`/`onError`。报告卡 UI 有 `chat/index.tsx` 的 `finally` 双保险兜底（无论如何强制把 `streaming` 置 false），但普通聊天气泡（`chatStarted` 分支）没有等价兜底——若 weapp 请求已收到部分 chunk（气泡进入 `streaming:true`）后网络中断走 `fail` 回调而非 `success`，气泡会永久停在「产出中」，用户无法重试。修复：`fail` 回调里，非主动中断（`!aborted`）且已有产出但未终态时补发一次 `onError`（复用既有 `state.finished` 幂等标记，语义对齐已有的 H5 兜底注释风格）。影响面：仅 `app/src/services/streaming.ts` 一处；不改契约、不改后端。验证：`npx tsc --noEmit`（app）0 错；`npm run build:weapp` 编译成功；该文件历史上无既有单测覆盖，未新增（沿用仓库对这个纯前端 Taro 服务文件的既有验证方式）。

- **2026-07-14** · **支付收尾：admin 支付运营 UI + 订单搜索/分页/导出 + 平台证书自动轮换**：① 运营后台「订单」页补齐操作 UI（仅 owner/master 可见资金操作）：**退款按钮**（明细行 applied/paid 与卡单区 paid_unapplied，prompt 原因 + 服务端幂等回收权益，错误文案透传）、**搜索框**（单号包含/用户名/手机号，回车或点搜索生效）、**分页**（服务端 page/pageSize + total，默认 20/页）、**导出 CSV**（`GET /admin/payments/export`，owner/master 专属，BOM+UTF-8 含完整单号/手机号/快照商品名，上限 5000 行，审计记操作人）；`req()` 错误信息改为透传服务端 `error` 文案。② 用户详情「运营动作」新增 **开通套餐**（下拉选套餐 → `POST /admin/users/:id/plan`，含无套餐用户）与 **模块管理**（按 moduleKey 发放/收回）。③ **平台证书自动下载/轮换**：`fetchPlatformCertificates()` 调 `GET /v3/certificates`、APIv3 密钥 AEAD 解密后按 serial 内存缓存（TTL 12h，未知 serial 强刷一次，失败 5 分钟退避），`verifyNotifySignature` 改按回调头 `Wechatpay-Serial` 选证书、`WECHAT_PAY_PLATFORM_CERT` 静态证书降为兜底——平台证书 5 年轮换期新旧并存也无感；`decryptNotifyResource` 拆出 `decryptAeadResource`（证书明文是 PEM 非 JSON）。mock 网关补 `/v3/certificates` 端点。验证：`wechatPayMockFlow` 14 用例（新增 证书轮换验签+篡改 401、搜索/分页/导出 2 例）、全量 561/561 绿、`pay:e2e` 22/22、`pay:e2e:mock` 19/19、server tsc 0 错、admin tsc+vite+lint:ui 全绿（app 本轮无改动）。影响面：`server`（wechatPay/wechatPayMock/admin 路由）、`admin`（PaymentsView/OpsActionModal/api）、`shared/contracts.d.ts`（AdminPaymentsView 加 total/page/pageSize）。支付 review 遗留仅剩：部分退款、发票。
- **2026-07-14** · **支付 P1/P2 落地（退款/快照/关单/订单历史/继续支付/频控/归因/支付消息/手动开通）**：① `PaymentOrder` 新增 `snapshotJson/refundId/refundedAt/refundReason`（纯加法，prod 部署带 db push）；下单落**套餐/SKU 条款快照**，发放（`markPaidAndApply`）优先按快照，防「下单后改价/删配置」漂移，也让 plan/sku_not_found 卡单可自愈；② 下新单自动调微信 **close-order** 关同类旧 created 单（套餐单关全部旧套餐单、SKU 单关同 key），远端关掉才置本地 closed——彻底消除「折算下单→续费→再付旧折算单」的 2h 套利窗；③ **全额退款闭环（后端）**：`refundWechatOrder`（v3 /refund/domestic/refunds，同退款单号幂等）+ 权益回收（模块停用/一次性凭据收回/存储加档追回/套餐立即到期+追回未消耗算力，advisory lock 串行化）+ `POST /admin/payments/:no/refund`（requireSuper，双审计）+ notify 识别 `REFUND.*` 事件幂等补记，UI 后续补；④ **用户订单历史/继续支付**：`GET /pay/orders`（本人 50 条，含快照商品名/payable）+ `POST /pay/orders/:no/pay-params`（未过 2h−10min 时限的 created 单重签调起参数）；前台订单明细页（credits）新增「支付订单」段，待支付单一键继续支付并走统一到账确认；⑤ **下单频控** 10 单/10 分钟（429 `ORDER_RATE_LIMITED`）；⑥ **套餐订单归因**：`/plans/:id/order` 接 `source/refId`，入账落 `ActivationEvent(itemType='plan')`；⑦ **支付到账订阅消息**：新增 `payment` 场景（`WECHAT_SUBSCRIBE_PAYMENT_TEMPLATE_ID`），入账后事务外发送，未配模板静默跳过；⑧ **admin 手动开通（后端）**：`POST /admin/users/:id/plan`（补齐 plan-extend 的 NO_PLAN 缺口，复用 applyPlanPurchase，source='admin_grant'）、`POST/DELETE /admin/users/:id/modules[...]`（UserModule source='admin'）；⑨ 前端：Plans 折算单付款前弹「实付/抵扣」确认、直达 `PAYMENT_COMING_SOON` 友好提示；四触点接 `ensurePayableEnv` H5 守卫（server 模式 H5 下单前拦截）+ `requestWechatPayment` 统一调起；mock 层同口径补 `myOrders/orderPayParams`。mock 微信网关补 关单/退款 端点。验证：`wechatPayMockFlow` 12 用例（新增快照/关单/续付/退款/频控/手动开通 5 例）+ 全量 559/559 绿、`pay:e2e` 22/22、`pay:e2e:mock` 19/19、三端构建绿。影响面：`server`（wechatPay/wechatPayMock/pay/plans/admin/scheduler/wechatSubscribe/activation + schema）、`app`（services/pay + api/mock + Plans/PaySheet/thinktank/credits 页）、`shared/contracts.d.ts`（`PayOrderListItem/PayOrderListResult/PayRepayResult` 加法 + `PayOrderStatus.status` 增 refunded + `WechatSubscribeScene` 增 payment）；admin 前端本轮不动（端点已就绪，UI 排后）。
- **2026-07-14** · **支付 P0 收口（跨三端 review 后落地七项）**：① 回调/查单入账前校验解密报文的金额/appid/mchid 与本单一致（`markPaidAndApply` 新增可选比对字段），不一致绝不入账、订单保持原状态、原文落 `rawNotifyJson` 供排查（防串单/伪造）；② 新增 `pay-reconcile-sweep` 定时任务（5 分钟）：paid 未 applied 查单补账、created 超 15 分钟查单、微信侧无单且超 time_expire 的 created 单本地关单（`sweepPendingOrders`，查单 404 区分 `WECHAT_PAY_ORDER_NOT_EXIST`）；③ 套餐降级守卫：`POST /plans/:id/order` 对「活跃付费套餐 → 不同套餐」仅放行同套餐续费与月→年折算升级，其余 409 `PLAN_SWITCH_BLOCKED`（防切换重置锚点烧剩余时长），企业版套餐调整仅走运营；④ 前端支付到账确认统一收口 `app/src/services/pay.ts`（`awaitPaymentApplied` 轮询 `GET /pay/orders/:outTradeNo`）：套餐 Plans、通用 PaySheet、智库深度整理、模块开通四触点接入——`appliedAt` 有值才报成功，否则如实提示「到账中稍后生效」；支付成功后刷新失败不再被误报为「支付失败」（钱已扣）；mock 层新增同口径 `payOrderStatus`；⑤ admin「订单」页新增卡单清单（paid 未发放 = 资损优先 + created 超 30 分钟，带完整商户单号）与「查单补账」按钮（`POST /admin/payments/:outTradeNo/reconcile`，幂等、审计带操作人），订单列表回传完整 `outTradeNo`（点击复制）、状态筛选补 `applied`、清除不存在的 `refunded` 死映射；⑥ 改价内控：`PATCH /admin/plans/:id`、`PATCH /admin/skus/:key` 加 `requireSuper`（与资金三写同级），审计带操作人与前后快照，套餐 PATCH 由 `data: req.body` 直透改为字段白名单 + 数值校验（堵 mass-assignment）。验证：server 全量 554/554 绿（新增 4 例：金额不一致拒绝、降级守卫、sweep 补账/关单、admin 卡单/补账/幂等）、`pay:e2e` 22/22、`pay:e2e:mock` 19/19、server tsc 0 错、`build:weapp` 通过、admin `lint:ui`+`tsc -b`+`vite build` 全绿。影响面：`server`（wechatPay/pay/plans/admin/scheduler）、`app`（services/pay 新增 + api/mock + Plans/PaySheet/thinktank）、`admin`（PaymentsView + api）、`shared/contracts.d.ts`（`AdminPaymentStuckItem`/`AdminPayReconcileResult` 纯加法 + `AdminPaymentItem.outTradeNo`）；不改数据库结构。遗留 P1/P2 见 AGENTS.md §13 支付段。

- **2026-07-14** · **微信支付模块补全：本地 mock 微信网关走通真实加解密链路 + 主动查单补账 + 订单状态轮询端点**：① 新增本地 mock 微信支付服务器（`server/src/services/wechatPayMock.ts` + `npm run pay:mock` 独立启动，密钥持久化 `server/.paymock/` 已 gitignore）——原样模拟微信 v3 网关：JSAPI 下单校验商户 Authorization RSA 签名后发 `prepay_id`、商户查单、`POST /mock/pay/:no` 按官方报文格式（APIv3 密钥 AES-256-GCM 加密 resource + 平台私钥签名 `Wechatpay-*` 头）真实 HTTP 投递回调；`services/wechatPay.ts` 的 API 基址支持 `WECHAT_PAY_BASE` 覆盖指向 mock，真实商户网关默认不变。② 补 TODO「主动查单对账」：`queryWechatOrder`（签名 GET 查单）+ `reconcileOrder`（SUCCESS 走与回调同一 `markPaidAndApply` 幂等底座入账、终态失败标 failed、NOTPAY/USERPAYING 中间态不动）。③ 新增鉴权端点 `GET /pay/orders/:outTradeNo`（契约 `PayOrderStatus`，仅本人订单）：未发放且配齐支付时先查单补账再返回状态，前端 `requestPayment` 成功后轮询到 `appliedAt` 即权益到账，消除回调丢失/延迟竞态（自愈）。④ 验证：新增 `npm run pay:e2e:mock`（19 项断言：下单验签/paySign 可验/加密回调入账/幂等/篡改签名 401/查单补账/越权 404）与 `test/wechatPayMockFlow.test.ts`（4 用例入 `npm test`）；`pay:e2e` 22/22、`wechatPay.test.ts` 4/4、server tsc 0 错保持全绿。影响面：`server`（wechatPay/wechatPayMock/pay 路由/两个 scripts）、`shared/contracts.d.ts`（纯加法 `PayOrderStatus`）、`.env.example`（`WECHAT_PAY_BASE`）；不改数据库结构，真实支付路径行为不变（仅基址可配 + 新增查单）。
- **2026-07-13** · **小程序履历与智库流程收口、H5 底栏白屏防护**：H5 自定义底栏改用 portal 脱离 Taro 路由容器，避免非 Tab 页面被路由样式误隐藏；完整履历入口补充分包跳转失败/导航锁提示，首次有档案线索时自动生成不再被旧状态门禁拦截，并增加加载失败重试与卸载保护；智库正文预览改为限高可滚动，确认入库增加处理中状态和同步防重。影响面：`app` H5 壳、完整履历页/入口、智库页；不改接口、数据结构与服务端配额计算。
- **2026-07-13** · **军师反问结构化选项（提问即出可点选项卡）**：军师向用户提问时不再只靠正文追问——契约 `ChatReply` 新增 `asks?: ChatAsk[]`（`{q, options[]}`）；服务端 prompt 增设「提问选项协议」（常驻 stable 段保提示词缓存，访谈指令联动），模型在回复末尾附 ` ```ask ` JSON 块，`schema.extractAsks` 解析归一（q≤120 字、每题 2-4 选项、最多 4 题，JSON 非法也剥离防漏原文），gateway 所有 ChatReply 出口（chatComplete/流式 done/generateAdaptive/mock 兜底）统一过 `withAsks`；mock 访谈分支产出带选项三问供离线联调。前端 chat 页在「最后一条实质消息」为带 asks 的军师回复时渲染内联选项卡（其后出现用户消息/报告自然失效，历史消息不误激活）：单问题点选即发送、点「其他…」聚焦输入框；多问题每题一组选项 + 「其他…」内联自填，答完「发送回答」按 `问题 答案` 逐行合并发出（用户气泡补 `white-space: pre-line` 保行）；流式期间 `visibleStreamText` 隐藏尾部半截 ```ask 围栏，onChat 权威替换；选择草稿按消息索引挂靠 + 函数式更新防连点覆盖。影响面：`shared` 契约、`server` schema/gateway/mock（+askOptions 5 例单测，21/21 绿）、`app` chat 页与样式；不改数据库结构，H5 全链路实测（三问点选+其他自填+合并发送+选项卡失效）通过。：我的页与个人档案入口增加分包跳转失败反馈，导航防重锁命中时也显示等待提示；履历页修复首次读取完成后仍被旧 `ready=false` 状态拦截自动生成的问题，增加同步防重、卸载保护和加载失败可重试状态，错误继续走全局鉴权/网络处理。影响面：`app/pages/profile`、`app/packages/main/brief`、`app/packages/work/dossier`；不改接口和数据结构。
- **2026-07-13** · **智库剩余空间按整数 MB 展示**：空间额度卡改为“可用/总量”口径，剩余字节换算 MB 后向下取整；例如 200MB 总额度上传 20KB 后显示 `199/200MB`，避免通用字节格式四舍五入后仍误显 200MB。影响面：`app/pages/thinktank` 展示逻辑；不改服务端配额计算、接口和数据结构。
- **2026-07-13** · **智库确认处理中状态与限高预览**：确认入库增加同步防重锁和可见处理中状态，服务端切片/建索引期间锁定按钮、上传及阶段切换，完成真实刷新后再进入知识库；正文预览改为短文自适应、最高 300px 的纵向 `ScrollView`，长文在展开框内滑动。影响面：`app/pages/thinktank` 交互与样式；不改接口和数据结构。
- **2026-07-13** · **智库确认前文件核对闭环**：`OrganizeItem` 增加文件类型、名称来源和正文预览；新上传显示源文件名，历史源名丢失时从 Markdown 首标题生成明确标注的识别名，`growth` 等服务端分类 key 统一显示中文。整理完成与已优化列表均可逐份展开正文，空正文明确提示；确认改为按当前条目 ids 提交并增加二次确认，修复刷新后 `activeBatch` 丢失导致无法确认。影响面：`shared` 契约、`app` 智库/mock、`server` 整理管道；不改数据库结构。
- **2026-07-13** · **资料文件名全链路归一**：修复资料详情页仍显示 `tmp_`、资料库标题优先取「上传资料」占位名、mock 上传未保存源名的问题；列表、详情和整理管道统一优先有效 `fileName`，过滤微信临时路径及通用占位名，新上传 mock/server 均保留源文件名。影响面：`app` 资料库/资料详情/mock 上传、`server` 知识库响应与上传命名；不改数据结构。
- **2026-07-13** · **源文件名落库与整理阶段选中态增强**：上传链路只把客户端有效源文件名写入 `KnowledgeItem.fileName`，`tmp_`/`wxfile:` 等临时路径不再落库；已无法恢复源名的历史记录显示「待识别资料」或分类兜底。智库三段整理 tab 增加容器底色、强调色边框、选中文字和底部指示条。影响面：`app` 上传入口/资料库/智库页、`server` 知识库上传命名与单测；不改数据结构。
- **2026-07-13** · **资料库文件名与整理动线修正**：历史微信临时名（`tmp_`/`wxfile:`）在服务端管道、资料库列表/详情和智库页统一显示为可读兜底名，新上传继续保留原始文件名；案卷资产页新增「资料已接收 → 开始资料整理 → 待确认 → 确认入库」下一步引导，整理完成状态改为「待确认」，确认/同步动作补充明确按钮。影响面：`app` 智库与资料库页面、`server` 知识库展示响应与上传兼容、文件名单测；不改数据结构，历史数据库无需迁移。

- **2026-07-13** · **修复小程序对话页首次打开白屏**：真机/DevTools 复现并定位为 `packages/main/chat` 首屏两个动态 `style` 字段向 Taro 传入 `undefined`，微信运行时在 `finalizeInitialChildren` 执行 `undefined.toString()` 导致整页挂载失败；CSS 变量改为明确 `0px` 默认值，发送键无动态背景时改传空样式对象。影响小程序对话页首屏挂载，不改接口与数据结构；`build:weapp` + DevTools 实际进入对话页验证。
- **2026-07-13** · **打磨后续批次：白屏硬化 + 知识库整改 + 三项还债（主模型裁决 + Opus 多代理执行）**：
  - **① sessions 白屏防御性硬化（`5b01c2e`）**：用户报会话首页白屏；h5 Playwright 双态（未登录/已登录）×5 tab 共 10 组复现全部正常、pageerror 为零，循环 import/AsyncState/token 作用域（反编译 wxss 核实 `--z-*` 与 `--accent` 同在 `page{}` 块）/showLogin 循环/分包懒加载五嫌疑逐条排除。最可疑点=本轮把 Login（scroll-view 内 fixed 全屏层）与弹层 z-index 从字面量改 `var(--z-*)`，而库内已有「weapp 真机 page 级 token 链式引用不稳定」的文档化结论。裁决：**z-index 属性全库回退字面量（950/900）**，`--z-*` 定义保留作标尺并注明「weapp 端 z-index 请写字面量」；`--fs-*`/`--space-*` 等非布局关键 token 不动。⚠️ 后续定论：真实根因由 main `5a04fdc` 定位修复——对话页（chat）首屏 style 传 `undefined`（含本轮 Wave B 引入的 `--jump-bottom: undefined`）致 weapp `undefined.toString()` 挂载崩溃；本条 z-index 回退非根因，保留为防御性硬化。教训入库：**weapp 动态 style 字段严禁传 undefined**。
  - **② 知识库（资料库）四项整改（`3cc1bd6`，app+server）**：长文件名溢出——列表/详情标题、meta、chat `@引用` chip 补省略+断词；**上传原始文件名**——前端 `chooseMessageFile` 的 `file.name` 经 multipart `originalName` 透传，服务端新增 `sanitizeUploadName`（去路径分隔符/控制字符/超长截断保扩展名，7 例单测）后作展示名，老客户端缺字段回退旧行为，存储 key 维持 `randomUUID`（免重名免注入，未采用「时间戳+原名」方案）；**内容可查看**——根因是锦囊 tab 目录卡只显示「N 份」且不可点入，现在可点入逐份清单，knowledge 列表项重做为「原名+摘要+类型/大小/时间+解析状态徽章」（服务端 `KnowledgeDocRow` 补 `summary` 字段），详情正文支持展开全文+AsyncState 三态；**上传真进度/真取消（记债⑥清账）**——`uploadKnowledgeFile` 透出 UploadTask（`onProgress/onTask` 钩子，旧调用点兼容），chat/knowledge 上传显示真实百分比、取消调 `task.abort()` 真中止。
  - **③ 报告流失败语义收敛（记债⑩，`87e2bbd`）**：`degraded`（后端完整保底草案标记，免扣额度）与 Wave B 新加 ↻ 重试共用状态位导致「保底草案」与「生成中断请重试」两套话术并存。收敛为单一话术：有部分内容→trust 行「生成中断——已生成部分已保留，可点击重试补全」+ ↻（degraded 位保留供埋点）；完全无内容→不留半空报告卡，就地替换为普通错误气泡+重试（审核类错误不给重试）；restore 的中断报告同套话术+重试；「认可·去执行」guard 收紧为 `!degraded && !retryText`（须先补全再认可）。
  - **④ Sheet 基座抽取（记债②，`d9c9fd4`）**：新建 `components/Sheet`（visible/onClose/title/footer/maskClosable/onMaskClose/align/panelClassName），内聚弹层五要素（z-index **900 字面量**、遮罩 `rgba(22,25,29,.55)`、`sheet-rise`、`var(--r-lg)`、catchMove）+ `setOverlay` 桥接；PaySheet/OnboardSheet（遮罩关闭「置已看」语义经 `onMaskClose` 表达）/ExceptionSheet/AgentUnlock/Plans 五弹层迁入，视觉零回归；sweep 实收编 **5 处**漏网 overlay（工单 3 处 report 军令同步屏/profile 详情/thinktank 双 sheet + 额外发现 home 三势全解/studio 目标编辑——后者因键盘避让 transform 与入场动画冲突就地对齐五要素不迁基座）；全库无 `rgba(15,17,20)` 遮罩残留。h5 Playwright 实测 AgentUnlock 弹出/关闭计算样式与截图无断裂。
  - 全批次 app tsc/weapp/h5 三绿；**记债余额**：存量字号 token 迁移（codemod 分批）、chat 虚拟化（待长度分布数据）、Segmented 公共组件、Icon mask-image 方案、credits 分页（需服务端）、brandkit 硬编码色、a11y 语义推广。
- **2026-07-13** · **前端交互精细化打磨（四路并行审查 → 五波执行；方案 `[FABLE5]UX_POLISH_2026-07-13.md`）**：以「可用性硬伤 + 专业感一致性」为主，重构类大动作记债不做。
  - **① Wave A 基建（app.scss/共享组件）**：token 补层（`--fs-*`/`--space-*`/`--shadow-sm`/`--z-nav|sheet|full`、`--r-*`）；`--ink-3` 由 `#969BA1`(≈2.6:1) 提到 `#7E848B`(≈3.5:1) 改善对比度；按钮三态基类 `.btn/.btn-primary/.btn-ghost/.btn-danger`（48px/圆角 14px/active 按压/disabled），六个 Sheet 主次按钮迁入（Plans 40px→48px）；弹层五要素统一（`z-index=var(--z-sheet)=900`、遮罩 `rgba(22,25,29,.55)`、入场 `.sheet-rise`、圆角、catchMove）；`navTo()` 防重入导航工具（800ms 时间锁 + in-flight 锁，fail 回调释放）；`AsyncState` 三态组件；NextStepCard/PrescriptionStrip 接 accent 族 token 去 theme-blind + `:active` + 占位高度防位移；MarkdownText 走 memo/按 text 缓存。
  - **② Wave C 五 tab 页 + custom-tab-bar**：studio/thinktank/profile 补齐登录门（对齐 sessions/home）；三态落地（sessions 失败态可重试不再伪装空态、home/thinktank 骨架与重试）；跳转全量换 `navTo()` 防重入；触控热区透明外扩至 ≥44px；文案统一走 `REVIEW_TIME` 常量、去英文口吻（SKILL CENTER/深度 Skill → 「能力」）。
  - **③ Wave B chat·brief·settings**：滚动「贴底才跟随」单一策略（上滑停跟随 + 回到最新，聊天与报告两链路共用）；生成中发送键切「停止」接 abort；草稿 onBlur/useDidHide 持久化并回填；报告卡失败挂重试、history restore 下发 `saved` 真值防重复入库；SSE 错误改中文友好话术（raw 仅入日志）。
  - **④ Wave D work 分包 19 页**：report「同步为军令」in-flight 防抖禁用（防重复记账）；ledger/project 等吞错改错误态 + 重试、首屏 loading 防闪空态；`calc(100vh-魔法数)` 改 flex/动态头高、底栏补 `constant()/env()` 安全区回退；quickscan 套 themeClass、market 处方卡内联 hex → token；创建/加资料成功后再清空输入 + busy 防重。
  - **⑤ Wave E 终验（本次）**：双端 `build:weapp`/`build:h5` 联合编译通过（四波各自仅跑过 tsc，本轮补联合验证）；口径复查漏网就地修掉——`settings/sessions` showModal `confirmColor: #c0392b` → `#9C4A38`(=var(--danger)) 带注释、`credits.scss .cd-rd.neg` 硬编码 → `var(--danger)`、两处 Icon 烘焙 `#9C4A38` 补注释、mock `reminders.review` 与 reminders 页注释 `20:30` → `21:30`（走 REVIEW_TIME 口径）、chat/brief/community/bindings/knowledge-detail 十处裸 `Taro.navigateTo` 全量迁 `navTo()`；交叉冲突抽查（六 Sheet 按钮基类/遮罩/z-index、NextStepCard/PrescriptionStrip accent 族 token）无断裂。app tsc/weapp/h5 三绿。
- **2026-07-12** · **生产部署核销 `4ee133c`（admin 运营能力改造）**：备份 `/tmp/junshi-db-backup-20260712-025139.dump`(1.9M) → deploy-prod.sh（无 schema 变更，db push already in sync）→ 验证 health/deploy-version/服务 active/启动日志干净/新端点 GET 冒烟（overview 带 deltaPct、payments 结构完整、users 含 tokenUsed30d）/admin 静态资源已更新 全过。纯 server+admin 网页变更，**无需 weapp 发版，部署即全量生效**。⚠️ `.env EACCES` 瞬时告警**第三次复现**（prisma generate 阶段，自愈未阻塞）——已从「观察」升级为「立案排查」：deploy 脚本远端构建的 .env 归属/权限时序。另记：远端 DATABASE_URL 带 `?schema=public` 会使 pg_dump CLI 解析报错，备份时需剥离该参数（脚本可固化此处理）。
- **2026-07-12** · **Admin 运营能力改造（用户反馈「看不到用量/数据假/没运营动作」→ 评审+改造；主模型规划 + Opus 双代理执行，方案 `[FABLE5]ADMIN_OPS_PLAN.md`）**：
  - **① per-user 用量下钻**：`GET /admin/users/:id/usage`（月度额度 getQuotaState/套餐 getPlanStatus/30 天 token 全 SQL 聚合 byModel/byAgent/byDay 上海日历日/钻石流水 20/支付订单 10 尾 6 位脱敏/开通归因 10）；用户列表补 `tokenUsed30d`+`quotaRemaining`（批量 groupBy 无 N+1，-1 不限量/null 无钱包）。
  - **② 三个资金运营写端点（owner-only requireSuper + 审计 before/after）**：调整/按套餐重置月度 token 额度（复用 setQuota）、补发/扣减钻石（走 credits 服务、reason 必填存 `admin:` 前缀、扣减越界 400 拒绝）、延长套餐有效期（仅推 planExpiresAt=max(now,现值)+days，不动快照/锚点/钱包）。
  - **③ 假数据修正**：`/admin/overview` 删硬编码 trend 箭头，改近 7 天 vs 前 7 天真实环比（无前期数据→null 显示「—」）；「累计消耗（点）」正名「钻石消耗」；新增第 5 卡「30 天 Token 成本(¥)」。契约 `Overview.stats` 改形 `{t,v,deltaPct,sub}`（仅 admin 消费，已核实 app 无引用）。
  - **④ 支付订单可见**：`GET /admin/payments`（状态筛选/7-30-90 天/实收含 paid+applied/按日金额上海日历日）+ admin 新「订单」tab（纯只读，退款流程挂 backlog）。
  - **⑤ admin 前端**：用户详情顶部「用量与额度」块（额度 meter/30 天四格/byAgent·byModel 前 3/byDay 迷你分布不引图表库/三折叠流水）+ 运营动作确认弹窗（仅超管渲染，后端双重闸）；用户列表「已消耗 X 点」正名「钻石消耗」+ 30 天 Token 列；Token 榜 Top 用户点击下钻用户详情。金额统一后端回分、前端转元。
  - **明确不做（backlog）**：封禁（需 User 加列+双闸）、退款（需 refunded 态+微信退款 API）、admin 直改 planId（快照语义冲突）。server 532/532（+20）；admin lint:ui+build 绿。**纯代码+契约变更，无 schema 迁移**。
- **2026-07-12** · **生产部署核销 `a2c763c`（知识库可见性修复）**：备份 `/tmp/junshi-db-backup-20260712-022353.dump`(1.9M) → deploy-prod.sh（schema 无变更 already in sync）→ 验证 health/admin/deploy-version/服务 active/启动日志干净 全过。注意：远端 prisma generate 阶段的 `.env EACCES` 瞬时告警连续两次部署出现（不阻塞，疑似构建用户与 junshi 用户权限时序），下次部署若恶化需排查 deploy 脚本的 env 归属时序。**用户可见改动需 weapp 发版后生效。**
- **2026-07-11** · **知识库可见性修复（用户反馈「看不到上传了啥/整理成了啥」→ 诊断 7 断点全修；主模型规划 + Opus 执行）**：
  - **server**：批次逐份文件清单（`KnowledgeBatch.files`，原 select 层丢字段）+ 整理结果逐份分类/摘要回传（`OrganizeResult.items`，摘要本已写库未回传）+ 已优化区持久化数据源（`optimizedItems`，原为前端瞬态 state 切 tab 即失）+ 资料库透出 `stage`（staged 失败项如实 failed）；**深度整理 ¥39 差异化产出《资料整理报告》**（逐份 structuredMetered 精炼摘要·幂等跳过·失败不编造 + 5 节报告走 saveReportVersion 版本去重 + reserveQuota(0.3) 保守结算），原付费产出与免费仅差两字标题。
  - **app**：待整理批次改可展开逐份清单（状态徽章「已备好/在读/排队/读不出」+失败标红删重传）；整理结果改逐份归档表（文件→类目·摘要、重复合并标注、深度整理「查看整理报告」跳方案详情）；已优化区改 pipeline 持久数据源（刷新不丢、计数一致）；资料库列表/详情 stage 标注 + 待整理副文案 +解析退避轮询（2s→4s→8s，30s 上限+下拉刷新）。
  - **附带**：修 reviewLog 测试时区时间炸弹（根因=测试用本地 TZ 造数 vs 实现按上海日历，实现无 bug；注入时钟后 4 时区验证通过）。server 512/512、app tsc/h5 构建绿。
- **2026-07-11** · **生产部署核销 `5457bd9`（批次三全量）**：备份 `/tmp/junshi-db-backup-20260711-222749.dump`(1.3M) → deploy-prod.sh（db push 5 处纯加法过、未用 ACCEPT_DATA_LOSS）→ `seedBenchmarks.ts` 插 17 行基准占位（p50 空待运营回填，回填前不注入）→ 验证 health/agents 4+1/admin/deploy-version/服务 active 全过。**待办：weapp 发版（分包结构有变建议先真机回归）；运营录入 EcoTool appId（须同主体关联）与基准 p50 回填。**
- **2026-07-11** · **批次三·第二波（WO-08 admin 面 + D-3-3 健康度 + D-3-4 转图片 + D-3-7 前端 + 主包瘦身；主模型规划 + Opus 执行）**：
  - **① WO-08 行业基准库 admin 维护面**：CRUD + CSV 逐行导入 + 三行业占位种子（p50 留空「待运营核实」，空分位不注入、幂等 create-only 不覆盖运营真数）。
  - **② D-3-3 健康度估测框架**：月复盘落库挂钩、输入全服务端算好、空维强制 na 且不触达 LLM、同月幂等、落 `kpiJson.health`、月战报【健康度·军师估测】只读落库值（高/中/低水位、禁百分比、na→暂无法评估）。
  - **③ D-3-4 报告分享转图片（app）**：报告卡/方案库分享改品牌分享图（标题+首节核心结论+落款，无全文与敏感数字），发好友/存相册；移除复制链接，webview 自用保留。
  - **④ D-3-7 前端收口（app）**：处方 external 走 `navigateToMiniProgram`（缺 appId/非 weapp 降级）；开通归因 source/refId 三入口贯通（处方/锦囊 catalog/市场 market）。
  - **⑤ 主包瘦身（app）**：chat/brief/settings 迁 `packages/main` 分包 + preloadRule，主包 1120KB→992KB；15 处路由路径全量修正。
  - **⑥ WO-03 收尾**：`progressBriefing` streak<3 不注入准确率/命中率百分比。
  - **⑦ 卫生项**：bizMetric 填报校验（周一+行业模板 key）、journey 条件 updateMany 消竞态、记忆治理接口补 tenantId、prescription 注释对齐。
  - 合并终审：server 507/507、app tsc/weapp/h5 构建绿、admin lint:ui+build 绿。
- **2026-07-11** · **批次三·第一波（D-1 归因 + D-3-7 生态注册 + WO-14/12/11/10 收尾 + 文案 sweep；主模型规划 + Opus 执行）**：
  - **① D-1 开通来源归因**：新增 `ActivationEvent`（agent 解锁与 SKU 购买双写入点，SKU 异步支付经 `PaymentOrder.attrSource/attrRefId` 穿透回调落账）；admin 新增「处方漏斗」页（处方六态 × 开通来源双块对比，7/30/90 天）。
  - **② D-3-7 生态工具注册表（server）**：新增 `EcoTool`（appId/path 运营录入，种子不预置）；处方白名单扩为 enabled agents ∪ EcoTool，`Prescription.toolType` 落库归属；admin「生态工具」CRUD（启用强校验 appId）。
  - **③ WO-14 处方追踪闭环**：scheduler `prescription-followup-scan`（activated≥7 天幂等打标）+ 周复盘要效果话术 + 月战报【处方效果】块（线索占比服务端算、禁算口径）。
  - **④ WO-12 可开方工具表**：deliverable 生成路径注入工具菜单（最多开 3 条、表外不开），与落库白名单双保险；chat 路径不注入防带偏。
  - **⑤ WO-11 异议闭环收口**：`disputeNote/disputedAt` 进契约与列表回显（app 已有「有出入？」入口与标记）。
  - **⑥ WO-10 周报填报（app）**：执行页「本周经营数据」卡（行业模板动态字段、已填只读可改、周一归一）；未填报复盘旁轻提示。
  - **⑦ 文案 sweep（app）**：智库→锦囊、报告→方案（含报告库→方案库）、履历空态项目→案卷、「AI 创作发布」→军师语汇；F15 删智库假样例改真空态；ledger 命理措辞随 fortune 开关降级。
  - server 501/501（+16）；app tsc/build 绿；admin lint:ui+build 绿。**dev/prod 库需 db push 补 4 处纯加法（ActivationEvent/EcoTool/followupAt/attrSource）**。
- **2026-07-11** · **生产部署核销 `a060f7b`**：备份 `/tmp/junshi-db-backup-20260711-205252.dump`(1.3M) → deploy-prod.sh（db push 纯加法过、未用 ACCEPT_DATA_LOSS）→ `retireAgents.ts` 下架 intel/fund/model/org（enabled 余 general+4 顾问+5 创作型）→ 线上验证 health/agents 4+1/admin/deploy-version 全过。批次一（P0 五刀）+ 批次二（P1 七项 + D-8/10/11 + WO-09 端到端）自此全部上线。**weapp 端改动仍需微信 DevTools 发版方达真机**。
- **2026-07-11** · **全局复审批次二·第二波（P1-4/6 + D-8/10/11 + WO-09 前端；主模型规划 + Opus 子代理执行）**：
  - **① P1-4 时区计算集中化**：`clock.ts` 增 Asia/Shanghai 显式日历工具（Intl 固定 timeZone），全量替换 13 个服务 + 6 个路由的裸本地 getter——裸机部署时连续天数/推送时机/日限流不再随进程 TZ 漂移；例外仅 paipan.ts（lunar 库对象 API 与出生时刻构造，非「今天」派生）。
  - **② P1-6 上下文装配并发化**：`buildGenContext` 15+ 次串行 DB 改两批 `Promise.all`（并发取数、顺序拼装，注入块文本与顺序不变），新增 `$use` 查询计数防 N+1 回归测试（实测 ~38 次，上限 50）。
  - **③ D-10 复盘保底额度配置化**：`REVIEW_GRACE_PER_DAY` 2→默认 6，读 `FeatureFlag('review-grace').payload.perDay` 覆盖；admin 功能开关面支持数值配置（min/max 校验）；契约 `AdminFeatureFlag` 扩 kind/value/min/max/unit。
  - **④ D-11 复盘层级收敛日/周/月**：季/年/团队触发词在 `detectIntent` 降级 month 并注入军师引导话术，只产 month 层 ReviewLog、粘性落 `review:month`；枚举保留向后兼容。遗留：`/casefile/review` 直连 API 仍接受全层（前端无入口，暂不 clamp）。
  - **⑤ D-8 军师收编 4+1**：下架冗余顾问 intel/fund/model/org（`data/agents.ts` + 幂等 `scripts/retireAgents.ts`，prod 需 scp 后跑一次）；**创作型 agent 保留 enabled**——它们是处方 toolKey 白名单（=enabled agents）的供给方且属 D-1 保留货架 SKU，不在「顾问收编」范畴；已购用户对下架 agent 经 entitlements 天然豁免仍可对话。
  - **⑥ WO-09 前端接线（app）**：资料列表→新增详情分包页，`canAnalyze` 显示「生成经营体检」（军师过账文案）→ 跳报告详情；逐码友好错误（SKU_REQUIRED→fin-checkup PaySheet / 日限 / 非财务表 / 额度沿用全局）；补 `analyzeKnowledge` API 与确定性 mock，修 F7（knowledgeDetail mock 由 reject 改可用样例）。
  - 合并终审：服务端 485/485 全绿（+8 测试）、app tsc/build 绿、admin lint:ui+build 绿。
- **2026-07-11** · **全局复审批次二·第一波（P1-1/2/3/5/7 + WO-09 接线；主模型规划 + Opus 子代理执行）**：
  - **① P1-1 认可方案幂等化**：`recordDecisionFromAccept` 按 userId+方案指纹（title+主判断确定性拼出）去重——快路径无锁双检 + 慢路径用户级 `pg_advisory_xact_lock` 串行 check→seq→insert（顺带消灭并发不同方案撞 `(userId,seq)` 唯一键的旧竞态），重复 accept 不再重复记账污染决策准确率分母。
  - **② P1-3 structured() 计费口径**：新增 `structuredMetered()` 回传 `{data, attempts, live}`（attempts 调用前自增，超时/5xx 保守计入），`structuredBillTokens` 统一「成功定额 / 失败按 attempts 保守扣 / mock 零扣」，quickscan/brandKit/经营体检三个计费调用方接入——堵「已发生真实调用却 settle(0) 全额退款」的资损口子；原 `structured()` 变薄封装，非计费消费者零改动。
  - **③ WO-09 经营体检端到端接线（决策 A）**：`KnowledgeItem.analysisJson`（db push 纯加法）+ `POST /knowledge/:id/analyze`（canAnalyze=解析完成且财务关键词+数值≥6 启发式；fin-checkup 为解锁型 module SKU 走 `isModuleEnabled` 门禁非核销，未购 402；assertPlanActive + reserveQuota(0.3) + 日限 3 次 + 失败退款）；解析→派生指标全纯代码，LLM 仅产出行动条目（禁算口径），5 节报告数字全部来自 analysisJson、缺数写「表内未见」；归属 ops 经营参谋成版、内容哈希去重。契约 `KnowledgeDetail.canAnalyze` / `AnalyzeResult`。
  - **④ P1-7 测试库配置固化**：`server/.env.test` 入库（`node --env-file` 注入 junshi_test）+ pretest 自动 `prisma db push`，`.env` 指向 dev 库时 `npm test` 不再误碰 dev 数据；`.gitignore` 显式豁免。
  - **⑤ P1-2 战略账本入口解耦（app）**：profile 菜单加常驻「战略账本」行，与段位卡 `streak≥3‖usageDays≥14` 展示门控解耦（原 rank-card 入口保留），中期用户可稳定进入账本。
  - **⑥ P1-5 下一步卡数据源统一（app）**：战局页删本地手搓 nextStep 派生，改挂共享 `NextStepCard`（统一读 `/journey`），消除三 tab 指引互相矛盾；quickscan 空态导流保留。
  - 服务端 477/477 全绿（+11 测试）；app tsc/build 绿。**注意：本地 dev 库需跑一次 `npm run db:push` 补 `analysisJson` 列（纯加法）。**
- **2026-07-11** · **全局复审批次一（P0 五刀之四，见 `docs/[FABLE5]REVIEW_2026-07-11.md`；主模型规划 + Opus 子代理执行）**：
  - **① P0-3 三势研判拒绝捏造（前后端）**：前端删除战局页写死的默认三势卡（「行业上行/对手抢位/团队待整」75/45/35），`battleForces` 为空走 `force-empty` 空态卡引导对话（`app/src/pages/home/index.tsx`、mock 同步两态可走查）；服务端 `generateForces` 零档案不调 LLM/不落库返回 null，生产 LLM 失败不再把 `DEFAULT_FORCES` 写进 `forcesJson`（仅 `isAiTestMode` 保留确定性兜底），缺势用「待研判/先补档案」诚实占位（`server/src/services/forces.ts`、`routes/battle.ts` 空结果不烧每日刷新名额；battle 测试 +2）。
  - **② P0-5 报告卡「产出中」卡死残留**：`generateStream` H5/weapp 两条收尾路径在流正常结束但未收到 done/error 事件时补发一次 `onDone`（`finished` 标记防双发）；chat 页报告流加 `try/finally` 兜底强制解除 streaming（`app/src/services/streaming.ts`、`pages/chat/index.tsx`）。
  - **③ P0-1 品牌资产包生成补计费与门禁（资损）**：`POST /brand-kit/generate` 加 `assertPlanActive`（过期 403）+ `reserveQuota(0.3)` 预留→按 billable 结算/异常退款 + 每日 3 次限流（与 quickscan 同实现；多实例限流落 DB 为 P2-13 另一工单）（`server/src/routes/brandKit.ts`、`services/brandKit.ts` 回传 billable；brandKit 测试 +3：过期 403 / 额度空 402 / 失败全额退回）。
  - **④ P0-4 处方状态机单调化**：`advancePrescription` 按等级序 `proposed<seen<clicked<activated<used<verified` 用 `updateMany + status in 前置集合` 单语句条件推进（防读改竞态），重复/乱序埋点不再把高状态打回；新增 `dismissed` 独立终态（仅 proposed/seen 可作废）；`recordOutcome` 追加 outcome 但 status 不回退（prescription 测试 +2）。
  - **⑤ P0-2 命理开关三层补全（合规）**：命理端点（送你一卦 fate/preview、排盘 profile/bazi、命盘 profile/chart、天时日历/天命速写卡）在 fortune 关时统一 403 `FEATURE_DISABLED`（daily 战报不受约束）；`/me` 下发 `features.fortune`（契约 `Me.features` 必填）；前端隐藏全部命理入口（Picker 八字步骤/送你一卦/天时日历）且深链 403 友好降级；admin 新增「功能开关」面（`GET/PATCH /admin/flags`，关合规开关二次确认）。合规类开关直读 DB（TTL=0），消除多实例 60s 缓存窗口。服务端 466/466、三端 tsc、admin lint:ui 全绿（fortuneFlag 测试 +4）。
  - **⑥ P1-8 结论：无陈旧断言**——此前报告的 5 例失败测试系环境产物（dev 库 `junshi` schema 落后导致 `seedBaseline` 崩溃），对已迁移的 `junshi_test` 库全绿（462/462）。测试库纪律缺口记入 AGENTS §13。
- **2026-07-09** · **例行 QA：深度整理一次性凭据从不核销（资损）+ 上传体积前置校验与服务端限额不符**（`qa/routine/2026-07-09-deep-organize-consume-and-upload-limit` 分支）：
  - **① 深度整理（sku:deep-organize）付费凭据从未核销**：`deepOrganize()` 此前只判断 `UserModule` 存在，从不写回，导致同一笔 ¥39 购买可无限次调用 `POST /knowledge/deep-organize`（与 `applySkuGrant` 注释「记一次性服务凭据…后续核销」及 V7 计划文档「执行 → 核销一次性凭据」的设计矛盾）。改为**原子核销**：`updateMany({ enabled: true } → { enabled: false })` 返回 0 行即 402 `SKU_REQUIRED`，成功核销后才执行；若执行过程抛错（如批次不存在），best-effort 把凭据改回 `enabled: true` 允许用户重试，不白白吃掉已付费凭据。
  - **② 上传前置校验体积上限与服务端不符**：`app/src/services/uploadGuard.ts` 的 `MAX_UPLOAD_BYTES` 写死 30MB，而 `server/src/app.ts` 的 `@fastify/multipart` 硬限额一直是 20MB——22~29MB 的文件会被客户端放行、上传后却被服务端 413 拒绝，用户只看到一个通用错误提示、体验割裂。改为 20MB 与服务端保持一致。
  - **验证**：`knowledgePipeline.test.ts` 新增 2 例（同一凭据用过一次后第二批次 402、执行失败不核销允许重试）+ 原有 6 例，8/8 通过；全量 server 测试 455/455 通过、0 回归；`server tsc --noEmit` 0 错。影响面：server（`services/knowledgePipeline.ts`、`test/knowledgePipeline.test.ts`）+ app（`services/uploadGuard.ts`）。


- **2026-07-09** · **对话页新增「回到最新」浮层按钮**：`pages/chat` 监听聊天 ScrollView 距离底部的距离，用户上滑查看较早历史且离底部较远时显示右下浮层，点击复用回底逻辑快速回到最新消息；按钮避让输入区、引用行与键盘。影响面：app（`pages/chat`）+ AGENTS。

- **2026-07-09** · **修复对话 Markdown 松散有序列表编号全部显示为 1**：`MarkdownText` 解析层支持条目间空行且 marker 均为 `1.` 的模型常见写法，连续归组渲染为 1/2/3…；同时放宽编号列宽，避免两位数挤压正文。影响面：app（`components/MarkdownText`）+ AGENTS。

- **2026-07-09** · **V7 新版效果图对齐·实现（V7-03~V7-15，跳过 V7-01/02；tab 样式与菜单名 by-design 保持不动）**（`claude/ai-pilot-miniapp-tech-plan-5jzsfa` 分支）：按 `docs/[FABLE5]V7_EFFECT_ALIGN_PLAN.md` 落地。**后端全绿（449 例，0 回归，server+app tsc 0 错）**。
  - **schema 加法**：`Casefile.goalsJson`、`CasefileOrder +ownerName/dueAt(标签串)/etaMinutes/sourceQuote/stepsJson/metricsJson/actionType`、`KnowledgeItem +stage/bizCategory/batchId/dupOfId`、`User.inviteCode @unique`、`PaymentOrder.skuKey`，新表 `Sku/UserDataSource/UserModule/ServiceAssignment`（`prisma db push`）。
  - **V7-04** 三势结构化（`services/forces.ts`：structured() 产 level/结论/打法，strength 代码按 level 映射禁 AI 自算；落 `StrategicProfile.forcesJson.battle`；注入【战略档案】）+ `POST /forces/refresh`（限频 3/日）+ `POST /battle/commit`（认可判断一键：buildGenContext→generateDeliverable→acceptDeliverable→saveReportVersion，5 分钟幂等）。**V7-05** `acceptDeliverable` 升级 structured() 拆军令 + 启发式确定性兜底（owner=称呼、actionType 关键词映射）+ 军令详情页。**V7-10** `PUT /casefile/goals` + accept 抽取（抽不出留空不编造）+ 注入。**V7-06** 智库三段管道（staging→optimized→confirmed；staged 上传不切片嵌入、对检索不可见，confirm 才 embed；`data/bizCategories.ts` 8 类 + organize 去重/分类 + 免费额度 30 份/200MB + deep-organize 402 占位）。**V7-07** `UserDataSource` 状态机 + 上传替代/预约授权（广告/CRM 不做假授权）。**V7-08** `data/modules.ts` 10 能力目录下沉 + `UserModule` + tier 分流启用（free/credits/sku/member）。**V7-11** scheduler 09:00 军令 + 周五周复盘 job + `GET /reminders`。**V7-12** `Sku` 单次付费（复用 `markPaidAndApply` 幂等，按 skuKey 分流发放 module/service/storage 权益）+ 对外「算力」文案统一（💎 图标保留）。**V7-13** 邀请码惰性生成 + `ServiceAssignment` + 档案工作台（bizCategory 真实计数）。**V7-14** `GET /search` 四域聚合（知识仅 confirmed，staging 隔离）。**V7-15** `GET /sessions` unreadCount + `role='system'` sys-card。
  - **前端**：全局弹层三件套（PaySheet 台账式/ExceptionSheet 四格/OnboardSheet 4 步 + uploadGuard）、战局三势真渲染 + 认可 CTA 三态、执行军令 meta chips + 军令详情页 + 目标阶梯编辑、我的账户卡 + 档案工作台 + 提醒页、对话跨域搜索 + 未读数、智库四面板重做（管道/数据源/能力/报告）。api/mock 严格 lockstep，SSOT 契约先行。
  - 影响面：server（schema +9 列 +4 表、多路由、forces/casefile/knowledgePipeline/modules/dataSources/reminders/community/sku/collab 服务、context+schema 注入）+ shared/contracts + app（services/api·mock·dossier、5 tab + 3 全局组件 + command/reminders 分包页）。**未含**：真机回归走查、admin 端 SKU/服务分配可视化、真实 OAuth 数据源、第 7 位军师·明止 agent（按 D-9 不落地）。

- **2026-07-09** · **V7 新版效果图对齐技术迭代方案·设计文档（设计先行，不动代码）**（`claude/ai-pilot-miniapp-tech-plan-5jzsfa` 分支）：新增 `docs/[FABLE5]V7_EFFECT_ALIGN_PLAN.md`——对照业务方新版原型 `ai-pilot-temp/design/junshi-miniapp-effect.html`（深绿+宋体重构版）与现有前后端全量盘点后的 gap 分析与执行规格。第一部分（给人看）：一句话结论「换壳+补三块地基」、差距地图（A 视觉/B 前端/C 后端建模/D 拍板 四级）、4 批次 15 工单策略、9 个产品拍板点（tab 命名/积分去留/算力名词统一/数据源 OAuth 范围等，均带建议默认值）；第二部分（给 coding agent）：V7-01~V7-15 工单（契约/schema/端点/前端改动点/验收标准/依赖图），核心新增建模=智库三段整理管道（KnowledgeItem.stage 生命周期）、三势结构化（ForceView + POST /battle/commit）、军令字段扩展、UserDataSource/UserModule/Sku/ServiceAssignment 四张新表、跨域搜索。影响面：docs only。

- **2026-07-08** · **上线后 QA 三修：初诊后首页刷新 + 初诊复用档案不重复问 + 对话未读信号**（`refactor/structured-output` 分支）：
  - **① 首页初诊卡重复**：home「下一步」卡接服务端 `/journey`（`useDidShow` 刷新）——初诊后 journey new→scanned，卡片变「进参谋室继续诊断」，不再重复「开始初诊」。
  - **② 初诊与注册引导重复问行业/阶段**：注册入场 Picker 已收 `Profile.industry/stage`；速诊页进来 `api.getProfile()` 预填并折叠行业/阶段（「来自你的档案·重新选」），用户只补「最痛的一件事」。纯前端。
  - **③ 对话返回即终止 → 后台异步 + 未读**：核实服务端**本就不因客户端断开中止生成、AI 回复完整落库**（缺的只是未读信号）。`Session +lastReadAt`（加法列）；`GET /sessions` 算 `hasUnread`（最后一条是 AI 回复且晚于 lastReadAt）；`GET /sessions/:id` 打开即置已读；`send()` 加 socket 已关守卫（防 write-after-end 中断落库）；契约 `SessionItem.hasUnread`；列表页军师行/总军师行加未读红点。
  **验证**：`unread.test.ts`（回复后未读 → 打开清除）全绿；全量 376 例 0 回归；`app tsc` 零错 + `npm run build:weapp` 编译成功。影响面：server(schema +lastReadAt、sessions 路由) + shared/contracts + app(home/quickscan/sessions)。**未含**：回复在当前会话页 live 收到后离开会短暂显未读（重进即清，MVP 可接受）；历史会话行红点。

- **2026-07-08** · **WO-15 生态统一账户与跨产品结算·设计文档（设计先行）**（`refactor/structured-output` 分支）：新增 `docs/ECOSYSTEM_ACCOUNT_DESIGN.md`——生态第二产品立项蓝图，回答身份（手机号+unionid 单库多产品共用 `User`）/钱包（`CreditLedger` 加 `product` 字段、单库事务跨产品扣费）/权益互通（套餐附赠、处方 activate 跨产品支付回调复用 `PaymentOrder` 幂等）/数据授权（service token + `user_grant` 表 + BrandKit export 签名 TTL 1h）/风险（单库 schema 耦合边界、unionid 同主体依赖、拆分触发线）+ 落地顺序。影响面：docs only。**至此 FABLE5 加法路线图 WO-01~15 全部工单落核心**（多个 admin/前端/注入子项按各条 CHANGELOG「未含」列为后续）。

- **2026-07-08** · **WO-09 经营体检·财务解析引擎（`structured()` 消费者 + 纯派生）**（`refactor/structured-output` 分支，未部署）：知识库分析产品化的分析核。`services/finParse`：`FinancialsSchema`（Zod：periods/revenue/cogs/expenses/cash，缺失容错空数组）+ `parseFinancials`（走统一 `structured()` 从财务表文本抽取，无 provider → null）+ `deriveMetrics`（**纯代码算** 毛利率/费用率/现金净流，不交给 LLM）+ `finReportSections`（经营体检 5 段：收入结构｜成本与毛利｜费用异动｜现金流信号｜三个最该动手的地方，数字全部来自结构化数据、禁推算）。**验证**：`finParse.test.ts` 3 例（派生指标算对、5 段骨架 + 现金为负告警、schema 缺字段容错）全绿；`tsc` 0 错；全量 375 例、0 回归。影响面：server（services/finParse 新增，standalone 零改存量）。**未含**（wiring 后续）：`KnowledgeItem.analysisJson` 落库、`POST /knowledge/:id/analyze` 端点 + saveReport 成版、资料卡「生成经营体检」按钮、战局页体检引用。

- **2026-07-08** · **WO-04 复盘周/月账本聚合（修 A-4「月复盘 LLM 现编」）**（`refactor/structured-output` 分支，未部署）：`recordReview` 从「仅 day 层快照」升为**期聚合**——week=本周一 → 今天、month=当月 1 号 → 今天，覆盖区间内 CasefileOrder(完成/对齐) + CasefileMetric(线索/咨询/成交)求和，落 `ReviewLog.metricsJson`（加法列）+ date=期起始（周一/月一号）。`reviewBriefing` 追加「最近月报（线索/咨询/成交/军令）」——月复盘对账素材由系统求和、非 LLM 现编。**day 层行为不变**。**验证**：`reviewPeriod.test.ts`（月复盘聚合当月三数 → month 行 metricsJson + 注入月报块）全绿；`tsc` 0 错；全量 372 例、0 回归（day 层既有复盘测试未破坏）。影响面：server（schema ReviewLog +metricsJson、reviewLog.recordReview 期聚合 + reviewBriefing）。**未含**：季/年/团队降级到月度线、执行页月战报按钮、军师收编 4 科室。

- **2026-07-08** · **WO-10 结构化经营周报数（报什么就能对比什么）**（`refactor/structured-output` 分支，未部署）：手工报数升级为行业模板化周报，形成连续序列供军师对比。新增 `BizMetricWeekly` 模型（weekStart + metricsJson，`@@unique([userId,weekStart])`）。`services/bizMetric`：`metricTemplate`（按行业返回可报 metricKey，与基准库对齐）+ `upsertWeek` + `series` + `bizMetricBlock`（本周实报 + **与行业中位 p50 的差由服务端算**，如「复购率 31%，低于行业中位 14%」）。`routes/bizMetrics`：`GET /biz-metrics/template`、`PUT /biz-metrics/:weekStart`、`GET /biz-metrics`。注入【经营序列】块（context + schema，benchmarkLine 同款）。**验证**：`bizMetric.test.ts` 2 例（模板/填报/序列/注入含差、非法 weekStart 400）全绿；`tsc` 0 错；全量 371 例、0 回归。影响面：server（schema +BizMetricWeekly、services/bizMetric + routes/bizMetrics 新增 + app 注册、context + llm/schema 注入）。**未含**：前端周复盘填报表单（动态渲染 template）+ 契约、多周趋势/连续下行提示、周五要数 modeLine。

- **2026-07-08** · **WO-08 行业基准库·注入层（「咨询与聊天的分界线」）**（`refactor/structured-output` 分支，未部署）：审计称基准数据是咨询与聊天的分界线。新增 `IndustryBenchmark` 模型（industry/revenueBand/metricKey + p25/p50/p75 + note/source/enabled，`@@unique([industry,revenueBand,metricKey])`）。`services/benchmark.benchmarkBlock`：取用户行业下 enabled 且 **p50 非空** 的指标 → 「复购率：行业中位 45%（P25 30% / P75 60%）」，**宁缺勿假**（p50 空不注入）；数字铁律「本块没有的指标不得引用行业数据、不得自行推算」。`context.ts` 装配 `benchmarkLine` → `schema.ts` 注入块（decisionLine 同款位置）。顺带修 `test/helpers.cleanBusiness` 重置本轮新增表（user_journey/prescription/brand_kit/feature_flag/industry_benchmark）。**验证**：`benchmark.test.ts` 2 例（有 p50 注入含分位、p50 空 / 无行业不注入）全绿；`tsc` 0 错；全量 369 例、0 回归。影响面：server（schema +IndustryBenchmark、services/benchmark 新增、context.ts + llm/schema 注入、test/helpers）。**未含**：admin 基准 CRUD + CSV 导入、运营种子（p50 待运营核实）、废弃 industryPacks 静态基准。

- **2026-07-08** · **WO-05 命理功能开关·注入层（合规前置，一键降级）**（`refactor/structured-output` 分支，未部署）：合规 P0——命理可一键降级为经营节奏话术。新增 `FeatureFlag` 模型（id=flag key，如 'fortune'）；`services/featureFlag.ts`：`isFeatureEnabled`（60s 内存缓存）+ `setFeatureFlag`（清缓存）。`context.ts`：fortune 关闭 → 天势降级为禁令（不注入命盘、禁八字/命格/流月术语），复用既有「不信命理」opt-out 口径。**验证**：`featureFlag.test.ts`（默认开 → 关闭后 isEnabled=false 且 `buildGenContext` 的 tianshiLine 变禁令而非命盘）全绿；`tsc` 0 错；**全量 367 例、0 回归（context.ts 热路径未破坏）**。影响面：server（schema +FeatureFlag、services/featureFlag 新增、context.ts 天势门槛）。**未含**（三层开关另两层）：路由层（fate/calendar 端点 403）、前端层（/me `features.fortune` + 命理 UI 条件渲染）、admin 开关页。

- **2026-07-08** · **WO-11 账本异议流（决策/天机「有出入」→ 复盘带出确认）**（`refactor/structured-output` 分支，未部署）：账本页（批次C 已做）之上补异议闭环。`DecisionLog`/`ProphecyLog` 各加 `disputeNote/disputedAt`（加法列）；`disputeDecision/disputeProphecy` 服务 + `PATCH /decisions/:id`、`PATCH /prophecies/:id`（body `{dispute}`，**不改状态**——异议不直接改判，复盘时军师带出确认后再走既有验证更新）；decision/prophecy briefing 注入块追加「用户有异议（复盘时先确认）」标注（数字铁律口径不变）。**验证**：`dispute.test.ts` 2 例（决策/预言异议 → 账本块含异议 + 空 400 + 不存在 404）全绿；`tsc` 0 错；全量 366 例、0 回归。影响面：server（schema 2 加法列、decisionLog/prophecyLog service + briefing、decisions/prophecies routes）。**未含**：前端账本页「有出入？」入口（drop-in PATCH 调用）。

- **2026-07-08** · **WO-12 处方生成端（军师出方案时经 emit_deliverable 携带处方，闭合「生成 → 落库」）**（`refactor/structured-output` 分支，未部署）：处方引擎最后一块——让 AI 真正开方。`DELIVERABLE_TOOL`(emit_deliverable) schema 加可选 `prescriptions` 数组（问题/打法/toolKey，最多 3 条，指引「从【可开方工具表】选，表外不写、不需要不填」）；`schema.normalizePrescriptions` 归一化；claude/openai **全部 5 处报告构造点**（Deliverable / DeliverableWithTools / Adaptive）透传 prescriptions；provider mock 报告携带一条白名单内样例（toolKey=growth），mock/H5 全链路可走通。**安全**：toolKey 白名单过滤在落库（`persistPrescriptions`）做——生成端即使模型乱写也被服务端拦，故无需先注入白名单即安全（注入块提准确率，留作后续）。**验证**：`prescription.test.ts` 新增生成端例（出方案 → `deliverable.prescriptions` 含 growth）全绿；`tsc` 0 错；**全量 `npm test` 364 例、0 回归（生成核心未破坏，stash 对照 clean tree 同 5 例 pre-existing）**。影响面：server（`llm/schema` DELIVERABLE_TOOL + helper、`providers/claude`+`openai` 各报告构造点、`providers/mock`）。**未含**：上下文注入【可开方工具表】（提准确率）、漏斗报表 E-5。

- **2026-07-08** · **WO-12 处方落地页（军令处方条 → market 展示开方上下文 + 开通埋点，收口转化动线）**（`refactor/structured-output` 分支，未部署）：market 页读 `from=prescription&pid`：展示「军师为『{问题}』开出 + 打法」上下文条 + 曝光(seen)埋点；「开通完成·回执行」→ activated 埋点 + 返回。至此处方转化动线前端闭环：军令条(clicked) → 落地页(seen) → 开通(activated)。**验证**：`app tsc` 零错、`npm run build:weapp` 编译成功。影响面：app（market/index +pid 处理，内联样式单文件改）。**未含**：LLM 生成处方（deliverable 生成经 `structured()` 从白名单产出）、漏斗报表 E-5、真实购买流对接 activate。

- **2026-07-08** · **WO-13 品牌资产包·前端（三段卡片页 + 主公菜单入口，收口 WO-13 端到端）**（`refactor/structured-output` 分支，未部署）：新增 `packages/work/brandkit` 分包页——IP 人设 / 话术库 / 视觉调性三段卡片 + 生成/重生成 + 确认无误；`api.ts` 加 `brandKit()/generateBrandKit()/approveBrandKit()` + `mock.ts` 确定性样例；`app.config` 注册分包；主公(profile)菜单加「我的品牌资产」入口。**验证**：`app tsc` 我方零错、`npm run build:weapp` 编译成功。影响面：app（packages/work/brandkit 新增 + api/mock/app.config/profile）。

- **2026-07-08** · **WO-14 成果回流·服务端（处方效果回填 → used/verified 闭环）**（`refactor/structured-output` 分支，未部署）：生态引流下半场——处方开通后回填效果，让「处方有效」可验证。`services/prescription.recordOutcome` + `POST /prescriptions/:id/outcome`（body `{period, metrics:{posts,leads,gmv}, note}`）：追加到 `Prescription.outcomeJson`、首期 → used、连续 ≥2 期有正指标 → verified、落 firstUsedAt；静态段 `outcome` 路由优先于 `:action`。复用现有 `outcomeJson` 字段，无 schema 变更。**验证**：`prescription.test.ts` 新增 WO-14 例（首期 used → 二期 verified → 不存在 404）全绿；全量 363 例、0 回归。影响面：server（prescription service + route）。**未含**：月战报注入【处方效果】块 + 周复盘要数 `modeLine`（属复盘注入）、activated 7 天 scheduler 追踪。

- **2026-07-08** · **WO-13 品牌资产包·服务端（档案 → 数字人/短剧的预填输入）**（`refactor/structured-output` 分支，未部署）：审计点名「生态产品碾压外部竞品的唯一结构性优势」。新增 `BrandKit` 模型（personaJson/voiceJson/themeJson + version + approvedAt）。`services/brandKit.ts`：从战略档案 + 企业档案组装输入，走统一 `structured()`（Zod 三段：人设/话术/调性）生成，无 provider → 确定性模板；**生成门槛 journey ∈ {executing, reviewing}**（没方案就没定位 → 403 `BRANDKIT_LOCKED`）；重生成 version+1 且清 approved。`routes/brandKit.ts`：`POST /brand-kit/generate`、`GET /brand-kit`、`POST /brand-kit/approve`（生态产品只读 approved 的包）。契约 `BrandKitView/Persona/Voice/Theme` 进 shared。复用 `structured()`(重构①) + journey stage(WO-07) 双地基。**验证**：`test/brandKit.test.ts`（未到执行 403 → 认可进 executing → 三段齐全 → 确认 approved → 重生成 v2 清确认）全绿；`tsc` 0 错；全量 362 例、0 回归。影响面：server（schema +BrandKit、services/routes brandKit 新增 + app 注册）+ shared/contracts。**未含**：前端三段卡展示页；`GET /brand-kit/export?token=`（签名 TTL 1h 跨产品预填，属 WO-15 生态账户）。

- **2026-07-08** · **WO-12 处方引擎·前端处方条（军令页可见）**（`refactor/structured-output` 分支，未部署）：`components/PrescriptionStrip` 自取 `api.prescriptions()`，在军令(执行)页渲染「⚡ 军师为『{问题}』配了工具」，点击 = clicked 埋点 + 跳 market 落地页（`from=prescription&pid`）；已开通/dismissed 不显示，无处方不渲染。`api.ts` 加 `prescriptions()/prescriptionAction()` + `mock.ts` 样例；契约 re-export。**验证**：`app tsc` 我方零错、`npm run build:weapp` 编译成功。影响面：app（components/PrescriptionStrip 新增 + api/mock/studio）。**未含**：market 落地页读 pid 展示处方上下文 + activate 回调、方案详情处方汇总、漏斗报表（后续）。

- **2026-07-08** · **WO-12 处方引擎·服务端首刀（诊断结论 → 生态工具的结构化桥）**（`refactor/structured-output` 分支，未部署）：生态引流从「货架」转「处方」的地基。新增 `Prescription` 模型（问题/打法/toolKey + 状态机 proposed→seen→clicked→activated→used→verified|dismissed + 各阶段时间戳）。`services/prescription.ts`：`toolWhitelist`（启用 `Agent.key` 白名单——LLM 只能点菜，表外 toolKey 丢弃 + 审计）+ `persistPrescriptions`（认可方案时从 `deliverable.prescriptions` 落库：白名单过滤 + 同案卷同工具去重 + 挂案卷，最多 3 条）+ `advancePrescription`（seen/clicked/activated 埋点）+ `listPrescriptions`。`routes/prescriptions.ts`：`GET /prescriptions`、`POST /prescriptions/:id/:action`。认可方案（casefiles accept）新增 fire-safe 落处方。契约 `DeliverablePrescription`（+ `Deliverable.prescriptions?`）/`PrescriptionView` 进 shared。复用 WO-07：处方挂在「认可=executing」的信任峰值上。**验证**：`test/prescription.test.ts` 2 例（白名单内落库+表外丢弃+点击埋点；空处方不落+动作 400+404）全绿；`tsc` 0 错；全量 `npm test` 361 例、0 回归（同 5 例 pre-existing）。影响面：server（schema +Prescription、services/routes prescription 新增 + app 注册、casefiles accept +1）+ shared/contracts。**未含**（下一步）：LLM 生成处方（deliverable 生成经 `structured()` 从【可开方工具表】产出 prescriptions[]）、军令卡挂载/market 落地页/漏斗报表（E-5）、外部产品 toolType=external。

- **2026-07-08** · **WO-07 journey·前端 NextStepCard（接 `/journey`，收口 WO-07）**（`refactor/structured-output` 分支，未部署）：`components/NextStepCard` 自取 `api.journey()`、只渲染服务端派生的 `nextStep`（route `chat`/`studio`/分包路径 → 对应 navigateTo/switchTab），无 nextStep 不渲染；挂执行页（studio）头部与卡组之间。`api.ts` 加 `journey()` + `mock.ts` 确定性样例（按档案给 new/diagnosing）；契约 re-export。**验证**：`app tsc` 我方文件零错、`npm run build:weapp` 编译成功。影响面：app（components/NextStepCard 新增 + api/mock/studio）。**未含**：home（现有本地 nextStep 占位）/ sessions 顶部挂同组件（drop-in `<NextStepCard/>`，后续）。

- **2026-07-08** · **WO-07 用户 journey 状态机·服务端（重构③，借鉴 LangGraph StateGraph 思想）**（`refactor/structured-output` 分支，未部署）：全 tab「下一步」主线的服务端地基。新增 `UserJourney` 模型（stage `new→scanned→diagnosing→plan_ready→executing→reviewing` + quickScanAt/planAcceptedAt/firstReviewAt；diagRound 仍以 StrategicProfile 为真源）；`services/journey.ts` 约百行领域状态机——**声明式 TRANSITIONS 表**（事件 × 允许起始态 → 目标态 + 落时间戳，无效态触发即忽略）+ `applyJourneyEvent`（内部吞错，fire 安全）+ **纯函数 `deriveNextStep`**（stage + 当日信号 → 下一步卡）+ `getJourneyView`。`GET /journey` 返回 `{stage, diagRound, nextStep}`。事件在 4 处以 `await import()` 反向 fire（防环 + 保序 + 吞错不阻断宿主）：速诊完成→scanned、诊断推进(`bumpDiagRound`)→diagnosing、认可方案→executing、首次日复盘→reviewing。契约 `JourneyView/JourneyStage/JourneyNextStep` 进 shared。**验证**：`test/journey.test.ts` 9 例（`deriveNextStep` 8 纯分支 + 注册→速诊→scanned 端到端）全绿；`tsc` 0 错；全量 `npm test` 359 例、我方 0 回归（同 5 例 pre-existing 无关失败）。影响面：server（schema +UserJourney、services/journey + routes/journey 新增 + app 注册、casefiles/reviewLog/strategicProfile 各加一行 fire）+ shared/contracts。**未含**（下一步）：前端 NextStepCard 接 `/journey`（home 现有本地 nextStep 占位可平滑替换）+ 挂 3 tab 顶部。

- **2026-07-08** · **WO-06 速诊·前端分包页（PR-B2，收口 WO-06）**（`refactor/structured-output` 分支，未部署）：新增 `packages/work/quickscan` 分包页——3 问表单（行业 / 阶段·营收段复用 `/survey` 选项 + 最痛的事自由文本）→ `api.quickScan` → 初诊卡（主要矛盾 / 军师判断 / 今天做的一件事），`useShareAppMessage` 原生分享 +「进参谋室聊 6 轮」CTA。`api.ts` 加 `quickScan` + `mock.ts` 确定性样例（含建档回填同口径）；`app.config.ts` 注册分包；契约 `QuickScanRequest/Result` re-export。WO-03 冷启动空态 CTA（home `goQuickScan`）由「跳对话预填开场语」翻为跳速诊页（emptyStates 早留的接口）。**验证**：`app tsc` 我方文件零错；`npm run build:weapp` 编译成功。影响面：app（packages/work/quickscan 新增 + api/mock/app.config/home）。**未含**（后续）：HTML 分享卡 `cardHtml` quickscan + `/cards/quickscan`（weapp 原生分享已覆盖主链路，cardUrl 暂 null）；对话 tab 顶部常驻入口。

- **2026-07-08** · **WO-06 速诊·服务端引擎（PR-B，`structured()` 首个计费路径消费者）**（`refactor/structured-output` 分支，未部署；前端页/分享卡待 PR-B2）：3 问速诊（行业 + 年营收段 + 最痛的一件事）→ 初诊卡（主要矛盾 / 军师判断 / 今天能做的一件事），替代「送你一卦」承担获客。新增 `POST /api/quickscan`（`routes/quickscan.ts` + `services/quickscan.ts`）：① LLM 走统一 `structured()`（Zod 三字段强约束），无 provider → 确定性模板兜底；② 每用户每日 3 次限流（`cache.ts`）；③ token 轴 metered ratio=0.3 + **grace:'quickscan' 每日 1 次保底**（额度耗尽仍放行首次，获客不拦）；④ 速诊即建档——`Profile.industry/stage/pain`「空则回填、不覆盖」（revenueBand→stage）。`tokenQuota.reserveQuota` 的 grace 从单一 `'review'`（每日 2）扩为**按类别独立配额**（`GraceKind='review'|'quickscan'`，`payloadJson.kind` 过滤计数，review 行为不变）。契约 `QuickScanRequest/Result` 进 shared（cardUrl 暂 null）。**验证**：新增 `test/quickscan.test.ts` 4 例（出卡+回填 / 不覆盖 / 限流 429 / 零额度 grace 1 次后 402）全绿；grace 改动跑 `quotaGrace.test.ts` 回归全绿；**全量 `npm test` 350 例、我方 0 回归**（5 例 pre-existing 失败——#89 断言 general 载 V6.0 全文=批次A 已改名 V1.0、#35/#124=批次C 已改 n≥5 口径、#14 送你一卦、#84 注入 e2e——stash 对照 clean tree 同样失败，与本次无关）。影响面：server（routes/services/quickscan 新增 + app.ts 注册 + tokenQuota grace 扩类别）+ shared/contracts。**未含**（PR-B2/后续）：前端分包页 + api.ts/mock.ts、分享卡 cardHtml+publishCard、`UserJourney.quickScanAt` 打点（WO-07）。

- **2026-07-08** · **重构①·结构化输出统一原语 `structured()`（借鉴 Vercel AI SDK generateObject / Spring AI StructuredOutputConverter）**（`refactor/structured-output` 分支，未部署）：针对「LLM 调用层手写脆弱、辅助抽取六份雷同正则副本」的架构债起步。`llm/gateway.ts` 新增 `structured(zodSchema, {system,user})` 统一原语——Zod schema 同时充当 **运行时校验 + TS 返回类型 + 归一化(transform)** 的单一真源；抠 JSON/校验失败自动把错误回喂、只修复一轮；无真实 provider（测试/mock）或异常一律返回 null（绝不伪造，沿用 `extractInsights`/`completeJson` 口径）。纯逻辑（抠 JSON + 校验）拆到导出的 `coerceJson`，可零 I/O 单测。首刀移植 `extractProphecies`：原「`rawJson` 正则 + 手写 filter/map/slice + dueDate 校验」约 30 行 → `ProphecyResult` schema + 一行调用，**行为等价**（逐条容错、空 prophecy 丢弃、dueDate 归一为 null、最多 2 条、mock 返空）。顺带把 `rawJson` 抽出 `rawText`（DRY，供 structured 复用；rawJson 行为不变）。这是「LLM 编排层借鉴开源框架思想」重构线第 1 步，也为 FABLE5 加法批次的结构化抽取（WO-06 速诊 / WO-09 finParse / WO-12 处方）铺底座。**验证**：新增 `server/test/structured.test.ts` 9 例全绿（8 纯逻辑 + 1「mock 不伪造」安全性质）；既有 DB-free llm 层测试 28 例全绿（`rawJson→rawText` 回归）；`tsc` 我方文件零错（仅遗留 `paipan` 缺包的 env 噪声）。影响面：server（`llm/gateway.ts` 纯新增 + `extractProphecies` 内部重构，对外签名/行为不变）+ test；无 schema / 无契约 / 无前端改动。

- **2026-07-07** · **批次C 账本闭环 + 完整履历自动生成 + 放宽长度上限**：
  - **批次C 账本闭环（F-8/P-2）**（server 待部署无 schema / 账本页待发版）：服务端账本(决策/天机/段位)全建好但 App 够不到→条目永 pending→比率 null→段位不可达。新增 `packages/work/ledger` 页(决策账本/天机账本 双 tab + 待验证条目点验证，调既有 verify 路由)；`decisionStats/prophecyStats` 加 **n≥5 才出比率**(原 >0 即出，1 条 100% 直接喂晋升)+ briefing「先攒够 5 条」口径；Decision/Prophecy View/Stats/Ledger 进 contracts；api+mock 同口径；profile 段位卡可点进账本。H5 实测：4 条验证显「先打满5条」、第5条切「准确率80%」。
  - **完整履历自动生成**（`f8ee2cc`，前端待发版）：进详情无缓存+资料够(maturity≠empty)→自动立档，免手动点。
  - **放宽长度上限**（`816cda1`，✅ 已部署 prod）：对话回复 800→4000、报告 2600→8000、输入框 500→2000；对话不再半句截断（回复上限服务端已生效，输入框待发版）。

- **2026-07-07** · **L-6 三势真数据化 + tab 页顶部上移**（三势后端 ✅ 已部署 prod `deploy-prod.sh` SHA 2114b00：migrate diff 预检确认仅 `strategic_profile ADD COLUMN forcesJson`、零 DROP，db push + 构建 + 重启健康、forcesJson 列已验在；UI 纯前端 + 前端展示待 weapp 发版）：
  - **三势真数据化**：军情页 市势/人势 原静态「发起判断」→ 结构化研判结论。`StrategicProfile.forcesJson`（加法列，{shishi/renshi:{verdict:攻/守/等/撤,note}}）；`strategicProfile.extractForceVerdict`（认可「市势/人势研判」时 LLM 提炼 verdict+note、关键词兜底、只用报告真实判断）+ `upsertForce`/`loadForces`；`/casefile/accept` 收 `force` 参数；`understanding.forces` 带出 /me；home 卡回显「守 · 一句话」+ 攻/守/等/撤 配色徽。天势继续走命盘 monthlyOutlook。契约 + mock 同口径。
  - **UI 顶部上移**：tab 页头部从「顶到胶囊底 + 64px 标题行」改为进胶囊带（nav-inset 到胶囊 top，下发 `--cap-right` 让右侧操作按钮避让胶囊，tab-page-head 64→52），回收顶部约 50px，每屏更饱满。5 个 tab 页统一。
  - 影响面：server(schema/strategicProfile/casefiles/understanding) + shared/contracts + app(dossier/chat/home/mock + Screen/5 tab 页 scss) + docs。

- **2026-07-07** · **修复：登录态失效时不再静默滞留（全局 401 打断）+ 记忆入口前置**：用户真机实测「军师记忆」空白——排查确认后端已产出真实分类记忆、weapp 也在调 `/me/memory-library`，但**登录 token 失效**导致该接口 401，而页面 `.catch(()=>{})` 吞掉了 401，用户滞留在旧缓存界面、新功能空白却不自知。① **全局修复**：`api.request()`/文件上传收到 401 **无条件**触发 `onAuthLost`（`store` 注册 → 清登录态 + 提示「登录态已失效，请重新登录」+ `reLaunch` 回登录），任何页面的 `.catch` 再也吞不掉掉登录后果；写入 **AGENTS §0 #7 全局铁律**。② **可发现性**：`brief` 页把「军师记忆」六类 + 「完整履历」卡提到 hero 之下最前（原埋在 understanding 长段后），加「整理中」非空态；`profile` 菜单加「完整履历」直达入口 + 「个人档案·军师记忆」。影响面：app（api/store/brief/profile）+ AGENTS + CHANGELOG。⚠ 前端改动需重新 build:weapp 发版；掉登录时**重新登录**即可看到真实记忆。

- **2026-07-06** · **批次B：军师记忆库（P1-P3）+ F-5 诊断轮次持久化 · ✅ 已部署 prod（`deploy-prod.sh`，SHA 77b06c8）**。部署前用 `prisma migrate diff` 预检确认**纯加法零 DROP**；db push 落 5 加法列（strategic_profile: diagRound/diagSessionId/dossierJson/dossierAt；memory: category）+ 顺带补齐 feat 07-04 起滞留未部署的 `wechat_subscription`/`wechat_notification_log` 两表（也是加法）。server tsc 建成、junshi-api 重启健康、公网 /api/health ok。**小程序新页面（记忆库/完整履历）仍需微信 DevTools 手动发版**。明细：
  - **F-5**：`StrategicProfile.diagRound`+`diagSessionId` 用户级持久化诊断轮次（换/删会话不清零）；context.ts 改读 `getDiagRound`、sessions.ts 两路由战略一问一答 `bumpDiagRound`。
  - **P1 记忆库地基**：`Memory.category`（六类 founder/company/status/vision/strategy/rapport）；`extractInsights` 改归类抽取；**recall 改用户级共享事实池**（跨军师，弃 agentKey 隔离，`vectorSearchMemories` agentKey 可空）；**总军师 general 开始写记忆**（删 sessions.ts 4 处 general 短路）。此为用户拍板「用户级共享事实池」方案（取舍点1）。
  - **P2 军师记忆**：主公·个人档案页六类结构化卡（现代白话标签：创始人/企业/现状/目标愿景/战略/陪跑；充实度 待补/部分/较全/已确认）+ 逐条可删纠错；`services/memoryLibrary` + `GET /me/memory-library`。
  - **P3 完整履历**：`services/dossier`（gather 全量→LLM 结构化生成→coerce 校验→确定性兜底→缓存 `StrategicProfile.dossierJson`）+ `gateway.llmJson` + `GET /me/dossier` + `POST /me/dossier/generate`；原生商务风长页面 `packages/work/dossier`（深色封面+编号小节+重点框/数据条/时间线/寄语），命盘段由 believe 开关 gated。语气按用户定：**导航标签现代白话、报告正文专业咨询风 grounded 不拔高、全程去 AI 腔**（见 memory junshi-voice-no-ai-speak）。
  - schema 加法 5 列（strategic_profile: diagRound/diagSessionId/dossierJson/dossierAt；memory: category）。契约 + mock 同口径，H5 全程实测（六类渲染、履历 8 段商务风）。影响面：server(schema/context/sessions/memory/vectorStore/gateway/memoryLibrary/dossier/meta) + shared/contracts + app(api/mock/brief/dossier/app.config) + docs。

- **2026-07-06** · **军师版本重置 V6.0/V6.1 → V1.0（全新体系首个正式版本）· 已发布 prod**：旧「天势终极版 V6.0」沿袭自更早的米诺老版本；全新搭建的军师参谋部体系从 1.0 起版。prompt 头部 V6.0→V1.0（中英），第十九部分撤「V6.0 更新说明/相比V5.1新增 + V6.1 去机制化修订」历史，改「V1.0 · 军师参谋部体系」founding note（能力总览 + 去机制化并入 V1.0 地基铁律「数据自洽」），保留一句 provenance「由旧天势终极版重构而来」。文件名 strat.v6.md/常量 MASTER_V6 属内部 plumbing（DB 存内容不存文件名），不改。经 `publishDraft('general')` 发布为 **AgentVersion version 3**（`cmr9ae963…`，44957B），预检基线=V6.1(v2) 逐字节确认，指针 v2→v3，draftDirty 清零，无 V6.0/V6.1/命中率67% 残留，service active。回滚：`rollbackToVersion('general', 'cmr8tt9ep0002bf6qjzlyxsfj')`(v2)。影响面：server prompts（两副本，纯文案）+ prod DB agent(general)。

- **2026-07-06** · **统一五个 tab 页标题区高度**：五个 tab 页统一使用 `Screen topInset + tab-page-head`，战局页移除独立胶囊测量与页内安全区 padding，问策/军情/军令/锦囊/我的标题栏收敛为同一 64px 标题区，避免切换 tab 时标题高度和首屏内容起点不一致。影响面：app tab 页头样式 + Screen 公共样式 + AGENTS/CHANGELOG。

- **2026-07-05** · **批次A·prompt 去机制化（V6.0→V6.1，AUDIT A-1/P-12/F-10/F-2/F-3/A-9）**：POLISH_PLAN 最高优先「止血信任裂缝」批次。总军师 V6.0 全文 prompt 里所有「AI 自产账本 + 自报数字 + 索要档案 + 埋死时间钩子 + 写死里程碑天数 + 五维自评分」逐处收敛，消除「同屏两套命中率/准确率」的信任裂缝——账本产出权收归系统、prompt 只引用注入块：① 4.8 预言验证 / 9.1 决策日志：不再自建「预言日志 #N」「决策日志 #N」、不再自报「命中率 67%/准确率 XX%」，改「以【天机账本】【决策账本】块为准，块里没有不编，样本不足如实说」（A-1）；② 9.2/十九章 战略档案：改「系统持续沉淀、以【战略档案】块注入、直接引用」，删「把这段发给我」回传话术（F-10）；③ 11.1 悬念钩子改开放式、去掉「下周二/30天后」系统兑现不了的死时间（F-2 止血）；④ 11.2/11.3 里程碑明确=使用天数、以【段位·里程碑】块为准、话术不写死天数（F-3）；⑤ 第八部分去掉点名公司（榕树家/瑞斯国际）与冻结客单价，量化基准以【行业基准】块或追问三问为准（A-9）；⑥ 第十三部分取消五维健康度 0-100 自评分，改定性研判（强/稳/承压/告急）（P-12）；⑦ 文末加全局【数字铁律】兜底。同步改**两处committed副本**（`server/prompts/strat.v6.md` 运行时加载 + `server/src/data/prompts/strat.v6.md` prod-DB 部署源，二者原本逐字一致），`strat.v6.baseline.md`（prod 还原点）不动。**✅ 已发布 prod（2026-07-06）**：V6.0 全文人格自 2026-07-03 挂在**总军师 `general`**（`agents.ts` `MASTER_V6`→`key=general.systemPrompt`；`strat` 已非 V6.0 载体）。经 `publishDraft('general')`（=admin 发布同逻辑）发布——先只读预检确认 prod 现值与改动前基线**逐字节一致（41710B）**无线上漂移，再 update 草稿+发布：产出 **AgentVersion version 2**（`cmr8tt9ep…`，45342B），`publishedVersionId` v1→v2，draftDirty 清零，8 条旧病灶串全消、4 条新护栏就位，service active/health ok，**无需重启**（`resolveEffectiveAgent` 每请求实时读 DB）。回滚：`rollbackToVersion('general','cmr4c01b600c8hprmo80g415s')`；V6.0 备份在 prod `/tmp/general-v60-backup-*.txt` + 本地 `dev/aliyun/prod-backups/`。见 memory strat-v6-embedding/prod-deploy-method。影响面：server prompts（两副本，纯文案，无代码/schema）+ prod DB agent(general) + docs。**未含**：命理择时「精确到日」降级（P-6，属命理批次）、账本闭环 App 页（F-8，批次C）。

- **2026-07-05** · **战局(军情)页真数据化：hero 真主要矛盾 + 三势研判可靠反查报告**：① hero「主要矛盾」不再渲染通用档案摘要——`ClientUnderstanding` 加 `mainContradiction/positioning`，server `understanding.ts` 从 `StrategicProfile` 带出真结论优先展示（mock 按 `profile.pain` 派生样例），修 hero 标签与内容不符的说假话 bug；② 市势/人势「已研判→查看」从「猜标题」升级为可靠反查——研判入口带 `force` 标签→认可存库时报告 `type` 打成「{势}研判」→战局卡按 type 精确匹配（复用现有 type 字段，无 schema 变更），有则「已研判 · {标题}」点开报告详情。影响面：shared/contracts + server(understanding) + app(home/chat/mock)。（军令卡血缘 L-3 属执行页，留后续。）

- **2026-07-05** · **修复小程序按需注入字段未写入产物**：Taro 3.6.34 对 `app.config.ts` 中的 `lazyCodeLoading: "requiredComponents"` 没有稳定输出到 `dist/app.json`，导致 DevTools 仍按旧 app.json 载入。weapp 构建链新增 `PatchWeappAppJsonPlugin`，在 webpack assets 阶段补写 `dist/app.json.lazyCodeLoading`；AGENTS 同步记录产物校验要求。影响面：app 构建配置 + 小程序 app.json 产物 + AGENTS/CHANGELOG。

- **2026-07-05** · **修复：三势·市势/人势 区分研判 + 已研判卡片可点开报告**：两处业务逻辑问题——① 市势/人势 原本都进战略诊断官发**同一条**指令，现各有独立研判开场（市势=市场与竞争格局；人势=资源与组织承载力，产出各以「市势研判/人势研判」为题），仍走免费 strat 避开 intel/org 解锁墙；② 生成并存入方案库后，战局「市势/人势」卡不能像天势那样点开预览，现按标题/类型关键词反查方案库对应研判方案——已研判则显「已研判 · {标题}」并点开报告详情，否则「发起判断」。`THREE_FORCES` 加 `ForceItem` 类型（agentKey/prompt/match）；home 拉 `api.reports()` 供反查。影响面：app（operatingSystem/home）。

- **2026-07-05** · **集成 main（merge）**：本分支合入 main 最新（底栏/tab 图标与大标题 redesign + 对话页/报告卡/军令卡修复）。自动合并零冲突（名词统一/打磨改动与 main 的 tab redesign 落在不同代码行）。原意 rebase，但本分支含 WO-02→revert 提交对会让 rebase 对重叠文件重复解冲突且有风险，改用 merge 一次性合入，结果等价更稳。

- **2026-07-05** · **打磨②：天时日历（三势·天势）改 canvas 图片交付**：顺着送你一卦的图片交付，把「全年天时日历」也从公开 HTML 链接（`publishCard('calendar')`→`/api/r/:id`）改成小程序 canvas 出图。新增 `app/src/services/canvasCard.ts`（`renderCardToImage` + `shareCardImage`/`saveCardImage` + `wrapText`/`roundRect`）作送你一卦/天时日历/后续战报卡的**共享出图管道**；gift 页重构复用它（行为不变）；calendar 页撤「生成网页打印版」改「生成天时日历图片」（`paintCalendarCard`：12 月攻守网格/拐点/日主口径/裂变位，固定品牌配色）→ 发好友/存相册，顺带缓解该卡 P-5/F-9/A-10。`mock.ts` 的 `saveBazi/myChart` 返回确定性样例命盘（`sampleChartM`），修 review 铁律③「mock 命盘恒空导致天时/天势卡/送你一卦本地走查断裂」——现 mock/H5 可完整走查。**canvas 出图 weapp-only，需真机复验**（复用已真机验过的送你一卦同一管道）。影响面：app（canvasCard 新增 / gift / calendar / mock）。

- **2026-07-05** · **打磨①：送你一卦合规化（AUDIT P-4/P2）**：`docs/[FABLE5]POLISH_PLAN.md` 打磨方向第一单。把「送你一卦」从「服务端渲 HTML→`reportHtml.create` 永久落库→`/api/r/:id` 无鉴权公开」改为「服务端现算即返卡文本→小程序 canvas 画卡导出**图片**→用户点对点分享」，关掉第三人敏感生辰永久落库+公开访问，并顺带了结 P-5/F-9/A-10（图片无公开 URL、渲染自带）。新增 `POST /cards/fate/preview`（校验+现算+返回 `FateCardContent`，不落库；`consent!==true`→400 PIPL；封禁 `/cards/:kind` 的 fate+friendBazi 落库路径）；抽 `validatePaipanInput`（修 P2 friendBazi 零校验）+ `fateCardContent`，`/profile/bazi` 统一校验口径；SSOT 加 `FateCardContent`；gift 页重写（同意勾选门槛 + canvas 画卡导图 + 发好友/存相册，去公开链接，文案改真话）。**待真机复验 canvas 出图**。影响面：server（cards/profile/paipan/cardHtml）+ shared/contracts + app（gift/api/mock）+ docs。

- **2026-07-05** · **新增 `docs/[FABLE5]POLISH_PLAN.md`**：review 工作流（12 功能区×诊断×对抗性复核）产出 79 条已核实 finding 的逐功能精细打磨方案（含总判断、最先打磨 8 件事、逐功能清单、4+1 批次、7 个产品拍板点、2 条 P0 命理合规红线）。

- **2026-07-05** · **方向调整：撤销减法，回到全功能 + 打磨**：产品侧判断"功能都是客户想要的"，不再做减法。**回滚 WO-02** 的真减法——恢复市场货架（thinktank 能力目录 4 分区 + market 页 + profile「模块管理」+ sessions「军师锦囊/模块」快捷卡 + CHAT_GUIDES「打开模块市场」）、战局三势卡（市势/人势）+ 关联模块、profile「送你一卦」，`market`/`gift` 恢复为正常可达入口。**保留 WO-01**（名词统一：案卷/方案/军令/资料 + 军师印象）与 **WO-03**（段位卡冷启动延迟曝光 + `data/emptyStates.ts` 空态导流 + 战局「下一步」卡，作为打磨叠加在全功能之上）。后续按 `AUDIT_V6_GLOBAL` 的问题清单逐功能捋顺逻辑、精细打磨（先 review 出方案再改码）。构建 `build:weapp` 全绿。影响面：app（thinktank/home/profile/sessions/market + operatingSystem 恢复；home/profile 手术保留 WO-01/03）+ docs（AGENTS §7/§13、CHANGELOG）。

- **2026-07-05** · **小程序重构·批次一减法（WO-01/02/03，纯前端）**：按 `docs/[FABLE5]REDESIGN_EXEC_SPEC.md` 落地批次一三张工单，Project/Casefile 等数据模型与路由不动。**WO-01 名词统一**：前台业务名词收敛为「案卷 / 方案 / 军令 / 资料」；项目→案卷（projects/project 页改「我的案卷/案卷详情」，详情三视图 战况|方案|资料），报告/成果→方案，记忆/专属理解→军师印象；profile 统计三卡改 案卷/方案/资料。**WO-02 撤货架**：智库 tab 改「我的军备库」三段（我的能力/资料库/方案库），未开通能力与价格/💎 不再露出；market 页保留文件与路由（处方落地页，读 `from=prescription` 显示来源）但移除全部 tab/菜单/引导入口；战局页撤市势/人势静态卡（留天势），空出区放「下一步」卡占位（WO-07）；profile 移除「送你一卦」。**WO-03 冷启动**：profile 段位卡延迟曝光（streak≥3 或 usageDays≥14 才渲染）；空态导流文案集中到 `app/src/data/emptyStates.ts`，战局/执行冷启动空态导流初诊（速诊 WO-06 未上线前跳对话预填开场语）。构建 `npm run build:weapp` 全绿。影响面：app（home/studio/thinktank/profile/sessions/chat/brief/projects/project/market/report/library + data/emptyStates·operatingSystem + mock）+ docs（AGENTS §7/§13、CHANGELOG）。**批次一未含**：WO-03 §3 服务端注入块、WO-04/05 及批次二三，见 §13 TODO。

- **2026-07-04** · **接入微信订阅消息触达**：新增 `WechatSubscription/WechatNotificationLog` 两张表，`GET /wechat/subscribe/templates` 返回已配置模板，`POST /wechat/subscribe` 记录 `wx.requestSubscribeMessage` 结果并仅对 `accept` 累计一次性发送额度；新增 `services/wechatSubscribe.ts` 调微信 `subscribe/send`，发送成功扣减额度并写日志。执行页复盘视图「订阅复盘提醒」接入授权；scheduler 新增 21 点后当日复盘提醒并在久不复盘候选时尝试发送；报告保存、会话报告生成和网页版报告渲染完成后尝试发送报告完成提醒。`.env.example`/部署文档补订阅模板配置，单测覆盖订阅额度与发送扣减。影响面：server schema/wechat/scheduler/reports/sessions + shared contracts + app api/studio + docs/tests。

- **2026-07-04** · **完成军令改为归档展示**：执行页「今日军令」只渲染未完成任务，勾选完成后自动从待执行列表收起到默认折叠的「已归档」区；归档区可展开查看、长按删除、点勾取消完成，避免误操作后无法恢复。顶部军师献策、今日主令和执行信号同步改为按待执行/已归档状态展示；周计划、复盘、每日战报仍读取完整 `done` 记录，不删除历史数据。影响面：app 执行页 + dossier 视图 helper + AGENTS/CHANGELOG。

- **2026-07-04** · **修复今日军令重复保存导致执行页过长**：`/casefile/accept` 自动拆军令改为按「同一案卷 + 同一天 + 标准化文本」幂等，重复认可同一成果返回 `newOrders=0/skippedOrders>0`，不再追加重复军令；`casefileView` 读取时过滤历史重复行，手动添加同日同文本军令也直接忽略。小程序 mock 分支同步同口径，聊天页重复点击“认可方案/转成军令”时提示“已转成军令，不重复添加”，不再重复存库或跳转刷长列表。新增 casefile 回归测试覆盖自动/手动重复。影响面：server casefile service/routes + app dossier/chat + casefile 测试 + AGENTS/CHANGELOG。

- **2026-07-04** · **拦截报告误带代码工作区语境**：LLM 运行时业务边界新增“工作区仅指客户业务项目/档案/知识库”的硬约束，禁止把 Git 仓库、代码库、IDE、文件系统等工程环境当客户资料；gateway 对结构化成果增加工程语境检测，命中“当前工作区/Git 仓库/代码仓库/上传到工作区”等跑偏内容时替换为业务兜底成果并标记 `degraded`，避免错误报告入库或扣用户额度。新增 OpenAI 兼容 stub 回归测试复现“当前工作区为 Git 仓库”。影响面：server llm schema/gateway + provider 集成测试 + AGENTS/CHANGELOG。

- **2026-07-04** · **修复小程序报告“网页版”误变复制链接**：报告卡「网页版」继续走 `packages/work/webview` 直接打开自有域名 `/api/r/:id`；`web-view` 加载失败与 `navigateTo` 失败不再自动写剪贴板，避免小程序内点击后表现成“复制链接”。影响面：app chat/webview + AGENTS/CHANGELOG。

- **2026-07-04** · **普通聊天切换 provider 原生流式并收口为输入审核**：`chatCompleteStream` 改为只对用户输入做前置内容审核，违规输入直接拦截；OpenAI/Claude 普通聊天在无工具调用时优先调用 provider 原生 `stream:true` / Claude stream，token 到达即经 `/generate` SSE 下发，输出不再走阻塞式审核，仅保留 trace 与禁用词审计；Dify、工具循环、mock 或兼容网关不支持 stream 时回退为完整结果分块。新增 OpenAI 兼容 SSE stub 测试覆盖原生 token 事件与输出不写 `moderation_log`。影响面：server LLM gateway + OpenAI/Claude provider + sessions 注释 + provider/集成测试 + AGENTS/CHANGELOG。

- **2026-07-04** · **修复“出报告”当前页一直输入中**：小程序聊天页补齐“出报告/重新出报告/战略体检”等成果意图识别，明确成果请求与成果型顾问改走 `/generate` report SSE；收到 `meta` 立即渲染 ReportCard 骨架，`begin/section/footer/done` 增量更新同一卡片，完成前不开放存库/网页版/认可动作；普通聊天流 fallback 若拿到 report 也会替换空 assistant 占位。影响面：app streaming/chat/ReportCard + AGENTS/CHANGELOG。

- **2026-07-04** · **减少报告保底草案并去技术化提示**：报告类真实模型输出上限从 1500 提高到 2600，OpenAI/Claude provider 在强制结构化工具未返回但存在普通文本时，会把文本归一化为报告分段而不是直接标 `degraded`；小程序 degraded 提示从“降级模板/结构化产出”改为业务可理解的“保底草案，已免扣额度”。影响面：server OpenAI/Claude provider + app chat + AGENTS/CHANGELOG。

- **2026-07-04** · **修复报告工具返回非数组 sections 导致流式报错**：新增 `normalizeDeliverableSections`，OpenAI/Claude provider 对 `emit_deliverable` 的 `sections` 做归一化（数组/对象/字符串均转合法分段，解析失败走降级成果），避免 qnaigc 返回 `{sections:{...}}` 时触发 `d.sections.map is not a function` 并让 `/generate` 发出 AI_UNAVAILABLE；回归测试覆盖“出报告”强制工具调用且 `sections` 非数组仍返回 report。影响面：server llm schema + OpenAI/Claude provider + provider 集成测试 + AGENTS/CHANGELOG。

- **2026-07-04** · **修复“出报告”连续报 AI 服务不可用**：总军师 on-demand 在明确“出报告 / 战略体检 / 重新出报告”等成果请求时不再走 `generateAdaptive` 可选工具模式，改为直接 `generateDeliverable` 强制结构化报告，避开 qnaigc/OpenAI 兼容 Claude 在 adaptive 下返回空文本并导致 `/generate-sync` 503 的问题；补充 provider 回归测试，断言“出报告”必须强制调用 `emit_deliverable`。影响面：server sessions + provider 集成测试 + AGENTS/CHANGELOG。

- **2026-07-04** · **修复总军师普通输入被固定追问兜底**：`/generate-sync` 与 `/generate` 统一 on-demand 意图分流，普通问答走纯 chat，只有“出报告/战略体检/生成方案”等明确成果请求才进入结构化成果路径；OpenAI/Claude provider 遇到空 `content` 改为 AI 服务异常，不再把“我需要更多信息来给你一个可执行的判断…”作为伪成功回复落库。影响面：server sessions + OpenAI/Claude provider + 测试 + AGENTS/CHANGELOG。

- **2026-07-04** · **修复对话成果卡“网页版”在小程序内打不开**：报告 HTML 发布链路改为 `htmlUrl` 固定返回自有域名 `{PUBLIC_BASE_URL}/api/r/:id`，避免小程序 `web-view` 直开 OSS 域名时被业务域名白名单拦截；OSS 上传保留为可选 `cdnUrl` 镜像。`POST /sessions/:id/messages/:mid/report` 对已生成过的旧 OSS `htmlUrl` 做兼容迁移，再次点击会自动写回自有域名链接；web-view 页增加安全解码和加载失败复制链接兜底；契约新增 `Deliverable.cdnUrl`，并补覆盖 OSS 旧链接转换的单测。影响面：server reportHtml/render_report/sessions + shared contracts + app webview/api 注释 + AGENTS/CHANGELOG。

- **2026-07-04** · **修复成果型顾问自动发送误入流式导致无返回**：`pages/chat` 的流式判定不再依赖可能滞后的 React `agent` state，改为按本次发送的 `agentKey` 重新读取顾问配置；路由携带 `send=` 自动发送给「战略诊断官」等带 `deliverableKey` 的成果型顾问时，稳定走 `/generate-sync` 成果路径，并显式传入本次 `projectId`，避免首条自动发送丢项目作用域。`generateStream` 成功条件收紧为必须收到可渲染的 `token/chat` 事件，误收到 report SSE（`begin/section/footer`）会返回 `false` 触发同步 fallback，不再留下空回复。影响面：app chat/streaming + AGENTS/CHANGELOG。

- **2026-07-04** · **小程序恢复真流式并锁定基础库 3.16.2**：`project.config.json` 增加 `libVersion=3.16.2`；`STREAM_CHAT` 恢复默认开启，小程序端 `generateStream` 重新启用 `wx.request enableChunked + RequestTask.onChunkReceived` 消费 `/generate` SSE，按字节切完整 SSE block 后 UTF-8 解码，失败/无事件时返回 `false` 由聊天页自动回退 `/generate-sync`，避免先展示假网络错误；H5 继续走 `fetch` ReadableStream。总军师 on-demand 普通问答前后端都放行真 token 流，只有明确要“生成方案/报告/成果卡/纪要/军令”等成果请求才回同步成果路径。影响面：app project config + streaming/config/chat + server sessions + AGENTS/TESTING/CHANGELOG。

- **2026-07-04** · **AI 对话正文去卡片并支持选择复制**：`pages/chat` 普通 AI 回复从白色边框卡片改为无卡片正文排版，用户输入继续保留右侧气泡卡片；`MarkdownText` 增加 `selectable` 支持，AI 回复正文和要点可直接选择文字复制，同时保留长按复制兜底。影响面：app chat/MarkdownText + AGENTS/CHANGELOG。

- **2026-07-04** · **手机号唯一身份口径收口：微信登录后强制绑定**：保留“手机号唯一确定用户身份”的既有方案，撤回微信 openid 作为业务主键的改造方向；小程序登录弹层移除「暂不绑定，先进去看看」，微信账号登录后必须完成手机号绑定或退出登录，避免未绑定微信占位账号与手机号账号割裂。影响面：app 登录弹层 + AGENTS/CHANGELOG。

- **2026-07-03** · **对话输入区升级 + Claude 自适应产出 + 报告 HTML 换 V6.0 卡片风**：小程序聊天输入区从单行 `Input` 改为多行 `Textarea`，底栏补加号、固定模型胶囊和发送态；加号支持微信 `chooseMessageFile` 上传资料到知识库并自动挂本轮引用，也可打开已有项目/报告/知识引用；长按复制与 busy 锁定保留。`generateAdaptive` 的 Claude 分支改走 `claudeAdaptive`，与 OpenAI 一样默认文字对话，只有模型判断需要完整成果时才可选调用 `emit_deliverable`；普通报告 HTML 从旧米色卷轴样式改为 V6.0 天势卡片风（深绿封面、白色章节卡、金印落款、军师参谋部品牌）。影响面：app chat/Icon + server LLM Gateway/Claude provider/reportHtml + AGENTS/CHANGELOG。

- **2026-07-03** · **网络错误按真实原因友好分流**：`api.request` 新增 `networkErrorInfo/httpErrorInfo`，将请求失败区分为超时、断网、合法域名配置、SSL/证书、DNS、服务不可达、取消、普通网络波动，并对 HTTP 408/504、429、5xx 做用户友好映射；前台展示真实但不技术化的原因，`reason/technicalMessage/origin/url/statusCode` 保留给开发排查。影响面：app API 错误映射 + AGENTS/CHANGELOG。

- **2026-07-03** · **网络错误提示去技术化**：小程序 `Taro.request` reject 不再把 request 合法域名和 API 域名直接展示给用户，前台只提示“军师暂时没有连上服务/当前网络有点不稳”；原合法域名排查说明保留在错误对象 `technicalMessage`、`origin`、`url` 字段，方便开发排查。影响面：app API 错误映射 + AGENTS/CHANGELOG。

- **2026-07-03** · **卡片分享链接改自有域名 + 小程序码回流**：B 级卡片发布不再走 OSS，改 `cardHtml.publishCardHtml` 直接返回 `{PUBLIC_BASE_URL}/api/r/:id`（品牌域名、微信聊天内点开即达；`/api/r/:id` 本就是不可猜 id 免鉴权公开页）；`wechat.miniCodeDataUri`（getwxacode/unlimit + stable_token 复用，check_path:false，测试/未配凭据/接口失败一律 null 降级）生成小程序码 base64 内嵌卡片页脚「长按识别 · 找军师参谋部」，网页卡自带回流钩子。OSS 托管保留给报告（reportHtml.publishHtml 未动）。影响面：server cardHtml/wechat + cards 测试（330）。

- **2026-07-03** · **天时改原生展示（用户反馈：到处引导对话/网页链接奇怪）**：删除战局页「本月天时」条与「日历卡」按钮；三势里的天势卡直接承载——卡面显示本月攻守+拐点，点开新原生页 `packages/work/calendar`（12 月攻守网格+图例+关键节点说明，`useShareAppMessage` 支持微信右上角转发；无命盘时页内就地补生辰 `saveBazi`，老用户不用回炉建档）；网页版降级为页脚「打印版」次要入口。市势/人势结论产自对话，保留发起判断。影响面：app 战局页 + 新 calendar 分包页 + 路由。

- **2026-07-03** · **P0-3 总军师成果承接（on-demand）**：general 配 `deliverableKey='战略方案'` + `skillsConfig.deliverableMode='on-demand'`（`data/agents.ts`/`prisma/seed.ts`/`test/helpers.ts` 三处同步），新增「战略方案（破局方案）」模板于 `data/deliverables.ts`（段名对齐案卷提取启发式：军令取「30 天行动军令」、风险锁取「现在不能做」），`KEY2AGENT` 增 战略方案→general；六轮主线聊成熟后总军师直接产出可采纳成果卡，H5 对 general 的逐 token 流式随 deliverableKey 自动关闭（小程序不受影响）。SSE 纯聊天流式测试改用临时无产出体覆盖 + 增 general on-demand 断言；masterIdentity 增承接测试（329 tests）。影响面：server 注册表/模板/seed + 测试 + AGENTS §13 #3。

- **2026-07-03** · **P0-1 两张卡前端入口**：战局页「本月天时」条新增「日历卡」按钮（`publishCard('calendar')` → 复制分享链接）；新建 `packages/work/gift` 送你一卦页（朋友称呼+阳/阴历生辰+十二时辰含不确定+性别 → `publishCard('fate')` 现算不落库出天命速写卡），入口挂「我的」菜单；`app.config.ts` work 分包注册 `gift/index`。影响面：app 战局/我的/分包路由 + 新页面。

- **2026-07-03** · **恢复对话内容长按复制**：`pages/chat` 给自定义消息气泡补齐 `onLongPress` 复制能力，覆盖用户消息、AI 回复（含要点）、问候/专属理解提示、记忆更新提示与结构化成果卡全文；避免小程序自定义 `View/Text` 气泡无法依赖系统文本选择导致长按无效。影响面：app 聊天气泡交互 + AGENTS/CHANGELOG。

- **2026-07-03** · **修复对话等待回复时点击输入框清空草稿**：`pages/chat` 在 `busy` 状态下真正锁定输入区——外层输入槽不再触发 focus，`Input` 置 disabled，`onInput/onSend` 先行拦截并保留当前草稿，发送按钮等待态只置灰不触发发送；AGENTS 同步对话键盘等待态约束。影响面：app 聊天输入区 + AGENTS/CHANGELOG。

- **2026-07-03** · **修复 server 真机预览旧 token 失效后对话页清空**：`pages/sessions` 每次显示都先刷新公开 `/agents` 注册表，即使未登录也保留总军师/专业军师列表；`store.logout()` 不再把 `agents` 清成空数组，改回 `DEFAULT_AGENTS` 离线兜底。影响面：app 对话首页登录兜底 + store 退出态 + AGENTS/CHANGELOG。

- **2026-07-03** · **修复真机登录态失效提示闪烁但不弹登录**：默认首页 `pages/sessions` 补齐 `Login` 承接，未登录/401 时直接打开登录弹层，快捷入口先走登录门；该页捕获 401 时静默清状态并开弹层，不再依赖 `handleApiError` 反复 `reLaunch` 自己。`store.handleApiError` 对 401 toast 加 1.5s 节流，并且当前已在 `pages/sessions/index` 时不再二次 reLaunch，避免多个接口同时 401 造成真机提示闪烁。影响面：app 登录兜底 + store 401 处理 + AGENTS/CHANGELOG。

- **2026-07-03** · **开启 Taro Webpack5 持久化缓存**：`app/config/index.ts` 将 `cache.enable` 从 `false` 改为 `true`，按 Taro 官方建议启用 filesystem cache，提升二次 `dev:weapp`/`build:weapp`/H5 编译速度；AGENTS 补充缓存脏数据时清理本地 `app/node_modules/.cache` 的处理口径。影响面：app 构建配置 + AGENTS/CHANGELOG。

- **2026-07-03** · **小程序上传前阻断 mock/dev 构建**：`weapp-upload.mjs` 与旧 `upload-weapp.js` 上传前扫描 `app/dist`，必须包含预期线上 API（默认 `https://wxapi.aibuzz.cn/api`）且不得残留 `localhost:4000/api`，否则直接失败，避免误把默认 `build:weapp` 的 mock 包上传到微信后台导致对话返回模板答案。AGENTS 同步把“编译推送/本机上传”命令改为 `npm run build:weapp:server`。影响面：app 上传脚本 + AGENTS/CHANGELOG。

- **2026-07-03** · **生产补齐 M0-M4 后端代码与主军师身份迁移收口**：已用 `scripts/deploy-prod.sh` 将 `4902b0b` 发布到 `wxapi.aibuzz.cn` 生产环境（server+admin），新增依赖安装、Prisma schema 同步、后端构建重启、admin 构建发布与 nginx reload 均通过；生产库确认 9 张新增表与 `Session.mode` 已就位。按既定剧本只对 `survey_question` 做两条定向 UPDATE：阶段题改为年营收四档，行业题改为美业/大健康拆分后的行业列表，未重跑 seed。公网验证：`/api/health`、`/api/survey`、`/admin/` 正常，新增鉴权路由返回 401 而非 404，`/api/agents` 返回 general V6 开场白与 `strat=战略诊断官`。影响面：生产 server/admin 部署 + 生产问卷配置 + AGENTS/CHANGELOG。

- **2026-07-02** · **M4 PR-15/17 第一批：B 级卡片（每日战报/天时日历/天命速写）+ 叙事线/谶语存档**：新增 `services/cardHtml.ts` + `POST /cards/:kind`——①每日战报卡：当日军令完成/对齐率/回填三数/段位/连续复盘天数全部读服务端账本，语录按日确定性轮换（公版语录）；②天时日历卡：命盘 12 月攻守网格+拐点标注+谶语；③天命速写卡（送你一卦·裂变）：命格速写/今年大势/一条建议由命盘确定性生成，**朋友生辰现算不落库**，底部引导找军师参谋部。发布复用 `publishHtml`（reportHtml 抽出的通用链路：存库留底+OSS/后端兜底）。叙事线/谶语：`StrategicProfile.extraJson` 存档（PUT /profile/strategic 接受 narrative/verse），注入块带「跨月复述一致/全年沿用」口径——V6.0「数月后还能复述同一句谶语」达成。前端：执行页复盘视图新增「生成每日战报卡（可分享）」。品牌红线：卡片测试含无米诺断言。测试 +5（323→328）✓；双端构建 ✓。剩余 9 卡+A 级模板+PR-20 智库管道记 §13。影响面：server cardHtml/cards 路由/reportHtml 重构/strategicProfile + app 执行页/api + AGENTS/CHANGELOG。

- **2026-07-03** · **小程序聊天禁用 SSE 流式避免假网络失败**：`STREAM_CHAT` 改为仅 H5/Web 生效，小程序端聊天固定走 `/generate-sync`；`generateStream` 加平台守卫并移除 weapp `enableChunked/onChunkReceived` 分支，避免 `/generate` 已在后端生成并落库但微信 chunk/fail 回调让当前页显示“网络请求失败”，返回再进才看到回复。AGENTS 同步小程序端不得调用 SSE `/generate`。影响面：app config + streaming/chat + AGENTS/CHANGELOG。

- **2026-07-03** · **补齐战局页本命色真机联动**：主题类显式覆盖 `--green/--green-hero/--gold/--gold-soft` 等业务 token，避免小程序真机对链式 CSS 变量重算不完整导致 hero/卡片仍保持默认绿；战局页模块 pill、能力标签、CTA 阴影、天时条和 hero 辅助文字改走 `--accent` 系列。PRODUCT/AGENTS 同步“业务主色随本命色联动，语义风险色固定”。影响面：app 全局主题 token + home 样式 + PRODUCT/AGENTS/CHANGELOG。

- **2026-07-03** · **修复小程序底部导航消失与默认入口**：`custom-tab-bar` 在无全屏 overlay 时自动清理过期隐藏标记，避免真机上次异常退出后自定义导航持续不渲染；`app.config.ts` 页面顺序改为 `pages/sessions` 首位，鉴权失效、退出登录和注销后也回到「对话」tab；active tab 增加本命色柔底和描边，选中态更明显。影响面：app.config + custom-tab-bar + store/profile/settings + AGENTS/CHANGELOG。

- **2026-07-03** · **修正本命色全局联动**：`app.scss` / `app.h5.scss` 将 `--green/--green-hero/--green-soft/--gold/--gold-deep/--gold-soft` 改为派生自 `--accent`，让战局 hero、智库上传与按钮、执行行动/军令、我的用户卡与主题卡跟随设置里的本命色；`--danger`、纸张底色、正文墨色等语义/中性色保持固定。AGENTS §7.1/§7.2 同步从“固定角色色”改为“业务主色跟随本命色”。影响面：app 全局主题 token + H5 兼容 token + home 注释 + AGENTS/CHANGELOG。

- **2026-07-03** · **修复线上小程序对话“网络错误”兜底**：公网实测生产 `/api/health`、`/api/agents` 正常，临时诊断用户验证 `/generate-sync` 与 `/generate` 均可返回 200；前端问题定位为小程序聊天默认走流式 `/generate`，`enableChunked`/SSE 失败或无事件时只显示“网络请求失败”且不回退。`generateStream` 现在返回成功/失败并解析 HTTP 错误，小程序/H5 流式失败会在聊天页自动切回稳定的 `/generate-sync`，避免线上用户卡在网络错误气泡。影响面：app 聊天流式服务 + chat 页 + AGENTS。

- **2026-07-02** · **M4 PR-18/19（第一批）：真数据前端落位 + 行业库深度**：① 前端落位——我的页新增「战略段位卡」（段位/连续复盘/使用天数/决策准确率/下一段位要求，`GET /progress`）；战局页新增「本月天时」条（命盘逐月攻守当月窗口+拐点月，进攻绿/防守金调）与「经营数据」卡（近 7 天回填三数聚合=看板第一层 v1，无回填不展示）；执行页提醒卡与复盘视图显示「连续复盘 N 天」（`GET /reviews`）；`api.progress/reviews` + mock 返回空 → 界面优雅隐藏（不造假数字）。② 行业库深度（V6.0 §8）——IndustryPack 新增 decisionChain/ticketRange/benchmarkCases/mingLink 可选字段并入注入行；**美业/医美 与 大健康/养生 拆分为两个行业包**（各自决策链/客单价/天势关联），建档行业选项随之 +1（前端兜底同步）。测试 323/323 ✓；双端 tsc/构建 ✓；H5 mock 走查零报错。影响面：app 三页 + api + server industryPacks/注入行 + AGENTS/CHANGELOG。

- **2026-07-02** · **M3 PR-11/12/13/14：意图路由/诊断轮次/营收分阶段/角色语气（编排与适配收官）**：新增 `services/intent.ts`（全确定性规则）：① 意图路由——「这周复盘/月度总结/Q3 回顾/帮朋友算一卦/什么时候签约/出大事了/很迷茫」正确分流到 复盘(六层)/送卦/择时/紧急/师父 模式，`Session.mode` 粘性存储（本轮检测优先、检测不出沿用），**复盘意图自动落对应层 ReviewLog**（「这周复盘」=week 账）；② 诊断轮次——从会话历史确定性计算「本会话第 N 轮」注入（六轮制不丢位，快速通道提示）；③ 营收分阶段——建档问卷阶段题改「年营收区间」四档（前后端同步，旧标签 `stageOf` 兼容），注入 V6.0 §7 阶段适配指令（生存期只做短期战术等，stable 段）；④ 内在状态→五角色——生存焦虑/增长兴奋/管理痛苦/瓶颈迷茫/意义追问 → 教官/参谋长/大哥/战略家/师父 指令注入；**本命色语气注入移除**（回归纯 UI 品牌色，`{本命色}` 占位符保留），systemParts 测试同步改写。注入结构：【本轮导引】置 dynamic 首位（执行不复述）。测试 +6（317→323）全绿；双端 tsc ✓。影响面：server intent 服务/sessions 路由/schema 注入层/Session.mode + seed 问卷 + app Picker 兜底问卷 + AGENTS/CHANGELOG。

- **2026-07-02** · **M2 PR-8/9/10/6：复盘账本/预言验证/段位里程碑/复盘保底（留存闭环真数据收官）**：① `ReviewLog`（(userId,layer,date) 唯一）——执行页发起复盘落 day 账（快照当日军令完成/对齐/回填），对齐率与连续复盘天数服务端算（今天未复盘不打断），`review-gap-reminder` 断档提醒任务；前端 `startReview` 接入执行页复盘动线。② `ProphecyLog`——预言只来自真实模型结构化抽取（`gateway.extractProphecies`，mock/测试返回空=绝不伪造）+ 显式接口；总军师输出后 sessions 六个出口异步收割（有命盘才抽、同文去重）；`prophecy-due-scan` 到期对账候选（行级幂等）；命中率服务端算无样本 null。③ `UserProgress`——段位按真实门槛派生（V6.0 §11.4 五级，null 指标不放水，只升不降），里程碑按使用天数 7/30/90/180/365 解锁，晋升记 `user.rank.promoted` 审计；读路径无变化不写库。④ 复盘保底——`reserveQuota` 支持 grace：额度耗尽时复盘调用（确定性前缀识别）每日 2 次放行透支记账；**复盘动线从 ops(💎解锁) 改归总军师 general（免费）**——复盘是留存生命线不设付费墙。注入新增【复盘账本】【天机账本】【段位·里程碑】三块（均带禁止 AI 自算口径）。测试 +16（301→317）全绿；双端 tsc/构建 ✓。影响面：server 四服务/两路由/调度器/tokenQuota/sessions 收割 + prisma 三表 + app 执行页 + AGENTS/CHANGELOG。

- **2026-07-02** · **M2 PR-7：决策日志 + 准确率服务端统计（留存真数据第一块）**：新增 `DecisionLog` 表（`(userId,seq)` 自增序号；决策/理由/天势参考/验证标准/30 天默认验证期/状态/快慢标注）与 `services/decisionLog.ts`（记录/验证/统计/注入简报）。写入源：认可方案自动记一条「采纳《方案》：主判断」（`/casefile/accept` 钩子）+ 手动 `POST /decisions`；验证 `POST /decisions/:id/verify`（correct/revise + 事实记录）。准确率（总/快决策/慢决策）由服务端从状态行计算，**无已验证样本返回 null 而非 0%**；对话注入【决策账本】块（近 5 条 + 准确率 + 「系统计数禁止自算」口径），无记录不注入。测试 +4（自动记账/验证与快慢准确率/注入/隔离），全量 301/301 ✓。影响面：server 决策服务/路由/上下文注入 + prisma + AGENTS/CHANGELOG。

- **2026-07-02** · **M1 PR-5b：主军师身份切换（V6.0 人格移交总军师）**：仓库 seed 层 `general` systemPrompt 改为加载 V6.0 全文（prompts/strat.v6.md，缺失回退通用模板），greet 换 V6 开场口吻（前端离线注册表同步）；`strat` 回归战略诊断官专业参谋（短模板 + 「诊断结论回流总军师主线」口径），避免双 V6 人格分裂。调度白名单语义明确：unlock=可深聊/可被调度资格（403 AGENT_LOCKED 既有行为保持）；派单引擎（consult_specialist 编排 + on-demand 产出移交 general）列 §13 待 M2/M3。**prod 迁移剧本记 §13（线上仍是 strat=V6，上线 M1 时一次性搬移）**。测试 +2（身份/白名单 + 注册表品牌红线扫描），修 1 处因 V6 全文含「天势档案」字样误伤的旧断言（收紧为注入块完整标记），全量 297/297 ✓，双端 tsc ✓。影响面：server 注册表 + app 离线注册表 + AGENTS/CHANGELOG。
- **2026-07-02** · **M1 PR-4：定时任务框架 + 案卷久未推进召回扫描**：新增 `services/scheduler.ts`（任务注册制、进程内周期执行、单任务异常隔离、test 环境不自启），`index.ts` 启动挂载；首个真实任务 `casefile-idle-recall`（活跃案卷 ≥48h 无动作 → `system.recall.candidate` 审计候选，按用户按天幂等，发送待订阅消息通道接入——一次性授权需前端在打卡/复盘动线埋点）。测试 +2（任务隔离/召回命中+幂等+不误报），全量 295/295 ✓，tsc ✓。影响面：server 调度框架/入口 + AGENTS/CHANGELOG。
- **2026-07-02** · **M1 PR-3：统一状态层 StrategicProfile（战略档案）+ 城市经度表**：新增 `StrategicProfile` 表（userId 唯一：主要矛盾/定位/赛道/阶段 + 预留 十二问/KPI/extra）与 `services/strategicProfile.ts`（`extractStrategicFacts` 按分节标题确定性提取、合并写入只覆盖出现字段、`strategicBlock` 注入块）。回写触发：`/casefile/accept`（认可=用户确认的战略事实）+ `PUT /profile/strategic` 手动校准；`GET /profile/strategic` 读取。注入：`buildGenContext` → `ctx.strategicLine` → dynamic 段【战略档案（已确认，优先于推断）】置于【客户档案】之前——「聊完带决策的对话，下次开局记得要点」达成（PR-3 完成标志）。附带：`data/cityLongitude.ts` 主要城市→东经映射（~48 城），`/profile/bazi` 出生城市自动查表做真太阳时校正（乌鲁木齐正午→巳时 e2e 用例）。测试 +6（提取/回写覆盖语义/注入次序/校准隔离/空块/城市经度），全量 293/293 ✓，server tsc ✓。影响面：server 状态层/上下文注入/采集路由 + prisma + AGENTS/CHANGELOG。
- **2026-07-02** · **M1 PR-1/PR-2：排盘引擎 + 八字采集 + 天势注入（数字先做真）**：新增 `server/src/services/paipan.ts` 确定性排盘引擎 v1（干支历/八字/大运=lunar-typescript，紫微命宫/身宫=iztro；四柱十神、月令取格+打法映射 `data/baziPlaybook.ts`、日主强弱与喜用 v1 计分、大运时间线、年度逐月攻守、真太阳时经度校正；称骨暂缓待核表）+ `NatalChart` 表（userId 唯一、engineVersion 版本化，重排覆盖）。采集：`PUT /profile/bazi`（校验历法/性别/时辰/年份，缺 hour=三柱排盘，believe=false 只存偏好不排盘）+ `GET /profile/chart`；生辰偏好存 `Profile.extraJson.bazi`。注入：`buildGenContext` 组装 `ctx.tianshiLine`（`chartBriefing` 结构化简报 + 禁止 AI 自算铁律，随用户稳定放 stable 段命中提示词缓存；不信命理→`TIANSHI_OPTOUT_LINE` 降级指令；无命盘不注入）。前端：建档流新增第三步「天势档案（选填）」（阳/阴历、年月日、十二时辰含不确定、性别、出生城市、「不用命理视角」与跳过双出口），`api.saveBazi/myChart` + mock 分支（mock 不伪造命理结论）。测试：`test/paipan.test.ts` 6 条（已知八字 1988-03-15 逐项回归/两次排盘一致/农历等价/缺时辰/真太阳时午→巳/落库 upsert）+ `test/bazi.test.ts` 6 条（采集回显/校验/缺时辰/注入/降级/空白），全量 287/287 ✓；app tsc + weapp/H5 编译 ✓，H5 走查建档新步骤。已知边界记 AGENTS §13。影响面：server 排盘引擎/采集路由/上下文注入 + prisma + app 建档流 + AGENTS/CHANGELOG。
- **2026-07-02** · **品牌红线入档：禁止「米诺 / Mino」**：AGENTS §0 新增第 10 条强制指令（产品文案/提示词/交付物模板/代码标识/seed 一律用「军师参谋部」，从 Notion 原稿移植内容须先按 prompts README 映射去品牌）；存量残留（baseline 快照、`id:'mino'`、agents.ts 注释、双 prompt 目录合并）列入 §13 TODO 后扫。影响面：AGENTS 工程规范。

- **2026-07-02** · **M0 快赢周落地（V6.0 重构第一批，对应 Notion「③ 方案 Review」）**：①**执行闭环落库（PR-EX）**——新增 `Casefile/CasefileOrder/CasefileMetric` 三表（用户行级隔离，`casefile_order.aligned` 预留对齐率标注）+ `/casefile*` 路由（认可方案建案卷+按分节启发式拆军令、军令增/打卡/删、当日回填 upsert、本地案卷幂等导入），提取规则与原前端本地版一致（`services/casefile.ts`）；前端 `services/dossier.ts` 切 API（mock 模式沿用本地 storage 实现），页面接口异步化（执行页打卡乐观更新），老用户本地案卷首次拉取自动迁移；9 条集成测试覆盖提取/累积/打卡/回填 upsert/跨用户隔离/幂等导入。②**禁用词检查（PR-0a）**——`services/bannedWords.ts`（赋能/抓手/底层逻辑/颗粒度/范式转移），挂 gateway `traced()` 成功路径（所有 provider 的 chat/deliverable 输出恰好经过一次），命中写 `ai.banned_words` 审计、绝不拦截。③**V6.0 prompt 版本管理（PR-5a，完成）**——`data/agents.ts` 从 `server/prompts/strat.v6.md` 加载 strat 全文（缺失回退占位）；全文已从生产库只读取回入库（41711 字节/16168 字符，与 Notion 原稿差异：品牌「军师参谋部」+ 结尾结构化输出约束），仓库初始化即 V6.0，重取命令见 prompts/README.md。④**V6 专项评测集（PR-0b）**——seed 新增「V6.0 防呆与语气」4 用例（缺时辰/不信命理/禁用词与语气/排盘纪律），评测台可跑真实模型打分。服务端 275/275 测试 ✓，双端 tsc/构建 ✓。影响面：server schema+routes+services+seed+gateway、app dossier 服务与 home/studio/chat 页、AGENTS/CHANGELOG。
- **2026-07-02** · **5-tab 界面按设计稿全面还原（junshi-miniapp-effect.html）**：主色体系对齐设计稿——默认本命色改为墨绿（`data/colors.ts` 墨绿置首、`store` 默认 `green`、mock 用户与服务端 `benmingColor` 默认 `green`，`schema.prisma` 默认值同步；存量用户保留已存颜色），`app.scss`/`app.h5.scss` 新增固定角色色 token（`--green/--green-hero/--green-soft/--gold-deep/--gold-soft/--blue`，绿=判断/行动、金=军令/权益、红=风险，不随本命色切换）。底栏从悬浮胶囊改为设计稿平铺 5-tab（纸底+顶部发丝线+选中变色）。对话页：大标题头（对话+副题）+ 白底搜索 pill + 快捷卡补齐 6 张（+转成军令/今日执行）+ 通栏半透明线程列表（金色花名、两行摘要）。战局页：重排为 居中页头（案卷/刷新）→深绿军师判断 hero→metric 信号 3 卡→三势 force 卡→下一步动作 battle-goal→关联模块 linkmod（金 pill+tier 徽章）→现在不能做→今日献策（页尾保留）→绿渐变 CTA。执行页：exec-nav + 横滑战役卡组（今日战役深绿卡/军师献策三步/今日主令/提醒节奏）+ 督战紧凑行 + today-focus 深绿条 + 目标阶梯 4 格 + 软底 seg + 金边 command-card + task 打卡卡 + 软底数据回填。智库页：页头（上传/智库/市场）+ seg（案卷资产/数据源/能力/报告）+ 绿调上传区 + 状态格 + 资料树（真实 docs+分类框架）+ 暖金军师提示补充 + 数据源单卡行 + 能力分组行（chips+免费/深度/模块）+ 报告行。我的页：居中「我的军师系统」+ 深绿用户卡 + 统计/额度 3+3 卡 + 设计稿菜单 + 军师社群暖金卡 + 深度能力绿卡（企业版并入菜单行）。修复：H5 token 兼容层同步新变量（否则深绿 hero 失效）、home 导入顺序消除 CSS chunk 告警、`.claude/launch.json` autoPort。weapp/H5 编译通过 + tsc 0 错，H5 五 tab 截图逐页核对。影响面：app 五个 tab 页 + 全局 token/底栏 + server 默认色 + AGENTS/PRODUCT/CHANGELOG。
- **2026-07-02** · **修复小程序 common chunk CSS 顺序告警**：`pages/brief` 与 `pages/settings` 统一为先导入 `Icon`、再导入 `SafeHeader`，消除与 chat/work 分包页面相反的样式模块顺序；AGENTS §7.2 补充组件样式导入顺序约束。影响面：app 非 Tab 页导入顺序 + 工程文档。
- **2026-07-02** · **交互回归设计稿（消除偏差项）**：战局页军师判断卡改为纯展示深色卡（移除输入框与 chips，点按整卡进总军师对话；对话入口统一在首位 tab），关联模块行改显示负责军师；智库页 seg 分区上移置顶，「方法底座」并入模块分区改称「已启用 Skill · 方法底座」；我的页钻石卡新增真实本月产出额度行（tokenQuota 已用百分比/不限量），菜单新增「提醒与日历」（即将开放）。AGENTS §7.2 首屏层级约束同步改写为战局页口径。weapp/H5 编译通过 + tsc 0 错。影响面：home/thinktank/profile + AGENTS。
- **2026-07-02** · **5-tab 设计功能还原（前端先行）+ 执行闭环本地跑通**：新增 `app/src/services/dossier.ts`（本地战略案卷：认可方案→按分节启发式提取军令/风险锁→打卡→线索/咨询/成交回填→复盘 prompt，storage 按用户隔离，不预置业务结论）。chat：「认可方案」同时存方案库并生成案卷军令、council 导轨新增「转成军令」（取本轮最新成果）。执行页重写为军令台：今日战役卡（完成度进度条）+ 执行信号 + 总军师督战条 + 目标阶梯引导 + 今日军令打卡（手动添加/长按删）+ 数据回填表单 + 复盘前检查（真实状态）+ 周计划（近 7 天军令记录）+ 复盘视图（带真实数据发给经营参谋）+ 保留 AI 创作发布。战局页：新增当前案卷行、「现在不能做」风险锁（来自认可方案，无则隐藏）、信号对齐设计（案卷完整度=档案成熟度/待补资料/风险锁）、CTA 按案卷状态动态。智库资料区新增「军师提示补充」（真实 nextQuestions）；我的页新增 案卷/报告/方案 真实统计行。顺手清理：home goal 行重复分支、删除未引用的旧雪碧图头像（imagegen 版为唯一来源）。gap 清单（执行闭环服务端化/订阅提醒/数据源授权/模块状态/知识分类/军师协同引擎/三势结构化/目标阶梯/社群分班/跨域搜索）整理进 AGENTS §13。weapp/H5 编译通过 + tsc 0 错，weapp dist 1.3M。影响面：app 五个 tab 页 + chat + dossier 服务 + AGENTS/CHANGELOG。
- **2026-07-02** · **内置军师头像改为 imagegen 谋略人物系列**：新增 `app/src/assets/avatars/generated/*-imagegen.jpg` 六张 376px 商务漫画头像（general 诸葛亮意象、strat 鬼谷子意象、growth 姜子牙意象、ip 文曲星意象、ops 刘伯温意象、org 张良意象），`AdvisorAvatar` 改为引用新资产；旧 `src/assets/avatars/*.jpg` 保留为未引用备份。影响面：app 头像资产 + AdvisorAvatar + AGENTS。
- **2026-07-02** · **对话页拟人化改版（对齐设计稿「军师消息」样式）**：`pages/sessions` 重写为微信式消息列表——顶栏（历史/军师消息/＋新对话）、搜索框（客户端过滤军师与会话）、快捷补给横滑卡（知识库/数据源/模块市场/报告库）、总军师置顶（在线点）+ 常驻军师线程 + 「专业参谋」分组，行内容为拟人立绘 + 名号 + 花名 + 真实最近会话摘要；「历史」切换最近会话视图（保留长按删除）。新增 `components/AdvisorAvatar`（圆形立绘 + 白描边 + 在线点）与 `src/assets/avatars/*.jpg`（6 张 188px 立绘共 ≈136KB，从设计稿选定的 qimen-variant-bc-vivid-color 雪碧图按设计 CSS 坐标裁切；general/strat/growth/ip/ops/org 显式映射，其余就近复用）；`data/council.ts` 新增 `ADVISOR_ALIAS` 花名（玄衡/观澜/青衍/鸣璋/照微/云枢…）。chat 页头部改为 立绘+名号+花名+职责，问候/回复/成果/思考气泡的 who 行统一换成立绘头像。主包 dist 1.1M（<2M）。weapp/H5 编译通过 + tsc 0 错。影响面：sessions/chat 页 + 新组件与资产 + council 数据 + AGENTS。
- **2026-07-02** · **底部导航按设计稿重排**：底栏顺序改为 对话·战局·执行·智库·我的（对话居首=第一入口），并按设计稿改为五个平铺 tab、移除中间凸起「对话」圆形按钮（`custom-tab-bar` 删除 `tab-center/center-btn` 分支与样式）；`app.config.ts` tabBar list 同序，五个 tab 页 `setTab` 索引改为 0..4 对应新顺序（对话0/战局1/执行2/智库3/我的4）；启动页仍为 `pages/home`（登录门/建档弹层不动）。weapp/H5 编译通过 + tsc 0 错。影响面：custom-tab-bar + app.config + 五个 tab 页 + AGENTS。
- **2026-07-01** · **小程序 5-tab 重构（对齐 ai-pilot-temp 设计包的功能与动线，视觉沿用现有设计系统）**：tab 改为 战局(`home`)/执行(`studio`)/对话(`sessions`)/智库(`thinktank`)/我的(`profile`)，底栏中间「对话」改为切到军师参谋室。战局页以真实 `me.understanding` 渲染军师判断/待补线索/下一步动作，并提供三势判断方法入口；执行页承接案卷（真实 `projects`）+ 第 0 号军令 + 一日节奏 + AI 创作发布（原「智能体」tab 的 creative 网格与解锁权益保留于此）；对话页改造为参谋室（总军师置顶 + 专业军师线程真实会话摘要 + 快速诊断）；智库页改为分区工作台（资料=真实 `knowledgeDocs`、数据=数据源目录、模块=模块/Skill 市场、报告=真实版本化报告+方案库）。chat 页新增参谋室协同导轨（总军师派单/专业军师回主线/补上下文引导）与成果卡「认可方案→存方案库→去执行」。新增分包页 `packages/work/{bindings,market,community}`（数据源绑定/模块+Skill 市场/军师社群，均为诚实引导态，不写死客户数据）与静态目录 `src/data/{operatingSystem,council}.ts`；「我的」页新增数据源/模块/社群入口；方案库空态改指参谋室。原智库 advisory 顾问目录合并进参谋室线程（解锁弹层保留）。构建：weapp/H5 编译通过 + app tsc 0 错。影响面：app 全部 tab 页 + chat + 分包 + app.config + custom-tab-bar + AGENTS/PRODUCT 文档。
- **2026-06-24** · **修复生产部署脚本 SHA 插值**：`scripts/deploy-prod.sh` 将日志与远端命令中的 `$SHA` 改为 `${SHA}`，避免中文标点紧贴变量名时在 `set -u` 下被解析成未绑定变量，恢复 server/admin 部署流程。影响面：生产部署脚本。
- **2026-06-24** · **切换微信小程序 AppID 上传配置**：`app/project.config.json` 切到 `wx810ebe6dfef8e75f`；小程序上传/预览脚本默认读取项目配置里的 AppID，不再硬编码旧值；`server/.env.example` 与工程文档同步新的 AppID，上传私钥继续只通过本机 ignored key 文件传入。影响面：app 小程序项目配置 + 上传脚本 + server env 示例 + AGENTS。
- **2026-06-22** · **并发临界区加固**：权益点流水写入改为同用户 advisory lock 串行，新增 `reserveCredits/refundCredits/grantCredits` 支持图片/按张产出前预扣、异常退款与套餐赠送叠加；`/agents/:key/purchase` 在同一事务内完成扣费与开通，`applyPlanPurchase` 同事务更新套餐、钻石流水与 token 钱包，避免不同智能体并发购买双花和并发套餐发放丢充值。短信发放限频加同手机号场景锁，验证码消费改条件更新保证一次性；报告版本保存与智能体发布按资源加事务锁，避免并发版本号冲突；项目创建 slug 唯一键冲突自动重试、改名冲突返回 409。新增 `test/concurrency.test.ts` 覆盖购买、套餐发放、短信、报告版本和发布竞态，并收紧审计回归断言避免同秒日志排序误读。影响面：server credits/tokenQuota/purchase/sessions/agents/sms/reports/agentVersions/projects + tests + AGENTS。
- **2026-06-22** · **修复微信支付回调并发幂等**：`markPaidAndApply` 改为同一 `outTradeNo` 先拿 PostgreSQL 事务级 advisory lock，再读取/抢占/发放/写 `appliedAt`，避免 `status=paid && appliedAt=null` 窗口下并发成功回调重复入账；套餐权益发放与 token 额度授予支持复用当前 Prisma transaction client，避免 CI 并发回调下事务连接池饥饿；保留 `paid+appliedAt=null` 订单的后续回调恢复能力。AGENTS 同步购买/支付接口与 TODO 口径。影响面：server 微信支付/套餐发放服务 + 工程文档。
- **2026-06-21** · **关闭裸 IP 运营后台入口**：线上 Nginx 已将 `http://8.136.36.175/admin` 与 `/admin/` 改为 404，后台只保留 `https://wxapi.aibuzz.cn/admin/` 域名入口；`scripts/deploy-prod.sh` 公网 smoke 改为裸 IP 只验 `/api/health`、域名验 `/api/health` 与 `/admin/`，部署文档和 Nginx 模板同步裸 IP server 块约束。
- **2026-06-20** · **微信消息推送 URL 验签接口**：新增 `GET/POST /api/wechat/message`，按 `WECHAT_MESSAGE_TOKEN` 校验微信后台 `signature/timestamp/nonce`；GET 验签通过原样返回 `echostr`，POST 支持 XML 推送体并返回 `success`，为后续客服/订阅事件处理预留可信入口。`.env.example`、AGENTS/DEPLOYMENT 同步 Token 与公网 URL 说明，新增 `test/wechatMessage.test.ts`。
- **2026-06-20** · **时序知识图谱（Graphiti 式，P1 功能增强）**：新增 `GraphEntity/GraphRelation`（关系带 `validFrom/validTo/invalidatedAt` 时间窗）、`services/knowledgeGraph.ts`（实体去重、同主谓新事实软失效旧事实、`queryRelations` as-of 时序查询）、`gateway.extractGraphTriples`（真实模型抽三元组，mock 返回空）、`routes/graph.ts`（`POST /graph/extract`、`GET /graph/entities`、`GET /graph/relations?asOf=`）。新增 `test/knowledgeGraph.test.ts`（4 例）。
- **2026-06-20** · **@引用「记忆」候选分组（P1 功能增强）**：新增 `GET /memories`（tenant+user 隔离列本人长期记忆，可按项目/智能体/关键词过滤，权重优先）+ `routes/memories.ts`，供 @引用选择器单列「记忆」组（`resolveReferences` 早已支持 `kind:'memory'`）。SSOT 增 `MemoryCandidate`。
- **2026-06-20** · **运营只读看板（项目/报告）+ 报告重命名（P1 功能增强）**：新增 `GET /admin/projects`、`GET /admin/reports`（跨租户运营视图）；报告新增 `PATCH /reports/:id` 重命名（仅改展示名不动 slug，租户隔离）。SSOT 增 `AdminProjectItem/AdminReportItem`。（知识库看板与文档上传以 main 06-16 实现为准，本分支不再重复。）
- **2026-06-20** · **微信支付 v3 脚手架 + 幂等入账（P2 生产硬化）**：新增 `PaymentOrder` 状态机（created→paid→applied，`appliedAt` 幂等锚点）、`services/wechatPay.ts`（JSAPI 下单签名、回调 AEAD 解密、平台证书可选验签、`markPaidAndApply` 用 `updateMany where appliedAt:null` 原子抢占防并发双发）、`services/purchase.ts`（演示购买与回调共用发放）、`routes/pay.ts`（回调保留原文验签）。`/plans/:id/purchase` 改共享发放并在配齐支付后禁用（走 `POST /plans/:id/order`）。配齐 `WECHAT_PAY_*` 启用。新增 `test/wechatPay.test.ts`（4 例）。SSOT 增 `WechatOrderResult`。测试改 `--test-concurrency=1`。
- **2026-06-20** · **缓存抽象 + 可插拔内容审核（P2 生产硬化）**：新增 `services/cache.ts`（默认内存，配 `REDIS_URL`+可选依赖 `ioredis` 切 Redis，动态 import 失败回退内存）与 `services/moderation.ts`（provider 可选 `keyword`/`http`，`MODERATION_FAIL_OPEN` 控抖动策略）。`gateway.ts` 的内存缓存与内联关键词审核改调这两个服务，保留 main 的「启用技能不缓存」语义。`.env.example` 增 `REDIS_URL`/`MODERATION_*`；`optionalDependencies.ioredis`。
- **2026-06-20** · **用户登录态 JWT 化（P2 生产硬化）**：新增 `services/userToken.ts`（HS256，零依赖）。配 `APP_JWT_SECRET` 后 `/auth/*` 登录签发带 `sub/iat/exp` 的 JWT；`resolveUser`、审计 HTTP 钩子、`adminAuth` role 路径、`ownedKeysForHeader` 统一经 `verifyUserToken` 解析身份。未配密钥时回退历史 `token=userId`，`APP_JWT_REQUIRED=true` 强制只认 JWT。新增 `.env.example` 三个变量、单测 `test/userToken.test.ts`。
- **2026-06-20** · **存库密钥 AES-256-GCM 加密（P2 生产硬化）**：新增 `services/secretBox.ts`（AES-256-GCM，零依赖），对 模型/Dify/技能库 密钥写时加密、读时解密；密文带 `enc:v1:` 前缀，历史明文自动兼容；未配 `APP_ENCRYPTION_KEY` 时透传明文。接入 `aiConfig/context/skillTools/admin`；新增回填脚本 `npm run secrets:encrypt`、单测 `test/secretBox.test.ts`、`.env.example` 增 `APP_ENCRYPTION_KEY`。
- **2026-06-16** · **知识库重构为「上下文按用户」的文档管线 + 检索可观测（架构定调：自建，不改 Dify）**：基于信息架构（短期记忆=会话 / 长期记忆=用户×顾问 / 知识库=租户 RAG / 军师档案=实时合成）定两条决策——①上下文按**用户**隔离（记忆、军师档案不下沉到项目）②要支持**文档上传**。分四期（P1–P4）落地。影响面：server + shared + admin + app 全栈。
- **2026-06-16** · **P1 文档上传管线 + 知识检索改用户级**：`KnowledgeItem` 加 `status/fileName/fileType/fileSize/fileKey/error`(db push)；新增 `docParse.ts`（PDF=pdf-parse 2.x `PDFParse.getText` / Word=mammoth / Excel=xlsx / MD·TXT，重型库**按需动态 import**，`String.fromCharCode(0)` 剔 NUL 防 Postgres TEXT 拒存）、`ossUpload` 加 `ossPutBuffer`(私有 ACL)+`ossSignedUrl`(签名 URL 强制公网 host)+`ossDelete`；`knowledge.ingestUploadedFile`（原件→OSS→建 `parsing` item→**异步** `processDocument` 解析+切片+嵌入→`ready`/`failed`）、`reembedItem/getKnowledgeDetail/listKnowledgeDocs/knowledgePreviewUrl`，抽 `chunkAndEmbed` 入库+重嵌共用；`@fastify/multipart`(≤20MB) + 用户路由 `POST /knowledge/upload`、`GET /knowledge/docs`、`GET /knowledge/:id`、`POST /knowledge/:id/reembed`、`GET /knowledge/:id/preview`。**检索改用户级**：`hybridSearch` 由 `projectId` 硬过滤改 `userId` 过滤 + 当前项目仅 `+0.05` 加权（`vectorSearchChunks` 同步），`context.ts` 传 `userId`。`ossConfigured` 在 `NODE_ENV=test` 恒 false（不打真实 OSS）。契约加 `KnowledgeDocRow/KnowledgeDetail/KnowledgeChunkRow/KnowledgeUploadResult`。改 TC-R（同用户跨项目可召回）+ 加 TC-KB（上传→ready→可召回 / 不支持类型→failed）。影响面：server schema/docParse/ossUpload/knowledge/retrieval/vectorStore/context/app.ts/routes + contracts。
- **2026-06-16** · **P2 检索调试台**：`retrieval.hybridSearchDebug`（展开每候选 sem/kw/融合分 + rerank 前后名次，不做 TopK 收口）+ `retrievalDebug.ts`（聚合 embed/rerank 生效状态 + 候选 + `recallMemories` + `buildGenContext` 实际注入的知识/军师档案行）；`POST /admin/retrieval-test`。admin 新增「检索」tab：选用户 + 问题 → 看命中/分数/rerank/记忆召回/最终注入上下文，把「embedding/rerank 到底生效没」一把闭环。契约加 `AdminRetrievalDebug/RetrievalDebugCand`。影响面：server retrieval/retrievalDebug/admin.ts + contracts + admin App/api。
- **2026-06-16** · **P3 运营端「用户上下文中心」**：用户详情从「只有智能体开通」扩成上下文面板——**军师档案**（成熟度/四段/缺口，只读）+ **长期记忆**（按顾问、可删、记审计）+ **知识库**（文档状态/切片钻入/重嵌/删除/代上传）。新增 `adminUserContext.userContextView`、`memory.listUserMemories/deleteUserMemory`；`GET /admin/users/:id/context`、`DELETE …/memories/:mid`、`GET/DELETE …/knowledge/:kid`、`POST …/knowledge/:kid/reembed`、`POST …/knowledge/upload`（代上传）。契约加 `AdminUserContext/AdminUserMemory`；admin `api.uploadUserKnowledge`(FormData) + `.file-hidden`。lint:ui + tsc 绿。影响面：server adminUserContext/memory/knowledge/admin.ts + contracts + admin。
- **2026-06-16** · **P4 小程序「我的资料库」**：新增 `packages/work/knowledge` 页——上传文档（weapp `chooseMessageFile` + `Taro.uploadFile` multipart；H5 提示去小程序内传）、列表展示解析状态/切片数/大小、删除；`api.knowledgeDocs/knowledgeDetail/reembedKnowledge/uploadKnowledge`（`uploadKnowledgeFile` 走 Taro.uploadFile）；profile 加「我的资料库」入口、`app.config` 注册子包页。**待小程序发版**。影响面：app api/profile/app.config + 新增页。
- **2026-06-16** · **运营后台「知识库」视图 + 维度体检/一键重嵌**：新增 admin「知识库」tab——看用户知识库被切片/嵌入加工的状态（每项：归属租户、kind、切片数、嵌入维度），并做「维度体检」把之前**静默**的维度不匹配显式化（当前嵌入维度 vs 存量切片/记忆维度，不一致→标「旧维度·需重嵌」+ 待重嵌计数），配「重新嵌入存量」按钮。后端 `services/knowledgeAdmin.ts`（`knowledgeView` + `reembedAll`，与 `scripts/reembed.ts` 共用）、`GET /admin/knowledge` + `POST /admin/knowledge/reembed`（记审计）；`embedding.embeddingDim()` 探维度不记基建用量。契约加 `AdminKnowledgeView/AdminKnowledgeItemRow/ReembedResult`。影响面：新增 server knowledgeAdmin + admin.ts 路由 + embedding + contracts + admin App/api。
- **2026-06-16** · **嵌入/重排 token 消耗计量（与用户用量区分）**：`embed()`/`rerank()` 真实调用从响应取 `usage` token 数（rerank 不报时按字符粗估），经 `usage.recordInfraUsage` 落 `token_usage`(`kind=embedding|rerank`、无 user 归属、不扣额度)。`tokenUsageSummary` 把行按 kind 拆成「用户产出(chat/deliverable)→totals/byModel/byDay/topUsers」与「检索基建→infra[]」；契约加 `TokenUsageKindStat` + `AdminTokenUsageView.infra`；admin「Token 用量」看板单列「检索基建消耗」段(嵌入/重排 token+成本，未配单价则成本计 0)。加 Y4 测试。线上实测 embed→infra 记录、与用户 totals 分离。影响面：server embedding/rerank/usage + contracts + admin。
- **2026-06-16** · **存量数据重嵌 + 嵌入「真实生效」核查**：发现线上启用远程 `bge-m3`(1024维) 后，**存量知识库切片(5)+长期记忆(18)仍是开启前入库的 256维本地向量** → 查询1024维 vs 存量256维 → `cosine` 维度不匹配返回 0 → 向量召回**静默失效**（只剩关键词命中）。已用现跑 `embed()` 重嵌全部为 1024维（cosine(查询,同源切片)=0.871 验证召回恢复）。新增可复用脚本 `scripts/reembed.ts`(`npm run db:reembed`，知识库+记忆，pgvector 开启则双写)——**切换嵌入来源后必跑**。运行时 embedding/rerank 经 live 探针确认在真跑(embed→1024、rerank 重排)。影响面：新增 server scripts/reembed + package.json。
- **2026-06-16** · **修复模型切换 400（空 JSON body 被拒）**：上一条 `npm install`(装 ali-oss)把 `fastify` 从 5.1 升到 5.8.5，新版对「`Content-Type: application/json` 但 body 为空」严格抛 `FST_ERR_CTP_EMPTY_JSON_BODY`(400)；而 admin/app 的请求封装无条件带 json 头，无 body 的 POST（如 `activate`、新加的报告渲染接口）就 400。修复：`app.ts` 加自定义 `application/json` content-type parser，空体解析成 `{}`（非法 JSON 仍 400）。一处修复覆盖所有无 body 接口。加 `H3` 回归测试。线上实测空体 activate 由 400→200。影响面：server app.ts。
- **2026-06-16** · **OSS 改用 ali-oss SDK**：`ossUpload.ts` 从手写签名换成官方 `ali-oss`（更易维护/扩展：删除/签名URL/STS/图片产出存储），接口不变(`ossConfigured`/`ossPutHtml`)，对象 public-read，endpoint 优先(内网)。新增 `ali-oss` + `@types/ali-oss` 依赖——**prod 部署需 `npm install`，且 `node_modules` 属主须先 `chown -R junshi`（否则 EACCES）**。已部署并实测仍返回 OSS 公网链接、200。影响面：server package.json + ossUpload + env(`AEP_CDN_OSS_REGION`)。
- **2026-06-16** · **嵌入模型从「模型接入」表单移除（embedding 全局化收口）**：嵌入/重排是「检索增强」全局配置，但「添加/编辑模型」表单仍有 per-model `embeddingModel`，且 `aiConfig.syncActiveSetting` 切换对话模型时会把它(多为空)拷进 `ai_setting.embeddingModel` → **静默清空全局嵌入模型、embedding 退回本地**。修复：syncActiveSetting 不再同步 embeddingModel；admin 模型表单去掉该字段（改提示「在检索增强处统一配」）。影响面：server aiConfig + admin ModelView。
- **2026-06-16** · **检索增强「生效」状态可视化**：admin「检索增强」加状态徽标（嵌入 远程·model / 本地兜底；重排 远程·model / 未启用），并提示「配置可用≠每次成功，点测试增强项实地探活；失败静默回退本地」。影响面：admin ModelView。
- **2026-06-16** · **小程序成果卡「网页版」按钮（render_report 触发）**：`app` 成果卡新增「网页版」→ 调 `POST /sessions/:id/messages/:mid/report`（OSS 托管）→ 复制分享链接(setClipboardData)。`api.renderReport`、`Msg.messageId`(从 `GenResult.messageId` / 会话还原 `m.id` 带入)、ReportCard `onShare`。**待小程序发版**(weapp build+上传)。影响面：app api/chat/ReportCard。
- **2026-06-15** · **报告网页版托管到阿里云 OSS（不暴露后端域名）**：新增 `services/ossUpload.ts`（手写 OSS 签名 V1，用 `node:https` 而非 fetch——后者丢 `Date` forbidden header 致签名失败；无 SDK，对齐 sms.ts），对象 `public-read`。`publishReport` 配齐 `AEP_CDN_OSS_*`(env.ts) 即上传 OSS 返回公网静态链接 `https://<bucket>.oss-...aliyuncs.com/<prefix>/<id>.html`，否则回退 `/api/r/:id`；上传走内网 endpoint(免流量)、分享用公网 baseUrl；DB `report_html` 行保留。已部署 prod 并实测(返回纯 OSS 链接、公网 200)。影响面：server env/reportHtml + 新增 ossUpload。
- **2026-06-15** · **技能与「模型接入方式」解耦**：自建技能（工具调用）原本只在 per-agent 自定义 OpenAI 端点(`providerMode=openai`)下生效，跟随全局模型(inherit)的智能体会被 `resolveAgentRuntime` 丢弃 skillsConfig 且全局路径不跑工具循环。现 `GenContext` 增 `skills` 字段，`buildGenContext` 对**所有** agent 注入 `agent.skillsConfig`；`gateway` 全局 chat/deliverable 路径在 `live==='openai'` 且技能启用时改走 `openaiChatWithTools/openaiDeliverableWithTools`（工具产出绕过结果缓存），`resolveAgentTools(rt)`→`skillToolsFor(ctx)`；admin 智能体详情把「启用技能」区从 `openai` 块移到 `mode!=='dify'`（inherit/openai 均可配，dify 自带编排除外）。纯增量：未启用技能的现有 agent 行为不变。影响面：server schema/context/gateway + admin AgentDetailPanel。
- **2026-06-15** · **运营后台设计系统全面收口 + 强制约束**：修掉裸 `gh`（无全局规则→无样式原生控件）等组件误用，取消→`ai-btn ghost`、列表行动作→`mini-btn[.danger]`、测试连接→`ai-btn ghost auto`；新增 `--success` token 并把 CSS/TSX 里硬编码的成功绿/危险红/`#F3F1EA`/`#969BA1`/账户菜单与弹层遮罩等全部改走 `var()` 或组件类（新增 `.empty/.acct-menu/.modal-scrim/.usage-num.ok/.blk-d.ok/.err/.ai-btn.auto/.ai-preset.add`）。新增设计系统 linter `scripts/audit-admin-ui.mjs`（未定义 class / 内联硬编码色 / 一次性 inline 控件样式 / CSS 裸 token 色），接入 `admin` 的 `npm run build`（`lint:ui`）。规范写入 `admin/DESIGN.md「Engineering Compliance」`，并加入 `AGENTS.md` §0 强制指令 #9。影响面：admin 前端 + 文档 + CI 约束。
- **2026-06-15** · **Token 成本核算单价（内部审计）**：`AiModel` 增 `priceInput/priceOutput/priceCachedInput`（元/1M，SSOT + prisma db push），运营在「模型」表单填；`aiConfig.resolveModelRate` 只认配置单价、**没配则计 0 不回退**（删除内置价表 `MODEL_RATES/rateFor/DEFAULT_RATE`），`usage` 写库按单价算 `costMicros`，看板「成本」汇总、未配标「未配价」。影响面：schema/contracts/aiConfig/usage/modelPrices/admin。
- **2026-06-15** · **可插拔技能体系 + HTML 报告作为 output 技能**：技能带 `kind`（`tool` 模型调用 / `output` 产出后处理）；`tools/registry` 可插拔注册，`render_report` 为内置 output 技能（包 `reportHtml`）；网页报告改**按需生成**（`POST /sessions/:id/messages/:mid/report` 跑该 agent 的 output 技能），`selectableMeta` 统一吐 kind，admin 技能库按 kind 展示。影响面：server tools/skills/sessions + contracts + admin。
- **2026-06-15** · **网页报告服务端品牌化渲染**：`reportHtml.ts` 重写为「军师·战略参谋部」战略报告版式（封面格言/章节印章/落款印章/免责），数据契约不变。影响面：server reportHtml。
- **2026-06-15** · **固化生产部署为通用脚本**：新增 `scripts/deploy-prod.sh`，默认发布当前 git HEAD 到固定 ECS `ecs-user@8.136.36.175`，覆盖 `server + admin` 并可用 `DEPLOY_H5=1` 补发 H5；AGENTS §11 与 `docs/DEPLOYMENT.md` 运维段改为引用脚本入口与覆盖变量，明确 `/opt/junshi` 是上传包式部署、`.claude/worktrees` 是工作树副本，不再把远端 git 探测作为例行部署步骤。- **2026-06-15** · **统一技能库新增/编辑组件语汇**：运营端技能库「新增技能」入口改用后台统一 `add-btn full`，新增/编辑表单改用 `crd new-agent`、`ai-field`、`ai-btn` 组件组合，删除动作改用 `mini-btn danger`，去掉局部 `sv/gh` 与 inline button 样式，保持与智能体、套餐、模型配置页一致。- **2026-06-15** · **优化审计页移动端扫描与详情排查体验**：运营端审计页在窄屏下从横向宽表切换为紧凑事件流，单条日志按状态、接口/动作、时间、摘要、用户/IP 分区展示，避免手机端横向滚动和信息挤压；每条日志可点击打开详情面板，查看完整账号上下文、请求状态、IP/UA 与原始 payload；桌面端仍保留高密度表格。- **2026-06-15** · **审计页收敛为用户 API 单行列表**：`GET /admin/audit-logs` 默认过滤 `admin.*` 后台自身行为，保留用户 API、登录尝试和业务动作，显式 `includeAdmin=true` 才返回后台日志；运营端审计页由卡片明细改为紧凑单行表格，展示时间、状态、方法、接口/动作、用户、IP 与摘要，避免 payload 默认展开占用过多空间。- **2026-06-15** · **扩展审计为全量排查日志**：`services/audit.ts` 改为记录除健康检查外的所有 `/api/*` 请求，覆盖匿名、无效 token、登录、后台与用户行为，并写入方法、路径、状态码、耗时、IP、UA、鉴权状态和脱敏后的请求摘要；登录、短信、微信/本机号/运营商入口与后台账号登录/初始化/改密新增成功失败语义审计；`AdminAuditItem` 与运营端审计页增加摘要、状态徽标、路径、账号/租户、IP/UA 和更完整 payload 明细，便于后续定位登录失败、权限失败与异常请求。- **2026-06-15** · **优化首页首屏层级与底栏质感**：`pages/home` 将三张同构「推荐产出」卡收敛为单组「可以先做」列表，强化对话输入作为首页主行动，并避免静态入口伪装成个性化优先级；`custom-tab-bar` 降低玻璃装饰并补清晰选中态，减少首屏认知负担与模板感。AGENTS 同步记录首页层级约束。- **2026-06-14** · **配置短信验证码模板并补登录链路文档**：`server/.env.example` 将阿里云短信模板固定为 `SMS_508120103`；AGENTS/DEPLOYMENT/SMS_LOGIN/ROADMAP 同步短信验证码、本机号一键登录与 JWT 待生产化状态，后续线上部署需在服务端环境写入同一模板号。- **2026-06-14** · **拆分 AGENTS 变更日志**：新增 `docs/CHANGELOG.md` 承接历史变更日志，`AGENTS.md` 只保留维护约定与入口链接，减少后续 agent 初始加载上下文；§0/§14 同步改为要求在独立 changelog 顶部追加记录。
- **2026-06-14** · **沉淀常用调试/部署/实时预览指令**：§11 新增本地三端调试、小程序 mock/server 真机预览、`screen` 实时 watch、DevTools `auto-preview/preview`、服务器升级发布与微信小程序上传路径，后续 agent 可直接按 AGENTS 执行常用操作。
- **2026-06-13** · **新增小程序上传版本记录**：新增 `docs/WEAPP_RELEASES.md` 作为微信小程序上传版本 ledger；§11 上传约束改为引用该文件，要求上传命令版本号/描述与记录一致，AGENTS 不再承载每次上传明细。
- **2026-06-13** · **军师档案改为访谈式补全**：登录弹层「AI 起名」改为 spark 图标按钮；`pages/brief` 的补档案动作改为“让军师来问我”，进入对话时明确访谈模式；后端过滤 `用户123/企业123` 占位名，访谈请求跳过旧项目/知识库召回，模型 guard 改为自然追问，避免把内部约束说给用户或先分析旧报告。
- **2026-06-13** · **军师档案入口化**：将「经营底稿」更名为用户更易懂的「军师档案」；`pages/profile` 只保留菜单入口，不再在我的页首页平铺完整内容；新增 `pages/brief` 详情页展示完整档案与待补问题。
- **2026-06-13** · **新增注册花名与军师档案**：`GET /auth/suggest-name` 返回古典武侠/军事花名，登录弹层新增可选称呼输入与「AI 起名」，花名只写用户称呼不写公司；SSOT 新增 `ClientUnderstanding`，`/me` 返回「军师档案」，我的页只保留菜单入口，详情页展示经营身份/创业路径/当前难题/沉淀资料/待补问题；`buildGenContext` 将同一档案注入模型上下文，运行时 guard 明确禁止编造客户事实，资料不足先追问。
- **2026-06-13** · **修复智能体解锁门禁被旧接口冲掉**：`store.loadAgents()` 合并线上 `/agents` 与本地 `DEFAULT_AGENTS`，当旧后端缺少 `billing/price/owned` 时保留本地权益字段，避免标 `💎xN` 的 `unlock` 智能体被误判为可直接进入对话。
- **2026-06-13** · **扩展线上智能体内容同步**：`server/scripts/syncAdminContent.ts` 现会同步智能体基础展示字段、`billing/price/gift` 权益字段、提示词与记忆配置，并继续保留线上上架/下架状态，避免旧库新增列默认 `free/0` 后把专项能力误开为免费。
- **2026-06-13** · **修复成果缓存串公司抬头**：`llm/gateway.ts` 的结构化成果缓存 key 纳入 `companyName`、行业、阶段、痛点与项目名，避免不同用户相同输入复用旧成果导致报告 meta 不带当前公司；`.gitignore` 排除微信预览二维码/信息文件，Docker 临时 Postgres + Node 容器完整测试用于回归验证。
- **2026-06-13** · **拆分产品说明并统一智能体钻石价格**：新增 `PRODUCT.md` 承接产品定位、信息架构、文案口径、企业事务操作系统和升级方向；`AGENTS.md` 收敛为工程入口与约束摘要。前台智能体费用展示新增 `services/format.ts`，智库/工坊卡片与专项能力弹层将「启用需 N 点」「每次产出 N 点」「用 N 点启用」统一改为 `💎xN` / `💎xN/次` 口径。
- **2026-06-13** · **沉淀小程序工程约束清单**：§0 新增小程序改动前置检查要求，§7.2 将项目配置、原生 tabbar、overlay key、登录弹层归属、键盘避让、401/网络错误、H5/小程序样式隔离、分包控重与真机排版修复收敛为防回归清单，后续改 `app/` 需先对照执行。
- **2026-06-13** · **彻底避免真机默认底栏回弹**：`services/tabbar.ts` 移除 `Taro.showTabBar` 分支，`store.setOverlay(false)` 关闭弹层时只恢复自定义胶囊底栏并继续强制 `hideTabBar`，避免真机偶发出现微信默认底栏与自定义悬浮底栏并存；AGENTS 更新底栏约定，明确 custom tabBar 模式下不得 show 原生 tabbar。
- **2026-06-13** · **修复对话页键盘顶起整页**：`pages/chat` 禁用页面级滚动，输入框关闭 `adjustPosition` 并改为监听键盘高度设置 `--keyboard-height`，让输入区随键盘上移但头部/问候卡不再被推到系统状态栏下方；AGENTS 同步更新对话输入兼容约定。
- **2026-06-13** · **修复小程序 High 级 review 项**：`app/project.config.json` 切为正式安全口径（开启 urlCheck/es6/enhance/postcss/minified），删除根目录误生成 DevTools 配置并保留本机 `app/project.private.config.json` 覆盖局域网预览；新增 `store.handleApiError`，会话/项目/方案库/报告/方案与专项能力弹层不再把 401/网络错误吞成空态。
- **2026-06-13** · **修复小程序 Medium 级 review 项**：`custom-tab-bar` 移除 250ms/1500ms 常驻轮询，改用 `eventCenter` 与页面 `useDidShow` 触发式同步；项目工作台/项目详情/方案库/报告页移动到 `packages/work` 分包，`pages/profile` 与 `pages/chat` 配置预加载，降低后续主包膨胀和启动风险。
- **2026-06-13** · **前台商业文案去促销化**：首页「智库 · 赠送顾问」改为「常用顾问」，「军师为你发现」改为「今日经营线索」；智库/工坊/专项能力弹层/方案弹层/我的页/对话错误提示统一将“赠送、付费解锁、充值、算力”降级为「可用、已启用、专项能力、方案与产出额度」等工作台口径；同步 mock 与 seed 套餐 feature 文案，避免用户感到首屏在卖权益。
- **2026-06-13** · **智能体权益/解锁计费与运营后台鉴权**：SSOT 新增 `AgentBilling`、`Agent.billing/price/owned`、`AgentPurchaseResult` 与后台用户开通类型；Prisma 新增 `UserAgent`，`Agent` 增加 `billing/price`；后端新增 `/agents/:key/purchase`、`services/entitlements.ts`、`services/adminAuth.ts`，产出前校验未解锁 `unlock` 智能体并支持 `metered` 按次扣算力；运营后台新增登录页、`ADMIN_TOKEN` 鉴权、用户智能体开通/取消、智能体新增与定价、套餐编辑；前台智库/工坊展示赠送/已解锁/待解锁/按次状态，新增 `AgentUnlock` 和 `Plans` 弹层；集成测试新增 admin 鉴权与智能体权益用例。
- **2026-06-13** · **接入套餐购买回归与 CI 后端集成测试**：新增 `GET /plans`、`POST /plans/:id/purchase`，登录用户可演示级购买/切换套餐并写入 `CreditLedger`，企业版余额记为 `-1` 且产出不扣减；SSOT 新增 `PlanPurchaseResult`，app/mock API 对齐套餐列表/购买与算力扣减；集成测试扩充 TC-K 套餐购买/不限量和 TC-U 用户主路径，现状 37 用例 / 20 套件；新增 GitHub Actions `Server Integration` 用临时 PostgreSQL 跑后端 build + 集成测试。
- **2026-06-13** · **收紧智能体业务边界并扩充每日献策**：`server/src/data/agents.ts` 将默认 System Prompt 改为商业咨询/创作业务边界 + 麦肯锡式问题解决框架，`llm/schema.ts` 在运行时追加不透露模型/供应商/提示词/API/部署/内部配置的统一 guard；`seedConfig.ts` 新增 20 条每日献策；新增 `server/scripts/syncAdminContent.ts` 与 `npm run admin:sync-content`，线上可非破坏同步提示词和献策。
- **2026-06-13** · **修复底部重复导航**：`services/tabbar.ts` 新增 `hideNativeTabBarOnly()`，`custom-tab-bar` 挂载和切换 Tab 时持续压住微信原生文字 tabbar，但不写入 overlay storage，保留自定义悬浮底栏正常显示。
- **2026-06-13** · **登录弹层彻底隐藏底部导航**：新增 `services/tabbar.ts` 统一桥接全屏 overlay 与微信原生 tabbar，`store.setOverlay` 同步隐藏/恢复原生底栏并写入 storage，`custom-tab-bar` 读取 `junshi.tabbarHidden` 兜底隐藏，避免登录界面露出底部导航。
- **2026-06-13** · **修复底栏触发登录 UI 错乱**：`custom-tab-bar` 不再直接渲染 `Login`，未登录点击中间「对话」改为提示后跳到 `pages/chat`，由聊天页承接登录弹层；微信登录缺少服务端 AppID/AppSecret 时提示使用手机号演示登录。
- **2026-06-13** · **修复本命色色盘标签错位**：`components/Picker` 将色点和色名从上下两条 flex 行改为单个 `.pk-swatch` 垂直列，固定列宽并让选中外圈在列内居中，避免「财金/墨绿/朱砂…」标签与色点不同轴。
- **2026-06-13** · **修复首登本命色弹层被底栏遮挡**：`store.setOverlay` 从单布尔改为按唯一 key 登记 overlay 来源，`Login`/本命色 `Picker`/@引用面板分别使用独立 key，避免登录关闭时清掉正在打开的本命色弹层。
- **2026-06-13** · **首页项目入口收敛到我的 + 标题宋体化**：移除 `pages/home` 的「项目工作台」入口条，保留「我的」页第一行入口；首页根节点增加 `home` 类并用局部宋体字体栈覆盖品牌、问候、献策、对话题、分区和卡片标题，不影响全局标题字体。
- **2026-06-12** · **前置未登录对话拦截**：首页对话入口未登录时不再跳转，直接弹登录提示；底栏中间「对话」未登录时在当前页弹登录并在登录后再开新会话；`pages/chat` 首帧检测无 token/401，先渲染兜底问候并立即弹登录，避免先白屏再显示登录。
- **2026-06-12** · **前台产品化披露 Agent Memory**：`pages/chat` 顶部记忆条改为「专属理解」表达，问候气泡新增轻量说明卡，披露顾问会参考企业档案、对话偏好和引用资料；记忆写入成功提示改为“专属理解已更新/已校准业务偏好和判断口径”，避免直接暴露后台术语。
- **2026-06-12** · **运营后台改为全屏无边框并补严记忆主开关**：`admin/src/styles/admin.css` 去掉本地后台手机壳边框、圆角、阴影和页面外边距，改为占满视口；`services/context.ts` 在 `longTerm=false` 时不再召回既有长期记忆，`services/memory.ts` 在 `longTerm=false` 时不再写入成果反馈记忆，使 Agent Memory 主开关语义与后台配置一致。
- **2026-06-12** · **扩充运营后台为真实管理台**：SSOT 新增 `AdminUserItem/AdminUsageView/AdminAuditItem`；后端新增 `/admin/users`、`/admin/usage`、`/admin/audit-logs`，概览改为读取真实用户/会话/成果/算力/审计数据；新增 `services/audit.ts` 统一秒级审计时间与小程序 API 行为审计，登录/建档/产出/存库/汇总/后台配置变更写入语义审计；运营端新增用户、消耗、审计模块，顾问页支持功能上架/下架并记录审计，底部导航改为横向滚动以容纳真实后台模块。
- **2026-06-12** · **修复运营后台本地预览边框越界**：`admin/src/styles/admin.css` 收紧手机壳宽高为视口安全值，给滚动容器/表单/卡片/flex 子项补 `min-width:0` 与长文本断行，并在窄屏下让新增/模型操作按钮自动换行，避免本地 `npm run dev` 预览时边框或内容横向溢出。
- **2026-06-12** · **接入微信小程序账号登录**：新增 `POST /auth/wechat-login` 与 `services/wechat.ts`，服务端用 `WECHAT_MINI_APPID/WECHAT_MINI_SECRET` 调 `jscode2session`，按 openid/unionid 注册或复登并保留 `session_key` 不下发；`User` 增加 `wechatOpenId/wechatUnionId/wechatLinkedAt`；小程序 server 模式登录弹层新增「微信账号登录」，H5/mock 保持手机号演示登录；补后端集成测试、`.env.example`、部署/测试文档。
- **2026-06-04** · **统一非 Tab 页顶部安全区与报告页排版**：新增 `components/SafeHeader`，对话/项目/项目列表/方案库/报告页统一按微信胶囊实测值避让状态栏和右侧胶囊，移除各页独立 `env(safe-area-inset-top)` 头部实现；报告详情页优化版本卡、模式切换与文档正文间距，成果卡/报告/对话要点列表改用块级 Markdown 渲染，避免 `**` 等标记在真机原样显示。
- **2026-06-04** · **格式化 AI 返回 Markdown 文档**：新增 `components/MarkdownText` 轻量 Markdown 渲染器，覆盖标题/段落/列表/引用/加粗/代码；`pages/chat`、`ReportCard`、`pages/report` 接入，避免模型返回的 Markdown 原文未格式化显示。
- **2026-06-04** · **新增对话 AI 思考动效**：`pages/chat` 在 `busy` 状态下渲染对话流内思考气泡，包含顾问身份、三点 pulse 动画与“正在梳理上下文”提示，并在发送后自动滚到底部，避免等待模型返回时页面像卡死。
- **2026-06-04** · **明确小程序网络/合法域名错误**：`services/api.ts` 捕获 `Taro.request` reject，根据 `errMsg` 提示 request 合法域名需配置 `https://wxapi.aibuzz.cn` 或网络失败，避免小程序端请求未到服务器时仍显示泛化“产出失败”。
- **2026-06-04** · **修复小程序对话输入无法输入**：`pages/chat` 输入框新增整条输入区 focus、显式 `type=text`、`cursorSpacing/adjustPosition/alwaysEmbed`，`onInput` 返回当前值并由 `onConfirm` 直接用事件值发送；补 `.chat-log min-height:0` 与 `.cinput min-width/width`，提升真机输入框可点、可输、可发送稳定性。
- **2026-06-04** · **修复小程序 Chat/Studio 顶部界面错位**：`pages/chat` 用微信胶囊实测值设置顶部栏 padding 与右侧避让，避免标题/生成纪要落到状态栏或胶囊下；全局 `.kicker/.h1` 改为块级标题，`pages/studio` 补齐 hero、分组标题与两列智能体卡样式，修复标题文字挤成一行和工坊列表排版缺失。
- **2026-06-03** · **修复 H5/小程序视觉差异**：新增 `app/src/app.h5.tsx` 在 H5 手动挂载同款胶囊自定义底栏，新增 `app/src/app.h5.scss` 给浏览器根节点补设计 token、隐藏 Taro H5 默认 `weui` tabbar，并保持小程序 `page` + 原生 custom-tab-bar 路径不变。
- **2026-06-03** · **清理本地生成物跟踪噪声**：`.gitignore` 增加本地评审产物、微信开发者工具私有/误生成配置、Taro CLI tarball、根目录空 `package-lock.json` 忽略规则；还原 `server/package-lock.json` 的 npm 元数据抖动，保持工作区只显示真实代码/配置变更。
- **2026-06-03** · **修复运营后台无尾斜杠访问**：`deploy/nginx.conf.example` 增加 `location = /admin { return 301 /admin/; }`；ECS Nginx 已同步 reload，避免访问 `/admin` 时落入 H5 首页 fallback。
- **2026-06-03** · **修复对话页未登录错误提示**：`pages/chat` 增加登录态兜底，未登录发送/401 token 失效时弹登录并提示“请先登录/登录态失效”，402 算力不足也显示明确文案，避免统一落成“抱歉，产出失败了”。
- **2026-06-03** · **H5 server 构建环境注入修复 + IP 测试部署**：`app/config/index.ts` 显式注入 `TARO_APP_MODE/TARO_APP_API`，`app/src/services/config.ts` 直接读取注入常量，避免浏览器运行时拿不到构建期变量而退回 mock/default；已用 `TARO_APP_API=http://8.136.36.175/api` 重新构建 H5 并部署到 ECS（`/`=H5，`/api`=后端，`/admin/`=后台）。
- **2026-06-03** · `project.config.json` AppID 设为 `wx05a49967e2adb557`；尝试用 miniprogram-ci 上传，被云端网络白名单拦截（`servicewechat.com` 未放行），改为本机上传（见 §13 TODO / §11）。
- **2026-06-03** · **部署文档与模板**：新增 `docs/DEPLOYMENT.md`（架构图 + 裸机/Docker 上线步骤 + Nginx/HTTPS + 模型配置 + 安全 checklist）+ `deploy/`（nginx/systemd/Dockerfile/compose 模板）。实测后端生产构建 `npm run build`→`node dist/index.js` 可跑、admin `--base=/admin/` 资源路径正确。
- **2026-06-03** · **一键本地开发 + 修复 seed 潜伏 bug**：新增根 `package.json` 的 `npm run dev` + `scripts/dev.sh`（确保 PG/建库/迁移/首次种子/同起 后端+H5+后台，Ctrl+C 全关）。**修复 `prisma/seed.ts` 演示项目 `project.create` 缺必填 `slug`**（该段此前从未真跑过——集成测试用 `seedBaseline` 未覆盖；由一键脚本实跑暴露）。本地实跑：三端就绪、演示账号 13800000000 读到「2026 融资冲刺」项目 + 战略诊断报告 v2 + 2 条知识。
- **2026-06-03** · **H5 浏览器联调打通（替代小程序测试）**：H5 路由设 hash（`config/index.ts`，`dist/` 任意静态服务器可开）；新增 `app/scripts/serve-h5.mjs`（零依赖静态服务器）+ 脚本 `build:h5:server`/`dev:h5:server`/`serve:h5`。**本地实跑**：浏览器(:5173)→后端(:4000) CORS 预检放行 `x-user-id`、登录/产出/算力扣减全通、`/me` 读出 Agnes 配置。weapp 与 H5 无平台分叉、功能对齐。文档 `docs/TESTING.md §五`。
- **2026-06-03** · **算力计量落地（解锁 TC-K2/K3）**：新增 `services/credits.ts`（按次扣费/余额/不足拦截），`sessions.ts` 两个产出路由接入——报告类产出前校验余额（不足→402 且不建会话）、成功后扣 1 并回填 `GenResult.creditBalance`/SSE `credit` 事件；对话免费；企业版不限量。移除 gateway 空壳 `meter`。`GenResult` 加 `creditBalance?`。集成测试 **33 全过 / 0 跳过**。
- **2026-06-03** · **集成测试扩容到企业主全旅程**：在原 7 套件基础上新增 TC-I~TC-T（SSE 流式 / 内容审核拦截 / 算力赠送+扣减占位 / 并发冒烟 / 首登建档个性化 / 老用户回流 / 跨智能体协同+引用闭环 / 成果反馈回流 / 记忆 TTL / 跨项目知识隔离 / 每日献策 / 边界健壮性）；`helpers.ts` 加 `seedBaseline`（套餐+智能体+献策+问卷）。**本地 Postgres 16 实跑 31 通过 + 1 skip / 19 套件**。
- **2026-06-03** · **后端集成测试 + 文档沉淀**：抽出 `src/app.ts`(`buildApp` 工厂)、`index.ts` 改用之；新增 `server/test/`（`helpers.ts` + `integration.test.ts`，Node 原生 test runner + Fastify inject，mock 模型）；`package.json` 加 `test` 脚本。覆盖 7 套件 16 用例（鉴权隔离/多智能体/记忆召回/项目+知识库召回/汇总/报告版本+diff/**★跨用户隔离 TC-G**/模型配置）。新增 `docs/ROADMAP.md`、`docs/TESTING.md`。**本地 Postgres 16 实跑 16/16 全过**。
- **2026-06-03** · **接入 Agnes 2.0 Flash + 可切换模型配置 + 四项升级全做**：
  - 模型配置：新增 `AiSetting` 模型 + `services/aiConfig.ts`（DB>env、预设 Agnes/DeepSeek/Qwen/Moonshot/OpenAI/Claude/mock、脱敏视图、就绪/降级判定）；Gateway 与 providers/embedding 全面改为「运行时配置驱动」；新增 `/admin/ai-config`(GET/PUT/test)；运营后台新增「模型」页（预设一键切换 + 测试连接 + 即时生效）。默认 Agnes（`apihub.agnes-ai.com/v1`，OpenAI 兼容），未配 key 安全降级 mock。
  - 升级项：① pgvector 路径（`services/vectorStore.ts` + `prisma/pgvector.sql` + `PGVECTOR_ENABLED`，flag 内 ANN 下推/向量列双写，默认关）；② 真实嵌入配置驱动；③ Learned Memory/汇总 LLM 化（`extractInsights`/`summarizePoints`，mock 兜底）；④ 词级 diff（`reports.ts wordDiff` LCS，报告页句内高亮）。
  - 校验：三端构建全绿；运行时自检通过（词级 diff `eq/add` 正确；无 DB 时配置链路安全降级 mock、不泄露 key、洞察启发式兜底）。⚠️ pgvector 与真实模型联调需在你的 DB/Key 上验证。
- **2026-06-02** · **企业事务操作系统落地**：引入「项目」主线 + 知识库（语义记忆/混合检索）+ 版本化报告（slug 归一·内容哈希去重·section 级 diff）+ @引用（上下文工程）+ 对话汇总。
  - SSOT：`shared/contracts.d.ts` 新增 Project/Report/Knowledge/MessageRef/Summarize 等类型及 Gen/Session/Lib 字段扩展。
  - 后端：新增 `services/{embedding,retrieval,knowledge,reports,summarize}.ts`、`routes/{projects,reports,knowledge}.ts`；升级 `memory.ts`(向量+语义召回)/`context.ts`(项目背景+引用+召回注入)/`schema.ts`(GenContext+injectVariables)/`library.ts`(桥接报告版本)/`sessions.ts`(projectId/refs+summarize)；Prisma 新增 5 模型 + 字段；`seed.ts` 灌演示项目/报告 v1→v2/知识。
  - 前端：新增 `pages/{projects,project,report}`；对话页加 @引用选择器/生成纪要/项目作用域；方案库 vN 跳转；首页+「我的」入口。
  - 校验：三端构建全绿（server tsc=0 / app build:weapp ok / admin tsc+vite ok）；核心逻辑运行时自检通过（向量自相似 1.0/相关 0.86/无关 0.0、slug 归一、diff=新增1·修改1·删0）。
- **2026-06-02** · 新增 §0「给 Coding Agent 的强制指令」：任何代码变更必须记入文档、暂不做的写入 §13 TODO、完成即移出。
- **2026-06-02** · 文档落为 `AGENTS.md`（Claude Code 新会话自动加载），确立「每次变更必更文档」约定。
- **2026-06-02** · 配置化 mock/server 模式 + 全栈数据模型统一到 SSOT(`shared/contracts.d.ts`)；新增 `services/config.ts`/`mock.ts`/`token.ts`；后端/运营端类型改为引自 SSOT。三端构建全绿。
- **2026-06-02** · 内置离线兜底智能体（`data/agents.ts` 14 个，自后端 seed 生成）+ 成果模板（`data/deliverables.ts`），修复无后端时对话页空白。
- **2026-06-02** · 各 Tab 页顶部让位微信胶囊（`Screen topInset`，移除伪状态栏）；两列卡片改 `space-between+48.5%` 修复竖排。
- **2026-06-02** · 登录支持离线兜底（后端不可达→`local-<phone>`）。
- **2026-06-02** · 手机号 fake 登录 + 账号数据隔离（`resolveUser` 严格鉴权、`/auth/login`、登录门、退出登录）；端到端 19/19 通过。
- **2026-06-02** · 后端新增 OpenAI 通用协议 provider（兼容 DeepSeek/Moonshot/Qwen），`isRealKey` 占位 key 自动降级 mock。
- **2026-06-02** · UI 修复：本命色弹层用 `overlay` 标志隐藏原生底栏；对话入口卡本命色渐变+柔光；首页紧凑化、今日献策分隔线、建档问卷本地兜底。
- **（更早）** · 「军师」全栈实现落地（Taro 小程序+H5 / 运营后台 / Fastify+Prisma 后端 / LLM Gateway / Agent Memory）。
- **2026-07-22** · **修复旧命盘导致对话崩溃并收口技术异常展示**：`chartBriefing` 兼容 `paipan-v1` 快照缺少 v2 `tiaoHou` 字段，跳过不存在的调候段而非读取 `undefined.gods`；服务端同步/流式生成失败先记录用户、会话、智能体与原始堆栈，再下发友好提示；普通 HTTP 5xx 与流式 SSE `INTERNAL`/JavaScript 异常在前端继续兜底，原始错误仅保留在日志或 `technicalMessage`；新增旧命盘回归测试。影响面：server 排盘上下文/会话错误观测、app API/流式错误提示 + AGENTS/CHANGELOG。
- **2026-07-23** · **修复方案支付弹层无法滚动和缺少明确关闭入口**：方案 Sheet 改为明确 `92vh` 高度并限制溢出，标题、权益余额与右上圆形关闭按钮固定在顶部，仅套餐卡区域使用有确定高度的微信 `ScrollView` 滚动；移除列表末尾不可达的“关闭”文字。影响面：app Plans 弹层 + AGENTS/CHANGELOG。
- **2026-07-27** · **完成 V2 隔离压测并固化可复现实验链路**：在独立测试机完成 production 鉴权、Redis 限流、过载闸、同机 PostgreSQL 的只读阶梯测试；基础假数据下 T1 450 RPS 连续 5 分钟 0 错误，600 RPS 由过载闸快速 503，10 倍数据下 350/450 RPS 均越过 1% 错误护栏。新增匿名 IP 精确限流 k6 场景，验证单 IP 5/8 精确 429、多 IP 无连带以及审计保留原始 IP；真实 LLM 最小探针因 401 在零 usage 后停止，未得出并发结论。压测工具补齐动态 Compose 容器监控、PostgreSQL/Redis/API 进程/Prometheus 采样；`prepare.sh` 支持干净服务器复用隔离镜像签发 JWT；README 写明本机 k6 网络与 0600 token 挂载口径。测试后删除精确隔离卷并恢复测试机原服务。影响面：`loadtest/` 工具与运维文档、AGENTS；不改业务 API、数据模型或生产部署。
### 2026-08-08 · 修复军师追问「其他」答案无法定位光标和选字 · 影响面：原生微信对话问答卡

原生问答卡此前用普通文字展示答案，另用屏幕底部 `1px` 透明 input 接收键盘，用户看到的文字并不属于输入控件，因此无法点按定位光标、长按选择或修改中间字符。现改为卡片内可见的微信原生 input；打开时承接既有答案，输入过程中仅写 JS 草稿、不 `setData` 回灌 value，失焦或完成后再提交题目状态，兼顾系统文本编辑能力与华为/百度输入法稳定性。
### 2026-08-08 · 修复生成失败后重进会话丢失重试入口 · 影响面：原生微信对话恢复与失败反馈

持久生成建单时用户消息已经落库，但失败终态会清空会话的 active generation 且不会产生助手消息；原生页此前重进后只恢复消息并清空本地 `errorText`，形成“问题还在、回复没有、也没有下一步”的静默断点。现会话恢复与兼容轮询结束统一识别“服务端已停止生成 + 尾条仍为用户消息”，恢复说明和「重新回答」按钮；重试复用原文字与引用并保持 no-echo，不重复显示用户消息。失败反馈同时改为两行说明 + 清晰主动作，普通读取错误在没有可重试用户轮次时不再显示无效按钮。
### 2026-08-08 · 修复长问答卡唤起键盘后「其他」输入框滚出视野 · 影响面：原生微信对话问答卡键盘避让

问答卡此前在点「其他」、input 聚焦及键盘高度变化时调用会话级 `toBottom()`；卡片较长或当前题不在末尾时，ScrollView 会滚到整段会话最底部，正在编辑的 input 反而越过键盘上沿并消失。现每个其他回答 input 都有按消息与题号生成的稳定锚点，键盘使可视区缩小时只重定位当前 input；50ms 合并焦点与键盘的连续事件，关闭输入时清理锚点与定时器，不再滚动整张问答卡。

### 统一身份事件消费（2026-10-10，待发布验收）

BFF 增加持久 `identity_subject` UID 墓碑/事件时钟、`identity_outbox_cursor` 发布序列游标、User.identityTokenVersion。生产启用统一身份时必须配置 `ID_OUTBOX_ENABLED=true`、`ID_PRODUCT_CODE=quickreel`、`ID_SERVER_CLIENT_ID=quickreel-server`、`ID_SERVER_CLIENT_SECRET`；缺失拒绝启动。共享 scheduler 的 quickreel 任务每 30 秒轮询；严格验证事件页/产品/UID，本地事务后回报注销/合并 COMPLETED，回执成功后推进游标。失败留游标，不吞生命周期错误。

注销、合并旧 UID 留墓碑，首登/绑定/资料写入共用 PostgreSQL UID 事务锁和读前事件时钟；旧 UID 不能被令牌重新建档。停用事件按发布 ID 单调，旧解除停用不覆盖新停用。换绑清除旧完整号为内部 `id_unbound_<businessId>`（显示层隐藏），注销复用既有保留期与不可重复的数据清理任务。合并仅改映射、保留业务 ID/租户/角色/钱包，两个业务账号同时存在时不自动搬资产；中心重新回报存活 UID 链接后才确认合并。生命周期递增本地令牌版本，旧版本 JWT 和已删除/停用/合并用户不能通过 resolveUser；内部身份 JWT 在 UID 锁内复核映射与 ACTIVE 后签发。

部署前备份数据库，增量 db push 不跑 seed；配置与中心 machine client 须先齐备。原有手机号/资料和小程序旧刷新竞态修复一并发布，生产验收不能只看构建或客户端注册状态。
