# 运营方案 · 第二段军师后端：诊断、开通通知、按方案排任务（接口契约）

> 状态：2026-12-09 照统筹定的方向直接实现（不等确认），对不上的地方列在第 9 节，统筹事后看。
> 接在第一段 `docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md` 后面：企业资料、建档的接口和规则不变，这里只写新增的。
> 依据：声量AI 仓库 `docs/design/studio/ops-plan/` 的 `Onboard`（1.2 诊断中）、`Diagnose`（1.3）、`Market`（2.1）、`MarketSkip`（2.1b）、`Kickoff`（3.1）；声量AI `docs/ops-plan-system-design.md` 第 12 节（方案版本的字段）与 §13.3（开通 / 撤销接口，已对齐）。
> 错误格式沿用全站 `{ "error": "中文说明", "code": "机器码" }`。

## 0. 一句话

- 诊断：`POST /api/business-profile/diagnosis` 按企业资料出一份诊断：主要问题、三条发现、第一步、参谋团各自的结论、推荐的方案和理由。每条结论带依据，依据只指向真实存在的企业资料项、资料库文件、对话；指不出的标「按行业一般情况」。每人每天一次。
- 推荐：方案目录由网页随请求带上摘要（id、名称、类型、周期、经营形态、行业），军师只用来排序和写理由。
- 开通通知：`POST /api/s2s/ops-plan-openings`（声量AI 后端调，机器令牌同代售套餐，字段照声量AI §13.3），按 `source + orderNo` 防重；用户还没进过军师就挂起，进来时领取。撤销：`POST /api/s2s/ops-plan-openings/revoke`。
- 排任务：开通落地时，代码按方案版本快照把每天做哪类内容排进现有的 `Casefile` / `CasefileOrder`，总条数等于方案条数。不用模型。
- 开关：FeatureFlag 行 `ops-plan`，缺省关；关着时新接口都不可用，小程序现有接口返回逐字不变。

## 1. 开关与鉴权

| 接口 | 鉴权 | 开关关着时 |
|---|---|---|
| `/api/business-profile/diagnosis`、`/api/business-profile/plan-rank` | 用户令牌（同第一段：`x-user-id` 或账号中心 Bearer） | 404 `OPS_PLAN_DISABLED` |
| `/api/ops-plan/*`（今天页、计划页读） | 同上，只读 | 404 `OPS_PLAN_DISABLED` |
| `/api/s2s/ops-plan-openings*` | 账号中心机器令牌，和代售套餐**同一个客户端、同一个 aud、同一个 scope**（`aistar-junshi-grant` / `junshi-plan-grant` / `junshi:plan.grant`），也受 `JUNSHI_PLAN_GRANT_ENABLED` 管 | 503 `OPS_PLAN_DISABLED`（声量AI 照退避重试，开关打开后补上） |

- 开关是 FeatureFlag 行 `ops-plan`（行不存在 = 关），运营后台「功能开关」可改。
- 诊断、排序在 `/api/business-profile/` 下，套餐闸已对无套餐用户放行（第一段）；过期用户写照常 403 `PLAN_EXPIRED`。`/api/ops-plan/*` 只有 GET，不受套餐闸。
- 每次写 `recordAudit`：`user.opsdiagnosis.run`、`external.opsplan.grant`、`external.opsplan.revoke`。

## 2. 诊断

### 2.1 画板要的东西

`Diagnose`（1.3）右侧：主要问题一句话；「依据：来自企业资料和……」一行；三条编号的发现，每条下面「依据企业资料 · 客户从哪来 · 所在地和服务范围」这样的标签，有的带「查看来源」；「第一步」标题加一段说明，也带依据标签；「用到的企业资料」列表（经营形态和行业、所在地、客户从哪来、怎么成交、最想先解决的问题、现在的阶段、每周能投入的时间）；「选择方案周期」里推荐的那份标「推荐」。左侧军师的话：主要问题 + 推荐哪份方案、为什么。`Onboard`（1.2）右侧参谋团四位（编导、IP、增长、文案）各一句结论。顶部「每天可免费诊断一次」。

