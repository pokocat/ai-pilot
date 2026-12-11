// 运营方案 · 周复盘与下周调整（第三段）。契约 docs/OPS_PLAN_SEGMENT3_CONTRACT.md §6。
// - 数字和达标与否由代码算（weekSummary / judgeTargets，纯函数）；模型只写三句判断和至多 3 条调整。
// - 调整只有一种：改下周某类内容的选题方向。采纳时重出这些任务的选题，条数、日期、类型、素材不变；
//   已开始制作的不动；模型失败整批不改。每次采纳留记录（改前、改后、依据哪条调整）。
import { randomUUID } from 'node:crypto';
import { Prisma, type OpsPlanGrant, type OpsPlanWeekReview } from '@prisma/client';
import { z } from 'zod';
import type {
  OpsContentType, OpsPostMetrics, OpsTargetState, OpsWeekAdjustment, OpsWeekReviewView,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { businessFormLabel } from '../data/businessProfile.js';
import { now, dateKey } from './clock.js';
import { retryThrownOnce, structuredMetered } from '../llm/gateway.js';
import type { UsageMeta } from './usage.js';
import { OPS_CONTENT_KEYS, OPS_MODEL_DAILY_LIMIT, OPS_PLATFORMS, opsContentLabel, opsFunnelLabels, opsMetricBase, opsMetricLabel } from '../data/opsPlan.js';
import { accountByGrant, accountTotal, appendPostMetric, normalizeMetrics, postMetricsSchema, userForm } from './opsMetrics.js';
import { OpsPlanError, grantTasks, isOpen, snapshotOf, userGrant, type StoredTopic } from './opsPlanGrant.js';
import { weekOf, weekRange } from './opsSchedule.js';
import { draftTopics, isMadeUnpublished, loadOpsPrompt, rulesFor, shanghaiClock, writeMadeTopics, writeTopics } from './opsTopics.js';
import { enqueueReopen } from './opsOutbox.js';
import { queueRegistrationsQuietly } from './opsRegister.js';

type Actor = { id: string; tenantId: string };

// —— 回填 ——

// 每条的数字写进 ops_post_metric（第四段），platform 不带记为 other（未分平台）。
export const backfillSchema = z.object({
  followers: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
  posts: z.array(postMetricsSchema.extend({
    taskId: z.string().min(1).max(64),
    platform: z.enum(OPS_PLATFORMS).optional(),
  }).strict()).max(40).default([]),
});

function parseWeek(raw: string): number {
  const w = Number(raw);
  if (!Number.isInteger(w) || w < 1 || w > 200) throw new OpsPlanError('第几周不对', 400, 'BAD_REQUEST');
  return w;
}

async function reviewRow(grantId: string, week: number, startDate: string): Promise<OpsPlanWeekReview> {
  const r = weekRange(startDate, week);
  await prisma.opsPlanWeekReview.createMany({ data: [{ grantId, week, ...r }], skipDuplicates: true });
  return (await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId, week } } }))!;
}

export async function backfillWeek(user: Actor, grantId: string, rawWeek: string, body: unknown): Promise<OpsWeekReviewView> {
  const row = await userGrant(user, grantId);
  const week = parseWeek(rawWeek);
  const parsed = backfillSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
  const startDate = dateKey(row.startAt!);
  const r = weekRange(startDate, week);
  const owned = new Set((await prisma.casefileOrder.findMany({
    where: { opsGrantId: row.id, userId: user.id, date: { gte: r.startDate, lte: r.endDate } }, select: { id: true },
  })).map((o) => o.id));
  const bad = parsed.data.posts.find((p) => !owned.has(p.taskId));
  if (bad) throw new OpsPlanError('只能回填这一周里你自己的任务', 404, 'OPS_PLAN_TASK_NOT_FOUND');
  await prisma.$transaction(async (tx) => {
    for (const { taskId, platform, ...m } of parsed.data.posts) {
      if (!Object.keys(normalizeMetrics(m)).length) continue;
      await appendPostMetric(tx, { user, grantId: row.id, taskId, platform: platform ?? 'other', metrics: m, source: 'manual' });
    }
    if (parsed.data.followers !== undefined) {
      await tx.opsPlanWeekReview.upsert({
        where: { grantId_week: { grantId: row.id, week } },
        update: { followers: parsed.data.followers },
        create: { grantId: row.id, week, ...r, followers: parsed.data.followers },
      });
    }
  });
  return weekReviewView(user, grantId, rawWeek);
}

