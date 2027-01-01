// 参谋运行时：军师接口进程这一侧（docs/agents/08-backend.md §8.5）。只做三件事：收老板的消息和批复（写库 + 给流程发信号）、
// 按序号读消息流、读任务板。干活的是 advisor/ 的 worker（Temporal），接口进程只依赖 @temporalio/client。
// 开关开着、开通在名单里，但 Temporal 连不上：回 503 ADVISOR_RUNTIME_UNAVAILABLE，绝不悄悄回落到老的参谋团对话。
// 老板的消息在发信号之前已经落库：503 里带 saved=true 和 seq，恢复后 worker 自己补发（advisor/src/recovery.ts），同一 clientRequestId 重发也行。
import { Client, Connection } from '@temporalio/client';
import { z } from 'zod';
import type {
  AdvisorDecisionRequest, AdvisorFeedbackResult, AdvisorMessagesView, AdvisorQuickAsksView, AdvisorReadResult, AdvisorSendResult, AdvisorTasksView, MessageRef,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { moderate } from './moderation.js';
import { assertChatLeft, countChat, quickAsks, requireJunshiPlan } from './opsChat.js';
import { dateKey, now } from './clock.js';
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_IMAGES_PER_MESSAGE, validateImageReferenceBudget } from './chatImage.js';
import { planGateState, PlanRequiredError } from './planGate.js';
import { assertPlanActive, ensureQuota } from './tokenQuota.js';
import { OpsPlanError, grantTasks, userGrant } from './opsPlanGrant.js';
import { advisorEnabledFor, advisorLimits } from './advisorFlag.js';
import { canReviewWeek } from './opsWeekly.js';
import { conversationOf, writableConversation } from './opsConversation.js';
import { advisorSettings } from './opsTeam.js';
import { shanghaiClock } from './opsTopics.js';
import {
  ADVISOR_TASK_STATUSES, REJECT_REASON_MAX, appendAdvisorMessage, createAdvisorTask, decideAdvisorMemorial, findAdvisorMessage, listAdvisorMessages, listAdvisorTasks, markAdvisorRead, memorialView,
  messageViews, setAdvisorFeedback,
} from './advisorBoard.js';
import {
  ADVISOR_CORE_KEYS, ADVISOR_TEXT_ATTACHMENT_MAX, advisorTaskTimeoutMs, ADVISOR_TEXT_ATTACHMENTS_MAX, ADVISOR_SIGNALS, ADVISOR_TASK_QUEUE_DEFAULT, ADVISOR_WORKFLOWS, chatWorkflowId, type AdvisorDecideSignal, type AdvisorInboxItem,
} from '../data/advisorRuntime.js';

type Actor = { id: string; tenantId: string };

// —— Temporal 客户端 ——

/** 发信号用到的最小一组（测试可以换成假的）。 */
export interface AdvisorSignaler {
  signalChat(grantId: string, item: AdvisorInboxItem, conversationId?: string | null): Promise<void>;
  signalDecision(workflowId: string, signal: AdvisorDecideSignal): Promise<void>;
  /** 起一件事的流程（事件叫醒用）。已经在跑不算错。 */
  startTask(taskId: string, workflowId: string, timeoutMs: number): Promise<void>;
}

let override: AdvisorSignaler | null = null;
/** 测试 seam：换成假的发信号方（或指向测试用的 Temporal）。传 null 恢复默认。 */
export function __setAdvisorSignalerForTest(s: AdvisorSignaler | null): void { override = s; }

let clientPromise: Promise<Client> | null = null;
function temporalClient(): Promise<Client> {
  if (!clientPromise) {
    clientPromise = Connection.connect({ address: process.env.TEMPORAL_ADDRESS || 'localhost:7233', connectTimeout: '3s' })
      .then((connection) => new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE || 'default' }))
      .catch((e) => { clientPromise = null; throw e; });
  }
  return clientPromise;
}
const taskQueue = () => process.env.ADVISOR_TASK_QUEUE || ADVISOR_TASK_QUEUE_DEFAULT;

