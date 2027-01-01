# 运营方案 · 第一段军师后端：企业资料汇总与可跳过的建档（接口契约）

> 状态：2026-12-09 已确认，统筹回复「按建议实现」：第 8 节 22 条全部照「我的建议」执行。已实现：`server/src/routes/businessProfile.ts`、`services/businessProfile.ts`、`services/bizOnboarding.ts`、`data/businessProfile.ts`，识别提示词 `server/prompts/business-profile-parse.md`，测试 `server/test/businessProfile.test.ts`。没做完的见 `docs/agents/13-todo.md` 顶部「运营方案第一段」。
> 依据：声量AI 仓库 `docs/ops-plan-system-design.md` 第 2、2.1、4.1、11 节；设计稿定稿副本 `docs/design/studio/ops-plan/` 的 `Profile`（4.2 资料）、`Onboard`（1.2 诊断中）、`Welcome`（1.1）、`MarketSkip`（2.1b）、`Kickoff`（3.1「跳过诊断」）；本仓 `origin/main a37c82b6` 的源码。
> 经营形态和行业的 key 与声量AI 后端契约（同一文档第 12.1 节）一致，三边用同一组。
> 所有错误沿用全站格式 `{ "error": "中文说明", "code": "机器码" }`。

## 0. 一句话

新增 `/api/business-profile/*` 一组接口：一个读接口把现有的几处数据拼成画板 4.2 的六个分区；写接口让用户填、改、确认、删；建档接口按经营形态出题、每题可跳过、能用几句话或一份介绍识别成答案建议。**不新建「企业资料」表**：每一项落在下表写明的现有表里，新增内容放进 `UserFact`。小程序现有接口的代码和返回不变。

## 1. 鉴权和通用规则

- 鉴权和军师其它用户接口一样：小程序登录（`x-user-id`）和账号中心用户令牌（`Authorization: Bearer`，见 `docs/STUDIO_WEB_API.md` §0）都认，按 token 解析出的用户读写，只碰本人 `tenantId + userId` 的数据。无/失效 token 401。不放进 `/api/studio-web/*`，以后小程序也能用。
- 运营方案开关：本契约全部接口挂在 `ops-plan` 后面，关着回 404 `OPS_PLAN_DISABLED`（§8 第 22 条，2026-12-12）。
- 套餐闸：读接口（GET）不受限。下面标了「免套餐」的写接口加进 `app.ts` 的无套餐放行名单（和 `PUT /api/profile`、`POST /api/quickscan` 同一类：建档）；过期账号照现有规则 403 `PLAN_EXPIRED`。见 §8 第 13 条。
- 时间一律 ISO 字符串（UTC）。
- 写接口都返回写完后的完整视图（`BusinessProfileView` 或 `BizOnboardingView`），前端不用自己算「还缺」和待确认数。
- 同一用户同一项的写入串行：沿用 `UserFact` 现有的 `pg_advisory_xact_lock(userId:factKey)`；建档状态另一把锁 `bizonb:userId`。
- 每次写都 `recordAudit`，动作名 `user.bizprofile.*` / `user.bizonboarding.*`。

## 2. 企业资料：每一项落在哪里

### 2.1 项目表

`key` 是 wire 上的名字。「必填」= 画板「还缺 N 项」会列出的 9 项（`Profile.dc.html` 的 `MISS`），顺序也照它。

| 分区 | key | 画板叫法 | 必填 | 主存储（真值） | 只读带出的旧数据（见 2.3） |
|---|---|---|---|---|---|
| 基本信息 `basic` | `company_name` | 企业名称 | ✓ | `Tenant.name`（`PUT /api/me` 的 `company` 也写它） | — |
| | `industry` | 行业 | ✓ | `Profile.industry`，同步 `Tenant.industry`（与 `PUT /api/profile` 一致） | — |
| | `business_forms` | 经营形态 | ✓ | `UserFact` `biz.business_forms` | — |
| | `location` | 所在地和服务范围 | ✓ | `UserFact` `biz.location` | — |
| | `scale` | 规模 | | `UserFact` `biz.scale` | `UserFact` `company.store_count`、`company.team_size`、`company.annual_revenue` |
| | `operating_years` | 经营年限 | | `UserFact` `company.operating_years`（现有 key，直接用） | — |
| 产品与客户 `product` | `main_offer` | 主营产品或服务 | ✓ | `UserFact` `biz.main_offer` | — |
| | `price_range` | 价格带 | | `UserFact` `biz.price_range` | — |
| | `selling_points` | 核心卖点 | | `UserFact` `biz.selling_points` | — |
| | `customer_type` | 客户是谁 | ✓ | `UserFact` `biz.customer_type` | — |
| | `acquisition_channels` | 客户从哪来 | | `UserFact` `biz.acquisition_channels` | — |
| | `close_method` | 怎么成交 | | `UserFact` `biz.close_method` | — |
| | `sales_cycle` | 成交周期 | | `UserFact` `biz.sales_cycle` | — |
| 老板与出镜 `boss` | `presenter` | 出镜的人 | ✓ | `UserFact` `biz.presenter` | `BrandKit.personaJson.name` |
| | `persona` | 人设 | | `UserFact` `biz.persona` | `BrandKit.personaJson.tagline` |
| | `catchphrase` | 口头禅 | | `UserFact` `biz.catchphrase` | — |
| | `on_camera_style` | 出镜方式 | | `UserFact` `biz.on_camera_style` | — |
| | `reply_tone` | 回复口吻 | | `UserFact` `biz.reply_tone` | `BrandKit.personaJson.tone` |
| | `taboos` | 不能说的话 | | `UserFact` `biz.taboos` | `BrandKit.voiceJson.taboos` + `personaJson.doNots` |
| 目标与约束 `goal` | `current_stage` | 现在的阶段 | | `UserFact` `biz.current_stage` | `Profile.stage`（小程序的年营收段，显示成「年营收 100-500 万」） |
| | `top_problem` | 最想先解决的问题 | ✓ | `Profile.pain` | — |
| | `goal` | 目标 | | `UserFact` `biz.goal` | 当前案卷 `Casefile.goalsJson`（拼成「季度：…；年度：…」） |
| | `budget` | 预算 | | `UserFact` `constraint.current_budget`（现有 key，直接用） | — |
| | `weekly_time` | 每周能投入的时间 | ✓ | `UserFact` `biz.weekly_time` | — |
| | `publish_channels` | 发布平台（2026-12-10 加） | | `UserFact` `biz.publish_channels`（多选） | — |

为什么这样分：

