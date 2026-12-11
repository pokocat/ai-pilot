-- 军师 · 运营方案（ops_plan_* / ops_*）与参谋运行时（advisor_*）的建表 SQL —— 正式库从 02e0f208 到 main d1e86217。
-- 文档：docs/OPS_PLAN_LAUNCH.md §2（谁执行、执行前后核对、回退）。发布工具不执行 DDL，必须在 `deploy-prod.sh --schema-reviewed` 之前跑完。
--
-- 来源：线上两台都在 02e0f208（2026-11-25 发布）。表结构差异由下面这条命令生成，DDL 语句原样照抄，没有手写表结构：
--   git show 02e0f208:server/prisma/schema.prisma > /tmp/schema-02e0f208.prisma
--   cd server && npx prisma migrate diff --from-schema-datamodel /tmp/schema-02e0f208.prisma \
--        --to-schema-datamodel prisma/schema.prisma --script            # prisma 5.22.0，main d1e86217
-- 只做了三处机械调整：① 按对线上的影响分成下面三段，各自一个事务；② 段首切到属主 aibuzz、段尾给 junshi_app 授权（照 2026-11-24 那次的做法）；
--   ③ 老表上的两个索引改成 CREATE INDEX CONCURRENTLY IF NOT EXISTS（不挡写入；索引名、列与生成的一致，结构比对认的是同一个索引）。
-- 内容：16 张新表 + 28 个新表索引；4 张老表加可空列（不设默认值，只改表定义，不重写数据）；2 个老表索引。没有 DROP、没有改类型、没有改约束。
-- 另外（不是 migrate diff 生成的，手写的两行数据）：第 1 段末尾显式建开关行 ops-plan、advisor-runtime，enabled=false。
--   不靠「没有行就按默认值」：运营后台的功能开关页不管这两个 key，行只能在这里建；已有的行不动（ON CONFLICT DO NOTHING）。
--   打开时：advisor-runtime 用 server/scripts/advisorEnable.ts；ops-plan 见 docs/OPS_PLAN_LAUNCH.md §6。
-- pgvector.sql 不变；向量列不归 Prisma 管，这份 SQL 不碰。
--
-- 执行账号：临时迁移账号（执行完删除），要能 SET ROLE aibuzz（aibuzz 是现有表的属主；改老表、建索引都要属主身份）。
--   psql "host=<RDS> port=5432 dbname=junshi_prod user=<临时迁移账号> sslmode=require" -v ON_ERROR_STOP=1 -f deploy/sql/2026-12-12-ops-plan-advisor.sql
-- 执行前：RDS 控制台确认最近一次全量快照成功、日志备份开着；跑下面「第 0 段」的只读检查（脚本开头自动跑，不过就停，什么都没改）。
-- 时间：第 1 段对线上零影响；第 2 段要给四张老表各拿一下排他锁（只改定义，毫秒级），会排在这几张表上正在跑的长事务后面——设了 lock_timeout 5 秒，
--   拿不到锁就整段回滚、什么都没改，挑低峰重跑这一段即可；第 3 段不挡读写，大表会慢一些。
-- 中途失败：每段各自原子。第 1 段成功、第 2 段失败时，从第 2 段重跑（第 1 段再跑会因表已存在报错，属正常，不要用 IF NOT EXISTS 硬跑）。
--   第 3 段的 CONCURRENTLY 失败会留下 INVALID 索引：先 DROP INDEX CONCURRENTLY 那个名字再重跑第 3 段。
-- 执行后：跑文件末尾「第 4 段」的只读核对；然后在发布机 `bash scripts/deploy-prod.sh --plan` / `--schema-reviewed`，结构比对必须过。
-- 回退：旧代码（02e0f208）不读这些新表和新列，留着不影响回退发布；真要拆，先下线新代码并导出数据，再 DROP 新表、DROP COLUMN 新列。

\set ON_ERROR_STOP 1

