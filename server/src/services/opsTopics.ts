// 运营方案 · 选题（第三段）。契约 docs/OPS_PLAN_SEGMENT3_CONTRACT.md §2。
// - 一次给一周出选题，一次模型调用；条数、日期、类型、素材由代码定，模型只写标题、原因、要点、拍摄要求。
// - 模型失败不写任何东西，任务保持「待出选题」，可以重试；模型漏掉、写得不合格的那条也保持待出。
// - 只写还没开始制作的任务；写入时按条件更新，期间被回执改了状态的那条不覆盖。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Prisma, type OpsPlanGrant } from '@prisma/client';
import { z } from 'zod';
import type { OpsContentType, OpsPlanTopicsResult } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { retryThrownOnce, structuredMetered } from '../llm/gateway.js';
import type { UsageMeta } from './usage.js';
import { CHAT_TIMEOUT_MS } from '../llm/providerTimeouts.js';
import { OPS_MATERIAL_LABEL, OPS_MODEL_DAILY_LIMIT, OPS_METRIC_LABELS, OPS_OPEN_STATUSES, opsContentLabel, opsFormatText } from '../data/opsPlan.js';
import { profileSnapshot } from './businessProfile.js';
import { readOnboardingState } from './bizOnboarding.js';
import { gatherEvidence, missingOf, verifyBasis, type Evidence } from './opsDiagnosis.js';
import { OpsPlanError, grantTasks, isOpen, snapshotOf, statusOf, userGrant, type OrderRow, type StoredTopic } from './opsPlanGrant.js';
import { weekOf, weekRange } from './opsSchedule.js';
import { isFeatureEnabled } from './featureFlag.js';
import { advisorGrantList } from './advisorFlag.js';
import { queueRegistrationsQuietly } from './opsRegister.js';

type Actor = { id: string; tenantId: string };

// —— 模型 ——

const ids = z.array(z.string()).catch([]).default([]);
const TopicItem = z.object({
  taskId: z.string(),
  title: z.string().trim(),
  why: z.string().trim(),
  points: z.array(z.string().trim()).catch([]),
  shootHint: z.string().trim().nullish().catch(null),
  topics: z.array(z.string()).catch([]).default([]),
  script: z.object({
    shots: z.array(z.object({
      visual: z.string().trim().min(1).max(60), line: z.string().trim().max(80).catch(''),
      seconds: z.number().int().min(1).max(30), shoot: z.boolean().catch(false),
    })).min(2).max(8),
  }).nullish().catch(null),
  items: ids, files: ids, sessions: ids,
});
const TopicsSchema = z.object({ tasks: z.array(z.unknown()).max(40) });
type TopicsRaw = z.infer<typeof TopicsSchema>;
export type TopicsModel = (args: { system: string; user: string; usageMeta?: UsageMeta }) => Promise<{ data: TopicsRaw | null; attempts: number; live: boolean }>;

const MODEL_CHARS = 14_000;
const defaultModel: TopicsModel = (args) => structuredMetered(TopicsSchema, {
  system: args.system, user: args.user, maxChars: MODEL_CHARS + 200, maxTokens: 6000, allowAux: false, usageMeta: args.usageMeta,
  // 一周 7 条连脚本要几千 token：走全局缺省（线上 60s）会在上游慢时整单超时（2026-12-09 真实模型验证，
  // 便宜模型 20–190 秒）。给到对话的 150s，仍在 nginx 180s 之内；出选题都在请求里同步跑。
  timeoutMs: CHAT_TIMEOUT_MS,
});
let topicsModel: TopicsModel = defaultModel;
/** 测试 seam：规则测试不触达真实模型。 */
export function __setOpsTopicsModelForTest(fn: TopicsModel | null): void { topicsModel = fn ?? defaultModel; }

const promptCache = new Map<string, string>();
export function loadOpsPrompt(name: string): string {
  const hit = promptCache.get(name);
  if (hit) return hit;
  // 第三个是参谋运行时的 worker：它在 advisor/ 目录下跑，周复盘、按复盘重出选题也走这里读提示词。
  for (const p of [resolve(process.cwd(), 'prompts', name), resolve(process.cwd(), 'server', 'prompts', name), resolve(process.cwd(), '..', 'server', 'prompts', name)]) {
    try {
      const t = readFileSync(p, 'utf8').trim();
      if (t) { promptCache.set(name, t); return t; }
    } catch { /* 试下一个 */ }
  }
  throw new OpsPlanError('提示词缺失，暂时不能生成', 503, 'AI_UNAVAILABLE');
}