- **用现有列当真值的只有三项**：企业名称、行业、最想先解决的问题。它们在小程序里本来就是同一个意思（建档问卷、速诊、设置都写这三列），两个客户端改的是同一份数据，不会出现两边不一致。
- **其余都放 `UserFact`**：它已经有来源（对话 / 资料 / 用户改）、状态（待确认 / 已确认 / 被替换 / 被拒）和替换记录，正好是画板每一行要的东西。新内容用 `biz.` 前缀的 factKey；和现有 key 意思完全一样的两项（经营年限、预算）直接用现有 key，不另起一个。
- **不用 `Profile.stage` 存「现在的阶段」**：小程序里 `Profile.stage` 是年营收段（「100 万以下」等），`intent.ts` 的 `stageOf()` 靠它切换阶段策略，写成「开了 3 年，老客稳定」会让阶段判断失效。
- **不把老板与出镜存进 `BrandKit`**：`BrandKit` 是整包生成、整包确认的（`approvedAt` 一个字段），重新生成会整包覆盖并清掉确认。逐项的来源、确认、修改放不进去，用户改过的内容还会被下一次生成冲掉。它保持现状（生成的品牌资产包），只作为旧数据带出。
- **不把目标存进 `Casefile.goalsJson`**：跳过诊断、还没认可过方案的用户没有案卷，存不进去；它是四级目标阶梯，画板是一句话。它也只作为旧数据带出。

### 2.2 每一行的值、来源、状态、更新时间

**值**：多选项（`business_forms`、`acquisition_channels`）在 `UserFact.valueText` 里存中文叫法、用「、」连接（例：「工厂与制造、批发贸易」），读的时候另给 `values`：`business_forms` 是经营形态 key 数组，`acquisition_channels` 是叫法数组。`industry` 另给 `values: [行业 key]`（按 `resolveIndustryPack()` 解析，解析不到是 `generic`）。其余项是一段文字，最长 500 字。

**一项可能有几条记录时显示哪条**：有待确认的新值（比现有已确认值新）就显示它，状态「待确认」，并在 `replaces` 里带上原来的已确认值；否则显示已确认值；都没有就看 2.3 的旧数据；还没有就不显示这一行（必填项进「还缺」）。

**状态**：只有两种对外状态。

| 记录 | 对外状态 |
|---|---|
| `UserFact.status = confirmed` | `confirmed` 已确认 |
| `UserFact.status = pending` 或 `asserted`（用户在对话里自己说的，但没在资料页点过确认） | `pending` 待确认 |
| `rejected` / `superseded` | 不显示 |
| 三个列（`Tenant.name`、`Profile.industry`、`Profile.pain`）有值 | `confirmed`（这三列只会被用户本人写） |

**来源** `source.kind`：

| kind | 画板写法 | 怎么得出 |
|---|---|---|
| `user` | 「你填的 · 11-28」；`edited=true` 时「你改的 · 12-08」；`via=onboarding` 时「你填的 · 诊断时」 | `UserFact.sourceType = manual_edit`。`edited`：这条替换了一条更早的记录（`supersedesId` 非空）。`via=onboarding`：这条的 id 记在建档状态里（§4.4），不需要改枚举 |
| `chat` | 「诸葛记下 · 12-01 对话」 | `sourceType = user_message / assistant_inference`；`sessionId` = `sourceSessionId`，`agentKey`/`agentName` 取该会话的智能体（军师现有的智能体名，见 §8 第 7 条） |
| `document` | 「从《价目表 2026.jpg》提取」 | `sourceType = document`；`documentId` = `sourceDocumentId`，`documentName` 取 `KnowledgeItem.fileName` |
| `synced` | 「从军师小程序同步 · 11-20」 | 三个列的值在本功能之前就有、或是在小程序里改的（见下一段）；`Profile.stage` 带出的旧数据 |
| `brand_kit` | （画板无，建议「来自品牌资产包」） | 2.3 从 `BrandKit` 带出 |
| `casefile` | （画板无，建议「来自你认可的方案」） | 2.3 从案卷目标带出 |

三个列怎么知道来源：通过本组接口写这三列时，同时记一条 `UserFact`（`biz.company_name` / `biz.industry` / `biz.top_problem`，`confirmed`、`manual_edit`）当来源记录。读时：最新一条来源记录的值和列里的值一致，就用它的来源和时间；不一致（说明后来在小程序或速诊里改过），来源是 `synced`，时间取 `Profile.updatedAt`（企业名称取不到时间，给 `null`）。列是真值，来源记录只用来标来源。

**更新时间** `updatedAt`：`UserFact` 取 `confirmedAt ?? assertedAt ?? createdAt`；列见上；旧数据取 `BrandKit.generatedAt`、`Casefile.updatedAt`、`Profile.updatedAt`。

### 2.3 旧数据带出（老用户第一次看到的资料）

为了「用过军师小程序的老用户直接带出已有资料」，有几项在主存储里没有记录时，从现有的地方读出来显示，不搬数据：

| 项 | 读哪里 | 对外状态 |
|---|---|---|
| `scale` | 现有 `company.store_count`、`company.team_size`、`company.annual_revenue` 里还有效的记录，按这个顺序用「，」连起来 | 这几条都是 `confirmed` 才算已确认，否则待确认 |
| `current_stage` | `Profile.stage`，显示「年营收 {原值}」 | `confirmed`，来源 `synced` |
| `presenter` / `persona` / `reply_tone` / `taboos` | `BrandKit` 对应字段（非空才算） | 资产包 `approvedAt` 非空为已确认，否则待确认 |
| `goal` | 当前案卷 `goalsJson`，有哪级写哪级 | `confirmed`，来源 `casefile` |

对旧数据行的操作（都只写主存储，不改旧数据本身，所以小程序那边不受影响）：

- **确认**：把显示的值原样写进主存储，`confirmed`、`manual_edit`。
- **修改**：写进主存储，之后显示主存储。
- **删除**：在主存储记一条 `rejected` 的记录，值等于当前旧数据的文字。读时旧数据的文字和这条一致就不再带出；如果旧数据后来变了（比如在小程序里改了营收段），会重新带出成新的一行。

### 2.4 写入规则

| 操作 | 主存储是 `UserFact` | 主存储是列（企业名称 / 行业 / 最想先解决的问题） |
|---|---|---|
| 用户填或改（`PUT items/:key`） | 新建一条 `confirmed`、`manual_edit`；同一 key 其它有效记录（含待确认）全部置 `superseded`，新记录 `supersedesId` 指向原来显示的那条。值和当前已确认值相同（去空格标点比较）只刷新时间，不新建 | 写列（行业同时写 `Tenant.industry`，`Profile` 没有就建一行）+ 记来源记录；同 key 的待确认记录置 `superseded` |
| 记成待确认（`PUT items/:key` 带 `origin: "chat"`，见 §8 第 12 条） | 新建一条 `pending`、`user_message`，带 `sessionId`；不动已确认值 | 只记一条 `pending` 的来源记录，**不写列**，确认时才写 |
| 确认（`POST items/:key/confirm`） | 这条 `pending/asserted` → `confirmed`，同 key 其它有效记录 `superseded` | 把这条的值写进列，记录 → `confirmed` |
| 删除（`DELETE items/:key`） | 显示的那条 → `rejected`。删的是待确认新值时，回到原来的已确认值；删的是唯一一条时，必填项回到「还缺」 | 删待确认：记录 → `rejected`。删已确认：清空列（`Tenant.name` 置空串，`Profile.industry/pain` 置 null，`Tenant.industry` 置 null），回到「还缺」 |

