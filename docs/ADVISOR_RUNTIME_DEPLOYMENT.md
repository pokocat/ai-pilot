# 参谋运行时上线手册（Temporal + advisor worker）

> 工程约束见 `docs/agents/08-backend.md` §8.5；集群发布见 `docs/CLUSTER_DEPLOYMENT.md`。本文按**第一次上线的真实顺序**写，每一步有命令和「怎么确认成功」。
> 这一期只给内部账号（`advisor-runtime` 名单里的开通）用；其余开通照旧走老参谋团对话。

## 0. 架构与单点

- A 机（`10.20.1.215`，和 `junshi-scheduler` 同机）跑两个常驻进程：
  - `junshi-temporal`：自建 Temporal 服务端单实例，版本 **1.32.3**，只听私网 `10.20.1.215:7233`；数据在现有 RDS 实例上**单独两个库** `junshi_temporal`、`junshi_temporal_visibility`，**单独角色** `junshi_temporal`，不进 `junshi_prod`。
  - `junshi-advisor`：参谋 worker，一个实例，编译后的 JS（`advisor/dist/main.js` + 预打包的流程代码 `dist/workflow-bundle.js`），Node 24.14.1，连 `junshi_prod`（`junshi_app` 角色）和 Temporal。
- A、B 两台的 API 进程都要连 `10.20.1.215:7233`（发消息 = `signalWithStart`）。
- **单点**：A 机或 Temporal 挂了，参谋团对话不可用——发消息回 **503 `ADVISOR_RUNTIME_UNAVAILABLE`**。消息**先落库再通知**，503 里带 `saved:true` + `seq`，页面显示「消息已收到，参谋团暂时连不上，恢复后会接着回」；Temporal 恢复后 worker 每 60 秒把还没回的老板消息重新递一次（24 小时内的，只递名单里 active 的开通），页面不用重发。批奏折不受影响：批复先入库，通知不到流程只记日志、照常返回，流程每 10 分钟自己读库，最多晚这么一段。worker 挂了而 Temporal 在：消息照常进 Temporal，worker 起来后接着处理。正在跑的事、待批的奏折都在 Temporal 里，重启不丢。
  这一期只给内部账号，接受这个单点；要对外放量前得先定高可用方案（见 `docs/agents/13-todo.md`）。

## 1. 上线前要定 / 要准备的

| 事项 | 谁定 | 说明 |
|---|---|---|
| 参谋运行时用哪个模型 | 用户 | 运营后台「模型路由 → 参谋运行时（advisor）」配；只接 OpenAI 兼容方言 |
| 名单（哪几份开通） | 用户 | 只放内部账号 |
| RDS 管理账号 | 运维 | 第 2 步要一个有 CREATEDB / CREATEROLE 的账号（不需要超级用户） |
| RDS 实例总连接数 `max_connections` | 运维 | 新增 Temporal 最多 40 条 + worker 3 条，核一遍有没有余量 |
| RDS 允许 `btree_gin` 扩展 | 运维 | 可见性库要用；PG13 起是受信任扩展，库属主就能建。阿里云 RDS PG 支持列表里有它，但实例上是否另有限制要实际跑第 4 步才知道 |
| RDS CA 证书放哪 | 运维 | `junshi-temporal.env` 的 `TEMPORAL_DB_TLS_CA`，样例写的 `/etc/junshi/rds-ca.pem` |
| 安全组：B → A 的 7233 | 运维 | 只放 `10.20.2.195`（和 A 本机）；不对公网开 |
| namespace 保留期 | 用户/统筹 | 样例 `168h`（7 天）：流程结束后历史留多久可查 |

## 2. 库和角色（RDS 管理账号，一次）

```bash
psql "host=<RDS 内网地址> port=5432 dbname=postgres user=<管理账号> sslmode=require" \
     -v ON_ERROR_STOP=1 -v temporal_password="'<强密码>'" -f deploy/temporal/create-databases.sql
```

