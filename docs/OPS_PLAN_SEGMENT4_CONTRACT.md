# 运营方案 · 军师后端第四段契约：回填、截图识别、数据页、行业对比、复盘接回填、资料页

> 依据：声量AI 仓库 `docs/design/studio/ops-plan/` 的 `MFill`（3.7 回填）、`Profile`（4.2 资料）、`Data`（4.3 数据）、`Weekly`（4.4 复盘）；声量AI `docs/ops-plan-system-design.md` §2（指标取值表、`labelsByForm`）、§4.2（运营数据的分区与规则）。统筹 2026-12-09 给的第四段方向。
> 所有接口都在功能开关 `ops-plan` 后面（关着时用户接口 404），小程序接口一个字节不变。数字一律由代码算，模型只读截图、只写说明。
> 末尾第 9 节列和画板 / 方向对不上的地方。

## 1. 指标与叫法

### 1.1 每条内容的指标（回填、截图识别共用）

| key | 叫法 | 单位 | 说明 |
|---|---|---|---|
| `plays` | 播放 | 次 | |
| `completionRate` | 完播率 | %（0–100） | |
| `interactions` | 互动 | 次 | 点赞、评论、转发合计（画板 4.3「互动」是次数） |
| `engagementRate` | 互动率 | %（0–100） | 用户直接填的；没填时页面用 `interactions / plays` 现算，标「按互动和播放算」 |
| `localShare` | 同城播放占比 | % | |
| `followersGained` | 涨粉 | 人 | |
| `profileVisits` | 主页访问 | 次 | |
| `leads` | 第一步线索（叫法按经营形态，见 1.2） | 个 | 这条内容带来的咨询 / 询盘 / 进店 / 留资。第三段的 `consults` 照收，存成 `leads` |

回填表单出哪几项：`plays`、`completionRate`、`interactions`、`followersGained`、`leads` 固定出；`localShare`、`profileVisits`、`engagementRate` 只在方案任一阶段的指标里用到时出（画板美甲店出同城占比、汽配厂出主页访问，就是这条规则）。接口直接给 `fields`，前端不自己判断。

### 1.2 线索三步的叫法（按经营形态，同声量AI §2 取值表）

| 经营形态 | 第一步 `leads` | 第二步 `consults` | 第三步 `deals` |
|---|---|---|---|
| `local_store` | 咨询 | 到店 | 核销 |
| `factory`、`wholesale` | 询盘 | 报价 | 成单 |
| `ecommerce` | 进店 | 下单 | 复购 |
| `pro_service` | 留资 | 面谈 | 签约 |
| `personal_ip` | 咨询 | 下单 | 复购 |
| 没确认经营形态 / 多种 | 线索 | 跟进 | 成交 |

多种经营形态时取企业资料里排第一的那个。方案指标里写成 `<经营形态>.leads` 这类 key 的，判断达标时按对应的一步取数（第三段漏了，本段补上）。

## 2. 回填（每条内容、每个平台一份，保留每次的值）

### 2.1 写

`PUT /api/ops-plan/grants/:id/tasks/:taskId/metrics`

```ts
interface OpsTaskMetricsWrite {
  platform: OpsPlatform;          // 'douyin' | 'shipinhao' | 'xiaohongshu' | 'kuaishou' | 'other'
  metrics: OpsPostMetrics;        // 1.1 的 key，至少一项；没填的项不传
  recognitionId?: string | null;  // 从截图识别来的，带上识别号（见第 3 节）
}
```

- 每次写追加一条记录（不覆盖），这一条内容这个平台的「当前值」= 最新一条。没传的项沿用上一条的值，所以可以只改一个数。
- 只能填已发布的任务，或日期已到的任务（`date <= 今天`）；其余 409 `OPS_TASK_NOT_PUBLISHED`。别人的任务 404。
- 比例超出 0–100、计数为负 400。
- 返回 `OpsTaskMetricsView`（2.2）。
- 第三段的 `PUT .../weeks/:week/backfill` 照旧可用：`posts[]` 里每条可以多带 `platform`（不带记为 `other`，叫「未分平台」），写进同一张表。粉丝总数仍记在那一周。

