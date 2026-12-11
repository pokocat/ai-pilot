// 运营方案 · 每条内容的点评（第四段补，画板 4.3「诸葛的点评」）。契约 docs/OPS_PLAN_SEGMENT4_CONTRACT.md §4.2。
// - 依据只有这条的回填数字、这一周别的条的平均、所在阶段的达标线，全由代码算好给模型；模型只写一句话。
// - 写出来的数字必须都在给它的数字里，否则这条丢掉不出（不出假点评）；没回填的不出点评。
// - 点评存在任务上，带依据数字的指纹；回填改了指纹就变，旧点评不再显示。
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { OpsCommentsResult, OpsPlanTask, OpsPostComment, OpsPostMetrics } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { retryThrownOnce, structuredMetered } from '../llm/gateway.js';
import { OPS_COMMENT_BATCH, OPS_COMMENT_DAILY_LIMIT, OPS_LEAD_ADVISOR_NAME, opsFunnelLabels, opsMetricBase, opsMetricLabel } from '../data/opsPlan.js';
import { OpsPlanError, grantTasks, userGrant } from './opsPlanGrant.js';
import { normalizeMetrics, userForm } from './opsMetrics.js';
import { loadOpsPrompt } from './opsTopics.js';
import { withDerived } from './opsWeekly.js';

type Actor = { id: string; tenantId: string };
type StoredComment = { text: string; by: string; hash: string; at: string };
type Stage = { name: string; startDate: string; endDate: string; metrics?: { key: string; threshold: number | null }[] };

const has = (m: OpsPostMetrics | null | undefined): m is OpsPostMetrics => !!m && Object.keys(normalizeMetrics(m)).length > 0;

/** 依据：这条的数字、同周其他条的平均、阶段达标线。指纹由它算。 */
export interface CommentFacts { lines: string[]; numbers: number[]; hash: string }
export function commentFacts(task: Pick<OpsPlanTask, 'id' | 'contentLabel' | 'title' | 'date'>, metrics: OpsPostMetrics, peers: OpsPostMetrics[], stage: Stage | null, form: string | null): CommentFacts {
  const m = withDerived(normalizeMetrics(metrics));
  const step1 = opsFunnelLabels(form)[0];
  const numbers: number[] = [];
  const push = (n: number | undefined | null) => { if (typeof n === 'number' && Number.isFinite(n)) numbers.push(n); return n; };
  const part = (label: string, v: number | undefined, unit = '') => (typeof v === 'number' ? `${label} ${push(v)}${unit}` : null);
  const lines: string[] = [];
  lines.push(`这条：${task.contentLabel}｜${task.title ?? '（无标题）'}｜${task.date}`);
  lines.push(`这条的数字：${[
    part('播放', m.plays), part('完播率', m.completionRate, '%'), part('互动', m.interactions), part('互动率', m.engagementRate, '%'),
    part('同城占比', m.localShare, '%'), part('主页访问', m.profileVisits), part('涨粉', m.followersGained), part(step1, m.leads),
  ].filter(Boolean).join('｜')}`);
  const avg = (k: 'plays' | 'completionRate' | 'localShare' | 'engagementRate') => {
    const xs = peers.map(withDerived).map((p) => p[k]).filter((v): v is number => typeof v === 'number');
    if (!xs.length) return null;
    const a = xs.reduce((s, v) => s + v, 0) / xs.length;
    return k === 'plays' ? Math.round(a) : Math.round(a * 10) / 10;
  };
  const avgParts = [
    ['同周其他条平均播放', avg('plays'), ''], ['平均完播率', avg('completionRate'), '%'], ['平均同城占比', avg('localShare'), '%'], ['平均互动率', avg('engagementRate'), '%'],
  ].filter((x) => x[1] != null).map((x) => `${x[0]} ${push(x[1] as number)}${x[2]}`);
  lines.push(avgParts.length ? `同一周其他条（${peers.length} 条）：${avgParts.join('｜')}` : '同一周没有别的条有回填');
  const targets = (stage?.metrics ?? []).filter((t) => t.threshold != null).map((t) => `${opsMetricLabel(t.key, form)} 不低于 ${push(t.threshold)}`);
  lines.push(stage ? `所在阶段：${stage.name}｜达标线：${targets.join('｜') || '（没有）'}` : '所在阶段：（没有）');
  // 差值也算给它，免得它自己算错。
  for (const t of stage?.metrics ?? []) {
    if (t.threshold == null) continue;
    const base = opsMetricBase(t.key);
    const v = base === 'completion_rate' ? m.completionRate : base === 'local_play_share' ? m.localShare : base === 'engagement_rate' ? m.engagementRate : base === 'profile_visits' ? m.profileVisits : undefined;
    if (typeof v === 'number') lines.push(`${opsMetricLabel(t.key, form)}比达标线${v >= t.threshold ? '高' : '低'} ${push(Math.round(Math.abs(v - t.threshold) * 10) / 10)}`);
  }
  const hash = createHash('sha1').update(JSON.stringify([m, peers.length, stage?.name ?? null, targets])).digest('hex').slice(0, 16);
  return { lines, numbers, hash };
}

/** 点评里出现的数字都要在依据里（允许「3 条」这类计数 1–9 与百分号写法）。 */
export function numbersOk(text: string, allowed: number[]): boolean {
  const found = text.replace(/[,，](?=\d{3})/g, '').match(/\d+(?:\.\d+)?/g) ?? [];
  const set = new Set(allowed.flatMap((n) => [n, Math.round(n), Math.round(n * 10) / 10]));
  return found.every((s) => { const n = Number(s); return set.has(n) || (Number.isInteger(n) && n >= 1 && n <= 9); });
}

