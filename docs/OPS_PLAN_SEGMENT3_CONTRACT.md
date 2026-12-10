# 运营方案 · 第三段军师后端：选题、素材标记、计划页、每周调整、制作回执（接口契约）

> 状态：2026-12-09 照统筹定的方向直接实现（不等确认），对不上的列在第 9 节。
> 接在第二段 `docs/OPS_PLAN_SEGMENT2_CONTRACT.md` 后面：开通、排任务、今天页的接口和规则不变，这里只写新增和扩展。
> 依据：声量AI 仓库 `docs/design/studio/ops-plan/` 的 `Today`（3.2）、`Review`（3.3 待确认）、`Plan`（4.1 计划日历）、`Weekly`（4.4 周复盘里的「下周调整」）、`Handoff`（5.1）。制作回执与声量AI `docs/ops-plan-system-design.md` §14.4（声量AI 提交 dc5fe3877、32e19966f）一致，统筹 2026-12-09 定为最终版。**另一种写法 `POST /api/s2s/ops-plan-productions`（productionId + seq、九个状态、退回补新任务）作废**，不实现、不接收。
> 开关同第二段：FeatureFlag `ops-plan`，缺省关；关着时用户接口 404、服务间 503。

## 0. 一句话

- **分工**：军师管「哪天做哪条、哪类、什么选题、为什么、要不要你拍」，声量AI 管制作出来的东西和它的状态。连接键是军师的任务 id（`CasefileOrder.id`，下称 `taskId`）。
- **选题**：一次给一周的任务出选题。条数、日期、类型由代码定，模型只写标题、排期原因、内容要点和拍摄要求。失败不产假选题，任务保持「待出选题」，可以重试。
- **素材**：每条任务标 `material: 'shoot' | 'ai'`，规则由代码按内容类型定（4.1）。
- **计划页**：整周期按阶段、按周给全每条任务和状态。
- **每周调整**：周复盘的数字由代码算，达标与否由代码判；模型只写判断和至多 3 条「下周调整」。用户勾选后，只改下周还没开始制作的任务的选题，条数不变，留调整记录。
- **制作回执**：声量AI 通知「开始制作 / 做好待确认 / 用户通过 / 退回 / 已发布 / 制作失败」，军师按 `at` 更新任务状态；退回的清掉选题、同一个任务重出。服务间通道、机器令牌、防重做法同第二段。

## 1. 任务上新增的字段

`OpsPlanTask`（第二段第 5 节）扩展如下，新增字段都可能为空：

```ts
interface OpsPlanTask {
  // 第二段已有：id, date, contentType, contentLabel, stageIndex, stageName, done
  week: number;                       // 第几周（第 1 周 = 开始日所在的自然周，周一到周日）
  topicState: 'pending' | 'ready';    // pending = 待出选题
  title: string | null;               // 选题（画板标题）
  why: string | null;                 // 排期原因：为什么这天做这条，依据哪条资料或上周数据
  points: string[];                   // 内容要点 2–4 条
  basis: BizDiagnosisBasis | null;    // 依据（同第二段诊断：只指真实记录，指不出的是 general）
  missing: string[];                  // 出选题时企业资料还缺的必填项叫法（照常出，标明缺什么）
  material: 'shoot' | 'ai';           // 要不要你实拍素材（4.1）
  materialLabel: string;              // 「需要你拍摄」/「Agent 制作」
  shootHint: string | null;           // 拍什么、怎么拍（只有 shoot 才有）
  needsMaterial: boolean;             // = material === 'shoot'（声量AI 登记任务用）
  materialHint: string | null;        // 要拍的 = shootHint；不用拍的照画板写 Agent 用什么做
  script: { shots: { visual: string; line: string; seconds: number; shoot: boolean }[] } | null;  // 易谋写的脚本，和选题一起出
  format: string;                     // 「30 秒竖屏视频」
  form: string;                       // 「竖屏视频」
  durationSec: number;                // 30
  publishAt: string;                  // 计划发布时间：任务日期 + 当天几点（默认 19:00，可在当天内改，1.1；北京时间，ISO 带 +08:00）
  topics: string[] | null;            // 话题（不带 #），和选题一起出，2–4 个（存时最多 5 个、每个 ≤15 字）；还没出选题、早先出的选题没有时为 null（2026-12-09 加）
  channels: string[] | null;          // 发布平台（中文名）：已发布的用回执里实际发到的；没发布的归军师按企业资料排，但企业资料这一期没有发布平台这一项，所以是 null（画板 2.3「发布账号」上线时再接，分册 §13）
  status: OpsTaskStatus;              // 见第 5 节
  statusAt: string | null;
  advisor: 'lead' | 'director';       // 画板任务上的参谋：等你拍 / 制作中 = 编导易谋，其余 = 诸葛
  swap: { deadline: string; postponeTo: string; pullForward: { taskId: string; title: string | null } } | null;  // 4.3
  metrics: OpsPostMetrics | null;     // 已回填的这条数据（第 6 节）
  adjustedBy: { reviewWeek: number; title: string } | null;   // 被哪次周调整改过
  statusLabel: string;                // 显示用：需要拍、还没开始制作时是「待上传素材」
  production: { workId; revisionsLeft; channels; reason } | null;   // 最近一次制作回执带来的；reason 见 §5.2
}
type OpsTaskStatus = 'scheduled' | 'making' | 'review' | 'approved' | 'published' | 'returned' | 'failed';
```

