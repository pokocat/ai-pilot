> 正式服务已迁至新 ECS + RDS + Tair + ALB。当前发布与恢复以 [CLUSTER_DEPLOYMENT.md](CLUSTER_DEPLOYMENT.md) 为准；本文旧单机步骤仅作历史与预发参考。

# 军师 · 部署架构与上线指南（DEPLOYMENT）

> 给"帮我部署到服务器"的 agent 看：照本文件即可把军师跑到一台 Linux 服务器上供测试/试用。
> 主路径（裸机 Node + Nginx + 系统 Postgres）已在本地按生产构建实测：`npm run build` 出 `dist/`、`node dist/index.js` 起服务正常。Docker 段为模板（本环境无 docker 守护进程，未实测）。
> 配套模板见 `deploy/`：`nginx.conf.example` · `junshi-api.service` · `Dockerfile.server` · `docker-compose.yml`。

---

## 1. 架构总览

```
                         ┌────────────────────────── 你的服务器 ──────────────────────────┐
   浏览器 / 微信小程序     │                                                                │
        │                │   Nginx (443, 反向代理 + 静态托管)                              │
        ▼                │     ├── /          → H5 静态 (app/dist-h5)       ── 静态        │
   https://域名 ─────────┼──►  ├── /admin/    → 运营后台静态 (admin/dist)   ── 静态        │
                         │     └── /api/      → 反代 http://127.0.0.1:4000  ── 动态        │
                         │                              │                                  │
                         │                     ┌────────▼─────────┐                        │
                         │                     │ 后端 API (Node)  │  Fastify + Prisma      │
                         │                     │ node dist/index.js│  :4000                 │
                         │                     └────────┬─────────┘                        │
                         │                              │ Prisma                           │
                         │                     ┌────────▼─────────┐                        │
                         │                     │   PostgreSQL 14+ │  业务数据(行级隔离)     │
                         │                     │  (可选 pgvector) │  凭证/端点/用途路由      │
                         │                     └──────────────────┘                        │
                         └────────────────────────────────┬───────────────────────────────┘
                                                          │ 出站(可选)
                                          大模型网关：Agnes / DeepSeek / Qwen / OpenAI / Claude
                                          （在运营后台「模型」页配置；未配 key 自动降级本地 mock）
```

- **三个可独立部署的组件**：后端 API（动态）、H5（静态）、运营后台（静态）。
- **一个数据库**：PostgreSQL（单库收敛，业务数据 + 向量 + 模型配置都在里面）。
- **外部依赖（可选）**：大模型网关，仅当在后台配了真实 key 才出站调用；否则零外部依赖（mock）。

## 2. 组件 · 构建 · 运行

| 组件 | 目录 | 构建命令 | 产物 | 运行 |
|---|---|---|---|---|
| 后端 API | `server/` | `npm ci && npx prisma generate && npm run build` | `dist/` | `node dist/index.js`（systemd/pm2 守护） |
| H5（移动端 Web） | `app/` | `TARO_APP_MODE=server TARO_APP_API=https://域名/api npm run build:h5` | `app/dist-h5/`（静态） | Nginx 托管 |
| 运营后台 | `admin/` | `npm ci && npm run build -- --base=/admin/` | `admin/dist/`（静态） | Nginx 托管 |
| 微信小程序 | `app/weapp-native` | `WEAPP_APP_MODE=server WEAPP_APP_API=https://域名/api npm run build:weapp` | `app/dist-native/`（原生 weapp 包） | 微信开发者工具上传（见 §8） |

> 小程序与 H5 是两套渲染实现、同一后端契约；上线小程序额外需要备案与合法域名（§8）。
> 测试期若需让新注册用户默认开通高级套餐，可在服务端 `.env` 设置 `TEST_DEFAULT_PLAN_NAME=决策版` 并重启；存量用户先运行 `npm run db:grant-test-plan -- --plan=决策版` 试算，确认后追加 `--apply`。脚本不会降级企业私有化或重复发放有效同档套餐。

## 3. 前置

- 服务器：Linux（Debian/Ubuntu 示例），Node **20+**，Nginx，PostgreSQL **14+**（pgvector 可选）。
- 一个域名 + 解析到服务器；HTTPS（Let's Encrypt/certbot）。AI 类应用对外通常还需 ICP 备案（§8）。

---

## 4. 部署步骤（裸机，主路径）

### A0. 时区（务必，例行 QA 2026-07-08 新发现）

`server/src/services/clock.ts` 的 `now()` 用 `new Date()`，`casefile.ts`（今日军令 / 每日复盘归档）、
`reviewLog.ts`（复盘连续天数、决定 尉官/校官/将军/元帅 段位晋升）、`progress.ts`（里程碑解锁日期）、
`scheduler.ts`（21:30 前后夜间复盘提醒推送）等所有「今天」「几点」判断都基于 **宿主机本地时区**
的 `Date` getter（`getHours()`/`getFullYear()`/...）。裸机默认时区未必是 Asia/Shanghai（云厂商镜像
常见 UTC），务必先确认：

```bash
timedatectl                                   # 看 Time zone 是否已是 Asia/Shanghai
sudo timedatectl set-timezone Asia/Shanghai   # 不是则设置（无需重启，Node 进程读实时 tzset）
date                                          # 复核输出的时区缩写
```

不设置的后果：夜间复盘提醒会在 UTC 21:30（= 次日凌晨 05:30 北京时间）而非晚间推送；
00:00–07:59 北京时间活跃的用户，其「今日」军令 / 复盘归档会被错误地记到前一个自然日，
可能影响连续打卡天数与段位晋升判定。Docker 部署已在 `deploy/Dockerfile.server` 里固定
`TZ=Asia/Shanghai`，systemd 单元也已加 `Environment=TZ=Asia/Shanghai`，但**裸机直接
`node dist/index.js` 跑（不经 systemd）时这两处都不生效，只能靠宿主机时区本身正确**。

### A. PostgreSQL
```bash
sudo apt update && sudo apt install -y postgresql
sudo -u postgres psql <<'SQL'
CREATE USER junshi WITH PASSWORD '强密码';
CREATE DATABASE junshi OWNER junshi;
SQL
# DATABASE_URL = postgresql://junshi:强密码@127.0.0.1:5432/junshi?schema=public
```
（可选 pgvector，见 §6。）

### B. 后端 API
```bash
sudo useradd -m -r junshi || true
sudo mkdir -p /opt/junshi && sudo chown junshi /opt/junshi
# 取代码（git clone 或上传），使 /opt/junshi/{server,shared,app,admin,...} 就位
cd /opt/junshi/server
cp .env.example .env        # ★ 编辑 .env：填 DATABASE_URL、PORT=4000，密钥建议留空（用后台配模型）
npm ci
npx prisma generate
npm run db:push             # 建表（无 migrations 目录，用 db push）
npm run db:seed             # 灌智能体/套餐/献策/问卷/演示账号(13800000000)。生产首次后勿重复（会清业务数据）
npm run build               # → dist/
# 守护进程（二选一）：
sudo cp /opt/junshi/deploy/junshi-api.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now junshi-api
journalctl -u junshi-api -f # 看日志，确认「军师 API ready」
# 或 pm2： pm2 start dist/index.js --name junshi-api && pm2 save && pm2 startup
```
自检：`curl http://127.0.0.1:4000/api/health` → `{"ok":true}`。

#### 大模型接入配置重设计发布（2026-08-08）

**schema 变更已对着生产库本体预检（2026-08-08，只读），`db push` 不需要 `ACCEPT_DATA_LOSS`。**
在生产机上用 `prisma migrate diff --from-schema-datasource`（读的是**线上真实 schema**，不是本地 dev 库）
生成过实际 SQL，全量是：`ai_model` 加 6 列、`ai_setting` 加 2 列并改 4 个列默认值、新建 4 张表 + 4 个索引。
**没有 DROP、没有对既有列 `SET NOT NULL`**；两个唯一索引都建在全新空表上，不同于 2026-08 微信
`transactionId` 那次（给存量数据加约束、必须先查重复值）。所以这次**不要**去开 `ACCEPT_DATA_LOSS` —— 
真要被 data-loss 门拦住，说明实际 schema 与预期不符，应当停下来查，而不是加开关绕过。

> **预发出现过 data-loss 警告，那是预发自己的情况，别据此推断生产。**
> 预发部署时报了 `You are about to drop the column embedding_vec on knowledge_chunk`——
> 那是 pgvector 建的列（`prisma/pgvector.sql`，**不归 Prisma 管**），所以任何 `db push` 都想删它，
> 预发脚本因此硬编码了 `--accept-data-loss`。已只读核对：**生产库没有 `embedding_vec` 列**
> （pgvector 未在生产启用），故这条不适用于生产。**若将来生产启用 pgvector，这个门会成为
> 每次部署的常驻障碍，届时要先解决它，而不是顺手打开 ACCEPT_DATA_LOSS。**