- 删除用 `rejected`，不物理删除，替换记录完整保留。
- 确认、删除带上前端看到的那条记录的 `ref`；如果这期间那一项已经变了（别处写了新值），返回 409 `BIZ_PROFILE_ITEM_CHANGED`，前端重新拉取。
- 改了资料之后，新做的内容按新的来；已经确认的内容不受影响（本段不涉及内容）。

### 2.5 「还缺」怎么算

`missing` = 9 个必填项里，按 2.2 规则「不显示」的那些（没有任何有效记录、也没有旧数据可带出）。待确认的不算缺（画板「跳过诊断」示例里，对话记下的待确认项不在「还缺」里）。顺序照 2.1 表。每项带 `label`、`section`、`placeholder`（画板的「例如：…」，放在服务端的资料目录文件里，不写在前端）。

### 2.6 对模型可见的部分（小程序对话也受影响，见 §8 第 21 条）

`UserFact` 里 `confirmed` / `asserted` 的记录现在会整条注入对话的【客户硬事实】块（`activeUserFactsBlock`）。为了不把「本地门店」这种没头没尾的文字塞给模型：

- `biz.*` 的记录注入时前面加叫法，例如「经营形态：工厂与制造、批发贸易」。
- 三个列的来源记录（`biz.company_name`、`biz.industry`、`biz.top_problem`）不注入：列本身已经通过档案注入。
- 待确认（`pending`）照现状不注入。

## 3. 资料库与军师记事在汇总里怎么给

### 3.1 资料库（八类，沿用整理管道）

数据仍是 `KnowledgeItem`，三步沿用 `knowledgePipeline`：待整理（`stage=staging`）→ AI 整理（`optimized`）→ 你确认后生效（`confirmed`，此时才切片嵌入、参与检索）。不改这套规则。汇总里给：

- `steps`：每步的文件数。
- `categories`：8 类（`data/bizCategories.ts` 的 key 和叫法，顺序不变），每类在全部文件里的数量。
- `files`：资料库里的每个上传文件（`sourceType='upload'`，不含对话图片），新的在前，最多 200 个。

文件状态：

| `state` | 画板 | 条件 |
|---|---|---|
| `new` | 待整理 | `stage=staging` 且 `status=ready` |
| `organizing` | AI 整理中 | `stage=staging` 且 `status` 为 `parsing/embedding` |
| `pending` | 待你确认 | `stage=optimized` |
| `done` | 已生效 | `stage=confirmed` |
| `failed` | （画板无） | `status=failed`，带 `error`。见 §8 第 9 条 |

文件上的操作仍走现有接口：上传 `POST /api/knowledge/upload?staged=1`，整理 `POST /api/knowledge/organize`，确认 `POST /api/knowledge/confirm`。画板上「选择分类」没有现成接口，见 §8 第 10 条。

### 3.2 军师记事（六类，沿用 `buildMemoryLibrary`）

分组、顺序、了解程度直接用 `buildMemoryLibrary()` 的结果（`fill`：`unknown` 还不了解 / `thin` 了解一点 / `known` 比较了解 / `settled` 已确认）。`/api/me/memory-library` 的返回不变，汇总接口在它的基础上给每条补上：

- `status`：`Memory.confirmedAt` 非空为已确认，否则待确认（新加一列，见 §6）。战略档案带出的几条（id 以 `sp-` 开头）算已确认。
- `source`：`Memory.source = conversation` → `chat`（`agentKey`/`agentName` 取 `Memory.agentKey`，时间取 `createdAt`）；`document` → `document`（记事没存是哪份资料，`documentName` 为 null，显示「从资料提取」）；`deliverable_feedback` → `chat`；战略档案 → `synced`。

军师记事的写操作走新接口（不改 `/api/memories` 的行为）：确认、修改（改完即已确认）、删除。`sp-` 开头的几条改的是战略档案对应字段（`mainContradiction` / `positioning` / `track` / `stage`），删除是把该字段置空。

## 4. 建档

### 4.1 四道题和选项

题目和选项全部照 `Onboard.dc.html` 脚本里的 `FORMS`、`INDS`、`SRC`、`FIX`、`TIMES`。**画板脚本里六种经营形态的选项都有，不只美甲店和汽配厂两套**，所以这里没有需要另外补的选项（见 §8 第 1 条请你确认）。

| 题 key | 问题 | 写进哪一项 | 选项 |
|---|---|---|---|
| `biz_type` | 你做的是哪种生意 | `business_forms`（多选）+ `industry`（单选）。两个都有才算答了 | 经营形态 6 项、行业 14 项（下表） |
| `acquisition` | 客户主要从哪来 | `acquisition_channels`（多选） | 按已选经营形态合并，见下表 |
| `top_problem` | 最想先解决什么 | `top_problem`（单选） | 按已选经营形态合并，末尾再加「不知道拍什么」 |
| `weekly_time` | 每周能抽出多少时间拍素材 | `weekly_time`（单选） | 「1 次，20 分钟」「2 到 3 次」「每天都行」 |
| `channels` | 你主要在哪些平台发（2026-12-10 统筹加，画板没有这一题） | `publish_channels`（多选） | 「抖音」「视频号」「小红书」「快手」。运营计划的发布平台按它排，没答按抖音 |

经营形态 key：`local_store` 本地门店、`factory` 工厂与制造、`wholesale` 批发贸易、`ecommerce` 电商、`pro_service` 专业服务、`personal_ip` 个人 IP。

行业 key（行业包 key，叫法用画板短名；行业包里加一个 `shortLabel` 字段存短名）：`saas` SaaS / 软件、`ecommerce` 电商、`catering` 餐饮、`beauty` 美业、`health` 大健康、`education` 教育、`healthcare` 医疗、`manufacturing` 制造、`proservices` 专业服务、`local_services` 本地服务、`culture_tourism` 文旅、`realestate_home` 房产家居、`retail` 零售、`generic` 其他。`Profile.industry` 里存行业包现有的 `label`（如「美业 / 医美」），和小程序问卷存的一样；选「其他」存「其他」。

| 经营形态 | 客户主要从哪来 | 最想先解决什么 |
|---|---|---|
| 本地门店 | 老客介绍、大众点评、路过进店、抖音 | 新客太少、老客不回头、团购卖不动 |
| 工厂与制造 | 老客户返单、展会、1688 等平台、业务员、抖音 | 询盘太少、询盘多成单少、只靠老客户 |
| 批发贸易 | 同工厂与制造 | 同工厂与制造 |
| 电商 | 平台搜索、直播、达人带货、老客复购、抖音 | 进店人少、下单的少、复购低 |
| 专业服务 | 老客户介绍、搜索、行业活动、抖音 | 咨询太少、面谈多签约少、只靠熟人介绍 |
| 个人 IP | 抖音、视频号、朋友圈、社群 | 涨粉慢、不知道怎么变现 |

合并规则（照画板）：按经营形态的选择顺序依次取选项，同名的只留第一次出现的。没选经营形态时这两题没有选项。选项表随 `GET onboarding` 整份下发（`catalog`），前端切换经营形态时自己合并，不用每点一下请求一次。选项文字只放在服务端一个目录文件里。

