// 参谋运行时的三条流程（docs/agents/08-backend.md §8.5）。这个文件跑在 Temporal 的确定性沙箱里：
// 不读文件、不碰数据库、不取真实时间、不 import server 的业务代码（只引用 server/src/data/advisorRuntime 这份无依赖的常量）。
// 这些事都在活动里做（activities.ts），提示词在流程开始时由活动读好传进来。
//
// - 对话 advisorChat：每段对话一条（编号 advisor-chat-<开通>[-<对话>]，signalWithStart），几段对话互不排队。老板的消息进收件箱，一条一条处理，
//   处理完一段时间没有新的就结束，下次来消息再起。诸葛接话，问到哪位参谋那一摊的事就移交给他（老板 @ 谁就直接由谁接）；
//   要动手的事建一件、另起一条任务流程，对话不等它（诸葛派给谁，或参谋自己接下）。
// - 任务 advisorTask：一件事一条（advisor-task-<事>）。先占一个位置（每份开通同时干活的事有上限，满了排队），
//   接活的参谋照交接单干活，可以请别的参谋看一眼（每件事有次数上限），需要老板批的工具递奏折、停下等批（按小段醒来读库，
//   信号只是让它早点醒；等多久都行，重启不丢），干完自己把结果发到消息流。诸葛不再被通知：下次说话时从消息流里读到。
// - 到点开工 advisorDailyStart：Temporal Schedule 每天起一次，给名单里的开通接下来几天还没脚本的内容各建一件事。
import { Agent, type FunctionTool } from '@openai/agents-core';
import { TemporalOpenAIRunner } from '@temporalio/openai-agents/workflow';
import {
  CancellationScope, ParentClosePolicy, allHandlersFinished, condition, continueAsNew, defineSignal, isCancellation, log, proxyActivities,
  setHandler, sleep, startChild, workflowInfo,
} from '@temporalio/workflow';
import type * as acts from './activities';
import {
  ADVISOR_CORE_KEYS, ADVISOR_NAMES as NAME, ADVISOR_SIGNALS, advisorTaskTimeoutMs, type AdvisorDecideSignal, type AdvisorInboxItem, type AdvisorKey,
  type AdvisorLimits,
} from '../../server/src/data/advisorRuntime';

export const inboxSignal = defineSignal<[AdvisorInboxItem]>(ADVISOR_SIGNALS.inbox);
export const decideSignal = defineSignal<[AdvisorDecideSignal]>(ADVISOR_SIGNALS.decide);

const A = proxyActivities<typeof acts>({ startToCloseTimeout: '60s', retry: { maximumAttempts: 5, initialInterval: '1s' } });
/** 看附件要调看图模型，最多 9 张分几批，给长一点。 */
const L = proxyActivities<typeof acts>({ startToCloseTimeout: '300s', retry: { maximumAttempts: 3, initialInterval: '5s' } });

// 定时起的流程拿不到客户端插件带的模型参数：超时和重试在这里给默认值。
const runner = () => new TemporalOpenAIRunner({ defaultModelParams: { startToCloseTimeout: '240s', retry: { maximumAttempts: 3 } } });

// 每个参谋的 model 写自己的 key：模型活动据此记「谁在干什么」和用量（advisor/src/model.ts）。真正用哪个模型看运营后台的路由。
const isKey = (k: unknown): k is AdvisorKey => typeof k === 'string' && (ADVISOR_CORE_KEYS as readonly string[]).includes(k);
/** 移交时诸葛看到的「这位管什么」。 */
const DESC: Record<AdvisorKey, string> = {
  jun: '诸葛，总参谋：方案进度、每周复盘、按复盘调整计划、派活',
  bian: '易谋，短视频编导：选题、开头钩子、脚本和镜头',
  ip: '鸣璋，人设与口吻：人设、口头禅、出镜方式、内容说话像不像老板',
  grow: '青衍，增长：定价 / 团购、复购和老带新、活动节奏',
  copy: '墨言，文案：标题和封面文案、评论回复、活动和朋友圈文案',
};
/** 接活时这位能动手做的事（take_task 的说明里用）。 */
const DO: Record<AdvisorKey, string> = {
  jun: '出某一周的复盘、按复盘调整下一周的计划',
  bian: '写脚本、换选题',
  ip: '检查一条内容的口吻、改企业资料里的人设 / 口头禅 / 出镜方式',
  grow: '出活动建议、按活动把某一条换个方向',
  copy: '写评论回复、写标题 / 朋友圈 / 活动文案',
};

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
  needsApproval: (args: Args) => Promise<boolean> = async () => false): FunctionTool {
  return {
    type: 'function', name, description, parameters, strict: false,
    invoke: async (_ctx: unknown, input: string, details?: { toolCall?: { callId?: string } }) => {
      let args: Args;
      try { args = input ? JSON.parse(input) as Args : {}; } catch { return JSON.stringify({ ok: false, problems: ['参数不是合法的 JSON'] }); }
      const out = await call(args ?? {}, details?.toolCall?.callId ?? '');
      return typeof out === 'string' ? out : JSON.stringify(out);
    },
    needsApproval: async (_ctx: unknown, args: unknown) => needsApproval(parseArgs(args)),
    isEnabled: async () => true,
  } as unknown as FunctionTool;
}