### 2.2 接口

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/api/business-profile/diagnosis` | — | `BizDiagnosisState`：最近一次诊断（没有为 `null`）+ 今天还能不能再诊断 |
| POST | `/api/business-profile/diagnosis` | `BizDiagnosisRequest { plans?: OpsPlanSummary[] }` | `BizDiagnosisState` |
| POST | `/api/business-profile/plan-rank` | `OpsPlanRankRequest { plans: OpsPlanSummary[] }` | `OpsPlanRankResult`（`Market` 的「已按你的诊断结果排序」；不调模型、不限次） |

- 诊断调一次模型（网关 `structuredMetered`，`allowAux:false`，提示词 `server/prompts/ops-plan-diagnosis.md`），不扣对话额度。
- **每天一次**：同一用户同一个北京时间自然日只出一次成功的诊断；再请求 429 `DIAGNOSIS_DAILY_LIMIT`。模型失败不算次数。
- 没接模型 / 调用失败 503 `AI_UNAVAILABLE`；两轮都不合格 502 `DIAGNOSIS_INVALID`。不给假结果，上一次的诊断保留不动。
- 结果存在 `UserJourney.opsDiagnosisJson`（只留最近一次），网页刷新、换设备都读得到。

### 2.3 依据怎么给（只指真实记录）

模型给每条结论列出依据的 id，服务端逐个核对，**核对不上的丢掉**：

| 依据类型 | 模型给什么 | 服务端核对 | 返回 |
|---|---|---|---|
| 企业资料 | 项 key（第一段 24 项之一） | 这一项此刻在企业资料里有值（已确认或待确认都算） | `{ key, label }` |
| 资料库 | 文件 id | 本人上传的 `KnowledgeItem`（`sourceType='upload'`） | `{ id, fileName }` |
| 对话 | 会话 id | 本人的 `Session` | `{ id, title, agentName, at }` |

一条结论核对后三类都空 → `basis.kind = 'general'`，叫法「按行业一般情况」（画板没画，第 9 节第 3 条）。有任何一类 → `kind = 'evidence'`。模型只看得到给它的那些记录（2.4），编出来的 id 必然核对不上。

### 2.4 给模型看什么

- 企业资料：此刻显示着的每一项（key、叫法、值、已确认 / 待确认）。
- 资料库：本人上传、状态不是失败的文件，新的在前最多 20 份（id、文件名、分类、整理管道已有的一句摘要）。
- 对话：本人最近 10 个会话（id、标题、智能体名、最后更新时间）。不读消息正文：第二段先只让它按标题指认「哪次对话」，正文进诊断是后话（第 9 节第 5 条）。
- 方案目录摘要（如果带了）：只给通过 2.5 筛选的候选，模型从里面选推荐。
- 还缺的必填项（第一段的 `missing`）。

### 2.5 推荐方案（目录由网页带）

军师拿不到声量AI 的方案目录：声量AI 的 `GET /api/v1/ip-studio/ops-plans` 要用户登录，军师现有调声量AI 的通道只有快出片 BFF（另一个服务），没有合适的服务间通道。所以**由网页把目录摘要随请求带上**：

```ts
interface OpsPlanSummary { id: string; name: string; kind: 'official' | 'creator'; cycleDays: number | null;
  businessForms: BusinessFormKey[]; industries: string[] /* 行业包 key */ }