建角色 `junshi_temporal`（`CONNECTION LIMIT 50`）和两个库（属主是它）。PG16 起管理账号要先 `GRANT junshi_temporal TO CURRENT_USER WITH SET TRUE` 才能把库属主设给它，脚本里已带。

**确认**：
```sql
select rolname, rolsuper, rolconnlimit from pg_roles where rolname='junshi_temporal';      -- f, 50
select datname, pg_get_userbyid(datdba) from pg_database where datname like 'junshi_temporal%';  -- 两行，属主 junshi_temporal
```

## 3. 装 Temporal（A 机，root，一次；升级也用它）

1. 写 `/etc/junshi/junshi-temporal.env`（照 `deploy/temporal/junshi-temporal.env.example`，权限 0640），填 RDS 地址、第 2 步的密码、CA 路径。
2. 下载官方包（版本和 sha256 写死在 `install.sh` 里，脚本自己核对）：
   ```bash
   bash deploy/temporal/install.sh --print-urls      # 两个 URL：server 1.32.3、CLI 1.10.2（linux_amd64）
   mkdir -p /root/temporal-dl && cd /root/temporal-dl && curl -fLO <url1> && curl -fLO <url2>
   ```
3. 安装（从发布机把仓库的 `deploy/temporal/` 拷到 A 机任意目录后跑）：
   ```bash
   bash deploy/temporal/install.sh --tarball-dir /root/temporal-dl --first-install --namespace junshi-advisor --retention 168h
   ```
   它会：核对 sha256 → 解到不可变目录 `/opt/junshi-temporal/releases/1.32.3-<配置摘要>`（已有且一致就复用，不一致拒绝）→ 用库属主跑 `temporal-sql-tool setup-schema` + `update-schema`（主库到 1.19、可见性库到 1.14）→ 切 `current` → 装 `junshi-temporal.service`、建系统用户 `junshi-temporal` → 重启 → 等健康 → 建 namespace。

**确认**：
```bash
systemctl is-active junshi-temporal                                                   # active
/opt/junshi-temporal/current/temporal operator cluster health --address 10.20.1.215:7233   # SERVING
/opt/junshi-temporal/current/temporal operator namespace describe --address 10.20.1.215:7233 --namespace junshi-advisor
# 从 B 机：nc -vz 10.20.1.215 7233 能连上
```

`numHistoryShards` 固定 512，**第一次启动后永远不能改**（改了要换库重来）。定 512 的依据是实测（2026-12-12，Mac mini M 系列 10 核 16 GB、PG 18.6、本仓库 `config.yaml`，启动 5 分钟后取，CPU 取之后 60 秒的 CPU 时间增量）：

| numHistoryShards | 常驻内存 | 空闲 CPU | 连接（主库 / 可见性库） | 启动日志 |
|---|---|---|---|---|
| 512 | 273 MiB | 单核 2.7% | 21 / 4 | 1.47 MB |
| 64 | 166 MiB | 单核 2.1% | 20 / 5 | 0.70 MB |

门槛是常驻内存超 1 GB 或空闲 CPU 持续超单核 10% 才降到 64，512 两项都远低于门槛，保持 512（以后量上来不用换库）。这是 macOS arm64 上的数，A 机是 Linux amd64，Go 程序量级相近但不完全一样。**上线前在 A 机核对可用内存**：A 机还跑着 API、quickreel、scheduler，`free -m` 看 available，Temporal 按实测留 512 MB；worker 的内存没量过，按一个 Node 进程先留 512 MB，合计 1 GB 以上的余量再装；装好后 `ps -o rss= -p $(systemctl show -p MainPID --value junshi-temporal)` 复核一次。

**升级**：把 `install.sh` 里的 `VERSION` 和 sha256 换成下一个小版本（只能逐个小版本升，脚本会拒绝跳级），不带 `--first-install` 再跑一遍。会先更新表结构再重启；重启那几秒发消息回 503，消息已落库，恢复后补发。

## 4. 库结构（advisor_* 表）