复核用（发布前在生产机上再跑一遍，只读不写；`--from-schema-datasource` 读的是线上真实 schema）：

```bash
cd /opt/junshi/server && ./node_modules/.bin/prisma migrate diff --from-schema-datasource prisma/schema.prisma --to-schema-datamodel <新版 schema 路径> --script
```

新版本的读路径默认先走归一化表；四张表为空或 chat 路由不可用时会回落旧表，故迁移窗口内不会直接停摆。
但**后台从这个版本起只写新表**，旧表不会再同步，所以首次发布必须按 §E2 在开放后台写操作前完成迁移和就绪检查。
`AI_CONFIG_V2=false` 只会读一份不再更新的旧表历史快照，适合短时救急，不是长期回滚方案。
定时探活默认开启且会真实计费，要停设 `AI_PROBE_SCHEDULED=false`（见 §E3）。

#### 持久对话生成首次发布（2026-08-05）

本次数据库变更是加法：新增 `generation_job / generation_attempt / generation_effect`，并给
`session.activeGenerationId`、`message.generationUserJob/generationResultJob` 增加可空关系与索引。
生产仍须先备份并人工复核 `prisma db push` 预览，不得因为“理论上是加法”就常驻打开
`ACCEPT_DATA_LOSS`。发布顺序固定为：

1. 备份 PostgreSQL，执行 `bash scripts/deploy-prod.sh` 发布服务端与 schema；先不上传新小程序。
2. 核对 `/opt/junshi/.deploy-version`、`junshi-api`、`/api/health` 与 `/api/metrics`；确认 worker 已启动，
   `junshi_chat_generation_total`、分段时长、恢复与估算序列都可被 Prometheus 抓取。
3. 用内部真实账号发起一轮至少 60 秒的对话：切后台/关闭页面后等待，再进入原会话。列表应显示阶段，
   进入后继续看到同一 `generationId` 的权威快照；不得新增第二条 user message。另测一次显式“停止生成”。
4. 查库确认一轮只有一个 job、一条 user message、最多一条结果消息，`settlementStatus` 已终态，
   `quotaCharged` 与 attempts 累计一致；pending/running effect 能继续被 worker 消费。
5. 服务端验证通过后，才用正式 `release:weapp` 上传带稳定 `clientRequestId` 的小程序版本；旧客户端未带该字段，
   仍走兼容 inline 路径。每日战报旧 POST 返回 410、历史 daily HTML/PDF 返回 404 是本次预期收口，不得回滚成公开链接。

抽查 SQL（只读）：

```sql
SELECT status, "settlementStatus", COUNT(*)
FROM generation_job
GROUP BY status, "settlementStatus"
ORDER BY status, "settlementStatus";

SELECT status, COUNT(*)
FROM generation_effect
GROUP BY status
ORDER BY status;
```

回滚只回滚应用版本，不删新表、不清 generation/message/usage 事实。若只回滚小程序，新流量自然回到旧 inline
入口；若回滚服务端，先确认没有 active job，保留新增表与可空字段，避免向后迁移造成数据损失。上线后按
`docs/CHAT_STREAMING_RELIABILITY_PLAN.md` §12.4 连续观察 24 小时，达标前不得标记生产验收完成。

#### 连续会话、事实确认与 9 图批处理首次发布（2026-08-10）

本次 schema 仍是加法：新增 `user_fact`、`session_handoff` 与两组 enum；`session` 增加血缘字段；
`generation_job/attempt` 增加复杂交付、分类和图片检查点字段；`memory` 增加 `reinforcedAt`；
`knowledge_item` 增加受控推理副本的 key/type/size。存量 Session 血缘与存量图片推理副本均按首次使用懒补，
不做停机全表回填。服务端新增 `sharp` 原生依赖，生产必须从新版 lockfile 执行 `npm ci`，不能只复制旧
`node_modules`；构建机/运行机平台不同时应在目标 Linux 主机重新安装依赖。

发布顺序：

1. 备份数据库，先用 `prisma migrate diff --from-schema-datasource ... --script` 对线上真 schema 复核；出现 DROP、缩窄类型或存量非空唯一约束时停止，禁止直接加 `--accept-data-loss`。
2. 发布服务端并执行 `npm ci && npx prisma generate && npm run db:push && npm run build`；先不上传小程序。
3. 运行 `npm run db:prewarm-session-digests` 只读统计长主线。确认目标量和模型余量后，才运行 `npm run db:prewarm-session-digests -- --apply --limit=200 --min-messages=17`；非 `caught_up` 会以退出码 2 明确失败。
4. 内部账号验收：跨 24h 续接同 `sessionId`、尾页 100 条可向上翻、事实确认不新增聊天消息、否定报告不进成果路径、复杂方案只在点击后生成下一阶段、9 图显示 `4+4+1` 阅图进度且失败图号可见。
5. 核对 `/api/metrics` 的摘要 pending/capped/compaction 指标和告警，再上传原生小程序。`FeatureFlag.id='conversation-continuity'` 默认不存在即视为开启；需要逃生时写一条 `enabled=false`，此后跨 24h 改建新 Session，但仍有 handoff，不回退零上下文。

回滚应用版本时保留新增表、enum、可空列与图片推理副本；不要向后删 schema。只关闭连续主线开关不会影响
在途任务，也不会拆分现有 Session，只影响下一次跨 24h 的冷进和首条新消息。

#### 方案/支付账本首次发布前置（2026-08-02）

本次 schema 会为微信 `transactionId` 与 `(userId, clientRequestId)` 增加唯一约束。不要直接把 `db push` 当成数据清洗；先只读检查历史重复值（正常应为 0 行）：

```sql
SELECT "transactionId", COUNT(*)
FROM "payment_order"
WHERE "transactionId" IS NOT NULL
GROUP BY "transactionId"
HAVING COUNT(*) > 1;

```

如有重复，先根据订单、微信交易号和权益实际发放结果人工核对，不得盲删。`clientRequestId` 是本次新增的可空字段，历史行均为 null，不会与 `(userId, clientRequestId)` 唯一约束冲突。唯一约束落库后，回填存量套餐的商业稳定字段：

固定生产部署脚本为这类已经人工复核的新唯一约束保留了显式开关：`ACCEPT_DATA_LOSS=1 bash scripts/deploy-prod.sh`。只能在上述查重为空、当次 schema diff 已人工确认无删列/缩窄类型后使用；不要把该开关设为常驻默认值。

```bash
cd /opt/junshi/server
npm run db:backfill-plan-commercial
# 复核 family / tier / usage 和每月权益输出后再执行
npm run db:backfill-plan-commercial -- --apply
```

最后在运营后台复核同 family 月付/年付的月度权益相同，`standard/5x/20x` 的真实倍率校验通过。回填脚本不修改价格，定价仍只归运营后台管理。

### C. 前端 H5 + 运营后台（静态）
```bash
# H5（指向你的公网 API）
cd /opt/junshi/app && npm ci
TARO_APP_MODE=server TARO_APP_API=https://你的域名/api npm run build:h5
sudo mkdir -p /var/www/junshi/h5 && sudo cp -r dist-h5/* /var/www/junshi/h5/

# 运营后台（子路径 /admin/ 需带 base 构建；后台用相对 /api，同源即可）
cd /opt/junshi/admin && npm ci && npm run build -- --base=/admin/
sudo mkdir -p /var/www/junshi/admin && sudo cp -r dist/* /var/www/junshi/admin/
```

### D. Nginx 反向代理 + HTTPS
```bash
sudo cp /opt/junshi/deploy/nginx.conf.example /etc/nginx/sites-available/junshi.conf
# 编辑：server_name=你的域名；root=/var/www/junshi/h5；/admin/ alias=/var/www/junshi/admin/
sudo ln -s /etc/nginx/sites-available/junshi.conf /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d 你的域名        # 自动签证书 + 跳转 443
```

上传体积必须同时对齐端上、Fastify 与 Nginx，不能只改应用层：普通 `/api/` 继续保持 10MB；
`/api/knowledge/upload`、`/api/business-profile/library/files`（「资料」页上传）、`/api/business-profile/onboarding/parse-file`
（建档传介绍）共用一条 `client_max_body_size 25m`，承接业务 20MB 文件及 multipart 开销；
`/api/chat/image-upload` 单独设 `45m`，承接 40MB 以内的对话图片（超过 10MB 的由军师压缩）；
`/api/video/(avatar/(consent|clone)|assets)` 单独设 `120m`，承接业务 100MB 形象视频。三类路由都要将
Nginx 前置 413 转为 JSON 业务码（`KNOWLEDGE_FILE_TOO_LARGE` / `IMAGE_TOO_LARGE` / `CLIP_CAPTURE_TOO_LARGE`），否则请求还没进入
Fastify，客户端只能拿到 HTML 错误页并退化成「上传未完成」。完整配置见 `deploy/nginx.conf.example`；修改线上后必须
先 `nginx -t`，再 `systemctl reload nginx`，不得为此重启 API。

