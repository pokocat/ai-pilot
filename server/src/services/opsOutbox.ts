// 运营方案：军师 → 声量AI 的通知发件箱。三种：reopen = 计划调整后把已做好、还没发布的内容放回待确认（契约 §6.5）；
// register = 登记制作记录（契约 §5.3，services/opsRegister.ts，发的时候按任务当时的内容现拼）；
// pauses = 参谋团「接下来要做的事」里暂停的项（契约 §5.4，发的时候按当时的暂停整份现拼）。没配地址或令牌时只排队不发。
// 先写库（与改选题同一个事务），再由定时任务发；声量AI 按 requestId 幂等，所以失败重发安全。
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db.js';
import { now } from './clock.js';
import { isFeatureEnabled } from './featureFlag.js';
import { markRegistered, PRODUCTIONS_PATH, registerBody, type RegisterPayload } from './opsRegister.js';

/** 发给声量AI 的就是这三项。 */
export interface ReopenPayload { requestId: string; orderNo: string; taskIds: string[] }

/** 在调用方的事务里排一条。requestId 只用字母、数字、_、-（声量AI 的要求），≤60 位（它在前面加 pa- 当操作编号）。 */
export async function enqueueReopen(tx: Prisma.TransactionClient, args: { grantId: string; orderNo: string; week: number; taskIds: string[] }): Promise<string> {
  const n = await tx.opsPlanOutbox.count({ where: { grantId: args.grantId, kind: 'reopen' } });
  const requestId = `reopen_${args.grantId}_${args.week}_${n + 1}`.slice(0, 60);
  const payload: ReopenPayload = { requestId, orderNo: args.orderNo, taskIds: args.taskIds.slice(0, 100) };
  await tx.opsPlanOutbox.create({ data: { grantId: args.grantId, kind: 'reopen', week: args.week, requestId, payloadJson: payload as unknown as Prisma.InputJsonValue } });
  return requestId;
}

/** 声量AI 回包：reset = 放回待确认的；unchanged = 本来就在待确认；skipped 带原因（published / in_production / not_made / unknown_task）。 */
const ResultSchema = z.object({
  status: z.string(),
  reset: z.array(z.string()).default([]),
  unchanged: z.array(z.string()).default([]),
  skipped: z.array(z.object({ taskId: z.string(), reason: z.string() })).default([]),
}).passthrough();
export type ReopenResult = z.infer<typeof ResultSchema>;

/** 永久失败（4xx 里除 408/429，如 409 OPS_PLAN_NOT_ACTIVE）不再重试；其余按退避重试。 */
export class OutboxSendError extends Error {
  constructor(message: string, readonly permanent: boolean, readonly code: string | null = null) { super(message); }
}

export type OutboxSender = (path: string, body: unknown) => Promise<unknown>;

export const REOPEN_PATH = '/api/s2s/ops-plan/plan-adjustments';
export const PAUSES_PATH = '/api/s2s/ops-plan/upcoming-pauses';
/** 一次最多同步多少个暂停项（声量AI 收 500 个，留余量；只发最近改的）。 */
const PAUSES_MAX = 300;

/** pauses 只记哪份开通，发的时候按当时的暂停整份现拼，晚到的重发不会把新状态改回去。 */
export interface PausesPayload { grantId: string }

/**
 * 参谋团里改了暂停：排一条同步给声量AI（到点的自动制作、每日待办、周日回填提醒由声量AI 做，要它知道哪些暂停了）。
 * 已有一条在等着发的就让它马上发，不再多排。
 */
export async function enqueuePauses(grantId: string): Promise<void> {
  const waiting = await prisma.opsPlanOutbox.findFirst({ where: { grantId, kind: 'pauses', status: 'pending' }, select: { id: true } });
  if (waiting) {
    await prisma.opsPlanOutbox.update({ where: { id: waiting.id }, data: { nextAttemptAt: now() } });
    return;
  }
  const requestId = `pauses_${grantId}_${now().getTime()}_${Math.random().toString(36).slice(2, 6)}`.slice(0, 64);
  await prisma.opsPlanOutbox.create({ data: { grantId, kind: 'pauses', requestId, payloadJson: { grantId } satisfies PausesPayload as object, nextAttemptAt: now(), createdAt: now() } });
}