发布工具**从不执行 DDL**：`schema.prisma` 相对正在跑的版本变了，`--plan` 会标 `schema_change_requires_review`，正式发布必须带 `--schema-reviewed`，并且工具会只读比较 RDS 和目标结构，不一致就拒绝发布。所以 advisor 的 6 张表（`advisor_message` / `advisor_task` / `advisor_memorial` / `advisor_presence` / `advisor_reader` / `advisor_feedback`）要**先**按 `docs/MIGRATION_SOP.md` 加到 RDS（纯加表，不改旧表），再发布。

**确认**：`deploy_cluster.py --plan` 不再报结构不一致；`server/scripts/advisorEnable.ts`（第 7 步）的检查里 `tables` 全是 ok。

## 5. 发布（带 worker）

1. A 机写 `/etc/junshi/junshi-advisor.env`（照 `deploy/cluster/junshi-advisor.env.example`，root 持有，0600，由 systemd 读取）；**两台的 API 环境文件** `/etc/junshi/junshi-prod.env` 加同样的三项：
   ```
   TEMPORAL_ADDRESS=10.20.1.215:7233
   TEMPORAL_NAMESPACE=junshi-advisor
   ADVISOR_TASK_QUEUE=advisor
   ```
   A 机装单元：`install -m 0644 deploy/cluster/junshi-advisor.service /etc/systemd/system/ && systemctl daemon-reload`（先不启用，发布脚本会写版本 drop-in 再启）。
2. **日志**（A 机，一次）。两个服务都 append 写 `/var/log/junshi/junshi-temporal.log`、`junshi-advisor.log`：
   - **轮转**：先 `grep -rl '/var/log/junshi' /etc/logrotate.d/` 看 API / scheduler 的日志是不是已经被一条通配规则（`/var/log/junshi/*.log`）管着——仓库里没有它们的轮转记录。已有通配规则就**不装**下面这份（同一文件两条规则 logrotate 会报 duplicate 并跳过），只确认通配规则用的是 `copytruncate`；没有就装：`install -m 0644 deploy/cluster/junshi-advisor.logrotate /etc/logrotate.d/junshi-advisor && logrotate -d /etc/logrotate.d/junshi-advisor`（`-d` 只演练，输出里两份文件都列出来、没有 error 即可）。按天、超过 100 MB 提前、留 14 天、`copytruncate`（进程拿着句柄，不用重启）。
   - **采集**：SLS 项目 `aibuzz-prod-1603478465921848` 现有 logstore `junshi-app`（14 天保留）采的是 API 日志，采集配置在 SLS 控制台，不在仓库。在 A 机所在机器组的采集配置里把这两个文件加进去（同一个 logstore，或新建 `junshi-advisor`，同样 14 天）；加完在 SLS 里查到 worker 的 `"event":"started"` 和 Temporal 的启动行才算接上。
   - 量（Mac mini 实测，info 级）：Temporal 每次启动的头几分钟逐个认领 512 个分片，约 4.8 MB、1.5 万行，其中一千多行是 ERROR 级的 `shard status unknown`（正常现象）；之后空闲每分钟约 2.4 KB，一天约 3.5 MB。SLS 如果按 ERROR 配了告警，要把 `shard status unknown` 排除掉，否则每次重启 Temporal 都会误报。日志级别默认 info，`junshi-temporal.env` 里可设 `TEMPORAL_LOG_LEVEL=warn`（只验证过默认值能渲染，warn 没实测）。
3. 提交一次 `deploy/cluster/production.json` 的 `advisor.enabled: true`（评审过的提交；发布工具只认已提交的配置）。
4. 先看计划：
   ```bash
   bash scripts/deploy-prod.sh --plan
   ```
   计划里的 `advisor` 段会列两台的 worker 单元状态、正在跑的版本、`temporal_reachable`、`namespace_ok`、`pollers`（用 A 机的 `temporal` CLI 查；流程和活动各算一条，worker 没起时是 0）、`api_temporal_config_ok`，以及 `workflow_code_changed`（流程代码相对正在跑的 worker 有没有变）。`order` 里会多两步：切流前「用新流程代码重放在跑的流程」、最后「两台 API 之后换 worker」。