### PC 独立域名 `copilot.aibuzz.cn`

PC 默认仍按 `/pc/` 构建；独立域名必须使用根基址、同源 API，并明确把窄屏送回移动站：

```bash
cd app
PC_BASE=/ \
VITE_PC_MOBILE_ORIGIN=https://wxapi.aibuzz.cn \
TARO_APP_MODE=server \
TARO_APP_API=https://copilot.aibuzz.cn/api \
npm run build:pc
```

产物发布到 `/var/www/junshi/copilot`，站点配置使用 `deploy/nginx.copilot.conf.example`。先让
`/.well-known/acme-challenge/` 经 80 端口可达，再用 certbot webroot 申请证书；启用 443 后必须验证
站点根、静态资源、`/api/health`、字体以及未登录硬登录门。该目录与 `/var/www/junshi/pc` 分离，避免
根基址产物覆盖仍挂在 `/pc/` 的默认产物。
要点（已在模板里）：`/api/` 反代 :4000；SSE 流式需 `proxy_buffering off`；`proxy_read_timeout 180s` 给 LLM 产出留时间。

如果线上保留裸 IP 的 HTTP server 块（例如固定 ECS 的 `http://8.136.36.175`），裸 IP 只用于 `/api/` 健康检查和兼容回调，不暴露运营后台：`/admin` 与 `/admin/` 必须直接返回 404。运营后台统一从域名 HTTPS 入口访问：`https://wxapi.aibuzz.cn/admin/`。

### E. 配置大模型（可随时切换）
打开 `https://你的域名/admin/` → **「模型」页** → 选内置接入商预设（**七牛分两条：Anthropic 协议 / OpenAI 兼容——同一家两个协议是两个不同的 baseUrl，选错就是上线后 404/400**）→ 填 API Key → **测试连接** → 保存即生效。**未配 key 时全站自动用本地 mock**（零成本可演示）。

保存时后台会跑互斥校验：`error` 直接拒绝（这份配置发出去必然失败），`warn` 可存但常驻黄标（能跑，但结果不是你以为的那样，例如 DeepSeek 的 Anthropic 端点会忽略思考预算）。端点行的「检测」按钮跑连通性 / Thinking 写法 / 模型范围三项，结果会回填能力标记；「固化方言」把当前推断出的协议方言写死，之后请求组装不再靠推断。

### E1. 「模型」页走查清单（2026-08-07 二三期新增的界面，登录后两分钟过一遍）

> **预发没有部署后台界面。** `deploy-preprod.sh` 只加了 `/api_preprod/` 这一个 API 反代，
> 不构建也不部署 admin/H5 静态资源——所以 `https://wxapi.aibuzz.cn/api_preprod` 下面**没有界面可开**。
> 要对着预发走查，用本地后台连预发 API（仓库里本就有这个脚本）：
>
> ```bash
> cd admin && npm run dev:preprod   # 本地 :5174 → 代理到 https://wxapi.aibuzz.cn/api_preprod
> ```
>
> **预发首次进入要先初始化管理员账号**：`GET /api_preprod/admin/auth/status` 返回
> `{"initialized":false}`（生产是 `true`），即预发的 `admin_account` 表还是空的，
> 首次进入需用后端 `ADMIN_TOKEN` 验明身份后设置日常账号密码。这一步只做一次。


这些界面在管理员鉴权之后，自动化走不到；展示逻辑本身已提成 `admin/src/modelGateway.ts` 的纯函数并单测（26 例），
所以要看的不是「文案对不对」，而是**取值有没有接上**——列表页每一项都该显示出真实值而不是空白或 `undefined`：

| # | 位置 | 该看到什么 | 不对的话说明 |
|---|---|---|---|
| 1 | 页面结构 | 三层：**接入点**（上游参数）+ **路由**（六个用途同构配置）+ **凭证**（确认厂商/轮换 Key）。不应再有旧「快速切换 / 已添加模型 / 端点池」分区 | 还是旧分区＝构建产物没更新 |
| 2 | 接入点行 · 第一排 | `Anthropic 协议 · 模型名 · Thinking:… · 方言 …（已固化/推断中）` | 显示 `claude`/`openai` 这种裸 provider＝没走新文案 |
| 3 | 接入点行 · 第二排 | 单价与检测态：`单价 入¥…/出¥… · 上次检测…` 或 `单价待配（成本记 0）` / `从未检测` | 从没测过却显示「通过」＝取值接错 |
| 4 | 接入点行 · 池参数 | 「在分流池」的行**内联展开**权重/备份层/并发；**不应**在页面下方另起一个分区 | 参数还在下面＝同一端点的属性又被劈成两半 |
| 5 | 接入点行 · 按钮 | 未固化方言的行才有「固化方言」；点一次后消失、第一排变「已固化」 | 点完不变＝PATCH 没带 dialect |
| 6 | 「检测」按钮 | 跑完 toast 里未过项用中文名（「Thinking 写法」），不是 `thinking` | 出现英文枚举＝没走 probeName |
| 7 | 添加接入点 · 表单顶部 | **「接入商」+「协议」两个独立下拉**，协议始终可见；协议下再有「协议方言」（默认「跟随接入商自动判定」）。**不应**出现「内置接入商 / 通用兼容协议 / 完全自主定义」三选一 | 还是三选一＝假分类没换掉 |
| 8 | 表单 · 单价区 | **四个**输入框（输入 / 输出 / 缓存读 / 缓存写） | 只有三个＝priceCacheWrite 没接上 |
| 9 | 表单 · 保存 | 故意把 baseUrl 填成 `…/v1/chat/completions` → 保存被拒并说明原因 | 存进去了＝校验器没接上 |
| 10 | 路由 · 嵌入/重排 | 只允许对应厂商确实支持的 OpenAI 兼容端点；选 Anthropic 或七牛端点时保存被拒并说明原因 | 保存成功＝用途校验没接上 |
| 11 | 路由 · 用途预算 | 可分别保存超时 / 正文 token / 温度，清空后恢复系统默认 | 不显示或清空无效＝预算契约/写路径没接上 |
| 12 | 凭证 | 迁移或自定义凭证标「待确认」并可选厂商/自定义确认；确认前加入路由应被拒 | 只能换 Key 不能确认＝迁移闭环未完成 |

第 9、10 两条是**故意造错来验拦截**，验完记得改回去。

### E2. 归一化接入配置首次迁移（重设计三期 · 首次发布必做）

> 背景与设计见 `docs/[OPUS5]AI_CONFIG_REDESIGN_2026-08-07.md`。新版本后台只写归一化表，
> 因此首次发布不能长期跳过本步骤；短暂为空时虽会回落旧快照，但后台一旦改配置，两边就开始分叉。

```bash
cd /srv/junshi/server
npx prisma db push                 # 建四张新表（纯新增，旧表一字不动）
npm run ai:migrate                 # ① 预演：只打印要发生什么，不写库
npm run ai:migrate:apply           # ② 写入（幂等，可反复跑）
```

③ 启动新版本后打开后台「模型」页，或直接 `GET /api/admin/ai-v2-status`：
   - `ready` 必须为 `true`（chat 路由有可用端点）。**`false` 时切过去就是把 AI 关掉**，别切。
   - 有「待确认接入商」的凭证就先在凭证区确认；迁移本身会保留现有路由，但确认前不能做新的路由变更。

④ 无需再设置开关：`AI_CONFIG_V2` 默认就是 `true`。请求和探活确认运行时命中 `ai_endpoint` id。
   若切换当天必须短时逃生，可显式设 `AI_CONFIG_V2=false` 后重启；此时读的是发布前历史快照，期间后台新改动不会出现，排障后应尽快恢复 `true`。

⑤ 观察一个发布周期后再考虑删旧列。**能不能删跑一条命令**：

```bash
cd /srv/junshi/server && npm run ai:check-drop
```

   全绿也**不等于**现在就删——脚本会提示还需人工确认「已观察满一个周期」且「期间没回滚过开关」，这两条机器查不了。

