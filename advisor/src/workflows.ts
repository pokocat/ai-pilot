// 参谋运行时的三条流程（docs/agents/08-backend.md §8.5）。这个文件跑在 Temporal 的确定性沙箱里：
// 不读文件、不碰数据库、不取真实时间、不 import server 的业务代码（只引用 server/src/data/advisorRuntime 这份无依赖的常量）。
// 这些事都在活动里做（activities.ts），提示词在流程开始时由活动读好传进来。
//
// - 对话 advisorChat：每份开通一条（编号 advisor-chat-<开通>，signalWithStart）。老板的消息进收件箱，一条一条处理，
//   处理完一段时间没有新的就结束，下次来消息再起。诸葛接话，问易谋那一摊的事移交给易谋（老板 @ 易谋就直接由易谋接）；
//   要动手的事建一件、另起一条任务流程，对话不等它（诸葛派给易谋，或易谋自己接下）。
// - 任务 advisorTask：一件事一条（advisor-task-<事>）。易谋照交接单干活，需要老板批的工具递奏折、停下等批（按小段醒来读库，
//   信号只是让它早点醒；等多久都行，重启不丢），干完自己把结果发到消息流。诸葛不再被通知：下次说话时从消息流里读到。
// - 到点开工 advisorDailyStart：Temporal Schedule 每天起一次，给名单里的开通接下来几天还没脚本的内容各建一件事。
import { Agent, type FunctionTool } from '@openai/agents-core';
import { TemporalOpenAIRunner } from '@temporalio/openai-agents/workflow';
import {
  CancellationScope, ParentClosePolicy, allHandlersFinished, condition, continueAsNew, defineSignal, isCancellation, log, proxyActivities,
  setHandler, startChild, workflowInfo,
} from '@temporalio/workflow';
import type * as acts from './activities';
import {
  ADVISOR_SIGNALS, type AdvisorDecideSignal, type AdvisorInboxItem, type AdvisorLimits,
} from '../../server/src/data/advisorRuntime';

export const inboxSignal = defineSignal<[AdvisorInboxItem]>(ADVISOR_SIGNALS.inbox);
export const decideSignal = defineSignal<[AdvisorDecideSignal]>(ADVISOR_SIGNALS.decide);

const A = proxyActivities<typeof acts>({ startToCloseTimeout: '60s', retry: { maximumAttempts: 5, initialInterval: '1s' } });
/** 看附件要调看图模型，最多 9 张分几批，给长一点。 */
const L = proxyActivities<typeof acts>({ startToCloseTimeout: '300s', retry: { maximumAttempts: 3, initialInterval: '5s' } });

// 定时起的流程拿不到客户端插件带的模型参数：超时和重试在这里给默认值。
const runner = () => new TemporalOpenAIRunner({ defaultModelParams: { startToCloseTimeout: '240s', retry: { maximumAttempts: 3 } } });

const NAME: Record<string, string> = { jun: '诸葛', bian: '易谋' };

// 每个参谋的 model 写自己的 key：模型活动据此记「谁在干什么」和用量（advisor/src/model.ts）。真正用哪个模型看运营后台的路由。
const MODEL = { jun: 'jun', bian: 'bian' } as const;

// —— 工具 ——

type Args = Record<string, unknown>;
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const NONE = obj({}, []);
const ORDER_ID = { type: 'string', description: '计划里这条内容的 id（read_plan 返回的 orderId）' };

const SCRIPT_PROPS = {
  orderId: ORDER_ID,
  title: { type: 'string', description: '选题标题，1 到 30 字' },
  why: { type: 'string', description: '为什么做这条，1 到 80 字' },
  points: { type: 'array', items: { type: 'string' }, description: '要点 2 到 4 条，每条 40 字以内' },
  topics: { type: 'array', items: { type: 'string' }, description: '话题，最多 5 个，不带 #' },
  shootHint: { type: 'string', description: '要老板自己拍时写拍什么，60 字以内；不用拍就不填' },
  shots: {
    type: 'array', description: '镜头 2 到 8 镜，第一镜就是钩子',
    items: obj({
      visual: { type: 'string', description: '画面，60 字以内' },
      line: { type: 'string', description: '口播，80 字以内；没有口播写空字符串' },
      seconds: { type: 'integer', description: '这一镜几秒，1 到 30' },
      shoot: { type: 'boolean', description: '这一镜要老板自己拍' },
    }, ['visual', 'line', 'seconds', 'shoot']),
  },
};

/**
 * 活动当工具：和 activityAsTool 一样把参数交给活动，多带上这次工具调用的编号（callId），写工具按（流程 + 调用编号）幂等。
 * strict:false（工具参数不开严格模式，试验里这样最稳）；needsApproval 设在工具对象上（activityAsTool 没有这个参数）。
 */
