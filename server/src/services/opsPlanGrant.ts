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
  OpsPlanTodayView, OpsPlanCurrentNone,
  OpsPlanVersionSnapshot,
  OpsPostMetrics,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { lockIdentityUid } from './identityState.js';
import { isFeatureEnabled } from './featureFlag.js';
import { PlanGrantError } from './externalPlanGrant.js';
import { addDays, findSwap, mondayOf, planSchedule, stageRanges, weekOf, weekRange, type SwapCandidate } from './opsSchedule.js';
import {
  OPS_AI_MATERIAL_HINT, OPS_CASEFILE_SOURCE, OPS_CONTENT_KEYS, OPS_CONTENT_TYPES, OPS_DURATION_BY_TYPE, OPS_FORM, OPS_MATERIAL_LABEL, opsMaterialOf,
  OPS_AWAITING_MATERIAL_LABEL, OPS_OPEN_STATUSES, OPS_PUBLISH_HOUR, opsFormatText,
  OPS_ORDER_FROM, OPS_SHOOT_DEADLINE_HOUR, OPS_STATUS_LABELS, opsContentLabel, opsOrderTag, opsOrderText, type OpsTaskStatusKey,
} from '../data/opsPlan.js';
import { BUSINESS_FORMS, DEFAULT_PUBLISH_CHANNELS, splitMulti } from '../data/businessProfile.js';
import { profileSnapshot } from './businessProfile.js';

export const OPS_GRANT_SOURCES = ['studio'] as const;

/** 新入口总开关：FeatureFlag 行 `ops-plan`，行不存在 = 关。 */
export async function opsPlanEnabled(): Promise<boolean> {
  return isFeatureEnabled('ops-plan', false);
}