/** 单条核对：标题 1–30、原因 ≤ 80、要点 2–4 条每条 ≤ 40。不合格返回 null（这条保持待出）。 */
export function checkTopic(raw: unknown, allowed: Set<string>): z.infer<typeof TopicItem> | null {
  const p = TopicItem.safeParse(raw);
  if (!p.success || !allowed.has(p.data.taskId)) return null;
  const t = p.data;
  const points = t.points.filter(Boolean);
  if (t.title.length < 1 || t.title.length > 30 || !t.why || t.why.length > 80) return null;
  if (points.length < 2 || points.length > 4 || points.some((x) => x.length > 40)) return null;
  // 脚本是声量AI 制作的依据：没有或镜头不合格，这条保持待出。
  if (!t.script) return null;
  return { ...t, points, topics: cleanTags(t.topics) };
}

/** 话题：去掉 #、空格，去重，每个 1–15 字，最多 5 个。 */
export function cleanTags(raw: string[]): string[] {
  const out: string[] = [];
  for (const r of raw) {
    const s = r.replace(/[#＃\s]/g, '').trim();
    if (s.length < 1 || s.length > 15 || out.includes(s)) continue;
    out.push(s);
    if (out.length >= 5) break;
  }
  return out;
}

// —— 方法规则：按 scope 拼 ——

/** scope 为 all，或等于这一周出现的类型（key 或叫法）的规则；评论回复的不拼。 */
export function rulesFor(rules: { text: string; scope: string }[], types: OpsContentType[]): string[] {
  const keys = new Set<string>(['all', '全部', '通用']);
  for (const t of types) { keys.add(t); keys.add(opsContentLabel(t)); }
  return rules.filter((r) => r.text.trim() && keys.has(r.scope.trim())).map((r) => r.text.trim());
}

// —— 每日次数（同一份开通，自动和手动共用） ——

/** 预占一次；超过回 429。并发由开通行上的 advisory lock 串起来。 */
async function reserveTopicRun(grantId: string): Promise<void> {
  const today = dateKey(now());
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opstopic:${grantId}`}))`;
    const g = await tx.opsPlanGrant.findUnique({ where: { id: grantId }, select: { topicGenDate: true, topicGenCount: true } });
    const count = g?.topicGenDate === today ? g.topicGenCount : 0;
    if (count >= OPS_MODEL_DAILY_LIMIT) throw new OpsPlanError('今天出选题的次数用完了，明天再试', 429, 'TOPICS_DAILY_LIMIT');
    await tx.opsPlanGrant.update({ where: { id: grantId }, data: { topicGenDate: today, topicGenCount: count + 1 } });
  });
}

// —— 给模型看的 ——

/**
 * 老板在这份开通的对话里自己发的话（含开通前跟诸葛说的，开通时并进来了），最近 10 条、每条 120 字。
 * 2026-12-09 三边联调：老板只在对话里说过做美甲，资料行业是「美业」，选题写成了美发。
 */