type ReadTool = 'read_profile' | 'search_files' | 'read_plan' | 'read_item' | 'read_progress' | 'read_week' | 'read_biz' | 'read_todo';
/** 各位参谋能读什么：按 OPS_ADVISORS 里各自的看管范围（server/src/data/opsAdvisors.ts）。 */
const READS: Record<AdvisorKey, ReadTool[]> = {
  jun: ['read_profile', 'search_files', 'read_plan', 'read_progress', 'read_week', 'read_todo'],
  bian: ['read_profile', 'search_files', 'read_plan', 'read_item'],
  ip: ['read_profile', 'search_files', 'read_plan', 'read_item'],
  grow: ['read_profile', 'search_files', 'read_plan', 'read_progress', 'read_biz'],
  copy: ['read_profile', 'search_files', 'read_plan', 'read_item', 'read_biz'],
};
const WEEK = { type: 'integer', description: '第几周（从 1 起）' };

function readTool(grantId: string, name: ReadTool): FunctionTool {
  switch (name) {
    case 'read_profile': return actTool(name, '读企业资料：店是做什么的、老板的说话方式和人设、所在阶段、还缺什么资料', NONE, () => A.readProfile({ grantId }));
    case 'search_files': return actTool(name, '在老板确认过的资料文件里查原文（价目表、介绍、常见问题等），read_profile 里没写到的细节用它查。query 写两三个关键词，例如「冷冻 保存」',
      obj({ query: { type: 'string', description: '关键词，空格隔开' } }, ['query']), (a) => A.searchFiles({ grantId, query: String(a.query ?? '') }));
    case 'read_plan': return actTool(name, '读本周和下周的计划：每条内容的 orderId、日期、类型、素材方式、选题、状态、还能不能改', NONE, () => A.readPlan({ grantId }));
    case 'read_item': return actTool(name, '读单条内容：选题、原因、要点、话题、脚本镜头', obj({ orderId: ORDER_ID }, ['orderId']), (a) => A.readItem({ grantId, orderId: String(a.orderId ?? '') }));
    case 'read_progress': return actTool(name, '读方案进度：现在第几天、第几周、哪个阶段，每个阶段的日期、广告占比上限、内容配比、做了多少', NONE, () => A.readProgress({ grantId }));
    case 'read_week': return actTool(name, '读某一周回填的数据和复盘：汇总、各项指标达没达标、判断、调整建议（含 id）、缺哪几条回填', obj({ week: WEEK }, ['week']), (a) => A.readWeek({ grantId, week: Number(a.week) }));
    case 'read_biz': return actTool(name, '读经营数据：客单价、复购、线索这些老板填的或导入的数字（pending 是还没确认的）', NONE, () => A.readBiz({ grantId }));
    case 'read_todo': return actTool(name, '读老板这边的待办：开工前的准备（说明生意、定人设、上传企业素材）、等老板批的奏折、等老板确认的资料、接下来 7 天要老板拍的、还差回填的', NONE, () => A.readTodo({ grantId }));
  }
}
function readTools(grantId: string, who: AdvisorKey): FunctionTool[] {
  return READS[who].map((n) => readTool(grantId, n));
}