```

- 只用来排序和写理由；价格、内容、条数一律不信客户端，诊断结果里也不出现价格。最多 50 份，字段不合法的那份丢掉、不报错。
- **排序由代码算**（不交给模型）：用户已确认的经营形态与方案的经营形态有交集 +2；用户的行业在方案行业里 +2；方案的经营形态 / 行业是全选（6 项 / 14 项）的算「通用」，各 +1 而不是 +2（专门方案排在通用方案前面）；用户没有经营形态或行业时这一项对所有方案都 +0。分数相同按类型（达人方案在前，画板 `Market` 把匹配的达人方案放在最前）、周期近 90 天优先、再按带来的顺序。分数 0 的（经营形态和行业都对不上）排最后，不算候选。
- 推荐：模型从前 5 个候选里选一个，写一句理由（画板「按每周拍摄 2 到 3 次，建议选择 90 天方案……」）。模型选的不在候选里 → 取排序第一的，理由为 `null`。没带目录 / 没有候选 → `recommendation: null`。
- 行业比较用 key；军师 `Profile.industry` 存的是行业包长名，先用第一段的 `industryDisplay` 换回 key 再比。

## 3. 开通通知（声量AI → 军师）

字段、路径、返回照声量AI `docs/ops-plan-system-design.md` §13.3（2026-12-09 对齐）。

### 3.1 开通

`POST /api/s2s/ops-plan-openings`，机器令牌见第 1 节（scope 沿用 `junshi:plan.grant`，不另开）。

```ts
interface OpsPlanGrantRequest {
  source: 'studio';
  orderNo: string;            // 防重键之一，1–64 位字母数字或 _ . : -
  openingId: string;          // 声量AI 开通记录 id，只留档
  identityUid: string;        // 主站（账号中心）uid
  planId: string; planKind: 'official' | 'creator';
  versionId: string; versionNumber: number; planName: string;
  startsAt: string;           // ISO；排任务从它的北京时间日期算第 1 天
  expiresAt: string;          // ISO；到期
  quota: { contentCount: number; revisionsPerItem: number };
  settings?: { reminderTime?: string; permissions?: Record<string, 'auto' | 'confirm' | 'off'> };  // 原样存，第三段用
  amount?: number;            // 实付（分），只留档
  content: OpsPlanContent;    // 这个版本的完整内容；军师存阶段 / 配比 / 指标 / 规则，价格、介绍、案例不存
}
```

- 校验：阶段 1–12 个，每个天数 1–999；`mix` 五个 key 齐、各 ≥ 0、合计 > 0；条数 1–2000；`expiresAt` 晚于 `startsAt`。不合格 400 `BAD_REQUEST`，什么都不写。
- 防重：`(source, orderNo)` 唯一。对**原始请求体**（键排序后）算哈希：同单号同内容返回第一次的结果、不重复排任务，`replay: true`；同单号不同内容（介绍改了也算）409 `OPS_PLAN_ORDER_CONFLICT`。
- 同一 uid 已有在用的方案（生效中或挂起，且没到期）时，另一个订单号 409 `OPS_PLAN_ALREADY_ACTIVE`。续费、换方案第三段再定。
- 返回 `OpsPlanGrantView`，其中 `status`：200 `applied`（已落到用户身上并排好任务）；202 `pending`（用户还没有军师账号，已挂起）；200 `revoked`（这笔先被撤销过，见 3.2）。
- 用户还没进过军师：照代售套餐，存挂起，他第一次带账号中心令牌进军师（`attachIdentityUser`）或网页拉 `/api/studio-web/status` 时领取，领取时排任务。注销了的军师账号 422 `USER_DELETED`；账号中心停用的 uid 422 `IDENTITY_ACCOUNT_DISABLED`。
- 落地时**不改军师套餐**：运营方案和军师套餐是两件事（第 9 节第 7 条）。

### 3.2 撤销

`POST /api/s2s/ops-plan-openings/revoke`，`{ source, orderNo, openingId?, identityUid?, reason?, revokedAt? }`，同一机器令牌，返回 200 `status:'revoked'`。

- 已落地的：**删掉这笔开通排的、还没做完、日期晚于今天（北京时间）的任务**；今天及以前的、已经做完的都不动。以后不再为它排任何任务。
- 挂起的：改为撤销，领取时跳过，永远不排。
- 撤销先于开通到达（单号没见过）：记一条撤销占位；之后开通通知到了，补上内容、状态保持撤销、不排任务，返回 200 `status:'revoked'`。
- 重复撤销返回同一结果。

### 3.3 查询（对账）

`GET /api/s2s/ops-plan-openings/:source/:orderNo` → `OpsPlanGrantView`，没有 404 `OPS_PLAN_NOT_FOUND`。

```ts
interface OpsPlanGrantView {
  grantId: string; source: 'studio'; orderNo: string; openingId: string; identityUid: string;
  planId: string; versionId: string; planVersion: number; planName: string;
  status: 'applied' | 'pending' | 'revoked';
  startAt: string | null; endAt: string | null; contentCount: number;
  scheduledCount: number;      // 排进去的任务条数（= 方案条数；撤销后是删剩的）
  createdAt: string; appliedAt: string | null; revokedAt: string | null;
  replay?: boolean;            // 只在开通接口的返回里
}
```

## 4. 排任务

### 4.1 放在哪

- 现有 `Casefile` / `CasefileOrder`，不另建日历。用户有进行中的案卷就挂在它上面；没有就按方案建一份：`title` = 方案名，`sourceAgent` = 「运营方案」，判断和风险空着。开通记录存它的 `casefileId`。
- 一条内容一条 `CasefileOrder`。新增三列（都可空）：`opsGrantId`（哪笔开通）、`contentType`（`persona` / `knowledge` / `story` / `seeding` / `ad`）、`stageIndex`（第几个阶段，从 0 起）。`text` 是「{阶段名} · {内容类型叫法}」，`tag` 是「运营方案 · {内容类型叫法}」，`fromAgent` 是「运营方案」，`actionType` 是 `none`。选题、脚本留给第三段（这一段不调模型）。
- 规则快照整份存在开通记录里，第三段写脚本时拼进去。

### 4.2 规则（代码算，测试钉住）

1. 第 1 天 = `startAt` 的北京时间日期。阶段按快照顺序首尾相接：第 k 个阶段占 `days_k` 天。
2. 条数分到阶段：按天数比例分，最大余数法取整，合计 = `contentCount`。
3. 阶段内分到内容类型：按 `mix` 的比例，最大余数法取整（余数相同按 人设、干货、剧情、种草、广告 的顺序），合计 = 这个阶段的条数。取整后广告条数超过 `adCapPercent`% × 阶段条数（向下取整）时，多出来的挪给余数最大的非广告类型。
4. 阶段内的先后：按比例交错（平滑加权轮转），同一类不扎堆。
5. 日期：第一个阶段前 2 天留给准备（`Kickoff`：第 1 天准备素材，第 3 天发第一条），阶段不足 3 天时不留；阶段内 n 条均匀铺在可用的 d 天上，第 i 条在第 ⌊i × d / n⌋ 天；条数多于天数时一天排多条。
6. 合计永远等于 `contentCount`。

### 4.3 跳过诊断直接开通

照常排（排的是「哪天做哪类」，不依赖企业资料）。今天页带上「还缺什么」：第一段的 `missing` 加一个 `needsBusiness`（经营形态还没填，`Kickoff` 跳过诊断时第一件事「说明你做什么生意」）。不拦开通、不拦排任务。

### 4.4 小程序

小程序「战局」的案卷视图（`casefileView`）原来列「14 天前到以后」的全部军令。开通后会多出几十条未来日期的方案任务，所以**方案任务只列到今天**：`opsGrantId` 不为空且日期晚于今天的不进 `casefileView`。没有开通的用户，这个视图的返回和改动前逐字一样（回归钉住）。今天及以前的方案任务照常出现在小程序里（同一份案卷），日报、复盘里也会算上它们。

## 5. 今天页、计划页读

| 方法 | 路径 | 响应 |
|---|---|---|
| GET | `/api/ops-plan/current` | `OpsPlanTodayView \| { grant: null }`：最新一笔生效中的开通 |
| GET | `/api/ops-plan/grants` | `{ items: OpsPlanGrantSummary[] }`：本人全部开通（含挂起后已领取的、已撤销的），新的在前 |
| GET | `/api/ops-plan/grants/:id/schedule` | `OpsPlanScheduleView`：整个周期的任务，按阶段分组（计划页「查看 90 天计划」） |

```ts
interface OpsPlanGrantSummary { id: string; planId: string; planVersion: number; planName: string;
  status: 'active' | 'revoked'; startDate: string; endDate: string; contentCount: number; revisionsPerItem: number; }
