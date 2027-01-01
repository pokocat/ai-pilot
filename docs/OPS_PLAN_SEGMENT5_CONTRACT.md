# 运营方案第五段契约：参谋团对话与参谋团页（军师后端）

> 2026-12-09。对应画板 6.1「对话栏」（`Advisors`）、6.2「参谋团」（`Team`）；声量AI `docs/ops-plan-system-design.md` §5、§7。
> 都在开关 `ops-plan` 后面（关着 404）。对话走现有军师对话的持久生成链路（`GenerationJob` + Worker + 同一套 SSE 事件），不另起一套；入口放在 `/api/ops-plan/` 下面，跟运营方案的开关和权限走。
> 末尾第 9 节列和画板 / 方向对不上的地方，第 10 节是要统筹定的事。

## 1. 参谋

| key | 名字 | 角色 | 层级 | 管什么 |
|---|---|---|---|---|
| `jun` | 诸葛 | 军师 | core | 制定计划，每周按你回填的数据复盘 |
| `bian` | 易谋 | 编导 | core | 写选题和脚本，交给 Agent 制作 |
| `ip` | 鸣璋 | IP | core | 定老板人设和出镜方式，把住每条内容的口吻 |
| `grow` | 青衍 | 增长 | core | 设计获客和成交活动，带老客户复购 |
| `copy` | 墨言 | 文案 | core | 写标题、卖点文案和评论回复，你复制就能用 |
| `strat` `ops` `poster` `promo` `brand` `model` `fund` `org` | 观澜、照微、绘章、影湛、声澜、构衡、泓策、云枢 | 专项 | plus | 按次使用（第 6 节） |
| `shu` `re` `ping` `intel` | 徐数、马潮、婉儿、察远 | 数据 | data | 待上线，只展示 |

- 名字、角色、头衔、技能、职责、关注的事、权限项都在 `server/src/data/opsAdvisors.ts`，接口下发，前端不写死。头像、颜色是前端的。
- 人设和说话方式在 `server/prompts/ops-advisor-<key>.md`（core 五位、plus 八位各一份）；路由提示词 `ops-advisor-route.md`。
- 方案内容里没有「启用哪些参谋」这个字段，所以每份方案都是 core 五位；plus 按第 6 节的配置；data 恒为待上线（第 9 节第 1 条）。

## 2. 对话

### 2.1 读对话

一份开通可以有多段对话（2026-12-31，第 12 节）。下面几个接口不带 `conversation` 时都是「日常安排」。

`GET /api/ops-plan/grants/:id/chat?conversation=<对话 id>&advisor=all|<key>&before=<messageId>&limit=30` → `OpsChatView`（「日常安排」的会话第一次读时建好：`Session.opsGrantId = grantId`）。`before` 是上一页最旧一条的 id，往前翻。

