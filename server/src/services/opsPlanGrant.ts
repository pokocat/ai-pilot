// 运营方案开通（声量AI 付款成功 → 服务间通知军师），第二段。做法照代售套餐 services/externalPlanGrant.ts：
// 同一机器令牌；(source, orderNo) 防重，同编号不同内容 409；用户还没进过军师就挂起，第一次进来时领取。
// 落地 = 把开通时锁定的方案版本快照按代码规则排成每天的任务，写进现有案卷（Casefile / CasefileOrder）。
// 撤销（退款）：不再排、删掉没做完的未来任务，今天及以前的、做完的不动。
// 不改军师套餐：运营方案和军师套餐是两件事。契约 docs/OPS_PLAN_SEGMENT2_CONTRACT.md §3–§5。
import { createHash } from 'node:crypto';
import { Prisma, type OpsPlanGrant } from '@prisma/client';
import { z } from 'zod';
import type {
  OpsContentType,
  OpsPlanGrantRequest,
  OpsPlanGrantSummary,
  OpsPlanGrantView,
  OpsPlanScheduleView,
  OpsPlanStageView,
  OpsPlanTask,
  OpsPlanTodayView,
  OpsPlanVersionSnapshot,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { lockIdentityUid } from './identityState.js';
import { isFeatureEnabled } from './featureFlag.js';
import { PlanGrantError } from './externalPlanGrant.js';
import { addDays, planSchedule, stageRanges } from './opsSchedule.js';
import {
  OPS_CASEFILE_SOURCE, OPS_CONTENT_KEYS, OPS_CONTENT_TYPES, OPS_ORDER_FROM, opsContentLabel, opsOrderTag, opsOrderText,
} from '../data/opsPlan.js';
import { BUSINESS_FORMS } from '../data/businessProfile.js';

export const OPS_GRANT_SOURCES = ['studio'] as const;

/** 新入口总开关：FeatureFlag 行 `ops-plan`，行不存在 = 关。 */
export async function opsPlanEnabled(): Promise<boolean> {
  return isFeatureEnabled('ops-plan', false);
}

export class OpsPlanError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code: string) { super(message); }
}

// —— 请求校验 ——

const num = z.number().finite();
const mixSchema = z.object(Object.fromEntries(OPS_CONTENT_KEYS.map((k) => [k, num.min(0).max(999)])) as Record<OpsContentType, z.ZodNumber>)
  .refine((m) => Object.values(m).reduce((a, b) => a + b, 0) > 0, '配比合计要大于 0');

const snapshotSchema = z.object({
  name: z.string().trim().min(1).max(40),
  cycleDays: num.int().min(0).max(999).nullable().optional().transform((v) => v ?? null),
  businessForms: z.array(z.enum(BUSINESS_FORMS.map((f) => f.key) as [string, ...string[]])).max(6).default([]),
  industries: z.array(z.string().trim().min(1).max(32)).max(14).default([]),
  stages: z.array(z.object({
    name: z.string().trim().min(1).max(20),
    days: num.int().min(1).max(999),
    mix: mixSchema,
    adCapPercent: num.min(0).max(999).nullable().optional().transform((v) => v ?? null),
    metrics: z.array(z.object({ key: z.string().trim().min(1).max(64), threshold: num.min(0).nullable().optional().transform((v) => v ?? null) })).max(8).default([]),
  })).min(1).max(12),
  rules: z.array(z.object({ text: z.string().max(200), scope: z.string().max(32), source: z.string().max(40) })).max(50).default([]),
});

const idStr = z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,64}$/, '只能是 1-64 位字母、数字或 _ . : -');
const PERMISSION = z.enum(['auto', 'confirm', 'off']);