> **切换已在预发按真实生产配置彩排过（2026-08-08）。** 预发从生产复制了真实 `ai_setting`/`ai_model`
> （5 个端点、3 家接入商），完整跑过 迁移 → 切 `AI_CONFIG_V2=true` → 回滚 一整圈：
>
> | 阶段 | 运行时解析 | `traceEndpointId` | `dialect` |
> |---|---|---|---|
> | 切换前 | claude · dj-claude-4.6-opus | `cmqnfcn9p00hv…`（`ai_model` 行） | null（推断） |
> | 切到 V2 | claude · dj-claude-4.6-opus | `cmsk3dj4c0008…`（`ai_endpoint` 行） | `anthropic_gateway`（已固化） |
> | 回滚后 | claude · dj-claude-4.6-opus | `cmqnfcn9p00hv…` | null |
>
> provider / model / 嵌入配置三个阶段逐项一致；`traceEndpointId` 换成端点表的 id，
> 证明读路径真的走了新表而不是「看起来切了」。迁移把 5 个端点 + 2 个嵌入/重排端点收敛到
> **3 条凭证**（三个 qnaigc 共用一条、硅基的对话与嵌入共用一条），「key 复制 N 份」在真实数据上确实被消掉。
> 一处需要运营确认：Agnes 那把 key 因不在厂商表里被标为 `vendor=custom · 待确认`（标黄放行，符合设计）。
>
> **预发记录（2026-08-08 彩排时）**：`AI_CONFIG_V2=false`、`AI_PROBE_SCHEDULED=false`
> ——预发带的是**生产真实 key**，定时探活会持续产生真实费用，非生产环境不该常开。
> 该 `false` 不再等同代码默认值；下次验证应先确认迁移状态，再恢复 `true` 并重启。

### E3. 定时探活（默认开启）

端点探活只对**启用用途路由当前实际承载流量的端点**周期性外呼：文本用途跑连通性 10 分钟 / Thinking 写法 1 小时 / 模型范围 24 小时；embedding 与 rerank 各用自己的真实协议每 10 分钟检测。模型范围依赖网关可选的 `GET /models`；明确返回 404/405/501 表示“不提供清单”并跳过，不能据此判端点不可用，鉴权/限流/5xx 仍失败。`single` 路由只探 primary（缺失时首个有效成员），`pool` 路由探全部启用成员；未入在线 route 的历史/备用端点不定时探，避免无效计费和假告警。探活是**真实计费请求**，用量按 `kind='probe'` 单独记账、成本看板可与用户流量分开看。要停：`AI_PROBE_SCHEDULED=false`。

定时结果按 `endpoint + purpose + kind` 导出最新状态；手动检测标为 `source=manual`，不参与线上告警。`JunshiAiEndpointProbeFailing` 连续 25 分钟失败才触发，并用 `keep_firing_for: 15m` 吸收单轮恢复/失败抖动；飞书卡片会直接写出端点、用途和检测项。它是**先行指标**——探活先红意味着在用户撞上之前就发现了。

### E4. 待向七牛确认的两个事实（影响生产配置与成本记账）

两条都已查到公开证据但**未获供应商确认**，故代码里只做了 info 级提示、没有擅自改生产值：

| 待确认 | 已查到的证据 | 确认后要做什么 |
|---|---|---|
| Anthropic 协议的权威 baseUrl | 生产在用的 `/bypass/anthropic` **在七牛公开文档里查不到**；官方 `qiniu/coding-helper` 写死 `ANTHROPIC_BASE_URL=https://api.qnaigc.com` | 统一到官方值，并观察提示词缓存命中率是否变化（2026-07 那条「缓存 88% 未命中」至今无别的解释） |
| 缓存写是否单独计价 | 模型广场**有「缓存输入」档**（缓存读分开计价），但**没有单独的缓存写档位** | 若按输入价结算，把每个七牛端点的「缓存写单价」显式填成与输入价相同——否则按默认的 ×1.25 推导会**系统性高估 25%** |

<details>
<summary>可直接发给七牛技术支持的问法（点开复制）</summary>

> 你好，我们在用贵司 AI 大模型推理服务调用 Claude 系模型（Anthropic 协议），有两个问题想确认：
>
> **1. Anthropic 协议的权威接入地址。**
> 我们目前用的是 `https://api.qnaigc.com/bypass/anthropic`，但这个路径在贵司公开文档里没有找到；
> 而贵司官方的 Claude Code 配置工具（github.com/qiniu/coding-helper）写的是
> `ANTHROPIC_BASE_URL=https://api.qnaigc.com`。
> 想确认：**这两个地址是否等价？** 如果不等价，区别是什么（是否走不同的中转/上游账号池）？我们应该用哪一个？
> 背景：我们观察到提示词缓存命中率长期偏低（近 30 天约 10%，而同一会话的相邻请求间隔多在 5 分钟内），
> 怀疑与请求被分发到不同上游账号有关——Anthropic 的提示词缓存是按账号隔离的。
> 如果贵司侧可以固定后端/账号，也想了解如何配置。
>
> **2. 提示词缓存的计费口径。**
> 我们在模型广场看到有「缓存输入」这一档单价，理解为**缓存读**（cache_read_input_tokens）单独计价。
> 想确认：**缓存写**（cache_creation_input_tokens）是按哪个价格结算？
> - 是按普通输入价（1×）？
> - 还是像 Anthropic 官方那样按 1.25×（5 分钟 TTL）/ 2×（1 小时 TTL）？
> 我们的成本核算目前按 1.25× 估算，如果贵司实际按输入价结算，我们会高估约 25%，希望按真实口径对齐。
>
> 另外如果有 Claude 系模型的完整价目表（含上述各档），也麻烦提供一份。谢谢！

拿到答复后：
- 问题 1 → 若不等价，统一到官方地址并观察缓存命中率变化；同时更新 `AI_PRESETS` 里 `qiniu-anthropic` 的 `baseUrl`。
- 问题 2 → 若按 1× 结算，把每个七牛端点的「缓存写单价」填成与输入价相同；
  若确认按 1.25×/2×，则填对应值。**两种情况都是在后台填，不用改代码**（`priceCacheWrite` 已是可填字段）。
</details>

完成后访问 `https://你的域名/` 用手机号 `13800000000` 登录即是演示账号（含演示项目/版本化报告/知识）。

---

## 5. 环境变量（`server/.env`，详见 `server/.env.example`）

| 变量 | 说明 | 生产建议 |
|---|---|---|
| `DATABASE_URL` | Postgres 连接串 | 必填，强密码 |
| `PORT` | 后端端口 | 4000（被 Nginx 反代） |
| `AI_PROVIDER` | 旧表/env 均不可用时的兜底 provider | `mock`（真实模型走后台凭证/端点/用途路由） |
| `WECHAT_MINI_APPID`/`WECHAT_MINI_SECRET` | 小程序 `wx.login` 后端换 openid | AppSecret 只放服务端环境变量，不入前端包 |
| `WECHAT_MESSAGE_TOKEN` | 微信后台消息推送 URL 验签 Token（URL：`https://域名/api/wechat/message`） | 高强度随机串；必须与微信后台填写值一致，只放服务端 |
| `WECHAT_SUBSCRIBE_REVIEW_TEMPLATE_ID`/`WECHAT_SUBSCRIBE_REPORT_TEMPLATE_ID`/`WECHAT_SUBSCRIBE_AVATAR_TEMPLATE_ID` | 小程序订阅消息模板：复盘提醒 / 报告生成 / 数字分身训练 | 模板字段需匹配 `.env.example` 注释；数字分身使用 32308「服务进度通知」，订阅消息一次授权只发送一次 |
| `SMS_PROVIDER`/`SMS_REQUIRE_CODE` | 短信验证码通道与登录校验开关 | 生产设 `aliyun` / `true` |
| `ALIYUN_SMS_ACCESS_KEY_ID`/`ALIYUN_SMS_ACCESS_KEY_SECRET`/`ALIYUN_SMS_SIGN_NAME` | 阿里云短信凭证与签名 | 只放服务端环境变量 |
| `ALIYUN_SMS_TEMPLATE_CODE` | 阿里云短信验证码模板 | 当前固定 `SMS_508120103`，模板变量名须为 `code` |
| `ANTHROPIC_API_KEY`/`OPENAI_API_KEY`/`OPENAI_BASE_URL`/`OPENAI_MODEL` | env 兜底模型 | 一般留空，改用后台配置 |
| `EMBEDDING_MODEL` | 嵌入模型 | 留空=本地确定性嵌入；配则走 `/embeddings` |
| `MODERATION_ENABLED` | 内容审核开关 | `true`（演示级关键词；生产换合规服务） |
| `PGVECTOR_ENABLED` | pgvector 近邻检索 | `false`（启用见 §6） |
| `WECHAT_PAY_MCHID` 等基础项 | 微信支付 v3 真实凭据（基础项全部配齐才 `payConfigured()=true`） | 见 `.env.example`「微信支付 v3」段 |
| `WECHAT_PAY_PLATFORM_CERT`/`WECHAT_PAY_PLATFORM_CERT_SERIAL` | 本地平台证书兜底，证书必须与序列号成对 | 优先使用 APIv3 自动下载/轮换；静态证书只作兜底 |
| `WECHAT_PAY_PUBLIC_KEY`/`WECHAT_PAY_PUBLIC_KEY_ID` | 微信支付公钥验签模式 | 使用 `PUB_KEY_ID_*` 时必须成对配置；无匹配证书/公钥时回调 fail-closed |
| `WECHAT_PAY_V2_KEY` | 委托代扣 APIv2 密钥（32 位） | 仅服务端保存；与 v3 的 APIv3 Key 不是同一个配置项 |
| `WECHAT_PAPAY_PAY_NOTIFY_URL`/`WECHAT_PAPAY_CONTRACT_NOTIFY_URL` | 自动续费扣款/签解约回调 | 分别填公网 HTTPS `/api/pay/wechat/v2/notify` 与 `/api/pay/wechat/contract/notify` |
| `PAY_MOCK_SUCCESS` | **测试期模拟支付成功**（无商户凭据时把真实支付管线跑通） | **默认不设**；仅测试期设 `true`，见下方警示 |