```ts
type OpsAdvisorKey = 'jun' | 'bian' | 'ip' | 'grow' | 'copy' | 'strat' | 'ops' | 'poster' | 'promo' | 'brand' | 'model' | 'fund' | 'org';
interface OpsAdvisorCard { key: OpsAdvisorKey; name: string; role: string; title: string; skills: string; duty: string; tier: 'core' | 'plus' | 'data' }
interface OpsChatView {
  sessionId: string; conversationId: string; title: string; readOnly: boolean;
  header: { planName: string; stageLine: string | null; diagnosed: boolean; sellJunshiPlan: false };
  advisors: (OpsAdvisorCard & { pending: number })[];   // core 五位，pending = 待你处理的条数（画板标签上的数字）
  specialists: OpsSpecialistCard[];                      // 第 6 节
  generating: { generationId: string; advisor: OpsAdvisorKey } | null;   // 正在想的那一位
  messages: OpsChatMessage[];                            // 旧的在前（用户的和参谋的回答；交接、接话都挂在回答上）
  hasMore: boolean;
  dailyLeft: number;                                     // 今天还能发几条
  quickAsks: { advisor: 'jun' | 'bian' | 'ip' | 'grow' | 'copy'; text: string }[];   // 输入框上方的快捷问题（画板 6.1），见下
}
interface OpsChatMessage {
  id: string; at: string;
  mine: boolean;
  to: OpsAdvisorKey | null;            // 用户 @ 的参谋；null = 发给全部（诸葛分配）
  advisor: OpsAdvisorKey | null;       // 回答的参谋
  text: string;
  handoff: { from: 'jun'; to: OpsAdvisorKey; text: string } | null;   // 诸葛分给别人时的交接说明
  relay: { advisor: OpsAdvisorKey; text: string }[];                  // 同一次回答里其他参谋接的话（最多 2 条）
  quote: string | null;                // 可以直接复制的一段（评论回复、朋友圈文案）
  tool: { name: string; input: string; output: string } | null;       // 本段恒为 null（第 9 节第 4 条）
  action: OpsChatAction | null;        // 2.4
  asks?: ChatAsk[]; truncated?: boolean;   // 现有对话的字段照旧。追问除 ```ask 外，模型偶尔写成 <ask>{…}</ask>，服务端一并解析进 asks、从正文去掉（`opsAsks`）；流式时前端从 `<ask>` 开始也不显示
}
```

- `advisor=<key>` 按人筛选：这位说的、发给这位的、交接给这位的、接话里有这位的。
- `quickAsks`（2026-12-09 加）：每位最多 2 条，按当前计划拼，只用计划里真有的标题、阶段和类型，不带数字；前端按 `advisor` 筛选显示，点了就当老板发了这句（照普通发送）。画板上那几句是美甲店的示例，不照抄：
  - 诸葛：「这周还要拍什么」（接下来 7 天有要拍的）或「这周的安排为什么这样排」，「<下一阶段>什么时候开始」；
  - 易谋：「《<接下来 7 天第一条有标题的>》开头怎么更抓人」，「再写几个<本阶段的类型>选题」；
  - 鸣璋：「出镜要不要露脸」「想一句口头禅」；
  - 青衍：本阶段有广告配额时「团购定什么价合适」，否则「团购什么时候能挂」；「老客怎么带新客」；
  - 墨言：「帮我写条朋友圈」「问价格的评论怎么回」。
- `header.sellJunshiPlan` 恒 `false`：开通运营方案后左侧不卖「开通军师」。`diagnosed` 看诊断接口有没有结果（同第二段 `/business-profile/diagnosis`），不看有没有案卷。`stageLine` 如「定位期 · 第 23 天」。
- `GET /api/ops-plan/current` 也加上 `diagnosed`、`sellJunshiPlan`，没打开对话时也能用：有生效中的开通时 `sellJunshiPlan:false`；没有时返回 `{ grant: null, diagnosed, sellJunshiPlan: true }`（现有左侧照旧）。

### 2.2 发消息

`POST /api/ops-plan/grants/:id/chat`（SSE，`Cache-Control: no-cache, no-transform`），body `OpsChatSend`：

```ts
{ text: string; clientRequestId: string; refs?: MessageRef[]; to?: 'jun' | 'bian' | 'ip' | 'grow' | 'copy'; conversation?: string }
```

- 写进 `conversation` 那段对话（不用传 sessionId）；`'new'` 新开一段，见第 12 节。`to` 只能是 core 五位，其他 400；要找专项参谋走第 6 节。开通已撤销 409 `OPS_PLAN_REVOKED`；今天的条数用完 429 `OPS_CHAT_DAILY_LIMIT`（第 10 节）。
- SSE 事件和 `/generate` 一样（`generation`、`meta`、`snapshot`、`token`、`chat`、`done`……），在 `generation` 之后多一个 `event: advisor`，`data: { advisor, to, handoff, conversationId }`，前端据此显示「XX 正在思考」。流式的 `token` 是原文，从 `<ops>` 开始不要显示；`chat` 事件和落库的正文已经去掉了协议块。
- 一次只有一位参谋在想：同一对话已有在途回答时照现有规则 409 `GENERATION_IN_PROGRESS`（带 `generationId`，可用 `/api/generations/:id/stream` 接回）。
- 同一 `clientRequestId` 重发：接回原来那一轮，参谋不重新分配，也不再记一条。
- **谁能用**：运营方案在期内即可，默认不要求军师套餐、不扣军师 token 额度；可由开关切成要求（第 10 节）。为此套餐禁写闸对 `/api/ops-plan/` 下的写接口放行「有生效中、未到期的开通」的用户；第三、四段的回填、出选题等写接口也一并受益（此前只买运营方案的用户会被 403 `PLAN_REQUIRED` 拦）。
- 参谋团对话不在现有会话列表和搜索里出现；现有 `/generate` 往参谋团对话里写一律 404 `SESSION_NOT_FOUND`。

### 2.3 谁来接话（代码定，不让模型自由串场）

1. 用户 `@` 了谁就是谁。
2. 没 `@`：先按关键词（脚本、选题、开头 → 易谋；人设、出镜、露脸、口头禅 → 鸣璋；团购、定价、活动、老客、复购 → 青衍；评论、回复、文案、朋友圈、标题 → 墨言）。只命中一位就是他。
3. 一位都没命中或命中多位：调一次便宜的辅助模型（`gateway.rawText` aux 档，`ops-advisor-route.md`），只能从 core 五位里挑一个；失败或答非所问就由诸葛接。
4. 不是诸葛接、用户也没 `@` 时，消息带交接说明：`诸葛把这条交给易谋（编导）`。
5. 路由结果在建单时冻结进生成任务，Worker 不再重算。参谋团对话不推进军师诊断轮次，也不用军师的模式导引，换成参谋的身份、权限、协议和材料。

### 2.4 参谋能读什么、能做什么

**读**（拼进这一轮的系统提示词，代码算好的数字照抄）：企业资料（已确认的和待确认的分开写）、诊断结论、方案名与阶段、第几天、本周和下周的任务（日期、类型、标题、状态）、最近一周的回填数字和缺口、最近一份复盘的判断。参谋的人设、职责、权限也在里面。

**做**：参谋在回答末尾附一个协议块（同现有 `ask` 的做法，流式时前端从 `<ops>` 开始不显示，`done` 后的正文已去掉），服务端解析成 `relay`、`quote`、`tool`、`action`。动作只有下面几种，都走已有的服务，**不碰钱和额度**：

| `action.type` | 谁会提 | 做什么 | 权限项（第 3 节） |
|---|---|---|---|
| `retopic` `{ taskId, direction }` | 易谋、青衍 | 按这个方向重出这条任务的选题（同第三段出选题，只动还没开始制作的） | 易谋 `swap_topics`；青衍 `campaign_adjust` |
| `apply_week` `{ week }` | 诸葛 | 采纳那一周复盘的全部调整（同 `POST …/review/apply`） | 诸葛 `adjust_plan` |
| `revise` `{ taskId, note }` | 易谋 | 对这条成片提修改意见 | 恒为先问你；执行在声量AI（前端调声量AI 的修改接口后回报，见下） |
| `record_profile` `{ key, value }` | 都可以 | 记进企业资料，状态「待确认」（同第一段 `origin:'chat'`） | 恒为直接做（本来就要你确认） |
| `record_biz` `{ key, value, month? }` | 诸葛、青衍 | 记进经营数据，状态「待确认」（第四段 4.1） | 恒为直接做 |

```ts
interface OpsChatAction {
  type: 'retopic' | 'apply_week' | 'revise' | 'record_profile' | 'record_biz';
  label: string;                         // 按钮文字，如「调整计划」「查看并确认」
  params: Record<string, unknown>;
  state: 'pending' | 'running' | 'done' | 'rejected' | 'failed';   // running = 服务端正在做
  mode: 'auto' | 'confirm';              // 按权限：auto 已直接做；confirm 等你点
  result: string | null;                 // 「已把《…》的选题换成…」；failed 时是原因
}
```

- `mode:'auto'` 的动作在回答落库、这一轮收尾后由服务端直接做，`state` 经 `running` 变 `done` / `failed`。前端看到 `running` 隔几秒再拉一次对话。
- `mode:'confirm'` 的动作等用户：`POST /api/ops-plan/grants/:id/chat/actions/:messageId`，body `{ decision: 'accept' | 'reject' }` → 返回这条 `OpsChatMessage`。已处理过的再点返回 409 `OPS_ACTION_SETTLED`。
- `revise`：用户点「提交修改」后，前端先调声量AI 的修改接口，成功再调上面的接口 `{ decision: 'accept', result: '已提交修改' }`；军师只记状态。
- 参数不合法（任务不属于这份开通、已开始制作等）的动作直接丢掉，不出按钮。

## 3. 参谋团页（画板 6.2）

`GET /api/ops-plan/grants/:id/team` → `OpsTeamView`

```ts
interface OpsTeamView {
  lead: { stageName: string; day: number; totalDays: number };          // 「定位期 · 第 23 天」
  weekDone: number; pending: number;                                     // 「本周完成 31 项，4 项待确认」
  advisors: {
    key: OpsAdvisorKey; name: string; role: string;
    state: '待你处理' | '已完成' | '空闲';
    doing: string | null;                 // 最近一句
    progress: { kind: 'think' | 'work' | 'wait' | 'done'; label: string; text: string } | null;   // 参谋团进展（画板 3.1 / 3.2 右栏），见下
    pending: number;
    watch: string[];                      // 「诸葛负责」那几行
    log: { at: string; text: string }[];  // 本周完成，最近 5 条
    grants: { key: string; label: string; mode: 'auto' | 'confirm' }[];
    cadence: 'daily' | 'confirm_only' | 'paused';
  }[];                                    // core 五位
  chain: { advisor: OpsAdvisorKey | null; at: string; text: string }[];   // 今天的协作，最后一项 advisor=null 表示「待你处理」
  upcoming: { key: string; at: string; advisor: OpsAdvisorKey; text: string; paused: boolean }[];   // 未来 7 天
  specialists: OpsSpecialistCard[];
  dataAdvisors: { key: string; name: string; role: string; duty: string; needs: string }[];   // 待上线
}
```

- 改权限和通知频率：`PUT /api/ops-plan/grants/:id/team/advisors/:key`，body `{ cadence?, grants?: { [grantKey]: 'auto' | 'confirm' } }` → `OpsTeamView`。不是 core 五位 404 `OPS_ADVISOR_NOT_FOUND`；不是这位的权限项、频率不认识 400。
- 暂停 / 恢复某一项：`PUT /api/ops-plan/grants/:id/team/upcoming`，body `{ key, paused }` → `OpsTeamView`。`key` 照 `upcoming[].key`（`make:` `remind:` `backfill:` `review:` 开头）。
- 权限项（每位两项，第一项默认直接做、第二项默认先问你；开通时的四个权限作初值：`auto` → 直接做，`confirm` 和 `off` → 先问你）：

| 参谋 | 第一项 | 第二项 |
|---|---|---|
| 诸葛 | `weekly_review` 你回填后生成周复盘 | `adjust_plan` 按复盘调整下周计划（开通时的 `adjust_plan`） |
| 易谋 | `produce_scripts` 按计划写脚本，交给 Agent 制作（开通时的 `produce_scripts`） | `swap_topics` 更换已排期的选题 |
| 鸣璋 | `check_tone` 按人设检查每条脚本的口吻 | `adjust_persona` 调整人设 |
| 青衍 | `suggest_campaigns` 提出活动建议（开通时的 `suggest_campaigns`） | `campaign_adjust` 按活动调整已排期的计划 |
| 墨言 | `reply_comments` 按确认过的口吻写回复（开通时的 `reply_comments`） | `price_replies` 写涉及价格的回复 |

- 权限怎么起作用：动作按第 2.4 节的表；没有动作的那几项写进参谋的提示词（比如 `price_replies` 是先问你，墨言写价格回复前先问）。`weekly_review` 是直接做时，按周回填（第四段 2.3）保存后军师接着生成那一周的复盘（只在那一周还没生成过时；还没到能复盘的时候、模型不可用就不生成，回填照常保存）；`adjust_plan` 也是直接做时接着采纳（最多 3 条）。
- 各项的计算：`advisors[].log` = 本周这位参谋做成的动作（结果原文），易谋另算本周有了选题的任务（「写好《…》」），诸葛另算本周生成的复盘；`weekDone` 是全部 `log` 的条数；`pending` / `state:'待你处理'` = 等你点的动作；`doing` = 这位最近一条回答的第一句；`chain` = 今天参谋的回答（有动作结果的写结果），按时间顺序。
- `progress`（参谋团进展，2026-12-09 加）：每位一句状态，只从真实状态推，推不出为 null。先后：
  1. 正在回你：`think`「写回复中」，text「回你的「…」」；
  2. 动作正在执行：`work`「处理中」，text = 动作名；
  3. 等你点的动作：`wait`「待你确认」，text = 动作名；
  4. 易谋按接下来 7 天的计划：有在制作的 `work`「制作中」，有要拍还没上传的 `wait`「待上传素材」（text 带拍什么），有还没出选题的 `wait`「待出选题」；
  5. 诸葛：本周有排期就是 `done`「已排期」，text「第 N 周：人设 3、干货 2、剧情 1」（按本周实际任务数）；
  6. 都没有时用本周做完的最后一件 `done`「已完成」。
  画板 3.1 里鸣璋「拟人设中 / 待选人设」要等「选择人设」上线才有真实状态，现在推不出就是 null。
- `upcoming` 由计划推出来，按时间先后排：纯 AI 任务「发布前一天 21:00 · 易谋 · 交给 Agent 制作 12-12《…》」、下一个提醒时间「诸葛 · 发送当天安排」、本周日 20:00「诸葛 · 提醒你回填本周数据」、「本周日 回填后 · 诸葛 · 生成第 N 周复盘，附调整建议」。`at` 是北京时间「YYYY-MM-DD HH:mm」或「YYYY-MM-DD 回填后」，前端去掉年份显示。时间照声量AI 实际做的（2026-12-10 统筹改：原写的前一天 20:00、周六 20:00、「在微信」都和实际不符）。没有人工剪辑（统筹 2026-12-10），要拍的内容不列（这一期也没有要拍的内容）。暂停怎么同步给声量AI 见第三段契约 §5.4。
- 「发布由你操作。超出方案额度、要花积分的制作，始终需要你确认」是固定文字，前端照画板写。

### 3.1 声量AI 改设置（SETTINGS，2026-12-09 统筹定方案 A）

用户开通后在声量AI 改「每日提醒时间」和四个权限，声量AI 发整份设置过来。设置的真值在声量AI 开通记录上，带版本号 `settingsRevision`：开通通知里的 `settings` 是第 0 版（开通请求体不变），每改一次 +1。

`POST /api/s2s/ops-plan-openings/settings`，机器令牌与 scope 同开通通知（`X-Request-Id` 照发，军师按版本号判重）：

```json
{ "source": "studio", "orderNo": "…", "openingId": "…", "identityUid": "…",
  "settings": { "reminderTime": "21:00", "permissions": { "produce_scripts": "auto", "reply_comments": "confirm", "suggest_campaigns": "auto", "adjust_plan": "confirm" }, "channels": ["抖音", "视频号"] },
  "settingsRevision": 1, "updatedAt": "2026-12-09T13:00:00.000Z" }
