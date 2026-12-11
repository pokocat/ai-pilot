// 参谋运行时 worker 的组装：一个插件（模型走军师的路由）、活动、流程，外加每天的「到点开工」定时。
// main.ts 用它起正式进程；测试用它在本地 Temporal 开发服务上起 worker。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTracingDisabled } from '@openai/agents-core';
import { ScheduleAlreadyRunning, ScheduleOverlapPolicy, type Client } from '@temporalio/client';
import { OpenAIAgentsPlugin } from '@temporalio/openai-agents';
import { Worker, type NativeConnection } from '@temporalio/worker';
import * as activities from './activities.js';
import { JunshiAdvisorModelProvider } from './model.js';
import { ADVISOR_SCHEDULE_ID, ADVISOR_WORKFLOWS } from './bridge.js';

export const WORKFLOWS_PATH = fileURLToPath(new URL('./workflows.ts', import.meta.url));
/** 线上（npm run build 之后从 dist 启动）只用预打包的流程代码，不现场打包。 */
const WORKFLOW_BUNDLE = fileURLToPath(new URL('./workflow-bundle.js', import.meta.url));
const COMPILED = import.meta.url.endsWith('.js');

export function workflowSource(): { workflowBundle: { codePath: string } } | { workflowsPath: string } {
  if (!COMPILED) return { workflowsPath: WORKFLOWS_PATH }; // tsx 跑源码：开发、测试、联调
  if (!existsSync(WORKFLOW_BUNDLE)) throw new Error('dist/workflow-bundle.js 不存在：先 npm run build，线上不现场打包流程代码');
  return { workflowBundle: { codePath: WORKFLOW_BUNDLE } };
}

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
 *
 * 停机（SIGTERM，见 main.ts）：worker.shutdown() 先停止领新活，手上的活动最多再给 ADVISOR_SHUTDOWN_GRACE_SECONDS（默认 300 秒，
 * 比模型活动的 240 秒超时长）做完；到点还没完的取消，由 Temporal 按重试规则交给下一个 worker 重做（活动都按去重键幂等）。
 * ADVISOR_SHUTDOWN_FORCE_SECONDS（默认 360 秒）是兜底：到这还没停干净就报错退出，不无限期挂着。
 */
export async function createAdvisorWorker(o: WorkerOptions): Promise<Worker> {
  return Worker.create({
    connection: o.connection, namespace: o.namespace ?? 'default', taskQueue: o.taskQueue,
    ...workflowSource(), activities, plugins: [o.plugin ?? advisorPlugin()],
    maxConcurrentActivityTaskExecutions: intEnv('ADVISOR_MAX_ACTIVITIES', 4),
    maxConcurrentWorkflowTaskExecutions: intEnv('ADVISOR_MAX_WORKFLOW_TASKS', 10),
    shutdownGraceTime: intEnv('ADVISOR_SHUTDOWN_GRACE_SECONDS', 300) * 1000,
    shutdownForceTime: intEnv('ADVISOR_SHUTDOWN_FORCE_SECONDS', 360) * 1000,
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