// —— 复盘数字（纯函数） ——

export interface PostForSummary { published: boolean; metrics: OpsPostMetrics | null }
export interface DailyForSummary { leads: number; consults: number; deals: number }

/** 按播放加权平均；有比例但缺播放的，整体退成简单平均。取整到个位。 */
export function weightedRate(posts: OpsPostMetrics[], key: 'completionRate' | 'localShare' | 'engagementRate'): number | null {
  const has = posts.filter((p) => typeof p[key] === 'number');
  if (!has.length) return null;
  const byPlays = has.every((p) => (p.plays ?? 0) > 0);
  const total = byPlays ? has.reduce((a, p) => a + p.plays!, 0) : has.length;
  const sum = has.reduce((a, p) => a + p[key]! * (byPlays ? p.plays! : 1), 0);
  return Math.round(sum / total);
}

/** 没填互动率、有互动次数和播放时，按互动 / 播放算。 */
export function withDerived(m: OpsPostMetrics): OpsPostMetrics {
  const n = normalizeMetrics(m);
  if (n.engagementRate === undefined && typeof n.interactions === 'number' && (n.plays ?? 0) > 0) {
    n.engagementRate = Math.round((n.interactions / n.plays!) * 1000) / 10;
  }
  return n;
}

export type FunnelKey = 'leads' | 'consults' | 'deals';
export type WeekFunnel = Partial<Record<FunnelKey, number>>;
/** 按周回填（MFill）存的线索三步。 */
export const weekFunnelOf = (j: unknown): WeekFunnel => {
  const o = (j && typeof j === 'object' ? j : {}) as Record<string, unknown>;
  const out: WeekFunnel = {};
  for (const k of ['leads', 'consults', 'deals'] as const) if (typeof o[k] === 'number') out[k] = o[k] as number;
  return out;
};

/** 按条回填的第一步线索（「这条带来了几个咨询」）加起来；一条都没填是 null。 */
export function postLeads(ms: (OpsPostMetrics | null | undefined)[]): number | null {
  const got = ms.filter((m): m is OpsPostMetrics => typeof m?.leads === 'number');
  return got.length ? got.reduce((a, m) => a + m.leads!, 0) : null;
}

/**
 * 一周的数字。两种粒度不相加：account（账号整周数，各平台已合计）里有的项覆盖按条加起来的；
 * funnel（按周填的线索三步）里有的项覆盖「今天」页每天填的合计。
 * 第一步线索：按周填的 → 每天填的 → 按条回填的合计，取第一个有的（不相加：每天填的已包含各条带来的）。
 */
