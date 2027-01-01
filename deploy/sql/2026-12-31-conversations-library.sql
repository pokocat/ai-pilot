-- 军师 · 多段对话（ops_conversation）和资料专区（biz_finding、knowledge_item 新列）的表结构 SQL。
-- 尚未执行（2026-12-31 写好，等发布时用）。发布工具不执行 DDL，必须在 `deploy-prod.sh --schema-reviewed` 之前跑完。
--
-- 来源：`npx prisma migrate diff --from-schema-datamodel <3977f899 的 schema.prisma> --to-schema-datamodel prisma/schema.prisma --script`（prisma 5.22.0），
--   DDL 原样照抄，只做三处机械调整：分段放进事务、段首切属主 aibuzz 并给 junshi_app 授权、老表上的索引改 CONCURRENTLY。
--   线上不在 3977f899 时先重新生成一遍核对，差别以生成的为准。
-- 内容：2 张新表 + 6 个索引 + 1 个外键；3 张老表加 9 列（除 extractAttempts 默认 0 外都可空，PostgreSQL 11 起不重写数据）；2 个老表索引。没有 DROP、没有改类型。
-- 执行账号、快照、低峰、CONCURRENTLY 失败的处理：同 2026-12-12-ops-plan-advisor.sql 文件头。
-- 回退：旧代码不读这些表和列，留着不影响。

\set ON_ERROR_STOP 1

-- ========== 第 0 段：只读检查（不过就停） ==========
DO $$
BEGIN
  IF current_database() <> 'junshi_prod' THEN RAISE EXCEPTION '连错库了：%', current_database(); END IF;
  IF NOT pg_has_role(current_user, 'aibuzz', 'SET') THEN RAISE EXCEPTION '当前账号 % 不能 SET ROLE aibuzz', current_user; END IF;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['knowledge_item', 'advisor_message', 'advisor_task']) AS t
              LEFT JOIN pg_class c ON c.oid = to_regclass('public.' || t) WHERE c.oid IS NULL OR pg_get_userbyid(c.relowner) <> 'aibuzz') THEN
    RAISE EXCEPTION '老表不在或属主不是 aibuzz，先查清再跑';
  END IF;
  IF to_regclass('public.ops_conversation') IS NOT NULL OR to_regclass('public.biz_finding') IS NOT NULL THEN
    RAISE EXCEPTION '已有同名新表（第 1 段跑过？）';
  END IF;
END $$;

-- ========== 第 1 段：老表加列、新表、索引、外键（拿一下排他锁，挑低峰；拿不到锁 5 秒后整段回滚，可重跑） ==========
BEGIN;
SET LOCAL ROLE aibuzz;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "knowledge_item" ADD COLUMN     "errorCode" TEXT,
ADD COLUMN     "extractAt" TIMESTAMP(3),
ADD COLUMN     "extractAttempts" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "extractState" TEXT,
ADD COLUMN     "organizedAt" TIMESTAMP(3),
ADD COLUMN     "origin" TEXT,
ADD COLUMN     "sensitive" TEXT;

-- AlterTable
ALTER TABLE "advisor_message" ADD COLUMN     "conversationId" TEXT;

-- AlterTable
ALTER TABLE "advisor_task" ADD COLUMN     "conversationId" TEXT;

-- CreateTable
CREATE TABLE "biz_finding" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "documentId" TEXT,
    "documentName" TEXT,
    "itemKey" TEXT,
    "groupKey" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "quote" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "factId" TEXT,
    "edited" BOOLEAN NOT NULL DEFAULT false,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "biz_finding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ops_conversation" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "sessionId" TEXT,
    "readSeq" INTEGER NOT NULL DEFAULT 0,
    "lastAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pinnedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ops_conversation_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "biz_finding_tenantId_userId_status_idx" ON "biz_finding"("tenantId", "userId", "status");

-- CreateIndex
CREATE INDEX "biz_finding_documentId_idx" ON "biz_finding"("documentId");

-- CreateIndex
CREATE INDEX "biz_finding_factId_idx" ON "biz_finding"("factId");

-- CreateIndex
CREATE UNIQUE INDEX "ops_conversation_sessionId_key" ON "ops_conversation"("sessionId");

-- CreateIndex
CREATE INDEX "ops_conversation_userId_lastAt_idx" ON "ops_conversation"("userId", "lastAt");

-- CreateIndex
CREATE UNIQUE INDEX "ops_conversation_grantId_key_key" ON "ops_conversation"("grantId", "key");

-- AddForeignKey
ALTER TABLE "biz_finding" ADD CONSTRAINT "biz_finding_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "knowledge_item"("id") ON DELETE SET NULL ON UPDATE CASCADE;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "ops_conversation", "biz_finding" TO junshi_app;
COMMIT;

-- ========== 第 2 段：老表上的索引（CONCURRENTLY，不能放事务里，不挡读写） ==========
SET ROLE aibuzz;
SET lock_timeout = '5s';
-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "knowledge_item_extractState_extractAt_idx" ON "knowledge_item"("extractState", "extractAt");

-- CreateIndex
CREATE INDEX CONCURRENTLY IF NOT EXISTS "advisor_message_grantId_conversationId_seq_idx" ON "advisor_message"("grantId", "conversationId", "seq");
RESET lock_timeout;
RESET ROLE;

-- ========== 第 3 段：执行后只读核对 ==========
-- 2 行，四列权限都是 t
SELECT c.relname, pg_get_userbyid(c.relowner) AS owner,
       has_table_privilege('junshi_app', c.oid, 'SELECT') AS sel, has_table_privilege('junshi_app', c.oid, 'INSERT') AS ins,
       has_table_privilege('junshi_app', c.oid, 'UPDATE') AS upd, has_table_privilege('junshi_app', c.oid, 'DELETE') AS del
  FROM pg_class c WHERE c.oid IN ('public.ops_conversation'::regclass, 'public.biz_finding'::regclass) ORDER BY 1;
-- knowledge_item 7、advisor_message 1、advisor_task 1
SELECT table_name, count(*) FROM information_schema.columns
 WHERE table_schema = 'public' AND (table_name, column_name) IN (
   ('knowledge_item','origin'), ('knowledge_item','extractState'), ('knowledge_item','extractAttempts'), ('knowledge_item','extractAt'),
   ('knowledge_item','organizedAt'), ('knowledge_item','errorCode'), ('knowledge_item','sensitive'),
   ('advisor_message','conversationId'), ('advisor_task','conversationId'))
 GROUP BY table_name ORDER BY table_name;
-- 2 行，indisvalid 都是 t
SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
 WHERE c.relname IN ('knowledge_item_extractState_extractAt_idx', 'advisor_message_grantId_conversationId_seq_idx');