/**
 * 所有给老板看的话（对话回复、干活时的说明、收尾）都加这一段：参谋之间的交接不写进去。
 * 2026-12-11 联调：墨言收尾写「给诸葛的结论：……」「诸葛那边可以收了」，驳回、批准两条路都出现过。
 */
const BOSS_TALK = '\n\n【说给老板听】你写出来的每句话都直接发给老板看：只说做了什么、结果怎样、老板接下来要做什么（没有就不说）。'
  + '不写参谋之间的交接话，比如「给诸葛的结论」「诸葛那边可以收了」「卡片已送到诸葛那里」，参谋们看得到同一条消息。'
  + '这些话是对老板本人说的：称呼用「你」，不说「老板」（不写「老板复制就能回」「老板本人确认」，写「你复制就能回」「你确认过的」）。';
const ASK_NOTE = '权限是先问老板时系统会自动递奏折，你直接调用，不要自己先问。返回 ok=false 时按 problems 改了再调';
const STRS = (description: string) => ({ type: 'array', items: { type: 'string' }, description });
/** 每个写工具的说明和参数。属于哪位参谋、对应哪项权限、调哪个规则函数，见 activities.ts 的 TOOL_RULES。 */
const WRITE_SPECS: Record<acts.WriteTool, { description: string; parameters: object }> = {
  write_script: { description: `给一条还没有选题的内容写选题和脚本，写好就写进计划（系统登记给声量AI，发布前一晚由 Agent 制作）。${ASK_NOTE}`, parameters: obj(SCRIPT_PROPS, ['orderId', 'title', 'why', 'points', 'shots']) },
  swap_topic: {
    description: `把一条已经排好、还没开始制作的内容换成新的选题和脚本，写好就写进计划（发布前一晚由 Agent 制作）。${ASK_NOTE}`,
    parameters: obj({ ...SCRIPT_PROPS, reason: { type: 'string', description: '为什么换，40 字以内' } }, ['orderId', 'title', 'why', 'points', 'shots', 'reason']),
  },
  make_week_review: {
    description: '出某一周的复盘：按回填的数据和达标线出判断和下一周的调整建议，交一张复盘卡。已经出过的直接用出过的。周六以后才能复盘',
    parameters: obj({ week: WEEK }, ['week']),
  },
  apply_adjustments: {
    description: `按某一周复盘里的调整建议改下一周的选题（不传 adjustmentIds 就采纳还没采纳的全部，最多 3 条）。先 make_week_review。${ASK_NOTE}`,
    parameters: obj({ week: WEEK, adjustmentIds: STRS('要采纳的调整建议 id（read_week 里的），不传就全采纳') }, ['week']),
  },
  check_tone: {
    description: '检查一条内容（或老板给的一段话）说话像不像老板、对不对得上人设，交一张口吻检查卡（不改计划）',
    parameters: obj({
      orderId: { type: 'string', description: '查计划里哪一条（read_plan 的 orderId）；查的是老板给的一段话就不填' },
      verdict: { type: 'string', enum: ['ok', 'adjust'], description: 'ok = 对得上；adjust = 要调' },
      notes: STRS('哪里对、哪里不对，1 到 5 条，每条 80 字以内'),
      lines: STRS('建议改成的说法，最多 3 条，每条 80 字以内'),
    }, ['verdict', 'notes']),
  },
  adjust_persona: {
    description: `改企业资料里老板的人设、口头禅、出镜方式。老板一次交代了几项就在 items 里一起写，一次调用、一本奏折，不要一项调一次。只在老板要你改资料、或资料本身写错时用；老板只让你看口吻就用 check_tone，不顺手改资料。直接做时记成待确认，老板在企业资料里确认；老板批过的记成已确认。${ASK_NOTE}`,
    parameters: obj({
      items: {
        type: 'array', description: '要改的几项，每项写一次',
        items: obj({
          key: { type: 'string', enum: ['persona', 'catchphrase', 'on_camera_style'], description: 'persona 人设；catchphrase 口头禅；on_camera_style 出镜方式' },
          value: { type: 'string', description: '新的说法，200 字以内' },
        }, ['key', 'value']),
      },
      why: { type: 'string', description: '为什么这么改，120 字以内' },
    }, ['items', 'why']),
  },
  suggest_campaign: {
    description: '提一个活动建议（团购、复购、老带新、节日活动这类），交一张活动建议卡（不改计划；要按活动改哪一条内容，用 campaign_retopic）',
    parameters: obj({
      title: { type: 'string', description: '活动叫什么，30 字以内' },
      body: { type: 'string', description: '为什么做、怎么做、预计效果，300 字以内' },
      steps: STRS('具体步骤 1 到 6 步，每步 80 字以内'),
    }, ['title', 'body', 'steps']),
  },
  campaign_retopic: {
    description: `按活动把计划里一条还没开始制作的内容换个方向（系统按方向重出选题，写进计划，发布前一晚由 Agent 制作）。${ASK_NOTE}`,
    parameters: obj({ orderId: ORDER_ID, direction: { type: 'string', description: '换成什么方向，120 字以内' } }, ['orderId', 'direction']),
  },
  write_replies: {
    description: `给老板贴来的评论写回复，交一张回复卡（老板复制去回）。回复里说到价格、优惠、团购的，aboutPrice 填 true（要不要先问老板看权限）。${ASK_NOTE}`,
    parameters: obj({
      replies: { type: 'array', description: '1 到 10 条', items: obj({ comment: { type: 'string', description: '原评论' }, reply: { type: 'string', description: '回复，200 字以内' } }, ['comment', 'reply']) },
      aboutPrice: { type: 'boolean', description: '回复里有没有说到价格、优惠、团购' },
    }, ['replies']),
  },
  write_copy: {
    description: '写标题、封面文案、朋友圈文案、活动文案，交一张文案卡（1 到 3 版，老板复制去用）',
    parameters: obj({
      title: { type: 'string', description: '写的是什么，比如「周六团购朋友圈」，30 字以内' },
      versions: STRS('1 到 3 版，每版 300 字以内'),
      note: { type: 'string', description: '怎么用，120 字以内，可以不填' },
    }, ['title', 'versions']),
  },
};
const WRITES: Record<AdvisorKey, acts.WriteTool[]> = {
  jun: ['make_week_review', 'apply_adjustments'],
  bian: ['write_script', 'swap_topic'],
  ip: ['check_tone', 'adjust_persona'],
  grow: ['suggest_campaign', 'campaign_retopic'],
  copy: ['write_replies', 'write_copy'],
};
/** 只出卡的工具（帮别人看一眼时能用的）：和 activities.ts 的 TOOL_RULES.cardOnly 一致。 */