答案不在当前选项里也照收（比如改了经营形态之后旧答案不在新选项里、或用户自己打的字），不报错；是否在界面上划掉旧答案由前端决定。

### 4.2 跳过、补答、状态

- **每题可跳过**：`PUT onboarding` 带 `skip: ["acquisition"]`。跳过不算错误，不写任何资料项。
- **全部跳过**：`POST onboarding/skip`。整份建档状态变成 `skipped`，已答的保留。
- **补答**：之后任何时候再答（建档接口或资料页 `PUT items/:key` 都行），这一题自动变成已答，跳过标记清掉。
- **题的状态**由资料推出来，不单存答案：`answered` = 对应资料项有已确认值（`biz_type` 要经营形态和行业都有）；`skipped` = 没答且有跳过标记；其余 `unanswered`。
- **能不能出诊断** `canDiagnose` = `biz_type` 已答（经营形态和行业都有已确认值）。不看建档状态，所以跳过之后在资料页补上也算。画板：跳过第 1 题时写「跳过这题，暂时没有诊断结果」，按钮换成「查看方案」。
- **建档状态** `status`：`not_started` → `in_progress`（第一次 `PUT onboarding`）→ `completed`（`PUT onboarding` 带 `done: true`，或老用户确认资料）；`POST onboarding/skip` → `skipped`。`skipped` 之后再 `PUT onboarding` 回到 `in_progress`。
- 答案确认后直接写进 §2 的资料项（`confirmed`、`manual_edit`，来源 `via=onboarding`），不另存一份答案。

### 4.3 老用户

- **谁算老用户**：建档状态是 `not_started`，且下面 7 项里至少有一项有值（含 2.3 的旧数据）：企业名称、经营形态、行业、所在地和服务范围、现在的阶段、最想先解决的问题、每周能投入的时间（画板 `KNOWN` 的 7 项，顺序照它）。这时 `mode = returning`，否则 `new`。只聊过天、什么资料都没有的用户按新用户处理，避免说「你在军师小程序里填过企业资料」却拿不出来。
- `GET onboarding` 在 `known` 里给这 7 项（`BizProfileItem`，没值的给 `null` 值），前端逐项「修改」。
- `POST onboarding/confirm-known`：带上改过的项，服务端把改过的写成已确认，把显示着的待确认和旧数据原样确认（写进主存储），建档状态变成 `completed`。
- 小程序老用户几乎都没有「经营形态」（这是新概念），也没有「所在地」「每周时间」。见 §8 第 8 条。

### 4.4 建档状态存哪里

新加一列 `UserJourney.bizOnboardingJson Json?`（见 §6），只存这些：

```json
{
  "status": "in_progress",
  "skipped": ["acquisition"],
  "answerFactIds": ["fact_id", "..."],
  "startedAt": "…", "completedAt": null, "skippedAt": null,
  "marketTipDismissedAt": null
}
```

`answerFactIds` 只用来把来源标成「你填的 · 诊断时」。`marketTipDismissedAt`：方案市场顶部「补充企业资料后，这里会推荐最适合你的方案」那条提示，画板写「关掉就不再出现」，要跨设备记住。

### 4.5 用几句话说明 / 上传一份介绍

- 识别结果只是**建议**，返回给前端，不写库，不改建档状态。用户点「确认」后，前端照常调 `PUT onboarding` 把答案写进去（可以先改）。
- 识别只填画板上那几格：经营形态、行业、客户从哪来、最想先解决的问题、每周能投入的时间；没识别出来的放进 `missing`，画板文字「介绍里没写每周能拍多久，可以在下面回答或跳过」由前端按 `missing` 拼。识别出的值要落在 §4.1 的选项里（行业给 key，经营形态给 key，其余给选项文字），选项外的值丢掉，不报错。
- 用现有模型网关的 `structuredMetered()`，显式 `allowAux: false`（用户在页面上等着看结果，按网关里的说明不落到辅助小模型）。提示词放 `server/prompts/business-profile-parse.md`（和 `strat.v6.md` 同一个目录、同一种加载方式），代码里只拼选项清单。
- 上传介绍：PDF、Word、PPT、Excel、文本走现有 `parseDocument()` 取文字；图片先过 `normalizeUploadedImage()`，再走现有的读图能力（`observeImageBatch`）取文字，再识别。文件只在内存里读，不进资料库（见 §8 第 11 条）。
- **不给假结果**：没配模型（网关里没有可用的 provider，包括测试环境的 mock）→ 503 `AI_UNAVAILABLE`；调用失败或超时 → 503 `AI_UNAVAILABLE`（沿用网关 `aiUnavailable()` 的文字）；调用成功但两轮都没通过校验 → 502 `BIZ_PROFILE_PARSE_INVALID`。都不回落到模板。
- 识别不到任何一项不算错误：200，`answers` 为空，`missing` 是全部五项（画板没有这个状态，见 §8 第 17 条）。
- 限次和计费：见 §8 第 14 条。

## 5. 类型（加进 `shared/contracts.d.ts`）