声量AI 登记任务时从前端取的字段（§14 说明 1）对应关系：`taskId`=`id`、`kind`=`contentType`、`title`、`form`、`durationSec`、`script`、`points`、`publishAt`、`channels`、`needsMaterial`、`materialHint`。

状态的中文叫法（随接口下发 `statusLabels`）：

| status | 叫法 | 算不算已开始制作 |
|---|---|---|
| `scheduled` | 已排期（material=shoot 时 `statusLabel` 是「待上传素材」） | 否 |
| `making` | Agent 制作中（含修改中） | 是 |
| `review` | 待确认 | 是 |
| `approved` | 待发布 | 是 |
| `published` | 已发布 | 是 |
| `returned` | 已退回（清掉选题，同一个任务重出；`statusLabel` 同 scheduled 的规则） | 否 |
| `failed` | 制作失败 | 是（不改选题、不顺延，等声量AI 重做时再发开始制作） |

### 1.1 改当天发布时间（画板 3.6「提醒时间 · 修改」，2026-12-09 统筹定）

`PUT /api/ops-plan/grants/:id/tasks/:taskId/publish-time`，body `{ publishAt }`（ISO 带时区，按北京时间取日期和时分，秒丢掉）→ 改后的这条任务（同计划页里的 `OpsPlanTask`）。

- 只改当天几点，日期不能换：换日期会牵动周归属、顺延和周复盘，一律 409 `OPS_TASK_DATE_FIXED`。
- 已发布 409 `OPS_TASK_PUBLISHED`；时间已经过了 409 `OPS_PUBLISH_TIME_PAST`；方案已撤销 409 `OPS_PLAN_REVOKED`；不是这份开通的任务 404 `OPS_PLAN_TASK_NOT_FOUND`；参数不对 400。
- 制作中、待确认、待发布都能改。改完军师**在返回前同步**把这条重新登记给声量AI（§5.3；声量AI 对已做好的内容只跟发布时间和平台），前端拿到 200 后重读声量AI 的制作记录就是新时间。声量AI 5xx 或连不上时，时间照样改好、接口照常 200，登记留在发件箱退避补发；这时前端重读到的可能暂时还是旧时间。前端登记只补缺，改不了已有记录。
- 没传素材顺延到别的日期时，改过的时间跟着这条走。
- 存在 `casefile_order.opsPublishTime`（`HH:MM`，null = 默认 19:00）。守卫 `test/opsPlanSegment3.test.ts`。

## 2. 选题

### 2.1 接口

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| POST | `/api/ops-plan/grants/:id/topics` | `{ week?: number }`（缺省 = 本周；可以是本周或下一周） | `OpsPlanTopicsResult { week, generated, pending, tasks: OpsPlanTask[] }` |

- 只给这一周里**还没有选题、还没开始制作**的任务出选题。已有选题的不重写（换选题走第 6 节的周调整）。
- 一次调一次模型（`structuredMetered`，`allowAux:false`），提示词 `server/prompts/ops-plan-topics.md`，不扣对话额度。
- 没接模型或调用失败回 503 `AI_UNAVAILABLE`；两轮都不合格回 502 `TOPICS_INVALID`。这两种情况**一条都不写**，任务保持 `pending`。模型漏掉的任务也保持 `pending`。
- 同一份开通每个北京时间自然日最多调 5 次模型（自动和手动共用，失败也算），超过回 429 `TOPICS_DAILY_LIMIT`。这一周没有待出的任务时不调模型、不占次数，返回 `generated: 0`。
- 已撤销的开通回 409 `OPS_PLAN_REVOKED`。

### 2.2 自动出

定时任务 `ops-plan-topics`（每 2 小时扫一次，挂在 `services/scheduler.ts`，跨实例选主同现有定时任务）：