export function weekSummary(
  posts: PostForSummary[], daily: DailyForSummary[], followers: number | null,
  extra: { account?: OpsPostMetrics | null; funnel?: WeekFunnel | null } = {},
): OpsWeekReviewView['summary'] & { avgPlays: number | null; profileVisits: number | null; hasDaily: boolean; known: Record<FunnelKey, boolean>; leadsFromPosts: boolean } {
  const ms = posts.map((p) => p.metrics).filter((m): m is OpsPostMetrics => !!m).map(withDerived);
  const withPlays = ms.filter((m) => typeof m.plays === 'number');
  const visits = ms.filter((m) => typeof m.profileVisits === 'number');
  const published = posts.filter((p) => p.published).length;
  let plays = withPlays.reduce((a, m) => a + m.plays!, 0);
  let avgPlays = withPlays.length ? Math.round(plays / withPlays.length) : null;
  let completionRate = weightedRate(ms, 'completionRate');
  let localShare = weightedRate(ms, 'localShare');
  let engagementRate = weightedRate(ms, 'engagementRate');
  let followersGained = ms.reduce((a, m) => a + (m.followersGained ?? 0), 0);
  let profileVisits = visits.length ? visits.reduce((a, m) => a + m.profileVisits!, 0) : null;
  const acc = extra.account ? withDerived(extra.account) : null;
  if (acc) {
    if (typeof acc.plays === 'number') {
      plays = acc.plays;
      const n = published || withPlays.length;
      avgPlays = n ? Math.round(acc.plays / n) : null;
    }
    if (typeof acc.completionRate === 'number') completionRate = acc.completionRate;
    if (typeof acc.localShare === 'number') localShare = acc.localShare;
    if (typeof acc.engagementRate === 'number') engagementRate = acc.engagementRate;
    if (typeof acc.followersGained === 'number') followersGained = acc.followersGained;
    if (typeof acc.profileVisits === 'number') profileVisits = acc.profileVisits;
  }
  const f = extra.funnel ?? {};
  const fromPosts = postLeads(ms);
  const pick = (k: FunnelKey) => (typeof f[k] === 'number' ? f[k]!
    : !daily.length && k === 'leads' && fromPosts != null ? fromPosts
    : daily.reduce((a, d) => a + d[k], 0));
  const known = { leads: daily.length > 0 || f.leads != null || fromPosts != null, consults: daily.length > 0 || f.consults != null, deals: daily.length > 0 || f.deals != null };
  return {
    planned: posts.length,
    published,
    plays,
    avgPlays,
    completionRate,
    localShare,
    engagementRate,
    followersGained,
    followers,
    profileVisits,
    leads: pick('leads'),
    consults: pick('consults'),
    deals: pick('deals'),
    hasDaily: known.leads || known.consults || known.deals,
    known,
    leadsFromPosts: f.leads == null && !daily.length && fromPosts != null,
  };
}

/** 阶段指标对照：只有「不低于」；没有数据是 nodata，不算未达标。 */
export function judgeTargets(metrics: { key: string; threshold: number | null }[], s: ReturnType<typeof weekSummary>, form: string | null = null): OpsWeekReviewView['targets'] {
  const valueOf = (key: string): number | null => {
    switch (key) {
      case 'plays': return s.avgPlays;
      case 'completion_rate': return s.completionRate;
      case 'engagement_rate': return s.engagementRate;
      case 'local_play_share': return s.localShare;
      case 'followers': return s.followers;
      case 'profile_visits': return s.profileVisits;
      case 'leads': return s.known.leads ? s.leads : null;
      case 'consults': return s.known.consults ? s.consults : null;
      case 'deals': return s.known.deals ? s.deals : null;
      default: return null;
    }
  };
  return metrics.map((m) => {
    // 方案里按经营形态写的 key（local_store.leads）按对应的一步取数，叫法也按经营形态。
    const value = valueOf(opsMetricBase(m.key));
    const state: OpsTargetState = value == null || m.threshold == null ? 'nodata' : value >= m.threshold ? 'met' : 'unmet';
    return { key: m.key, label: opsMetricLabel(m.key, form), value, threshold: m.threshold, state };
  });
}

// —— 视图 ——

type StoredAdjustment = { id: string; contentType: OpsContentType; title: string; desc: string };
type StoredApplied = Omit<OpsWeekReviewView['applied'][number], 'reopened'> & { reopened?: boolean };
const adjustmentsOf = (r: OpsPlanWeekReview | null) => (r?.adjustmentsJson as StoredAdjustment[] | null) ?? null;
const appliedOf = (r: OpsPlanWeekReview | null) => ((r?.appliedJson as StoredApplied[] | null) ?? []);