function actTool(name: string, description: string, parameters: object, call: (args: Args, callId: string) => Promise<unknown>,
  needsApproval: () => Promise<boolean> = async () => false): FunctionTool {
  return {
    type: 'function', name, description, parameters, strict: false,
    invoke: async (_ctx: unknown, input: string, details?: { toolCall?: { callId?: string } }) => {
      let args: Args;
      try { args = input ? JSON.parse(input) as Args : {}; } catch { return JSON.stringify({ ok: false, problems: ['参数不是合法的 JSON'] }); }
      const out = await call(args ?? {}, details?.toolCall?.callId ?? '');
      return typeof out === 'string' ? out : JSON.stringify(out);
    },
    needsApproval: async () => needsApproval(),
    isEnabled: async () => true,
  } as unknown as FunctionTool;
}

function readTools(grantId: string): FunctionTool[] {
  return [
    actTool('read_profile', '读企业资料：店是做什么的、老板的说话方式、所在阶段、还缺什么资料', NONE, () => A.readProfile({ grantId })),
    actTool('read_plan', '读本周和下周的计划：每条内容的 orderId、日期、类型、素材方式、选题、状态、还能不能改', NONE, () => A.readPlan({ grantId })),
    actTool('read_item', '读单条内容：选题、原因、要点、话题、脚本镜头', obj({ orderId: ORDER_ID }, ['orderId']), (a) => A.readItem({ grantId, orderId: String(a.orderId ?? '') })),
  ];
}

function writeTools(grantId: string, taskId: string): FunctionTool[] {
  const workflowId = workflowInfo().workflowId;
  const run = (tool: acts.WriteTool) => (args: Args, callId: string) => A.runWriteTool({ grantId, taskId, workflowId, callId, tool, args });
  // 需不需要先问老板，看这份开通现在的权限（每次调用前现读）。
  const ask = (tool: acts.WriteTool) => async () => (await A.permNow({ grantId, tool })) === 'confirm';
  return [
    actTool('write_script', '给一条还没有选题的内容写选题和脚本，写好就交给制作。权限是先问老板时系统会自动递奏折，你直接调用，不要自己先问。返回 ok=false 时按 problems 改了再调',
      obj(SCRIPT_PROPS, ['orderId', 'title', 'why', 'points', 'shots']), run('write_script'), ask('write_script')),
    actTool('swap_topic', '把一条已经排好、还没开始制作的内容换成新的选题和脚本，写好就交给制作。权限是先问老板时系统会自动递奏折。返回 ok=false 时按 problems 改了再调',
      obj({ ...SCRIPT_PROPS, reason: { type: 'string', description: '为什么换，40 字以内' } }, ['orderId', 'title', 'why', 'points', 'shots', 'reason']), run('swap_topic'), ask('swap_topic')),
  ];
}

// —— 出错怎么说 ——

function chainText(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; cur && i < 6; i++) {
    const x = cur as { name?: string; type?: string; message?: string; cause?: unknown };
    parts.push(`${x.name ?? ''} ${x.type ?? ''} ${x.message ?? ''}`);
    cur = x.cause;
  }
  return parts.join(' | ');
}

/** 停下来的原因，用一句老板能看懂的话说。 */
function explain(e: unknown, limits: AdvisorLimits): string {
  const t = chainText(e);
  if (isCancellation(e) || /Cancel/.test(t)) return `做了 ${limits.workMinutes} 分钟还没做完，停下了`;
  if (/MaxTurnsExceeded/.test(t)) return `来回 ${limits.maxTurns} 轮还没做完，停下了`;
  if (/AdvisorRequestCap|到了上限/.test(t)) return '调模型的次数到了上限，停下了';
  if (/模型还没配/.test(t)) return '参谋用的模型还没配好';
  if (/ModelInvocation|Model invocation/.test(t)) return '模型这会儿调不通';
  return '中途出了错';
}

const withBudget = <T>(limits: AdvisorLimits, fn: () => Promise<T>) => CancellationScope.withTimeout(limits.workMinutes * 60_000, fn);

/** 任务流程总时长的兜底（等批的时间也算在内）。到点 Temporal 直接终止，正常情况下用不到。 */
const taskTimeoutMs = (limits: AdvisorLimits) => Math.round((limits.approvalHours * 3 + 2) * 3_600_000);

async function startTask(taskId: string, workflowId: string, timeoutMs: number): Promise<void> {
  try {
    await startChild(advisorTask, {
      workflowId, args: [{ taskId }], parentClosePolicy: ParentClosePolicy.ABANDON, workflowExecutionTimeout: timeoutMs,
    });
  } catch (e) {
    if ((e as Error)?.name !== 'WorkflowExecutionAlreadyStartedError') throw e;
  }
}