> 模型 key 优先存数据库（后台「模型」页，运行时可切换、不入仓库）；env 仅作兜底。
>
> **`PAY_MOCK_SUCCESS=true` 的含义与代价（务必读完再开）**：开启后 `POST /plans/:id/order` 与
> `POST /skus/:key/order` 在**没有微信支付商户凭据**的情况下也放行，照常建真实 `PaymentOrder`
> （条款快照 / 实付金额 / 归因 / 下单频控 / 关同类旧单一个不跳），只是不调微信 JSAPI 下单；
> 端上拿到 `mock: true` 就跳过 `wx.requestPayment`，改调 `POST /pay/mock/pay`（普通用户鉴权 +
> 校验订单归属，他人订单 404），由**真实的** `markPaidAndApply` 幂等发放权益、落 `ActivationEvent`
> 并发「支付到账」订阅消息。这样订单状态机 / 幂等 / 权益发放 / 到账通知在拿到凭据前就能被完整验证
> （对比一下：`/plans/:id/purchase` 的演示发放是**整条绕过**支付管线的，什么也验不到）。
> - ⚠️ **开启即等于任何登录用户都可以自助领取任意付费套餐 / SKU**（下单 → 点一下模拟支付 → 权益到账）。**仅测试期使用**，测试结束后删掉这一行并重启 API。
> - ✅ **真凭据配齐后自动失效**：`payMockSuccessEnabled()` 的判定仍要求 `!payConfigured()`；但生产环境不得保留该变量，`assertSandboxSafe()` 会在 `NODE_ENV=production` 且任一 `PAY_MOCK_SUCCESS/PAY_SANDBOX/ALLOW_DEMO_PURCHASE=true` 时直接拒绝启动。
> - 与 `PAY_SANDBOX` 一样，本开关只允许 test/development；发布前必须清除所有免支付权益通道，并配齐真实支付凭据与回调验签证书/公钥。
> - 假到账**不污染真实链路**：这些单带 `provider='mock'` + `snapshotJson.mock=true` + `transactionId` 以 `mock` 开头。对账 sweep / 主动查单 / 微信关单 / 微信退款一律跳过（跳过而非标 failed）；营收统计（后台「期内实收 / 客单价 / 按天曲线」与 `junshi_pay_amount_cny_total`）**不含** mock 单，改计 `junshi_pay_mock_total`；后台订单列表与 CSV 导出显式标「mock」。运营对 mock 单执行退款时**不调微信**，但**本地权益回收照常**（撤掉测试期误发放）。每次模拟到账都落审计 `pay.mock.paid`（单号 / 金额 / 套餐或 SKU）。
> **海报成品图（`canvas_design`）没有任何环境变量**——开关 / 单价 / 日限额 / 渲染超时 / 模板启停 / 图片供应商接入点（含密钥）全在**后台**「创作任务」页，存 `FeatureFlag` 行 `creative-poster` 的 `enabled + payload`（密钥经 `secretBox` 加密），约 1 分钟内生效、不用重启。2026-07-29 删掉了 `CANVAS_DESIGN_ENABLED` / `_ENGINE` / `_MAX_CONCURRENCY` / `_TIMEOUT_MS` 四个：`ENABLED` 与后台开关取合取，制造「后台开了却不生效」的静默失败，而作为熔断闸它要 SSH + 改 env + 重启，比后台点一下慢一个数量级；`ENGINE` 全仓无分支（改它只改变库里那个标签的字面值）；后两个只作 payload 缺省值，而后台保存是全量重写 payload，**运营点过一次保存后改 env 重启就永久无效果**。别再往回加——理由与代码注释同步记在 `server/src/env.ts` 的同名段落。

### 5.1 微信自动续费上线清单

代码同时支持「单次购买」与微信官方委托代扣「自动续费」；自动续费从不默认勾选。上线前需在微信支付商户平台申请委托代扣权限及自动续费模板，选择「通知后 24 小时扣费」，再完成以下配置：

1. 服务端设置 `WECHAT_PAY_V2_KEY`、两条 `WECHAT_PAPAY_*_NOTIFY_URL`，保留现有 v3 单次支付配置。
2. 运营后台逐套餐填写审核通过的数字模板 ID，并打开「允许用户选择自动续费」。未同时满足全局配置与套餐配置时，C 端自动隐藏续费选项。
3. 发布时执行 `cd server && npm run db:push`，新增 `subscription_contract` 及订单关联字段；先用内部账号跑「单次购买、支付中签约、主动关闭、微信侧解约、一次周期续费」五条验收。
4. 核对商户平台模板的签约/解约通知地址与服务端一致。签约回调丢失时，正式开放的 `/papay/querycontract` 会按模板 ID + 商户协议号补查并激活；扣款申请只代表受理，扣款异步回调是当前主链路。`/pay/paporderquery` 目前仍由微信灰度开放，商户获权后代码会自动用它补查，未获权时查询失败只告警、不影响回调入账。重复通知由状态条件更新、订单锁和 `appliedAt` 幂等。

当前实现使用官方默认的「通知后 24 小时扣费」：权益到期前 24 小时提交申请，微信通知用户后在到期点附近执行扣款。后台改价、手动换档、退款或用户关闭续费都会先停掉本地调度并补做微信侧解约，不会沿旧授权静默扣新条款。

代扣失败按同周期最多两次处理，但只有微信明确返回业务失败才允许第二次尝试；`SYSTEMERROR`、网络超时、响应验签或解析失败均可能是“微信已受理但本地未知”，必须保留原单等待回调/查单确认，不得换新单，避免原单晚到成功后发生重复扣款。查询接口未获灰度权限时，这类订单需在运营订单页结合微信商户平台人工核对后处理。用户关闭续费遇到同类不确定结果时，状态保持“关闭中”且本地立即停扣，scheduler 会重试远端解约。

### 5.2 海报成品图上线三步（缺一不可）

顺序是「先把能力装齐，最后才放量」。**放量不在这三步里**，见文末——它是后台点一下的事，不需要改 env、不需要重启。

```bash
cd /opt/junshi/server
npm run db:push                                # ① 建 creative_job / creative_asset（本仓无 migrations 目录）
npm run db:upgrade-poster-prompt               # ③ 先 dry-run 看将要发生的变更
npm run db:upgrade-poster-prompt -- --apply    #    再真写库：幂等把「成品图版式推荐」段落追加进 poster 提示词
# 运行时读的是 AgentVersion 的已发布快照，所以脚本同时改 Agent.systemPrompt 与已发布版本，否则 C 端不生效
```
② **中文字体**：Docker 路径已在 `deploy/Dockerfile.server` 装好 `fonts-noto-cjk`（开源 OFL，可商用打包）。裸机按发行版装，**包名和 family 名都因发行版而异**，装完必须用 `fc-match` 验证 family 能命中，不要只看包装上了：

```bash
fc-list :lang=zh | wc -l && fc-match "Noto Sans CJK SC" && fc-match "Noto Serif CJK SC"
```

- **当前生产 ECS（Alibaba Cloud Linux 4）已自带** `google-noto-cjk`，提供 `Noto Sans CJK SC` / `Noto Serif CJK SC`，无需安装（2026-07-29 实测 14 个字体文件在位）。注意它**没有** apt，`apt-get install fonts-noto-cjk` 在这台机器上跑不通。
- Debian/Ubuntu：`sudo apt-get install -y fontconfig fonts-noto-cjk fonts-noto-cjk-extra && fc-cache -f`
- RHEL/Anolis/alinux：`sudo dnf install -y fontconfig google-noto-sans-cjk-fonts google-noto-serif-cjk-fonts && fc-cache -f`