/** 复盘允许的周：已经结束的周，或本周（周六以后）。 */
export function canReviewWeek(startDate: string, week: number, clock: { date: string; dow: number }): boolean {
  const r = weekRange(startDate, week);
  if (r.endDate < clock.date) return true;
  return r.startDate <= clock.date && clock.dow >= 5;
}

async function buildView(row: OpsPlanGrant, week: number, review: OpsPlanWeekReview | null): Promise<OpsWeekReviewView> {
  return (await buildViewFull(row, week, review)).view;
}

/** 给模型的那份另外带上：线索三步哪几步老板真填过（没填的页面上是 0，给模型要写成没填），和经营形态。 */
async function buildViewFull(row: OpsPlanGrant, week: number, review: OpsPlanWeekReview | null): Promise<{ view: OpsWeekReviewView; known: Record<FunnelKey, boolean>; leadsFromPosts: boolean; form: string | null }> {
  const form = await userForm({ id: row.userId!, tenantId: row.tenantId! });
  const startDate = dateKey(row.startAt!);
  const r = weekRange(startDate, week);
  const { stages, tasks, rows } = await grantTasks(row);
  const weekTasks = tasks.filter((t) => t.week === week);
  const mid = r.startDate < startDate ? startDate : r.startDate;
  const stageIndex = Math.max(0, stages.findIndex((s) => s.startDate <= mid && mid <= s.endDate));
  const daily = await prisma.casefileMetric.findMany({
    where: { userId: row.userId!, tenantId: row.tenantId!, date: { gte: r.startDate, lte: r.endDate } },
    select: { leads: true, consults: true, deals: true },
  });
  const account = accountTotal((await accountByGrant(row.id)).get(week) ?? []);
  const summary = weekSummary(weekTasks.map((t) => ({ published: t.status === 'published', metrics: t.metrics })), daily, review?.followers ?? null,
    { account, funnel: weekFunnelOf(review?.funnelJson) });
  const targets = judgeTargets(stages[stageIndex]?.metrics ?? [], summary, form);
  const { avgPlays: _a, profileVisits: _p, hasDaily: _h, known, leadsFromPosts, ...publicSummary } = summary;
  // 下周能被调整改到的：还没开始制作的，加上已做好、还没发布的（改完放回待确认）。
  const nextOpen = rows.filter((o) => weekOf(startDate, o.date) === week + 1 && (isOpen(o) || isMadeUnpublished(o)));
  const reopen = (await prisma.opsPlanOutbox.findMany({ where: { grantId: row.id, kind: 'reopen' }, orderBy: { createdAt: 'asc' } }))
    .filter((x) => x.week === week + 1)
    .map((x) => ({ requestId: x.requestId, taskIds: (x.payloadJson as { taskIds?: string[] }).taskIds ?? [], status: x.status as 'pending' | 'sent' | 'failed' }));
  const applied = appliedOf(review);
  const appliedIds = new Set(applied.map((a) => a.adjustmentId));
  const adj = adjustmentsOf(review);
  const today = shanghaiClock(now());
  const view: OpsWeekReviewView = {
    week, ...r, stageIndex, stageName: stages[stageIndex]?.name ?? '',
    summary: publicSummary,
    targets, metCount: targets.filter((t) => t.state === 'met').length,
    posts: weekTasks.map((t) => ({ taskId: t.id, date: t.date, contentType: t.contentType, contentLabel: t.contentLabel, title: t.title, status: t.status, metrics: t.metrics ? normalizeMetrics(t.metrics) : null })),
    judgments: (review?.judgmentsJson as OpsWeekReviewView['judgments']) ?? null,
    adjustments: adj ? adj.map((a): OpsWeekAdjustment => ({
      ...a, applied: appliedIds.has(a.id),
      taskIds: appliedIds.has(a.id) ? applied.filter((x) => x.adjustmentId === a.id && x.taskId).map((x) => x.taskId) : nextOpen.filter((o) => o.contentType === a.contentType).map((o) => o.id),
    })) : null,
    applied: applied.filter((x) => x.taskId).map((x) => ({ ...x, reopened: x.reopened === true })),
    reopen,
    generatedAt: review?.generatedAt?.toISOString() ?? null,
    canGenerate: row.status === 'active' && canReviewWeek(startDate, week, today),
    // 填了账号整周数的周，不再逐条追问。
    missing: account ? [] : weekTasks.filter((t) => t.status === 'published' && !(t.metrics && Object.keys(normalizeMetrics(t.metrics)).length))
      .map((t) => ({ taskId: t.id, title: t.title, date: t.date })),
    missingFollowers: (review?.followers ?? null) == null,
    funnelLabels: opsFunnelLabels(form),
  };
  return { view, known, leadsFromPosts, form };
}

