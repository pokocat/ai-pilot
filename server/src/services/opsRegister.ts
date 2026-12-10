// 运营方案：军师在服务端向声量AI 登记制作记录（统筹 2026-12-09 定，不再等用户打开页面）。
// 接口 POST /api/s2s/ops-plan/productions（声量AI 设计文档 §14.10，提交 2442d739d），契约 docs/OPS_PLAN_SEGMENT3_CONTRACT.md §5.3。
// - 覆盖接下来 8 天（今天起）出好选题的任务，周日 21:00 声量AI 就能开周一的工。
// - 每条任务记下上次**登记成功**的内容指纹（casefile_order.opsRegisteredHash），内容变了（换题、改发布时间、顺延改日期）才再排；
//   已在发件箱里等着发的不重复排；发失败的不记，下一轮定时再排。被声量AI 永久拒绝的记 rejected:<指纹>，同样内容不再反复发；
//   发前就不合声量AI 规则的记 skipped:<指纹>，同一份内容只记一次错误日志，内容变了再查。
// - 走发件箱（opsOutbox），失败按退避重试；发的时候按当时任务的内容现拼，晚到的重试不会把新内容改回去。
// - 每条的写法和声量AI 前端 toRegisterTasks（apps/web-aiavatar/src/junshi/ops/ops-run.ts）逐字一致：两边谁后登记都一样。
import { createHash } from 'node:crypto';
import type { OpsPlanGrant } from '@prisma/client';
import type { OpsPlanTask } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { isFeatureEnabled } from './featureFlag.js';
import { grantTasks } from './opsPlanGrant.js';
import { addDays } from './opsSchedule.js';

export const PRODUCTIONS_PATH = '/api/s2s/ops-plan/productions';
/** 今天起 8 天（含今天）。 */
export const REGISTER_DAYS = 8;
/** 声量AI 一次最多收 50 条。 */
export const REGISTER_BATCH = 50;

export interface RegisterTask {
  taskId: string; kind: string; title: string; form: string; durationSec: number;
  script: string | null; points: string[]; publishAt: string; channels?: string[];
  needsMaterial: boolean; materialHint: string | null; materialShots?: { hint: string; seconds: number }[];
}
export interface RegisterBody { orderNo: string; identityUid?: string; tasks: RegisterTask[] }
/** 发件箱里存的：只存哪些任务，发的时候现拼内容。 */
export interface RegisterPayload { grantId: string; taskIds: string[] }

/** 脚本按镜头写成一段文字（同声量AI 前端 scriptText）。 */
export function scriptText(script: OpsPlanTask['script']): string | null {
  if (!script?.shots.length) return null;
  return script.shots.map((s, i) => `${i + 1}. 画面：${s.visual}\n口播：${s.line}（${s.seconds} 秒）`).join('\n');
}

/** 声量AI 登记时的校验（OpsPlanProductionService.clean）：一条不合格整批拒，所以发之前先按同样的规则筛掉。 */
const TASK_ID = /^[A-Za-z0-9_.:-]{1,64}$/;
const KINDS = new Set(['persona', 'knowledge', 'story', 'seeding', 'ad']);
/** 照 Java String.strip 去两头：Unicode 空白加 U+0000–U+001F（JS 的 trim 去不掉 U+001C 这类控制字符）。 */
export const javaStrip = (s: string) => s.replace(/^[\s\u0000-\u001F]+|[\s\u0000-\u001F]+$/g, '');

/** 声量AI 会拒的原因；合规返回 null。 */
export function invalidReason(t: Pick<OpsPlanTask, 'id' | 'contentType' | 'title'>): string | null {
  if (!TASK_ID.test(t.id)) return '任务编号不合规则';
  if (!KINDS.has(t.contentType)) return `不认识的内容类型 ${t.contentType}`;
  if (!javaStrip(t.title ?? '')) return '去掉空白和控制字符后标题为空';
  return null;
}

/** 一条任务登记成什么（同声量AI 前端 toRegisterTasks）；还没出选题的、声量AI 会拒的都不登记。 */
export function registerTaskOf(t: OpsPlanTask): RegisterTask | null {
  if (t.topicState !== 'ready' || !t.title || invalidReason(t)) return null;
  return buildTask({ ...t, title: t.title });
}

/** 调用方已确认有标题。 */
function buildTask(t: OpsPlanTask & { title: string }): RegisterTask {
  return {
    taskId: t.id, kind: t.contentType, title: t.title, form: t.format || t.form, durationSec: t.durationSec,
    script: scriptText(t.script), points: t.points, publishAt: t.publishAt,
    ...(t.channels ? { channels: t.channels } : {}),
    needsMaterial: t.needsMaterial, materialHint: t.materialHint,
    ...(t.needsMaterial && t.script?.shots.some((s) => s.shoot)
      ? { materialShots: t.script.shots.filter((s) => s.shoot).map((s) => ({ hint: s.visual, seconds: s.seconds })) } : {}),
  };
}

export const fingerprint = (t: RegisterTask) => createHash('sha256').update(JSON.stringify(t)).digest('hex').slice(0, 32);

type Candidate = { task: RegisterTask; hash: string };
/** 这份开通现在要登记的（窗口内、出好选题、还没发布的），带指纹；不合声量AI 规则的另列。 */
async function candidates(row: OpsPlanGrant): Promise<{ list: Candidate[]; invalid: (Candidate & { reason: string })[] }> {
  const { tasks } = await grantTasks(row);
  const today = dateKey(now());
  const last = addDays(today, REGISTER_DAYS - 1);
  const list: Candidate[] = [];
  const invalid: (Candidate & { reason: string })[] = [];
  for (const t of tasks) {
    if (t.date < today || t.date > last || t.status === 'published' || t.topicState !== 'ready' || !t.title) continue;
    const task = buildTask({ ...t, title: t.title });
    const reason = invalidReason(t);
    if (reason) invalid.push({ task, hash: fingerprint(task), reason });
    else list.push({ task, hash: fingerprint(task) });
  }
  return { list, invalid };
}