- 生效中的开通，本周还有 `pending` 的任务就出本周。
- 每周六、周日北京时间 18:00 以后出下一周。
- 同一份开通的同一周，每天最多自动试一次（记在 `topicAutoJson`），失败等第二天或用户在网页上重试。
- 开关关着不跑。
- 开通落地（第二段）不调模型，第一周的选题由这个定时任务补上，也可以由网页调 2.1 的接口。

### 2.3 给模型看什么

- 企业资料：有值的项（同诊断）；还缺的必填项。资料库、对话：同诊断，id 可以作为依据。
- 方案：阶段名、这个阶段的指标与达标线。
- **方法规则**：快照里 `scope` 为 `all`，或等于这一周出现的内容类型的规则，原文拼进去。`comment_reply` 的不拼。
- 这一周的任务：`taskId`、日期、类型、素材、成片形式。
- 上一周已回填的数据：每条的标题、类型、播放、完播、同城占比、涨粉。
- 已用过的标题：最近 60 条，不重复。
- 这一周有已采纳的调整方向时一并给（第 6 节）。

### 2.4 模型产出与核对

每条任务输出 `{ taskId, title, why, points, shootHint, script, items, files, sessions }`，服务端核对：

- `taskId` 必须是这次给的。
- 脚本 2–8 个镜头，每个镜头画面 ≤ 60 字、口播 ≤ 80 字、秒数 1–30；没有脚本或不合格，这条保持 `pending`。不用拍的内容，镜头的 `shoot` 一律记成 false。
- 标题 1–30 字，原因 ≤ 80 字，要点 2–4 条，每条 ≤ 40 字。不合格的那条丢掉，保持 `pending`。
- 依据同诊断：只留真实的记录，什么都不剩就是 `general`。
- `shootHint` 只在 material=shoot 时保留。

## 3. （留空：画板 3.3「待确认」是声量AI 的页面，军师只收它的回执，见第 5 节）

## 4. 素材与成片形式（代码定）

### 4.1 要不要你拍

按内容类型定，依据 `Plan` 画板「素材」一栏：

| 类型 | material | 画板原话 |
|---|---|---|
| 人设 `persona` | `shoot` | 需要你拍：出镜口播 2 段，Agent 配字幕和空镜 |
| 干货 `knowledge` | `shoot` | 需要你拍：手部特写 3 段 |
| 剧情 `story` | `ai` | Agent 用 AI 生成画面，使用企业的固定形象 |
| 种草 `seeding` | `shoot` | 需要你拍：成品特写和店内环境各 2 段 |
| 广告 `ad` | `ai` | Agent 用店里已有素材和活动海报剪辑 |

- 排任务时写进任务，之后不变（周调整不改素材）。
- 具体拍什么由模型写进 `shootHint`。
- 声量AI 据 `material` 决定是自动制作还是等用户上传素材。

### 4.2 成片形式

按类型取：人设「30 秒竖屏视频」、干货「25 秒竖屏视频」、剧情「15 秒竖屏视频」、种草「30 秒竖屏视频」、广告「20 秒竖屏视频」。都来自 `Plan` 画板；发布到哪些平台由声量AI 定，这里不写。

### 4.3 没传素材就顺延（Today、Plan 两张画板都画了）

- 截止时间：material=shoot 的任务，发布日前一天北京时间 20:00。
- 到截止时间还没开始制作（status 仍为 `scheduled` 或 `returned`）：这条和同一阶段里、日期在它之后、最近的一条「`ai` 素材、还没开始制作」的任务对调日期。画板原话：「这条顺延到 12-10，《闺蜜陪做甲》提前到 12-09」。
- 找不到可对调的就不动，`swap` 为 `null`。
- 定时任务 `ops-plan-swap` 每 30 分钟检查一次，只看今天及以后的任务。每条任务只顺延一次（`opsSwappedAt`），对调记在审计日志 `system.opsplan.swap`（改前改后的日期）。
- 任务视图里的 `swap` 是预告：截止时间、会顺延到哪天、哪条会提前。

## 5. 制作回执（声量AI → 军师，与声量AI §14.4 一致）

### 5.1 请求

`POST /api/s2s/ops-plan-receipts`，机器令牌、scope 同开通通知（`junshi:plan.grant`）。