```ts
/* ────────────── 运营方案 · 企业资料与建档（第一段） ────────────── */

/** 经营形态（与声量AI 后端 OpsBusinessForm 同一组 key）。 */
export type BusinessFormKey = 'local_store' | 'factory' | 'wholesale' | 'ecommerce' | 'pro_service' | 'personal_ip';

export type BizProfileSectionKey = 'basic' | 'product' | 'boss' | 'goal';

export type BizProfileItemKey =
  | 'company_name' | 'industry' | 'business_forms' | 'location' | 'scale' | 'operating_years'
  | 'main_offer' | 'price_range' | 'selling_points' | 'customer_type' | 'acquisition_channels' | 'close_method' | 'sales_cycle'
  | 'presenter' | 'persona' | 'catchphrase' | 'on_camera_style' | 'reply_tone' | 'taboos'
  | 'current_stage' | 'top_problem' | 'goal' | 'budget' | 'weekly_time' | 'publish_channels';

export type BizProfileItemStatus = 'confirmed' | 'pending';

export type BizProfileSourceKind = 'user' | 'chat' | 'document' | 'synced' | 'brand_kit' | 'casefile';

export interface BizProfileSource {
  kind: BizProfileSourceKind;
  /** kind=user：替换了更早的值（画板「你改的」）。 */
  edited?: boolean;
  /** kind=user：建档时答的（画板「你填的 · 诊断时」）。 */
  via?: 'onboarding' | null;
  /** kind=chat */
  sessionId?: string | null;
  agentKey?: string | null;
  agentName?: string | null;
  /** kind=document */
  documentId?: string | null;
  documentName?: string | null;
  /** 记下 / 填写 / 同步的时间；取不到为 null。 */
  at: string | null;
}

export interface BizProfileItem {
  key: BizProfileItemKey;
  label: string;                 // 画板叫法，如「所在地和服务范围」
  section: BizProfileSectionKey;
  required: boolean;
  /** 显示文字；老用户确认列表里没值的项为 null。 */
  value: string | null;
  /** business_forms：经营形态 key；industry：[行业 key]；acquisition_channels：叫法数组。其余不给。 */
  values?: string[];
  status: BizProfileItemStatus;
  source: BizProfileSource;
  updatedAt: string | null;
  /** 当前显示的那条记录，确认 / 删除时原样带回，用来发现并发改动。 */
  ref: string;
  /** 显示的是待确认新值时，原来的已确认值。 */
  replaces?: { value: string; updatedAt: string | null } | null;
}

export interface BizProfileSection {
  key: BizProfileSectionKey;
  title: string;                 // 基本信息 / 产品与客户 / 老板与出镜 / 目标与约束
  items: BizProfileItem[];       // 只含有值的项，按 §2.1 顺序
  pendingCount: number;
}

export interface BizProfileMissingItem {
  key: BizProfileItemKey;
  label: string;
  section: BizProfileSectionKey;
  placeholder: string;           // 「例如：麦香烘焙」
}

export type BizLibraryFileState = 'new' | 'organizing' | 'pending' | 'done' | 'failed';

export interface BizLibraryFile {
  id: string;                    // KnowledgeItem.id
  fileName: string;
  ext: string;                   // 'PDF' | 'DOC' | 'XLS' | 'JPG' …，按文件名 / fileType 归一成大写
  category: string;              // bizCategories key；未整理为 'unknown'
  categoryLabel: string;
  state: BizLibraryFileState;
  /** 画板「提取 N 条」。口径待定（§8 第 9 条），定之前恒为 null。 */
  extractedCount: number | null;
  batchId: string | null;
  error?: string | null;         // state=failed
  createdAt: string;
}

export interface BizLibraryView {
  steps: { new: number; organizing: number; pending: number; done: number };
  categories: { key: string; label: string; count: number }[];  // 固定 8 类
  files: BizLibraryFile[];
  quota: { usedDocs: number; freeDocs: number; usedBytes: number; freeBytes: number };
  pendingCount: number;          // = steps.pending
}

export interface BizMemoEntry {
  id: string;                    // Memory.id；战略档案带出的为 sp-mc / sp-pos / sp-track / sp-stage
  text: string;
  status: BizProfileItemStatus;
  source: BizProfileSource;
}

export interface BizMemoGroup {
  category: MemoryCategoryKey;
  fill: MemoryFillLevel;         // 直接取 buildMemoryLibrary
  entries: BizMemoEntry[];
}

export interface BizMemoView {
  total: number;
  groups: BizMemoGroup[];        // 固定 6 组、固定顺序
  updatedAt: string | null;
  pendingCount: number;
}

export interface BusinessProfileView {
  companyName: string | null;    // 页头；没填为 null，前端显示「企业名称未填写」
  sections: BizProfileSection[]; // 固定 4 块
  missing: BizProfileMissingItem[];
  library: BizLibraryView;
  memo: BizMemoView;
  /** 六块的待确认数之和（页头「N 项待确认」）。 */
  pendingTotal: number;
  /** 能否生成诊断（经营形态和行业都有已确认值）。 */
  canDiagnose: boolean;
}

/* —— 写 —— */

export interface BizProfileItemWriteRequest {
  /** 多选项可以传数组（经营形态传 key，客户从哪来传叫法）；也可以传「、」连接的文字。 */
  value: string | string[];
  /** 缺省 'user'（直接算已确认）。'chat' = 记成待确认，必须带本人的 sessionId。 */
  origin?: 'user' | 'chat';
  sessionId?: string;
}
export interface BizProfileItemRefRequest { ref: string; }
export interface BizMemoEditRequest { text: string; }

/* —— 建档 —— */

export type BizOnboardingQuestionKey = 'biz_type' | 'acquisition' | 'top_problem' | 'weekly_time' | 'channels';
export type BizOnboardingQuestionState = 'unanswered' | 'answered' | 'skipped';
export type BizOnboardingStatus = 'not_started' | 'in_progress' | 'completed' | 'skipped';

export interface BizOnboardingAnswers {
  businessForms: BusinessFormKey[];
  industry: string | null;       // 行业 key
  acquisition: string[];         // 选项叫法
  topProblem: string | null;
  weeklyTime: string | null;
}

export interface BizOnboardingCatalog {
  businessForms: { key: BusinessFormKey; label: string }[];          // 6
  industries: { key: string; label: string }[];                      // 14，label 为画板短名
  acquisitionByForm: Record<BusinessFormKey, string[]>;
  topProblemByForm: Record<BusinessFormKey, string[]>;
  topProblemCommon: string[];                                        // ['不知道拍什么']，选了经营形态才追加
  weeklyTime: string[];                                              // 3
}

export interface BizOnboardingView {
  mode: 'new' | 'returning';
  status: BizOnboardingStatus;
  questions: { key: BizOnboardingQuestionKey; state: BizOnboardingQuestionState }[];
  answers: BizOnboardingAnswers; // 从资料里读出的当前值
  known: BizProfileItem[] | null;// mode=returning 时的 7 项
  canDiagnose: boolean;
  marketTipDismissed: boolean;
  catalog: BizOnboardingCatalog;
}

export interface BizOnboardingUpdateRequest {
  /** 只传要写的题；某个字段传 null / [] 表示清空这一题的答案。 */
  answers?: Partial<BizOnboardingAnswers>;
  skip?: BizOnboardingQuestionKey[];
  unskip?: BizOnboardingQuestionKey[];
  /** 用户点了「查看诊断结果」/「查看方案」。 */
  done?: boolean;
}

export interface BizOnboardingConfirmKnownRequest {
  /** 只放改过的项。 */
  edits?: Partial<Record<BizProfileItemKey, string | string[]>>;
}

export interface BizOnboardingParseTextRequest { text: string; }

export interface BizOnboardingSuggestion {
  answers: Partial<BizOnboardingAnswers>;
  /** 没识别出来的题里的项：'business_forms' | 'industry' | 'acquisition' | 'top_problem' | 'weekly_time'。 */
  missing: Array<'business_forms' | 'industry' | 'acquisition' | 'top_problem' | 'weekly_time'>;
  /** 上传时的文件名（画板「已读取《企业介绍.pdf》」）。 */
  fileName?: string | null;
}
```

`IndustryPack`（`server/src/data/industryPacks.ts`）加一个必填字段 `shortLabel: string`（画板短名），`industryOptionLabels()` 和小程序问卷不受影响。

## 6. 数据库改动

两列，都是可空的新增列，`prisma db push` 纯加法，旧代码不读它们：

| 表 | 列 | 用途 |
|---|---|---|
| `user_journey` | `bizOnboardingJson Json?` | 建档状态（§4.4）。`UserJourney` 已是一用户一行；第一次写用现有的 `createMany({ skipDuplicates: true })` 建行 |
| `memory` | `confirmedAt DateTime?` | 军师记事的确认（§3.2）。`Memory` 现在没有确认状态，画板每条都有「已确认 / 待确认」和确认按钮 |

不改枚举（`UserFactSourceType` 不加值，「诊断时」靠 §4.4 的 `answerFactIds` 推），不新建表。按 `docs/MIGRATION_SOP.md`：先在预发库 `db push` 并核对两列，再发代码。

## 7. 接口清单