/** 声量AI ops-plan-system-design.md §13.3 的开通请求体。content 里价格、介绍、案例照收不存。 */
export const opsGrantRequestSchema = z.object({
  source: z.enum(OPS_GRANT_SOURCES),
  orderNo: idStr,
  openingId: z.string().trim().max(64).default(''),
  identityUid: z.string().trim().min(1).max(128),
  planId: z.string().trim().min(1).max(64),
  planKind: z.enum(['official', 'creator']).optional(),
  versionId: z.string().trim().max(64).default(''),
  versionNumber: num.int().min(1).max(100_000),
  planName: z.string().trim().min(1).max(60),
  startsAt: z.string().datetime({ offset: true }),
  expiresAt: z.string().datetime({ offset: true }),
  quota: z.object({ contentCount: num.int().min(1).max(2000), revisionsPerItem: num.int().min(0).max(99) }),
  settings: z.object({
    reminderTime: z.string().regex(/^\d{2}:\d{2}$/).nullish(),
    permissions: z.record(z.string().max(40), PERMISSION).default({}),
  }).nullish(),
  amount: num.int().min(0).nullish(),
  content: snapshotSchema,
}).refine((r) => new Date(r.expiresAt) > new Date(r.startsAt), 'expiresAt 要晚于 startsAt');

export const opsRevokeSchema = z.object({
  source: z.enum(OPS_GRANT_SOURCES),
  orderNo: idStr,
  openingId: z.string().trim().max(64).nullish(),
  identityUid: z.string().trim().max(128).nullish(),
  reason: z.string().trim().max(200).nullish(),
  revokedAt: z.string().datetime({ offset: true }).nullish(),
});

type GrantInput = z.infer<typeof opsGrantRequestSchema>;

/** 键排好序再哈希：同一份内容不论字段顺序都得同一个值。 */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}
/** 对原始请求体算（不是解析后的）：声量AI 重发同一份请求体，介绍、案例改了也算内容不同。 */
export function opsGrantHash(rawBody: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(rawBody))).digest('hex');
}

// —— 视图 ——

export function opsGrantView(row: OpsPlanGrant): OpsPlanGrantView {
  return {
    grantId: row.id, source: row.source as 'studio', orderNo: row.orderNo, identityUid: row.identityUid,
    planId: row.planId, planVersion: row.planVersion, planName: row.planName,
    status: row.status === 'active' ? 'applied' : row.status as OpsPlanGrantView['status'],
    openingId: row.openingId, versionId: row.versionId,
    startAt: row.startAt?.toISOString() ?? null, endAt: row.endAt?.toISOString() ?? null,
    contentCount: row.contentCount, scheduledCount: row.scheduledCount,
    createdAt: row.createdAt.toISOString(), appliedAt: row.appliedAt?.toISOString() ?? null, revokedAt: row.revokedAt?.toISOString() ?? null,
  };
}

// —— 落地：排任务 ——

function snapshotOf(row: OpsPlanGrant): OpsPlanVersionSnapshot {
  return row.snapshotJson as unknown as OpsPlanVersionSnapshot;
}

async function applyInTx(tx: Prisma.TransactionClient, grant: OpsPlanGrant, user: { id: string; tenantId: string }): Promise<OpsPlanGrant> {
  const snapshot = snapshotOf(grant);
  const startDate = dateKey(grant.startAt!);
  const { tasks } = planSchedule(snapshot, grant.contentCount, startDate);
  const existing = await tx.casefile.findFirst({ where: { userId: user.id, tenantId: user.tenantId, status: 'active' }, orderBy: { updatedAt: 'desc' }, select: { id: true } });
  const casefileId = existing?.id ?? (await tx.casefile.create({
    data: { tenantId: user.tenantId, userId: user.id, title: grant.planName.slice(0, 60), sourceAgent: OPS_CASEFILE_SOURCE, risksJson: [] },
    select: { id: true },
  })).id;
  await tx.casefileOrder.createMany({
    data: tasks.map((t) => ({
      tenantId: user.tenantId, userId: user.id, casefileId, date: t.date,
      text: opsOrderText(snapshot.stages[t.stageIndex].name, t.contentType),
      fromAgent: OPS_ORDER_FROM, tag: opsOrderTag(t.contentType), actionType: 'none',
      opsGrantId: grant.id, contentType: t.contentType, stageIndex: t.stageIndex,
    })),
  });
  await tx.auditLog.create({
    data: {
      tenantId: user.tenantId, userId: user.id, action: 'external.opsplan.grant',
      payloadJson: { source: grant.source, orderNo: grant.orderNo, grantId: grant.id, planId: grant.planId, planVersion: grant.planVersion, scheduled: tasks.length },
    },
  });
  return tx.opsPlanGrant.update({
    where: { id: grant.id },
    data: { status: 'active', userId: user.id, tenantId: user.tenantId, casefileId, scheduledCount: tasks.length, appliedAt: now() },
  });
}