### 2.2 读

`GET /api/ops-plan/grants/:id/tasks/:taskId/metrics` → `OpsTaskMetricsView`

```ts
interface OpsTaskMetricsView {
  taskId: string;
  fields: { key: keyof OpsPostMetrics; label: string; unit: string }[];   // 1.1 的规则算出的表单项
  platforms: {
    platform: OpsPlatform; label: string;
    current: OpsPostMetrics;
    source: 'manual' | 'screenshot';      // 当前值最近一次是怎么来的
    at: string;                          // 最近一次填写时间
    history: { metrics: OpsPostMetrics; source: 'manual' | 'screenshot'; at: string }[];  // 新的在前，最多 20 条
  }[];
  total: OpsPostMetrics | null;          // 各平台当前值合起来：计数相加，比例按播放加权
}
```

复盘、数据页用的每条数字 = `total`。

### 2.3 按账号填整周（画板 3.7 MFill，2026-12-09 补）

和 2.1 按条回填并存，存进同一张表 `ops_post_metric`，用 `scope` 标粒度：`post`（一条内容、一个平台，`taskId` 必有）、`week`（一个账号一整周，`week` 必有、`taskId` 为空）。

`GET /api/ops-plan/grants/:id/weeks/:week/fill` → `OpsWeekFillView`；`PUT` 同一路径，body `OpsWeekFillWrite`，返回 `OpsWeekFillView`。

```ts
interface OpsWeekFillView {
  week: number; startDate: string; endDate: string;
  formLine: string | null;                 // 「悦己美甲 · 本地门店」
  content: {
    fields: { key: string; label: string; unit: string }[];  // 播放、完播率、互动、粉丝，加方案用到的同城占比 / 主页访问 / 互动率
    platforms: { platform: OpsPlatform; label: string; values: OpsPostMetrics; source: 'manual' | 'screenshot'; at: string }[];
    followers: number | null;              // 账号粉丝总数（同第三段，记在这一周）
    fromPosts: OpsPostMetrics | null;      // 这一周按条回填加起来的
    total: OpsPostMetrics | null;          // 这一周采用的数（规则见下）
  };
  funnel: { key: 'leads' | 'consults' | 'deals'; label: string; value: number | null; source: 'week' | 'daily' | 'posts' | null; daily: number | null }[];
  revenue: OpsBizRow;                      // 本周营业额 / 出货额…（叫法按经营形态），选填
}
interface OpsWeekFillWrite {
  platform?: OpsPlatform;                  // content 用；缺省 other（未分平台）
  content?: { plays?; completionRate?; interactions?; engagementRate?; localShare?; followersGained?; profileVisits? };
  followers?: number | null;
  funnel?: { leads?: number | null; consults?: number | null; deals?: number | null };  // null = 不用按周的数，回到每天合计
  revenue?: number | null;                 // null 不改
  recognitionId?: string | null;           // 截图识别号（第 3 节），带了来源记成「截图识别」
}
```

- 内容数据每次保存追加一条，同平台没传的项沿用上一条；识别出的 `followers` 填进 `followers`。
- 线索三步：GET 预填「今天」页每天填的合计（`source:'daily'`）；用户改了就存成按周的数（`source:'week'`），以它为准；传 `null` 清掉回到每天合计。
- 第一步线索（咨询 / 线索）还有按条回填的：「今天」里的待办「这条带来了几个咨询」用 `PUT …/tasks/:taskId/metrics`（`platform:'other'`、`metrics.leads`）。这周既没按周填、也没每天填时，第一步用这周各条的合计（`source:'posts'`）；三种不相加（每天填的已包含各条带来的），先后是按周填 → 每天填 → 按条合计。周复盘、数据页的线索三步、对比里的「每千次播放的咨询」同一口径（2026-12-09 加）。
- 只能填已经开始的周，否则 409 `OPS_WEEK_NOT_STARTED`；什么都没传 400。