前缀 `/api`。鉴权见 §1。「免套餐」= 加入无套餐放行名单。

### 7.1 企业资料

| 方法 | 路径 | 请求 | 响应 | 免套餐 |
|---|---|---|---|---|
| GET | `/business-profile` | — | `BusinessProfileView` | 读接口不受闸 |
| PUT | `/business-profile/items/:key` | `BizProfileItemWriteRequest` | `BusinessProfileView` | ✓ |
| POST | `/business-profile/items/:key/confirm` | `BizProfileItemRefRequest` | `BusinessProfileView` | ✓ |
| DELETE | `/business-profile/items/:key` | `?ref=` | `BusinessProfileView` | ✓ |
| POST | `/business-profile/memo/:id/confirm` | — | `BusinessProfileView` | ✓ |
| PUT | `/business-profile/memo/:id` | `BizMemoEditRequest` | `BusinessProfileView` | ✓ |
| DELETE | `/business-profile/memo/:id` | — | `BusinessProfileView` | ✓ |

错误码：

| 码 | HTTP | 什么时候 |
|---|---|---|
| `BIZ_PROFILE_UNKNOWN_KEY` | 400 | `:key` 不在 §2.1 表里 |
| `BIZ_PROFILE_EMPTY_VALUE` | 400 | 写入的值去掉空白后为空（删除请用 DELETE） |
| `BIZ_PROFILE_VALUE_TOO_LONG` | 400 | 超过 500 字（前端输入框限 500） |
| `BIZ_PROFILE_SESSION_INVALID` | 400 | `origin=chat` 但没带 `sessionId`，或会话不是本人的 |
| `BIZ_PROFILE_ITEM_NOT_FOUND` | 404 | 这一项现在没有可确认 / 可删除的记录 |
| `BIZ_PROFILE_ITEM_CHANGED` | 409 | `ref` 不是当前显示的那条（别处刚改过），前端重拉 |
| `BIZ_MEMO_NOT_FOUND` | 404 | 记事不存在或不是本人的 |
| 401 `UNAUTHORIZED` / 403 `PLAN_EXPIRED` | | 同全站 |

### 7.2 建档

| 方法 | 路径 | 请求 | 响应 | 免套餐 |
|---|---|---|---|---|
| GET | `/business-profile/onboarding` | — | `BizOnboardingView` | 读接口不受闸 |
| PUT | `/business-profile/onboarding` | `BizOnboardingUpdateRequest` | `BizOnboardingView` | ✓ |
| POST | `/business-profile/onboarding/skip` | — | `BizOnboardingView` | ✓ |
| POST | `/business-profile/onboarding/confirm-known` | `BizOnboardingConfirmKnownRequest` | `BizOnboardingView` | ✓ |
| POST | `/business-profile/onboarding/parse-text` | `BizOnboardingParseTextRequest` | `BizOnboardingSuggestion` | ✓ |
| POST | `/business-profile/onboarding/parse-file` | multipart，字段 `file`（可带 `originalName`） | `BizOnboardingSuggestion` | ✓ |
| POST | `/business-profile/onboarding/market-tip/dismiss` | — | `BizOnboardingView` | ✓ |

- `PUT onboarding` 是幂等的：同样的请求发两次结果一样。可以每答一题发一次，也可以最后一次发全部。
- `confirm-known` 在 `mode != returning` 时也能调（相当于确认当前显示的这几项）。

错误码：

| 码 | HTTP | 什么时候 |
|---|---|---|
| `BIZ_ONBOARDING_UNKNOWN_QUESTION` | 400 | `skip` / `unskip` 里有不认识的题 key |
| `BIZ_PROFILE_UNKNOWN_KEY` / `BIZ_PROFILE_VALUE_TOO_LONG` | 400 | `confirm-known` 的 `edits` 里 |
| `BIZ_PROFILE_PARSE_EMPTY` | 400 | `parse-text` 的文字为空 |
| `BIZ_PROFILE_PARSE_TEXT_TOO_LONG` | 400 | 超过 2000 字 |
| `FILE_TOO_LARGE` | 413 | 文件超过 20MB（与资料库上传同一上限） |
| `UNSUPPORTED_FILE_TYPE` | 400 | 不是文档也不是图片；图片解不开沿用 `IMAGE_DECODE_FAILED` |
| `BIZ_PROFILE_PARSE_NO_TEXT` | 400 | 文件里读不出文字（比如扫描件 PDF） |
| `RATE_LIMITED` | 429 | 超过每日识别次数（§8 第 14 条） |
| `AI_UNAVAILABLE` | 503 | 没配模型、模型失败或超时 |
| `BIZ_PROFILE_PARSE_INVALID` | 502 | 模型返回了，但两轮都不合格式 |

### 7.3 第二段诊断要读的项

第二段的诊断（1.3）从 `GET /business-profile` 同一套读取逻辑里取，只用**已确认**的项，待确认的不进诊断：

- 必须有：`business_forms`、`industry`（没有就不出诊断，`canDiagnose=false`）。
- 建档四题对应的：`acquisition_channels`、`top_problem`、`weekly_time`；跳过了哪几题（建档状态里的 `skipped`）一并给模型，画板写「跳过了 N 题，诊断按已答的内容生成」。
- 有就用：`company_name`、`location`、`scale`、`operating_years`、`current_stage`、`main_offer`、`price_range`、`customer_type`、`close_method`、`sales_cycle`、`presenter`、`on_camera_style`、`goal`、`budget`。
- 已生效的资料库文件照现有检索规则参与；军师记事照现有记忆规则注入。

`/quickscan` 这一段不改；它要的「年营收段」新流程里没有，第二段的诊断用新接口，不复用 `/quickscan`。

## 8. 设计稿与代码对不上的地方、缺的内容、要你定的

每条后面是我的建议。2026-12-09 统筹定：全部按建议。