⚠️ **family 名的坑**：Pan-CJK 包装出来的名字是 `Noto Sans CJK SC`，与 Google Fonts 子集版的 `Noto Sans SC` 是**两个不同 family**。生产实测 `fc-match "Noto Sans SC"` 命中的是纯拉丁的 `NotoSans-VF.ttf`（连 `fc-match "Noto Serif SC"` 也是它，衬线都不保）。`templates.ts` 的字体栈两种名字都写了，动那里时不要删掉 CJK 名——只留子集名会让整栈落空到通用 `sans-serif`，中文全靠 Chromium 逐字回退，版式的衬线区分随之丢失。**服务端渲染字体一律装在主机上，仓库不提交这类字体二进制。**

### 5.3 客户端自带字体（C 端 H5 / 小程序，2026-08-09）

⚠️ 与上一节相反：`app/src/assets/fonts/junshi-serif-{400,600}.woff2`（思源宋体 SC 子集，OFL，共约 1.8MB）**是提交进仓库的**，这是刻意的例外，理由如下：

- **为什么必须自带**：小程序既没有 `<link>` 也没有任何 webfont，字体 100% 靠设备，而各家安卓 ROM 对 generic `serif` 的映射各装各的 —— 同一版包在不同机型上一个宋体一个黑体（真机实拍两种都见过）。CSS 层面无解。H5 此前之所以「到哪都是宋体」，是因为 `index.html` 在拉 Google Fonts，而 `fonts.googleapis.com` 在国内大量网络不可达 —— 等于「能不能看到宋体」取决于用户网络。现已去掉该依赖。
- **为什么不放 OSS**：字体在浏览器里是 CORS 资源，跨域托管必须给桶配 `Access-Control-Allow-Origin`，否则浏览器直接拒（实测 `ERR_FAILED`）。而部署用的 RAM Key **没有桶级配置权限**（`GetBucketCORS` 返回 403 `The bucket you access does not belong to you`）。放进仓库 → 随 H5 产物发到 `https://域名/fonts/`，与页面同源，没有 CORS 这回事。
- **两端同址**：H5 用同源相对路径 `/fonts/`（`@font-face` 写在 `src/index.html` 的内联 `<style>` 里——写进 SCSS 会被 webpack 当模块解析，构建直接失败）；小程序 `services/font.js` 用 `wx.loadFontFace` 指向同一个绝对地址。因此 **发小程序前必须先发过一次 H5**（`DEPLOY_H5=1`），否则字体 404。
- **Nginx 前置条件（2026-08-09 实测踩到）**：本项目 **H5 挂在 `aibuzz.cn`、API 与小程序合法域名是 `wxapi.aibuzz.cn`，是两个 server 块**。H5 用相对路径不受影响，但小程序给的是 `https://wxapi.aibuzz.cn/fonts/…` 绝对地址，而那个 server 块原本只有 `/api/`、`/admin/`、`/grafana/`，压根没有 `/fonts/` → 首次部署后真机字体 404。已在两个 server 块都加 `location /fonts/ { root /var/www/junshi/h5; }`（模板同步在 `deploy/nginx.conf.example`）。**症状很隐蔽：H5 一切正常、只有小程序回退系统字体，且机型间时有时无。**
- **微信后台前置条件**：`wxapi.aibuzz.cn` 必须在小程序「开发管理 → 服务器域名 → downloadFile 合法域名」里，否则 `loadFontFace` 被直接拒绝。
- **改字表/换字体**：重新子集化后替换这两个文件即可，family 名 `JunshiSerif` 在三处必须同步（`src/app.scss` 字体栈第一位、`scripts/build-native-weapp.mjs` 的 `APP_FONT_FAMILY`、`index.html` 的 `@font-face`），有测试锁住。
- **想换 CDN**：给目标域名配好 CORS 后，`TARO_APP_FONT_BASE` / `WEAPP_APP_FONT_BASE` 覆盖即可，代码不用动。

**放量 / 回滚（都不动部署）**：三步做完后，到运营后台「创作任务」页打开功能开关即放量；关掉即熔断。两个方向都约 1 分钟内生效（`FeatureFlag` 有 60s 读缓存），不发版、不重启、不 SSH。已入队任务留在库里，重新打开后 worker 接着跑。

> **先发代码不会误放量**：唯一的开关就是 `FeatureFlag` 行 `creative-poster` 的 `enabled`，而**行缺失被显式当作「关」**（生产库本来就没有这一行）。所以不存在「忘了留 false」这种事。
> ⚠️ 但注意另一面：这一行在 prisma 里 `enabled` 是 `@default(true)`，后台写 payload 走 upsert。服务端因此在保存配置时**每次都显式落一遍 `enabled`**（patch 没带就回落到当前值），否则运营第一次进后台「只改个单价」就会创建出 `enabled=true` 的行，把还没验收的功能放出去。改 `updateCreativeConfig` 时别把这一步当冗余删掉。

### 5.4a 运营方案首次上线

顺序、账号、执行前后核对、开关和回退全在 **`docs/OPS_PLAN_LAUNCH.md`**。要点：先由临时迁移账号在正式库执行 `deploy/sql/2026-12-12-ops-plan-advisor.sql`（属主 `aibuzz`，`junshi_app` 读写；第 2 段给四张老表加可空列，挑低峰）；然后 `deploy-prod.sh --schema-reviewed`（发布机测试库 `junshi_migration_test` 不用手动同步，`npm test` 的 `pretest` 会自己同步）。2026-12-12 已按此做完建表和代码发布，两台在 `06367302`，开关都关着。建表 SQL 同时显式建关着的开关行 `ops-plan`、`advisor-runtime`（后台功能开关页不管这两个 key，开关用命令）。`ops-plan` 关着时运营方案和企业资料的用户接口 404、服务间接口 503。参谋运行时（下一节）在运营方案跑通之后再上。

### 5.4 参谋运行时（Temporal + advisor worker）

上线步骤、回滚、排查、连接数预算全在 **`docs/ADVISOR_RUNTIME_DEPLOYMENT.md`**；工程约束见 `docs/agents/08-backend.md` §8.5。要点：

- A 机自建 Temporal 1.32.3 单实例（`junshi-temporal`，只听私网 `10.20.1.215:7233`，RDS 上独立两个库 + 角色 `junshi_temporal`），装 / 升级用 `deploy/temporal/install.sh`，**不随发布重启**。
- worker `junshi-advisor` 只在 A 机一个实例，跑编译后的 `advisor/dist/main.js`（不用 tsx），随主产品发布在两台 API 之后更新；切流前先用新流程包重放在跑的流程，对不上就停发布。
- 单点：A 机或 Temporal 挂了，参谋团对话回 503 `ADVISOR_RUNTIME_UNAVAILABLE`（消息已落库，恢复后 worker 补发）；这一期只给内部账号。
- worker 的工作目录是发布版本里的 `advisor/`，和 `server/` 平级（规则函数按 `../server/prompts` 读提示词）。

## 6. （可选）启用 pgvector 语义检索加速
默认走"内存余弦"，数据量大时再开 pgvector（HNSW ANN）：
```bash
sudo -u postgres psql -d junshi -c "CREATE EXTENSION IF NOT EXISTS vector;"   # 需安装 postgresql-NN-pgvector
cd /opt/junshi/server && npm run db:pgvector   # 建 vector 列 + HNSW + 回填
# .env 设 PGVECTOR_ENABLED=true，重启后端
```
⚠️ 向量维度 N 必须与嵌入一致（本地确定性嵌入=256；换真实嵌入如 1536 需改 `prisma/pgvector.sql` 的 N 并全量重嵌）。

## 7. （备选）Docker
DB + API 用 `deploy/docker-compose.yml`；H5/后台静态仍交给宿主 Nginx。迁移/种子从仓库连容器 DB 跑（见 compose 顶部注释与 `deploy/Dockerfile.server`）。本环境无 docker 守护进程，模板未实测，按需微调（强密码 / secrets）。

## 8. 微信小程序上线（硬门槛）
1. 真实 **AppID**（替换 `app/project.config.json` 的 `touristappid`）。
2. 后端公网 **HTTPS + ICP 备案域名**，并加入小程序后台 **request 合法域名**。
3. 如启用微信后台消息推送，服务端配置 `WECHAT_MESSAGE_TOKEN`；后台 URL 填 `https://你的域名/api/wechat/message`，Token 填同一个值。订阅消息另在小程序后台配置模板，并把模板 ID 写入对应 `WECHAT_SUBSCRIBE_*_TEMPLATE_ID`；数字分身训练使用 `WECHAT_SUBSCRIBE_AVATAR_TEMPLATE_ID`，字段必须为 32308 的 `thing13/phrase16/thing5/time12`。
4. **生成式 AI 备案 / 算法备案 + 内容安全**（AI 类小程序审核硬性门槛；国内合规建议用已备案的国产模型，走 OpenAI 兼容协议即可）。
5. 在 `docs/WEAPP_RELEASES.md` 记录本次版本号/上传描述/提交；执行 `cd app && npm run release:weapp -- --version x.y.z --desc "说明"`，由脚本强制重建 server 包并核对构建模式、生产 API、版本号后上传开发版。上传命令的版本号/描述必须与记录一致；不要裸调 DevTools CLI/GUI 绕过校验。

