// 参谋运行时的三张表：消息流、任务板、奏折（docs/agents/08-backend.md §8.5）。
// 军师接口进程（发消息、批复、读）和 advisor/ 的 worker（流程里的活动）都只通过这里读写这三张表，规则只有这一份。
// - 消息流：每份开通从 1 往上编号；同一去重键只写一次（重试的那一步不会写两遍）。
// - 任务板：一件事一条流程；状态只由那条流程（经活动）改。
// - 奏折：批复只认「待批」且没到期的；过期和已处理的不能再批；驳回原因 ≤ 60 字。
import { Prisma, type AdvisorMemorial, type AdvisorMessage as MessageRow, type AdvisorTask } from '@prisma/client';
import type {
  AdvisorActivity, AdvisorBrief, AdvisorCard, AdvisorCoreKey, AdvisorFeedbackValue, AdvisorMemorialView, AdvisorMessage, AdvisorMessageKind,
  AdvisorMessagesView, AdvisorSpeaker, AdvisorTaskStatus, AdvisorTasksView, AdvisorTaskView, AdvisorTextAttachmentView, AdvisorUnread, MessageRef,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { dateKey, now } from './clock.js';
import { OpsPlanError } from './opsPlanGrant.js';
import { chargeQuota } from './tokenQuota.js';
import { chatWorkflowId, taskWorkflowId } from '../data/advisorRuntime.js';

// —— 消息流 ——

export interface AppendInput {
  grantId: string;
  dedupeKey: string;
  from: AdvisorSpeaker;
  kind: AdvisorMessageKind;
  text: string;
  taskId?: string | null;
  /** 属于哪段对话，空 = 日常安排。带 taskId 又没写时，跟着那件事走。 */
  conversationId?: string | null;
  meta?: Record<string, unknown> | null;
}

/** 追加一条；同一去重键已经写过就原样返回那条（created=false）。 */
export async function appendAdvisorMessage(input: AppendInput): Promise<{ row: MessageRow; created: boolean }> {
  return prisma.$transaction((tx) => appendAdvisorMessageTx(tx, input));
}

/** 在调用方的事务里追加（和业务写入一起提交，要么都有要么都没有）。先拿这份开通的消息锁。 */
export async function lockAdvisorMessages(tx: Prisma.TransactionClient, grantId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`advisormsg:${grantId}`}))`;
}
export async function appendAdvisorMessageTx(tx: Prisma.TransactionClient, input: AppendInput): Promise<{ row: MessageRow; created: boolean }> {
  await lockAdvisorMessages(tx, input.grantId);
  const hit = await tx.advisorMessage.findUnique({ where: { grantId_dedupeKey: { grantId: input.grantId, dedupeKey: input.dedupeKey } } });
  if (hit) return { row: hit, created: false };
  const last = await tx.advisorMessage.findFirst({ where: { grantId: input.grantId }, orderBy: { seq: 'desc' }, select: { seq: true } });
  let conversationId = input.conversationId ?? null;
  if (input.conversationId === undefined && input.taskId) conversationId = (await tx.advisorTask.findUnique({ where: { id: input.taskId }, select: { conversationId: true } }))?.conversationId ?? null;
  if (conversationId) {
    // 对话已经删了：那件事的结果放到「日常安排」，不让它丢；闲聊的回复不留内容。
    const conv = await tx.opsConversation.findUnique({ where: { id: conversationId }, select: { deletedAt: true } });
    if (!conv || conv.deletedAt) { if (input.taskId) conversationId = null; else input = { ...input, text: '', meta: null }; }
  }
  const at = now();
  await tx.opsConversation.updateMany({ where: conversationId ? { id: conversationId } : { grantId: input.grantId, key: 'daily' }, data: { lastAt: at } });
  const row = await tx.advisorMessage.create({
    data: {
      conversationId, grantId: input.grantId, seq: (last?.seq ?? 0) + 1, dedupeKey: input.dedupeKey, from: input.from, kind: input.kind,
      text: input.text, taskId: input.taskId ?? null,
      metaJson: (input.meta ?? Prisma.DbNull) as Prisma.InputJsonValue | typeof Prisma.DbNull,
      createdAt: at,
    },
  });
  return { row, created: true };
}

/**
 * 已经发出去的消息显示变了（奏折批复 / 驳回 / 过期）：在消息锁里给它记这份开通的下一个变更号。
 * 号在锁里分配、和改动同一个事务提交，所以按 changedSince 轮询不会漏。
 */
export async function bumpAdvisorMessageTx(tx: Prisma.TransactionClient, grantId: string, dedupeKey: string): Promise<void> {
  await lockAdvisorMessages(tx, grantId);
  const top = await tx.advisorMessage.findFirst({ where: { grantId }, orderBy: { rev: 'desc' }, select: { rev: true } });
  await tx.advisorMessage.updateMany({ where: { grantId, dedupeKey }, data: { rev: (top?.rev ?? 0) + 1 } });
}

export const findAdvisorMessage = (grantId: string, dedupeKey: string) =>
  prisma.advisorMessage.findUnique({ where: { grantId_dedupeKey: { grantId, dedupeKey } } });

/** 参谋（五位之一）说的话才能标有用 / 没用、才算未读里的「参谋消息」。 */
export const ADVISOR_SPEAKERS: readonly AdvisorCoreKey[] = ['jun', 'bian', 'ip', 'grow', 'copy'];
const isAdvisor = (from: string): from is AdvisorCoreKey => (ADVISOR_SPEAKERS as readonly string[]).includes(from);

/** 第一步存下的脚本卡没有 type 字段，读的时候补上。 */
export function cardOf(raw: unknown): AdvisorCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  return (c.type ? c : { ...c, type: 'script' }) as unknown as AdvisorCard;
}

/** 老板消息存的长文字附件（meta.texts）。 */
export function textsOf(meta: unknown): AdvisorTextAttachmentView[] {
  const list = (meta as { texts?: { name?: string; text?: string }[] } | null)?.texts;
  return Array.isArray(list) ? list.map((t) => ({ name: String(t.name ?? ''), text: String(t.text ?? ''), chars: [...String(t.text ?? '')].length })) : [];
}
export function refsOf(meta: unknown): MessageRef[] {
  const list = (meta as { refs?: MessageRef[] } | null)?.refs;
  return Array.isArray(list) ? list : [];
}

/** 带出老板标的有用 / 没用（一份开通只有一位主人，读接口已按本人校验过开通）。 */
export async function messageViews(rows: MessageRow[]): Promise<AdvisorMessage[]> {
  const memorialIds = rows.filter((r) => r.kind === 'memorial').map((r) => (r.metaJson as { memorialId?: string } | null)?.memorialId).filter((x): x is string => !!x);
  const memorials = new Map((memorialIds.length ? await prisma.advisorMemorial.findMany({ where: { id: { in: memorialIds } } }) : []).map((m) => [m.id, m]));
  const marks = new Map<string, string>();
  const advisorRows = rows.filter((r) => isAdvisor(r.from));
  if (advisorRows.length) {
    const grantIds = [...new Set(advisorRows.map((r) => r.grantId))];
    for (const f of await prisma.advisorFeedback.findMany({ where: { grantId: { in: grantIds }, seq: { in: advisorRows.map((r) => r.seq) } } })) {
      marks.set(`${f.grantId}:${f.seq}`, f.value);
    }
  }
  return rows.map((r) => {
    const meta = (r.metaJson ?? {}) as { card?: unknown; memorialId?: string; brief?: AdvisorBrief; to?: string | null };
    const view: AdvisorMessage = {
      seq: r.seq, from: r.from as AdvisorSpeaker, kind: r.kind as AdvisorMessageKind, text: r.text, taskId: r.taskId, at: r.createdAt.toISOString(),
      to: (meta.to ?? null) as AdvisorMessage['to'],
      refs: r.from === 'boss' ? refsOf(meta) : [],
      texts: r.from === 'boss' ? textsOf(meta) : [],
      feedback: isAdvisor(r.from) ? ((marks.get(`${r.grantId}:${r.seq}`) ?? null) as AdvisorFeedbackValue | null) : null,
    };
    if (r.kind === 'card') view.card = cardOf(meta.card);
    if (r.kind === 'dispatch') view.brief = meta.brief ?? null;
    if (r.kind === 'memorial') {
      const m = meta.memorialId ? memorials.get(meta.memorialId) : undefined;
      view.memorial = m ? memorialView(m) : null;
    }
    return view;
  });
}

/** 哪一段对话：id 是它的编号，key = daily 的那段消息里没有编号。 */
export interface ConvRef { id: string; key: string; readSeq: number }
const convId = (c: ConvRef) => (c.key === 'daily' ? null : c.id);

export interface PageQuery { after?: number; before?: number; limit?: number; changedSince?: number }

/**
 * 按序号读，最多 limit 条（1–200，默认 100）：after = 比它新的（旧的在前）；before = 比它旧的一页；都不带 = 最新一页。
 * hasMore = 这一页前面还有更旧的。同时带出谁在干什么（没过期的）和未读。
 * rev = 这份开通现在的变更号；带 changedSince 时 updated = 变更号大于它的旧消息（最多 200 条，这一页 messages 里已有的不重复给）。
 */
export async function listAdvisorMessages(grantId: string, conv: ConvRef, q: PageQuery): Promise<Omit<AdvisorMessagesView, 'readOnly' | 'title'>> {
  const where = { grantId, conversationId: convId(conv) };
  const take = Math.min(200, Math.max(1, Number.isInteger(q.limit) ? q.limit! : 100));
  let rows: MessageRow[];
  if (q.after != null) {
    rows = await prisma.advisorMessage.findMany({ where: { ...where, seq: { gt: Math.max(0, q.after) } }, orderBy: { seq: 'asc' }, take });
  } else {
    rows = (await prisma.advisorMessage.findMany({
      where: { ...where, ...(q.before != null ? { seq: { lt: q.before } } : {}) }, orderBy: { seq: 'desc' }, take,
    })).reverse();
  }
  const first = rows[0]?.seq ?? (q.before ?? (q.after != null ? q.after + 1 : 1));
  const older = first > 1 ? await prisma.advisorMessage.count({ where: { ...where, seq: { lt: first } } }) : 0;
  const last = await prisma.advisorMessage.findFirst({ where, orderBy: { seq: 'desc' }, select: { seq: true } });
  // 先读变更号再读改过的：读完之后才提交的改动号一定更大，下次轮询能拿到。
  const top = await prisma.advisorMessage.findFirst({ where: { grantId }, orderBy: { rev: 'desc' }, select: { rev: true } });
  const inPage = new Set(rows.map((r) => r.seq));
  const changed = q.changedSince == null ? [] : (await prisma.advisorMessage.findMany({
    where: { ...where, rev: { gt: q.changedSince, lte: top?.rev ?? 0 } }, orderBy: { seq: 'asc' }, take: 200,
  })).filter((r) => !inPage.has(r.seq));
  return {
    conversationId: conv.id,
    messages: await messageViews(rows), lastSeq: last?.seq ?? 0, hasMore: older > 0,
    rev: top?.rev ?? 0, updated: await messageViews(changed),
    activity: await listAdvisorPresence(grantId, convId(conv)), unread: await advisorUnread(grantId, conv),
  };
}

// —— 未读、有用 / 没用 ——

/** 读到第几条之后，参谋和系统发的条数（老板自己发的不算）；latest 是最新一条参谋消息的前 40 字。 */
export async function advisorUnread(grantId: string, conv: ConvRef): Promise<AdvisorUnread> {
  const where = { grantId, conversationId: convId(conv) };
  const readSeq = convId(conv) ? (await prisma.opsConversation.findUnique({ where: { id: conv.id }, select: { readSeq: true } }))?.readSeq ?? 0
    : (await prisma.advisorReader.findUnique({ where: { grantId } }))?.readSeq ?? 0;
  const count = await prisma.advisorMessage.count({ where: { ...where, seq: { gt: readSeq }, from: { not: 'boss' } } });
  const latest = await prisma.advisorMessage.findFirst({ where: { ...where, from: { in: [...ADVISOR_SPEAKERS] } }, orderBy: { seq: 'desc' } });
  return {
    readSeq, count,
    latest: latest ? { seq: latest.seq, advisor: latest.from as AdvisorCoreKey, text: [...latest.text.replace(/\s+/g, ' ').trim()].slice(0, 40).join(''), at: latest.createdAt.toISOString() } : null,
  };
}

/** 上报读到第几条：只增不减，超过现有最大序号的按最大序号记。 */
export async function markAdvisorRead(grantId: string, conv: ConvRef, seq: number): Promise<AdvisorUnread> {
  const last = await prisma.advisorMessage.findFirst({ where: { grantId, conversationId: convId(conv) }, orderBy: { seq: 'desc' }, select: { seq: true } });
  const to = Math.min(Math.max(0, Math.floor(seq)), last?.seq ?? 0);
  if (convId(conv)) {
    await prisma.opsConversation.updateMany({ where: { id: conv.id, readSeq: { lt: to } }, data: { readSeq: to } });
    return advisorUnread(grantId, conv);
  }
  await prisma.advisorReader.upsert({ where: { grantId }, create: { grantId, readSeq: to }, update: {} });
  await prisma.advisorReader.updateMany({ where: { grantId, readSeq: { lt: to } }, data: { readSeq: to } });
  return advisorUnread(grantId, conv);
}

/** 标有用 / 没用（value = null 取消）。只能标参谋的消息。 */
export async function setAdvisorFeedback(grantId: string, seq: number, value: AdvisorFeedbackValue | null): Promise<AdvisorFeedbackValue | null> {
  const msg = await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId, seq } } });
  if (!msg) throw new OpsPlanError('找不到这条消息', 404, 'ADVISOR_MESSAGE_NOT_FOUND');
  if (!isAdvisor(msg.from)) throw new OpsPlanError('只能评价参谋说的话', 400, 'BAD_REQUEST');
  if (value == null) {
    await prisma.advisorFeedback.deleteMany({ where: { grantId, seq } });
    return null;
  }
  await prisma.advisorFeedback.upsert({
    where: { grantId_seq: { grantId, seq } }, create: { grantId, seq, value }, update: { value },
  });
  return value;
}

/** 给模型看的最近 n 条（旧的在前），只看这一段对话的。 */
export async function recentAdvisorMessages(grantId: string, conversationId: string | null, n: number, beforeSeq?: number): Promise<MessageRow[]> {
  const rows = await prisma.advisorMessage.findMany({
    where: { grantId, conversationId, ...(beforeSeq ? { seq: { lte: beforeSeq } } : {}) },
    orderBy: { seq: 'desc' }, take: Math.max(1, n),
  });
  return rows.reverse();
}

// —— 谁在干什么 ——

export interface PresenceInput { grantId: string; workflowId: string; advisor: AdvisorCoreKey; text: string; taskId?: string | null; ttlMs: number }

/** 写一条（同一流程一行）：同一位参谋干同一件事只续有效期、不改开始时间；换了人或换了事从现在算起。 */
export async function setAdvisorPresence(input: PresenceInput): Promise<void> {
  const at = now();
  const expiresAt = new Date(at.getTime() + input.ttlMs);
  const cur = await prisma.advisorPresence.findUnique({ where: { workflowId: input.workflowId } });
  const same = cur && cur.advisor === input.advisor && cur.text === input.text && cur.expiresAt > at;
  await prisma.advisorPresence.upsert({
    where: { workflowId: input.workflowId },
    create: { grantId: input.grantId, workflowId: input.workflowId, advisor: input.advisor, text: input.text, taskId: input.taskId ?? null, since: at, expiresAt },
    update: same ? { expiresAt } : { advisor: input.advisor, text: input.text, taskId: input.taskId ?? null, since: at, expiresAt },
  });
}

export async function clearAdvisorPresence(workflowId: string): Promise<void> {
  await prisma.advisorPresence.deleteMany({ where: { workflowId } });
}

/** 这段对话里谁在干什么：在回话的，和从这段安排的事。 */
export async function listAdvisorPresence(grantId: string, conversationId: string | null): Promise<AdvisorActivity[]> {
  const rows = await prisma.advisorPresence.findMany({ where: { grantId, expiresAt: { gt: now() } }, orderBy: { since: 'asc' } });
  const taskIds = rows.map((r) => r.taskId).filter((x): x is string => !!x);
  const mine = new Set((taskIds.length ? await prisma.advisorTask.findMany({ where: { id: { in: taskIds }, conversationId }, select: { id: true } }) : []).map((t) => t.id));
  return rows.filter((r) => (r.taskId ? mine.has(r.taskId) : r.workflowId === chatWorkflowId(grantId, conversationId))).map((r) => ({ advisor: r.advisor as AdvisorActivity['advisor'], text: r.text, since: r.since.toISOString(), taskId: r.taskId }));
}

// —— 任务板 ——

export interface CreateTaskInput {
  grantId: string;
  dedupeKey: string;
  source: 'schedule' | 'chat' | 'event';
  advisor: AdvisorCoreKey;
  orderId?: string | null;
  /** 对话里开的事：老板那条消息的序号（开工时带上那条的附件）。 */
  sourceSeq?: number | null;
  /** 从哪段对话安排的，空 = 日常安排。 */
  conversationId?: string | null;
  title: string;
  brief: AdvisorBrief;
  /** 每份开通每天最多几件事；到了上限不建。 */
  dailyCap: number;
}

export type CreateTaskResult = { ok: true; task: AdvisorTask; created: boolean } | { ok: false; reason: 'daily_cap'; cap: number };

/** 建一件事；同一去重键已经建过就返回那件（created=false）。流程编号由任务 id 推出，重试拿到的是同一个。 */
export async function createAdvisorTask(input: CreateTaskInput): Promise<CreateTaskResult> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`advisortask:${input.grantId}`}))`;
    const hit = await tx.advisorTask.findUnique({ where: { grantId_dedupeKey: { grantId: input.grantId, dedupeKey: input.dedupeKey } } });
    if (hit) return { ok: true as const, task: hit, created: false };
    const dayStart = shanghaiDayStart(now());
    const today = await tx.advisorTask.count({ where: { grantId: input.grantId, createdAt: { gte: dayStart } } });
    if (today >= input.dailyCap) return { ok: false as const, reason: 'daily_cap' as const, cap: input.dailyCap };
    const id = `at${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    const task = await tx.advisorTask.create({
      data: {
        id, grantId: input.grantId, dedupeKey: input.dedupeKey, source: input.source, advisor: input.advisor, orderId: input.orderId ?? null, sourceSeq: input.sourceSeq ?? null, conversationId: input.conversationId ?? null,
        title: input.title.slice(0, 60), briefJson: input.brief as unknown as Prisma.InputJsonValue, workflowId: taskWorkflowId(id), createdAt: now(),
      },
    });
    return { ok: true as const, task, created: true };
  });
}

/** 北京时间今天 0 点。 */
function shanghaiDayStart(at: Date): Date {
  return new Date(`${dateKey(at)}T00:00:00+08:00`);
}

export interface TaskPatch {
  status?: AdvisorTaskStatus;
  resultText?: string | null;
  error?: string | null;
  usage?: { requests: number; inputTokens: number; outputTokens: number };
}

/** 只由任务流程（经活动）调用。done / failed 之后不再改状态（重放的活动不会把做完的改回进行中）。 */
export async function updateAdvisorTask(taskId: string, patch: TaskPatch): Promise<AdvisorTask> {
  const cur = await prisma.advisorTask.findUniqueOrThrow({ where: { id: taskId } });
  const closed = cur.status === 'done' || cur.status === 'failed';
  const data: Prisma.AdvisorTaskUpdateInput = {};
  if (patch.status && !closed) {
    data.status = patch.status;
    if (patch.status === 'running' && !cur.startedAt) data.startedAt = now();
    if (patch.status === 'done' || patch.status === 'failed') data.finishedAt = now();
  }
  if (patch.resultText !== undefined && !closed) data.resultText = patch.resultText;
  if (patch.error !== undefined && !closed) data.error = patch.error;
  if (patch.usage) {
    data.inputTokens = patch.usage.inputTokens;
    data.outputTokens = patch.usage.outputTokens;
  }
  if (!Object.keys(data).length) return cur;
  return prisma.advisorTask.update({ where: { id: taskId }, data });
}

/** 模型请求计数（worker 在每次发请求前调）：返回加一之后的数；超过上限时不加、返回 null。 */
export async function countTaskRequest(taskId: string, cap: number): Promise<number | null> {
  const r = await prisma.advisorTask.updateMany({ where: { id: taskId, requests: { lt: cap } }, data: { requests: { increment: 1 } } });
  if (!r.count) return null;
  return (await prisma.advisorTask.findUniqueOrThrow({ where: { id: taskId }, select: { requests: true } })).requests;
}

export const ADVISOR_TASK_STATUSES = ['queued', 'running', 'waiting', 'done', 'failed'] as const satisfies readonly AdvisorTaskStatus[];
export interface TaskQuery { status?: AdvisorTaskStatus; q?: string; conversationId?: string | null; cursor?: string; limit?: number }

export async function listAdvisorTasks(grantId: string, q: TaskQuery = {}): Promise<AdvisorTasksView> {
  const take = Math.min(100, Math.max(1, Number.isInteger(q.limit) ? q.limit! : 50));
  const words = (q.q ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const [found, grouped] = await Promise.all([
    prisma.advisorTask.findMany({
      where: { grantId, ...(q.status ? { status: q.status } : {}), ...(q.conversationId !== undefined ? { conversationId: q.conversationId } : {}),
        ...(words ? { OR: [{ title: { contains: words, mode: 'insensitive' as const } }, { resultText: { contains: words, mode: 'insensitive' as const } }] } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: take + 1, ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
    }),
    prisma.advisorTask.groupBy({ by: ['status'], where: { grantId }, _count: true }),
  ]);
  const tasks = found.slice(0, take);
  const counts = Object.fromEntries(ADVISOR_TASK_STATUSES.map((s) => [s, grouped.find((g) => g.status === s)?._count ?? 0])) as Record<AdvisorTaskStatus, number>;
  return { tasks: await taskViews(tasks), next: found.length > take ? tasks.at(-1)!.id : null, counts };
}

async function taskViews(tasks: AdvisorTask[]): Promise<AdvisorTaskView[]> {
  const convIds = [...new Set(tasks.map((t) => t.conversationId).filter((x): x is string => !!x))];
  const convs = convIds.length ? await prisma.opsConversation.findMany({ where: { id: { in: convIds } }, select: { id: true, title: true, deletedAt: true } }) : [];
  const memorials = tasks.length ? await prisma.advisorMemorial.findMany({ where: { taskId: { in: tasks.map((t) => t.id) } }, orderBy: { createdAt: 'asc' } }) : [];
  return tasks.map((t) => ({
    id: t.id, source: t.source as AdvisorTaskView['source'], advisor: t.advisor as AdvisorCoreKey, orderId: t.orderId, sourceSeq: t.sourceSeq, title: t.title, brief: t.briefJson as unknown as AdvisorBrief,
    status: t.status as AdvisorTaskStatus, resultText: t.resultText, error: t.error, createdAt: t.createdAt.toISOString(),
    startedAt: t.startedAt?.toISOString() ?? null, finishedAt: t.finishedAt?.toISOString() ?? null,
    memorials: memorials.filter((m) => m.taskId === t.id).map(memorialView),
    conversation: t.conversationId ? { id: t.conversationId, title: convs.find((c) => c.id === t.conversationId && !c.deletedAt)?.title ?? null } : null,
  }));
}

// —— 奏折 ——

export function memorialView(m: AdvisorMemorial): AdvisorMemorialView {
  return {
    id: m.id, taskId: m.taskId, advisor: m.advisor as AdvisorCoreKey, tool: m.tool, summary: m.summary,
    card: cardOf((m.argsJson as { card?: unknown } | null)?.card),
    status: m.status as AdvisorMemorialView['status'], reason: m.reason, expiresAt: m.expiresAt.toISOString(), decidedAt: m.decidedAt?.toISOString() ?? null,
    seconds: [],
  };
}

export interface FileMemorialInput {
  grantId: string; taskId: string; workflowId: string; callId: string; advisor: AdvisorCoreKey;
  tool: string; orderId: string | null; args: Record<string, unknown>; summary: string; itemHash: string | null; hours: number;
}

/** 递一本奏折；同一流程的同一次工具调用只递一本（重试拿到的是同一本）。 */
export async function fileAdvisorMemorial(input: FileMemorialInput): Promise<{ row: AdvisorMemorial; created: boolean }> {
  const hit = await prisma.advisorMemorial.findUnique({ where: { workflowId_callId: { workflowId: input.workflowId, callId: input.callId } } });
  if (hit) return { row: hit, created: false };
  try {
    const row = await prisma.advisorMemorial.create({
      data: {
        grantId: input.grantId, taskId: input.taskId, workflowId: input.workflowId, callId: input.callId, advisor: input.advisor, tool: input.tool,
        orderId: input.orderId, argsJson: input.args as Prisma.InputJsonValue, summary: input.summary.slice(0, 120), itemHash: input.itemHash,
        expiresAt: new Date(now().getTime() + input.hours * 3_600_000), createdAt: now(),
      },
    });
    return { row, created: true };
  } catch (e) {
    if ((e as { code?: string }).code !== 'P2002') throw e;
    return { row: await prisma.advisorMemorial.findUniqueOrThrow({ where: { workflowId_callId: { workflowId: input.workflowId, callId: input.callId } } }), created: false };
  }
}

export const REJECT_REASON_MAX = 60;

/**
 * 老板批复。只认「待批」且没到期的；同样的批复重发原样返回（changed=false）；
 * 已经处理成另一种、已经过期的回 409。到期了还没批的，这次顺手标成过期再拒。
 */
export async function decideAdvisorMemorial(grantId: string, memorialId: string, approve: boolean, rawReason?: string | null): Promise<{ row: AdvisorMemorial; changed: boolean }> {
  const reason = approve ? null : (rawReason ?? '').replace(/\s+/g, ' ').trim() || null;
  if (reason && reason.length > REJECT_REASON_MAX) throw new OpsPlanError(`原因最多 ${REJECT_REASON_MAX} 个字`, 400, 'BAD_REQUEST');
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`advisormemorial:${memorialId}`}))`;
    const m = await tx.advisorMemorial.findFirst({ where: { id: memorialId, grantId } });
    if (!m) throw new OpsPlanError('找不到这本奏折', 404, 'MEMORIAL_NOT_FOUND');
    const want = approve ? 'approved' : 'rejected';
    if (m.status === want) return { row: m, changed: false };
    if (m.status === 'expired') throw new OpsPlanError('这本奏折已经过期，不能再批', 409, 'MEMORIAL_EXPIRED');
    if (m.status !== 'pending') throw new OpsPlanError(m.status === 'approved' ? '这本奏折已经批准过了' : '这本奏折已经驳回过了', 409, 'MEMORIAL_DECIDED');
    if (m.expiresAt.getTime() <= now().getTime()) {
      await tx.advisorMemorial.update({ where: { id: m.id }, data: { status: 'expired', decidedAt: now() } });
      throw new OpsPlanError('这本奏折已经过期，不能再批', 409, 'MEMORIAL_EXPIRED');
    }
    const row = await tx.advisorMemorial.update({ where: { id: m.id }, data: { status: want, reason, decidedAt: now() } });
    await bumpAdvisorMessageTx(tx, grantId, `memorial:${m.id}`);
    return { row, changed: true };
  });
}