export async function weekReviewView(user: Actor, grantId: string, rawWeek: string): Promise<OpsWeekReviewView> {
  const row = await userGrant(user, grantId);
  const week = parseWeek(rawWeek);
  const review = await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } } });
  return buildView(row, week, review);
}

// —— 模型 ——

const WeeklySchema = z.object({
  // 契约是三句（有效 / 待改进 / 暂缓）。少一类就走网关的纠错轮，不把半份复盘存下来（2026-12-09 真实模型验证 1/15 只回了一句）。
  judgments: z.array(z.object({ kind: z.enum(['effective', 'improve', 'hold']), text: z.string().trim().min(1).max(120) })).min(3).max(6)
    .refine((js) => ['effective', 'improve', 'hold'].every((k) => js.some((j) => j.kind === k)), { message: 'judgments 必须各有一条 effective、improve、hold' }),
  adjustments: z.array(z.object({
    contentType: z.string(), title: z.string().trim().min(1).max(40), desc: z.string().trim().min(1).max(100),
  })).max(3).catch([]),
});
type WeeklyRaw = z.infer<typeof WeeklySchema>;
export type WeeklyModel = (args: { system: string; user: string; usageMeta?: UsageMeta }) => Promise<{ data: WeeklyRaw | null; attempts: number; live: boolean }>;
const defaultModel: WeeklyModel = (args) => structuredMetered(WeeklySchema, {
  system: args.system, user: args.user, maxChars: 10_200, maxTokens: 1500, allowAux: false, usageMeta: args.usageMeta,
});
/** 调用方给的记账口径（参谋运行时给，老网页路径不给 = 照旧记成 aux）。 */
export interface WeeklyRunOptions { usageMeta?: UsageMeta }
let weeklyModel: WeeklyModel = defaultModel;
export function __setOpsWeeklyModelForTest(fn: WeeklyModel | null): void { weeklyModel = fn ?? defaultModel; }

/** 周复盘（生成 + 采纳共用）每天的次数。 */
async function reserveWeekRun(grantId: string, week: number): Promise<void> {
  const today = dateKey(now());
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsweek:${grantId}:${week}`}))`;
    const r = await tx.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId, week } }, select: { genDate: true, genCount: true } });
    const count = r?.genDate === today ? r.genCount : 0;
    if (count >= OPS_MODEL_DAILY_LIMIT) throw new OpsPlanError('今天复盘的次数用完了，明天再试', 429, 'REVIEW_DAILY_LIMIT');
    await tx.opsPlanWeekReview.update({ where: { grantId_week: { grantId, week } }, data: { genDate: today, genCount: count + 1 } });
  });
}