**两种粒度不重复计数（数据页、复盘、行业对比同一条规则）**：
1. 一周之内：账号整周数里有的项，以它为准；没有的项用按条加起来的。两者绝不相加。多个平台的账号整周数先合起来（计数相加、比例按播放加权）。
2. 线索三步：按周填了的项以它为准，没填的项用「今天」页每天的合计。
3. 跨周（数据页「本阶段」「全部」）：先按第 1、2 条算出每周的数，再按周合起来。
4. 行业对比的窗口（近 4 周）：整周都在窗口里、又填了账号整周数的周，那一周按第 1 条合成一个数；其余按条算。线索按「今天」页每天的合计（按周填的线索不进对比，窗口对不齐）。
5. 复盘：填了账号整周数的周，`missing` 为空，不再逐条追问；「平均每条播放」= 账号整周播放 ÷ 已发布条数。

## 3. 截图识别

`POST /api/ops-plan/grants/:id/metrics/recognize`（multipart，字段 `file` 一张图，`taskId` 可选）

- 图片：jpg / png / webp / gif / heic（heic 自动转），≤10MB。原图存现有的私有对象存储，库里存 key（`ops_metric_recognition.imageKey`）。
- 模型只读截图上看得见的数字，读不出的项给 `null`，不估、不补；返回给前端填进表单，**不入库**。用户核对后用 2.1 保存时带上 `recognitionId`，那条记录的来源记成「截图识别，你已确认」。
- 返回：

```ts
interface OpsMetricRecognition {
  recognitionId: string;
  platform: OpsPlatform | null;           // 认出是哪个平台的后台；认不出为 null
  period: string | null;                  // 截图上写的时间范围原文，如「近 7 天」
  fields: { key: keyof OpsPostMetrics | 'followers'; label: string; value: number | null }[];
  readCount: number;                      // 读出了几项（画板「已识别 N 项」）
}
```

- `followers`（账号粉丝总数）也会读，前端放进那一周的粉丝总数（第三段回填接口）。
- 失败：没接真实模型 503 `AI_UNAVAILABLE`；模型输出不合格或一项都没读出 502 `OPS_METRICS_UNREADABLE`（文案：「这张图没读出数字，请换一张或直接填」）；不是图片 400 `BAD_IMAGE`；每份开通每天 20 次，超了 429 `RECOGNIZE_DAILY_LIMIT`。
- 提示词：`server/prompts/ops-plan-metrics-recognize.md`。

## 4. 数据页（4.3）

`GET /api/ops-plan/grants/:id/data?range=week|stage|all`（默认 `week` = 最近一个已过完的周；本周还没结束时也取上一周）

```ts
interface OpsDataView {
  range: 'week' | 'stage' | 'all';
  rangeLabel: string;                     // 「第 3 周（11-30 至 12-06）」
  startDate: string; endDate: string;
  companyLine: string | null;             // 「悦己美甲 · 本地门店 · 美业」
  verdict: { text: string; week: number } | null;   // 最近一份已生成复盘的第一句判断；没有为 null（不另调模型）
  nextBackfillDate: string;               // 下次回填日（本周周六）
  kpis: {
    key: string; label: string;
    value: number | null; unit: string;
    sub: string | null;                   // 「比上周 +2,310」「目标 30% · 已达标」；算不出为 null
    state: 'met' | 'unmet' | 'nodata' | null;   // 有阶段达标线的才有
    trend: (number | null)[];             // 最近 5 周
    source: { kind: 'manual' | 'screenshot' | 'mixed' | 'none'; at: string | null };
  }[];
  posts: {
    taskId: string; date: string; contentType: OpsContentType; contentLabel: string; title: string | null;
    metrics: OpsPostMetrics | null; platforms: OpsPlatform[];
    source: { kind: 'manual' | 'screenshot' | 'mixed' | 'none'; at: string | null };
    comment: { text: string; by: string; at: string } | null;   // 4.2；按当前数字写的才有
    commentPending: boolean;              // 有回填、还没有按当前数字写的点评
  }[];
  funnel: {
    labels: [string, string, string];      // 1.2 的叫法
    form: string | null;                  // 经营形态 key
    weeks: { week: number; label: string; leads: number | null; consults: number | null; deals: number | null; filledDays: number;
             source: 'week' | 'daily' | 'posts' | null; at: string | null }[];   // week = MFill 按周填的；daily = 每天的合计；posts = 只有按条回填的咨询数（只第一步有）
  };
  business: OpsBizRow[];                  // 4.1
  bench: OpsBenchRow[];                   // 第 5 节
  sources: { key: string; label: string; covers: string; state: 'has' | 'none'; at: string | null }[];   // 六类基础来源
}
```