export class OpsPlanError extends Error {
  /** extra：随错误一起回给客户端的字段（如 REFERENCE_NOT_FOUND 的 missing）。 */
  constructor(message: string, readonly statusCode: number, readonly code: string, readonly extra?: Record<string, unknown>) { super(message); }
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

/** 声量AI 改设置通知（SETTINGS，统筹定的方案 A）：settings 是改完后的整份；版本号开通时为 0。 */
export const opsSettingsSchema = z.object({
  source: z.enum(OPS_GRANT_SOURCES),
  orderNo: idStr,
  openingId: z.string().trim().max(64).nullish(),
  identityUid: z.string().trim().max(128).nullish(),
  settings: z.object({
    reminderTime: z.string().regex(/^\d{2}:\d{2}$/).nullish(),
    permissions: z.record(z.string().max(40), PERMISSION).default({}),
    /** 只为兼容保留：发布平台归军师从企业资料读，声量AI 不发（统筹 2026-12-09）。 */
    channels: z.array(z.string().trim().min(1).max(20)).max(10).nullish(),
  }),
  settingsRevision: num.int().min(1).max(1_000_000),
  updatedAt: z.string().datetime({ offset: true }).nullish(),
});

export const lockOpsGrant = (tx: Prisma.TransactionClient, source: string, orderNo: string) => lockGrant(tx, source, orderNo);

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

export function snapshotOf(row: OpsPlanGrant): OpsPlanVersionSnapshot {
  return row.snapshotJson as unknown as OpsPlanVersionSnapshot;
}

/** 开通前诸葛对话的会话标记：`session.opsGrantId = lobby:<userId>`（现有会话列表按 opsGrantId 为空过滤，天然不出现）。 */
export const LOBBY_PREFIX = 'lobby:';
export const lobbyKey = (userId: string) => `${LOBBY_PREFIX}${userId}`;
export const LOBBY_TITLE = '方案咨询';

/** 开通时（同一个事务）：开通前的诸葛对话归到这份开通下，单独一段，只能查看。 */
async function attachLobby(tx: Prisma.TransactionClient, user: { id: string; tenantId: string }, grant: { id: string }): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsconv:${user.id}`}))`; // 同 opsConversation 的锁
  const session = await tx.session.findFirst({ where: { userId: user.id, tenantId: user.tenantId, opsGrantId: lobbyKey(user.id) }, select: { id: true } });
  if (!session) return;
  await tx.session.update({ where: { id: session.id }, data: { opsGrantId: grant.id } });
  const last = await tx.message.findFirst({ where: { sessionId: session.id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  const data = { grantId: grant.id, key: 'before', kind: 'before' };
  await tx.opsConversation.upsert({
    where: { sessionId: session.id },
    create: { ...data, userId: user.id, tenantId: user.tenantId, title: LOBBY_TITLE, sessionId: session.id, lastAt: last?.createdAt ?? now() }, update: data,
  });
}

async function applyInTx(tx: Prisma.TransactionClient, grant: OpsPlanGrant, user: { id: string; tenantId: string }): Promise<OpsPlanGrant> {
  await attachLobby(tx, user, grant);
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
      opsMaterial: opsMaterialOf(t.contentType), opsStatus: 'scheduled',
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

/** 有没有生效中且在期内的开通（第五段：套餐禁写闸对 /api/ops-plan/ 的放行条件）。 */
export async function hasActiveOpsGrant(userId: string): Promise<boolean> {
  const t = now();
  return !!await prisma.opsPlanGrant.findFirst({
    where: { userId, status: 'active', OR: [{ endAt: null }, { endAt: { gt: t } }] }, select: { id: true },
  });
}

/** 买过运营方案（不管有没有到期）。 */
export async function hasOpsGrant(userId: string): Promise<boolean> {
  return !!await prisma.opsPlanGrant.findFirst({ where: { userId }, select: { id: true } });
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

export function summaryOf(row: OpsPlanGrant): OpsPlanGrantSummary {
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

export function stageViews(row: OpsPlanGrant, counts: Map<number, number>): OpsPlanStageView[] {
  const snapshot = snapshotOf(row);
  const ranges = stageRanges(snapshot, dateKey(row.startAt!));
  return snapshot.stages.map((s, i) => ({
    index: i, name: s.name, ...ranges[i], mix: s.mix, adCapPercent: s.adCapPercent ?? null,
    metrics: s.metrics ?? [], taskCount: counts.get(i) ?? 0,
  }));
}

export const ORDER_SELECT = {
  id: true, date: true, contentType: true, stageIndex: true, done: true,
  opsTopicJson: true, opsMaterial: true, opsStatus: true, opsStatusAt: true, opsStartedAt: true,
  opsMetricsJson: true, opsAdjustJson: true, opsSwappedAt: true, opsProductionJson: true, opsCommentJson: true, opsPublishTime: true,
} as const;
export type OrderRow = Prisma.CasefileOrderGetPayload<{ select: typeof ORDER_SELECT }>;

export interface StoredTopic {
  title: string; why: string; points: string[]; shootHint: string | null;
  /** 话题（不带 #）；早先出的选题没有。 */
  topics?: string[];
  script: OpsPlanTask['script'];
  basis: OpsPlanTask['basis']; missing: string[];
}

export const statusOf = (o: Pick<OrderRow, 'opsStatus'>): OpsTaskStatusKey => (o.opsStatus as OpsTaskStatusKey | null) ?? 'scheduled';
/** 还没开始制作：可以出 / 改选题、可以顺延。 */
export const isOpen = (o: Pick<OrderRow, 'opsStatus' | 'opsStartedAt'>) => !o.opsStartedAt && OPS_OPEN_STATUSES.includes(statusOf(o));
const materialOf = (o: Pick<OrderRow, 'opsMaterial' | 'contentType'>): 'shoot' | 'ai' =>
  (o.opsMaterial as 'shoot' | 'ai' | null) ?? opsMaterialOf((o.contentType ?? 'persona') as OpsContentType);

/** 截止时间：发布日前一天北京时间 20:00（ISO，带 +08:00）。 */
export function shootDeadline(date: string): string {
  return `${addDays(date, -1)}T${String(OPS_SHOOT_DEADLINE_HOUR).padStart(2, '0')}:00:00+08:00`;
}

export function swapCandidates(rows: OrderRow[]): SwapCandidate[] {
  return rows.map((o) => ({ id: o.id, date: o.date, stageIndex: o.stageIndex ?? 0, material: materialOf(o), open: isOpen(o), swapped: !!o.opsSwappedAt }));
}

/**
 * 发布平台：已发布的用回执里实际发到的。没发布的归军师从企业资料排（统筹 2026-12-09 定）：读「发布平台」（建档第 5 题，
 * 统筹 2026-12-10 加），没填按抖音；兼容保留的 settings.channels（声量AI 不发）有值时优先。
 */
function channelsOf(o: OrderRow, status: OpsTaskStatusKey, planned: string[] | null): string[] | null {
  const got = (o.opsProductionJson as { channels?: string[] | null } | null)?.channels;
  if (status === 'published' && got?.length) return got;
  return planned?.length ? planned : null;
}

export function taskOf(o: OrderRow, stages: OpsPlanStageView[], ctx: { startDate: string; all: SwapCandidate[]; titles: Map<string, string | null>; channels: string[] | null }): OpsPlanTask {
  const type = (o.contentType ?? 'persona') as OpsContentType;
  const idx = o.stageIndex ?? 0;
  const topic = (o.opsTopicJson as StoredTopic | null) ?? null;
  const material = materialOf(o);
  const status = statusOf(o);
  const swapWith = findSwap(ctx.all.find((c) => c.id === o.id)!, ctx.all);
  const adjust = o.opsAdjustJson as { reviewWeek: number; title: string } | null;
  return {
    id: o.id, date: o.date, contentType: type, contentLabel: opsContentLabel(type), stageIndex: idx, stageName: stages[idx]?.name ?? '', done: o.done,
    week: weekOf(ctx.startDate, o.date),
    topicState: topic ? 'ready' : 'pending',
    title: topic?.title ?? null, why: topic?.why ?? null, points: topic?.points ?? [], basis: topic?.basis ?? null, missing: topic?.missing ?? [],
    material, materialLabel: OPS_MATERIAL_LABEL[material], shootHint: material === 'shoot' ? topic?.shootHint ?? null : null,
    needsMaterial: material === 'shoot',
    materialHint: material === 'shoot' ? topic?.shootHint ?? null : OPS_AI_MATERIAL_HINT[type] ?? null,
    script: topic?.script ?? null,
    format: opsFormatText(type), form: OPS_FORM, durationSec: OPS_DURATION_BY_TYPE[type],
    publishAt: `${o.date}T${o.opsPublishTime ?? `${String(OPS_PUBLISH_HOUR).padStart(2, '0')}:00`}:00+08:00`,
    topics: topic?.topics?.length ? topic.topics : null,
    channels: channelsOf(o, status, ctx.channels),
    status, statusAt: o.opsStatusAt?.toISOString() ?? null,
    statusLabel: material === 'shoot' && OPS_OPEN_STATUSES.includes(status) ? OPS_AWAITING_MATERIAL_LABEL : OPS_STATUS_LABELS[status],
    advisor: status === 'making' || (material === 'shoot' && OPS_OPEN_STATUSES.includes(status)) ? 'director' : 'lead',
    production: o.opsProductionJson ? { reason: null, ...(o.opsProductionJson as object) } as OpsPlanTask['production'] : null,
    swap: swapWith ? { deadline: shootDeadline(o.date), postponeTo: swapWith.date, pullForward: { taskId: swapWith.id, title: ctx.titles.get(swapWith.id) ?? null } } : null,
    metrics: (o.opsMetricsJson as OpsPostMetrics | null) ?? null,
    adjustedBy: adjust ? { reviewWeek: adjust.reviewWeek, title: adjust.title } : null,
  };
}

/** 一份开通的全部任务 → 视图（今天页、计划页、周复盘共用）。 */
export async function grantTasks(row: OpsPlanGrant): Promise<{ stages: OpsPlanStageView[]; tasks: OpsPlanTask[]; rows: OrderRow[] }> {
  const rows = await prisma.casefileOrder.findMany({ where: { opsGrantId: row.id }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }], select: ORDER_SELECT });
  const counts = new Map<number, number>();
  rows.forEach((o) => counts.set(o.stageIndex ?? 0, (counts.get(o.stageIndex ?? 0) ?? 0) + 1));
  const stages = stageViews(row, counts);
  const ctx = {
    startDate: dateKey(row.startAt!),
    all: swapCandidates(rows),
    titles: new Map(rows.map((o) => [o.id, (o.opsTopicJson as StoredTopic | null)?.title ?? null])),
    channels: (row.settingsJson as { channels?: string[] | null } | null)?.channels ?? await publishChannelsOf(row),
  };
  return { stages, rows, tasks: rows.map((o) => taskOf(o, stages, ctx)) };
}

/** 企业资料里的「发布平台」，没填按抖音（声量AI 发布提醒按它写「发到哪」；每个最多 20 字、最多 10 个，同声量AI 登记的规则）。 */
async function publishChannelsOf(row: OpsPlanGrant): Promise<string[]> {
  if (!row.userId || !row.tenantId) return [...DEFAULT_PUBLISH_CHANNELS];
  const v = (await profileSnapshot({ id: row.userId, tenantId: row.tenantId }, [])).confirmed.get('publish_channels');
  const list = v ? splitMulti(v).map((x) => x.trim()).filter(Boolean).slice(0, 10).map((x) => x.slice(0, 20)) : [];
  return list.length ? list : [...DEFAULT_PUBLISH_CHANNELS];
}

const CONTENT_TYPES = () => OPS_CONTENT_TYPES.map((t) => ({ ...t }));
const STATUS_LABELS = () => ({ ...OPS_STATUS_LABELS });

/** 本人的一份开通（生效中或已撤销）。 */
const publishTimeSchema = z.object({ publishAt: z.string().datetime({ offset: true }) }).strict();

/**
 * 确认成片页「提醒时间 · 修改」（画板 3.6）：只改这一条当天几点发布，日期不动（统筹 2026-12-09 定）。
 * 换日期会牵动周归属、顺延和周复盘，一律拒。改完军师在返回前同步把这条重新登记给声量AI（§5.3）；失败不拦，发件箱补发。
 */
export async function setTaskPublishTime(user: { id: string; tenantId: string }, grantId: string, taskId: string, body: unknown): Promise<OpsPlanTask> {
  const row = await userGrant(user, grantId);
  if (row.status !== 'active') throw new OpsPlanError('这份方案已撤销', 409, 'OPS_PLAN_REVOKED');
  const parsed = publishTimeSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
  const at = new Date(parsed.data.publishAt);
  const bj = new Date(at.getTime() + 8 * 3_600_000).toISOString();
  const date = bj.slice(0, 10);
  const time = bj.slice(11, 16);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opstask:${taskId}`}))`;
    const task = await tx.casefileOrder.findFirst({ where: { id: taskId, opsGrantId: row.id, userId: user.id }, select: { id: true, date: true, opsStatus: true } });
    if (!task) throw new OpsPlanError('没有这条任务', 404, 'OPS_PLAN_TASK_NOT_FOUND');
    if (date !== task.date) throw new OpsPlanError('只能改当天的时间，日期不能换', 409, 'OPS_TASK_DATE_FIXED');
    if (statusOf(task) === 'published') throw new OpsPlanError('这条已经发布了', 409, 'OPS_TASK_PUBLISHED');
    if (new Date(`${date}T${time}:00+08:00`).getTime() < now().getTime()) throw new OpsPlanError('这个时间已经过了', 409, 'OPS_PUBLISH_TIME_PAST');
    await tx.casefileOrder.update({ where: { id: task.id }, data: { opsPublishTime: time } });
  });
  // 同步登记给声量AI（前端改完马上重读声量AI 的制作记录）；声量AI 失败或连不上：时间照样改好，发件箱退避补发。
  const { queueRegistrationsQuietly } = await import('./opsRegister.js');
  const { flushRegistrationsNow } = await import('./opsOutbox.js');
  await queueRegistrationsQuietly(row.id);
  await flushRegistrationsNow(row.id).catch((e) => console.warn('[ops-plan] 改时间后登记失败', row.id, (e as Error).message));
  const { tasks } = await grantTasks(row);
  return tasks.find((t) => t.id === taskId)!;
}

export async function userGrant(user: { id: string; tenantId: string }, grantId: string): Promise<OpsPlanGrant> {
  const row = await prisma.opsPlanGrant.findFirst({ where: { id: grantId, userId: user.id, tenantId: user.tenantId, status: { in: ['active', 'revoked'] } } });
  if (!row) throw new OpsPlanError('没有这份开通', 404, 'OPS_PLAN_GRANT_NOT_FOUND');
  return row;
}

export async function listUserOpsGrants(user: { id: string; tenantId: string }): Promise<OpsPlanGrantSummary[]> {
  const rows = await prisma.opsPlanGrant.findMany({
    where: { userId: user.id, tenantId: user.tenantId, status: { in: ['active', 'revoked'] } },
    orderBy: [{ appliedAt: 'desc' }, { createdAt: 'desc' }],
  });
  return rows.map(summaryOf);
}

export async function opsTodayView(user: { id: string; tenantId: string }, extra: { missing: OpsPlanTodayView['missing']; needsBusiness: boolean; diagnosed: boolean }): Promise<OpsPlanTodayView | OpsPlanCurrentNone> {
  const row = await prisma.opsPlanGrant.findFirst({
    where: { userId: user.id, tenantId: user.tenantId, status: 'active' },
    orderBy: [{ appliedAt: 'desc' }, { createdAt: 'desc' }],
  });
  if (!row) return { grant: null, diagnosed: extra.diagnosed, sellJunshiPlan: true };
  const today = dateKey(now());
  const grant = summaryOf(row);
  const { stages, tasks } = await grantTasks(row);
  const dayIndex = today < grant.startDate ? 0 : Math.round((Date.parse(today) - Date.parse(grant.startDate)) / 86_400_000) + 1;
  const stageIdx = stages.findIndex((s) => s.startDate <= today && today <= s.endDate);
  const nextStage = stages.find((s) => s.startDate > today) ?? null;
  // 今天所在的周一到周日。
  const monday = mondayOf(today);
  const sunday = addDays(monday, 6);
  const weekTasks = tasks.filter((t) => t.date >= monday && t.date <= sunday);
  return {
    grant, today, dayIndex,
    stage: stageIdx >= 0 ? stages[stageIdx] : null,
    nextStage,
    todayTasks: weekTasks.filter((t) => t.date === today),
    week: Array.from({ length: 7 }, (_, i) => addDays(monday, i)).map((date) => ({ date, tasks: weekTasks.filter((t) => t.date === date) })),
    doneCount: tasks.filter((t) => t.done).length,
    missing: extra.missing,
    needsBusiness: extra.needsBusiness,
    diagnosed: extra.diagnosed,
    sellJunshiPlan: false,
    contentTypes: CONTENT_TYPES(),
    statusLabels: STATUS_LABELS(),
  };
}

export async function opsScheduleView(user: { id: string; tenantId: string }, grantId: string): Promise<OpsPlanScheduleView> {
  const row = await userGrant(user, grantId);
  const { stages, tasks } = await grantTasks(row);
  const startDate = dateKey(row.startAt!);
  const reviewed = new Set((await prisma.opsPlanWeekReview.findMany({ where: { grantId: row.id, generatedAt: { not: null } }, select: { week: true } })).map((r) => r.week));
  const lastWeek = tasks.length ? Math.max(...tasks.map((t) => t.week)) : 0;
  const lastStageEnd = stages.length ? stages[stages.length - 1].endDate : startDate;
  const weekCount = Math.max(lastWeek, weekOf(startDate, lastStageEnd));
  const weeks = Array.from({ length: weekCount }, (_, i) => i + 1).map((week) => {
    const r = weekRange(startDate, week);
    const ts = tasks.filter((t) => t.week === week);
    const mid = r.startDate < startDate ? startDate : r.startDate;
    const stageIndex = Math.max(0, stages.findIndex((s) => s.startDate <= mid && mid <= s.endDate));
    return {
      week, ...r, stageIndex, taskCount: ts.length,
      published: ts.filter((t) => t.status === 'published').length,
      topicPending: ts.filter((t) => t.topicState === 'pending').length,
      reviewed: reviewed.has(week),
    };
  });
  return {
    grant: summaryOf(row), today: dateKey(now()),
    stages: stages.map((s) => ({ ...s, tasks: tasks.filter((t) => t.stageIndex === s.index) })),
    weeks,
    contentTypes: CONTENT_TYPES(),
    statusLabels: STATUS_LABELS(),
  };
}