-- ========== 第 0 段：只读检查（不过就停） ==========
DO $$
BEGIN
  IF current_database() <> 'junshi_prod' THEN RAISE EXCEPTION '连错库了：%', current_database(); END IF;
  IF NOT pg_has_role(current_user, 'aibuzz', 'SET') THEN RAISE EXCEPTION '当前账号 % 不能 SET ROLE aibuzz', current_user; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'junshi_app') THEN RAISE EXCEPTION '没有 junshi_app 角色'; END IF;
  IF NOT has_schema_privilege('aibuzz', 'public', 'CREATE') THEN RAISE EXCEPTION 'aibuzz 在 public 下不能建表'; END IF;
  IF (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.casefile_order'::regclass) <> 'aibuzz' THEN
    RAISE EXCEPTION '老表属主不是 aibuzz，和预期不符，先查清再跑';
  END IF;
  IF EXISTS (SELECT 1 FROM feature_flag WHERE id IN ('ops-plan', 'advisor-runtime') AND enabled) THEN
    RAISE EXCEPTION '开关行 ops-plan / advisor-runtime 已存在且是开着的（02e0f208 的代码里没有这两个开关），先查清是谁建的';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('ops_plan_grant', 'ops_advisor_setting', 'ops_upcoming_pause', 'ops_plan_outbox', 'advisor_message', 'advisor_task', 'advisor_memorial', 'advisor_presence', 'advisor_reader', 'advisor_feedback', 'ops_plan_receipt', 'ops_post_metric', 'ops_biz_metric', 'ops_biz_import', 'ops_metric_recognition', 'ops_plan_week_review')) THEN
    RAISE EXCEPTION '已有同名新表（第 1 段跑过？），按文件头「中途失败」处理';
  END IF;
END $$;
-- 老表现在多大（第 2、3 段的参考）
SELECT relname, n_live_tup, pg_size_pretty(pg_total_relation_size(relid)) AS total
  FROM pg_stat_user_tables WHERE relname IN ('user_journey', 'session', 'memory', 'casefile_order') ORDER BY relname;

-- ========== 第 1 段：16 张新表和它们的索引、两个关着的开关行（线上代码不读，零影响） ==========
BEGIN;
SET LOCAL ROLE aibuzz;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "ops_plan_grant" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "orderNo" TEXT NOT NULL,
    "openingId" TEXT NOT NULL DEFAULT '',
    "identityUid" TEXT NOT NULL,
    "planId" TEXT NOT NULL DEFAULT '',
    "planKind" TEXT NOT NULL DEFAULT '',
    "versionId" TEXT NOT NULL DEFAULT '',
    "planVersion" INTEGER NOT NULL DEFAULT 0,
    "planName" TEXT NOT NULL DEFAULT '',
    "amount" INTEGER,
    "settingsJson" JSONB,
    "settingsRevision" INTEGER NOT NULL DEFAULT 0,
    "settingsAt" TIMESTAMP(3),
    "startAt" TIMESTAMP(3),
    "endAt" TIMESTAMP(3),
    "contentCount" INTEGER NOT NULL DEFAULT 0,
    "revisionsPerItem" INTEGER NOT NULL DEFAULT 0,
    "snapshotJson" JSONB,
    "requestHash" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "userId" TEXT,
    "tenantId" TEXT,
    "casefileId" TEXT,
    "scheduledCount" INTEGER NOT NULL DEFAULT 0,
    "revokeReason" TEXT,
    "topicGenDate" TEXT,
    "topicGenCount" INTEGER NOT NULL DEFAULT 0,
    "topicAutoJson" JSONB,
    "recognizeDate" TEXT,
    "recognizeCount" INTEGER NOT NULL DEFAULT 0,
    "commentDate" TEXT,
    "commentCount" INTEGER NOT NULL DEFAULT 0,
    "chatDate" TEXT,
    "chatCount" INTEGER NOT NULL DEFAULT 0,
    "appliedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ops_plan_grant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_advisor_setting" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "advisorKey" TEXT NOT NULL,
    "cadence" TEXT NOT NULL DEFAULT 'daily',
    "grantsJson" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ops_advisor_setting_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_upcoming_pause" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "itemKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_upcoming_pause_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_plan_outbox" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "week" INTEGER,
    "requestId" TEXT NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "resultJson" JSONB,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_plan_outbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "advisor_message" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "from" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "taskId" TEXT,
    "metaJson" JSONB,
    "rev" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "advisor_message_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "advisor_task" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "advisor" TEXT NOT NULL,
    "orderId" TEXT,
    "sourceSeq" INTEGER,
    "title" TEXT NOT NULL,
    "briefJson" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "workflowId" TEXT NOT NULL,
    "resultText" TEXT,
    "error" TEXT,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "inputTokens" INTEGER NOT NULL DEFAULT 0,
    "outputTokens" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "advisor_task_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "advisor_memorial" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "callId" TEXT NOT NULL,
    "advisor" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    "orderId" TEXT,
    "argsJson" JSONB NOT NULL,
    "summary" TEXT NOT NULL,
    "itemHash" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "advisor_memorial_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "advisor_presence" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "workflowId" TEXT NOT NULL,
    "advisor" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "taskId" TEXT,
    "since" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "advisor_presence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "advisor_reader" (
    "grantId" TEXT NOT NULL,
    "readSeq" INTEGER NOT NULL DEFAULT 0,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "advisor_reader_pkey" PRIMARY KEY ("grantId")
);