/** 用一个现成的 Temporal Client 发信号（worker 侧、测试里用）。 */
export function signalerFor(client: Client, queue = taskQueue()): AdvisorSignaler {
  return {
    async signalChat(grantId, item, conversationId) {
      await client.workflow.signalWithStart(ADVISOR_WORKFLOWS.chat, {
        workflowId: chatWorkflowId(grantId, conversationId), taskQueue: queue, args: [{ grantId }], signal: ADVISOR_SIGNALS.inbox, signalArgs: [item],
      });
    },
    async signalDecision(workflowId, signal) {
      await client.workflow.getHandle(workflowId).signal(ADVISOR_SIGNALS.decide, signal);
    },
    async startTask(taskId, workflowId, timeoutMs) {
      try {
        await client.workflow.start(ADVISOR_WORKFLOWS.task, { workflowId, taskQueue: queue, args: [{ taskId }], workflowExecutionTimeout: timeoutMs });
      } catch (e) {
        if ((e as Error)?.name !== 'WorkflowExecutionAlreadyStartedError') throw e;
      }
    },
  };
}

async function signaler(): Promise<AdvisorSignaler> {
  if (override) return override;
  return signalerFor(await temporalClient());
}

const unavailable = (e: unknown, saved?: { seq: number }) => {
  console.error('[advisor] Temporal 不可用', (e as Error)?.message);
  if (saved) return new OpsPlanError('消息已收到，参谋团暂时连不上，恢复后会接着回', 503, 'ADVISOR_RUNTIME_UNAVAILABLE', { saved: true, seq: saved.seq });
  return new OpsPlanError('参谋团暂时连不上，稍后再试', 503, 'ADVISOR_RUNTIME_UNAVAILABLE');
};

// —— 接口 ——

/** 本人的生效中开通，且在名单里；不在名单回 409 ADVISOR_NOT_ENABLED（客户端照旧用老的参谋团对话）。 */
async function advisorGrant(user: Actor, grantId: string, opts: { active: boolean }) {
  const row = await userGrant(user, grantId);
  if (opts.active && row.status !== 'active') throw new OpsPlanError('这份方案已经撤销', 409, 'OPS_PLAN_REVOKED');
  if (!(await advisorEnabledFor(row.id))) throw new OpsPlanError('这份方案还没接上新的参谋团', 409, 'ADVISOR_NOT_ENABLED');
  return row;
}

const refSchema = z.object({
  kind: z.enum(['project', 'report', 'knowledge', 'memory', 'image']),
  id: z.string().trim().min(1).max(64),
  versionId: z.string().max(64).optional(),
  version: z.number().int().optional(),
  label: z.string().max(120),
}).strict();
const sendSchema = z.object({
  text: z.string().trim().min(1, '说点什么再发').max(2000, '一条最多 2000 字，长的粘贴会作为文字附件发出'),
  clientRequestId: z.string().trim().min(8).max(80),
  to: z.enum(ADVISOR_CORE_KEYS, { errorMap: () => ({ message: 'to 要是五位核心参谋之一' }) }).optional(),
  refs: z.array(refSchema).max(MAX_ATTACHMENTS_PER_MESSAGE, `一条消息最多带 ${MAX_ATTACHMENTS_PER_MESSAGE} 份附件，请分两次发送`).optional(),
  texts: z.array(z.object({
    name: z.string().trim().max(80).optional(),
    text: z.string().min(1, '文字附件是空的').max(ADVISOR_TEXT_ATTACHMENT_MAX, `一份文字附件最多 ${ADVISOR_TEXT_ATTACHMENT_MAX} 字`),
  }).strict()).max(ADVISOR_TEXT_ATTACHMENTS_MAX, `一条消息最多带 ${ADVISOR_TEXT_ATTACHMENTS_MAX} 份文字附件`).optional(),
  conversation: z.string().trim().min(1).max(64).optional(),
}).strict();

/**
 * 附件和老对话同一套检查：图片 ≤ 9 张、合计 ≤ 24MB（validateImageReferenceBudget），而且要是本人传的、已就绪
 * （取不到回 422 REFERENCE_NOT_FOUND + missing，声量AI 的 junshi-attach 照这个把取不到的图放回输入框）。
 */
