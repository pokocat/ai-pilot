// 流程代码改动的发布闸门（docs/ADVISOR_RUNTIME_DEPLOYMENT.md「流程代码改动的规矩」）。
// 对话、任务流程会活很久（等老板批奏折可以等好几天），发布时 Temporal 里总可能有在跑的。新 worker 接手后会用新的流程代码
// 重放它们的历史；流程代码改得不兼容（调用顺序、活动 / 定时器 / 子流程的增减变了），重放就失败，这条流程卡死。
// 所以换 worker 之前，用「新版本」的预打包流程代码把 namespace 里所有在跑的流程历史重放一遍：全部通过才换；有一条不过就拒绝，
// 旧 worker 照常跑。不过的时候二选一：等那几条流程跑完再发；或者用 workflow.patched() 把新旧两种走法都留着（官方的 patching 做法）。
//
// 用法（发布脚本在 advisor 那台机器上、新 release 的 advisor/ 目录里跑，环境用 /etc/junshi/junshi-advisor.env）：
//   node dist/replayCheck.js       输出一行 JSON：{"replay_checked":N,"failed":[...]}；有失败退出码 1
// 开发时也可以 npx tsx src/replayCheck.ts 对着本机联调的 Temporal 跑。
import { pathToFileURL } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { Worker } from '@temporalio/worker';
import { advisorPlugin, workflowSource } from './worker.js';

export interface ReplayReport { replay_checked: number; failed: { workflowId: string; runId: string; error: string }[] }

/** 把 namespace 里在跑的流程历史用这份流程代码重放一遍。source 默认是 worker 的（dist 里是预打包的那份），测试可以换。 */
export async function replayRunning(client: Client, source: { workflowsPath: string } | { workflowBundle: { codePath: string } } = workflowSource()): Promise<ReplayReport> {
  const histories = client.workflow.list({ query: 'ExecutionStatus="Running"' }).intoHistories();
  const report: ReplayReport = { replay_checked: 0, failed: [] };
  for await (const r of Worker.runReplayHistories({ ...source, plugins: [advisorPlugin()] }, histories)) {
    report.replay_checked += 1;
    if (r.error) report.failed.push({ workflowId: r.workflowId, runId: r.runId, error: r.error.message.slice(0, 300) });
  }
  return report;
}

async function main(): Promise<number> {
  const address = process.env.TEMPORAL_ADDRESS || 'localhost:7233';
  const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
  const connection = await Connection.connect({ address, connectTimeout: '5s' });
  try {
    const report = await replayRunning(new Client({ connection, namespace }));
    console.log(JSON.stringify(report));
    return report.failed.length ? 1 : 0;
  } finally {
    await connection.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (e) => { console.error(JSON.stringify({ replay_error: (e as Error).message })); process.exit(2); });
}