/** 发的时候现拼：整份暂停 key（最近改的在前），revision 是拼这份时的毫秒时间，声量AI 只收更新的。 */
export async function pausesBody(grantId: string): Promise<{ orderNo: string; revision: number; keys: string[] } | null> {
  const row = await prisma.opsPlanGrant.findUnique({ where: { id: grantId }, select: { orderNo: true } });
  if (!row?.orderNo) return null;
  const keys = (await prisma.opsUpcomingPause.findMany({ where: { grantId }, orderBy: { createdAt: 'desc' }, take: PAUSES_MAX, select: { itemKey: true } }))
    .map((p) => p.itemKey);
  return { orderNo: row.orderNo, revision: now().getTime(), keys };
}

/** 改完暂停当场发（不等定时）；失败照常退避、留给定时任务补发，不抛错。 */
export async function flushPausesNow(grantId: string): Promise<boolean> {
  if (!(await isFeatureEnabled('ops-plan', false))) return false;
  if (!configured()) return false;
  const items = await prisma.opsPlanOutbox.findMany({ where: { grantId, kind: 'pauses', status: 'pending' }, orderBy: { createdAt: 'asc' }, take: 3 });
  return (await sendItems(items)) === items.length;
}
/** 声量AI 登记时整批拒绝的错误码（一条不合格，这一批都不登记）。 */
const TASK_INVALID = 'OPS_PLAN_TASK_INVALID';

export function studioOpsConfigured(): boolean {
  return !!process.env.OPS_STUDIO_API_BASE?.trim() && !!process.env.OPS_STUDIO_S2S_TOKEN?.trim();
}

