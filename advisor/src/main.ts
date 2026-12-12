// 参谋运行时进程入口：连 Temporal，建好每天的定时，跑 worker。环境变量和军师后端共用（DATABASE_URL 等），另加：
// TEMPORAL_ADDRESS（默认 localhost:7233）、TEMPORAL_NAMESPACE（默认 default）、ADVISOR_TASK_QUEUE（默认 advisor）、
// ADVISOR_DB_CONNECTIONS（worker 自己的 Prisma 连接池，默认 3）、ADVISOR_MAX_ACTIVITIES（默认 4）、ADVISOR_MAX_WORKFLOW_TASKS（默认 10）、
// ADVISOR_SHUTDOWN_GRACE_SECONDS / ADVISOR_SHUTDOWN_FORCE_SECONDS（停机等手上的活，默认 300 / 360，见 worker.ts）、
// ADVISOR_RESEND_SECONDS（补发没回复的老板消息的间隔，默认 60，见 recovery.ts）。线上清单见 docs/ADVISOR_RUNTIME_DEPLOYMENT.md。
//
// 停机：收到 SIGTERM / SIGINT 先停补发，再 worker.shutdown()（不再领新活，等手上的活动做完或到点交回），worker.run() 返回后断开连接退出 0。
import { Client, Connection } from '@temporalio/client';
import { NativeConnection } from '@temporalio/worker';

// worker 是单独进程，有自己的一份 Prisma 连接池；生产库连接数紧，DATABASE_URL 没写 connection_limit 时这里补上（要在 import 任何业务代码之前）。
if (process.env.DATABASE_URL && !/[?&]connection_limit=/.test(process.env.DATABASE_URL)) {
  const n = Number(process.env.ADVISOR_DB_CONNECTIONS);
  const limit = Number.isInteger(n) && n > 0 ? n : 3;
  process.env.DATABASE_URL += `${process.env.DATABASE_URL.includes('?') ? '&' : '?'}connection_limit=${limit}`;
}
const { ADVISOR_TASK_QUEUE_DEFAULT, prisma } = await import('./bridge.js');
const { createAdvisorWorker, ensureDailySchedule } = await import('./worker.js');
const { resendUnanswered } = await import('./recovery.js');

const address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
const taskQueue = process.env.ADVISOR_TASK_QUEUE || ADVISOR_TASK_QUEUE_DEFAULT;
const resendEvery = (() => { const n = Number(process.env.ADVISOR_RESEND_SECONDS); return Number.isInteger(n) && n > 0 ? n : 60; })();
const log = (event: string, extra: Record<string, unknown> = {}) => console.log(JSON.stringify({ service: 'junshi-advisor', event, pid: process.pid, ...extra }));

async function main(): Promise<void> {
  const connection = await NativeConnection.connect({ address });
  const clientConnection = await Connection.connect({ address });
  const client = new Client({ connection: clientConnection, namespace });
  await ensureDailySchedule(client, taskQueue);
  const worker = await createAdvisorWorker({ connection, client, taskQueue, namespace });

  let sweeping: Promise<unknown> = Promise.resolve();
  const sweep = () => {
    sweeping = resendUnanswered(client, taskQueue)
      .then((sent) => { if (sent.length) log('resent', { messages: sent }); })
      .catch((e) => log('resend_failed', { error: (e as Error)?.message }));
  };
  const timer = setInterval(sweep, resendEvery * 1000);
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.once(sig, () => {
      log('draining', { signal: sig });
      clearInterval(timer);
      worker.shutdown();
    });
  }
  log('started', { address, namespace, taskQueue });
  sweep();
  await worker.run();
  clearInterval(timer);
  await sweeping;
  await clientConnection.close();
  await connection.close();
  await prisma.$disconnect();
  log('stopped');
}

main().then(() => process.exit(0), (e) => { console.error('[advisor] worker 退出', e); process.exit(1); });