```

| 情况 | 回 |
|---|---|
| 版本号比已存的大，收下（整份覆盖） | 200 `{ "status": "applied", "settingsRevision": 1 }` |
| 同一版重发、内容一样 | 200 `applied`（幂等） |
| 已有更新的一版（或同一版内容不同） | 200 `{ "status": "stale", "settingsRevision": <已存> }`，不改 |
| 开通已撤销 | 200 `{ "status": "revoked" }` |
| 没有这笔开通 | 404 `OPS_PLAN_NOT_FOUND` |
| `openingId` / `identityUid` 和这笔开通对不上 | 409 `OPS_PLAN_ORDER_CONFLICT` |
| 参数不合法（版本号 < 1、权限值不是 auto / confirm / off、时间不是 HH:MM） | 400 `BAD_REQUEST` |
| 开关关着 | 503 `OPS_PLAN_DISABLED` |

- 声量AI 把 `applied` / `stale` / `revoked` 都当送达；5xx / 连不上重试，4xx 当被拒等人工。开通还没送达前不发设置。
- 生效：不追溯，已经提出、等你点的动作照旧；之后的动作（含下一次周复盘、回填后自动采纳）按新的走；`upcoming` 里的下一个提醒时间用新的。
- **开通后参谋权限归军师管**（统筹 2026-12-09 定）：只在军师参谋团页（上面的 `PUT …/team/advisors/:key`）改，声量AI 页面显示权限读 `GET …/team`。下单时填的权限照旧随开通通知发来作初始值；声量AI 的改设置只改提醒时间，之后每版 `settings.permissions` 一直是开通时的初始值不变。军师按「这一版和上一版不同的权限才清掉参谋团页对应的改动」处理，所以参谋团页的改动不会被盖掉；万一声量AI 发来的权限变了，也按这条规则清掉对应改动（防守，不是正常路径）。`off` 只是开通时的兼容值，军师按先问你处理。
- `settings.channels`（可选，只为兼容保留）：统筹 2026-12-09 定发布平台归军师管、从企业资料读，声量AI 不发这个字段。万一带了仍会排进没发布的任务（中文名，最多 10 个）；不带的通知原样重放仍是 `applied`。
- 存在 `ops_plan_grant.settingsJson`（整份）、`settingsRevision`、`settingsAt`。守卫 `test/opsPlanSegment5.test.ts`。

## 4. 记账与存储

| 表 | 字段 |
|---|---|
| `ops_advisor_setting`（新） | `grantId, advisorKey, cadence, grantsJson`（只存改过的权限项）；`(grantId, advisorKey)` 唯一 |
| `ops_upcoming_pause`（新） | `grantId, itemKey, createdAt`；`(grantId, itemKey)` 唯一，有行 = 暂停 |
| `session` 加 | `opsGrantId`（有值 = 参谋团对话，一份开通一个） |
| `ops_plan_grant` 加 | `chatDate, chatCount`（每天条数，真建了一轮才记）；`settingsRevision, settingsAt`（声量AI 改设置的版本号与收下时间，3.1） |
| `generation_job.requestJson` | 加 `ops: { grantId, to, advisor, handoff }`（建单时冻结；用户消息的 `to` 从这里读） |
| `message.contentJson`（回答） | 加 `ops: { advisor, to, handoff, relay, quote, tool, action }`（即 `ChatReply.ops`） |

## 5. 失败

- 模型没接真实 key：照现有对话降级 mock，回答照常落库（mock 不带协议块，没有动作）。
- 路由的辅助模型失败：诸葛接，不报错。
- 协议块解析不出：只要正文，`relay/action` 为空，不编。
- 动作执行失败：`state:'failed'`，`result` 写原因，回答本身不撤。

## 6. 专项参谋（按次，扣费在声量AI）

```ts
interface OpsSpecialistCard {
  key: OpsAdvisorKey; name: string; title: string; skills: string; duty: string; out: string;   // 「产出：战略体检」
  open: boolean;              // false = 暂未开放
  points: number | null;      // 每次积分；没开放为 null
}
```

- 配置在运营开关 `ops-plan` 的 `payload.specialists`：`{ enabled: boolean, advisors: { [key]: { points: number } } }`。缺省关闭，`open:false`，前端照画板显示入口、写「暂未开放」。价格和方案内含次数待定。
- **本次提交的状态**：卡片和 `POST …/specialists/:key/requests`（一律 409 `OPS_SPECIALIST_CLOSED`）已就位；下面的确认卡、冻结、结算、释放等声量AI 确认接口后再接（代码里 `SPECIALIST_BILLING_READY = false`，配置打开也不会开放）。
- **一次**：用户对一位专项参谋提一个需求，确认后，这位参谋产出一份结果（如「战略体检」）。同一次里的追问不另算。
- **流程**：
  1. `POST /api/ops-plan/grants/:id/specialists/:key/requests`，body `{ text, clientRequestId }` → 在对话里落用户消息，再落一张这位参谋的确认卡（`action.type = 'specialist_run'`，`mode:'confirm'`，`params: { points }`），不调模型。没开放 409 `OPS_SPECIALIST_CLOSED`。
  2. 用户点确认（第 2.4 节的接口）→ 军师向声量AI **冻结**，按这张卡的消息 id 幂等；冻结成功才建生成任务。积分不够等冻结失败，卡片 `state:'failed'`，`result` 写声量AI 给的原因。
  3. 生成 `completed`（不是截断、失败、取消，正文非空）= **成功** → **结算**；其余 → **释放**。由定时任务 `ops-specialist-settle` 收口，失败会重试，声量AI 那边按消息 id 幂等。
- 和声量AI 的接口（声量AI 后端已实现，feat/ops-plan 64c4ff79c，写在它设计文档 §15.4、§16；鉴权同第三段契约 §6.5 的运营方案服务令牌，令牌没配回 503）：

```
POST {OPS_STUDIO_API_BASE}/api/s2s/ops-plan/consult-charges          { messageId, uid, consultant }   冻结一次的价钱
POST {OPS_STUDIO_API_BASE}/api/s2s/ops-plan/consult-charges/{messageId}/commit    成功后结算
POST {OPS_STUDIO_API_BASE}/api/s2s/ops-plan/consult-charges/{messageId}/release   失败时释放
  → 200 { messageId, status: 'held' | 'committed' | 'released', credits, payer: 'personal' | 'enterprise' }
  → 402（积分不够；错误码是平台通用的那个，军师只按状态码判断）  503 OPS_PLAN_CONSULT_NOT_OPEN（价格配置 ops-plan.consult-price 没开，不扣）  403 用户所在站点没有军师
  → 409 OPS_PLAN_CONSULT_CHARGE_ENDED（release 或冻结被清理之后再 commit）
