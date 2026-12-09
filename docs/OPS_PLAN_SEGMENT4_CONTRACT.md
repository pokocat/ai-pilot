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
  }[];
  funnel: {
    labels: [string, string, string];      // 1.2 的叫法
    form: string | null;                  // 经营形态 key
    weeks: { week: number; label: string; leads: number | null; consults: number | null; deals: number | null; filledDays: number }[];
  };
  business: { key: string; label: string; unit: string; value: number | null; weekStart: string | null }[];  // 现有 /biz-metrics，只读
  bench: OpsBenchRow[];                   // 第 5 节
  sources: { key: string; label: string; covers: string; state: 'has' | 'none'; at: string | null }[];   // 六类基础来源
}
```

- `kpis` 固定顺序：播放、完播率、互动、粉丝，再加 1.1 规则里多出的那一项（同城占比或主页访问）。
- 「互动」卡片给次数；没有次数只有互动率时给互动率，`unit` 写 `%`。
- 线索三步按周取「今天」页每天填的合计（`CasefileMetric`），`filledDays` 是这周填了几天；一天都没填为 `null`，不写 0。
- 「诸葛的点评」列（每条一句）本段不做，见第 9 节。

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
| `ops_post_metric`（新） | `id, tenantId, userId, grantId, taskId, platform, metricsJson, source('manual'\|'screenshot'), recognitionId?, createdAt`；索引 `(taskId, platform, createdAt)` |
| `ops_metric_recognition`（新） | `id, tenantId, userId, grantId, taskId?, imageKey, platform?, period?, fieldsJson, live Boolean, createdAt` |
| `ops_plan_grant` 加 | `recognizeDate, recognizeCount`（每天 20 次） |
| `casefile_order.opsMetricsJson` | 改为缓存：每次写 `ops_post_metric` 后重算成 `total` |

每条内容的数据只存在军师（见第 9 节第 1 条，和声量AI 后端对齐中）。

## 9. 对不上的地方

1. **每条内容的数据存在军师**（2026-12-09 与声量AI 后端对齐）：只存军师，按 `taskId` 关联声量AI 的制作记录（一对一，回执带 `workId`），发布时间和平台走已有的 `published` 回执。声量AI 不存、不另开读接口，会把他们设计文档 §4.2「内容数据真值在声量AI」改掉。制作记录里用户填的作品链接现在不进回执；画板没用到，军师也不要（回执写法已冻结）。
2. **回填的粒度**：画板 3.7 `MFill` 是按账号填整周总数；统筹定的是每条内容、每个平台一份。按统筹做：周页的卡片由每条加起来，粉丝总数仍按周填。MFill 的「线索与成交」三项不在回填里写，仍以「今天」页每天填的为准（一份数据只存一处）；MFill 里显示为按天合计、只读。
3. **经营数据**：画板 4.3 的营业额、客单价等走现有 `/biz-metrics`（可填的项来自运营录入的行业基准表，表空就没有可填的）。画板的「已确认 / 待确认」状态现有接口没有，本段不做。
4. **行业对比的缺口**：
   - 平台内同行：现在开通的用户很少，按 10 人门槛，上线初期几乎都会是「暂无对比」。
   - `IndustryBenchmark`：运营目录，生产库里有哪些行业、哪些指标我没查（不碰生产库），需要运营确认；内容类指标（完播率、互动率、同城占比、每千次播放的线索）它没有，也没有外部来源。
   - 画板「粉丝 1 千以内的账号」这一层分组：样本更少，本段不分。
5. **「诸葛的点评」**（每条内容一句）和画板 4.3 顶部的「诸葛：…」：顶部取最近一份复盘的第一句判断，不另调模型；每条一句本段不做，要做需要另一次模型调用。
6. **数据来源分区**：六类基础来源的状态按有没有数据算；「授权接入」两类恒为「待上线」，「上线时通知我」本段不做。
7. **截图识别只读每条内容或账号的数字**，表格（xlsx）识别本段不做。
8. **周复盘「已制作的内容将重新进入待确认」**（画板 4.4）：军师的下周调整只改还没开始制作的任务（统筹第三段定的）。要照画板改已做好的，声量AI 得加「做好的内容因计划调整回到待确认」，回执也要改，需统筹拍板；现在按只改未开始的做，声量AI 不用动。
