// 参谋运行时 worker 的组装：一个插件（模型走军师的路由）、活动、流程，外加每天的「到点开工」定时。
// main.ts 用它起正式进程；测试用它在本地 Temporal 开发服务上起 worker。
import { fileURLToPath } from 'node:url';
import { setTracingDisabled } from '@openai/agents-core';
import { ScheduleAlreadyRunning, ScheduleOverlapPolicy, type Client } from '@temporalio/client';
import { OpenAIAgentsPlugin } from '@temporalio/openai-agents';
import { Worker, type NativeConnection } from '@temporalio/worker';
import * as activities from './activities.js';
import { JunshiAdvisorModelProvider } from './model.js';
import { ADVISOR_SCHEDULE_ID, ADVISOR_WORKFLOWS } from './bridge.js';

export const WORKFLOWS_PATH = fileURLToPath(new URL('./workflows.ts', import.meta.url));

/** 运行记录不上报 OpenAI；模型参数是客户端起的流程用的默认值（定时起的流程在流程里另设）。 */
export function advisorPlugin(): OpenAIAgentsPlugin {
  setTracingDisabled(true);
  return new OpenAIAgentsPlugin({
    modelProvider: new JunshiAdvisorModelProvider(),
    modelParams: { startToCloseTimeout: '240s', retry: { maximumAttempts: 3 } },
  });
}

export interface WorkerOptions { connection: NativeConnection; client: Client; taskQueue: string; namespace?: string; plugin?: OpenAIAgentsPlugin }

const intEnv = (name: string, d: number) => {
  const n = Number(process.env[name]);
  return Number.isInteger(n) && n > 0 ? n : d;
};

/**
 * 并发显式设小：生产库连接数紧（接口进程只有 5 条），模型接入点也限流；到点开工一次起很多件事也只是排队。
 * 活动并发 ADVISOR_MAX_ACTIVITIES 默认 4：插件的模型调用也是活动，和读写库的活动共用这一个上限，所以同时在调模型的最多 4 个。
 * 数据库连接池见 main.ts（默认 3 条）。
 */
export async function createAdvisorWorker(o: WorkerOptions): Promise<Worker> {
  return Worker.create({
    connection: o.connection, namespace: o.namespace ?? 'default', taskQueue: o.taskQueue,
    workflowsPath: WORKFLOWS_PATH, activities, plugins: [o.plugin ?? advisorPlugin()],
    maxConcurrentActivityTaskExecutions: intEnv('ADVISOR_MAX_ACTIVITIES', 4),
    maxConcurrentWorkflowTaskExecutions: intEnv('ADVISOR_MAX_WORKFLOW_TASKS', 10),
  });
}

/** 每天北京时间 09:00 起一次「到点开工」（明天起往后几天还没脚本的内容各建一件事）。已经有了就不动。 */
export async function ensureDailySchedule(client: Client, taskQueue: string): Promise<void> {
  try {
    await client.schedule.create({
      scheduleId: ADVISOR_SCHEDULE_ID,
      spec: { calendars: [{ hour: 9, minute: 0 }], timezone: 'Asia/Shanghai' },
      action: { type: 'startWorkflow', workflowType: ADVISOR_WORKFLOWS.daily, args: [], taskQueue, workflowId: 'advisor-daily' },
      policies: { overlap: ScheduleOverlapPolicy.SKIP },
    });
  } catch (e) {
    if (!(e instanceof ScheduleAlreadyRunning)) throw e;
  }
}

/** 内部触发（测试、手动补跑用）：马上按定时的配置起一次。 */
export async function triggerDailyStart(client: Client): Promise<void> {
  await client.schedule.getHandle(ADVISOR_SCHEDULE_ID).trigger();
}
