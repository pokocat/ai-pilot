// 参谋运行时 · 本机联调用的「一个进程两样东西」：先起本机 Temporal 开发服务（@temporalio/testing 的 createLocal），
// 再起参谋 worker（和 src/main.ts 做的一样：建每天 09:00 的「到点开工」定时、跑 worker）。只用于本机联调，
// 不要拿来跑预发 / 生产（那里 Temporal 是单独部署的服务，worker 用 npm start）。
//
// 固定 127.0.0.1:7233、namespace default；网页控制台 http://127.0.0.1:8233（看流程、事件历史）。
// Temporal 的数据默认存 advisor/.devstack/temporal.db，重启后流程和定时还在；ADVISOR_DEV_TEMPORAL_DB=memory 改成不落盘。
// 收到 SIGTERM / SIGINT：先停 worker（让手上的活动收尾），再关 Temporal 开发服务；第二次信号直接退出。
//
// 环境变量和 worker 一样（DATABASE_URL 等，见 src/main.ts 顶部）；TEMPORAL_ADDRESS / TEMPORAL_NAMESPACE 这里不读，固定上面的值。
// 用法（在 advisor/ 下）：npm run dev:stack
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';

const HOST = '127.0.0.1';
const PORT = 7233;
const UI_PORT = 8233;
const NAMESPACE = 'default';

// 同 main.ts：worker 自己的 Prisma 连接池，DATABASE_URL 没写 connection_limit 时补上（要在 import 业务代码之前）。
if (process.env.DATABASE_URL && !/[?&]connection_limit=/.test(process.env.DATABASE_URL)) {
  const n = Number(process.env.ADVISOR_DB_CONNECTIONS);
  const limit = Number.isInteger(n) && n > 0 ? n : 3;
  process.env.DATABASE_URL += `${process.env.DATABASE_URL.includes('?') ? '&' : '?'}connection_limit=${limit}`;
}
const { ADVISOR_TASK_QUEUE_DEFAULT } = await import('../src/bridge.js');
const { createAdvisorWorker, ensureDailySchedule } = await import('../src/worker.js');
const taskQueue = process.env.ADVISOR_TASK_QUEUE || ADVISOR_TASK_QUEUE_DEFAULT;

const dbSetting = (process.env.ADVISOR_DEV_TEMPORAL_DB ?? '').trim();
const dbFilename = dbSetting === 'memory' ? undefined
  : resolve(dbSetting || resolve(dirname(fileURLToPath(import.meta.url)), '../.devstack/temporal.db'));
if (dbFilename) mkdirSync(dirname(dbFilename), { recursive: true });

let env: TestWorkflowEnvironment | null = null;
let stopping = false;

async function teardown(code: number): Promise<never> {
  try { await env?.teardown(); } catch (e) { console.error('[devstack] 关 Temporal 出错', e); }
  process.exit(code);
}

async function main(): Promise<void> {
  console.log(`[devstack] 起 Temporal 开发服务 ${HOST}:${PORT}（${dbFilename ? `数据存 ${dbFilename}` : '不落盘'}）…`);
  env = await TestWorkflowEnvironment.createLocal({
    server: { ip: HOST, port: PORT, namespace: NAMESPACE, ui: true, uiPort: UI_PORT, ...(dbFilename ? { dbFilename } : {}) },
  });
  const worker = await createAdvisorWorker({ connection: env.nativeConnection, client: env.client, taskQueue, namespace: NAMESPACE });
  await ensureDailySchedule(env.client, taskQueue);

  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    process.on(sig, () => {
      if (stopping) { console.log('[devstack] 再收到一次信号，直接退出'); process.exit(130); }
      stopping = true;
      console.log(`[devstack] 收到 ${sig}，先停 worker 再关 Temporal…`);
      worker.shutdown();
    });
  }
  console.log(`[devstack] 就绪：Temporal ${HOST}:${PORT} / ${NAMESPACE}，控制台 http://${HOST}:${UI_PORT}，worker 队列 ${taskQueue}`);
  await worker.run();
  console.log('[devstack] worker 已停，关 Temporal');
  await teardown(0);
}

main().catch(async (e) => {
  console.error('[devstack] 退出', e);
  await teardown(1);
});