const CommentSchema = z.object({
  comments: z.array(z.object({ id: z.string(), text: z.string().trim().min(4).max(60) })).max(OPS_COMMENT_BATCH),
});
type CommentRaw = z.infer<typeof CommentSchema>;
export type CommentModel = (args: { system: string; user: string }) => Promise<{ data: CommentRaw | null; attempts: number; live: boolean }>;
const defaultModel: CommentModel = (args) => structuredMetered(CommentSchema, {
  system: args.system, user: args.user, maxChars: 8_000, maxTokens: 900, allowAux: false,
});
let commentModel: CommentModel = defaultModel;
export function __setOpsCommentModelForTest(fn: CommentModel | null): void { commentModel = fn ?? defaultModel; }

/** 存着的点评只在指纹和当前数字一致时显示。 */
export function freshComment(stored: unknown, hash: string | null): OpsPostComment | null {
  const c = stored as StoredComment | null;
  if (!c || !hash || c.hash !== hash) return null;
  return { text: c.text, by: c.by, at: c.at };
}

/** 一组任务的依据（数据页和生成共用）。 */
export function factsFor(tasks: OpsPlanTask[], stages: Stage[], form: string | null): Map<string, CommentFacts> {
  const out = new Map<string, CommentFacts>();
  for (const t of tasks) {
    if (!has(t.metrics)) continue;
    const peers = tasks.filter((x) => x.week === t.week && x.id !== t.id && has(x.metrics)).map((x) => x.metrics!);
    const stage = stages.find((s) => s.startDate <= t.date && t.date <= s.endDate) ?? null;
    out.set(t.id, commentFacts(t, t.metrics!, peers, stage, form));
  }
  return out;
}

async function reserve(grantId: string): Promise<void> {
  const today = dateKey(now());
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opscomment:${grantId}`}))`;
    const g = await tx.opsPlanGrant.findUnique({ where: { id: grantId }, select: { commentDate: true, commentCount: true } });
    const count = g?.commentDate === today ? g.commentCount : 0;
    if (count >= OPS_COMMENT_DAILY_LIMIT) throw new OpsPlanError('今天点评的次数用完了，明天再试', 429, 'COMMENT_DAILY_LIMIT');
    await tx.opsPlanGrant.update({ where: { id: grantId }, data: { commentDate: today, commentCount: count + 1 } });
  });
}

const bodySchema = z.object({ taskIds: z.array(z.string().min(1).max(64)).min(1).max(40).optional() }).strict();

export async function generateComments(user: Actor, grantId: string, body: unknown): Promise<OpsCommentsResult> {
  const parsed = bodySchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
  const row = await userGrant(user, grantId);
  if (row.status !== 'active') throw new OpsPlanError('方案已撤销', 409, 'OPS_PLAN_REVOKED');
  const { stages, tasks, rows } = await grantTasks(row);
  const form = await userForm(user);
  const facts = factsFor(tasks, stages, form);
  const stored = new Map(rows.map((o) => [o.id, (o as { opsCommentJson?: unknown }).opsCommentJson ?? null]));
  const wanted = parsed.data.taskIds ?? [...facts.keys()];
  const known = new Set(tasks.map((t) => t.id));
  const bad = wanted.find((id) => !known.has(id));
  if (bad) throw new OpsPlanError('没有这条任务', 404, 'OPS_PLAN_TASK_NOT_FOUND');
  const skipped: OpsCommentsResult['skipped'] = [];
  const todo: string[] = [];
  for (const id of wanted) {
    const f = facts.get(id);
    if (!f) skipped.push({ taskId: id, reason: 'no_metrics' });
    else if (freshComment(stored.get(id), f.hash)) skipped.push({ taskId: id, reason: 'fresh' });
    else todo.push(id);
  }
  // 一次最多几条：按日期从近到远。
  const batch = todo.map((id) => tasks.find((t) => t.id === id)!).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, OPS_COMMENT_BATCH);
  if (!batch.length) return { comments: [], skipped };
  await reserve(row.id);
  const prompt = batch.map((t, i) => [`【第 ${i + 1} 条】id=${t.id}`, ...facts.get(t.id)!.lines].join('\n')).join('\n\n');
  const res = await retryThrownOnce(() => commentModel({ system: loadOpsPrompt('ops-plan-post-comment.md'), user: prompt }));
  if (!res.live) throw new OpsPlanError('点评暂时不可用', 503, 'AI_UNAVAILABLE');
  if (!res.data) throw new OpsPlanError('这次没写出点评，请稍后再试', 502, 'OPS_COMMENT_FAILED');
  const at = now().toISOString();
  const comments: OpsCommentsResult['comments'] = [];
  for (const t of batch) {
    const f = facts.get(t.id)!;
    const hit = res.data.comments.find((c) => c.id === t.id);
    if (!hit || !numbersOk(hit.text, f.numbers)) { skipped.push({ taskId: t.id, reason: 'unchecked' }); continue; }
    const c: StoredComment = { text: hit.text, by: OPS_LEAD_ADVISOR_NAME, hash: f.hash, at };
    await prisma.casefileOrder.update({ where: { id: t.id }, data: { opsCommentJson: c as unknown as Prisma.InputJsonValue } });
    comments.push({ taskId: t.id, comment: { text: c.text, by: c.by, at } });
  }
  return { comments, skipped };
}
