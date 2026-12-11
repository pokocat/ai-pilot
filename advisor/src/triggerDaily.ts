// 内部触发：马上跑一次「到点开工」（测试、手动补跑）。用法：npm run trigger:daily
import { Client, Connection } from '@temporalio/client';
import { triggerDailyStart } from './worker.js';

const client = new Client({ connection: await Connection.connect({ address: process.env.TEMPORAL_ADDRESS || 'localhost:7233' }), namespace: process.env.TEMPORAL_NAMESPACE || 'default' });
await triggerDailyStart(client);
console.log('[advisor] 已触发一次到点开工');
process.exit(0);