5. 正式发布（带 `--schema-reviewed`，因为这次加了表）。advisor 相关的自动步骤：
   - 构建节点在 server 构建后：`advisor` 里 `npm ci` → `typecheck` → `scripts/build.mjs`（编译到 `dist/`、把对 `server/src` 的引用改成 `server/dist`、预打包流程代码，写 `dist/build-info.json`）→ `npm prune --omit=dev`；产物和清单带 `advisor` 段（编译摘要 + 流程包 sha256）。
   - 分发后、**任何切流和重启之前**：在 A 机用新版的 `dist/replayCheck.js` 重放所有在跑的流程；有一个重放不过就停，什么都不改（见第 9 节）。
   - 两台 API、scheduler 都换完后：先确认 B 机没有在跑 worker，再在 A 机写 `junshi-advisor` 的版本 drop-in、重启。旧 worker 收到 SIGTERM 后**不再领新活、等手上的活动做完**（最多 300 秒，之后把剩下的交还 Temporal 由新 worker 重做；systemd `TimeoutStopSec=infinity` 不强杀），新进程日志里出现自己 PID 的 `{"service":"junshi-advisor","event":"started"}`、实际环境和版本目录都对上才算过；不过就还原旧 drop-in 并重启旧版。
   - **Temporal 本身不随发布重启。**

**确认**：
```bash
systemctl is-active junshi-advisor                       # active（只在 A）
tail -3 /var/log/junshi/junshi-advisor.log               # started，pid 是 MainPID
/opt/junshi-temporal/current/temporal task-queue describe --address 10.20.1.215:7233 --namespace junshi-advisor --task-queue advisor   # 有 poller
```

## 6. 模型路由和名单

- **模型路由**：运营后台「模型 → 路由」里用途「参谋运行时（advisor）」，挂一个 OpenAI 兼容端点（凭证、端点在同一页先建）。哪家、哪个模型由用户定。
- **复用声量 AI 官方 DeepSeek**。先在 A 机 `/etc/junshi/junshi-advisor.env` 配置 `JUNSHI_ADVISOR_DEEPSEEK_API_KEY`。仅授权给 worker 和带同一份环境的开通检查。不要复制到接口、定时进程、预发或构建环境。轮换时同步更新私有配置并重启 worker。
  - 两台 API 和 worker 都升级到支持引用的版本后，在运营后台新建 OpenAI 兼容端点，地址填 `https://api.deepseek.com/v1`，型号填 `deepseek-flash`。API Key 栏只填固定引用 `ref:junshi-advisor-deepseek-flash`。仅供参谋单端点使用。生产库和备份只保存该引用。
  - 后台显示已配置表示保存了引用。通用的测试连接和定时探活没有私有密钥。先按下文用 worker 环境做只读检查，再用名单内账号验收工具调用。缺少密钥、地址或型号不匹配都会停止调用。
  - 回退旧版本前先关参谋开关、撤下该引用端点。旧版无法识别引用。
- **名单和开关**：后台的功能开关页没有 `advisor-runtime`，用脚本（在 A 机当前版本的 `server/` 目录、带生产环境文件跑；默认只读）：
  ```bash
  cd /opt/junshi/releases/<sha>/server
  node --env-file=/etc/junshi/junshi-advisor.env --import tsx scripts/advisorEnable.ts                     # 只读：打印现状和检查
  node --env-file=/etc/junshi/junshi-advisor.env --import tsx scripts/advisorEnable.ts --add <开通id,…>    # 打印会怎么改（dry-run）
  node --env-file=/etc/junshi/junshi-advisor.env --import tsx scripts/advisorEnable.ts --add <开通id,…> --apply
  ```
  > 生产版本目录里 `tsx` 在 server 的 devDependencies 里，构建节点没有 prune server，所以能用；也可以在发布机连生产库跑仓库里的同一个脚本。
  名单只能显式传，没有默认值；不读任何本机 key 文件；写入记审计 `admin.flag.update`（`source: scripts/advisorEnable.ts`）。