/**
 * 流程醒来看一眼：库里的结果为准。还在待批、到期时间已过就标过期（到期前一刻刚批的照批的算）；
 * 还在待批、没到期就返回还要等多久（下一段最多 slice）。批复的信号只是让流程早点醒，丢了也只是晚一段。
 */
export async function checkAdvisorMemorial(memorialId: string, sliceMs: number): Promise<{ row: AdvisorMemorial; waitMs: number }> {
  const at = now();
  await prisma.$transaction(async (tx) => {
    const r = await tx.advisorMemorial.updateMany({ where: { id: memorialId, status: 'pending', expiresAt: { lte: at } }, data: { status: 'expired', decidedAt: at } });
    if (!r.count) return;
    const m = await tx.advisorMemorial.findUniqueOrThrow({ where: { id: memorialId }, select: { grantId: true } });
    await bumpAdvisorMessageTx(tx, m.grantId, `memorial:${memorialId}`);
  });
  const row = await prisma.advisorMemorial.findUniqueOrThrow({ where: { id: memorialId } });
  const left = row.expiresAt.getTime() - at.getTime();
  return { row, waitMs: Math.max(1000, Math.min(sliceMs, left)) };
}

export const findAdvisorMemorial = (workflowId: string, callId: string) =>
  prisma.advisorMemorial.findUnique({ where: { workflowId_callId: { workflowId, callId } } });