const active = (row: OpsPlanGrant | null): row is OpsPlanGrant =>
  !!row && row.status === 'active' && row.source === 'studio' && !!row.userId && !!row.startAt;

/** 给一份开通排登记：内容变了的才排，每 50 条一条发件箱。返回排了几条任务。 */
export async function queueRegistrations(grantId: string): Promise<number> {
  const row = await prisma.opsPlanGrant.findUnique({ where: { id: grantId } });
  if (!active(row)) return 0;
  const { list, invalid } = await candidates(row);
  if (!list.length && !invalid.length) return 0;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsregister:${grantId}`}))`;
    const stored = new Map((await tx.casefileOrder.findMany({
      where: { id: { in: [...list, ...invalid].map((x) => x.task.taskId) } }, select: { id: true, opsRegisteredHash: true },
    })).map((o) => [o.id, o.opsRegisteredHash]));
    // 发前就不合规则的：同一份内容只记一次错误日志（skipped:<指纹>），内容变了再查。
    for (const x of invalid) {
      if (stored.get(x.task.taskId) === `${SKIPPED}${x.hash}`) continue;
      console.error('[ops-plan] 任务不合声量AI 登记规则，不登记，需人工处理', grantId, x.task.taskId, x.reason);
      await tx.casefileOrder.update({ where: { id: x.task.taskId }, data: { opsRegisteredHash: `${SKIPPED}${x.hash}` } });
    }
    // 已在发件箱等着发的不重复排（发的时候按当时内容现拼，新内容会带上）。
    const waiting = new Set((await tx.opsPlanOutbox.findMany({ where: { grantId, kind: 'register', status: 'pending' }, select: { payloadJson: true } }))
      .flatMap((b) => (b.payloadJson as unknown as RegisterPayload).taskIds));
    const changed = list.filter((x) => {
      const s = stored.get(x.task.taskId);
      return s !== x.hash && s !== `${REJECTED}${x.hash}` && !waiting.has(x.task.taskId);
    });
    if (!changed.length) return 0;
    let n = await tx.opsPlanOutbox.count({ where: { grantId, kind: 'register' } });
    for (let i = 0; i < changed.length; i += REGISTER_BATCH) {
      const part = changed.slice(i, i + REGISTER_BATCH);
      n += 1;
      const payload: RegisterPayload = { grantId, taskIds: part.map((x) => x.task.taskId) };
      await tx.opsPlanOutbox.create({ data: { grantId, kind: 'register', requestId: `register_${grantId}_${n}`.slice(0, 64), payloadJson: payload as object, nextAttemptAt: now(), createdAt: now() } });
    }
    return changed.length;
  });
}

export const REJECTED = 'rejected:';
export const SKIPPED = 'skipped:';

/** 发完记指纹：成功记发出去的内容指纹；被永久拒绝记 rejected:<指纹>（内容变了才再排）。 */
export async function markRegistered(hashes: Map<string, string>, rejected = false): Promise<void> {
  for (const [id, hash] of hashes) {
    await prisma.casefileOrder.update({ where: { id }, data: { opsRegisteredHash: rejected ? `${REJECTED}${hash}` : hash } });
  }
}

/** 发的时候现拼：按任务当时的内容；这时已经没有选题（退回清掉了）的跳过。hashes = 每条发出去的内容指纹。 */
export async function registerBody(payload: RegisterPayload): Promise<{ body: RegisterBody; hashes: Map<string, string> } | null> {
  const row = await prisma.opsPlanGrant.findUnique({ where: { id: payload.grantId } });
  if (!row?.startAt) return null;
  const { tasks } = await grantTasks(row);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const list = payload.taskIds.map((id) => byId.get(id)).filter((t): t is OpsPlanTask => !!t).map(registerTaskOf).filter((t): t is RegisterTask => !!t);
  if (!list.length) return null;
  return {
    body: { orderNo: row.orderNo, ...(row.identityUid ? { identityUid: row.identityUid } : {}), tasks: list },
    hashes: new Map(list.map((t) => [t.taskId, fingerprint(t)])),
  };
}

/** 定时：每份生效中的开通排一遍（建出任务、换题、调整、改时间、顺延都会被它兜住）。 */
export async function scanOpsRegistrations(): Promise<number> {
  if (!(await isFeatureEnabled('ops-plan', false))) return 0;
  const grants = await prisma.opsPlanGrant.findMany({ where: { status: 'active', source: 'studio', userId: { not: null }, startAt: { not: null } }, select: { id: true, endAt: true }, take: 500, orderBy: { appliedAt: 'asc' } });
  let queued = 0;
  for (const g of grants) {
    if (g.endAt && g.endAt < now()) continue;
    try { queued += await queueRegistrations(g.id); } catch (e) { console.warn('[ops-plan] 排登记失败', g.id, (e as Error).message); }
  }
  return queued;
}

/** 出好选题的地方顺手排一次（不等定时）；失败只记日志，定时会再排。 */
export async function queueRegistrationsQuietly(grantId: string): Promise<void> {
  try { await queueRegistrations(grantId); } catch (e) { console.warn('[ops-plan] 排登记失败', grantId, (e as Error).message); }
}