### 8.1 「快出片」额外上线闸

#### 当前生产 / 预发拓扑（宿主机与逻辑环境必须分开判断）

`8.136.36.175` 是**军师生产宿主机**，但环境归属不能只按物理机器判断：这台机器同时运行军师生产，以及一套只接受军师预发流量的 AIStar Clip 逻辑预发实例。它属于“共宿主的逻辑预发”，不是独立预发服务器；因此有资源争抢和宿主故障同时影响两边的风险，但也不能因为进程落在生产宿主机上就把它当成 AIStar 生产。

| 链路 | 军师服务 | AIStar Clip 服务 | 实际调用方式 | 环境结论 |
|---|---|---|---|---|
| 生产 | `junshi-api`，`8.136.36.175` | `aistareco-server`，`47.98.162.120` | `AIDRAMA_CLIP_BASE_URL=https://api.aibuzz.cn`，公网 HTTPS 跨服务器调用 | 军师生产 → AIStar 生产 |
| 预发 | `junshi-api-preprod :4001`，`8.136.36.175` | `aistareco-clip-preprod 127.0.0.1:8081`，同在 `8.136.36.175` | 本机回环，仅预发 BFF 可访问 | 共宿主的逻辑预发 |

生产当前**确实是跨服务器公网 HTTPS 调用**，不是走本机 `:8081`。但两台 ECS 已在同一 VPC `/20`：军师私网地址为 `172.30.184.223`，AIStar 私网地址为 `172.30.184.224`。目标拓扑应保留两台机器的资源隔离，把军师生产回源改成只允许 `172.30.184.223 → 172.30.184.224` 的私网入口，而不是继续绕公网，也不是把 AIStar Clip 生产挤进军师宿主机。

2026-08-15 事故复盘确认，军师宿主为 4 核 / 7.3 GiB、无 Swap；`/tmp` 是最大占物理内存 50% 的 tmpfs，AIStar Clip 历次部署遗留的时间戳 JAR 曾让 Shmem 从约 48MiB 阶梯增长到约 2.97GiB，部署军师预发时 `MemAvailable` 仅约 670MiB。Dify 已下线（Compose 容器/网络删除，`/opt/dify` 数据保留），AIStar Clip 脚本已补当前/历史 JAR 清理。军师预发改为磁盘 release 候选构建 + `/opt/junshi-preprod/server` 原子链接切换，构建前要求至少 3GiB `MemAvailable`，并用 transient systemd cgroup 限制为 2GiB/单核/idle IO。现有 `aistareco-clip-preprod` Java 与 FFmpeg 仍会产生瞬时 CPU/内存/磁盘压力，因此当前**不具备再常驻一套 Clip 生产的安全余量**。Swap、迁机、8C16G 扩容按 2026-08-15 用户决定暂缓；若未来确需同机，必须先完成资源限额、生产数据与存储迁移、systemd/env/端口隔离、service token 轮换、回滚和压力验收，不得改进程名称或直接复用 `aistareco-clip-preprod` 冒充生产迁移。

#### 服务与配置归属

视频能力不是“所有后端与配置都在 AIStar Clip”。当前边界是：军师负责用户与商业入口，AIStar Clip 负责视频领域和生成引擎，石榴 AI 是 AIStar Clip 的上游供应商。

| 归属 | 负责内容 | 主要配置 / 真源 |
|---|---|---|
| 军师小程序 | 模板浏览、脚本/镜头编辑、上传与播放交互；不保存任何服务端密钥 | 构建环境只指向军师 `/api` 或 `/api_preprod` |
| 军师 BFF | 军师 JWT 与租户隔离、`externalOwnerId` 映射、AI 对话式改稿、文本/媒体审核、上传限流、军师积分预扣/结算/退款、微信训练完成通知、审计 | `AIDRAMA_CLIP_BASE_URL/SERVICE_TOKEN/TIMEOUT_MS/ALLOW_PRIVATE_NET`；`CLIP_MEDIA_MODERATION_*`、`ALIYUN_GREEN_*`；`WECHAT_SUBSCRIBE_AVATAR_TEMPLATE_ID`；军师自己的 LLM/积分/套餐配置 |
| AIStar Clip | 模板/项目/素材/数字人/声音/任务/作品数据，石榴 speaker/avatar/TTS/video 调用与轮询，ffprobe 采集校验，抽帧/封面，FFmpeg 竖屏总装、字幕/BGM/水印、质量门、持久化与回收 | `AEP_CLIP_SERVICE_TOKEN`；`AEP_CLIP_SHILIU_BASE_URL/TOKEN`；`AEP_CLIP_PRICE_*`；`AEP_CLIP_STALE_MS/MAX_ASSET_BYTES/MAX_AVATAR_SEGMENT_SEC/TRASH_RETENTION_DAYS`；`AEP_CLIP_MIN/MAX_*` 质检阈值；AIStar 自身 DB/对象存储/CDN/FFmpeg 运行配置 |
| 石榴 AI | 声音克隆、数字人训练、TTS、音频驱动视频等供应商任务 | 凭据只由 AIStar Clip 服务端持有，军师与小程序不直连 |

两边唯一需要成对一致的是服务间 token：军师的 `AIDRAMA_CLIP_SERVICE_TOKEN` 对应 AIStar 的 `AEP_CLIP_SERVICE_TOKEN`。除此之外，配置应落在真正执行该职责的服务中，禁止把石榴 token 下发到军师小程序，或把军师用户 JWT 转发给 AIStar。

- 军师服务端必须配置 `AIDRAMA_CLIP_BASE_URL`、与 AIStar 完全一致的高强度 `AIDRAMA_CLIP_SERVICE_TOKEN`，以及合理的 `AIDRAMA_CLIP_TIMEOUT_MS`；仅受控 VPC 回源才允许 `AIDRAMA_CLIP_ALLOW_PRIVATE_NET=true`。
- AIStar 必须配置 `AEP_CLIP_SERVICE_TOKEN`、石榴 base URL/token、三项非空定价、素材上限与任务超时；production/mysql 环境禁止 `AEP_CLIP_ALLOW_MOCK=true`。官方真实 BaseURL 是 `https://api.16ai.chat/api/v1/`（`api.16ai.vip` 是文档站）；token 只进 0600 运行时 env，不进库、不进日志。
- 预发固定为同机隔离实例 `aistareco-clip-preprod`（`127.0.0.1:8081`、`/opt/aistareco-clip-preprod`、`/etc/aistareco/clip-preprod.env`），军师预发 BFF 配 `AIDRAMA_CLIP_BASE_URL=http://127.0.0.1:8081` 与 `AIDRAMA_CLIP_ALLOW_PRIVATE_NET=true`。Nginx 只允许 `/clip_preprod/cdn|files/`，不得把 AIStar `/api/**` 整段公开。
- 测试阶段的隔离预发脚本固定写 `CLIP_MEDIA_MODERATION_BYPASS=true`：旁路只接受支持的媒体类型并留审计，用于在阿里云内容安全未开通时先验收产品工程链；`NODE_ENV=production` 会在启动前硬拒绝该开关。AIStar 预发默认 `AEP_CLIP_FORCE_MOCK=true`，实际产出带永久「测试演示」的可播放 MP4 并继续通过 ffmpeg 总装、质量门、缩略图与存储；验证真实石榴时分别关闭这两个测试开关，production/mysql 不允许 force-mock。
- 军师已提供 `CLIP_MEDIA_MODERATION_PROVIDER=aliyun-green` 的真实图片/视频/语音审核适配器；启用前必须由正确阿里云主账号开通内容安全增强版、给专用 RAM 身份授予 `AliyunYundunGreenWebFullAccess`，并只把该身份的 `ALIYUN_GREEN_ACCESS_KEY_ID/SECRET` 写入 0600 运行时 env。配置不全、权限/欠费、超时或异常返回都会 fail-closed；不得复用文本 `MODERATION_FAIL_OPEN`、其它账号 OSS/SMS 密钥或把 provider 改成伪放行。
- AIStar 已完成逐段 avatar/b-roll/尾段标准化、H.264/AAC 多段 ffmpeg 总装、字幕、全程 AI 标识和缩略图；但固定正式尾片素材、亮度/响度质量阈值、真实长视频压力验收及四平台真实发布未完成前，仍不得打开生产入口、提交微信审核或宣称完整出片闭环。若后续把大文件改为签名直传/直取，还要在微信后台补齐对应 OSS/CDN 的 `uploadFile / downloadFile` 合法域名。