export function weeklyPrompt(row: OpsPlanGrant, view: OpsWeekReviewView, nextTypes: Map<OpsContentType, number>, rules: string[],
  extra: { known: Record<FunnelKey, boolean>; leadsFromPosts?: boolean; form: string | null }): string {
  const s = view.summary;
  const [l1, l2, l3] = view.funnelLabels;
  // 线索三步老板一天、一周都没填时，页面上的合计是 0；给模型必须写成没填，否则它会拿每条的线索来「对账」。
  const f = (k: FunnelKey) => (extra.known[k] ? String(s[k]) : '-');
  const L: string[] = ['【方案】', `${row.planName}｜第 ${view.week} 周（${view.startDate} 至 ${view.endDate}）｜${view.stageName}`];
  L.push('', '【生意】', `经营形态：${(extra.form && businessFormLabel(extra.form)) || '没确认'}`);
  L.push('', '【本周数字】',
    `发布 ${s.published} / ${s.planned}｜播放 ${s.plays}｜完播率 ${s.completionRate ?? '-'}%｜同城占比 ${s.localShare ?? '-'}%｜互动率 ${s.engagementRate ?? '-'}%｜涨粉 ${s.followersGained}｜粉丝 ${s.followers ?? '-'}｜${l1} ${f('leads')}｜${l2} ${f('consults')}｜${l3} ${f('deals')}`);
  const unknown = (['leads', 'consults', 'deals'] as FunnelKey[]).filter((k) => !extra.known[k]);
  const labelOf: Record<FunnelKey, string> = { leads: l1, consults: l2, deals: l3 };
  L.push('', '【数据缺口】');
  if (!view.missing.length && !view.missingFollowers && !unknown.length) L.push('（没有）');
  view.missing.forEach((m) => L.push(`- 已发布但没有回填：${m.date}《${m.title ?? '无标题'}》`));
  if (view.missingFollowers) L.push('- 本周粉丝总数没有填');
  if (unknown.length) L.push(`- 本周${unknown.map((k) => labelOf[k]).join('、')}的整周合计没有填（只是整周合计没填；每条内容的数字回填了没有，以上面「已发布但没有回填」为准）`);
  if (extra.leadsFromPosts) L.push(`- 本周${l1}是各条内容回填的${l1}加起来的，没有按周或每天填`);
  L.push('', '【阶段指标】');
  if (!view.targets.length) L.push('（没有）');
  const stateText = { met: '已达标', unmet: '未达标', nodata: '没有数据' } as const;
  view.targets.forEach((t) => L.push(`- ${t.label}：${t.value ?? '-'}｜达标线 ${t.threshold ?? '-'}｜${stateText[t.state]}`));
  L.push('', '【本周每条】');
  view.posts.forEach((p) => {
    const m = p.metrics ?? {};
    L.push(`- ${p.contentLabel}｜${p.title ?? '（无标题）'}｜${p.date}｜播放 ${m.plays ?? '-'}｜完播 ${m.completionRate ?? '-'}%｜互动 ${m.interactions ?? '-'}｜同城 ${m.localShare ?? '-'}%｜涨粉 ${m.followersGained ?? '-'}｜${l1} ${m.leads ?? '-'}`);
  });
  L.push('', '【下周任务】');
  if (!nextTypes.size) L.push('（没有可以调整的任务）');
  for (const [t, n] of nextTypes) L.push(`- ${t}（${opsContentLabel(t)}）：${n} 条`);
  L.push('', '【方法规则】');
  if (!rules.length) L.push('（没有）');
  rules.forEach((r) => L.push(`- ${r}`));
  return L.join('\n').slice(0, 10_000);
}

