// 参谋运行时（advisor/ 包）和军师接口进程共用的名字与默认值。
// 这个文件不许 import 任何东西：advisor 的流程代码（Temporal 打包进沙箱）也引用它。

/** 功能开关：行缺失 = 关。payload.grants 是名单（开通 id），只有名单里的开通走新运行时。 */
export const ADVISOR_FLAG = 'advisor-runtime';
export const ADVISOR_TASK_QUEUE_DEFAULT = 'advisor';

export const ADVISOR_WORKFLOWS = { chat: 'advisorChat', task: 'advisorTask', daily: 'advisorDailyStart' } as const;
export const ADVISOR_SIGNALS = { inbox: 'inbox', decide: 'decide' } as const;
export const ADVISOR_SCHEDULE_ID = 'advisor-daily-start';

/** 每段对话一条流程，互不排队；「日常安排」沿用原来的编号。 */
export const chatWorkflowId = (grantId: string, conversationId?: string | null) => `advisor-chat-${grantId}${conversationId ? `-${conversationId}` : ''}`;
export const taskWorkflowId = (taskId: string) => `advisor-task-${taskId}`;

/** 对话收件箱里的一条：老板的消息（按序号）。一件事做完不再通知诸葛：参谋自己在消息流里交结果，诸葛下次从消息流里读到。 */
export type AdvisorInboxItem = { kind: 'boss'; seq: number };

/** 五位核心参谋（第二步起都接上了）。老板 @ 谁就把 key 放在 to 里。 */
export const ADVISOR_CORE_KEYS = ['jun', 'bian', 'ip', 'grow', 'copy'] as const;
export type AdvisorKey = (typeof ADVISOR_CORE_KEYS)[number];
export const ADVISOR_NAMES: Record<AdvisorKey, string> = { jun: '诸葛', bian: '易谋', ip: '鸣璋', grow: '青衍', copy: '墨言' };
/** 「谁在干什么」一次写下后的有效期：模型活动超时 240 秒再留点余量；每次调模型前续一次。 */
export const ADVISOR_PRESENCE_TTL_MS = 5 * 60_000;
/** 老板消息的长文字附件：每条最多 3 份、每份最多 30000 字（存原文）；给参谋看每份前 8000 字、合计 16000 字，超了在材料里写明截断。 */
export const ADVISOR_TEXT_ATTACHMENTS_MAX = 3;
export const ADVISOR_TEXT_ATTACHMENT_MAX = 30_000;
export const ADVISOR_TEXT_READ_EACH = 8_000;
export const ADVISOR_TEXT_READ_TOTAL = 16_000;
export interface AdvisorDecideSignal { memorialId: string }

/** 防失控与成本的默认值；运营可以在开关 payload 里改（advisorLimitsOf）。 */
export const ADVISOR_DEFAULTS = {
  /** 一次运行最多几轮模型调用（设计稿 §11：12）。 */
  maxTurns: 12,
  /** 一件事最多发给模型几次请求（含批准后继续）。 */
  maxRequestsPerTask: 30,
  /** 一次对话回复最多发给模型几次请求。 */
  maxRequestsPerReply: 12,
  /** 每份开通每天最多建几件事（到点开工 + 对话派活）。 */
  dailyTasks: 10,
  /** 奏折多久没批算过期（小时）。 */
  approvalHours: 24,
  /** 等批时每隔几分钟醒一次读库里的批复（批复的信号丢了也不会拖到过期；到期仍以奏折的到期时间为准）。 */
  approvalPollMinutes: 10,
  /** 一件事干活的总时长上限（分钟，不含等批的时间）。 */
  workMinutes: 20,
  /** 对话没有新消息多久结束这一轮（分钟）。 */
  idleMinutes: 10,
  /** 到点开工往后看几天（明天起）。 */
  lookaheadDays: 2,
  /** 对话带进去的历史条数。 */
  historyMessages: 20,
  /** 每份开通同时在干活的事最多几件，超了排队（等批的不算）。 */
  taskConcurrency: 3,
  /** 一件事里最多请别的参谋看几次（转手）。 */
  maxConsults: 3,
  /** 排队的事隔多久再看一次有没有空位（秒）。 */
  queuePollSeconds: 30,
} as const;
export type AdvisorLimits = { -readonly [K in keyof typeof ADVISOR_DEFAULTS]: number };
/** 任务流程总时长的兜底（等批的时间也算在内）。到点 Temporal 直接终止，正常情况下用不到。 */
export const advisorTaskTimeoutMs = (limits: AdvisorLimits) => Math.round((limits.approvalHours * 3 + 2) * 3_600_000);
