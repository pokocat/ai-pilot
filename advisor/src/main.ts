// 参谋运行时进程入口：连 Temporal，建好每天的定时，跑 worker。环境变量和军师后端共用（DATABASE_URL 等），另加：
// TEMPORAL_ADDRESS（默认 localhost:7233）、TEMPORAL_NAMESPACE（默认 default）、ADVISOR_TASK_QUEUE（默认 advisor）。
import { Client, Connection } from '@temporalio/client';
import { NativeConnection } from '@temporalio/worker';
import { ADVISOR_TASK_QUEUE_DEFAULT } from './bridge.js';
import { createAdvisorWorker, ensureDailySchedule } from './worker.js';

const address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
const taskQueue = process.env.ADVISOR_TASK_QUEUE || ADVISOR_TASK_QUEUE_DEFAULT;

async function main(): Promise<void> {
  const connection = await NativeConnection.connect({ address });
  const client = new Client({ connection: await Connection.connect({ address }), namespace });
  await ensureDailySchedule(client, taskQueue);
  const worker = await createAdvisorWorker({ connection, client, taskQueue, namespace });
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => worker.shutdown());
  console.log(`[advisor] worker 已启动：${address} / ${namespace} / ${taskQueue}`);
  await worker.run();
  await connection.close();
}

main().catch((e) => { console.error('[advisor] worker 退出', e); process.exit(1); });