// —— 对话 ——

export interface ChatInput { grantId: string; carry?: AdvisorInboxItem[] }

const BRIEF_PARAMS = obj({
  goal: { type: 'string', description: '要做什么，一句话' },
  basis: { type: 'string', description: '依据：老板的原话、计划里的哪一条、数据' },
  decided: { type: 'string', description: '已经定了、不要再改的事；没有写「没有」' },
  deliver: { type: 'string', description: '要交什么，比如一条脚本' },
  returnTo: { type: 'string', description: '交回给谁，默认诸葛' },
  orderId: ORDER_ID,
}, ['goal', 'basis', 'decided', 'deliver']);

export async function advisorChat(input: ChatInput): Promise<{ handled: number }> {
  const { grantId } = input;
  const inbox: AdvisorInboxItem[] = [...(input.carry ?? [])];
  setHandler(inboxSignal, (item) => { inbox.push(item); });
  const setup = await A.loadChatSetup({ grantId });
  const { limits, prompts } = setup;
  const workflowId = workflowInfo().workflowId;

  /** 对话里开一件事交给任务流程（诸葛派、或易谋自己接），对话不等它。 */
  const openTask = (by: 'jun' | 'bian') => async (args: Args, callId: string) => {
    const r = await A.dispatchTask({ grantId, workflowId, callId, by, args });
    if (!r.ok) return { ok: false, problems: [r.message] };
    await startTask(r.taskId, r.workflowId, taskTimeoutMs(limits));
    return {
      ok: true, taskId: r.taskId,
      note: by === 'jun' ? '已经交给易谋。他做完会自己把结果发给老板，你不用等，也不要转述'
        : '这件事已经开工。做完或者要老板批的时候系统会把结果发给老板；现在用一句话告诉老板你接下了，不要说已经做完',
    };
  };
  const take = actTool('take_task',
    '老板要你动手改计划里的内容（写脚本、换选题）时，自己接下这件事：建一件事交给后台去做，你不用等。交接单五样都要写；权限是先问老板时会自动递奏折',
    BRIEF_PARAMS, openTask('bian'));
  const bianChat = new Agent({
    name: 'bian', model: MODEL.bian, instructions: prompts.bian,
    handoffDescription: '易谋，短视频编导：选题、开头钩子、脚本和镜头',
    tools: [...readTools(grantId), take],
  });
  const assign = actTool('assign_to_bian',
    '把一件要动手的事派给易谋（写脚本、换选题等）。建一件事、另起一条流程，你不用等它；易谋做完会自己把结果发给老板。交接单五样都要写',
    BRIEF_PARAMS, openTask('jun'));
  const jun = new Agent({ name: 'jun', model: MODEL.jun, instructions: prompts.jun, tools: [readTools(grantId)[1], assign], handoffs: [bianChat] });

  async function handleBoss(seq: number): Promise<void> {
    if (!setup.enabled) {
      await A.postMessage({ grantId, dedupeKey: `reply:${seq}`, from: 'system', kind: 'error', text: '这份方案的新参谋团已经关了，回原来的对话里问。' });
      return;
    }
    const t = await A.chatTurn({ grantId, seq, history: limits.historyMessages });
    if (t.skip) return;
    // @ 了易谋：直接由易谋接，不经诸葛。@ 了还没接上的：诸葛接话，照实说他还没接上。
    const start = t.to === 'bian' ? bianChat : jun;
    const note = !t.to || t.to === 'jun' ? '' : t.connected ? `，点名问${t.toName}` : `，点名找${t.toName}（${t.toName}这一步还没接上，由你照实告诉老板，能答的你先答）`;
    try {
      const material = await L.attachmentMaterial({ grantId, seq, workflowId, advisor: start.name });
      const text = `${t.context}\n\n【老板刚发的${note}】\n${t.text}${material ? `\n\n${material}` : ''}`;
      const res = await withBudget(limits, () => runner().run(start, text, { maxTurns: limits.maxTurns }));
      const last = res.lastAgent?.name === 'bian' ? 'bian' : 'jun';
      if (start === jun && last === 'bian') {
        await A.postMessage({ grantId, dedupeKey: `handoff:${seq}`, from: 'jun', kind: 'handoff', to: 'bian', text: '诸葛请易谋来答' });
      }
      const out = String(res.finalOutput ?? '').trim();
      await A.postMessage({
        grantId, dedupeKey: `reply:${seq}`, from: last, kind: out ? 'text' : 'error', tidy: true,
        text: out || `${NAME[last]}这次没答上来，再发一次试试。`,
      });
      await A.chargeReply({ grantId, seq, totalTokens: res.state.usage.totalTokens });
    } catch (e) {
      log.warn('advisor chat reply failed', { grantId, seq, error: chainText(e) });
      await A.postMessage({ grantId, dedupeKey: `reply:${seq}`, from: start.name as 'jun' | 'bian', kind: 'error', text: `${NAME[start.name]}这次没答上来：${explain(e, limits)}。再发一次试试。` });
    } finally {
      await A.clearPresence({ workflowId });
    }
  }

  let handled = 0;
  for (;;) {
    if (!inbox.length) {
      const got = await condition(() => inbox.length > 0, limits.idleMinutes * 60_000);
      if (!got) break;
    }
    const item = inbox.shift()!;
    await handleBoss(item.seq);
    handled += 1;
    // 历史长了就换一条接着跑，把还没处理的带过去。
    if (handled >= 40) {
      await condition(allHandlersFinished);
      return continueAsNew<typeof advisorChat>({ grantId, carry: inbox });
    }
  }
  return { handled };
}