**确认**：只读输出里 `grants` 列出的每份开通都是 `active`；`route` 显示端点标签 / baseUrl / 模型（不打印 key）。

## 7. 开开关

```bash
node --env-file=/etc/junshi/junshi-advisor.env --import tsx scripts/advisorEnable.ts --on            # dry-run：列出检查结果
node --env-file=/etc/junshi/junshi-advisor.env --import tsx scripts/advisorEnable.ts --on --apply
```

`--on --apply` 之前脚本逐项检查，任一不过就拒绝：6 张表都在；`advisor` 路由解析到非 mock、有 key 的端点；名单非空且都是 active；Temporal 连得上、namespace 在、任务队列 `advisor` 有 poller（worker 在线）。

## 8. 验收：发一条消息

用名单里的内部账号，在页面参谋团里发一句「这周我要做什么」：
- 几秒内出现诸葛「正在输入」，随后有回复；
- `/var/log/junshi/junshi-advisor.log` 没有报错；
- `temporal workflow list --address 10.20.1.215:7233 --namespace junshi-advisor` 里有 `advisor-chat-<开通id>`；
- 库里 `advisor_message` 这份开通多了老板一条、参谋一条；`token_usage` 有 `kind='advisor'` 的一行。
不在名单里的账号仍是老参谋团对话。

## 9. 改流程代码的规则（发布前自查 + 发布闸门）

在跑的流程（对话流程空闲 10 分钟结束；一件事最长 `approvalHours×3+2` = 74 小时，等批的会挂一天）发布后由新 worker 接着跑，Temporal 会**按新代码重放它的历史**。重放对不上（命令顺序变了）这件事就卡住。规则：

1. **只改活动（`activities.ts`、提示词、server 规则函数）不受限**——活动结果在历史里，重放不重跑。
2. **改流程代码**（`advisor/src/workflows.ts`、它引的 `server/src/data/advisorRuntime.ts`、SDK 版本 / `advisor/package-lock.json`）时：不许在已有路径上增删、换序 `executeActivity` / `sleep` / `condition` / 子流程 / 计时器；新行为用 `patched('<改动名>')` 包起来（旧历史走旧分支），等旧流程都跑完再在下一次发布里 `deprecatePatch` 删掉。
3. **API 和 worker 之间只加不改**：signal / 参数只加可选字段，因为 API 先于 worker 更新，旧 worker 会先收到新 API 的 signal。
4. **发布闸门（自动）**：切流前在 A 机跑新版 `node dist/replayCheck.js`，把所有在跑的流程拿新流程包重放一遍，有一个失败就停止发布、什么都不改，并列出失败的 workflowId。处理：等它们跑完（对话 10 分钟、等批的最长 24 小时到期）再发，或按第 2 条加 `patched()`。
5. `--plan` 的 `workflow_code_changed` 为 true 时，发布前自己先按第 2 条过一遍。

## 10. 回滚

由轻到重，逐级来：
1. **关开关回老对话**：`advisorEnable.ts --off --apply`。名单里的开通马上回到老参谋团对话；参谋运行时里已有的消息和卡片保留，下次再开接着用。
2. **停 worker**：`systemctl stop junshi-advisor`（优雅停，等手上的活）。开关还开着时消息会落库并回 503（见第 0 节），所以先做第 1 步。
3. **停 Temporal**：`systemctl stop junshi-temporal`。在跑的流程、待批的奏折留在 Temporal 库里，再起来接着跑。**不要删 Temporal 的两个库**——删了在跑的事和待批奏折全丢（参谋运行时自己的消息在 `junshi_prod`，不受影响）。
4. 代码回滚走正常发布（回到上一个 SHA）；replay 闸门同样生效。

## 11. 排查