- `kpis` 固定顺序：播放、完播率、互动、粉丝，再加 1.1 规则里多出的那一项（同城占比或主页访问）。
- 「互动」卡片给次数；没有次数只有互动率时给互动率，`unit` 写 `%`。
- 线索三步按周取「今天」页每天填的合计（`CasefileMetric`），`filledDays` 是这周填了几天；一天都没填为 `null`，不写 0。按周填了（2.3）的项以按周的为准，`source` 标出来。
- 卡片和趋势的数按 2.3 的规则合起来，来源里也算上账号整周数。

### 4.1 经营数据（画板 4.3「经营数据」，2026-12-09 补）

```ts
interface OpsBizRow {
  key: string;            // revenue | avg_order_value | new_customer_share | repurchase_rate | payment_cycle
  label: string;          // 按经营形态
  unit: string;           // 元 / % / 天
  periodLabel: string | null;   // 「11 月」「第 3 周」；null = 当前值
  value: number | null;
  status: 'confirmed' | 'pending' | null;
  source: { kind: 'manual' | 'screenshot' | 'chat' | 'document' | 'none'; ref: string | null; at: string | null };
  ref: string | null;     // 确认时带回
}
```

| 经营形态 | 出哪几项（叫法） |
|---|---|
| 本地门店 | 营业额、客单价、新客占比、复购率 |
| 工厂与制造、批发贸易 | 出货额、平均订单金额、返单率、回款周期 |
| 电商 | 销售额、客单价、新客占比、复购率 |
| 专业服务 | 营收、客单价、续约率、回款周期 |
| 个人 IP | 收入、客单价、新客占比、复购率 |
| 没确认形态 | 营业额、客单价、复购率 |

画板只画了本地门店和工厂两套，其余照声量AI 取值表补。

- `GET /api/ops-plan/biz` → `{ items: OpsBizRow[] }`
- `PUT /api/ops-plan/biz/:key`，body `{ value, month?: 'YYYY-MM', origin?: 'user' | 'chat', sessionId? }` → `{ items }`。用户填的直接是已确认；`origin:'chat'` 必须带本人的 `sessionId`（否则 404 `SESSION_NOT_FOUND`），记成待确认、来源「对话」（画板「诸葛记下 · 12-03 对话」）。第五段参谋在对话里记下的走这里。
- `POST /api/ops-plan/biz/:key/confirm`，body `{ ref }` → `{ items }`。`ref` 不是这一项当前那条时 409 `OPS_BIZ_CHANGED`（刷新再确认）。
- 每次写追加一条（`ops_biz_metric`），显示的是这一项最新写的那条。比例 0–100，金额、天数非负；没有这一项 404 `OPS_BIZ_METRIC_NOT_FOUND`。MFill 的「本周营业额」写的是期为这一周的一条。
- 现有 `/biz-metrics`（经营周报，项目来自运营录入的行业基准表）不动，数据页不再读它（见第 9 节第 3 条）。
- **两份经营数据谁为准**（2026-12-09 统筹定，这一期不合表）：有生效中运营方案的用户，对话上下文和参谋读经营数据时，以这里**已确认**的值为准（每项最新一条已确认的；待确认的不算）；这里没有的项，才回落原有 `/biz-metrics` 周报（同 key 的周报项不再出）。没有运营方案的用户、小程序：`/biz-metrics` 行为一字不改。不双写。实现：`services/opsBiz.ts` 的 `confirmedOpsBiz` + `services/bizMetric.ts` 的 `bizMetricBlock(…, ops)`。以后合表记在 `docs/agents/13-todo.md`。

