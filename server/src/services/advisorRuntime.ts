// 参谋运行时：军师接口进程这一侧（docs/agents/08-backend.md §8.5）。只做三件事：收老板的消息和批复（写库 + 给流程发信号）、
// 按序号读消息流、读任务板。干活的是 advisor/ 的 worker（Temporal），接口进程只依赖 @temporalio/client。
// 开关开着、开通在名单里，但 Temporal 连不上：回 503 ADVISOR_RUNTIME_UNAVAILABLE，绝不悄悄回落到老的参谋团对话。
import { Client, Connection } from '@temporalio/client';
import { z } from 'zod';
import type { AdvisorDecisionRequest, AdvisorMessagesView, AdvisorSendResult, AdvisorTasksView } from '../../../shared/contracts';
import { moderate } from './moderation.js';
import { assertChatLeft, countChat, requireJunshiPlan } from './opsChat.js';
import { planGateState, PlanRequiredError } from './planGate.js';
import { assertPlanActive, ensureQuota } from './tokenQuota.js';
import { OpsPlanError, userGrant } from './opsPlanGrant.js';
import { advisorEnabledFor } from './advisorFlag.js';
import {
  REJECT_REASON_MAX, appendAdvisorMessage, decideAdvisorMemorial, findAdvisorMessage, listAdvisorMessages, listAdvisorTasks, memorialView, messageViews,
} from './advisorBoard.js';
import {
  ADVISOR_CORE_KEYS, ADVISOR_SIGNALS, ADVISOR_TASK_QUEUE_DEFAULT, ADVISOR_WORKFLOWS, chatWorkflowId, type AdvisorDecideSignal, type AdvisorInboxItem,
} from '../data/advisorRuntime.js';

type Actor = { id: string; tenantId: string };

// —— Temporal 客户端 ——

/** 发信号用到的最小一组（测试可以换成假的）。 */
export interface AdvisorSignaler {
  signalChat(grantId: string, item: AdvisorInboxItem): Promise<void>;
  signalDecision(workflowId: string, signal: AdvisorDecideSignal): Promise<void>;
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
    async signalChat(grantId, item) {
      await client.workflow.signalWithStart(ADVISOR_WORKFLOWS.chat, {
        workflowId: chatWorkflowId(grantId), taskQueue: queue, args: [{ grantId }], signal: ADVISOR_SIGNALS.inbox, signalArgs: [item],
      });
    },
    async signalDecision(workflowId, signal) {
      await client.workflow.getHandle(workflowId).signal(ADVISOR_SIGNALS.decide, signal);
    },
  };
}

async function signaler(): Promise<AdvisorSignaler> {
  if (override) return override;
  return signalerFor(await temporalClient());
}

const unavailable = (e: unknown) => {
  console.error('[advisor] Temporal 不可用', (e as Error)?.message);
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

const sendSchema = z.object({
  text: z.string().trim().min(1, '说点什么再发').max(2000, '一条最多 2000 字'),
  clientRequestId: z.string().trim().min(8).max(80),
  to: z.enum(ADVISOR_CORE_KEYS, { errorMap: () => ({ message: 'to 要是五位核心参谋之一' }) }).optional(),
}).strict();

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
  const dedupeKey = `boss:${clientRequestId}`;
  let msg = await findAdvisorMessage(row.id, dedupeKey);
  const replay = !!msg;
  if (!msg) {
    await assertChatLeft(row);
    const billJunshi = await chatBilling(user.id);
    if (!(await moderate('input', text, { userId: user.id, tenantId: user.tenantId }))) {
      throw new OpsPlanError('这条消息没有通过内容审核，换个说法再发', 422, 'MODERATION_BLOCK');
    }
    const r = await appendAdvisorMessage({ grantId: row.id, dedupeKey, from: 'boss', kind: 'text', text, meta: { clientRequestId, to: to ?? null, billJunshi } });
    msg = r.row;
    if (r.created) await countChat(row.id);
  }
  if (!(await findAdvisorMessage(row.id, `reply:${msg.seq}`))) {
    try { await (await signaler()).signalChat(row.id, { kind: 'boss', seq: msg.seq }); } catch (e) { throw unavailable(e); }
  }
  return { message: (await messageViews([msg]))[0], replay };
}

const decisionSchema = z.object({ approve: z.boolean(), reason: z.string().max(200).optional() }).strict();

/**
 * 批复奏折：库里先定（只认待批且没到期的），再给那件事的流程发信号。批复不另写消息：状态在奏折上，读消息流时带出最新的。
 * 同样的批复重发：原样返回、再发一次信号（流程按库里的结果走，收两次没关系）。流程已经结束（找不到）不算错。
 * 信号发不出去回 503，但库里已经批了：流程每隔 approvalPollMinutes 自己醒来读库，最多晚这么一段。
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
    if ((e as Error)?.name !== 'WorkflowNotFoundError') throw unavailable(e);
  }
  return { memorial: memorialView(m), changed };
}

export async function advisorMessagesView(user: Actor, grantId: string, q: { after?: string; limit?: string }): Promise<AdvisorMessagesView> {
  const row = await advisorGrant(user, grantId, { active: false });
  const after = Number(q.after ?? 0);
  const limit = Number(q.limit ?? 100);
  if (!Number.isInteger(after) || after < 0) throw new OpsPlanError('after 要是非负整数', 400, 'BAD_REQUEST');
  return listAdvisorMessages(row.id, after, Number.isInteger(limit) ? limit : 100);
}

export async function advisorTasksView(user: Actor, grantId: string): Promise<AdvisorTasksView> {
  const row = await advisorGrant(user, grantId, { active: false });
  return { tasks: await listAdvisorTasks(row.id) };
}