| 现象 | 看哪里 / 怎么做 |
|---|---|
| 发消息回 503 `ADVISOR_RUNTIME_UNAVAILABLE` | API 连不上 Temporal：`systemctl status junshi-temporal`、B 机 `nc -vz 10.20.1.215 7233`（安全组）、API 环境的 `TEMPORAL_*`。消息已落库，恢复后 worker 一分钟内补发（日志 `"event":"resent"`）。 |
| 消息发出去没人回、没有「正在输入」 | worker 没在领活：`systemctl status junshi-advisor`；`temporal task-queue describe … --task-queue advisor` 看 poller；worker 日志里 namespace / 队列名和 API 的一致吗；模型路由没配会在消息流里说「参谋运行时的模型还没配」。 |
| worker 起不来 | 日志看 `started` 之前的报错：连不上库（`DATABASE_URL`、连接上限）、连不上 Temporal、`dist/workflow-bundle.js` 缺失（构建没带 advisor）。 |
| 一件事卡住不动 | `temporal workflow describe --workflow-id advisor-task-<taskId>`：在等批（正常，奏折到期自动收尾）？还是 `WorkflowTaskFailed`（重放对不上 → 第 9 节，修代码后重新发布即可接着跑）？确定要放弃：`temporal workflow terminate --workflow-id … --reason …`，库里这件事会留在 running，见 13-todo。 |
| Temporal 起不来 | `/var/log/junshi/junshi-temporal.log`：库连不上 / TLS CA 路径不对 / 表结构版本不对（重跑 `install.sh` 不带 `--first-install`）。 |
| RDS 连接数紧 | `select usename, count(*) from pg_stat_activity group by 1`：`junshi_temporal` 上限 50（四个服务各 8+2），`junshi_app` 里 worker 占 3。 |

## 12. 连接数预算

| 角色 | 进程 | 条数 |
|---|---|---|
| `junshi_app`（上限 40） | 两台 API + quickreel + scheduler（现有，按 `CLUSTER_DEPLOYMENT.md` 估） | ~25 |
| | `junshi-advisor`（`ADVISOR_DB_CONNECTIONS`） | 3 |
| | 发布时的检查（replay 不连库；advisor_inspect 不连库） | 0 |
| `junshi_temporal`（上限 50） | Temporal 四个服务 × (主库 8 + 可见性 2) | ≤ 40 |

`junshi_app` 合计约 28，在 40 以内（现有 25 是按文档估的，没有在生产实测）。RDS 实例总数还要加上 `junshi_temporal` 的 40，按实例 `max_connections` 核。

## 13. 哪些是查文档得到的、哪些实测过

- **查官方文档 / 发布页**：1.32.3 是 2026-12-07 的稳定版；sha256 取自官方 `checksums.txt`；`postgres12` 插件、schema 名、`setup-schema -v 0.0` + `update-schema`、namespace 建法、`numHistoryShards` 不可改、TS SDK 关停参数默认值（`shutdownGraceTime` 默认 0）、Worker Versioning / `patched()`。
- **PG18**：官方测试矩阵只到 PG16（13.18 / 14.15 / 15.10 / 16.6），PG18 **官方未确认**（只有一个未合并的 PR 和一个 issue）。我们在 Mac mini 上用同版本服务端接 PG 18.6 实测（2026-12-11）：非超级用户管理账号建库建角色、库属主建表和 `btree_gin`、服务端起来建 namespace、advisor 测试连它跑、编译后的 worker 连它领活都通过；空闲时 `junshi_temporal` 占 25 条连接。服务端刚启动的头几分钟日志里有一千多行 `shard status unknown`（512 个分片在认领），之后不再增长，是正常的。分片数、内存、CPU、日志量的实测见 §3、§5。
- **没在生产验证**：RDS 上 `btree_gin` 能否由库属主创建、RDS CA、安全组、实际连接数、`install.sh` 的 systemd 部分（只在 macOS 用 `--no-systemd` 跑过）、`deploy_cluster.py` 的 advisor 步骤（只有单元测试，没对真机跑过）。