```

  - `messageId` = 这张确认卡的消息 id，冻结、结算、释放都按它幂等；`uid` 是账号中心 uid（`user.identityUid`）；`consultant` 传这位参谋的稳定 key（`OpsSpecialistKey`，如 `poster`），声量AI 用它写流水说明、查覆盖价。
  - 付款方：用户有默认企业付款账户用企业积分，否则个人积分，不弹确认（声量AI 判断）。
  - 冻结没人结算时由声量AI 平台通用的冻结清理收掉（默认 180 分钟）；军师之后再 commit 收到 409 `OPS_PLAN_CONSULT_CHARGE_ENDED`，当这次没收到钱，不补扣。
  - 结算过的没有退款接口（这一期走声量AI 平台后台的积分补偿），所以只在第 3 步判定**成功**之后才 commit，拿不准的一律 release。
  - 冻结只是先占住余额（用户看得到冻结），commit 才真扣，release 退回占住的（声量AI 306825748 确认）。
  - 价格在声量AI 配：缺省价 `ops-plan.consult-price`；按参谋覆盖 `ops-plan.consult-price-overrides`（`{"<consultant>": 积分}`），覆盖成 0 = 这位不开放；两个都没配回 503 `OPS_PLAN_CONSULT_NOT_OPEN`。方案内含几次免费的先不做。
  - 军师没配地址或令牌时，专项参谋一律 `open:false`。

## 7. 错误码

| 码 | HTTP | 什么时候 |
|---|---|---|
| `OPS_CHAT_DAILY_LIMIT` | 429 | 今天的条数用完（「今天的 N 条已经用完，明天 0 点恢复」） |
| `PLAN_REQUIRED` / `PLAN_EXPIRED` | 403 | 只在开关切到「要求军师套餐」时出现 |
| `OPS_ADVISOR_NOT_FOUND` | 404 | 没有这位参谋，或不在这份方案里 |
| `OPS_ACTION_SETTLED` | 409 | 动作已经处理过 |
| `OPS_ACTION_NOT_FOUND` | 404 | 这条消息没有动作 |
| `OPS_SPECIALIST_CLOSED` | 409 | 专项参谋没开放 |
| `OPS_PLAN_REVOKED` | 409 | 开通已撤销 |
| `OPS_PLAN_EXPIRED` | 409 | 方案已到期，对话只能查看 |
| `OPS_CONVERSATION_NOT_FOUND` | 404 | 这段对话不存在、已删除，或不是这份开通的 |
| `OPS_CONVERSATION_READONLY` | 409 | 这段对话只能查看（开通方案前的、换到参谋运行时之前的） |
| `OPS_CONVERSATION_FIXED` | 409 | 「日常安排」不能改名、置顶、删除 |
| `OPS_CONVERSATION_BUSY` | 409 | 正在回复，或还有 `openTasks` 件事没做完，不能删除 |
| `OPS_ACTION_EXPIRED` | 409 | 建议说的那件事已经变了，或放了 7 天，不能再确认 |
| `ADVISOR_ENABLED` | 409 | 这份开通已换到参谋运行时，老对话接口不再收消息 |

## 8. 小程序

小程序和现有军师对话走原路径，行为不变；`Session.opsGrantId` 有值的会话不出现在会话列表和搜索里。`/generate` 的请求体里没有任何参谋团字段，客户端不能自己声明「这是参谋团对话」来绕开套餐和额度。

## 9. 对不上的地方

1. **方案里没有参谋字段**：画板写「按方案装配」，但方案内容（声量AI §12.3 `OpsPlanContent`）没有「启用哪些参谋」，所以每份方案都是 core 五位。要按方案选参谋，声量AI 方案内容要加字段。
2. **「调整计划」挪日期**（画板 m4「已把《圣诞款怎么选不显俗》提前到 12-12」）：现有接口没有改任务日期，本段不做；青衍的建议只能走「按这个方向重出选题」。
3. **超出额度的额外制作**（画板 m6「这条超出方案额度，600 积分」）：要新加一条计划外任务，并由声量AI 扣积分制作，本段不做，参谋会建议「换掉计划里的一条」。
4. **工具卡片**：画板的「已调用「写脚本」/「AI 视频」/「读截图」」是参谋真的调了工具；本段只有上表五个动作和记录资料会出工具卡片，写脚本、读截图、做视频仍在声量AI 的制作链路里，对话里不调。
5. **自动做的事谁来执行**：`upcoming` 里「交给 Agent 制作」「发送当天安排」「提醒你回填本周数据」是声量AI 做的，「生成复盘」是军师做的；暂停由军师同步给声量AI（2026-12-10 统筹定，第三段契约 §5.4），到点按暂停处理；`produce_scripts` 权限、通知频率军师只存、通过 `GET …/team` 给出。
6. **快捷问题**（画板输入框上方的几个按钮）是示例文字，后端不出，前端照画板写或不放。

## 10. 计费（2026-12-09 统筹定 A，规则待用户最终确认）

1. **A（默认）**：方案在期内，参谋团对话不要求军师套餐、不扣军师 token 额度；每份开通每天最多 N 条，N 在 `ops-plan` 开关的 `payload.advisorDailyMessages`（缺省 50）。已经有军师套餐的用户在参谋团里也不扣（一个入口一套规则）；军师原有对话的计费一字不改。
2. **切到 B 不改代码**：`payload.advisorRequireJunshiPlan: true` 时，参谋团对话照军师对话的规则走——没有军师套餐 403 `PLAN_REQUIRED`，套餐过期 403 `PLAN_EXPIRED`，扣军师 token 额度（预留、结算同军师对话）。每天条数上限照旧。开关在**建单时冻结**进 job（`requestMeta.ops.billJunshi`），改开关不影响已发出的那条。
3. **到上限**：429 `OPS_CHAT_DAILY_LIMIT`，文案「今天的 N 条已经用完，明天 0 点恢复」（北京时间自然日），不引导买军师套餐。
4. **成本**：每条参谋团消息的模型用量照常记进 `token_usage`（按会话），一份开通一个对话，所以按开通加总：`GET /api/admin/ops-plan/grants/:id/chat-usage` → `{ grantId, sessionId, messages, inputTokens, outputTokens, totalTokens, costYuan }`（运营后台鉴权）。谁来接话的那次便宜调用不挂会话，不在内。
2. 专项参谋的价格、方案内含次数（待用户定）；声量AI 冻结 / 结算 / 释放接口等声量AI 后端回复。

## 11. 开通前的诸葛对话（网页左栏，画板 1.1、1.2、1.3、2.1、2.1b、2.2、2.3；2026-12-09 统筹定）

**分工**：固定的话术和按钮由前端照画板写，不存、不调模型。包括开场白、六个经营形态快捷选项、诊断中的说明、诊断后的总结和三个去向按钮，以及方案市场、方案详情、开通页上诸葛的说明。军师只管老板在输入框里自由提问（「对诊断有疑问，直接问」「向诸葛提问，例如：哪个方案适合我」「有问题直接问」）。

### 11.1 接口

- `GET /api/ops-plan/lobby/chat?before=&limit=` → `OpsLobbyView`：`{ sessionId, grantId, generating, messages, hasMore, dailyLeft }`。`messages` 同参谋团对话的 `OpsChatMessage`，旧的在前；回答的 `advisor` 恒为 `'jun'`，没有 `relay`、`quote` 和 `action`。`grantId` 有值表示已有生效中的方案：前端改用参谋团对话，这段历史已经并进去了，此时 `sessionId` 为 null、`messages` 为空。
- `POST /api/ops-plan/lobby/chat`，body `OpsLobbySend`：
  ```ts
  { text: string; clientRequestId: string;
    page?: 'welcome' | 'onboard' | 'diagnose' | 'market' | 'market_skip' | 'plan' | 'checkout' | null;   // 老板正在看的页面
    plans?: { id; name; kind?; cycleDays?; priceYuan?; contentCount?; intro?; stages?: { name; days }[] }[];   // 页面上的方案摘要
    refs?: { kind: 'image' | 'knowledge'; id; label }[] }   // 带的图片和资料，最多 9 份，见 §11.4
  ```
  返回 SSE，和参谋团对话同一套事件（`generation` → `advisor`（恒为 `{ advisor:'jun', to:null, handoff:null }`）→ `meta` → 之后的正文和结束事件同参谋团对话，`no-transform`）。同一个 `clientRequestId` 重发，接回原来那一轮。
- `plans` 只当对话上下文（老板自己页面上看到的东西）：不合法的丢掉、不报错，最多 6 份；诸葛说价格、周期、条数时照抄这里，不估、不算优惠。页面没给价格就说「以方案页写的为准」。
- 错误：
  - 已有生效中的方案：409 `OPS_PLAN_ALREADY_ACTIVE`。
  - 今天的条数用完：429 `OPS_LOBBY_DAILY_LIMIT`（`今天的 N 条已经用完，明天 0 点恢复`）。
  - 参数不对（空文本、`page` 不认识）：400。
  - 开关 `ops-plan` 关着：404 `OPS_PLAN_DISABLED`。

### 11.2 规则

- **只有诸葛**，不分配、不交接、不提动作（协议块写了也去掉）。
- **上下文**：企业资料（同参谋团）、最近一份诊断（主要问题、三条发现、第一步、推荐方案和理由、是否按一般情况写）、老板正在看的页面、页面上的方案。没做诊断的，诸葛先请他做一次免费诊断。
- **不卖军师套餐**：不要求军师套餐，套餐禁写闸放行 `POST /api/ops-plan/lobby/chat`；不扣军师 token 额度；提示词禁止推销或提到军师套餐、会员、充值。
- **提示词**：`server/prompts/ops-advisor-jun.md`（人设）加 `server/prompts/ops-lobby.md`（开通前的规矩：不编数字和案例，价格以页面上的方案为准，不承诺成交）。
- **每天条数**：运营开关 `ops-plan` 的 `payload.lobbyDailyMessages`，缺省 20。按北京时间自然日数这个对话里老板发的条数。
- **原军师对话不受影响**：开关关着时这两个接口 404，原来的军师对话逐字不变。

### 11.3 存储与开通后的历史

- 一位用户一个开通前的对话：`session.opsGrantId = "lobby:<userId>"`。现有会话列表和搜索按 `opsGrantId` 为空过滤，所以不会出现；`/generate` 也写不进去。
- 每一轮的 `generation_job.requestJson.ops` 冻结 `{ grantId:'lobby:<userId>', advisor:'jun', lobby:{ page, plans } }`。
- **开通时**（开通通知落地或挂起单领取，同一事务里），这个会话的 `opsGrantId` 改成开通 id，在对话列表里是「开通方案前」的一段，只能查看（2026-12-31 改；以前是并进主对话接着往下）。「日常安排」从头开始，参谋的材料里带上老板开通前说过的最近 6 句（`opsChat.saidBefore`），出选题时照旧看得到。方案到期后再来问，另开新的一段。画板 3.1 里第 1 天诸葛和参谋们的欢迎话不在这次范围。
- 守卫 `test/opsPlanSegment5.test.ts`「开通前的诸葛对话」。

### 11.4 带图片和资料（2026-12-17，用户要求）

- **上传走现有接口**：图片 `POST /api/chat/image-upload`，资料 `POST /api/knowledge/upload`（不带 `staged`，直接进资料库并切片；PDF、Word、Excel(xlsx)、PPTX、CSV、Markdown、TXT，单份 20MB）。拿到的 id 放进 `refs`。
- **不要求军师套餐**：开关 `ops-plan` 开着、且是账号中心令牌（`aud` 含 `junshi-api`，也就是声量AI 网页）时，套餐禁写闸放行这两个上传接口，没套餐和套餐过期都可以。额度照旧：每月 30 份资料、合计 200MB，用完 402 `KNOWLEDGE_QUOTA`。小程序老登录态不变。
- **传完就能发**：上传返回就可以把 id 放进 `refs` 发出去，不用等、不用轮询。正文由军师在回答前取好（最多等 25 秒）；读不出的，诸葛会直说。
- **追问也带全文**：这段对话里最近一批资料（往回 10 条以内），后面没再带资料的话，也把全文给诸葛和参谋，不只靠检索到的片段。
- **历史**：`OpsChatMessage.refs` 带回老板这条带的附件（参谋团老对话的 `GET …/grants/:id/chat` 同样有），没带就没有这个字段。
- `refs` 里出现图片、资料以外的种类回 400。

## 12. 多段对话和历史（2026-12-31，用户确认的设计稿「历史」）

以前一份开通只有一段对话，换个话题也带着前文，开通前的问答找不到。现在：

- **有哪几段**：`日常安排`（固定一段，系统排的事、没指定对话的消息都在这里，不能改名、置顶、删除）、老板新建的、`开通方案前`（只能查看）。一段对话只带自己的前文；企业资料、计划、每天的条数各段共用。
- **新建**：没有「建一段空对话」的接口。发第一条时带 `conversation: 'new'`，标题取第一句话（最多 18 个字），返回里给对话 id（老对话在 SSE 的 `advisor` 事件，参谋运行时在 `AdvisorSendResult.conversationId`）。同一个 `clientRequestId` 重发还是同一段。第一条没发成（条数用完、审核没过、额度不够）不留空对话。
- **只能查看**：方案到期或撤销、开通方案前那段、换到参谋运行时之前的老对话。到期后没有军师套餐也能改名、删除、标已读。

| 接口 | 说明 |
|---|---|
| `GET /ops-plan/conversations?q=&cursor=&limit=` | 本人全部对话 `OpsConversationsView`。顺序：日常安排、置顶、其余按最后一条消息的时间、开通方案前、以前的方案。`group` 由服务端按北京时间分好。`q` 搜标题和内容，标题命中的在前，内容命中带前后文 |
| `PATCH /ops-plan/conversations/:id` | `{ title?, pinned? }`，标题 1 到 30 个字；小程序发不了 PATCH，用 PUT，含义相同 |
| `DELETE /ops-plan/conversations/:id` | 内容真删，不能恢复；安排过的任务、批复记录和作品保留。正在回复或还有没做完的事时 409 `OPS_CONVERSATION_BUSY`。制作团的任务在制作团服务，客户端删之前先看它 `GET /tasks` 的 `chats` |
| `GET /ops-plan/grants/:id/pending` | 智囊团这边等老板确认的 `OpsPendingView`：待批奏折和「先问你」的建议，各带在哪段对话。各端的数字只把它和制作团、声量AI 的相加，不自己数 |

- **建议过期**：`confirm` 的建议，说的那条内容已开始制作或不在计划里、调整已经采纳、那一周已过、方案到期，或放了 7 天，读出来是 `state: 'expired'`，不算进待确认，再点回 409 `OPS_ACTION_EXPIRED`。只在读的时候算，不改原消息（`services/opsActionExpiry.ts`）。
- **参谋运行时**：发消息、读消息流、标已读都收 `conversation`；`lastSeq`、`unread`、`activity` 只算那一段，`seq` 和 `rev` 仍按整份开通连续。每段对话一条流程（`advisor-chat-<开通>[-<对话>]`），互不排队。从对话里安排的事记着来源，过程和结果都写回那一段；那段已删除时结果写到「日常安排」。`GET …/advisor/tasks` 加了 `status`、`q`、`conversation`、`cursor`、`limit` 和各状态的数量。
- **存储**：表 `ops_conversation` 只记有哪几段、叫什么、对应哪个会话，消息不搬家。升级不用迁移：第一次读到时按现有会话补登记（`opsConversation.ensure`，锁 `opsconv:<userId>`）。删除后留一行墓碑，任务据此知道来源已删除。
- 守卫 `test/opsPlanSegment5.test.ts`「军师多段对话」、`advisor/test/advisor.test.ts`「多段对话」。