### 4.2 每条点评（画板 4.3「诸葛的点评」，2026-12-09 补）

`POST /api/ops-plan/grants/:id/comments`，body `{ taskIds?: string[] }`（不传 = 所有有回填、还没有最新点评的）→ `OpsCommentsResult`

```ts
interface OpsCommentsResult {
  comments: { taskId: string; comment: { text: string; by: string; at: string } }[];
  skipped: { taskId: string; reason: 'no_metrics' | 'fresh' | 'unchecked' }[];
}
```

- 署名 `by` 是主理参谋「诸葛」。
- 给模型的只有这条的回填数字、同一周其他条的平均、所在阶段的达标线和代码算好的差值；模型只写一句话。
- 点评里出现的数字必须都在给它的数字里（1 到 9 的计数除外），否则这条丢掉，记 `unchecked`，不出假点评；没回填的不出点评（`no_metrics`）。
- 点评存在任务上，带依据的指纹；回填改了，旧点评不再显示（`comment:null`，`commentPending:true`），要重新生成。
- 前端在数据页看到 `commentPending` 的条时调一次即可；一次最多 12 条（日期近的先），每份开通每天 5 次，超了 429 `COMMENT_DAILY_LIMIT`。
- 没接真实模型 503 `AI_UNAVAILABLE`；模型没给出结果 502 `OPS_COMMENT_FAILED`；任务不属于这份开通 404。
- 提示词 `server/prompts/ops-plan-post-comment.md`。

### 4.3 经营数据表格导入（xlsx / csv，画板 4.3「上传截图或表格」，2026-12-09 统筹定做）

- `POST /api/ops-plan/biz/imports`，multipart 一个 `file` → **202** `OpsBizImportView`（`status: 'processing'`）。只收 xlsx、csv（旧 .xls 不收）；≤ 5MB（413 `FILE_TOO_LARGE`）。
- **当场读表**（与资料库文档同一个受限 Worker）：读不了、类型不对、空表、超过 2000 行（整份文件非空行）或 50 列 → 400 `BAD_TABLE`，原因原样给（如「表格超过 2000 行，请只留要整理的部分」）。xlsx 只读前 5 张工作表；csv 先按 UTF-8，解不通按 GB18030。读表失败不占次数。
- 要有生效中的运营方案（409 `OPS_PLAN_INACTIVE`）；与截图识别**共用每天 20 次**（429 `RECOGNIZE_DAILY_LIMIT`，「今天识别截图和表格的次数用完了，可以直接填」）。
- 原文件进现有私有存储（与截图同一套），库里存 key（`ops_biz_import.fileKey`）。生产没配对象存储 503 `STORAGE_UNAVAILABLE`。
- **整理在后台**：模型只看「格子地址=内容」的预览（每张表前 40 行 + 后 5 行），只回答每一项在哪个格子（`cell`），或者——只有总额类（营业额 / 出货额 / 销售额…，key `revenue`）——哪一段同一列或同一行加起来（`sum`），以及是哪个月（`month`，晚于本月的不认）。**数由代码从格子里取**：去掉「元 / ¥ / 逗号」、「万」乘一万、比例去 %、不带 % 且 ≤1 的比例按小数换成百分数；取不出数、超出范围（比例 0–100、天数 ≤3650）的这一项不写。模型没对上的项不写，不编。
- 读出的每一项追加一条 `ops_biz_metric`：**待确认**，`source.kind = 'document'`，`source.ref` = 文件名，期为月份或当前值；用户照 §4.1 确认。
- `GET /api/ops-plan/biz/imports` → `{ items }`（最近 20 份）；`GET /api/ops-plan/biz/imports/:id` → `OpsBizImportView`（别人的 404 `OPS_BIZ_IMPORT_NOT_FOUND`）。前端上传后轮询这个，`processing` 显示「AI 整理中」。
- 数据页 `sources`：有表格在整理中时，「财务经营」这一行 `state: 'busy'`、`file` 是文件名（画板「《11 月流水.xlsx》AI 整理中」）；其余行 `file: null`。整理中的表格挂在财务经营上是照画板，读出来可能是客单价、复购率这类别的来源的项（第 9 节第 8 条）。
- 失败：模型暂时不可用时留在整理中、5 分钟后由定时任务 `ops-plan-biz-import` 再做，最多 3 次；模型回了但读不出 / 其它错误 → `failed`，`error` 给原因（「整理失败，可以重新上传或直接填」）。一项都没对上算 `done`、`read: []`。