interface OpsPlanTask { id: string; date: string; contentType: OpsContentType; contentLabel: string;
  stageIndex: number; stageName: string; done: boolean; }
interface OpsPlanStageView { index: number; name: string; startDate: string; endDate: string;
  mix: Record<OpsContentType, number>; adCapPercent: number | null;
  metrics: { key: string; threshold: number | null }[]; taskCount: number; }
interface OpsPlanTodayView {
  grant: OpsPlanGrantSummary;
  today: string; dayIndex: number;            // 第几天（从 1 起；开始前为 0）
  stage: OpsPlanStageView | null;             // 今天所在阶段（开始前 / 到期后为 null）
  nextStage: OpsPlanStageView | null;         // 画板「12-16 进入涨粉期」
  todayTasks: OpsPlanTask[];
  week: { date: string; tasks: OpsPlanTask[] }[];   // 今天所在的周一到周日
  doneCount: number;                          // 标了完成的方案任务（画板「已制作 21 / 78」的分子，第三段换成真实制作数）
  missing: BizProfileMissingItem[]; needsBusiness: boolean;
}
interface OpsPlanScheduleView { grant: OpsPlanGrantSummary; stages: (OpsPlanStageView & { tasks: OpsPlanTask[] })[]; }
```

- 内容类型叫法（人设、干货、剧情、种草、广告）在 `server/src/data/opsPlan.ts`，接口随返回下发。
- 方法规则不下发给用户端（声量AI 12.3：「用户看不到原文」）。

## 6. 诊断的类型

```ts
type BizDiagnosisBasisKind = 'evidence' | 'general';
interface BizDiagnosisBasis {
  kind: BizDiagnosisBasisKind;
  items: { key: BizProfileItemKey; label: string }[];
  files: { id: string; fileName: string }[];
  sessions: { id: string; title: string; agentName: string | null; at: string }[];
}
interface BizDiagnosisFinding { text: string; basis: BizDiagnosisBasis; }
interface BizDiagnosis {
  id: string; createdAt: string;
  mainProblem: string;
  findings: BizDiagnosisFinding[];             // 1–3 条
  firstStep: { title: string; detail: string; basis: BizDiagnosisBasis };
  crew: { role: 'director' | 'ip' | 'growth' | 'copy'; text: string }[];   // 1.2 参谋团四位的一句话
  usedItems: { key: BizProfileItemKey; label: string; value: string }[];  // 「用到的企业资料」，画板顺序，有值的才列
  missing: BizProfileMissingItem[];            // 诊断时还缺的必填项
  general: boolean;                            // 经营形态或行业没填：整份按行业一般情况
  recommendation: { planId: string; planName: string; reason: string | null } | null;
  ranking: OpsPlanRankItem[];                  // 带了目录时的排序
}
interface BizDiagnosisState { diagnosis: BizDiagnosis | null; canRunToday: boolean; }
interface OpsPlanRankItem { planId: string; score: number; matchedForm: boolean; matchedIndustry: boolean; }
interface OpsPlanRankResult { ranking: OpsPlanRankItem[]; recommendedPlanId: string | null; }
```

`usedItems` 的顺序照画板：`business_forms`、`industry`、`location`、`acquisition_channels`、`close_method`、`top_problem`、`current_stage`、`weekly_time`。

## 7. 数据库改动（纯加法）

| 表 | 改动 |
|---|---|
| 新表 `ops_plan_grant` | `id`、`source`、`orderNo`、`openingId`、`identityUid`、`planId`、`planKind`、`versionId`、`planVersion`、`amount?`、`settingsJson?`、`planName`、`startAt`、`endAt`、`contentCount`、`revisionsPerItem`、`snapshotJson`、`requestHash`、`status`（pending / active / revoked）、`userId?`、`tenantId?`、`casefileId?`、`scheduledCount`、`revokeReason?`、`appliedAt?`、`revokedAt?`、`createdAt`、`updatedAt`；`@@unique([source, orderNo])`、`@@index([identityUid, status])`、`@@index([userId, status])` |
| `casefile_order` | 加 `opsGrantId String?`、`contentType String?`、`stageIndex Int?`，`@@index([opsGrantId])` |
| `user_journey` | 加 `opsDiagnosisJson Json?` |

按 `docs/MIGRATION_SOP.md` 先在预发 `db push` 核对再发代码。新表不进 `resetBusinessData` 以外的地方：它是业务数据，进 `prisma/resetBusinessData.ts`（测试清库）。

## 8. 错误码

| code | HTTP | 何时 |
|---|---|---|
| `OPS_PLAN_DISABLED` | 404 / 503 | 开关关着（用户接口 404，服务间 503） |
| `DIAGNOSIS_DAILY_LIMIT` | 429 | 今天已经诊断过 |
| `AI_UNAVAILABLE` | 503 | 没接模型或调用失败 |
| `DIAGNOSIS_INVALID` | 502 | 模型两轮都没给出合格结果 |
| `BAD_REQUEST` | 400 | 开通通知 / 撤销字段不合法 |
| `OPS_PLAN_ORDER_CONFLICT` | 409 | 同一订单号内容不同 |
| `OPS_PLAN_ALREADY_ACTIVE` | 409 | 这个 uid 已有在用的方案 |
| `OPS_PLAN_NOT_FOUND` | 404 | 对账查询没有这笔 |
| `USER_DELETED` / `IDENTITY_ACCOUNT_DISABLED` | 422 | 同代售套餐 |
| `OPS_PLAN_GRANT_NOT_FOUND` | 404 | 用户读别人的或不存在的开通 |

## 9. 画板对不上、没画、我定的（统筹事后看）

1. **开通通知照声量AI §13.3**：路径、字段、返回码都用他们的；军师加的只有对账查询接口和撤销先到时开通回 200 `revoked`。`settings`（提醒时间、四个权限开关）原样存在开通记录里，第二段不用。
2. **方案目录由网页带**（统筹给的第二种做法）：军师调声量AI 没有合适的服务间通道（第 2.5 节）。价格、条数不信客户端，诊断结果里不出现价格。
3. **「按行业一般情况」是我拟的叫法**：画板每条发现都有「依据企业资料」，没画没依据的情况。前端照 `basis.kind='general'` 显示这几个字。
4. **爆款雷达的依据做不了**：画板第三条发现「在爆款雷达搜索『滨江 美甲』」和「查看来源」靠声量AI 的爆款雷达，军师拿不到。第二段的依据只有企业资料、资料库、对话三类；雷达等声量AI 有服务间接口再加一类 `radar`。
5. **对话依据只按会话标题指认**：不把消息正文喂给诊断（量大、隐私面广）。依据显示「哪次对话」够用；要更准再议。
6. **画板 1.2 没填经营形态时不出诊断，统筹定的是跳过了也能出**：照统筹。经营形态或行业没填时整份 `general:true`，每条依据大多是「按行业一般情况」，`missing` 列出还缺什么。前端要不要照画板先拦，由前端决定（`canDiagnose` 第一段已给）。
7. **开通运营方案不开军师套餐**：两件事分开。没有军师套餐的用户，在军师里的写操作（包括小程序里把方案任务标完成）照旧被套餐闸拦。网页今天页标完成是第三段的事，到时再定是否放行。
8. **第一条从第 3 天开始**：来自 `Kickoff`「前三天做准备，第一条视频 11-18 发布」（第 1 天 11-16）。达人方案的直播课（「楠哥第 1 课」）、学员群这类准备事项不在方案版本字段里，不排。
9. **任务文字只写「{阶段} · {类型}」**：选题是第三段的事；画板 `Kickoff` 第 1 周的标题（「我是谁：在滨江做了 3 年美甲」）这一段给不出，那几格前端显示「待排选题」之类。
10. **「已制作 21 / 78」的分子先用标完成的任务数**：制作记录第三段才有。
11. **小程序会看到今天及以前的方案任务**：同一份案卷，统筹定的不另建日历。未来的不显示（4.4）。
12. **诊断每天一次按北京时间自然日、成功才算**：画板只写「每天可免费诊断一次」，没说失败算不算。
13. **重新回答后当天不能再诊断**：画板「重新回答」按钮只回到建档，第二次诊断要第二天。要「重新回答后可以再诊断一次」再说。
14. **周期推荐**：画板「选择方案周期」三张卡是官方 30 / 90 / 全年；军师只在带来的目录里推荐，不自己造周期。
15. **到期日不重算**：以通知里的 `endAt` 为准，排任务按阶段天数，二者不一致时任务可能早于或晚于到期日结束（声量AI 发布校验已要求阶段天数合计 = 周期）。

## 10. 本地联调（三边：建档 → 诊断 → 方案市场 → 付款开通 → 第 1 天）

军师这边只起 API，不起小程序、H5、运营后台。分支 `dev/ops-plan-32269c`，工作树 `/Users/donis/dev/ai-pilot/.claude/worktrees/ops-plan-32269c`（下称 `$WT`）。

### 10.1 数据库：本机一个独立库，不用库副本

用本机 Postgres 新建一个联调专用库，不碰 `junshi`（主检出在用）和 `junshi_test*`（测试会清库）。**不要拿生产或预发的库副本**：库里的 AI 凭证、支付配置都是真的。

```bash
createdb -h localhost junshi_dev_ops_plan
cd $WT/server && npm ci
DATABASE_URL="postgresql://$USER@localhost:5432/junshi_dev_ops_plan?schema=public" npx prisma db push   # 本仓没有 migrations 目录，加列都靠 db push
DATABASE_URL="postgresql://$USER@localhost:5432/junshi_dev_ops_plan?schema=public" npm run db:seed      # 只灌本地种子：套餐、智能体。生产护栏会拒绝非本地库
```

### 10.2 起服务（经 devq 的服务槽）

工作树里没有 `server/.env`，变量全部写在启动命令里。模型 key 不写进命令，从文件读（见 10.4）：

```bash
devq service start --name junshi-ops-plan --port 4000 --cwd $WT/server -- sh -c '
  export DATABASE_URL="postgresql://$USER@localhost:5432/junshi_dev_ops_plan?schema=public"
  export NODE_ENV=development PORT=4000 ADMIN_TOKEN=junshi-admin-dev
  export ID_ISSUER=http://localhost:8098 ID_AUDIENCES=junshi-api
  export JUNSHI_STUDIO_WEB_ENABLED=true JUNSHI_PLAN_GRANT_ENABLED=true
  export AI_PROVIDER=openai OPENAI_BASE_URL=https://api.onetoken.love/v1 OPENAI_MODEL=deepseek-v4.1-flash
  export OPENAI_API_KEY="$(cat ~/.onetoken/aistar-deepseek)"
  exec npx tsx src/index.ts'
