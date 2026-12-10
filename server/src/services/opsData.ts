// 运营方案 · 数据页与行业对比（第四段）。契约 docs/OPS_PLAN_SEGMENT4_CONTRACT.md §4、§5。
// - 所有数字由代码从回填（ops_post_metric 缓存在任务上）、「今天」页每天填的线索三步、经营周报里算，不调模型。
// - 行业对比只有两种来源：平台内同行（同行业同经营形态、至少 10 人）和运营录入的 IndustryBenchmark；都没有就是「暂无对比」。
import { processingImport } from './opsBizImport.js';
import { Prisma } from '@prisma/client';
import type {
  OpsBenchRow, OpsDataSourceState, OpsDataView, OpsMetricSourceKind, OpsPlanTask, OpsPostMetrics, OpsTargetState,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { DATA_SOURCES } from '../data/dataSources.js';
import { OPS_PEER_MIN_SAMPLE, opsFunnelLabels } from '../data/opsPlan.js';
import { OpsPlanError, grantTasks, userGrant } from './opsPlanGrant.js';
import { addDays, weekOf, weekRange } from './opsSchedule.js';
import { accountByGrant, accountTotal, currentByGrant, fieldsFor, mergeWeek, normalizeMetrics, totalOf } from './opsMetrics.js';
import { judgeTargets, postLeads, weekFunnelOf, weekSummary, withDerived } from './opsWeekly.js';
import { bizRows } from './opsBiz.js';
import { factsFor, freshComment } from './opsComments.js';
import { confirmedForms, confirmedIndustryKey, profileSnapshot } from './businessProfile.js';

type Actor = { id: string; tenantId: string };
type Range = OpsDataView['range'];

const fmt = (n: number) => n.toLocaleString('en-US');
const mmdd = (d: string) => d.slice(5);

/** 一组任务的合计：计数相加、比例按播放加权，互动率缺时按互动 / 播放补。 */
export function rangeTotals(posts: (OpsPostMetrics | null)[]): OpsPostMetrics & { posts: number } {
  const ms = posts.filter((m): m is OpsPostMetrics => !!m).map(withDerived);
  const t = totalOf(ms) ?? {};
  return { ...withDerived(t), posts: ms.length };
}

/** 中位数；空数组为 null。 */
export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** 对比用的几项：同一套口径，算自己的和同行的。 */
export interface BenchInputs { posts: OpsPostMetrics[]; leads: number | null; consults: number | null; deals: number | null }
export function benchValues(x: BenchInputs): Record<string, number | null> {
  const t = rangeTotals(x.posts);
  const plays = t.plays ?? 0;
  const leads = x.leads ?? postLeads(x.posts);   // 每天没填时用按条回填的咨询数
  return {
    completion_rate: t.completionRate ?? null,
    engagement_rate: t.engagementRate ?? null,
    local_play_share: t.localShare ?? null,
    leads_per_1k: leads != null && plays > 0 ? round1((leads / plays) * 1000) : null,
    consult_to_deal: x.consults != null && x.consults > 0 && x.deals != null ? Math.round((x.deals / x.consults) * 100) : null,
  };
}

function sourceOf(list: { source: OpsMetricSourceKind; at: Date }[]): OpsDataSourceState {
  if (!list.length) return { kind: 'none', at: null };
  const kinds = new Set(list.map((x) => x.source));
  const at = list.reduce((a, x) => (x.at > a ? x.at : a), list[0].at);
  return { kind: kinds.size > 1 ? 'mixed' : [...kinds][0], at: at.toISOString() };
}

async function dailyByRange(userId: string, tenantId: string, start: string, end: string) {
  return prisma.casefileMetric.findMany({
    where: { userId, tenantId, date: { gte: start, lte: end } }, select: { date: true, leads: true, consults: true, deals: true, savedAt: true },
  });
}

function sumDaily(rows: { leads: number; consults: number; deals: number }[]) {
  if (!rows.length) return { leads: null, consults: null, deals: null };
  return {
    leads: rows.reduce((a, r) => a + r.leads, 0),
    consults: rows.reduce((a, r) => a + r.consults, 0),
    deals: rows.reduce((a, r) => a + r.deals, 0),
  };
}

// —— 行业对比 ——

const BENCH_WINDOW_DAYS = 28;
const PEER_SCAN_LIMIT = 300;

/**
 * 对比窗口里的数字（自己和同行同一套口径）：按条回填各算一条；整周都在窗口里、又填了账号整周数的周，
 * 那一周合成一条（账号整周有的项覆盖按条加起来的，不相加）。
 */
async function windowMetrics(grantIds: string[], start: string, end: string): Promise<OpsPostMetrics[]> {
  if (!grantIds.length) return [];
  const grants = await prisma.opsPlanGrant.findMany({ where: { id: { in: grantIds } }, select: { id: true, startAt: true } });
  const orders = await prisma.casefileOrder.findMany({
    where: { opsGrantId: { in: grantIds }, date: { gte: start, lte: end }, opsMetricsJson: { not: Prisma.DbNull } },
    select: { opsGrantId: true, date: true, opsMetricsJson: true },
  });
  const out: OpsPostMetrics[] = [];
  for (const g of grants) {
    if (!g.startAt) continue;
    const sd = dateKey(g.startAt);
    const acc = await accountByGrant(g.id);
    const mine = orders.filter((o) => o.opsGrantId === g.id);
    const merged = new Set<number>();
    for (const [w, list] of acc) {
      const r = weekRange(sd, w);
      if (r.startDate < start || r.endDate > end) continue;
      const m = mergeWeek(totalOf(mine.filter((o) => weekOf(sd, o.date) === w).map((o) => withDerived(normalizeMetrics(o.opsMetricsJson as OpsPostMetrics)))), accountTotal(list));
      if (m) { out.push(m); merged.add(w); }
    }
    for (const o of mine) if (!merged.has(weekOf(sd, o.date))) out.push(o.opsMetricsJson as OpsPostMetrics);
  }
  return out;
}

/** 同行：同行业、同经营形态的其他开通方案用户，近 4 周（按任务日期），每人一个值再取中位数。 */
async function peerValues(selfUserId: string, industry: string | null, form: string | null, start: string, end: string): Promise<{ values: Record<string, number[]> }> {
  const values: Record<string, number[]> = {};
  if (!industry || !form) return { values };
  const grants = await prisma.opsPlanGrant.findMany({
    where: { status: { in: ['active', 'revoked'] }, userId: { not: selfUserId }, startAt: { not: null } },
    select: { id: true, userId: true, tenantId: true }, orderBy: { createdAt: 'desc' }, take: PEER_SCAN_LIMIT,
  });
  const byUser = new Map<string, { tenantId: string; grantIds: string[] }>();
  for (const g of grants) {
    if (!g.userId || !g.tenantId) continue;
    const u = byUser.get(g.userId) ?? { tenantId: g.tenantId, grantIds: [] };
    u.grantIds.push(g.id);
    byUser.set(g.userId, u);
  }
  for (const [userId, u] of byUser) {
    const snap = await profileSnapshot({ id: userId, tenantId: u.tenantId }, []);
    if (confirmedIndustryKey(snap) !== industry || confirmedForms(snap)[0] !== form) continue;
    const posts = await windowMetrics(u.grantIds, start, end);
    const daily = sumDaily(await dailyByRange(userId, u.tenantId, start, end));
    if (!posts.length && daily.leads == null) continue;
    const v = benchValues({ posts, ...daily });
    for (const [k, x] of Object.entries(v)) if (x != null) (values[k] ??= []).push(x);
  }
  return { values };
}

const BENCH_ROWS: { key: string; label: (l: [string, string, string]) => string; unit: string; forms?: 'local' | 'other' }[] = [
  { key: 'completion_rate', label: () => '完播率', unit: '%' },
  { key: 'engagement_rate', label: () => '互动率', unit: '%' },
  { key: 'leads_per_1k', label: (l) => `每千次播放的${l[0]}`, unit: '' },
  { key: 'local_play_share', label: () => '同城播放占比', unit: '%', forms: 'local' },
  { key: 'consult_to_deal', label: (l) => `${l[1]}到${l[2]}`, unit: '%', forms: 'other' },
];

export async function benchRows(user: Actor, args: { form: string | null; industryKey: string | null; industryRaw: string | null; industryLabel: string | null; formLabel: string | null }): Promise<OpsBenchRow[]> {
  const end = addDays(dateKey(now()), -1);
  const start = addDays(end, -(BENCH_WINDOW_DAYS - 1));
  const labels = opsFunnelLabels(args.form);
  const ownGrants = await prisma.opsPlanGrant.findMany({ where: { userId: user.id, tenantId: user.tenantId }, select: { id: true } });
  const own = await windowMetrics(ownGrants.map((g) => g.id), start, end);
  const you = benchValues({ posts: own, ...sumDaily(await dailyByRange(user.id, user.tenantId, start, end)) });
  const peers = await peerValues(user.id, args.industryKey, args.form, start, end);
  const peerName = [args.industryLabel, args.formLabel].filter(Boolean).join(' · ');
  const rows: OpsBenchRow[] = [];
  for (const def of BENCH_ROWS) {
    if (def.forms === 'local' && args.form !== 'local_store') continue;
    if (def.forms === 'other' && args.form === 'local_store') continue;
    const mine = you[def.key];
    const sample = peers.values[def.key] ?? [];
    let med: number | null = null;
    let basis: OpsBenchRow['basis'] = null;
    let basisText: string;
    if (sample.length >= OPS_PEER_MIN_SAMPLE) {
      med = round1(median(sample)!);
      basis = 'peers';
      basisText = `${peerName} ${sample.length} 个账号近 4 周的中位数`;
    } else {
      const ib = args.industryRaw ? await prisma.industryBenchmark.findFirst({
        where: { industry: args.industryRaw, revenueBand: '*', metricKey: def.key, enabled: true, p50: { not: null } },
      }) : null;
      if (ib?.p50 != null) {
        med = ib.p50;
        basis = 'industry_benchmark';
        basisText = `行业基准${ib.source ? `（${ib.source}）` : ''}`;
      } else {
        basisText = !args.industryKey || !args.form
          ? '暂无对比：企业资料里还没确认行业和经营形态'
          : `暂无对比：同行样本不足 ${OPS_PEER_MIN_SAMPLE} 个（现有 ${sample.length} 个）`;
      }
    }
    rows.push({
      key: def.key, label: def.label(labels), unit: def.unit, you: mine,
      median: med, gap: mine != null && med != null ? round1(mine - med) : null, basis, basisText,
    });
  }
  return rows;
}

// —— 数据页 ——

function pickWeek(startDate: string, totalWeeks: number, today: string): number {
  const cur = weekOf(startDate, today);
  const ended = weekRange(startDate, cur).endDate < today ? cur : cur - 1;
  return Math.max(1, Math.min(totalWeeks, ended));
}

export async function opsDataView(user: Actor, grantId: string, rawRange: unknown): Promise<OpsDataView> {
  const range: Range = rawRange === 'stage' || rawRange === 'all' ? rawRange : 'week';
  if (rawRange != null && rawRange !== '' && rawRange !== range) throw new OpsPlanError('range 只能是 week、stage、all', 400, 'BAD_REQUEST');
  const row = await userGrant(user, grantId);
  const startDate = dateKey(row.startAt!);
  const today = dateKey(now());
  const { stages, tasks, rows: orderRows } = await grantTasks(row);
  const lastDate = stages.length ? stages[stages.length - 1].endDate : startDate;
  const totalWeeks = weekOf(startDate, lastDate);
  const week = pickWeek(startDate, totalWeeks, today);
  const wr = weekRange(startDate, week);

  const snap = await profileSnapshot(user, []);
  const form = confirmedForms(snap)[0] ?? null;
  const industryKey = confirmedIndustryKey(snap);
  const val = (k: Parameters<typeof snap.items.get>[0]) => {
    const it = snap.items.get(k);
    return it && it.status === 'confirmed' ? it.value : null;
  };
  const formLabel = val('business_forms');
  const industryLabel = val('industry');
  const companyLine = [val('company_name'), formLabel, industryLabel].filter(Boolean).join(' · ') || null;
  const labels = opsFunnelLabels(form);

  // 范围
  let start = wr.startDate, end = wr.endDate, rangeLabel = `第 ${week} 周（${mmdd(wr.startDate)} 至 ${mmdd(wr.endDate)}）`;
  if (range === 'stage') {
    const mid = wr.startDate < startDate ? startDate : wr.startDate;
    const st = stages.find((s) => s.startDate <= mid && mid <= s.endDate) ?? stages[0];
    const yesterday = addDays(today, -1);
    start = st.startDate;
    end = st.endDate < yesterday ? st.endDate : yesterday < st.startDate ? st.startDate : yesterday;
    rangeLabel = `${st.name}（${mmdd(start)} 至 ${mmdd(end)}）`;
  } else if (range === 'all') {
    start = startDate; end = wr.endDate;
    rangeLabel = `第 1 至 ${week} 周（${mmdd(start)} 至 ${mmdd(end)}）`;
  }

  const current = await currentByGrant(row.id);
  const inRange = (t: OpsPlanTask) => t.date >= start && t.date <= end;
  const rangeTasks = tasks.filter((t) => inRange(t) && (t.status === 'published' || current.has(t.id)));
  const fields = fieldsFor(row, form);
  const extra = fields.find((f) => f.key === 'localShare' || f.key === 'profileVisits');

  // 每周数字（趋势、比上周用）
  const reviews = await prisma.opsPlanWeekReview.findMany({ where: { grantId: row.id }, select: { week: true, followers: true, judgmentsJson: true, generatedAt: true, funnelJson: true } });
  const followersOf = (w: number) => reviews.find((r) => r.week === w)?.followers ?? null;
  // 两种粒度不相加：一周里账号整周数有的项覆盖按条加起来的（mergeWeek）；跨周再按周合起来。
  const accounts = await accountByGrant(row.id);
  const accountOf = (w: number) => accountTotal(accounts.get(w) ?? []);
  const mergedWeek = (w: number, list: OpsPlanTask[]) => {
    const m = mergeWeek(totalOf(list.filter((t) => t.metrics).map((t) => withDerived(normalizeMetrics(t.metrics!)))), accountOf(w));
    return m ? withDerived(m) : null;
  };
  const weekTotals = (w: number) => rangeTotals([mergedWeek(w, tasks.filter((t) => t.week === w))]);
  const kpiValue = (key: string, t: ReturnType<typeof rangeTotals>, followers: number | null): number | null => {
    switch (key) {
      case 'plays': return t.plays ?? null;
      case 'completionRate': return t.completionRate ?? null;
      case 'interactions': return t.interactions ?? t.engagementRate ?? null;
      case 'followers': return followers;
      case 'localShare': return t.localShare ?? null;
      case 'profileVisits': return t.profileVisits ?? null;
      default: return null;
    }
  };
  const lastFollowersUpTo = (w: number) => {
    for (let i = w; i >= 1; i -= 1) { const f = followersOf(i); if (f != null) return f; }
    return null;
  };
  const endWeek = weekOf(startDate, end);
  const rangeWeeks = Array.from({ length: Math.max(0, weekOf(startDate, end) - weekOf(startDate, start) + 1) }, (_, i) => weekOf(startDate, start) + i);
  const totals = rangeTotals(rangeWeeks.map((w) => mergedWeek(w, rangeTasks.filter((t) => t.week === w))));
  const followers = lastFollowersUpTo(endWeek);

  // 本周达标（只有「最近一周」给）
  let targetByKpi = new Map<string, { state: OpsTargetState; threshold: number | null }>();
  if (range === 'week') {
    const daily = await dailyByRange(user.id, user.tenantId, wr.startDate, wr.endDate);
    const sum = weekSummary(tasks.filter((t) => t.week === week).map((t) => ({ published: t.status === 'published', metrics: t.metrics })), daily, followersOf(week),
      { account: accountOf(week), funnel: weekFunnelOf(reviews.find((r) => r.week === week)?.funnelJson) });
    const mid = wr.startDate < startDate ? startDate : wr.startDate;
    const st = stages.find((s) => s.startDate <= mid && mid <= s.endDate);
    const map: Record<string, string> = { completion_rate: 'completionRate', local_play_share: 'localShare', followers: 'followers', profile_visits: 'profileVisits', engagement_rate: 'interactions' };
    for (const t of judgeTargets(st?.metrics ?? [], sum, form)) if (map[t.key]) targetByKpi.set(map[t.key], { state: t.state, threshold: t.threshold });
  }

  const kpiDefs: { key: string; label: string; unit: string }[] = [
    { key: 'plays', label: '播放', unit: '次' },
    { key: 'completionRate', label: '完播率', unit: '%' },
    { key: 'interactions', label: '互动', unit: totals.interactions === undefined && totals.engagementRate !== undefined ? '%' : '次' },
    { key: 'followers', label: '粉丝', unit: '人' },
    ...(extra ? [{ key: extra.key, label: extra.label, unit: extra.unit }] : []),
  ];
  const postSources = [
    ...rangeTasks.flatMap((t) => (current.get(t.id) ?? []).map((x) => ({ source: x.source, at: x.at }))),
    ...rangeWeeks.flatMap((w) => (accounts.get(w) ?? []).map((x) => ({ source: x.source, at: x.at }))),
  ];
  const kpis = kpiDefs.map((d): OpsDataView['kpis'][number] => {
    const value = kpiValue(d.key, totals, followers);
    const tgt = targetByKpi.get(d.key);
    let sub: string | null = null;
    if (tgt && tgt.threshold != null && tgt.state !== 'nodata') sub = `目标 ${fmt(tgt.threshold)}${d.unit === '%' ? '%' : ''} · ${tgt.state === 'met' ? '已达标' : '未达标'}`;
    else if (range === 'week' && week > 1 && value != null && (d.key === 'plays' || d.key === 'profileVisits')) {
      const prev = kpiValue(d.key, weekTotals(week - 1), null);
      if (prev != null) sub = `比上周 ${value - prev >= 0 ? '+' : ''}${fmt(value - prev)}`;
    } else if (d.key === 'interactions' && value != null && d.unit === '次') sub = '点赞、评论、转发';
    const trend = Array.from({ length: 5 }, (_, i) => endWeek - 4 + i).map((w) => (w < 1 ? null
      : d.key === 'followers' ? followersOf(w) : kpiValue(d.key, weekTotals(w), null)));
    return {
      key: d.key, label: d.label, value, unit: d.unit, sub, state: tgt ? tgt.state : null, trend,
      source: d.key === 'followers'
        ? { kind: followers == null ? 'none' : 'manual', at: null }
        : sourceOf(postSources),
    };
  });

  const facts = factsFor(tasks, stages, form);
  const storedComment = new Map(orderRows.map((o) => [o.id, o.opsCommentJson]));
  const posts = rangeTasks.map((t) => {
    const list = current.get(t.id) ?? [];
    const f = facts.get(t.id) ?? null;
    const comment = freshComment(storedComment.get(t.id) ?? null, f?.hash ?? null);
    return {
      taskId: t.id, date: t.date, contentType: t.contentType, contentLabel: t.contentLabel, title: t.title,
      metrics: t.metrics ? normalizeMetrics(t.metrics) : null, platforms: list.map((x) => x.platform),
      source: sourceOf(list),
      comment, commentPending: !!f && !comment,
    };
  });

  // 线索三步：按周取「今天」页每天填的合计
  const daily = await dailyByRange(user.id, user.tenantId, startDate, addDays(today, 6));
  const funnelWeeks: OpsDataView['funnel']['weeks'] = [];
  const curWeek = Math.min(totalWeeks, weekOf(startDate, today));
  for (let w = 1; w <= curWeek; w += 1) {
    const r = weekRange(startDate, w);
    const rows = daily.filter((d) => d.date >= r.startDate && d.date <= r.endDate);
    const s = sumDaily(rows);
    // 按周回填（MFill）填了的项以它为准，没填的项用每天的合计。
    const rv = reviews.find((x) => x.week === w);
    const wf = weekFunnelOf(rv?.funnelJson);
    const hasWeek = Object.keys(wf).length > 0;
    const fromPosts = postLeads(tasks.filter((t) => t.week === w).map((t) => t.metrics));
    const at = hasWeek ? ((rv!.funnelJson as { at?: string }).at ?? null) : rows.length ? rows.reduce((a, x) => (x.savedAt > a ? x.savedAt : a), rows[0].savedAt).toISOString() : null;
    funnelWeeks.push({
      week: w, label: w === weekOf(startDate, today) ? `本周 · ${mmdd(r.startDate)} 起` : `第 ${w} 周 · ${mmdd(r.startDate)} 起`,
      leads: wf.leads ?? s.leads ?? fromPosts, consults: wf.consults ?? s.consults, deals: wf.deals ?? s.deals,
      filledDays: new Set(rows.map((x) => x.date)).size, source: hasWeek ? 'week' : rows.length ? 'daily' : fromPosts != null ? 'posts' : null, at,
    });
  }

  // 经营数据（画板 4.3）：按经营形态的几项，带已确认 / 待确认
  const industryRaw = snap.confirmed.get('industry') ?? null;
  const business = await bizRows(user, form);

  const bench = await benchRows(user, { form, industryKey, industryRaw, industryLabel, formLabel });

  // 数据来源（六类基础）
  const lastPost = await prisma.opsPostMetric.findFirst({ where: { userId: user.id }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  const lastDaily = await prisma.casefileMetric.findFirst({ where: { userId: user.id, tenantId: user.tenantId }, orderBy: { savedAt: 'desc' }, select: { savedAt: true } });
  const lastBiz = await prisma.opsBizMetric.findFirst({ where: { userId: user.id, tenantId: user.tenantId, status: 'confirmed' }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } });
  const has: Record<string, Date | null> = {
    'content-account': lastPost?.createdAt ?? null,
    funnel: lastDaily?.savedAt ?? null,
    shop: lastBiz?.createdAt ?? null,
    finance: lastBiz?.createdAt ?? null,
  };
  const busy = await processingImport(user);
  const sources = DATA_SOURCES.filter((d) => d.tier === 'basic').map((d) => ({
    key: d.key, label: d.label, covers: d.scope.join('、'),
    state: (d.key === 'finance' && busy ? 'busy' : has[d.key] ? 'has' : 'none') as 'has' | 'none' | 'busy',
    at: has[d.key]?.toISOString() ?? null,
    file: d.key === 'finance' && busy ? busy.fileName : null,
  }));

  const judged = reviews.filter((r) => Array.isArray(r.judgmentsJson) && (r.judgmentsJson as unknown[]).length).sort((a, b) => b.week - a.week)[0];
  const verdict = judged ? { text: (judged.judgmentsJson as { text: string }[])[0].text, week: judged.week } : null;

  const thisWeek = weekRange(startDate, Math.max(1, weekOf(startDate, today)));
  return {
    range, rangeLabel, startDate: start, endDate: end, companyLine, verdict,
    nextBackfillDate: addDays(thisWeek.startDate, 5),
    kpis, posts, funnel: { labels, form, weeks: funnelWeeks }, business, bench, sources,
  };
}