const parseArgs = (v: unknown): Args => {
  if (v && typeof v === 'object') return v as Args;
  try { return typeof v === 'string' && v ? JSON.parse(v) as Args : {}; } catch { return {}; }
};

/** 一件事里「老板驳回并写了改法」的状态：重做过没有、按哪句改的（写工具判断要不要再问老板、递奏折时用）。 */
interface Redo { done: boolean; reason: string | null }

function writeTools(grantId: string, taskId: string, who: AdvisorKey, redo: Redo): FunctionTool[] {
  const workflowId = workflowInfo().workflowId;
  const run = (tool: acts.WriteTool) => (args: Args, callId: string) => A.runWriteTool({ grantId, taskId, workflowId, callId, tool, args, revisedFor: redo.reason });
  // 需不需要先问老板，看这份开通现在的权限（每次调用前现读；墨言的回复按有没有说到价格分两项权限，重做那一遍只看具体的数和优惠承诺）。
  const ask = (tool: acts.WriteTool) => async (args: Args) => (await A.permNow({ grantId, tool, args, revised: !!redo.reason })) === 'confirm';
  return WRITES[who].map((t) => actTool(t, WRITE_SPECS[t].description, WRITE_SPECS[t].parameters, run(t), ask(t)));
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

const taskTimeoutMs = advisorTaskTimeoutMs;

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

const BRIEF_PARAMS: { properties: Record<string, unknown>; required: string[] } = obj({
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
  /** 正在处理老板第几条（一条一条处理）：派出去的事记下它，开工时带上那条的附件。 */
  let currentSeq: number | null = null;

  /** 对话里开一件事交给任务流程（诸葛派给谁、或参谋自己接），对话不等它。 */
  const openTask = async (by: AdvisorKey, to: AdvisorKey, args: Args, callId: string) => {
    const r = await A.dispatchTask({ grantId, workflowId, callId, by, to, args, sourceSeq: currentSeq });
    if (!r.ok) return { ok: false, problems: [r.message] };
    await startTask(r.taskId, r.workflowId, taskTimeoutMs(limits));
    return {
      ok: true, taskId: r.taskId,
      note: by !== to ? `已经交给${NAME[to]}。他做完会自己把结果发给老板，你不用等，也不要转述`
        : '这件事已经开工。做完或者要老板批的时候系统会把结果发给老板；现在用一句话告诉老板你接下了，不要说已经做完',
    };
  };
  const remember = actTool('remember',
    '把老板亲口说的、关于他店里或他自己的一件事记进资料（比如停车、营业时间、规矩、不能说的话、他的习惯）。老板说「记一下」、告诉你资料里没有的情况，或者纠正资料时用。只记他说的，不加你的判断；记完按返回的 result 告诉他，返回 ok=false 就照实说没记上',
    obj({
      text: { type: 'string', description: '要记的内容，一句话，单独看也能懂，例如「门口有 6 个免费车位，周末比较紧张」' },
      name: { type: 'string', description: '说的正好是资料里的某一项时，填那一项的名称，和 read_profile 里的一样，例如「营业时间」「不能说的话」；对不上就不填。填了这一项，text 就只写这一项现在完整的内容，例如「每天 7:00 到 20:00」，不写「改成」「现在是」' },
      habit: { type: 'boolean', description: '说的是他希望怎么沟通、怎么提醒他时填 true' },
    }, ['text']),
    (a) => A.remember({ grantId, text: String(a.text ?? ''), name: typeof a.name === 'string' ? a.name : undefined, habit: a.habit === true }));
  const take = (who: AdvisorKey) => actTool('take_task',
    `老板要你动手（${DO[who]}）时，自己接下这件事：建一件事交给后台去做，你不用等。交接单五样都要写；权限是先问老板时会自动递奏折`,
    BRIEF_PARAMS, (a, callId) => openTask(who, who, a, callId));
  const helpers = (['bian', 'ip', 'grow', 'copy'] as const).map((k) => new Agent({
    name: k, model: k, instructions: `${prompts[k]}${BOSS_TALK}`, handoffDescription: DESC[k], tools: [...readTools(grantId, k), remember, take(k)],
  }));
  const assign = actTool('assign_task',
    '把一件要动手的事派给一位参谋（to 填谁，派给自己就填 jun）。建一件事、另起一条流程，你不用等；做完他会自己把结果发给老板。交接单五样都要写',
    obj({ to: { type: 'string', enum: [...ADVISOR_CORE_KEYS], description: `派给谁：${ADVISOR_CORE_KEYS.map((k) => `${k} ${NAME[k]}（${DO[k]}）`).join('；')}` }, ...BRIEF_PARAMS.properties }, ['to', ...BRIEF_PARAMS.required]),
    (a, callId) => isKey(a.to) ? openTask('jun', a.to, a, callId) : Promise.resolve({ ok: false, problems: ['to 要是 jun / bian / ip / grow / copy 之一'] }));
  const jun = new Agent({
    name: 'jun', model: 'jun', instructions: `${prompts.jun}${BOSS_TALK}`,
    tools: [...readTools(grantId, 'jun'), remember, assign], handoffs: helpers,
  });
  const byKey = new Map<string, Agent>([['jun', jun], ...helpers.map((h) => [h.name, h] as [string, Agent])]);

  async function handleBoss(seq: number): Promise<void> {
    currentSeq = seq;
    if (!setup.enabled) {
      await A.postMessage({ grantId, dedupeKey: `reply:${seq}`, from: 'system', kind: 'error', text: '这份方案的新参谋团已经关了，回原来的对话里问。' });
      return;
    }
    const t = await A.chatTurn({ grantId, seq, history: limits.historyMessages });
    if (t.skip) return;
    // 升级前开始的流程没有这一项，都在「日常安排」
    const conversationId = t.conversationId ?? null;
    // @ 了谁就直接由谁接，不经诸葛；没 @ 由诸葛接话，问到谁那一摊就移交给谁。
    const start = (t.to && byKey.get(t.to)) || jun;
    const note = !t.to || t.to === 'jun' ? '' : `，点名问${t.toName}`;
    try {
      const material = await L.attachmentMaterial({ grantId, seq, workflowId, advisor: start.name });
      const text = `${t.context}\n\n【老板刚发的${note}】\n${t.text}${material ? `\n\n${material}` : ''}`;
      const res = await withBudget(limits, () => runner().run(start, text, { maxTurns: limits.maxTurns }));
      const last: AdvisorKey = isKey(res.lastAgent?.name) ? res.lastAgent!.name as AdvisorKey : start.name as AdvisorKey;
      if (last !== start.name) {
        await A.postMessage({ grantId, conversationId, dedupeKey: `handoff:${seq}`, from: start.name as AdvisorKey, kind: 'handoff', to: last, text: `${NAME[start.name as AdvisorKey]}请${NAME[last]}来答` });
      }
      const out = String(res.finalOutput ?? '').trim();
      await A.postMessage({
        grantId, conversationId, dedupeKey: `reply:${seq}`, from: last, kind: out ? 'text' : 'error', tidy: true,
        text: out || `${NAME[last]}这次没答上来，再发一次试试。`,
      });
      await A.chargeReply({ grantId, seq, totalTokens: res.state.usage.totalTokens });
    } catch (e) {
      log.warn('advisor chat reply failed', { grantId, seq, error: chainText(e) });
      await A.postMessage({ grantId, conversationId, dedupeKey: `reply:${seq}`, from: start.name as AdvisorKey, kind: 'error', text: `${NAME[start.name as AdvisorKey]}这次没答上来：${explain(e, limits)}。再发一次试试。` });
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
  const who = setup.advisor;
  const workflowId = workflowInfo().workflowId;
  // 先占位置：同一份开通同时干活的事有上限，满了排队（任务板上是「排队」），隔一会儿再看。
  while (!(await A.claimSlot({ taskId }))) await sleep(limits.queuePollSeconds * 1000);

  // 请别的参谋看一眼：在这件事里跑一遍那位参谋（只给读工具，只回文字意见，不出卡、不递奏折），记一条「谁请谁看」和他的回话。每件事有次数上限。
  // 2026-12-11 真实模型：给了出卡工具，鸣璋帮忙看时自己出了一张「口吻检查：这条」，一件事冒出两张卡，老板分不清哪张是交付。
  let consults = 0;
  const extra = { requests: 0, inputTokens: 0, outputTokens: 0 };
  const others = ADVISOR_CORE_KEYS.filter((k) => k !== who);
  const ask = actTool('ask_colleague',
    `拿不准的地方请别的参谋看一眼（${others.map((k) => `${k} ${NAME[k]}：${DESC[k].split('：')[1]}`).join('；')}）。一件事最多请 ${limits.maxConsults} 次；他只给意见，定还是你定`,
    obj({ advisor: { type: 'string', enum: others }, question: { type: 'string', description: '请他看什么，把要看的内容写进来，300 字以内' } }, ['advisor', 'question']),
    async (a, callId) => {
      const to = a.advisor;
      const q = typeof a.question === 'string' ? a.question.trim().slice(0, 600) : '';
      if (!isKey(to) || to === who || !q) return { ok: false, problems: [`advisor 要是 ${others.join(' / ')} 之一，question 要写`] };
      if (consults >= limits.maxConsults) return { ok: false, problems: [`这件事已经请别人看了 ${consults} 次，到了上限，自己定`] };
      consults += 1;
      await A.postMessage({ grantId, dedupeKey: `consult:${taskId}:${callId}`, from: who, kind: 'dispatch', taskId, to, text: `${NAME[who]}请${NAME[to]}看一眼：${q.slice(0, 80)}` });
      const helper = new Agent({
        name: to, model: to, tools: readTools(grantId, to),
        instructions: `${prompts[to]}\n\n【这一次】${NAME[who]}在做一件事，请你帮忙看一眼。只回答他问的，给明确的意见，150 字以内；这里只给文字意见，不出卡、不改计划。`,
      });
      const res = await r.run(helper, `${briefText(setup.brief)}\n\n【${NAME[who]}请你看】\n${q}`, { maxTurns: limits.maxTurns });
      const u = res.state.usage;
      extra.requests += u.requests; extra.inputTokens += u.inputTokens; extra.outputTokens += u.outputTokens;
      const out = String(res.finalOutput ?? '').trim();
      await A.postMessage({ grantId, dedupeKey: `consultreply:${taskId}:${callId}`, from: to, kind: 'text', taskId, tidy: true, text: out || `${NAME[to]}没看出什么。` });
      return { ok: true, advisor: to, answer: out || '没看出什么' };
    });

  // 老板没批并写了原因：按原因重做一次（一件事最多一次，防止来回）；重做后再递的奏折带上老板的原因。
  const redo: Redo = { done: false, reason: null };
  // 一件事只交一次：2026-12-11 真实模型里墨言一件事交了三张卡（两版回复 + 一张场景说明）、青衍批过的换方向又原样递了一本。
  const agent = new Agent({
    name: who, model: who, tools: [...readTools(grantId, who), ...writeTools(grantId, taskId, who, redo), ask],
    instructions: `${prompts[who]}\n\n【做事】这件事的交付物只交一次：一张卡或一本奏折，交了就收尾说明，不要同一件事交几版、也不要把批过的再递一遍；老板要改会再说。`
      + `例外只有一个：老板没批、并写了原因（就是改法），系统会告诉你照着改一次再交。${BOSS_TALK}`,
  });
  const r = runner();
  let status = 'done';
  try {
    if (!setup.enabled) throw new Error('这份方案已经不在名单里');
    // 对话里开的事：老板那条消息带的附件（存下的看图结果、文字附件，截断规则同对话）拼在交接单后面，不重新看图。
    // 交接单只有五行，老板发截图说「照这个写一条」时，参谋要看到图和长文字才写得对。
    const material = setup.sourceSeq ? await L.attachmentMaterial({ grantId, seq: setup.sourceSeq, workflowId, advisor: who }) : null;
    const input = `${briefText(setup.brief)}${material ? `\n\n【老板那条消息带的附件】\n${material}` : ''}`;
    let result = await withBudget(limits, () => r.run(agent, input, { maxTurns: limits.maxTurns }));
    while (result.interruptions?.length) {
      for (const it of result.interruptions) {
        const callId = (it.rawItem as { callId?: string }).callId ?? '';
        let args: Args = {};
        try { args = JSON.parse(it.arguments ?? '{}') as Args; } catch { /* 交给活动报参数不合格 */ }
        const f = await A.fileMemorial({ grantId, taskId, workflowId, callId, tool: it.name as acts.WriteTool, args, revisedFor: redo.reason });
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
        else if (o.status === 'rejected') {
          const reason: string = (o.reason ?? '').trim();
          if (reason && !redo.done) {
            redo.done = true;
            redo.reason = reason;
            result.state.reject(it, {
              message: `老板没有批准，原因：${reason}。这就是老板给的改法，照着改一次再交：改完不再涉及要批的那件事（比如不再报价），就直接调用写工具出卡；`
                + '还涉及，就照样调用（系统会再递一本，奏折上写明是按老板意见改的）。只能改这一次。看不出该怎么改，就不交了，收尾时跟老板说清楚卡在哪。',
            });
          } else {
            result.state.reject(it, { message: `老板没有批准。${reason ? `原因：${reason}。` : ''}${redo.done ? '这是按老板意见改过一次之后的，' : ''}这条没有执行，不要再次提交，收尾时照实说。` });
          }
        }
        else result.state.reject(it, { message: '老板在有效期内没有批，奏折过期了，这条没有执行。不要再次提交，交回时照实说。' });
      }
      const state = result.state;
      result = await withBudget(limits, () => r.run(agent, state, { maxTurns: limits.maxTurns }));
    }
    const u = result.state.usage;
    await A.finishTask({
      taskId, grantId, workflowId, ok: true, text: String(result.finalOutput ?? ''),
      usage: { requests: u.requests + extra.requests, inputTokens: u.inputTokens + extra.inputTokens, outputTokens: u.outputTokens + extra.outputTokens },
    });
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