```ts
interface OpsBizImportView {
  id: string; fileName: string;
  status: 'processing' | 'done' | 'failed';
  read: { key: string; label: string; unit: string; value: number; periodLabel: string | null; cell: string }[];  // cell 如「流水!C5」「流水!B2:B31」
  error: string | null; createdAt: string; finishedAt: string | null;
}
```

## 5. 和行业比

`OpsDataView.bench` 每行：

```ts
interface OpsBenchRow {
  key: string; label: string; unit: string;
  you: number | null;
  median: number | null;                  // null = 暂无对比
  gap: number | null;                     // you - median，同单位
  basis: 'peers' | 'industry_benchmark' | null;
  basisText: string;                      // 「同行业同经营形态 23 个账号近 4 周的中位数」或「暂无对比：同行样本不足 10 个」
}
```

- 对比项照画板 4.3：完播率、互动率、每千次播放的第一步线索、同城播放占比（本地门店）或第二步到第三步的转化（其余形态）。
- **只有两种来源，没有就写「暂无对比」**：
  1. 平台内同行：同行业、同经营形态的其他开通方案用户，近 4 个已过完的周，每人先算自己的值再取中位数；**至少 10 个人**才显示。
  2. 运营录入的行业基准 `IndustryBenchmark`（只对经营数据类指标，且该行业该指标启用、有中位数）。
- 方案里的达标线是目标，不当行业中位数用。
- 缺口见第 9 节。

## 6. 周复盘接上回填

第三段的复盘照旧，本段改三处：

- 每条内容的数字改为 2.2 的 `total`（多平台合起来）。
- 阶段指标里按经营形态写的 key（`local_store.leads` 等）按 1.2 取数，叫法也按经营形态。
- 视图新增 `missing`，提示词里照实写缺哪几条，复盘不拦：

```ts
interface OpsWeekReviewView {
  // …第三段原有字段
  missing: { taskId: string; title: string | null; date: string }[];   // 已发布但没有任何回填的
  missingFollowers: boolean;
  funnelLabels: [string, string, string];
}
```

## 7. 资料页（4.2）

第一段的 `/api/business-profile` 已经覆盖：每项的值、状态、来源（`source.kind`、`at`）、更新时间（`updatedAt`）、待确认、还缺、资料库、军师记事，读写接口都在。本段不加接口。唯一没做的是资料库「提取 N 条」（`extractedCount` 恒 `null`），口径仍待定（第一段契约 §8 第 9 条）。

## 8. 存储