export async function generateWeekReview(user: Actor, grantId: string, rawWeek: string, opts: WeeklyRunOptions = {}): Promise<OpsWeekReviewView> {
  const row = await userGrant(user, grantId);
  if (row.status === 'revoked') throw new OpsPlanError('这份方案已经撤销', 409, 'OPS_PLAN_REVOKED');
  const week = parseWeek(rawWeek);
  const startDate = dateKey(row.startAt!);
  if (!canReviewWeek(startDate, week, shanghaiClock(now()))) throw new OpsPlanError('这一周还没结束，周六以后可以复盘', 409, 'OPS_WEEK_NOT_ENDED');
  await reviewRow(row.id, week, startDate);
  await reserveWeekRun(row.id, week);
  const { view, known, leadsFromPosts, form } = await buildViewFull(row, week, await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } } }));
  const { rows } = await grantTasks(row);
  const nextTypes = new Map<OpsContentType, number>();
  rows.filter((o) => weekOf(startDate, o.date) === week + 1 && isOpen(o))
    .forEach((o) => { const t = (o.contentType ?? 'persona') as OpsContentType; nextTypes.set(t, (nextTypes.get(t) ?? 0) + 1); });
  const rules = rulesFor(snapshotOf(row).rules ?? [], [...new Set([...view.posts.map((p) => p.contentType), ...nextTypes.keys()])]);
  const out = await retryThrownOnce(() => weeklyModel({ system: loadOpsPrompt('ops-plan-weekly.md'), user: weeklyPrompt(row, view, nextTypes, rules, { known, leadsFromPosts, form }), usageMeta: opts.usageMeta }));
  if (!out.live) throw new OpsPlanError('复盘服务暂时不可用，请稍后再试', 503, 'AI_UNAVAILABLE');
  if (!out.data) {
    if (out.attempts <= 1) throw new OpsPlanError('复盘服务暂时不可用，请稍后再试', 503, 'AI_UNAVAILABLE');
    throw new OpsPlanError('这次复盘没写好，请再试一次', 502, 'REVIEW_INVALID');
  }
  const order = { effective: 0, improve: 1, hold: 2 } as const;
  const judgments = [...out.data.judgments].sort((a, b) => order[a.kind] - order[b.kind])
    .filter((j, i, arr) => arr.findIndex((x) => x.kind === j.kind) === i);
  const seen = new Set<string>();
  const adjustments: StoredAdjustment[] = out.data.adjustments
    .filter((a) => (OPS_CONTENT_KEYS as readonly string[]).includes(a.contentType) && nextTypes.has(a.contentType as OpsContentType))
    .filter((a) => !seen.has(a.contentType) && seen.add(a.contentType))
    .map((a) => ({ id: randomUUID(), contentType: a.contentType as OpsContentType, title: a.title, desc: a.desc }));
  // 重新生成时，已采纳过的调整保留（记录要能对上），新的只补没采纳过的类型。
  const prev = await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } } });
  const appliedIds = new Set(appliedOf(prev).map((a) => a.adjustmentId));
  const kept = (adjustmentsOf(prev) ?? []).filter((a) => appliedIds.has(a.id));
  const merged = [...kept, ...adjustments.filter((a) => !kept.some((k) => k.contentType === a.contentType))].slice(0, 3);
  const updated = await prisma.opsPlanWeekReview.update({
    where: { grantId_week: { grantId: row.id, week } },
    data: { judgmentsJson: judgments as Prisma.InputJsonValue, adjustmentsJson: merged as unknown as Prisma.InputJsonValue, generatedAt: now() },
  });
  return buildView(row, week, updated);
}

// —— 采纳 ——