// —— 任务 ——

const briefText = (b: { goal: string; basis: string; decided: string; deliver: string; returnTo: string }) =>
  ['【交接单】', `要做什么：${b.goal}`, `依据：${b.basis}`, `已经定了的事：${b.decided}`, `要交什么：${b.deliver}`, `交回给谁：${b.returnTo}`].join('\n');

export async function advisorTask(input: { taskId: string }): Promise<{ status: string }> {
  const { taskId } = input;
  const decided = new Set<string>();
  setHandler(decideSignal, (s) => { decided.add(s.memorialId); });
  const setup = await A.loadTask({ taskId });
  if (setup.status === 'done' || setup.status === 'failed') return { status: setup.status };
  const { grantId, limits, prompts } = setup;
  const workflowId = workflowInfo().workflowId;
  await A.taskStarted({ taskId });

  const bian = new Agent({ name: 'bian', model: MODEL.bian, instructions: prompts.bian, tools: [...readTools(grantId), ...writeTools(grantId, taskId)] });
  const r = runner();
  let status = 'done';
  try {
    if (!setup.enabled) throw new Error('这份方案已经不在名单里');
    let result = await withBudget(limits, () => r.run(bian, briefText(setup.brief), { maxTurns: limits.maxTurns }));
    while (result.interruptions?.length) {
      for (const it of result.interruptions) {
        const callId = (it.rawItem as { callId?: string }).callId ?? '';
        let args: Args = {};
        try { args = JSON.parse(it.arguments ?? '{}') as Args; } catch { /* 交给活动报参数不合格 */ }
        const f = await A.fileMemorial({ grantId, taskId, workflowId, callId, tool: it.name as acts.WriteTool, args });
        if (!f.ok) {
          result.state.reject(it, { message: `没有递奏折：${f.problems.join('；')}。按提示改好再调用；改不了就照实交回。` });
          continue;
        }
        // 按小段等：收到批复信号就早醒，没收到（信号丢了）这一段到了也醒来读库。到没到期由活动按奏折的到期时间判断。
        let o = { status: 'pending', reason: null as string | null, waitMs: f.waitMs };
        while (o.status === 'pending') {
          await condition(() => decided.has(f.memorialId), o.waitMs);
          decided.delete(f.memorialId);
          o = await A.memorialOutcome({ memorialId: f.memorialId });
        }
        if (o.status === 'approved') result.state.approve(it);
        else if (o.status === 'rejected') result.state.reject(it, { message: `老板没有批准。${o.reason ? `原因：${o.reason}。` : ''}这条没有执行，不要再次提交，交回时照实说。` });
        else result.state.reject(it, { message: '老板在有效期内没有批，奏折过期了，这条没有执行。不要再次提交，交回时照实说。' });
      }
      const state = result.state;
      result = await withBudget(limits, () => r.run(bian, state, { maxTurns: limits.maxTurns }));
    }
    const u = result.state.usage;
    await A.finishTask({ taskId, grantId, workflowId, ok: true, text: String(result.finalOutput ?? ''), usage: { requests: u.requests, inputTokens: u.inputTokens, outputTokens: u.outputTokens } });
  } catch (e) {
    status = 'failed';
    log.warn('advisor task failed', { taskId, error: chainText(e) });
    await A.finishTask({ taskId, grantId, workflowId, ok: false, text: `这件事没做成：${explain(e, limits)}。`, usage: null });
  }
  return { status };
}

// —— 到点开工 ——

export async function advisorDailyStart(): Promise<{ started: number }> {
  const { tasks, timeoutMs } = await A.createScheduledTasks();
  for (const t of tasks) await startTask(t.taskId, t.workflowId, timeoutMs);
  return { started: tasks.length };
}