1. **其余经营形态的选项其实画板里有。** `Onboard.dc.html` 脚本的 `SRC`、`FIX` 六种形态都写了（§4.1 表）。建议直接用。另外：工厂与制造和批发贸易两套完全一样；本地门店写「老客介绍」、专业服务写「老客户介绍」，同时选这两种会出现两个很像的选项。建议照画板不动，你觉得要统一就统一成「老客户介绍」。
2. **小程序的「最头疼的事」和新的「最想先解决什么」共用 `Profile.pain`，选项不同。** 小程序是「增长乏力 / 现金流 / 融资 / 组织 / 定位」，新的是「新客太少」等。意思一样，所以建议共用一列（两边改的是同一件事）；小程序老用户在新页面上会看到旧选项的值，可以照常修改。另一个选择是新开一项不碰 `pain`，但那样小程序和网页会各有一份「最想解决的问题」。
3. **`Profile.stage` 是年营收段，不是「现在的阶段」。** 建议按 §2.1：「现在的阶段」新存，营收段只作为老用户的旧数据带出成「年营收 100-500 万」，不改它。
4. **`BrandKit` 是整包的，放不下逐项的老板与出镜。** 建议按 §2.1 存 `UserFact`，`BrandKit` 只作为旧数据带出。对应关系是我定的：`name`→出镜的人、`tagline`→人设、`tone`→回复口吻、`taboos`+`doNots`→不能说的话；口头禅和出镜方式没有对应字段。另外请声量AI 读「老板与出镜」时读本接口（只用已确认的项），不再读 `/brand-kit`——这样「用户确认过才可被生态产品读取」这条落在每一项上。
5. **`Casefile.goalsJson` 要有案卷才有，而且是四级阶梯。** 建议「目标」新存一句话，案卷里的目标阶梯作为旧数据带出。计划页（4.1）继续读案卷的阶梯，两者不互相写。
6. **军师记事没有确认状态。** 画板每条记事有「已确认 / 待确认」和「确认」按钮，`Memory` 没有这个字段。建议加 `Memory.confirmedAt`（§6）。了解程度直接用现有的 `fill`，不按确认数重算——画板里「相处方式」两条都已确认显示「已确认」、「现状」两条都已确认却显示「比较了解」，看不出统一的算法，是示例数据。
7. **画板里的「诸葛 / 青衍 / 鸣璋 / 墨言」是参谋团的名字，军师现在没有这些角色。** 第一段「谁记下的」只能给军师现有的智能体名（如「军师」）。建议 `source.agentKey/agentName` 先给现有的，第五段参谋团上线后再换成参谋名。
8. **小程序老用户没有「经营形态」，画板的「这次不再问」做不到。** 经营形态是新概念，小程序老用户全都没有，而没有它就出不了诊断。建议：老用户的确认列表里，没值的项（几乎一定有经营形态、所在地、每周时间）在列表下面照新用户的方式出那几道题，每题照样能跳过；有值的照画板不再问。另一个选择是在确认列表里直接让用户点「修改」补，但那样经营形态要从文字里猜。
9. **资料库画板有两处现有数据给不出。** 「提取 N 条」没有对应数据（整理管道只记分类和一句摘要；确认后只用代码识别少数几种硬事实）。建议第一段给 `null`，界面显示「—」，等「从资料提取资料项」做了再按「这份文件提取出的资料项条数」填。另外文件解析失败画板没有状态，建议加「整理失败」一态，带原因，操作给「重新上传」。
10. **「选择分类」没有接口。** 待整理的文件，画板给的操作是「选择分类」，现有流程是点「整理」由 AI 分类。建议第一段先不出「选择分类」，待整理的文件给「整理」（调现有 `/knowledge/organize`）；你要照画板做手动选分类，我在 `/business-profile` 下面加一个改分类的接口，不改 `/knowledge/*`。
11. **建档时上传的介绍要不要存进资料库。** 任务说确认前不落库；画板「资料」页汽配厂的例子里又有《企业介绍.pdf》和「从《企业介绍.pdf》提取」的规模。建议第一段只在内存里读、不存；以后要存，改成「确认时一并存进资料库待整理」，到时候再加一个参数。
12. **在对话里随口说的生意要记成待确认。** `MarketSkip`（2.1b）和 `Kickoff`（3.1 跳过诊断）里，用户在对话里说了做什么生意，军师回「记下了，已放进企业资料，等你确认」。从对话里自动抽资料项是第五段参谋团对话的事；建议第一段先给 `PUT items/:key` 的 `origin: "chat"`（带会话 id，记成待确认），前端在这两个地方用户点了快捷选项或说了一句之后调它；那句回复怎么出由对话那边定。
13. **建档写接口要免套餐。** 免费诊断给没开通的人用，现有套餐闸会把新接口全拦成 403 `PLAN_REQUIRED`。建议 §7 标了的都放行（和 `PUT /api/profile` 同一类）。资料库上传（`/knowledge/upload`）仍要套餐，资料页是开通后才进的。过期用户照现有规则不能写，包括改资料。
14. **识别要不要扣额度、每天几次。** 这是真模型调用，未开通的人也能用。建议：不扣对话额度（和建档一样是获客入口），每人每天 10 次（几句话和上传合计），超了 429。你要扣，就照 `/quickscan` 的做法：低倍率预留、每天 1 次保底。
15. **「每周能投入的时间」存什么文字。** 选项是「2 到 3 次」，画板资料页和老用户列表写的是「拍 2 到 3 次，每次约 20 分钟」。建议存选项原文，资料页原样显示；要显示成画板那样的整句，需要你给三个选项各自的整句。
16. **不在「还缺」里的项，空着时画板上没有地方补。** 比如价格带、口头禅，没有值就不显示，也不在「还缺」里，只能等对话或资料里记下。建议照画板；写接口支持全部 24 项，以后加入口不用改后端。
17. **识别不出任何内容时画板没画。** 建议 200 返回空建议，前端写「没认出你的生意，可以直接回答下面的问题」之类，文字由前端定。
18. **待确认的新值和已确认的旧值同时存在时，画板只画了一行。** 建议按 §2.2 显示新值、标待确认，带上 `replaces`（旧值）；删掉新值回到旧值，确认新值替换旧值。是否在界面上显示「原来是…」由前端定。
19. **网页上跳过建档，小程序第一次打开照样会出它自己的问卷。** 小程序判断「入局过没有」看的是有没有档案行等（`services/onboarding.ts`），网页跳过不建档案行。建议不动，两个产品各自的首次流程互不影响；网页上答过行业或最想解决的问题之后会建档案行，小程序就不再弹问卷。
20. **`/facts` 会不会混进新资料。** 建议 `GET /api/facts` 过滤掉 `biz.` 开头的记录、`POST /api/facts/:id/confirm` 不处理它们（当作不存在，返回现有的 409），保证小程序看到的和以前一样；经营年限和预算两项本来就是现有 key，两边照常都能确认。
21. **对话里的客户事实块会多出资料项。** 用户在网页上确认过的资料项，会出现在所有对话（包括小程序）的【客户硬事实】里，按 §2.6 加叫法。这是「参谋每次都按这份资料来」的效果，但它改变了对话上下文，所以单独列出来请你确认。不想现在就影响对话的话，就先不注入 `biz.*`，留到第二段一起做。
22. **军师这边要不要开关。** ~~军师这边全是新增接口，小程序不调，建议不加开关~~。**2026-12-12 统筹改为挂开关**：`/api/business-profile/*` 全部先过运营方案开关 `ops-plan`，关着回 404 `OPS_PLAN_DISABLED`（和运营方案用户接口同一形状）。理由：这组接口唯一的调用方是声量AI 的运营方案页面（它们都在声量AI 的界面开关后面）；不挂开关的话，任何登录用户（含无套餐）都能调 parse-text / parse-file / diagnosis，花主模型的钱，还会改写小程序读的档案。无套餐放行名单保留，开关开了以后无套餐用户照旧能建档。parse 接口的单独限流还没做（13-todo）。注入那一处另有开关 `biz-profile-context`（缺省关），不变。守卫 `server/test/featureFlagDefaults.test.ts`。

## 9. 验证办法（第二步用）