async function checkRefs(user: Actor, refs: MessageRef[]): Promise<void> {
  const ids = [...new Set(refs.filter((r) => r.kind === 'image').map((r) => r.id))];
  if (ids.length > MAX_IMAGES_PER_MESSAGE) throw new OpsPlanError(`一条消息最多带 ${MAX_IMAGES_PER_MESSAGE} 张图片，请分两次发送`, 400, 'TOO_MANY_IMAGES');
  if (ids.length) {
    const rows = await prisma.knowledgeItem.findMany({
      where: { id: { in: ids }, userId: user.id, tenantId: user.tenantId, sourceType: 'image', status: 'ready', fileKey: { not: null } }, select: { id: true },
    });
    const have = new Set(rows.map((r) => r.id));
    const missing = ids.filter((id) => !have.has(id));
    if (missing.length) throw new OpsPlanError('有图片找不到了，请重新上传。', 422, 'REFERENCE_NOT_FOUND', { missing });
  }
  try {
    await validateImageReferenceBudget(user.tenantId, refs);
  } catch (e) {
    const x = e as { message?: string; statusCode?: number; code?: string };
    if (x.statusCode && x.code) throw new OpsPlanError(x.message ?? '', x.statusCode, x.code);
    throw e;
  }
}

/**
 * 收费规则开关（ops-plan 的 payload.advisorRequireJunshiPlan，和老参谋团对话同一个）：true 时老板发消息要有军师套餐、没过期、
 * 还有 token 额度，回复按真实 token 扣（worker 回完扣，见 advisorBoard.chargeAdvisorReply）。开关在发消息时冻结进这条消息。
 * 任务是系统发起的，不扣。错误码和老对话一样（PLAN_REQUIRED / PLAN_EXPIRED / INSUFFICIENT_QUOTA）。
 */
async function chatBilling(userId: string): Promise<boolean> {
  if (!(await requireJunshiPlan())) return false;
  try {
    if ((await planGateState(userId)) === 'none') throw new PlanRequiredError();
    await assertPlanActive(userId);
    await ensureQuota(userId);
  } catch (e) {
    const x = e as { message?: string; statusCode?: number; code?: string };
    if (x.statusCode && x.code) throw new OpsPlanError(x.message ?? '', x.statusCode, x.code);
    throw e;
  }
  return true;
}

/**
 * 老板发一条：写进消息流（去重键 boss:<clientRequestId>）→ 记一次今天的条数 → 给对话流程发信号（没在跑就起一条）。
 * 同一 clientRequestId 重发：返回原来那条，不再记条数；那条还没回复就再发一次信号（上次可能没发出去）。
 */
export async function sendAdvisorMessage(user: Actor, grantId: string, body: unknown): Promise<AdvisorSendResult> {
  const row = await advisorGrant(user, grantId, { active: true });
  const parsed = sendSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
  const { text, clientRequestId, to } = parsed.data;
  const refs = (parsed.data.refs ?? []) as MessageRef[];
  const texts = (parsed.data.texts ?? []).map((t, i) => ({ name: t.name || `文字附件 ${i + 1}`, text: t.text }));
  const dedupeKey = `boss:${clientRequestId}`;
  let msg = await findAdvisorMessage(row.id, dedupeKey);
  const replay = !!msg;
  if (!msg) {
    // 指定的那段先确认还能写；'new' 等审核、条数都过了再建，不留空对话
    if (parsed.data.conversation !== 'new') await writableConversation(user, row, parsed.data.conversation, { clientRequestId, text });
    await assertChatLeft(row);
    await checkRefs(user, refs);
    const billJunshi = await chatBilling(user.id);
    if (!(await moderate('input', [text, ...texts.map((t) => t.text)].join('\n'), { userId: user.id, tenantId: user.tenantId }))) {
      throw new OpsPlanError('这条消息没有通过内容审核，换个说法再发', 422, 'MODERATION_BLOCK');
    }
    const { row: conv } = await writableConversation(user, row, parsed.data.conversation, { clientRequestId, text });
    const r = await appendAdvisorMessage({
      grantId: row.id, dedupeKey, from: 'boss', kind: 'text', text, conversationId: conv.key === 'daily' ? null : conv.id,
      meta: { clientRequestId, to: to ?? null, billJunshi, ...(refs.length ? { refs } : {}), ...(texts.length ? { texts } : {}) },
    });
    msg = r.row;
    if (r.created) await countChat(row.id);
  }
  // 重发的那条所在的对话已经删了：不再接着回
  const conversationId = (await conversationOf(user, row, msg.conversationId)).id;
  if (!(await findAdvisorMessage(row.id, `reply:${msg.seq}`))) {
    try { await (await signaler()).signalChat(row.id, { kind: 'boss', seq: msg.seq }, msg.conversationId); } catch (e) { throw unavailable(e, { seq: msg.seq }); }
  }
  return { message: (await messageViews([msg]))[0], replay, conversationId };
}