## 8.9 统一账号中心 aibuzz-id（`id.aibuzz.cn`）接入（2026-09-05）

爱速拍小程序已改为统一账号中心登录，业务请求带 `Authorization: Bearer <RS256 JWT>`；军师 BFF 同时继续接受老的 `x-user-id`。

| 变量 | 必填 | 说明 |
|---|---|---|
| `ID_ISSUER` | 否（**留空 = 整体关闭**） | 账号中心 issuer，同时是令牌 `iss` 的逐字符比对值与 JWKS/userinfo 的拼接前缀。留空时账号中心的 RS256 令牌一律 401（**没有「未配置就放行」的降级路径**），老 `x-user-id` 链路不受影响。**生产必须 https**，否则按未配置处理并打 WARN |
| `ID_AUDIENCES` | 否 | 接受的产品 audience，逗号分隔；留空用默认 `quickreel-api,junshi-api`。令牌 `aud` 含其中之一才放行 |
| `ID_SERVER_CLIENT_ID` / `ID_SERVER_CLIENT_SECRET` | 否 | 军师自己的机密客户端（`client_credentials`，scope `product.link`），只用于首登后 best-effort 回报 `PUT /api/products/{product}/links/{uid}`。不配就 WARN 一次跳过，登录与建档不受影响 |
| `VIDEO_SCRIPT_ENGINE` | 否 | 爱速拍脚本 AI（`script/ai-rewrite` / `script/generate`）走哪个引擎：默认 `bff`（军师自己的 LLM 网关）；`aidrama` 只是回退开关 —— aidrama 的脚本引擎在生产网关下一律 503 `CLIP_SCRIPT_ENGINE_NOT_CONFIGURED`，生产不要设它 |

上线注意：

- JWKS 固定取 `${ID_ISSUER}/oauth2/jwks`（进程内缓存 10 分钟，遇未知 `kid` 立即刷新一次），出站需能访问该地址。
- 端上申请令牌必须带 `scope=openid profile phone offline_access`：军师按手机号建账号，缺 `phone` scope 时 `/userinfo` 给不出 `phone_number`，接口会回 502 `IDENTITY_PHONE_UNAVAILABLE`。
- 首次登录且令牌 `phone_verified=false` 时返回 403 `PHONE_BINDING_REQUIRED`，端上应引导去账号中心绑手机号（`/api/me/phone/**`）后重试。
- 数据库需要新增 `app_user.identityUid`（可选唯一）——发布前跑一次 `prisma db push`（或对应迁移），否则带 Bearer 的请求会在建档时报错。
- 账号中心的合并/注销事件（outbox）**尚未接**，当前依赖令牌失效自然体现；见 `AGENTS.md` §13。

## 9. 上线前安全/生产硬约束（务必过一遍 · 详见 ROADMAP P2）
- [x] **用户鉴权代码门禁**：production 强制高强度 `APP_JWT_SECRET`、`APP_JWT_REQUIRED=true`，并要求至少一个配置完整的短信/微信登录通道；缺项启动失败，运行时不接受 `token=userId`，短信通道不能关闭验码。发布前必须先补齐真实凭据再重启，禁止在现有生产缺配置时直接发布造成全量锁号。运营后台已有 `ADMIN_TOKEN`/`role=admin` 基线鉴权；细粒度 RBAC、管理员密钥轮换仍是独立待办。
- [x] **AI 模型凭证存储口径（产品已拍板）**：正常写路径使用 `AiCredential.apiKey` 明文存库，一把凭证可供多个端点复用；旧 `AiSetting`/`AiModel` 只保留迁移历史。对外接口只回 `hasKey`；部署执行 `npm run secrets:decrypt-ai` 清理历史密文。数据库账号最小权限、备份 0600 与主机访问控制是硬要求。`ADMIN_TOKEN` 仍只放服务端；Agent/Dify/技能库/告警/图片供应商等其它密钥继续走 `secretBox`。
- [ ] **内容审核/计量**：关键词→合规审核服务；算力按次扣减已实现，充值/支付/token 级归集待接。
- [ ] **图片内容审核（海报成品图放量前必过）**：`services/creative/imageModeration.ts` 默认 `provider='none'` = 放行 + 审计记 `skipped`。放量前须接一家图片内容安全服务（后台「创作任务」页把 provider 置 `http` 并配地址/密钥），否则用户上传的人像与生成的主视觉都没有机器审核。文案侧已走既有 `moderate()`。
- [ ] **限流 / 超时 / 重试**：给 `/api/generate*` 加限流；LLM 调用超时与重试。
- [ ] **数据库**：定时备份（`pg_dump`）、连接加密、最小权限账号。
- [ ] **CORS**：现 `origin: true`（放开）→ 生产收敛到你的域名白名单。
- [ ] **隔离回归**：上线/大改后跑 `npm test`（含 TC-G 跨用户隔离），见 `docs/TESTING.md`。

## 10. 运维
- 健康检查：`GET /api/health`（可挂监控/负载均衡探针）。
- 日志：`journalctl -u junshi-api -f`（或 pm2 logs）。
- 预发发布：`bash scripts/deploy-preprod.sh`。候选版本在 `/opt/junshi-preprod/releases/release-<sha>-<utc>` 完成依赖、Prisma 生成和 server build，`dist/index.js` 就绪后才原子替换 `/opt/junshi-preprod/server` 符号链接；启动/本机 health 失败自动回滚。默认 `MemAvailable <3072MiB` 拒绝，构建 cgroup 为 `MemoryMax=2G`、`MemorySwapMax=0`、`CPUQuota=100%`。不要绕过闸门在在线目录手工 `npm ci/build`。
- 现有固定 ECS（`ecs-user@8.136.36.175`，`/opt/junshi` 上传包式部署）升级：从本机仓库根目录执行 `bash scripts/deploy-prod.sh`，默认发布 `server + admin`；如需同步 H5，加 `DEPLOY_H5=1`。不要在远端 `git pull`，脚本会上传当前 git `HEAD` 归档、保留 `server/.env`、构建重启 API、覆盖 `/var/www/junshi/admin/`，并在 H5 模式下把 `app/dist-h5/` 覆盖到 `/var/www/junshi/h5/` 后做公网 smoke；原生微信迁移后 `app/dist/` 已不是 H5 产物。若发布前只读核对确认本次没有数据库变更、但线上有未纳入当前 schema 的历史额外列/索引，可显式用 `SKIP_DB_PUSH=1` 跳过 `db push`，避免误删；这不替代有意 schema 变更的预检、备份和迁移。裸 IP 只验 `/api/health`；`/admin/` 只验域名入口，裸 IP `/admin` 预期为 404。
- 首次部署或换新机器：仍按 §4 裸机步骤准备数据库、systemd、Nginx 与 HTTPS，再把 `scripts/deploy-prod.sh` 的 `DEPLOY_HOST`/`REMOTE_ROOT`/`PUBLIC_BASE`/`PUBLIC_DOMAIN` 指向新环境。
- 回滚：保留上一个 `dist/` 与前端产物；DB 变更前先 `pg_dump` 备份。
- **发布追溯（2026-08-16 补）**：两个环境各有一份 append-only 的 `.deploy-history`（生产 `/opt/junshi/.deploy-history`，预发 `/opt/junshi-preprod/.deploy-history`），TSV 六列：`UTC / 旧版本 / 新版本 / 组件或 release / 结果 / 操作者`。此前生产是 rsync 原地更新、`.deploy-version` 一写就覆盖，事后查不到上一版是谁——现在切版本前会先把旧值捞进历史。
  - 生产两段式记账：切换时记 `switched`，本机冒烟全过后补 `ok`。**孤立的 `switched`（没有配对的 `ok`）= 那次发布中途挂了但线上版本已经变了**，是排查时最该先看的信号。
  - 预发有启动 + 健康双重把关，成功记 `ok`；触发自动回滚会记 `rollback`。只记成功的历史会掩盖反复失败的版本，所以失败路径也留痕。
  - 记账整段 `|| true`，绝不会因为写历史失败而连累发布。
  - 本机全量日志落在仓库 `.deploy-logs/`（已 gitignore），命名 `<env>-<sha>-<utc>.log`，失败的部署同样留。脚本用「自重入 + 管道 + `PIPESTATUS`」而非 `exec > >(tee …)`——后者父进程会先于 tee 退出，实测末尾几行来不及落盘，而部署失败时最该看的恰恰是末尾。
  - 查最近发布：`ssh … "tail -5 /opt/junshi/.deploy-history"`。