```

- `curl localhost:4000/api/health` 通了算起来了，用完 `devq service stop <id>`。
- CORS：非生产环境已放行任意 `http://localhost:<端口>`，网页 3013 不用另配。

### 10.3 打开两个开关

开关存在库表 `feature_flag` 里，行不存在就当关。用 SQL 打开，或在运营后台「功能开关」页打开：

```sql
INSERT INTO feature_flag (id, enabled, "updatedAt") VALUES ('ops-plan', true, now()), ('biz-profile-context', true, now())
ON CONFLICT (id) DO UPDATE SET enabled = EXCLUDED.enabled, "updatedAt" = now();
```

- 进程里缓存 60 秒，改完等一分钟或重启服务。
- `biz-profile-context` 只影响对话里要不要带企业资料，联调诊断、开通用不到，可以不开。

### 10.4 真实模型：本机用 OneToken 的便宜模型

本机密钥的约定是 `~/.onetoken/<名字>`，一份文件放一个 key。按 10.2 的写法，启动时从 `~/.onetoken/aistar-deepseek` 读出来塞进环境变量，key 不进仓库，也不进 devq 的命令记录。

- 接口：`https://api.onetoken.love/v1`，OpenAI 兼容协议。模型 `deepseek-v4.1-flash`，2026-12-09 实测能通。
- 新库的四张 AI 配置表是空的，网关就用环境变量里的这一组。诊断、建档识别都走它。
- 诊断仍回 503 `AI_UNAVAILABLE` 时：先确认 `OPENAI_API_KEY` 取到了值，再看服务日志 `[aiConfig]` 那一行。
- 本机实在跑不通，就只能在预发看真实诊断。这个分支还没部署预发。

