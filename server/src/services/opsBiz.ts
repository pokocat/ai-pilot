// 运营方案 · 经营数据（第四段补，画板 4.3「经营数据」与 MFill「本周营业额」）。契约 docs/OPS_PLAN_SEGMENT4_CONTRACT.md §4.1。
// - 每项每次追加一条，最新一条是当前值。用户自己填的直接算已确认；参谋从对话 / 文件里记下的是待确认，用户确认后才算数。
// - 叫法按经营形态（门店「营业额」、工厂「出货额」）；只出这个形态用得上的几项。
import type { OpsBizMetric } from '@prisma/client';
import { z } from 'zod';
import type { OpsBizRow } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { OPS_BIZ_METRICS, opsBizDefsFor, opsBizLabel, type OpsBizMetricDef } from '../data/opsPlan.js';
import { OpsPlanError } from './opsPlanGrant.js';
import { userForm } from './opsMetrics.js';

type Actor = { id: string; tenantId: string };
type Db = Pick<typeof prisma, 'opsBizMetric'>;

const defOf = (key: string): OpsBizMetricDef => {
  const d = OPS_BIZ_METRICS.find((x) => x.key === key);
  if (!d) throw new OpsPlanError('没有这一项', 404, 'OPS_BIZ_METRIC_NOT_FOUND');
  return d;
};

function checkValue(d: OpsBizMetricDef, v: number): void {
  if (!Number.isFinite(v) || v < 0) throw new OpsPlanError('数字不对', 400, 'BAD_REQUEST');
  if (d.kind === 'rate' && v > 100) throw new OpsPlanError('比例填 0 到 100', 400, 'BAD_REQUEST');
  if (d.kind === 'days' && v > 3650) throw new OpsPlanError('天数不对', 400, 'BAD_REQUEST');
  if (d.kind === 'money' && v > 1e12) throw new OpsPlanError('金额不对', 400, 'BAD_REQUEST');
}

/** 期：'' 当前值；'month:YYYY-MM'；'week:<grantId>:<n>'。 */
export function periodLabel(period: string): string | null {
  if (period.startsWith('month:')) return `${Number(period.slice(11, 13))} 月`;
  if (period.startsWith('week:')) return `第 ${period.split(':')[2]} 周`;
  return null;
}

export async function appendBiz(db: Db, user: Actor, args: {
  key: string; value: number; period: string; status: 'confirmed' | 'pending'; sourceKind: 'manual' | 'screenshot' | 'chat' | 'document'; sourceRef?: string | null;
}): Promise<OpsBizMetric> {
  const d = defOf(args.key);
  checkValue(d, args.value);
  return db.opsBizMetric.create({
    data: {
      tenantId: user.tenantId, userId: user.id, key: d.key, period: args.period, value: args.value, status: args.status,
      sourceKind: args.sourceKind, sourceRef: args.sourceRef ?? null, confirmedAt: args.status === 'confirmed' ? new Date() : null,
    },
  });
}

/** 每项当前显示的那一条：各期里最新写的一条。 */
export async function bizRows(user: Actor, form?: string | null): Promise<OpsBizRow[]> {
  const f = form === undefined ? await userForm(user) : form;
  const rows = await prisma.opsBizMetric.findMany({ where: { userId: user.id, tenantId: user.tenantId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  return opsBizDefsFor(f).map((d) => {
    const hit = rows.find((r) => r.key === d.key);
    const p = hit ? periodLabel(hit.period) : null;
    return {
      key: d.key, label: opsBizLabel(d, f), unit: d.unit,
      periodLabel: p, value: hit?.value ?? null,
      status: hit ? (hit.status as 'confirmed' | 'pending') : null,
      source: hit ? { kind: hit.sourceKind as OpsBizRow['source']['kind'], ref: hit.sourceRef, at: hit.createdAt.toISOString() } : { kind: 'none', ref: null, at: null },
      ref: hit?.id ?? null,
    };
  });
}

const writeSchema = z.object({
  value: z.number().finite(),
  month: z.string().regex(/^\d{4}-\d{2}$/).nullish(),
  origin: z.enum(['user', 'chat']).optional(),
  sessionId: z.string().min(1).max(64).optional(),
}).strict();

export async function writeBizForUser(user: Actor, key: string, body: unknown): Promise<OpsBizRow[]> {
  const parsed = writeSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
  const chat = parsed.data.origin === 'chat';
  if (chat) {
    // 记成待确认必须带本人的会话：谁在什么对话里记下的。
    const own = parsed.data.sessionId ? await prisma.session.findFirst({ where: { id: parsed.data.sessionId, userId: user.id, tenantId: user.tenantId }, select: { id: true } }) : null;
    if (!own) throw new OpsPlanError('没有这个对话', 404, 'SESSION_NOT_FOUND');
  }
  await appendBiz(prisma, user, {
    key, value: parsed.data.value, period: parsed.data.month ? `month:${parsed.data.month}` : '',
    status: chat ? 'pending' : 'confirmed', sourceKind: chat ? 'chat' : 'manual', sourceRef: chat ? parsed.data.sessionId : null,
  });
  return bizRows(user);
}

export async function confirmBizForUser(user: Actor, key: string, body: unknown): Promise<OpsBizRow[]> {
  defOf(key);
  const ref = (body as { ref?: unknown } | null)?.ref;
  if (typeof ref !== 'string' || !ref) throw new OpsPlanError('缺少 ref', 400, 'BAD_REQUEST');
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsbiz:${user.id}:${key}`}))`;
    const latest = await tx.opsBizMetric.findFirst({ where: { userId: user.id, tenantId: user.tenantId, key }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    if (!latest || latest.id !== ref) throw new OpsPlanError('这一项刚被更新过，请刷新后再试', 409, 'OPS_BIZ_CHANGED');
    if (latest.status !== 'confirmed') await tx.opsBizMetric.update({ where: { id: latest.id }, data: { status: 'confirmed', confirmedAt: new Date() } });
  });
  return bizRows(user);
}

/**
 * 两份经营数据的先后（统筹 2026-12-09 定，契约 docs/OPS_PLAN_SEGMENT4_CONTRACT.md §4.1）：
 * 有生效中运营方案的用户，以这里已确认的值为准（每项最新一条已确认的）；没有的项才回落原有 /biz-metrics。
 * 没有运营方案的用户返回 null，调用方照旧。不做双写。
 */
export async function confirmedOpsBiz(user: Actor): Promise<{ key: string; label: string; unit: string; value: number; periodLabel: string | null }[] | null> {
  const active = await prisma.opsPlanGrant.findFirst({
    where: { userId: user.id, tenantId: user.tenantId, status: 'active', OR: [{ endAt: null }, { endAt: { gt: new Date() } }] }, select: { id: true },
  });
  if (!active) return null;
  const form = await userForm(user);
  const rows = await prisma.opsBizMetric.findMany({ where: { userId: user.id, tenantId: user.tenantId, status: 'confirmed' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const out: { key: string; label: string; unit: string; value: number; periodLabel: string | null }[] = [];
  for (const d of opsBizDefsFor(form)) {
    const hit = rows.find((r) => r.key === d.key);
    if (hit) out.push({ key: d.key, label: opsBizLabel(d, form), unit: d.unit, value: hit.value, periodLabel: periodLabel(hit.period) });
  }
  return out;
}
