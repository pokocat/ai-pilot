// 运营方案 · 按账号填整周（第四段补，画板 3.7 MFill）。契约 docs/OPS_PLAN_SEGMENT4_CONTRACT.md §2.3。
// - 内容数据：账号整周数，每个平台一份，存进 ops_post_metric（scope=week），和按条回填并存。
//   一周的合计：账号整周有的项覆盖按条加起来的，两种粒度绝不相加（weekSummary / mergeWeek）。
// - 粉丝总数：照旧记在那一周（ops_plan_week_review.followers）。
// - 线索三步：预填「今天」页每天填的合计；用户改了就以按周填的为准（ops_plan_week_review.funnelJson），清空回到每天合计。
// - 本周营业额：经营数据的一条（ops_biz_metric，期为这一周），用户填的直接算已确认。
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { OpsPlatform, OpsWeekFillView } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { OPS_PLATFORMS, OPS_PLATFORM_LABELS, opsFunnelLabels } from '../data/opsPlan.js';
import { OpsPlanError, grantTasks, userGrant } from './opsPlanGrant.js';
import { weekRange } from './opsSchedule.js';
import {
  WEEK_ACCOUNT_KEYS, accountByGrant, accountTotal, appendWeekAccount, assertRecognition, fieldsFor, mergeWeek, normalizeMetrics, totalOf,
} from './opsMetrics.js';
import { postLeads, weekFunnelOf, withDerived, type FunnelKey } from './opsWeekly.js';
import { appendBiz, bizRows } from './opsBiz.js';
import { confirmedForms, profileSnapshot } from './businessProfile.js';

type Actor = { id: string; tenantId: string };

function parseWeek(raw: string): number {
  const w = Number(raw);
  if (!Number.isInteger(w) || w < 1 || w > 200) throw new OpsPlanError('第几周不对', 400, 'BAD_REQUEST');
  return w;
}

const count = z.number().int().min(0).max(1_000_000_000);
const rate = z.number().min(0).max(100);
const nullableCount = count.nullable();
export const weekFillSchema = z.object({
  platform: z.enum(OPS_PLATFORMS).optional(),
  content: z.object({
    plays: count.optional(), completionRate: rate.optional(), interactions: count.optional(), engagementRate: rate.optional(),
    localShare: rate.optional(), followersGained: count.optional(), profileVisits: count.optional(),
  }).strict().optional(),
  followers: nullableCount.optional(),
  funnel: z.object({ leads: nullableCount.optional(), consults: nullableCount.optional(), deals: nullableCount.optional() }).strict().optional(),
  revenue: z.number().min(0).max(1e12).nullable().optional(),
  recognitionId: z.string().min(1).max(64).nullable().optional(),
}).strict();

export const weekPeriod = (grantId: string, week: number) => `week:${grantId}:${week}`;