export async function applyWeekAdjustments(user: Actor, grantId: string, rawWeek: string, body: unknown, opts: WeeklyRunOptions = {}): Promise<OpsWeekReviewView> {
  const row = await userGrant(user, grantId);
  if (row.status === 'revoked') throw new OpsPlanError('这份方案已经撤销', 409, 'OPS_PLAN_REVOKED');
  const week = parseWeek(rawWeek);
  const parsed = z.object({ adjustmentIds: z.array(z.string().min(1).max(64)).min(1).max(3) }).safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError('请至少选择一条建议', 400, 'BAD_REQUEST');
  const review = await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } } });
  const all = adjustmentsOf(review);
  if (!review || !all) throw new OpsPlanError('这一周还没有复盘', 409, 'OPS_WEEK_NOT_REVIEWED');
  const appliedIds = new Set(appliedOf(review).map((a) => a.adjustmentId));
  const picked = all.filter((a) => parsed.data.adjustmentIds.includes(a.id) && !appliedIds.has(a.id));
  if (parsed.data.adjustmentIds.some((id) => !all.some((a) => a.id === id))) throw new OpsPlanError('没有这条建议', 404, 'OPS_ADJUSTMENT_NOT_FOUND');
  if (!picked.length) return buildView(row, week, review);   // 都采纳过：幂等

  const startDate = dateKey(row.startAt!);
  const { rows } = await grantTasks(row);
  const targets = rows.filter((o) => weekOf(startDate, o.date) === week + 1 && (isOpen(o) || isMadeUnpublished(o)) && picked.some((a) => a.contentType === o.contentType));
  const byTask = new Map(targets.map((o) => [o.id, picked.find((a) => a.contentType === o.contentType)!]));
  const beforeTitle = new Map(targets.map((o) => [o.id, (o.opsTopicJson as StoredTopic | null)?.title ?? null]));
  let topics = new Map<string, StoredTopic>();
  if (targets.length) {
    await reserveWeekRun(row.id, week);
    ({ topics } = await draftTopics(row, week + 1, { taskIds: targets.map((o) => o.id), overwrite: true, directions: picked, skipReserve: true, includeMade: true, usageMeta: opts.usageMeta }));
    // 一条都没写好按模型失败算：整批不改，可以重试。
    if (!topics.size) throw new OpsPlanError('这次调整没写好，请再试一次', 502, 'TOPICS_INVALID');
  }
  const at = now().toISOString();
  const updated = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsweek:${row.id}:${week}`}))`;
    const fresh = await tx.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } } });
    const freshApplied = appliedOf(fresh);
    const done = new Set(freshApplied.map((a) => a.adjustmentId));
    const still = picked.filter((a) => !done.has(a.id));
    if (!still.length) return fresh!;
    const stillIds = new Set(still.map((a) => a.id));
    const mine = new Map([...topics].filter(([taskId]) => stillIds.has(byTask.get(taskId)!.id)));
    const adjustOf = (taskId: string) => ({ opsAdjustJson: { reviewWeek: week, adjustmentId: byTask.get(taskId)!.id, title: byTask.get(taskId)!.title } });
    const openWritten = await writeTopics(tx, mine, true, adjustOf);
    // 已做好、还没发布的：选题照样改，内容不重做，通知声量AI 放回待确认（不扣额度、不动已发布的）。
    const made = new Map([...mine].filter(([taskId]) => !openWritten.includes(taskId)));
    const madeWritten = made.size ? await writeMadeTopics(tx, made, adjustOf) : [];
    const written = [...openWritten, ...madeWritten];
    const records: StoredApplied[] = written.map((taskId) => ({
      adjustmentId: byTask.get(taskId)!.id, taskId,
      before: { title: beforeTitle.get(taskId) ?? null }, after: { title: mine.get(taskId)!.title }, at,
      reopened: madeWritten.includes(taskId),
    }));
    if (madeWritten.length) {
      await enqueueReopen(tx, { grantId: row.id, orderNo: row.orderNo, week: week + 1, taskIds: madeWritten });
    }
    // 下周这一类已经没有能改的任务：记一条空记录，表示这条建议已经采纳过。
    for (const a of still) if (!records.some((r) => r.adjustmentId === a.id)) records.push({ adjustmentId: a.id, taskId: '', before: { title: null }, after: { title: null }, at });
    await tx.auditLog.create({
      data: { tenantId: row.tenantId!, userId: row.userId!, action: 'user.opsplan.adjust', payloadJson: { grantId: row.id, week, adjustments: still.map((a) => a.id), tasks: written } },
    });
    return tx.opsPlanWeekReview.update({
      where: { grantId_week: { grantId: row.id, week } },
      data: { appliedJson: [...freshApplied, ...records] as unknown as Prisma.InputJsonValue },
    });
  });
  // 改了选题的任务重新登记给声量AI（已在做、已做好的声量AI 只跟发布时间和平台）。
  await queueRegistrationsQuietly(row.id);
  return buildView(row, week, updated);
}