```ts
interface OpsPlanReceiptRequest {
  source: 'studio';
  receiptId: string;        // 防重键之一（source + receiptId），声量AI 写成「制作记录 id:序号」
  orderNo: string;          // 哪笔开通
  taskId: string;           // 军师任务 id
  event: 'production_started' | 'produced' | 'approved' | 'returned' | 'published' | 'production_failed';
  at: string;               // ISO，事件发生时间
  workId?: string | null;   // 声量AI 制作记录 id
  revisionsLeft?: number | null;
  channels?: string[] | null;   // 只在 published 时带
  reason?: 'plan_adjusted' | 'revision_failed' | null;   // 只加不改：plan_adjusted 跟 produced = 计划调整后放回待确认（§6.5）或换题重做做好了；跟 production_started = 计划调整换题、正在按新选题重做（2026-12-10 加，任务的 production.reason 记下它，声量AI 作品页据此在重做期间留着这一条）；revision_failed 只跟 produced = 修改没做成、回到上一版待确认（2026-12-09 加）
}
```

声量AI 状态到 event：制作中、修改中 → `production_started`（用户提修改时再发一次，at 更晚）；待确认 → `produced`；待发布 → `approved`；已退回 → `returned`；已发布 → `published`；制作失败 → `production_failed`。已排期、待上传素材不发。

### 5.2 状态怎么变

| event | 任务状态 | 其它 |
|---|---|---|
| `production_started` | `making` | 记开始制作的时间。从此这条任务不被周调整、顺延改动 |
| `produced` | `review` | 带 `reason:'revision_failed'`：用户提的修改没做成（AI 视频任务停了），回到上一版待确认，成片没变、修改次数已由声量AI 还回。状态照样改回 `review`，任务的 `production.reason` 记下它；这不是新成片，前端不提醒「有内容待确认」，可写「这次修改没做成，仍是上一版」。军师这边对 `produced` 不发任何提醒 |
| `approved` | `approved` | |
| `returned` | `returned` | 清掉选题和开始制作的时间，下一轮出选题时重出，同一个 `taskId`；声量AI 重新登记后再发 `production_started` |
| `published` | `published` | 同时标 `done=true`、`doneAt=at`：小程序案卷、复盘照常统计 |
| `production_failed` | `failed` | 仍算已开始制作 |

- **先后**：按 `at` 判断，比任务当前 `statusAt` 早的回执只存档、不改状态（同一时刻的照常生效）。`at` 声量AI 发 UTC 微秒，军师存到毫秒；同一毫秒内的两条按到达先后，后到的生效（2026-12-09 用声量AI 服务测试冻结的 7 条真实回执核对过，`opsPlanSegment3.test.ts`）。
- **撤销**：声量AI 的撤销是一条 at 更晚的新回执（待发布撤回到待确认发 `produced`，已发布撤回到待发布发 `approved`），照新状态改；离开 `published` 时取消 `done`。已退回的不能撤销。
- **开始制作丢了**：`produced` / `approved` / `published` / `production_failed` 到的时候还没记过开始制作，就把这条的 `at` 记成开始制作的时间。
- **防重**：`(source, receiptId)` 唯一。同号同内容返回第一次的结果；同号不同内容 409 `OPS_PLAN_RECEIPT_CONFLICT`。
- **找不到对象**：`taskId` 不属于这个 `orderNo` 的开通，或开通不存在，回 404 `OPS_PLAN_TASK_NOT_FOUND`。
- 同一条任务的回执在库里串行处理（任务级锁），并发到达时最终状态等于时间最晚的那条。已撤销的开通照收。
- 返回 200 `{ status: 'recorded', taskStatus }`；只存档没改状态时另带 `stale: true`，也算送达。409 / 404 声量AI 记为被拒、告警等人工；503 和其余 5xx、429、408 退避重试。

### 5.3 登记制作记录（军师 → 声量AI，2026-12-09 统筹定）

制作记录由军师在服务端登记，不再靠用户打开「今天」「计划」页。接口是声量AI 设计文档 §14.10（声量AI 提交 2442d739d）。声量AI ba2a2556e 起前端登记只补缺（页面开得久内容是旧的，会把新登记的改回去）：**已有制作记录的改动只认这里**——退回后换新选题、计划调整改了内容、改当天发布时间、没传素材顺延，都由军师重新登记。