-- CreateTable
CREATE TABLE "advisor_feedback" (
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "value" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "advisor_feedback_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_plan_receipt" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "receiptId" TEXT NOT NULL,
    "grantId" TEXT,
    "taskId" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "payloadJson" JSONB NOT NULL,
    "requestHash" TEXT NOT NULL,
    "applied" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_plan_receipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_post_metric" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "scope" TEXT NOT NULL DEFAULT 'post',
    "taskId" TEXT,
    "week" INTEGER,
    "platform" TEXT NOT NULL,
    "metricsJson" JSONB NOT NULL,
    "source" TEXT NOT NULL,
    "recognitionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_post_metric_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_biz_metric" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "value" DOUBLE PRECISION NOT NULL,
    "status" TEXT NOT NULL,
    "sourceKind" TEXT NOT NULL,
    "sourceRef" TEXT,
    "confirmedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_biz_metric_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_biz_import" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileKey" TEXT NOT NULL,
    "fileType" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'processing',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "resultJson" JSONB,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ops_biz_import_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_metric_recognition" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "taskId" TEXT,
    "imageKey" TEXT NOT NULL,
    "platform" TEXT,
    "period" TEXT,
    "fieldsJson" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ops_metric_recognition_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_plan_week_review" (
    "funnelJson" JSONB,
    "id" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "week" INTEGER NOT NULL,
    "startDate" TEXT NOT NULL,
    "endDate" TEXT NOT NULL,
    "followers" INTEGER,
    "judgmentsJson" JSONB,
    "adjustmentsJson" JSONB,
    "appliedJson" JSONB NOT NULL DEFAULT '[]',
    "generatedAt" TIMESTAMP(3),
    "genDate" TEXT,
    "genCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ops_plan_week_review_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ops_plan_grant_identityUid_status_idx" ON "ops_plan_grant"("identityUid", "status");
-- CreateIndex
CREATE INDEX "ops_plan_grant_userId_status_idx" ON "ops_plan_grant"("userId", "status");
-- CreateIndex
CREATE UNIQUE INDEX "ops_plan_grant_source_orderNo_key" ON "ops_plan_grant"("source", "orderNo");
-- CreateIndex
CREATE UNIQUE INDEX "ops_advisor_setting_grantId_advisorKey_key" ON "ops_advisor_setting"("grantId", "advisorKey");
-- CreateIndex
CREATE UNIQUE INDEX "ops_upcoming_pause_grantId_itemKey_key" ON "ops_upcoming_pause"("grantId", "itemKey");
-- CreateIndex
CREATE UNIQUE INDEX "ops_plan_outbox_requestId_key" ON "ops_plan_outbox"("requestId");
-- CreateIndex
CREATE INDEX "ops_plan_outbox_status_nextAttemptAt_idx" ON "ops_plan_outbox"("status", "nextAttemptAt");
-- CreateIndex
CREATE INDEX "ops_plan_outbox_grantId_idx" ON "ops_plan_outbox"("grantId");
-- CreateIndex
CREATE INDEX "advisor_message_grantId_rev_idx" ON "advisor_message"("grantId", "rev");
-- CreateIndex
CREATE UNIQUE INDEX "advisor_message_grantId_seq_key" ON "advisor_message"("grantId", "seq");
-- CreateIndex
CREATE UNIQUE INDEX "advisor_message_grantId_dedupeKey_key" ON "advisor_message"("grantId", "dedupeKey");
-- CreateIndex
CREATE UNIQUE INDEX "advisor_task_workflowId_key" ON "advisor_task"("workflowId");
-- CreateIndex
CREATE INDEX "advisor_task_grantId_createdAt_idx" ON "advisor_task"("grantId", "createdAt");
-- CreateIndex
CREATE UNIQUE INDEX "advisor_task_grantId_dedupeKey_key" ON "advisor_task"("grantId", "dedupeKey");
-- CreateIndex
CREATE INDEX "advisor_memorial_grantId_status_idx" ON "advisor_memorial"("grantId", "status");
-- CreateIndex
CREATE UNIQUE INDEX "advisor_memorial_workflowId_callId_key" ON "advisor_memorial"("workflowId", "callId");
-- CreateIndex
CREATE UNIQUE INDEX "advisor_presence_workflowId_key" ON "advisor_presence"("workflowId");
-- CreateIndex
CREATE INDEX "advisor_presence_grantId_idx" ON "advisor_presence"("grantId");
-- CreateIndex
CREATE UNIQUE INDEX "advisor_feedback_grantId_seq_key" ON "advisor_feedback"("grantId", "seq");
-- CreateIndex
CREATE INDEX "ops_plan_receipt_taskId_idx" ON "ops_plan_receipt"("taskId");
-- CreateIndex
CREATE UNIQUE INDEX "ops_plan_receipt_source_receiptId_key" ON "ops_plan_receipt"("source", "receiptId");
-- CreateIndex
CREATE INDEX "ops_post_metric_taskId_platform_createdAt_idx" ON "ops_post_metric"("taskId", "platform", "createdAt");
-- CreateIndex
CREATE INDEX "ops_post_metric_grantId_week_idx" ON "ops_post_metric"("grantId", "week");
-- CreateIndex
CREATE INDEX "ops_biz_metric_userId_key_createdAt_idx" ON "ops_biz_metric"("userId", "key", "createdAt");
-- CreateIndex
CREATE INDEX "ops_biz_import_userId_createdAt_idx" ON "ops_biz_import"("userId", "createdAt");
-- CreateIndex
CREATE INDEX "ops_biz_import_status_updatedAt_idx" ON "ops_biz_import"("status", "updatedAt");
-- CreateIndex
CREATE INDEX "ops_metric_recognition_grantId_idx" ON "ops_metric_recognition"("grantId");
-- CreateIndex
CREATE UNIQUE INDEX "ops_plan_week_review_grantId_week_key" ON "ops_plan_week_review"("grantId", "week");

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  "ops_plan_grant",
  "ops_advisor_setting",
  "ops_upcoming_pause",
  "ops_plan_outbox",
  "advisor_message",
  "advisor_task",
  "advisor_memorial",
  "advisor_presence",
  "advisor_reader",
  "advisor_feedback",
  "ops_plan_receipt",
  "ops_post_metric",
  "ops_biz_metric",
  "ops_biz_import",
  "ops_metric_recognition",
  "ops_plan_week_review"
  TO junshi_app;

-- 开关行：显式关着（已有的行不动）
INSERT INTO feature_flag (id, enabled, "updatedAt") VALUES
  ('ops-plan', false, now() AT TIME ZONE 'UTC'),
  ('advisor-runtime', false, now() AT TIME ZONE 'UTC')
ON CONFLICT (id) DO NOTHING;
COMMIT;

-- ========== 第 2 段：四张老表加可空列（拿一下排他锁，挑低峰；拿不到锁 5 秒后回滚，可重跑） ==========
BEGIN;
SET LOCAL ROLE aibuzz;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "user_journey" ADD COLUMN     "bizOnboardingJson" JSONB,
ADD COLUMN     "opsDiagnosisJson" JSONB;

-- AlterTable
ALTER TABLE "session" ADD COLUMN     "opsGrantId" TEXT;

-- AlterTable
ALTER TABLE "memory" ADD COLUMN     "confirmedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "casefile_order" ADD COLUMN     "contentType" TEXT,
ADD COLUMN     "opsAdjustJson" JSONB,
ADD COLUMN     "opsCommentJson" JSONB,
ADD COLUMN     "opsGrantId" TEXT,
ADD COLUMN     "opsMaterial" TEXT,
ADD COLUMN     "opsMetricsJson" JSONB,
ADD COLUMN     "opsProductionJson" JSONB,
ADD COLUMN     "opsPublishTime" TEXT,
ADD COLUMN     "opsRegisteredHash" TEXT,
ADD COLUMN     "opsStartedAt" TIMESTAMP(3),
ADD COLUMN     "opsStatus" TEXT,
ADD COLUMN     "opsStatusAt" TIMESTAMP(3),
ADD COLUMN     "opsSwappedAt" TIMESTAMP(3),
ADD COLUMN     "opsTopicJson" JSONB,
ADD COLUMN     "stageIndex" INTEGER;
COMMIT;

-- ========== 第 3 段：老表上的两个索引（CONCURRENTLY，不能放事务里，不挡读写） ==========
SET ROLE aibuzz;
SET lock_timeout = '5s';
-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "session_opsGrantId_idx" ON "session"("opsGrantId");
-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "casefile_order_opsGrantId_idx" ON "casefile_order"("opsGrantId");
RESET lock_timeout;
RESET ROLE;

-- ========== 第 4 段：执行后只读核对 ==========
-- 两个开关行都在、都是关的（应 2 行，enabled 都是 f）
SELECT id, enabled FROM feature_flag WHERE id IN ('ops-plan', 'advisor-runtime') ORDER BY id;
-- 16 张新表都在、属主 aibuzz，junshi_app 有读写（四列应全是 t）
SELECT c.relname, pg_get_userbyid(c.relowner) AS owner,
       has_table_privilege('junshi_app', c.oid, 'SELECT') AS sel, has_table_privilege('junshi_app', c.oid, 'INSERT') AS ins,
       has_table_privilege('junshi_app', c.oid, 'UPDATE') AS upd, has_table_privilege('junshi_app', c.oid, 'DELETE') AS del
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname IN ('ops_plan_grant', 'ops_advisor_setting', 'ops_upcoming_pause', 'ops_plan_outbox', 'advisor_message', 'advisor_task', 'advisor_memorial', 'advisor_presence', 'advisor_reader', 'advisor_feedback', 'ops_plan_receipt', 'ops_post_metric', 'ops_biz_metric', 'ops_biz_import', 'ops_metric_recognition', 'ops_plan_week_review')
 ORDER BY c.relname;
-- 老表新列（应 4 行：casefile_order 15、memory 1、session 1、user_journey 2，共 19 列）
SELECT table_name, count(*) FROM information_schema.columns
 WHERE table_schema = 'public' AND (table_name, column_name) IN (
   ('user_journey','bizOnboardingJson'), ('user_journey','opsDiagnosisJson'), ('session','opsGrantId'), ('memory','confirmedAt'),
   ('casefile_order','contentType'), ('casefile_order','opsAdjustJson'), ('casefile_order','opsCommentJson'), ('casefile_order','opsGrantId'),
   ('casefile_order','opsMaterial'), ('casefile_order','opsMetricsJson'), ('casefile_order','opsProductionJson'), ('casefile_order','opsPublishTime'),
   ('casefile_order','opsRegisteredHash'), ('casefile_order','opsStartedAt'), ('casefile_order','opsStatus'), ('casefile_order','opsStatusAt'),
   ('casefile_order','opsSwappedAt'), ('casefile_order','opsTopicJson'), ('casefile_order','stageIndex'))
 GROUP BY table_name ORDER BY table_name;
-- 两个老表索引有效（indisvalid 应为 t；f 就按文件头处理）
SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
 WHERE c.relname IN ('session_opsGrantId_idx', 'casefile_order_opsGrantId_idx');