const decisionSchema = z.object({ approve: z.boolean(), reason: z.string().max(200).optional() }).strict();

/**
 * 批复奏折：库里先定（只认待批且没到期的），再给那件事的流程发信号。批复不另写消息：状态在奏折上，读消息流时带出最新的。
 * 同样的批复重发：原样返回、再发一次信号（流程按库里的结果走，收两次没关系）。流程已经结束（找不到）不算错。
 * 信号发不出去不算失败：库里已经批了，流程每隔 approvalPollMinutes 自己醒来读库，最多晚这么一段；只记日志，照常返回奏折
 * （回 503 页面会把一次成功的批复当成失败）。发消息那条不同，见 sendAdvisorMessage。
 */
export async function decideAdvisor(user: Actor, grantId: string, memorialId: string, body: unknown) {
  const row = await advisorGrant(user, grantId, { active: true });
  const parsed = decisionSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
  const input = parsed.data as AdvisorDecisionRequest;
  if (!input.approve && (input.reason ?? '').trim().length > REJECT_REASON_MAX) throw new OpsPlanError(`原因最多 ${REJECT_REASON_MAX} 个字`, 400, 'BAD_REQUEST');
  const { row: m, changed } = await decideAdvisorMemorial(row.id, memorialId, input.approve, input.reason);
  try {
    await (await signaler()).signalDecision(m.workflowId, { memorialId: m.id });
  } catch (e) {
    // 按名字认（worker 和测试里可能是另一份 @temporalio/client 抛的）。
    if ((e as Error)?.name !== 'WorkflowNotFoundError') {
      console.warn('[advisor] 批复已入库，通知流程没发出去，流程会按 approvalPollMinutes 自己读库', m.id, (e as Error)?.message);
    }
  }
  return { memorial: memorialView(m), changed };
}

const seqParam = (v: string | undefined, name: string): number | undefined => {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new OpsPlanError(`${name} 要是非负整数`, 400, 'BAD_REQUEST');
  return n;
};

export async function advisorMessagesView(user: Actor, grantId: string, q: { after?: string; before?: string; limit?: string; changedSince?: string; conversation?: string }): Promise<AdvisorMessagesView> {
  const row = await advisorGrant(user, grantId, { active: false });
  const after = seqParam(q.after, 'after');
  const before = seqParam(q.before, 'before');
  if (after != null && before != null) throw new OpsPlanError('after 和 before 只能带一个', 400, 'BAD_REQUEST');
  const conv = await conversationOf(user, row, q.conversation);
  if (conv.sessionId) throw new OpsPlanError('这段对话在原来的参谋团对话里', 409, 'OPS_CONVERSATION_SOURCE');
  return { title: conv.title, readOnly: conv.readOnly, ...await listAdvisorMessages(row.id, conv, { after, before, limit: seqParam(q.limit, 'limit'), changedSince: seqParam(q.changedSince, 'changedSince') }) };
}

const readSchema = z.object({ seq: z.number().int().min(0), conversation: z.string().trim().min(1).max(64).optional() }).strict();
export async function readAdvisorMessages(user: Actor, grantId: string, body: unknown): Promise<AdvisorReadResult> {
  const row = await advisorGrant(user, grantId, { active: false });
  const parsed = readSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError('seq 要是非负整数', 400, 'BAD_REQUEST');
  return { unread: await markAdvisorRead(row.id, await conversationOf(user, row, parsed.data.conversation), parsed.data.seq) };
}

const feedbackSchema = z.object({ value: z.enum(['up', 'down']).nullable() }).strict();
export async function feedbackAdvisorMessage(user: Actor, grantId: string, seqRaw: string, body: unknown): Promise<AdvisorFeedbackResult> {
  const row = await advisorGrant(user, grantId, { active: false });
  const seq = seqParam(seqRaw, 'seq');
  const parsed = feedbackSchema.safeParse(body ?? {});
  if (seq == null || !parsed.success) throw new OpsPlanError('value 要是 up / down / null', 400, 'BAD_REQUEST');
  return { seq, feedback: await setAdvisorFeedback(row.id, seq, parsed.data.value) };
}