| 表 | 字段 |
|---|---|
| `ops_post_metric`（新） | `id, tenantId, userId, grantId, scope('post'\|'week'), taskId?, week?, platform, metricsJson, source('manual'\|'screenshot'), recognitionId?, createdAt`；索引 `(taskId, platform, createdAt)`、`(grantId, week)` |
| `ops_biz_metric`（新） | `id, tenantId, userId, key, period('' \| 'month:YYYY-MM' \| 'week:<grantId>:<n>'), value, status('confirmed'\|'pending'), sourceKind, sourceRef?, confirmedAt?, createdAt` |
| `ops_plan_week_review` 加 | `funnelJson`（MFill 按周填的线索三步） |
| `casefile_order` 加 | `opsCommentJson`（每条点评 `{ text, by, hash, at }`） |
| `ops_plan_grant` 加 | `commentDate, commentCount`（点评每天 5 次） |
| `ops_metric_recognition`（新） | `id, tenantId, userId, grantId, taskId?, imageKey, platform?, period?, fieldsJson, live Boolean, createdAt` |
| `ops_plan_grant` 加 | `recognizeDate, recognizeCount`（每天 20 次） |
| `casefile_order.opsMetricsJson` | 改为缓存：每次写 `ops_post_metric` 后重算成 `total` |

每条内容的数据只存在军师（见第 9 节第 1 条，和声量AI 后端对齐中）。

## 9. 对不上的地方

1. **每条内容的数据存在军师**（2026-12-09 与声量AI 后端对齐）：只存军师，按 `taskId` 关联声量AI 的制作记录（一对一，回执带 `workId`），发布时间和平台走已有的 `published` 回执。声量AI 不存、不另开读接口，会把他们设计文档 §4.2「内容数据真值在声量AI」改掉。制作记录里用户填的作品链接现在不进回执；画板没用到，军师也不要（回执写法已冻结）。
2. **回填的粒度**（2026-12-09 统筹补定）：照画板两种都支持，按条（2.1）和按账号整周（2.3，MFill）并存，汇总规则见 2.3。MFill 的线索三步预填「今天」页每天的合计，用户改了以按周的为准。
3. **经营数据**（2026-12-09 补）：照画板做成按经营形态的几项、带已确认 / 待确认（4.1），存新表 `ops_biz_metric`。现有 `/biz-metrics` 经营周报（项目来自运营录入的行业基准表，进对话上下文）不动，两边的营业额是两份数据；要不要合成一份需要统筹定。
4. **行业对比的缺口**：
   - 平台内同行：现在开通的用户很少，按 10 人门槛，上线初期几乎都会是「暂无对比」。
   - `IndustryBenchmark`：运营目录，生产库里有哪些行业、哪些指标我没查（不碰生产库），需要运营确认；内容类指标（完播率、互动率、同城占比、每千次播放的线索）它没有，也没有外部来源。
   - 画板「粉丝 1 千以内的账号」这一层分组：样本更少，本段不分。
5. **「诸葛的点评」**：每条一句已做（4.2）；画板 4.3 顶部的「诸葛：…」取最近一份复盘的第一句判断，不另调模型。
6. **数据来源分区**：六类基础来源的状态按有没有数据算；「授权接入」两类画板标了「待上线」，前端照画板放占位，「上线时通知我」只做按钮的样子，不存、不通知。
7. **表格识别**：画板 4.3 数据来源里「上传截图或表格」没有标待上线，统筹 2026-12-09 定做，见 §4.3。
8. **整理中挂在哪个来源**：画板只画了「财务经营」下的「《11 月流水.xlsx》AI 整理中」。整理完之前不知道表里是哪几项，所以整理中一律挂在财务经营上；整理完后读出的项按 §4.1 进经营数据。
8. **周复盘「已制作的内容将重新进入待确认」**（画板 4.4）：军师的下周调整只改还没开始制作的任务（统筹第三段定的）。要照画板改已做好的，声量AI 得加「做好的内容因计划调整回到待确认」，回执也要改，需统筹拍板；现在按只改未开始的做，声量AI 不用动。