export async function weekFillView(user: Actor, grantId: string, rawWeek: string): Promise<OpsWeekFillView> {
  const row = await userGrant(user, grantId);
  const week = parseWeek(rawWeek);
  const startDate = dateKey(row.startAt!);
  const r = weekRange(startDate, week);
  const snap = await profileSnapshot(user, []);
  const form = confirmedForms(snap)[0] ?? null;
  const val = (k: Parameters<typeof snap.items.get>[0]) => { const it = snap.items.get(k); return it && it.status === 'confirmed' ? it.value : null; };
  const formLine = [val('company_name'), val('business_forms')].filter(Boolean).join(' · ') || null;

  const { tasks } = await grantTasks(row);
  const fromPosts = totalOf(tasks.filter((t) => t.week === week && t.metrics).map((t) => normalizeMetrics(t.metrics!)));
  const list = (await accountByGrant(row.id)).get(week) ?? [];
  const total = mergeWeek(fromPosts, accountTotal(list));
  const review = await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } }, select: { followers: true, funnelJson: true } });

  // 内容数据的表单项：按条回填的项去掉涨粉与第一步线索，换成粉丝总数（画板 MFill）。
  const extra = fieldsFor(row, form).filter((f) => f.key !== 'leads' && f.key !== 'followersGained' && WEEK_ACCOUNT_KEYS.includes(f.key as never));
  const head = extra.filter((f) => ['plays', 'completionRate', 'interactions'].includes(f.key));
  const tail = extra.filter((f) => !['plays', 'completionRate', 'interactions'].includes(f.key));
  const fields = [...head, { key: 'followers', label: '粉丝', unit: '人' }, ...tail];

  const daily = await prisma.casefileMetric.findMany({
    where: { userId: user.id, tenantId: user.tenantId, date: { gte: r.startDate, lte: r.endDate } }, select: { leads: true, consults: true, deals: true },
  });
  const wf = weekFunnelOf(review?.funnelJson);
  const labels = opsFunnelLabels(form);
  const postLeadSum = postLeads(tasks.filter((t) => t.week === week).map((t) => t.metrics));
  const funnel = (['leads', 'consults', 'deals'] as FunnelKey[]).map((key, i) => {
    const d = daily.length ? daily.reduce((a, x) => a + x[key], 0) : null;
    const p = key === 'leads' ? postLeadSum : null;
    const w = wf[key];
    return {
      key, label: labels[i], value: w ?? d ?? p,
      source: (w != null ? 'week' : d != null ? 'daily' : p != null ? 'posts' : null) as 'week' | 'daily' | 'posts' | null, daily: d,
    };
  });

  const period = weekPeriod(row.id, week);
  const bizAll = await bizRows(user, form);
  const revDef = bizAll.find((b) => b.key === 'revenue')!;
  const rev = await prisma.opsBizMetric.findFirst({ where: { userId: user.id, key: 'revenue', period }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  const revenue = {
    ...revDef, label: `本周${revDef.label}`, periodLabel: `第 ${week} 周`, value: rev?.value ?? null,
    status: rev ? (rev.status as 'confirmed' | 'pending') : null,
    source: rev ? { kind: rev.sourceKind as 'manual', ref: rev.sourceRef, at: rev.createdAt.toISOString() } : { kind: 'none' as const, ref: null, at: null },
    ref: rev?.id ?? null,
  };

  return {
    week, ...r, formLine,
    content: {
      fields,
      platforms: list.map((x) => ({ platform: x.platform, label: OPS_PLATFORM_LABELS[x.platform as keyof typeof OPS_PLATFORM_LABELS], values: x.metrics, source: x.source, at: x.at.toISOString() })),
      followers: review?.followers ?? null,
      fromPosts,
      total: total ? withDerived(total) : null,
    },
    funnel,
    revenue,
  };
}

export async function writeWeekFill(user: Actor, grantId: string, rawWeek: string, body: unknown): Promise<OpsWeekFillView> {
  const row = await userGrant(user, grantId);
  const week = parseWeek(rawWeek);
  const parsed = weekFillSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
  const b = parsed.data;
  const startDate = dateKey(row.startAt!);
  const r = weekRange(startDate, week);
  // 和按条回填同一条规则：这一周开始了才能填。
  if (r.startDate > dateKey(now())) throw new OpsPlanError('这一周还没开始，不能回填', 409, 'OPS_WEEK_NOT_STARTED');
  const content = b.content && Object.keys(b.content).length ? b.content : null;
  if (!content && b.followers === undefined && !b.funnel && b.revenue == null) throw new OpsPlanError('没有要保存的数字', 400, 'BAD_REQUEST');
  await assertRecognition(user, row.id, b.recognitionId);
  await prisma.$transaction(async (tx) => {
    if (content) {
      await appendWeekAccount(tx, {
        user, grantId: row.id, week, platform: (b.platform ?? 'other') as OpsPlatform & (typeof OPS_PLATFORMS)[number], metrics: content,
        source: b.recognitionId ? 'screenshot' : 'manual', recognitionId: b.recognitionId ?? null,
      });
    }
    if (b.followers !== undefined || b.funnel) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsweek:${row.id}:${week}`}))`;
      const cur = await tx.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } }, select: { funnelJson: true } });
      const data: Prisma.OpsPlanWeekReviewUncheckedUpdateInput = {};
      if (b.followers !== undefined) data.followers = b.followers;
      if (b.funnel) {
        const next = { ...weekFunnelOf(cur?.funnelJson) } as Record<string, number>;
        for (const k of ['leads', 'consults', 'deals'] as const) {
          if (b.funnel[k] === null) delete next[k];
          else if (typeof b.funnel[k] === 'number') next[k] = b.funnel[k]!;
        }
        data.funnelJson = Object.keys(next).length ? { ...next, at: now().toISOString() } : Prisma.DbNull;
      }
      await tx.opsPlanWeekReview.upsert({
        where: { grantId_week: { grantId: row.id, week } },
        update: data,
        create: { grantId: row.id, week, ...r, ...(data as object) } as Prisma.OpsPlanWeekReviewUncheckedCreateInput,
      });
    }
    if (b.revenue != null) {
      await appendBiz(tx, user, { key: 'revenue', value: b.revenue, period: weekPeriod(row.id, week), status: 'confirmed', sourceKind: b.recognitionId ? 'screenshot' : 'manual' });
    }
  });
  return weekFillView(user, grantId, rawWeek);
}
