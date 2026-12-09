// 运营方案 · 任务状态（第三段）：声量AI 的制作回执、没传素材就顺延。
// 契约 docs/OPS_PLAN_SEGMENT3_CONTRACT.md §4.3、§5；回执照声量AI ops-plan-system-design.md §14。
// - 同一个 productionId 只认 seq 最大的那条；(source, productionId, seq) 重放回同一结果，同号不同内容 409。
// - 任务换了一次新的制作（productionId 不同）：按 at 判断谁新。
// - 开始制作以后（状态不在 scheduled / awaiting_material），任务不再被周调整、顺延改动（opsStartedAt）。
// - rejected：用户退回，补一条新任务（新 id）进计划；撤销退回时，补进来的那条还没开始制作就删掉。
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { OpsPlanReceiptResult } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { isFeatureEnabled } from './featureFlag.js';
import { OPS_OPEN_STATUSES, OPS_SHOOT_DEADLINE_HOUR, OPS_TASK_STATUSES, type OpsTaskStatusKey } from '../data/opsPlan.js';
import { OPS_GRANT_SOURCES, OpsPlanError, ORDER_SELECT, opsGrantHash, statusOf, swapCandidates } from './opsPlanGrant.js';
import { addDays, findSwap } from './opsSchedule.js';
import { shanghaiClock } from './opsTopics.js';

const idStr = z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,64}$/, '只能是 1-64 位字母、数字或 _ . : -');

export const productionSchema = z.object({
  source: z.enum(OPS_GRANT_SOURCES),
  orderNo: idStr,
  openingId: idStr,
  identityUid: z.string().trim().min(1).max(128),
  taskId: z.string().trim().min(1).max(64),
  productionId: idStr,
  seq: z.number().int().min(0).max(2_000_000_000),
  status: z.enum(OPS_TASK_STATUSES),
  revisionsUsed: z.number().int().min(0).max(99).nullish(),
  revisionsPerItem: z.number().int().min(0).max(99).nullish(),
  publishedUrl: z.string().url().max(500).nullish(),
  at: z.string().datetime({ offset: true }),
});
export type ProductionInput = z.infer<typeof productionSchema>;
type ProductionState = { productionId: string; seq: number; revisionsUsed: number | null; revisionsPerItem: number | null; publishedUrl: string | null };

const isOpenStatus = (s: OpsTaskStatusKey) => OPS_OPEN_STATUSES.includes(s);

export async function recordProduction(input: ProductionInput, rawBody: unknown): Promise<OpsPlanReceiptResult> {
  const hash = opsGrantHash(rawBody);
  const at = new Date(input.at);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsprod:${input.source}:${input.productionId}`}))`;
    const seen = await tx.opsPlanReceipt.findUnique({ where: { source_productionId_seq: { source: input.source, productionId: input.productionId, seq: input.seq } } });
    if (seen) {
      if (seen.requestHash !== hash) throw new OpsPlanError('同一个制作的同一个序号内容不同', 409, 'OPS_PLAN_RECEIPT_CONFLICT');
      const task = await tx.casefileOrder.findUnique({ where: { id: seen.taskId }, select: { opsStatus: true } });
      const replacement = await tx.casefileOrder.findFirst({ where: { opsReplacesId: seen.taskId }, select: { id: true } });
      return { status: 'recorded', taskStatus: task ? statusOf(task) : input.status, ...(seen.applied ? {} : { stale: true }), replacementTaskId: replacement?.id ?? null };
    }
    const grant = await tx.opsPlanGrant.findUnique({ where: { source_orderNo: { source: input.source, orderNo: input.orderNo } } });
    if (grant && (grant.identityUid !== input.identityUid || (grant.openingId && grant.openingId !== input.openingId))) {
      throw new OpsPlanError('这笔开通的用户或开通号对不上', 409, 'OPS_PLAN_RECEIPT_MISMATCH');
    }
    const found = grant ? await tx.casefileOrder.findFirst({ where: { id: input.taskId, opsGrantId: grant.id }, select: { id: true } }) : null;
    if (!grant || !found) throw new OpsPlanError('没有这条任务', 404, 'OPS_PLAN_TASK_NOT_FOUND');
    // 同一条任务的回执串行：判先后和写状态之间不被另一条回执插进来。
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opstask:${found.id}`}))`;
    const cur = (await tx.casefileOrder.findUnique({ where: { id: found.id } }))!;
    const prod = cur.opsProductionJson as ProductionState | null;
    const applied = !prod ? true
      : prod.productionId === input.productionId ? input.seq > prod.seq
      : !cur.opsStatusAt || at.getTime() >= cur.opsStatusAt.getTime();
    const prev = statusOf(cur);
    let taskStatus = prev;
    let replacementTaskId: string | null = null;
    if (applied) {
      taskStatus = input.status;
      const data: Prisma.CasefileOrderUpdateInput = {
        opsStatus: taskStatus, opsStatusAt: at,
        opsProductionJson: { productionId: input.productionId, seq: input.seq, revisionsUsed: input.revisionsUsed ?? null, revisionsPerItem: input.revisionsPerItem ?? null, publishedUrl: input.publishedUrl ?? null },
      };
      if (isOpenStatus(taskStatus)) data.opsStartedAt = null;
      else if (!cur.opsStartedAt) data.opsStartedAt = at;
      if (taskStatus === 'published') { data.done = true; data.doneAt = at; }
      else if (prev === 'published') { data.done = false; data.doneAt = null; }   // 撤销「已发布」
      await tx.casefileOrder.update({ where: { id: cur.id }, data });

      const existing = await tx.casefileOrder.findFirst({ where: { opsReplacesId: cur.id }, select: ORDER_SELECT });
      if (taskStatus === 'rejected' && !existing) {
        // 退回：补一条同类型、同阶段、同素材的新任务，选题等下一轮重出。日期不早于今天。
        const today = dateKey(now());
        const created = await tx.casefileOrder.create({
          data: {
            tenantId: cur.tenantId, userId: cur.userId, casefileId: cur.casefileId, date: cur.date < today ? today : cur.date,
            text: cur.text, fromAgent: cur.fromAgent, tag: cur.tag, actionType: cur.actionType,
            opsGrantId: cur.opsGrantId, contentType: cur.contentType, stageIndex: cur.stageIndex,
            opsMaterial: cur.opsMaterial, opsStatus: 'scheduled', opsReplacesId: cur.id,
          },
          select: { id: true },
        });
        replacementTaskId = created.id;
      } else if (prev === 'rejected' && taskStatus !== 'rejected' && existing) {
        // 撤销退回：补进来的那条还没开始制作就删掉；已经在做的留着。
        if (!existing.opsStartedAt && isOpenStatus(statusOf(existing)) && !existing.opsProductionJson) {
          await tx.casefileOrder.delete({ where: { id: existing.id } });
        } else replacementTaskId = existing.id;
      } else replacementTaskId = existing?.id ?? null;
    } else {
      replacementTaskId = (await tx.casefileOrder.findFirst({ where: { opsReplacesId: cur.id }, select: { id: true } }))?.id ?? null;
    }
    await tx.opsPlanReceipt.create({
      data: {
        source: input.source, productionId: input.productionId, seq: input.seq, grantId: grant.id, taskId: cur.id, status: input.status, at,
        payloadJson: input as unknown as Prisma.InputJsonValue, requestHash: hash, applied,
      },
    });
    return { status: 'recorded', taskStatus, ...(applied ? {} : { stale: true }), replacementTaskId };
  });
}