async function liveUserByUid(tx: Prisma.TransactionClient, uid: string) {
  return tx.user.findUnique({ where: { identityUid: uid }, select: { id: true, tenantId: true, deletedAt: true } });
}

const lockGrant = (tx: Prisma.TransactionClient, source: string, orderNo: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsgrant:${source}:${orderNo}`}))`;

function isUniqueConflict(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** 开通（或重放）。row.status：active 200 / pending 202 / revoked 200（撤销先到）。 */
export async function createOrReplayOpsGrant(input: GrantInput, rawBody: unknown): Promise<{ row: OpsPlanGrant; replay: boolean }> {
  const requestHash = opsGrantHash(rawBody);
  const fields = {
    identityUid: input.identityUid, openingId: input.openingId, planId: input.planId, planKind: input.planKind ?? '',
    versionId: input.versionId, planVersion: input.versionNumber, planName: input.planName,
    startAt: new Date(input.startsAt), endAt: new Date(input.expiresAt), contentCount: input.quota.contentCount,
    revisionsPerItem: input.quota.revisionsPerItem, snapshotJson: input.content as unknown as Prisma.InputJsonValue,
    settingsJson: (input.settings ?? Prisma.DbNull) as Prisma.InputJsonValue | typeof Prisma.DbNull,
    amount: input.amount ?? null, requestHash,
  };
  const run = () => prisma.$transaction(async (tx) => {
    await lockGrant(tx, input.source, input.orderNo);
    const existing = await tx.opsPlanGrant.findUnique({ where: { source_orderNo: { source: input.source, orderNo: input.orderNo } } });
    // 撤销先到留下的占位：补上内容，保持撤销，不排任务。
    if (existing && !existing.requestHash) {
      return { row: await tx.opsPlanGrant.update({ where: { id: existing.id }, data: fields }), replay: true };
    }
    if (existing && existing.requestHash !== requestHash) {
      throw new PlanGrantError('同一订单号已用不同内容通知过', 409, 'OPS_PLAN_ORDER_CONFLICT');
    }
    await lockIdentityUid(tx, input.identityUid);
    const subject = await tx.identitySubject.findUnique({ where: { uid: input.identityUid } });
    if (subject && subject.status !== 'ACTIVE') throw new PlanGrantError('该账号已停用', 422, 'IDENTITY_ACCOUNT_DISABLED');
    if (existing) {
      if (existing.status !== 'pending') return { row: existing, replay: true };
      const user = await liveUserByUid(tx, input.identityUid);
      return { row: user && !user.deletedAt ? await applyInTx(tx, existing, user) : existing, replay: true };
    }
    const user = await liveUserByUid(tx, input.identityUid);
    if (user?.deletedAt) throw new PlanGrantError('该用户已注销军师账号', 422, 'USER_DELETED');
    // 同一 uid 只能有一份在用的方案（生效中或挂起，且没到期）：续费 / 换方案第三段再定。
    const busy = await tx.opsPlanGrant.findFirst({
      where: { identityUid: input.identityUid, status: { in: ['active', 'pending'] }, endAt: { gt: now() } },
      select: { orderNo: true },
    });
    if (busy) throw new PlanGrantError(`这个账号已有在用的运营方案（订单 ${busy.orderNo}）`, 409, 'OPS_PLAN_ALREADY_ACTIVE');
    const row = await tx.opsPlanGrant.create({ data: { source: input.source, orderNo: input.orderNo, status: 'pending', ...fields } });
    return { row: user ? await applyInTx(tx, row, user) : row, replay: false };
  });
  try {
    return await run();
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    return run();
  }
}

/** 撤销（退款）。没见过的编号记占位；重复撤销原样返回。 */
export async function revokeOpsGrant(input: z.infer<typeof opsRevokeSchema>): Promise<OpsPlanGrant> {
  const run = () => prisma.$transaction(async (tx) => {
    await lockGrant(tx, input.source, input.orderNo);
    const existing = await tx.opsPlanGrant.findUnique({ where: { source_orderNo: { source: input.source, orderNo: input.orderNo } } });
    const at = now();
    if (!existing) {
      return tx.opsPlanGrant.create({
        data: { source: input.source, orderNo: input.orderNo, openingId: input.openingId ?? '', identityUid: input.identityUid ?? '', status: 'revoked', revokedAt: at, revokeReason: input.reason ?? null },
      });
    }
    if (existing.status === 'revoked') return existing;
    let remaining = 0;
    if (existing.status === 'active') {
      const today = dateKey(at);
      await tx.casefileOrder.deleteMany({ where: { opsGrantId: existing.id, done: false, date: { gt: today } } });
      remaining = await tx.casefileOrder.count({ where: { opsGrantId: existing.id } });
      if (existing.userId) {
        await tx.auditLog.create({
          data: {
            tenantId: existing.tenantId, userId: existing.userId, action: 'external.opsplan.revoke',
            payloadJson: { source: existing.source, orderNo: existing.orderNo, grantId: existing.id, kept: remaining, reason: input.reason ?? null },
          },
        });
      }
    }
    return tx.opsPlanGrant.update({
      where: { id: existing.id },
      data: { status: 'revoked', revokedAt: at, revokeReason: input.reason ?? null, scheduledCount: remaining },
    });
  });
  try {
    return await run();
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    return run();
  }
}

export async function findOpsGrant(source: string, orderNo: string) {
  return prisma.opsPlanGrant.findUnique({ where: { source_orderNo: { source, orderNo } } });
}

export async function hasPendingOpsGrant(uid: string): Promise<boolean> {
  return !!await prisma.opsPlanGrant.findFirst({ where: { identityUid: uid, status: 'pending' }, select: { id: true } });
}

/** 领取挂在 uid 上的开通（首登建档 / 网页拉状态时）。返回本次落地的笔数。调用方吞错。 */
export async function claimPendingOpsGrants(uid: string): Promise<number> {
  const pending = await prisma.opsPlanGrant.findMany({ where: { identityUid: uid, status: 'pending' }, orderBy: { createdAt: 'asc' }, select: { id: true, source: true, orderNo: true } });
  let applied = 0;
  for (const p of pending) {
    const row = await prisma.$transaction(async (tx) => {
      await lockGrant(tx, p.source, p.orderNo);
      await lockIdentityUid(tx, uid);
      const grant = await tx.opsPlanGrant.findUnique({ where: { id: p.id } });
      if (!grant || grant.status !== 'pending') return null;
      const user = await liveUserByUid(tx, uid);
      if (!user || user.deletedAt) return null;
      return applyInTx(tx, grant, user);
    });
    if (row?.status === 'active') applied += 1;
  }
  return applied;
}

// —— 用户端读（今天页、计划页） ——

function summaryOf(row: OpsPlanGrant): OpsPlanGrantSummary {
  const snapshot = snapshotOf(row);
  const startDate = dateKey(row.startAt!);
  const total = snapshot.stages.reduce((a, s) => a + s.days, 0);
  return {
    id: row.id, planId: row.planId, planVersion: row.planVersion, planName: row.planName,
    status: row.status === 'revoked' ? 'revoked' : 'active',
    startDate, endDate: row.endAt ? dateKey(new Date(row.endAt.getTime() - 1)) : addDays(startDate, total - 1),
    contentCount: row.contentCount, revisionsPerItem: row.revisionsPerItem,
  };
}

function stageViews(row: OpsPlanGrant, counts: Map<number, number>): OpsPlanStageView[] {
  const snapshot = snapshotOf(row);
  const ranges = stageRanges(snapshot, dateKey(row.startAt!));
  return snapshot.stages.map((s, i) => ({
    index: i, name: s.name, ...ranges[i], mix: s.mix, adCapPercent: s.adCapPercent ?? null,
    metrics: s.metrics ?? [], taskCount: counts.get(i) ?? 0,
  }));
}

type OrderRow = { id: string; date: string; contentType: string | null; stageIndex: number | null; done: boolean };
function taskOf(o: OrderRow, stages: OpsPlanStageView[]): OpsPlanTask {
  const type = (o.contentType ?? 'persona') as OpsContentType;
  const idx = o.stageIndex ?? 0;
  return { id: o.id, date: o.date, contentType: type, contentLabel: opsContentLabel(type), stageIndex: idx, stageName: stages[idx]?.name ?? '', done: o.done };
}

const ORDER_SELECT = { id: true, date: true, contentType: true, stageIndex: true, done: true } as const;
const CONTENT_TYPES = () => OPS_CONTENT_TYPES.map((t) => ({ ...t }));

export async function listUserOpsGrants(user: { id: string; tenantId: string }): Promise<OpsPlanGrantSummary[]> {
  const rows = await prisma.opsPlanGrant.findMany({
    where: { userId: user.id, tenantId: user.tenantId, status: { in: ['active', 'revoked'] } },
    orderBy: [{ appliedAt: 'desc' }, { createdAt: 'desc' }],
  });
  return rows.map(summaryOf);
}

async function stageCounts(grantId: string): Promise<Map<number, number>> {
  const g = await prisma.casefileOrder.groupBy({ by: ['stageIndex'], where: { opsGrantId: grantId }, _count: { _all: true } });
  return new Map(g.map((x) => [x.stageIndex ?? 0, x._count._all]));
}

export async function opsTodayView(user: { id: string; tenantId: string }, extra: { missing: OpsPlanTodayView['missing']; needsBusiness: boolean }): Promise<OpsPlanTodayView | { grant: null }> {
  const row = await prisma.opsPlanGrant.findFirst({
    where: { userId: user.id, tenantId: user.tenantId, status: 'active' },
    orderBy: [{ appliedAt: 'desc' }, { createdAt: 'desc' }],
  });
  if (!row) return { grant: null };
  const today = dateKey(now());
  const grant = summaryOf(row);
  const stages = stageViews(row, await stageCounts(row.id));
  const dayIndex = today < grant.startDate ? 0 : Math.round((Date.parse(today) - Date.parse(grant.startDate)) / 86_400_000) + 1;
  const stageIdx = stages.findIndex((s) => s.startDate <= today && today <= s.endDate);
  const nextStage = stages.find((s) => s.startDate > today) ?? null;
  // 今天所在的周一到周日。
  const dow = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = addDays(today, -dow);
  const sunday = addDays(monday, 6);
  const [weekRows, doneCount] = await Promise.all([
    prisma.casefileOrder.findMany({ where: { opsGrantId: row.id, date: { gte: monday, lte: sunday } }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }], select: ORDER_SELECT }),
    prisma.casefileOrder.count({ where: { opsGrantId: row.id, done: true } }),
  ]);
  const tasks = weekRows.map((o) => taskOf(o, stages));
  return {
    grant, today, dayIndex,
    stage: stageIdx >= 0 ? stages[stageIdx] : null,
    nextStage,
    todayTasks: tasks.filter((t) => t.date === today),
    week: Array.from({ length: 7 }, (_, i) => addDays(monday, i)).map((date) => ({ date, tasks: tasks.filter((t) => t.date === date) })),
    doneCount,
    missing: extra.missing,
    needsBusiness: extra.needsBusiness,
    contentTypes: CONTENT_TYPES(),
  };
}

export async function opsScheduleView(user: { id: string; tenantId: string }, grantId: string): Promise<OpsPlanScheduleView> {
  const row = await prisma.opsPlanGrant.findFirst({ where: { id: grantId, userId: user.id, tenantId: user.tenantId, status: { in: ['active', 'revoked'] } } });
  if (!row) throw new OpsPlanError('没有这份开通', 404, 'OPS_PLAN_GRANT_NOT_FOUND');
  const orders = await prisma.casefileOrder.findMany({ where: { opsGrantId: row.id }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }], select: ORDER_SELECT });
  const counts = new Map<number, number>();
  orders.forEach((o) => counts.set(o.stageIndex ?? 0, (counts.get(o.stageIndex ?? 0) ?? 0) + 1));
  const stages = stageViews(row, counts);
  const tasks = orders.map((o) => taskOf(o, stages));
  return {
    grant: summaryOf(row),
    stages: stages.map((s) => ({ ...s, tasks: tasks.filter((t) => t.stageIndex === s.index) })),
    contentTypes: CONTENT_TYPES(),
  };
}