- **请求**：`POST {OPS_STUDIO_API_BASE}/api/s2s/ops-plan/productions`，`Authorization: Bearer <OPS_STUDIO_S2S_TOKEN>`（同 §6.5 那把令牌）。body `{ orderNo, identityUid, tasks: [...] }`，`tasks` 一次 1–50 条。
- **每条怎么写**：和声量AI 前端 `toRegisterTasks`（`apps/web-aiavatar/src/junshi/ops/ops-run.ts`）逐字一致，由 `services/opsRegister.ts` 的 `registerTaskOf` 生成：`taskId, kind = contentType, title, form = format || form, durationSec, script`（按镜头拼成「1. 画面：…\n口播：…（N 秒）」）`, points, publishAt, needsMaterial, materialHint`；有平台时带 `channels`；要拍且脚本里有要拍的镜头时带 `materialShots: [{ hint: 画面, seconds }]`。声量AI 按「开通 + 任务 id」幂等、内容没变不动版本号，所以**两边必须发同一份内容**，否则后到的会把先到的改回去；改这段写法要和声量AI 前端一起改。`startNow`、`mustMention` 这一期不带。
- **登记哪些**：今天起 8 天内（含今天）、已出好选题、还没发布的任务。周日晚上下一周的选题出好后马上登记，声量AI 周日 21:00 就能开周一的工。没出选题的不登记（制作记录必须有标题）。
- **什么时候排**：出好选题（网页、定时，含退回后重出）、周调整采纳、参谋团换题、改当天发布时间、没传素材顺延之后马上排；另有定时 `ops-plan-register`（10 分钟）把所有生效中的开通扫一遍，兜住进入 8 天窗口的任务和马上排时失败的。每条任务记下上次**登记成功**的内容指纹（`casefile_order.opsRegisteredHash`），**内容变了才再排**；已在发件箱等着发的不重复排；发失败（退避用完）的不记，下一轮定时再排；被永久拒绝的记 `rejected:<指纹>`，同样内容不再反复发、内容变了再排。一批最多 50 条一条发件箱。
- **改当天发布时间是同步的**：`PUT …/publish-time` 排完马上把这份开通还没发出去的登记当场发掉（不等退避到点），发完才返回；失败不拦（见 §1.1）。其余场景都是异步。
- **怎么发**：走发件箱 `ops_plan_outbox`（`kind = 'register'`，`requestId = register_<grantId>_<序号>`，只是军师自己的编号），定时 `ops-plan-outbox` 发，退避同 §6.5（最多 12 次，4xx 除 408/429 不重试，如 409 `OPS_PLAN_NOT_ACTIVE`、400 `OPS_PLAN_TASK_INVALID`）。发件箱只存任务 id，**发的时候按任务当时的内容现拼**，晚到的重试不会把新内容改回去；这时都已没有选题（被退回清掉）的整条不发，记 `sent` 带 `skipped`。声量AI 回包存在 `resultJson`。一批里中途失败、前面已登记的不回滚，整批重发由声量AI 按任务 id 幂等。
- **一条坏的不能拖住整批**：声量AI 对 `400 OPS_PLAN_TASK_INVALID` 是整批拒（有一条编号、类型或标题不合格，这批一条都不登记）。所以军师发之前先按同样的规则筛（`taskId` 合 `[A-Za-z0-9_.:-]{1,64}`、`kind` 是五类之一、标题照 Java `strip` 去掉两头的 Unicode 空白和 U+0000–U+001F 后非空：JS 的 `trim` 去不掉 U+001C 这类控制字符），不合格的不登记、记错误日志并记 `skipped:<指纹>`（同一份内容只记一次日志，内容变了再查）；万一还是收到这个 400（错误码在 `error.code` 下：声量AI 错误体是 `{ error: { code, message } }`），原批记 `split`，拆成单条各排一条（`requestId` 后加 `_序号`），好的照常登记，坏的那条单独失败并记错误日志等人工。404、409 `OPS_PLAN_NOT_ACTIVE` 不重试。
- 没配地址或令牌时只排队不发，配好后补发。开关关着时不排也不发。

### 5.4 参谋团「接下来要做的事」的暂停（军师 → 声量AI，2026-12-10 统筹定）

参谋团页「接下来要做的事」每一项都能暂停（画板 6.2：「暂停后，到时先问你」）。这些事大多由声量AI 到点去做，所以暂停要同步过去：

| 项 | key | 谁做、几点 | 暂停后 |
|---|---|---|---|
| 交给 Agent 制作 | `make:<任务 id>` | 声量AI，发布前一天 21:00 | 到点不开工，发一条站内通知「有一条内容等你决定」，用户在「计划」里点「交给 Agent 制作」 |
| 发送当天安排 | `remind:<日期>` | 声量AI，每天按提醒时间，有待办才发 | 那一天不发 |
| 提醒你回填本周数据 | `backfill:<第几周>` | 声量AI，周日 20:00 | 那一周不发 |
| 生成第 N 周复盘 | `review:<第几周>` | 军师，回填保存后（权限是直接做时） | 不自动生成，用户在复盘页自己点 |