// —— 没传素材就顺延 ——

/** 截止时间已过：发布日前一天北京时间 20:00。 */
export function deadlinePassed(taskDate: string, clock: { date: string; hour: number }): boolean {
  const dayBefore = addDays(taskDate, -1);
  return clock.date > dayBefore || (clock.date === dayBefore && clock.hour >= OPS_SHOOT_DEADLINE_HOUR);
}

/**
 * 到截止时间还没开始制作的 shoot 任务，和同阶段里日期在它之后、最近的一条 ai 未开始任务对调日期。
 * 每条只顺延一次；找不到可对调的不动。只看今天及以后的任务（过去的不再挪）。
 */
export async function scanOpsSwaps(): Promise<number> {
  if (!(await isFeatureEnabled('ops-plan'))) return 0;
  const clock = shanghaiClock(now());
  const tomorrow = addDays(clock.date, 1);
  const due = await prisma.casefileOrder.findMany({
    where: {
      opsGrantId: { not: null }, opsMaterial: 'shoot', opsStartedAt: null, opsSwappedAt: null, done: false,
      date: { gte: clock.date, lte: tomorrow }, OR: [{ opsStatus: null }, { opsStatus: { in: OPS_OPEN_STATUSES } }],
    },
    select: { id: true, opsGrantId: true, date: true },
    take: 500,
  });
  let swapped = 0;
  for (const d of due) {
    if (!deadlinePassed(d.date, clock)) continue;
    const ok = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsswap:${d.opsGrantId}`}))`;
      const grant = await tx.opsPlanGrant.findUnique({ where: { id: d.opsGrantId! }, select: { status: true, tenantId: true, userId: true } });
      if (grant?.status !== 'active') return false;
      const rows = await tx.casefileOrder.findMany({ where: { opsGrantId: d.opsGrantId, date: { gte: clock.date } }, select: ORDER_SELECT });
      const all = swapCandidates(rows);
      const me = all.find((c) => c.id === d.id);
      const other = me ? findSwap(me, all) : null;
      if (!me || !other) return false;
      await tx.casefileOrder.update({ where: { id: me.id }, data: { date: other.date, opsSwappedAt: now() } });
      await tx.casefileOrder.update({ where: { id: other.id }, data: { date: me.date } });
      await tx.auditLog.create({
        data: {
          tenantId: grant.tenantId!, userId: grant.userId, action: 'system.opsplan.swap',
          payloadJson: { grantId: d.opsGrantId, postponed: { taskId: me.id, from: me.date, to: other.date }, pulledForward: { taskId: other.id, from: other.date, to: me.date } },
        },
      });
      return true;
    });
    if (ok) swapped += 1;
  }
  return swapped;
}

