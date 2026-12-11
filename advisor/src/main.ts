// 参谋运行时进程入口：连 Temporal，建好每天的定时，跑 worker。环境变量和军师后端共用（DATABASE_URL 等），另加：
// TEMPORAL_ADDRESS（默认 localhost:7233）、TEMPORAL_NAMESPACE（默认 default）、ADVISOR_TASK_QUEUE（默认 advisor）、
// ADVISOR_DB_CONNECTIONS（worker 自己的 Prisma 连接池，默认 3）、ADVISOR_MAX_ACTIVITIES（默认 4）、ADVISOR_MAX_WORKFLOW_TASKS（默认 10）。
import { Client, Connection } from '@temporalio/client';
import { NativeConnection } from '@temporalio/worker';

// worker 是单独进程，有自己的一份 Prisma 连接池；生产库连接数紧，DATABASE_URL 没写 connection_limit 时这里补上（要在 import 任何业务代码之前）。
if (process.env.DATABASE_URL && !/[?&]connection_limit=/.test(process.env.DATABASE_URL)) {
  const n = Number(process.env.ADVISOR_DB_CONNECTIONS);
  const limit = Number.isInteger(n) && n > 0 ? n : 3;
  process.env.DATABASE_URL += `${process.env.DATABASE_URL.includes('?') ? '&' : '?'}connection_limit=${limit}`;
}
const { ADVISOR_TASK_QUEUE_DEFAULT } = await import('./bridge.js');
const { createAdvisorWorker, ensureDailySchedule } = await import('./worker.js');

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