- 第几周：第 1 周 = 开通那天所在的自然周（周一到周日），两边算法一样。
- **请求**：`POST {OPS_STUDIO_API_BASE}/api/s2s/ops-plan/upcoming-pauses`，同一把令牌。body `{ orderNo, revision, keys }`：`keys` 是这份开通当前暂停的全部 key（整份覆盖，最多 500 个；军师发最近改的 300 个），`revision` 是军师拼这份时的毫秒时间。声量AI 只收比已存的新的：回 `{ status: "applied" }` 或 `{ status: "stale" }`（旧的，没动），都算送达。key 不合规则 400，没有这个订单 404。
- **什么时候发**：参谋团里每改一次暂停，排一条发件箱（`kind = 'pauses'`，已有一条在等就让它马上发）并当场发掉；失败按 §6.5 退避补发。发的时候按当时的暂停整份现拼，晚到的重发不会把新状态改回去。
- 已经过了时间的制作不再列在「接下来要做的事」里；暂停那条到点后，声量AI 已经问过用户，要做就自己点。

## 6. 周复盘与下周调整（画板 Weekly 的「下周调整」部分）

### 6.1 回填

`PUT /api/ops-plan/grants/:id/weeks/:week/backfill`

```ts
interface OpsWeekBackfillRequest {
  followers?: number | null;          // 周末的粉丝总数
  posts: { taskId: string; plays?: number; completionRate?: number; localShare?: number;
           followersGained?: number; engagementRate?: number; profileVisits?: number; consults?: number }[];
}
type OpsPostMetrics = Omit<OpsWeekBackfillRequest['posts'][number], 'taskId'>;
```

- 比例按百分数填，0–100。只能回填这一周里的本人任务。
- 重复提交整条覆盖。
- 咨询、线索、成交另外照旧用小程序和网页现有的每日回填 `PUT /api/casefile/backfill`，周汇总从那里取。

### 6.2 复盘数字（代码算）

`GET /api/ops-plan/grants/:id/weeks/:week/review` → `OpsWeekReviewView`

- **发布**：已发布 / 本周计划条数。
- **播放**：已回填各条的播放合计。
- **完播率、同城占比、互动率**：按播放加权平均，取整到个位。
- **涨粉**：各条涨粉合计；粉丝总数取最近一次回填的 `followers`。
- **咨询 / 线索 / 成交**：本周每日回填的合计。
- **对照**：这周所在阶段的每个指标 `{ key, label, value, threshold, state: 'met' | 'unmet' | 'nodata' }`。
  - 达标线只有「不低于」：`value >= threshold` 算达标。
  - `plays` 按每条平均比，`followers` 按总数比，其余比例按加权平均比。
  - 没有回填数据的是 `nodata`，不算未达标。
- **已达标 N 项**：只数 `met`。

### 6.3 生成判断与调整

`POST /api/ops-plan/grants/:id/weeks/:week/review` → 同上，带 `judgments` 与 `adjustments`。

- 一次模型调用，提示词 `server/prompts/ops-plan-weekly.md`。给模型看：上面的数字和对照、每条的标题类型和数据、下周的任务、方法规则。
- `judgments`：三句，`{ kind: 'effective' | 'improve' | 'hold', text }`，对应画板「有效 / 待改进 / 暂缓」。
- `adjustments`：至多 3 条，`{ id, contentType, title, desc, taskIds }`。
  - 画板上的调整都是「这一类内容的选题方向或写法怎么改」，所以只有一种：改下周某类内容的选题方向。不调配比、不改日期、不延长阶段（画板没画）。
  - `taskIds` 由服务端按 `contentType` 从下周还没开始制作的任务里补全。
  - 模型给的类型下周没有可改的任务，这条丢掉。
- 失败回 503 `AI_UNAVAILABLE` / 502 `REVIEW_INVALID`，不写任何东西。同一周的生成和采纳共用每个自然日 5 次，超过回 429 `REVIEW_DAILY_LIMIT`。
- 重新生成时，已采纳过的调整保留（记录要对得上），新的调整只补没采纳过的类型。
- 只能复盘已经结束的周、或本周（周六以后），否则 409 `OPS_WEEK_NOT_ENDED`。

### 6.4 采纳

`POST /api/ops-plan/grants/:id/weeks/:week/review/apply`，`{ adjustmentIds: string[] }` → `OpsWeekReviewView`

- 只改下一周里、这些调整涉及的任务：还没开始制作的（`scheduled` 或 `returned`），加上已做好、还没发布的（`review` 待确认、`approved` 已确认，2026-12-09 统筹定，见 §6.5）。正在制作、已发布、制作失败的不动。
- 按调整方向**重出这些任务的选题**（一次模型调用，同第 2 节的提示词，带上调整方向）。
- 条数、日期、类型、素材都不变。
- 模型失败就整批不改，回 503 / 502，可以重试。
- 调整记录存在复盘上：`applied: [{ adjustmentId, taskId, before: { title }, after: { title }, at }]`。任务上标 `adjustedBy`。
- 已采纳过的调整再次提交会忽略（幂等，不调模型）。没复盘过回 409 `OPS_WEEK_NOT_REVIEWED`，id 不对回 404 `OPS_ADJUSTMENT_NOT_FOUND`。
- 模型一条都没写好按失败算，回 502 `TOPICS_INVALID`。下周这一类已经没有可改的任务时，这条调整也记为已采纳，不改任何任务。
- 每次采纳另记审计日志 `user.opsplan.adjust`。