- 测试（落库规则、跳过与补答、确认和删除、老用户、并发 409、权限隔离：A 用户读写不到 B 的资料 / 记事 / 会话来源、无套餐放行与过期拦截）用独立测试库 `junshi_test_ops_plan`，在 Mini 上跑。
- 识别接口的测试只测规则（没配模型 503、格式不对 502、选项外的值被丢掉、限次），不测提示词效果。
- 小程序回归：改动前后用同一个测试库、同一组用户，录下 `GET /api/survey`、`GET /api/profile`、`PUT /api/profile`、`POST /api/quickscan`（mock 模型）、`GET /api/facts`、`GET /api/me/memory-library`、`GET /api/knowledge/pipeline` 的响应，逐字节比较（去掉时间戳和 id）。
- 「用几句话说明」至少用真模型调一次，贴输入和识别结果。

## 10. 资料专区（2026-12-31）

给声量AI「军师 → 资料」用。前面各节的接口和字段不变，这里都是新增。实现：`services/bizLibrary.ts`（写）、`services/bizLibraryView.ts`（列表）、`services/businessProfile.ts`（汇总）、`services/sensitive.ts`、`services/transcribe.ts`；测试 `test/bizLibrary.test.ts`。

### 10.1 三条规则

1. 用户自己填的直接生效；AI 从文件里整理出来的，用户核对后才生效。核对前其他对话、检索、诊断、参谋、制作团都读不到；只有带着这份文件提问的那段对话能引用它的正文。
2. 整理出来的和现在已确认的不一样，由用户选更新或保留，系统不替用户决定。
3. 每一条都能说清来源：自己填的、哪段对话、哪份文件。

### 10.2 汇总接口多出来的字段

`GET /business-profile`：

| 字段 | 内容 |
|---|---|
| `layout` | 个人资料、企业资料两页的分组，每组列全部项（含没填的）和这一页上的叫法。经营形态含「本地门店」时企业信息叫「门店信息」 |
| `extras` | 目录外、已确认的资料（如「新品」），归在某个分组下 |
| `pendings` | 全部待核对的：`file` 整份文件、`finding` 已生效文件里还没确认的一条、`item` 资料项的新说法、`memo` 记事。条数 = `pendingTotal` |
| `summary` | 「诸葛对你的了解」：只用已确认的内容按固定句式拼，不调模型，不会写出资料里没有的话。`basis` 是用到的项 |
| `gaps` | 不是必填、但制作时直接用得到的项和用处 |
| `memo.topics` | 记事按「关于你 / 关于企业 / 打算 / 沟通习惯」四组给；原来的六组还在 |
| `library.accept` | 现在收哪些格式、单个多大、收不收录音 |

资料项加了 7 个：`business_hours`、`best_margin`、`call_name`、`role_title`、`experience`、`expertise`、`avoid_shots`，都不是必填。

### 10.3 一份文件的状态

| `state` | 什么时候 | 能做什么 |
|---|---|---|
| `organizing` | 正在读文字或整理 | 查看 |
| `pending` | 整理好了，等核对 | 核对、暂不使用、删除 |
| `done` | 核对过，已生效 | 查看、删除。没确认的条目仍列在 `pendings` |
| `unused` | 核对时选了「暂不使用」 | 再核对、删除 |
| `new` | 本月份数用完，只保存（`errorCode=QUOTA`） | 整理（下月起，或腾出份数后） |
| `failed` | 读不出文字或整理没做成，`errorCode` 说明原因 | 重试、删除 |

- 进程断在半路的，定时任务 `biz-library-organize` 10 分钟后接着做，自动最多 3 次；用户重试一共最多 8 次。
- 份数按「第一次整理的月份」算，重试不多算；只保存的和没读出文字的（文件损坏、没有文字）不算份数，占空间。
- 整理用主模型，每条必须能在正文里找到原话，找不到的丢掉；和现在已确认的内容相同的不列。

### 10.4 证件号、银行卡号

校验位对得上的身份证号、银行卡号，在存正文之前就换成「［号码已隐去］」，不进资料、不给模型整理结果、不进检索。文件标 `sensitive`，用户要先选「只保存其他内容」（`text-only`，删掉原文件）或删除文件，才能核对。对话里说的同样不记。

### 10.5 接口

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| GET | `/business-profile/library/files` | `?q=&category=&state=&after=` 搜文件名和内容，一页 50 份 | `BizLibraryFilesView` |
| POST | `/business-profile/library/files` | multipart；`?origin=page\|mini\|asset` | `BizLibraryUploadResult`（有同名文件时带 `sameName`） |
| POST | `/business-profile/library/text` | `BizLibraryTextRequest`，最多 2 万字 | `BizLibraryUploadResult` |
| GET | `/business-profile/library/files/:id` | — | `BizLibraryFileView`：正文、条目、原话位置、和现在的不同 |
| POST | `…/files/:id/confirm` | `BizLibraryConfirmRequest`；没列出的留着待确认 | `BizLibraryFileView` |
| POST | `…/files/:id/hold`、`…/organize`、`…/text-only` | — | `BizLibraryFileView` |
| POST | `…/files/:id/replace` | `{ old }` 同名旧文件的 id | `BizLibraryFileView` |
| DELETE | `…/files/:id` | `?facts=keep\|remove`，默认 `keep` | `BusinessProfileView` |
| POST / PUT / DELETE | `/business-profile/findings/:id/confirm`、`/business-profile/findings/:id` | `{ value? }` | `BusinessProfileView` |

原文件下载用现有的 `GET /knowledge/:id/preview`。对话里上传走 `POST /knowledge/upload?origin=chat`，返回值和原来一样。

一起删除（`facts=remove`）删的是由这份文件填入、之后没被改过的内容；用户改过的算自己填的，留下。

| 码 | HTTP | 什么时候 |
|---|---|---|
| `BIZ_FILE_NOT_FOUND` | 404 | 文件不存在或不是本人的 |
| `BIZ_FILE_NOT_READY` | 409 | 还没整理完就核对，或不需要重新整理 |
| `BIZ_FILE_SENSITIVE` | 409 | 文件里有证件号或银行卡号，还没处理 |
| `BIZ_FILE_IN_USE` | 409 | 已经生效的不能改成暂不使用 |
| `BIZ_FILE_NOT_SAME_NAME` | 409 | 替换的不是同名文件 |
| `BIZ_FILE_RETRY_LIMIT` | 429 | 重试次数用完 |
| `KNOWLEDGE_QUOTA` | 402 | 空间或份数用完 |
| `UNSUPPORTED_FILE_TYPE` / `FILE_TOO_LARGE` / `EMPTY_FILE` / `UPLOAD_STORE_FAILED` | 400 / 413 / 400 / 503 | 上传没成 |

### 10.6 到期以后

买过运营方案的用户，方案或军师套餐到期后，`/business-profile/*` 的写接口仍然可用；没买过运营方案、套餐又过期的照旧 403 `PLAN_EXPIRED`。

### 10.7 对话里填资料

`record_profile` 只记用户在这次对话里亲口说的。原来没有内容的项直接填入，动作带 `profile.state=filled`，撤销就是 `DELETE /business-profile/items/:key?ref=`；和现在不一样的记成待确认（`pending`）；和现在一样的什么都不写。状态读的时候按资料现在的样子算，撤销后变 `undone`。