/** 鉴权：声量AI 给运营方案单独的一把服务令牌（Bearer，只放行 /api/s2s/ops-plan/**），不与快出片共用。 */
const defaultSender: OutboxSender = async (path, body) => {
  const base = process.env.OPS_STUDIO_API_BASE!.trim().replace(/\/+$/, '');
  const res = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPS_STUDIO_S2S_TOKEN!.trim()}` },
    body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  const data = await res.json().catch(() => null) as { code?: string; error?: { code?: string } } | null;
  // 声量AI 的错误体是 { error: { code, message } }（联调 2026-12-09）；顶层 code 兼容旧写法。
  const code = data?.error?.code ?? data?.code ?? null;
  if (!res.ok) throw new OutboxSendError(`声量AI 返回 ${res.status}${code ? ` ${code}` : ''}`, res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429, code);
  return data;
};
let sender: OutboxSender = defaultSender;
let configured: () => boolean = studioOpsConfigured;
export function __setOpsOutboxSenderForTest(fn: OutboxSender | null): void {
  sender = fn ?? defaultSender;
  configured = fn ? () => true : studioOpsConfigured;
}

export const OUTBOX_MAX_ATTEMPTS = 12;
const backoffMs = (attempts: number) => Math.min(6 * 3600_000, 60_000 * 2 ** Math.max(0, attempts - 1));

/** 定时任务：发到期的通知。开关关着、没配地址时不发（留着，配好后补发）。返回发成功的条数。 */
export async function flushOpsOutbox(limit = 20): Promise<number> {
  if (!(await isFeatureEnabled('ops-plan', false))) return 0;
  if (!configured()) return 0;
  const due = await prisma.opsPlanOutbox.findMany({
    where: { status: 'pending', nextAttemptAt: { lte: now() } }, orderBy: { createdAt: 'asc' }, take: limit,
  });
  return sendItems(due);
}

/**
 * 改当天发布时间时同步发：这份开通还没发出去的登记（不管退避到没到点）当场发掉，前端随后重读声量AI 就是新时间。
 * 失败照常记退避、留给定时任务补发，不抛错（用户的修改不能因此失败）。返回是否全部发成功。
 */
export async function flushRegistrationsNow(grantId: string): Promise<boolean> {
  if (!(await isFeatureEnabled('ops-plan', false))) return false;
  if (!configured()) return false;
  const items = await prisma.opsPlanOutbox.findMany({ where: { grantId, kind: 'register', status: 'pending' }, orderBy: { createdAt: 'asc' }, take: 5 });
  return (await sendItems(items)) === items.length;
}

async function sendItems(due: Awaited<ReturnType<typeof prisma.opsPlanOutbox.findMany>>): Promise<number> {
  let sent = 0;
  for (const item of due) {
    let hashes: Map<string, string> | null = null;
    try {
      if (item.kind === 'pauses') {
        const body = await pausesBody((item.payloadJson as unknown as PausesPayload).grantId);
        const raw = body ? await sender(PAUSES_PATH, body) : { skipped: 'no_grant' };
        await prisma.opsPlanOutbox.update({
          where: { id: item.id },
          data: { status: 'sent', sentAt: now(), attempts: item.attempts + 1, lastError: null, resultJson: (raw ?? null) as Prisma.InputJsonValue },
        });
        sent += 1;
        continue;
      }
      if (item.kind === 'register') {
        const built = await registerBody(item.payloadJson as unknown as RegisterPayload);
        hashes = built?.hashes ?? null;
        // 这时这几条都已没有选题（退回清掉了）或开通没了：不用发。
        const raw = built ? await sender(PRODUCTIONS_PATH, built.body) : { skipped: 'no_tasks' };
        if (hashes) await markRegistered(hashes);   // 登记成功才记指纹
        await prisma.opsPlanOutbox.update({
          where: { id: item.id },
          data: { status: 'sent', sentAt: now(), attempts: item.attempts + 1, lastError: null, resultJson: (raw ?? null) as Prisma.InputJsonValue },
        });
        sent += 1;
        continue;
      }
      const p = item.payloadJson as unknown as ReopenPayload;
      const raw = await sender(REOPEN_PATH, { requestId: p.requestId, orderNo: p.orderNo, taskIds: p.taskIds });
      const parsed = ResultSchema.safeParse(raw);
      await prisma.opsPlanOutbox.update({
        where: { id: item.id },
        data: { status: 'sent', sentAt: now(), attempts: item.attempts + 1, lastError: null, resultJson: (parsed.success ? parsed.data : raw ?? null) as Prisma.InputJsonValue },
      });
      sent += 1;
    } catch (error) {
      const attempts = item.attempts + 1;
      const permanent = error instanceof OutboxSendError && error.permanent;
      // 登记整批被拒（有一条编号/类型/标题不合格，声量AI 一条都不登记）：拆成单条各排一条，好的照常登记，坏的那条单独失败并告警。
      const taskIds = item.kind === 'register' ? (item.payloadJson as unknown as RegisterPayload).taskIds : [];
      if (permanent && (error as OutboxSendError).code === TASK_INVALID && taskIds.length > 1) {
        const p = item.payloadJson as unknown as RegisterPayload;
        await prisma.$transaction([
          prisma.opsPlanOutbox.update({ where: { id: item.id }, data: { attempts, lastError: (error as Error).message.slice(0, 300), status: 'split' } }),
          ...taskIds.map((taskId, i) => prisma.opsPlanOutbox.create({ data: {
            grantId: item.grantId, kind: 'register', requestId: `${item.requestId}_${i + 1}`.slice(0, 64),
            payloadJson: { grantId: p.grantId, taskIds: [taskId] } satisfies RegisterPayload as object, nextAttemptAt: now(), createdAt: now(),
          } })),
        ]);
        continue;
      }
      if (permanent && item.kind === 'register') {
        console.error('[ops-plan] 登记制作记录被声量AI 拒绝，需人工处理', item.grantId, taskIds.join(','), (error as Error).message);
        // 同样的内容不再每 10 分钟重发；内容变了（换题、改时间）再排。
        if (hashes) await markRegistered(hashes, true);
      }
      await prisma.opsPlanOutbox.update({
        where: { id: item.id },
        data: {
          attempts, lastError: (error as Error).message.slice(0, 300),
          status: permanent || attempts >= OUTBOX_MAX_ATTEMPTS ? 'failed' : 'pending',
          nextAttemptAt: new Date(now().getTime() + backoffMs(attempts)),
        },
      });
    }
  }
  return sent;
}