```ts
interface OpsWeekReviewView {
  week: number; startDate: string; endDate: string; stageIndex: number; stageName: string;
  summary: { planned: number; published: number; plays: number; completionRate: number | null; localShare: number | null;
             engagementRate: number | null; followersGained: number; followers: number | null;
             leads: number; consults: number; deals: number };
  targets: { key: string; label: string; value: number | null; threshold: number | null; state: 'met' | 'unmet' | 'nodata' }[];
  metCount: number;
  posts: { taskId: string; date: string; contentType: OpsContentType; contentLabel: string; title: string | null; status: OpsTaskStatus; metrics: OpsPostMetrics | null }[];
  judgments: { kind: 'effective' | 'improve' | 'hold'; text: string }[] | null;   // 没生成过为 null
  adjustments: { id: string; contentType: OpsContentType; title: string; desc: string; taskIds: string[]; applied: boolean }[] | null;
  applied: { adjustmentId: string; taskId: string; before: { title: string | null }; after: { title: string | null }; at: string; reopened: boolean }[];
  reopen: { requestId: string; taskIds: string[]; status: 'pending' | 'sent' | 'failed' }[];
  generatedAt: string | null;
  canGenerate: boolean;
}
```

### 6.5 计划调整改到已做好的内容（2026-12-09 统筹定）

- 被这次调整改到的任务，如果内容已经做好但还没发布（待确认、已确认），选题照样改，**内容不重做、不扣额度**，放回待确认，让用户按新计划再看一眼。用户可以直接再确认，也可以走修改或退回（照常扣修改次数 / 不返还）。没被调整改到的不动；已发布的不动。
- 军师在 `applied[]` 上标 `reopened: true`，并在同一个事务里往发件箱（`ops_plan_outbox`）排一条通知，由定时任务 `ops-plan-outbox`（5 分钟）发给声量AI，失败退避重试（最多 12 次，4xx 除 408/429 不重试）；`reopen[]` 给出发送状态。
- 通知（接口照声量AI 后端 2026-12-09 的写法）：`POST {OPS_STUDIO_API_BASE}/api/s2s/ops-plan/plan-adjustments`，`Authorization: Bearer <OPS_STUDIO_S2S_TOKEN>`（声量AI 那边叫 `AEP_OPS_PLAN_S2S_TOKEN`，运营方案专用、只放行 `/api/s2s/ops-plan/**`，不与快出片共用；不走账号中心本人令牌，因为它的 scope 写死只有 `studio:drafts`）。body `{ requestId, orderNo, taskIds }`：`requestId = reopen_<grantId>_<week>_<序号>`（只用字母数字 `_` `-`，≤60：声量AI 在前面加 `pa-` 当操作编号；实际约 40 位），同一次调整重发同一个，声量AI 按它幂等；`taskIds` ≤100。回 200 `{ status: 'applied', reset, unchanged, skipped: [{ taskId, reason: 'published' | 'in_production' | 'not_made' | 'unknown_task' }] }`，存在 `ops_plan_outbox.resultJson`。声量AI 只把**已确认**的放回待确认并发回执；本来就在待确认的不动、不发回执（选题照样已改）。方案已退款 409 `OPS_PLAN_NOT_ACTIVE`：记失败不重试。没配地址或令牌时只排队不发。
- 声量AI 放回后照常发回执 `produced`，带 `reason: 'plan_adjusted'`；军师照 §5.2 把任务改回 `review`（从 `approved` 回 `review` 现有的先后规则就支持）。
- 军师不等回执：选题改好就算调整完成，任务状态以回执为准。

## 7. 计划页（4.1）

`GET /api/ops-plan/grants/:id/schedule`，第二段已有，返回加全：

```ts
interface OpsPlanScheduleView {
  grant: OpsPlanGrantSummary; today: string;
  stages: (OpsPlanStageView & { tasks: OpsPlanTask[] })[];
  weeks: { week: number; startDate: string; endDate: string; stageIndex: number; taskCount: number; published: number; topicPending: number; reviewed: boolean }[];
  contentTypes: { key: OpsContentType; label: string }[];
  statusLabels: Record<OpsTaskStatus, string>;
}
```