export async function bossSaid(user: Actor, grantId: string): Promise<string[]> {
  const session = await prisma.session.findFirst({ where: { userId: user.id, tenantId: user.tenantId, opsGrantId: grantId }, select: { id: true } });
  if (!session) return [];
  const rows = await prisma.message.findMany({
    where: { sessionId: session.id, role: 'user' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 10, select: { contentJson: true },
  });
  return rows.reverse()
    .map((r) => ((r.contentJson as { text?: string } | null)?.text ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean).map((t) => (t.length > 120 ? `${t.slice(0, 120)}…` : t));
}

export interface TopicDirection { contentType: OpsContentType; title: string; desc: string }

function buildPrompt(args: {
  grant: OpsPlanGrant; ev: Evidence; missing: string[]; stageName: string; stageMetrics: { key: string; threshold: number | null }[];
  rules: string[]; targets: OrderRow[]; lastWeek: { title: string | null; type: string; m: Record<string, unknown> | null }[];
  usedTitles: string[]; directions: TopicDirection[]; bossSaid?: string[];
}): string {
  const L: string[] = ['【企业资料】'];
  if (!args.ev.items.size) L.push('（还没有）');
  for (const [key, v] of args.ev.items) L.push(`- ${key}（${v.label}）：${v.value}`);
  L.push('', '【资料库】');
  if (!args.ev.files.size) L.push('（还没有）');
  for (const [id, f] of args.ev.files) L.push(`- ${id}：${f.fileName}${f.category ? `（${f.category}）` : ''}｜${f.head}`);
  L.push('', '【对话】');
  if (!args.ev.sessions.size) L.push('（还没有）');
  for (const [id, s] of args.ev.sessions) L.push(`- ${id}：${s.title}`);
  L.push('', '【老板在对话里说过的】（开通前和参谋团对话里老板自己发的，旧的在前）');
  if (!args.bossSaid?.length) L.push('（没有）');
  args.bossSaid?.forEach((t) => L.push(`- ${t}`));
  L.push('', '【还缺的资料】', args.missing.length ? args.missing.join('、') : '（没有）');
  L.push('', '【方案】', `${args.grant.planName}｜本周所在阶段：${args.stageName}`);
  L.push(`阶段指标：${args.stageMetrics.map((m) => `${OPS_METRIC_LABELS[m.key] ?? m.key}${m.threshold == null ? '' : ` ≥ ${m.threshold}`}`).join('；') || '（没有）'}`);
  L.push('', '【方法规则】');
  if (!args.rules.length) L.push('（没有）');
  args.rules.forEach((r) => L.push(`- ${r}`));
  L.push('', `【本周任务】（共 ${args.targets.length} 条，每条都要写，一条不能少）`);
  for (const o of args.targets) {
    const type = (o.contentType ?? 'persona') as OpsContentType;
    const material = (o.opsMaterial as 'shoot' | 'ai' | null) ?? 'ai';
    L.push(`- ${o.id}｜${o.date}｜${opsContentLabel(type)}（${type}）｜${material === 'shoot' ? '需要老板拍' : OPS_MATERIAL_LABEL.ai}｜${opsFormatText(type)}`);
  }
  L.push('', '【上周数据】');
  if (!args.lastWeek.length) L.push('（没有）');
  for (const p of args.lastWeek) {
    const m = p.m ?? {};
    L.push(`- ${p.type}｜${p.title ?? '（无标题）'}｜播放 ${m.plays ?? '-'}｜完播 ${m.completionRate ?? '-'}%｜同城 ${m.localShare ?? '-'}%｜涨粉 ${m.followersGained ?? '-'}`);
  }
  L.push('', '【调整方向】');
  if (!args.directions.length) L.push('（没有）');
  args.directions.forEach((d) => L.push(`- ${opsContentLabel(d.contentType)}（${d.contentType}）：${d.title}。${d.desc}`));
  L.push('', '【用过的标题】', args.usedTitles.length ? args.usedTitles.join('；') : '（没有）');
  return L.join('\n').slice(0, MODEL_CHARS);
}

// —— 生成 ——

export interface TopicRunOptions {
  /** 只出这些任务（周调整用）；缺省 = 这一周还没有选题、还没开始制作的全部任务。 */
  taskIds?: string[];
  /** 周调整：已有选题也重出。 */
  overwrite?: boolean;
  directions?: TopicDirection[];
  /** 已经由调用方预占过次数（周调整共用周复盘的次数）。 */
  skipReserve?: boolean;
  /** 周调整：已做好、还没发布的（待确认 / 已确认）也改选题，之后放回待确认。 */
  includeMade?: boolean;
  /** 记账口径（参谋运行时给；不给 = 照旧记成 aux）。 */
  usageMeta?: UsageMeta;
}

/** 生成并核对，返回每条任务的新选题；不写库。模型失败抛 503 / 502。 */
export async function draftTopics(row: OpsPlanGrant, week: number, opts: TopicRunOptions = {}): Promise<{ targets: OrderRow[]; topics: Map<string, StoredTopic> }> {
  const user: Actor = { id: row.userId!, tenantId: row.tenantId! };
  const startDate = dateKey(row.startAt!);
  const { stages, rows } = await grantTasks(row);
  const inWeek = rows.filter((o) => weekOf(startDate, o.date) === week);
  const want = opts.taskIds ? new Set(opts.taskIds) : null;
  const targets = inWeek.filter((o) => (isOpen(o) || (opts.includeMade && isMadeUnpublished(o))) && (want ? want.has(o.id) : true) && (opts.overwrite || !o.opsTopicJson));
  if (!targets.length) return { targets, topics: new Map() };
  if (!opts.skipReserve) await reserveTopicRun(row.id);

  const snapshot = snapshotOf(row);
  const types = [...new Set(targets.map((o) => (o.contentType ?? 'persona') as OpsContentType))];
  const stageIdx = targets[0].stageIndex ?? 0;
  const state = await readOnboardingState(user.id);
  const snap = await profileSnapshot(user, state.answerFactIds);
  const ev = await gatherEvidence(user, snap);
  const missing = missingOf(snap).map((m) => m.label);
  const lastWeek = rows.filter((o) => weekOf(startDate, o.date) === week - 1 && o.opsMetricsJson)
    .map((o) => ({ title: (o.opsTopicJson as StoredTopic | null)?.title ?? null, type: opsContentLabel((o.contentType ?? 'persona') as OpsContentType), m: o.opsMetricsJson as Record<string, unknown> }));
  const targetIds = new Set(targets.map((t) => t.id));
  const usedTitles = rows.filter((o) => !targetIds.has(o.id) && o.opsTopicJson)
    .map((o) => (o.opsTopicJson as unknown as StoredTopic).title).slice(-60);

  const args = {
    system: loadOpsPrompt('ops-plan-topics.md'),
    user: buildPrompt({
      grant: row, ev, missing, stageName: stages[stageIdx]?.name ?? '', stageMetrics: stages[stageIdx]?.metrics ?? [],
      rules: rulesFor(snapshot.rules ?? [], types), targets, lastWeek, usedTitles, directions: opts.directions ?? [],
      bossSaid: await bossSaid(user, row.id),
    }),
    usageMeta: opts.usageMeta,
  };
  const out = await retryThrownOnce(() => topicsModel(args));
  if (!out.live) throw new OpsPlanError('出选题的服务暂时不可用，请稍后再试', 503, 'AI_UNAVAILABLE');
  if (!out.data) {
    if (out.attempts <= 1) throw new OpsPlanError('出选题的服务暂时不可用，请稍后再试', 503, 'AI_UNAVAILABLE');
    throw new OpsPlanError('这次选题没写好，请再试一次', 502, 'TOPICS_INVALID');
  }
  const topics = new Map<string, StoredTopic>();
  const materialOf = new Map(targets.map((o) => [o.id, o.opsMaterial]));
  for (const raw of out.data.tasks) {
    const t = checkTopic(raw, targetIds);
    if (!t || topics.has(t.taskId)) continue;
    const shoot = materialOf.get(t.taskId) === 'shoot';
    topics.set(t.taskId, {
      title: t.title, why: t.why, points: t.points, topics: t.topics,
      shootHint: shoot ? (t.shootHint?.slice(0, 60) || null) : null,
      // 不用拍的内容，镜头一律不标「要你拍」。
      script: { shots: t.script!.shots.map((x) => ({ ...x, shoot: shoot && x.shoot })) },
      basis: verifyBasis(ev, t), missing,
    });
  }
  return { targets, topics };
}

/** 周调整：已做好、还没发布的内容（待确认 / 已确认）。正在制作、已发布、制作失败的不算。 */
export const OPS_REOPEN_STATUSES = ['review', 'approved'] as const;
export const isMadeUnpublished = (o: Pick<OrderRow, 'opsStatus'>) => (OPS_REOPEN_STATUSES as readonly string[]).includes(statusOf(o));

/** 周调整：给已做好、还没发布的任务改选题（状态仍是待确认 / 已确认才写）。返回写进去的。 */
export async function writeMadeTopics(tx: Prisma.TransactionClient, topics: Map<string, StoredTopic>, extra: (taskId: string) => Prisma.CasefileOrderUpdateManyMutationInput): Promise<string[]> {
  const written: string[] = [];
  for (const [taskId, topic] of topics) {
    const r = await tx.casefileOrder.updateMany({
      where: { id: taskId, opsStatus: { in: [...OPS_REOPEN_STATUSES] } },
      data: { opsTopicJson: topic as unknown as Prisma.InputJsonValue, ...extra(taskId) },
    });
    if (r.count) written.push(taskId);
  }
  return written;
}

/** 按条件写：只写仍未开始制作的；overwrite=false 时只写仍没有选题的。返回写进去的条数。 */
export async function writeTopics(tx: Prisma.TransactionClient, topics: Map<string, StoredTopic>, overwrite: boolean, extra?: (taskId: string) => Prisma.CasefileOrderUpdateManyMutationInput): Promise<string[]> {
  const written: string[] = [];
  for (const [taskId, topic] of topics) {
    const r = await tx.casefileOrder.updateMany({
      where: {
        id: taskId, opsStartedAt: null, OR: [{ opsStatus: null }, { opsStatus: { in: OPS_OPEN_STATUSES } }],
        ...(overwrite ? {} : { opsTopicJson: { equals: Prisma.DbNull } }),
      },
      data: { opsTopicJson: topic as unknown as Prisma.InputJsonValue, ...(extra?.(taskId) ?? {}) },
    });
    if (r.count) written.push(taskId);
  }
  return written;
}

async function runWeek(row: OpsPlanGrant, week: number): Promise<{ generated: number }> {
  const { topics } = await draftTopics(row, week);
  if (!topics.size) return { generated: 0 };
  const written = await prisma.$transaction((tx) => writeTopics(tx, topics, false));
  if (written.length) await queueRegistrationsQuietly(row.id);
  return { generated: written.length };
}

/** 网页：给本周或下一周出选题。 */
export async function generateTopicsForUser(user: Actor, grantId: string, rawWeek: unknown): Promise<OpsPlanTopicsResult> {
  const row = await userGrant(user, grantId);
  if (row.status === 'revoked') throw new OpsPlanError('这份方案已经撤销', 409, 'OPS_PLAN_REVOKED');
  const startDate = dateKey(row.startAt!);
  const current = Math.max(1, weekOf(startDate, dateKey(now())));
  const week = rawWeek == null ? current : Number(rawWeek);
  if (!Number.isInteger(week) || week < current || week > current + 1) {
    throw new OpsPlanError('只能给本周或下一周出选题', 400, 'BAD_REQUEST');
  }
  const { generated } = await runWeek(row, week);
  const { tasks } = await grantTasks(row);
  const weekTasks = tasks.filter((t) => t.week === week);
  return { week, generated, pending: weekTasks.filter((t) => t.topicState === 'pending').length, tasks: weekTasks };
}

// —— 定时：自动出 ——

/** 周六、周日北京时间 18:00 以后出下一周。 */
export const OPS_NEXT_WEEK_HOUR = 18;

/** 北京时间的星期（周一 = 0）与小时。 */
function shanghaiClock(d: Date): { date: string; dow: number; hour: number } {
  const date = dateKey(d);
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', hour12: false }).format(d)) % 24;
  return { date, dow: (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7, hour };
}

/** 该自动出的周（纯函数，便于测）。 */
export function weeksToGenerate(startDate: string, clock: { date: string; dow: number; hour: number }): number[] {
  const current = Math.max(1, weekOf(startDate, clock.date));
  const weeks = [current];
  if (clock.dow >= 5 && clock.hour >= OPS_NEXT_WEEK_HOUR) weeks.push(current + 1);
  return weeks;
}

/**
 * 每份生效中的开通：本周、（周末晚上）下一周还有待出选题的，自动出。
 * 同一份开通同一周每天最多自动试一次（记在 topicAutoJson），失败等明天或用户手动重试。
 */
export async function scanOpsTopics(): Promise<number> {
  if (!(await isFeatureEnabled('ops-plan', false))) return 0;
  const clock = shanghaiClock(now());
  const grants = await prisma.opsPlanGrant.findMany({ where: { status: 'active', userId: { not: null }, startAt: { not: null } }, take: 200, orderBy: { appliedAt: 'asc' } });
  // 参谋运行时名单里的开通：选题和脚本由易谋按「到点开工」写（docs/agents/08-backend.md §8.5），这里不再各做一遍。
  const runtime = new Set(await advisorGrantList());
  let done = 0;
  for (const g of grants) {
    if (runtime.has(g.id)) continue;
    if (g.endAt && dateKey(g.endAt) < clock.date) continue;
    const tried = (g.topicAutoJson as { date?: string; weeks?: number[] } | null) ?? null;
    const triedWeeks = tried?.date === clock.date ? tried.weeks ?? [] : [];
    const startDate = dateKey(g.startAt!);
    for (const week of weeksToGenerate(startDate, clock)) {
      if (triedWeeks.includes(week)) continue;
      const r = weekRange(startDate, week);
      const pending = await prisma.casefileOrder.count({
        where: { opsGrantId: g.id, date: { gte: r.startDate, lte: r.endDate }, opsStartedAt: null, opsTopicJson: { equals: Prisma.DbNull } },
      });
      if (!pending) continue;
      triedWeeks.push(week);
      await prisma.opsPlanGrant.update({ where: { id: g.id }, data: { topicAutoJson: { date: clock.date, weeks: triedWeeks } } });
      try {
        done += (await runWeek(g, week)).generated;
      } catch (e) {
        if (!(e instanceof OpsPlanError)) throw e;
        // 503 / 502 / 429：等明天或用户手动重试，不在这一轮重试。
      }
    }
  }
  return done;
}

export { shanghaiClock };
