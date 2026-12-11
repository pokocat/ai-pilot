// 参谋运行时（advisor/ 包）和军师接口进程共用的名字与默认值。
// 这个文件不许 import 任何东西：advisor 的流程代码（Temporal 打包进沙箱）也引用它。

/** 功能开关：行缺失 = 关。payload.grants 是名单（开通 id），只有名单里的开通走新运行时。 */
export const ADVISOR_FLAG = 'advisor-runtime';
export const ADVISOR_TASK_QUEUE_DEFAULT = 'advisor';

export const ADVISOR_WORKFLOWS = { chat: 'advisorChat', task: 'advisorTask', daily: 'advisorDailyStart' } as const;
export const ADVISOR_SIGNALS = { inbox: 'inbox', decide: 'decide' } as const;
export const ADVISOR_SCHEDULE_ID = 'advisor-daily-start';

export const chatWorkflowId = (grantId: string) => `advisor-chat-${grantId}`;
export const taskWorkflowId = (taskId: string) => `advisor-task-${taskId}`;

/** 对话收件箱里的一条：老板的消息（按序号）或一件事做完的通知。 */
export type AdvisorInboxItem = { kind: 'boss'; seq: number } | { kind: 'task_done'; taskId: string };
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
  /** 一件事干活的总时长上限（分钟，不含等批的时间）。 */
  workMinutes: 20,
  /** 对话没有新消息多久结束这一轮（分钟）。 */
  idleMinutes: 10,
  /** 到点开工往后看几天（明天起）。 */
  lookaheadDays: 2,
  /** 对话带进去的历史条数。 */
  historyMessages: 20,
} as const;
export type AdvisorLimits = { -readonly [K in keyof typeof ADVISOR_DEFAULTS]: number };