// —— 对话收费（开关 advisorRequireJunshiPlan 为 true 时发的消息） ——

/**
 * 回完第 seq 条之后按这一轮的真实 token 扣军师额度，倍率取通用智能体（老参谋团对话走的就是它）。
 * 先在回复那条消息上记「已扣」再扣：重试不会扣两次；扣之前进程没了就少扣这一次（宁少不多）。发消息时没开收费的不扣。
 */
export async function chargeAdvisorReply(grantId: string, seq: number, totalTokens: number): Promise<{ charged: boolean }> {
  const boss = await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId, seq } } });
  const bossMeta = (boss?.metaJson ?? null) as { billJunshi?: boolean; observed?: { tokens?: number } } | null;
  // 带图的消息：看图模型那次也算在这一轮里（老对话也是整轮一起结算）。
  totalTokens += Math.max(0, Number(bossMeta?.observed?.tokens) || 0);
  if (!boss || !bossMeta?.billJunshi || totalTokens <= 0) return { charged: false };
  const marked = await prisma.$transaction(async (tx) => {
    await lockAdvisorMessages(tx, grantId);
    const reply = await tx.advisorMessage.findUnique({ where: { grantId_dedupeKey: { grantId, dedupeKey: `reply:${seq}` } } });
    const meta = (reply?.metaJson ?? {}) as Record<string, unknown>;
    if (!reply || meta.chargedTokens != null) return false;
    await tx.advisorMessage.update({ where: { id: reply.id }, data: { metaJson: { ...meta, chargedTokens: totalTokens } as Prisma.InputJsonValue } });
    return true;
  });
  if (!marked) return { charged: false };
  const g = await prisma.opsPlanGrant.findUnique({ where: { id: grantId }, select: { userId: true } });
  if (!g?.userId) return { charged: false };
  const general = await prisma.agent.findUnique({ where: { key: 'general' }, select: { billingRatio: true } });
  await chargeQuota(g.userId, totalTokens, general?.billingRatio || 1);
  return { charged: true };
}