/** 快捷问题：和老对话的 quickAsks 同一个规则函数（按当前计划拼，每位最多 2 条）。 */
export async function advisorQuickAsksView(user: Actor, grantId: string): Promise<AdvisorQuickAsksView> {
  const row = await advisorGrant(user, grantId, { active: false });
  const { stages, tasks } = await grantTasks(row);
  return { quickAsks: quickAsks(stages, tasks, dateKey(now())) };
}

export async function advisorTasksView(user: Actor, grantId: string, q: { status?: string; q?: string; conversation?: string; cursor?: string; limit?: string } = {}): Promise<AdvisorTasksView> {
  const row = await advisorGrant(user, grantId, { active: false });
  const status = ADVISOR_TASK_STATUSES.find((s) => s === q.status);
  if (q.status && !status) throw new OpsPlanError('status 不认识', 400, 'BAD_REQUEST');
  const conv = q.conversation ? await conversationOf(user, row, q.conversation) : null;
  return listAdvisorTasks(row.id, { status, q: q.q, conversationId: conv ? (conv.key === 'daily' ? null : conv.id) : undefined, cursor: q.cursor || undefined, limit: seqParam(q.limit, 'limit') });
}

/**
 * 事件叫醒：老板回填了第 week 周的数据（PUT …/weeks/:week/fill 写成功之后调，失败不影响回填）。名单里的开通交给诸葛做一件事：
 * 出这一周的复盘，按复盘调整下一周（权限照旧：weekly_review / adjust_plan）。同一周只建一件（去重键 review:<周>）；
 * 还没到能复盘的时候（周六以前）、这一周的复盘在参谋团里被暂停（review:<周>）、已经生成过的，都不建，和老的回填后自动复盘同一套判断。
 * 名单外的开通照旧走老的自动复盘（routes/opsPlan.ts 的 autoReviewAfterFill），两边不会都做。
 */
export async function advisorWeekFilled(user: Actor, grantId: string, week: number): Promise<'started' | 'skipped'> {
  const row = await userGrant(user, grantId);
  if (row.status !== 'active' || !row.startAt || !Number.isInteger(week) || week < 1) return 'skipped';
  if (!canReviewWeek(dateKey(row.startAt), week, shanghaiClock(now()))) return 'skipped';
  if ((await advisorSettings(row)).get('jun')?.cadence === 'paused') return 'skipped';
  if (await prisma.opsUpcomingPause.findUnique({ where: { grantId_itemKey: { grantId: row.id, itemKey: `review:${week}` } }, select: { id: true } })) return 'skipped';
  const done = await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } }, select: { generatedAt: true } });
  if (done?.generatedAt) return 'skipped';
  const limits = await advisorLimits();
  const brief = {
    goal: `做第 ${week} 周的复盘，再按复盘调整第 ${week + 1} 周的计划`,
    basis: `老板回填了第 ${week} 周的数据`,
    decided: '复盘按回填的数据和达标线来，没回填的照实写缺哪几条',
    deliver: `第 ${week} 周的复盘（make_week_review），有调整建议就按复盘调整下一周（apply_adjustments）`,
    returnTo: '老板',
  };
  const r = await createAdvisorTask({
    grantId: row.id, dedupeKey: `review:${week}`, source: 'event', advisor: 'jun', title: `第 ${week} 周复盘`, brief, dailyCap: limits.dailyTasks,
  });
  if (!r.ok) return 'skipped';
  if (r.created) {
    await appendAdvisorMessage({
      grantId: row.id, dedupeKey: `dispatch:${r.task.id}`, from: 'jun', kind: 'dispatch', taskId: r.task.id,
      text: `你回填了第 ${week} 周的数据，诸葛接下这件事：做这一周的复盘`, meta: { brief, to: 'jun' },
    });
  }
  if (r.task.status !== 'queued') return 'skipped';
  // 起流程失败重试一次（隔 1 秒）；还不行就留在排队，等下一次到点开工（每天 9:00）补起，最长晚一天。
  const start = async () => (await signaler()).startTask(r.task.id, r.task.workflowId, advisorTaskTimeoutMs(limits));
  try {
    await start();
  } catch (e) {
    console.warn('[advisor] 回填后起诸葛复盘的流程没成，1 秒后再试一次', row.id, week, (e as Error)?.message);
    await new Promise((res) => setTimeout(res, 1000));
    await start();
  }
  return 'started';
}