- 今天页 `GET /api/ops-plan/current` 的 `todayTasks`、`week[].tasks` 同样换成扩展后的 `OpsPlanTask`，并多给 `statusLabels`。
- 计划页的「更换内容」「修改日期」两个按钮这一段不做（第 9 节）。

## 8. 数据库（纯加法）

| 表 | 改动 |
|---|---|
| `casefile_order` | 加 `opsTopicJson Json?`（title / why / points / shootHint / basis / missing）、`opsMaterial String?`、`opsStatus String?`、`opsStatusAt DateTime?`、`opsStartedAt DateTime?`、`opsMetricsJson Json?`、`opsAdjustJson Json?`、`opsSwappedAt DateTime?`、`opsProductionJson Json?`（最近一次回执的 workId / revisionsLeft / channels） |
| 新表 `ops_plan_receipt` | `id, source, receiptId, grantId?, taskId, event, at, payloadJson, requestHash, applied Boolean, createdAt`；`@@unique([source, receiptId])` |
| 新表 `ops_plan_week_review` | `id, grantId, week, startDate, endDate, followers Int?, judgmentsJson?, adjustmentsJson?, appliedJson, generatedAt?, genCount, genDate, createdAt, updatedAt`；`@@unique([grantId, week])` |
| `casefile_order`（§5.3） | 加 `opsRegisteredHash String?`：上次排进发件箱登记给声量AI 的内容指纹 |
| `ops_plan_outbox` | `kind` 多一种 `register`（§5.3） |
| `ops_plan_grant` | 加 `topicGenDate String?`、`topicGenCount Int @default(0)`（选题每日次数）、`topicAutoJson Json?`（定时自动出选题试过哪几周） |

## 9. 对不上、没画、我定的

1. **制作回执与声量AI §14.4 一致**（2026-12-09，两边消息发岔过一次，定为 receipts 这版）。军师另加了 `production_failed`。脚本（`script`）原来不在统筹给的第三段方向里，声量AI 登记任务需要，按 Handoff 画板「易谋写脚本」和选题一起出（同一次模型调用），没有另开接口。`publishAt` 方案快照里没有，先按画板固定 19:00；`channels` 军师不定，给 null。额度（统筹 2026-12-09 定）：用户退回的照扣（开始制作时已扣，不返还）；`production_failed` 不扣，由声量AI 返还。额度归声量AI 的规则管，军师只按回执改任务状态。之后这个接口谁也不改写法，要改先报统筹。
2. **素材按类型定**，照 `Plan` 画板。同一类内容在不同生意里可能不一样（工厂的干货不一定要拍手部），这一段不按行业细分。
3. **成片形式按类型给固定时长**，平台不写（画板里写了平台，但发布渠道是声量AI 的设置）。
4. **任务上的参谋**按状态给（等你拍、制作中是易谋，其余是诸葛），画板只画了几种。
5. **周调整只改选题方向**（画板三条都是这种）。画板周复盘写了「同城占比未达 60%，诸葛会建议定位期延长 1 周」，没画怎么执行，这一段不做。
6. **已开始制作的任务不动**（统筹定的）。画板写的是「已制作的内容将重新进入待确认」，和统筹的方向不一致，照统筹。
15. **顺延和声量AI 自动开工同在前一天 20:00**：顺延会把一条纯 AI 任务提前到明天，声量AI 要在 20:00 之后再从军师取一次任务日期，再按日期开工，否则提前的那条会漏开工。
7. **顺延**只在同一阶段里对调，找不到就不动。画板只画了能对调的情况。
8. **回填**：画板说「周日回填」，没画回填表单的字段，我按周复盘表格的列（播放、完播、同城占比、涨粉）加上画板指标 key 里的互动率、主页访问、咨询来定。
9. **计划页的「更换内容」「修改日期」「交给 Agent 制作」**：前两个是改计划，这一段不做；「交给 Agent 制作」是声量AI 的动作，结果用回执回来。
10. **选题自动出的时间**（周末 18:00 后出下周）是我定的，画板没画。
13. **调整的任务是「下一周」**，按自然周算：复盘第 N 周，改的是第 N+1 周的任务。用户晚了一周才复盘，改的可能是已经过去的那周里还没开始制作的任务，这一段不拦。
14. **企业资料只按开通的用户读**，自动出选题时也一样；资料缺得多时照常出，任务上 `missing` 列出缺什么，前端照画板提示补资料。
11. **画板 3.2 的「需要你填写」任务**（问某条视频带来了几个咨询）：这一段不排这种任务，咨询走第 6.1 节的回填。
12. **「放进计划」「交给易谋」**（Handoff 画板「单独使用功能时」）这一段不做。
