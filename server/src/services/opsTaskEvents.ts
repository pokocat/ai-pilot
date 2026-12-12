// 运营方案 · 任务状态（第三段）：声量AI 的制作回执、没传素材就顺延。
// 契约 docs/OPS_PLAN_SEGMENT3_CONTRACT.md §4.3、§5；回执与声量AI ops-plan-system-design.md §14.4 一致。
// - 防重 (source, receiptId)：同号同内容返回第一次的结果，同号不同内容 409。
// - 先后按回执的 at 判断：比任务当前状态旧的只存档、不改状态；撤销（待发布→待确认、已发布→待发布）是更晚的回执，照改。
// - 开始制作以后，任务不再被周调整、顺延改动（opsStartedAt）；退回清掉选题，同一个任务重出。
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { OpsPlanReceiptResult } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now } from './clock.js';
import { isFeatureEnabled } from './featureFlag.js';
import { OPS_OPEN_STATUSES, OPS_RECEIPT_EVENTS, OPS_SHOOT_DEADLINE_HOUR, OPS_STATUS_BY_EVENT } from '../data/opsPlan.js';
import { OPS_GRANT_SOURCES, OpsPlanError, ORDER_SELECT, opsGrantHash, statusOf, swapCandidates } from './opsPlanGrant.js';
import { addDays, findSwap } from './opsSchedule.js';
import { shanghaiClock } from './opsTopics.js';
import { queueRegistrationsQuietly } from './opsRegister.js';

const idStr = z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,64}$/, '只能是 1-64 位字母、数字或 _ . : -');

export const receiptSchema = z.object({
  source: z.enum(OPS_GRANT_SOURCES),
  receiptId: idStr,
  orderNo: idStr,
  taskId: z.string().trim().min(1).max(64),
  event: z.enum(OPS_RECEIPT_EVENTS),
  at: z.string().datetime({ offset: true }),
  workId: z.string().max(64).nullish(),
  revisionsLeft: z.number().int().min(0).max(99).nullish(),
  channels: z.array(z.string().max(20)).max(10).nullish(),
  /**
   * 只加不改：produced 可带 plan_adjusted = 计划调整后把已做好的内容放回待确认（第三段契约 §6）；
   * production_started 也可带 plan_adjusted = 计划调整换题、正在按新选题重做（2026-12-10 声量AI 加，照常记进 production.reason）；
   * revision_failed = 用户提的修改没做成，回到上一版待确认，成片没变、修改次数已还回（2026-12-09 声量AI 加）。
   */
  reason: z.enum(['plan_adjusted', 'revision_failed']).nullish(),
});
export type ReceiptInput = z.infer<typeof receiptSchema>;

export async function recordReceipt(input: ReceiptInput, rawBody: unknown): Promise<OpsPlanReceiptResult> {
  const hash = opsGrantHash(rawBody);
  const at = new Date(input.at);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsreceipt:${input.source}:${input.receiptId}`}))`;
    const seen = await tx.opsPlanReceipt.findUnique({ where: { source_receiptId: { source: input.source, receiptId: input.receiptId } } });
    if (seen) {
      if (seen.requestHash !== hash) throw new OpsPlanError('同一个回执号内容不同', 409, 'OPS_PLAN_RECEIPT_CONFLICT');
      const task = await tx.casefileOrder.findUnique({ where: { id: seen.taskId }, select: { opsStatus: true } });
      return { status: 'recorded', taskStatus: task ? statusOf(task) : OPS_STATUS_BY_EVENT[input.event], ...(seen.applied ? {} : { stale: true }) };
    }
    const grant = await tx.opsPlanGrant.findUnique({ where: { source_orderNo: { source: input.source, orderNo: input.orderNo } }, select: { id: true } });
    const task = grant ? await tx.casefileOrder.findFirst({ where: { id: input.taskId, opsGrantId: grant.id }, select: { id: true } }) : null;
    if (!grant || !task) throw new OpsPlanError('没有这条任务', 404, 'OPS_PLAN_TASK_NOT_FOUND');
    // 同一条任务的回执串行：判先后和写状态之间不被另一条回执插进来。
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opstask:${task.id}`}))`;
    const cur = (await tx.casefileOrder.findUnique({ where: { id: task.id }, select: { opsStatus: true, opsStatusAt: true, opsStartedAt: true } }))!;
    const applied = !cur.opsStatusAt || at.getTime() >= cur.opsStatusAt.getTime();
    const prev = statusOf(cur);
    let taskStatus = prev;
    if (applied) {
      taskStatus = OPS_STATUS_BY_EVENT[input.event];
      const data: Prisma.CasefileOrderUpdateInput = {
        opsStatus: taskStatus, opsStatusAt: at,
        opsProductionJson: { workId: input.workId ?? null, revisionsLeft: input.revisionsLeft ?? null, channels: input.channels ?? null, reason: input.reason ?? null },
      };
      if (OPS_OPEN_STATUSES.includes(taskStatus)) {
        // 退回：清掉选题，同一个任务重出，之后可以重新开始制作。
        data.opsTopicJson = Prisma.DbNull;
        data.opsStartedAt = null;
      } else if (!cur.opsStartedAt) {
        // 「开始制作」那条丢了也算开始：后面的状态都说明已经在做。
        data.opsStartedAt = at;
      }
      if (taskStatus === 'published') { data.done = true; data.doneAt = at; }
      else if (prev === 'published') { data.done = false; data.doneAt = null; }   // 撤销「已发布」
      await tx.casefileOrder.update({ where: { id: task.id }, data });
    }
    await tx.opsPlanReceipt.create({
      data: {
        source: input.source, receiptId: input.receiptId, grantId: grant.id, taskId: task.id, event: input.event, at,
        payloadJson: input as unknown as Prisma.InputJsonValue, requestHash: hash, applied,
      },
    });
    return { status: 'recorded', taskStatus, ...(applied ? {} : { stale: true }) };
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
  if (!(await isFeatureEnabled('ops-plan', false))) return 0;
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
    if (ok) {
      swapped += 1;
      // 两条都换了日期（发布时间跟着变）：马上重新登记给声量AI，不等定时（第三段契约 §5.3）。
      await queueRegistrationsQuietly(d.opsGrantId!);
    }
  }
  return swapped;
}

