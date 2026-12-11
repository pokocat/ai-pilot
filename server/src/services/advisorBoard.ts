// 参谋运行时的三张表：消息流、任务板、奏折（docs/agents/08-backend.md §8.5）。
// 军师接口进程（发消息、批复、读）和 advisor/ 的 worker（流程里的活动）都只通过这里读写这三张表，规则只有这一份。
// - 消息流：每份开通从 1 往上编号；同一去重键只写一次（重试的那一步不会写两遍）。
// - 任务板：一件事一条流程；状态只由那条流程（经活动）改。
// - 奏折：批复只认「待批」且没到期的；过期和已处理的不能再批；驳回原因 ≤ 60 字。
import { Prisma, type AdvisorMemorial, type AdvisorMessage as MessageRow, type AdvisorTask } from '@prisma/client';
import type {
  AdvisorBrief, AdvisorMemorialView, AdvisorMessage, AdvisorMessageKind, AdvisorScriptCard, AdvisorSpeaker, AdvisorTaskStatus, AdvisorTaskView,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { dateKey, now } from './clock.js';
import { OpsPlanError } from './opsPlanGrant.js';
import { taskWorkflowId } from '../data/advisorRuntime.js';

// —— 消息流 ——

export interface AppendInput {
  grantId: string;
  dedupeKey: string;
  from: AdvisorSpeaker;
  kind: AdvisorMessageKind;
  text: string;
  taskId?: string | null;
  meta?: Record<string, unknown> | null;
}

/** 追加一条；同一去重键已经写过就原样返回那条（created=false）。 */
export async function appendAdvisorMessage(input: AppendInput): Promise<{ row: MessageRow; created: boolean }> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`advisormsg:${input.grantId}`}))`;
    const hit = await tx.advisorMessage.findUnique({ where: { grantId_dedupeKey: { grantId: input.grantId, dedupeKey: input.dedupeKey } } });
    if (hit) return { row: hit, created: false };
    const last = await tx.advisorMessage.findFirst({ where: { grantId: input.grantId }, orderBy: { seq: 'desc' }, select: { seq: true } });
    const row = await tx.advisorMessage.create({
      data: {
        grantId: input.grantId, seq: (last?.seq ?? 0) + 1, dedupeKey: input.dedupeKey, from: input.from, kind: input.kind,
        text: input.text, taskId: input.taskId ?? null,
        metaJson: (input.meta ?? Prisma.DbNull) as Prisma.InputJsonValue | typeof Prisma.DbNull,
        createdAt: now(),
      },
    });
    return { row, created: true };
  });
}

export const findAdvisorMessage = (grantId: string, dedupeKey: string) =>
  prisma.advisorMessage.findUnique({ where: { grantId_dedupeKey: { grantId, dedupeKey } } });

export async function messageViews(rows: MessageRow[]): Promise<AdvisorMessage[]> {
  const memorialIds = rows.filter((r) => r.kind === 'memorial').map((r) => (r.metaJson as { memorialId?: string } | null)?.memorialId).filter((x): x is string => !!x);
  const memorials = new Map((memorialIds.length ? await prisma.advisorMemorial.findMany({ where: { id: { in: memorialIds } } }) : []).map((m) => [m.id, m]));
  return rows.map((r) => {
    const meta = (r.metaJson ?? {}) as { card?: AdvisorScriptCard; memorialId?: string; brief?: AdvisorBrief };
    const view: AdvisorMessage = {
      seq: r.seq, from: r.from as AdvisorSpeaker, kind: r.kind as AdvisorMessageKind, text: r.text, taskId: r.taskId, at: r.createdAt.toISOString(),
    };
    if (r.kind === 'card') view.card = meta.card ?? null;
    if (r.kind === 'dispatch') view.brief = meta.brief ?? null;
    if (r.kind === 'memorial') {
      const m = meta.memorialId ? memorials.get(meta.memorialId) : undefined;
      view.memorial = m ? memorialView(m) : null;
    }
    return view;
  });
}

/** 按序号读：after 之后的，最多 limit 条（1–200，默认 100）。 */
export async function listAdvisorMessages(grantId: string, after: number, limit: number): Promise<{ messages: AdvisorMessage[]; lastSeq: number }> {
  const take = Math.min(200, Math.max(1, Number.isInteger(limit) ? limit : 100));
  const rows = await prisma.advisorMessage.findMany({ where: { grantId, seq: { gt: Math.max(0, after) } }, orderBy: { seq: 'asc' }, take });
  const last = await prisma.advisorMessage.findFirst({ where: { grantId }, orderBy: { seq: 'desc' }, select: { seq: true } });
  return { messages: await messageViews(rows), lastSeq: last?.seq ?? 0 };
}

/** 给模型看的最近 n 条（旧的在前）：说话、派活、移交、结果卡、奏折和批复，不带状态行。 */
export async function recentAdvisorMessages(grantId: string, n: number, beforeSeq?: number): Promise<MessageRow[]> {
  const rows = await prisma.advisorMessage.findMany({
    where: { grantId, kind: { not: 'status' }, ...(beforeSeq ? { seq: { lte: beforeSeq } } : {}) },
    orderBy: { seq: 'desc' }, take: Math.max(1, n),
  });
  return rows.reverse();
}

// —— 任务板 ——

export interface CreateTaskInput {
  grantId: string;
  dedupeKey: string;
  source: 'schedule' | 'chat';
  advisor: 'bian';
  orderId?: string | null;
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
        id, grantId: input.grantId, dedupeKey: input.dedupeKey, source: input.source, advisor: input.advisor, orderId: input.orderId ?? null,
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

export async function listAdvisorTasks(grantId: string): Promise<AdvisorTaskView[]> {
  const tasks = await prisma.advisorTask.findMany({ where: { grantId }, orderBy: { createdAt: 'desc' }, take: 50 });
  const memorials = tasks.length ? await prisma.advisorMemorial.findMany({ where: { taskId: { in: tasks.map((t) => t.id) } }, orderBy: { createdAt: 'asc' } }) : [];
  return tasks.map((t) => ({
    id: t.id, source: t.source as 'schedule' | 'chat', advisor: 'bian', orderId: t.orderId, title: t.title, brief: t.briefJson as unknown as AdvisorBrief,
    status: t.status as AdvisorTaskStatus, resultText: t.resultText, error: t.error, createdAt: t.createdAt.toISOString(),
    startedAt: t.startedAt?.toISOString() ?? null, finishedAt: t.finishedAt?.toISOString() ?? null,
    memorials: memorials.filter((m) => m.taskId === t.id).map(memorialView),
  }));
}

// —— 奏折 ——

export function memorialView(m: AdvisorMemorial): AdvisorMemorialView {
  return {
    id: m.id, taskId: m.taskId, advisor: 'bian', tool: m.tool as AdvisorMemorialView['tool'], summary: m.summary,
    card: ((m.argsJson as { card?: AdvisorScriptCard } | null)?.card) ?? null,
    status: m.status as AdvisorMemorialView['status'], reason: m.reason, expiresAt: m.expiresAt.toISOString(), decidedAt: m.decidedAt?.toISOString() ?? null,
  };
}

export interface FileMemorialInput {
  grantId: string; taskId: string; workflowId: string; callId: string; advisor: 'bian';
  tool: 'write_script' | 'swap_topic'; orderId: string | null; args: Record<string, unknown>; summary: string; itemHash: string | null; hours: number;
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
    return { row, changed: true };
  });
}

/** 流程等到期了：还在待批就标过期。返回最新的那一行（到期前一刻刚批的照批的算）。 */
export async function expireAdvisorMemorial(memorialId: string): Promise<AdvisorMemorial> {
  await prisma.advisorMemorial.updateMany({ where: { id: memorialId, status: 'pending' }, data: { status: 'expired', decidedAt: now() } });
  return prisma.advisorMemorial.findUniqueOrThrow({ where: { id: memorialId } });
}

export const findAdvisorMemorial = (workflowId: string, callId: string) =>
  prisma.advisorMemorial.findUnique({ where: { workflowId_callId: { workflowId, callId } } });