### 10.5 账号中心：网页换票、开通通知的机器令牌

声量AI 本地的账号中心是 `http://localhost:8098`（AIStarEcosystem 的 `infra/scripts/studio-local-identity.py`，配置在 `infra/local/studio-identity.yml`）。军师配 `ID_ISSUER=http://localhost:8098`，去这个地址取公钥验签。这份本地配置**现在缺两项**，是声量AI 那边的配置，军师改不了：

1. **网页换票**：`web-aiavatar-local` 要能用 RFC 8693 换出 `aud=junshi-api` 的令牌，写法照生产 `web-aiavatar` 那一条。不加的话，网页调军师都会 401。
2. **开通通知的机器令牌**：要登记客户端 `aistar-junshi-grant`，`client_credentials`、`aud=junshi-plan-grant`、`scope=junshi:plan.grant`，client secret 本地随便定。声量AI 后端的 `aep.junshi.plan.base-url / client-id / client-secret` 指向这个本地账号中心，军师接收端不用改：`JUNSHI_PLAN_GRANT_AUDIENCE` 和 `JUNSHI_PLAN_GRANT_CLIENT_ID` 都用默认值。
3. **用户令牌**：军师按 `phone_verified=true` 首登建档。本地测试账号要有已验证的手机号，否则会回 403 `PHONE_BINDING_REQUIRED`。

声量AI 后端要把军师的地址配成 `http://localhost:4000`，开通接口是 `POST /api/s2s/ops-plan-openings`。

### 10.6 联调时看什么

| 环节 | 军师这边怎么核对 |
|---|---|
| 首登 | `SELECT id, "identityUid" FROM app_user ORDER BY "createdAt" DESC LIMIT 3;` |
| 诊断 | `GET /api/business-profile/diagnosis` 的 `diagnosis.findings[].basis`；表 `user_journey` 的 `opsDiagnosisJson` |
| 开通 | `SELECT "orderNo", status, "scheduledCount" FROM ops_plan_grant ORDER BY "createdAt" DESC;`，挂起的单子用户进军师后变 `active` |
| 第 1 天 | `GET /api/ops-plan/current`（第 1、2 天没有任务，第 3 天起才有）；`SELECT date, "contentType", "stageIndex" FROM casefile_order WHERE "opsGrantId"='…' ORDER BY date LIMIT 10;` |
| 撤销 | `POST /api/s2s/ops-plan-openings/revoke` 之后，未做完的未来任务被删掉，`status='revoked'` |
