// 参谋运行时 · 线上开通（生产 / 预发都用这一个；本机联调用 advisorDevPrepare.ts）。
//
// 默认只读：打印现状和「将要做什么」，不写库。加 --apply 才写，而且只写命令行明确给的那几样：
//   --add <开通id,…>     把这几份开通加进 advisor-runtime 的名单（payload.grants，其它键原样保留）
//   --remove <开通id,…>  从名单里拿掉
//   --on / --off         打开 / 关闭开关（关闭不清名单：关了所有人回到老的参谋团对话，再开就恢复原名单）
// 没有默认名单、不选模型、不读任何 Key 文件：模型在运营后台「模型配置 → 路由 → 参谋运行时」里配（这里只检查配没配好）。
//
// --on 之前逐项检查，有一项不过就拒绝：advisor_* 表都在；advisor 路由解析得出真实端点（不是 mock、有 key）；名单不为空且都是 active 的开通；
// Temporal 连得上、namespace 存在、任务队列上有 worker 在领活。只读模式也把这些检查结果打出来，当作上线验收的一部分。
//
// 用法（在 release 的 server/ 目录下，环境用接口进程同一份）：
//   node --env-file=/etc/junshi/junshi-prod.env node_modules/.bin/tsx scripts/advisorEnable.ts
//   node --env-file=/etc/junshi/junshi-prod.env node_modules/.bin/tsx scripts/advisorEnable.ts --add <id> --on            # 先看
//   node --env-file=/etc/junshi/junshi-prod.env node_modules/.bin/tsx scripts/advisorEnable.ts --add <id> --on --apply    # 再写
// 写的时候记一条审计（admin.flag.update，来源 advisorEnable 脚本）。详见 docs/ADVISOR_RUNTIME_DEPLOYMENT.md。
import { Connection } from '@temporalio/client';
import { prisma } from '../src/db.js';
import { featureFlagPayload, isFeatureEnabled, mergeFeatureFlagPayload, setFeatureFlag, __clearFeatureCache } from '../src/services/featureFlag.js';
import { ADVISOR_FLAG, ADVISOR_TASK_QUEUE_DEFAULT } from '../src/data/advisorRuntime.js';
import { advisorLimits } from '../src/services/advisorFlag.js';
import { __resetAiRoutes, resolveRoute } from '../src/services/aiRoutes.js';
import { recordAudit } from '../src/services/audit.js';

const ADVISOR_TABLES = ['advisor_message', 'advisor_task', 'advisor_memorial', 'advisor_presence', 'advisor_reader', 'advisor_feedback'];

const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const ids = (name: string): string[] => {
  const i = argv.indexOf(name);
  if (i < 0) return [];
  const v = argv[i + 1];
  if (!v || v.startsWith('--')) throw new Error(`${name} 后面要跟开通 id（逗号分隔）`);
  return [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))];
};
const known = new Set(['--add', '--remove', '--on', '--off', '--apply']);
for (const [i, a] of argv.entries()) {
  if (a.startsWith('--') && !known.has(a)) throw new Error(`不认识的参数：${a}`);
  if (!a.startsWith('--') && !['--add', '--remove'].includes(argv[i - 1] ?? '')) throw new Error(`多余的参数：${a}`);
}
const add = ids('--add');
const remove = ids('--remove');
const turnOn = flag('--on');
const turnOff = flag('--off');
const apply = flag('--apply');
if (turnOn && turnOff) throw new Error('--on 和 --off 只能给一个');

const where = () => { try { const u = new URL(process.env.DATABASE_URL ?? ''); return `${u.hostname}/${u.pathname.slice(1)}`; } catch { return '(DATABASE_URL 读不出)'; } };

interface Check { name: string; ok: boolean; detail: string }

async function tablesCheck(): Promise<Check> {
  const rows = await prisma.$queryRawUnsafe<{ t: string; ok: boolean }[]>(
    `SELECT t, to_regclass(t) IS NOT NULL AS ok FROM unnest($1::text[]) AS t`, ADVISOR_TABLES);
  const missing = rows.filter((r) => !r.ok).map((r) => r.t);
  return { name: '表结构', ok: !missing.length, detail: missing.length ? `缺 ${missing.join('、')}（先按发布文档补表结构）` : `${ADVISOR_TABLES.length} 张 advisor_* 表都在` };
}

async function routeCheck(): Promise<Check> {
  __resetAiRoutes();
  const r = await resolveRoute('advisor', true);
  const p = r?.endpoints.find((e) => e.primary) ?? r?.endpoints[0];
  if (!p) return { name: '模型路由', ok: false, detail: '没配「参谋运行时」路由：运营后台 → 模型配置 → 路由 → 参谋运行时 指定接入点' };
  if (p.provider === 'mock' || !p.apiKey) return { name: '模型路由', ok: false, detail: `路由指到 ${p.label}，但它是 mock 或没有 key` };
  return { name: '模型路由', ok: true, detail: `${p.label}（${p.baseUrl} / ${p.model}，key 已配，不打印）` };
}

async function grantsCheck(list: string[]): Promise<Check> {
  if (!list.length) return { name: '名单', ok: false, detail: '名单是空的（用 --add 明确给开通 id）' };
  const rows = await prisma.opsPlanGrant.findMany({ where: { id: { in: list } }, select: { id: true, status: true, planName: true, userId: true } });
  const by = new Map(rows.map((r) => [r.id, r]));
  const bad = list.filter((id) => by.get(id)?.status !== 'active');
  const lines = list.map((id) => { const r = by.get(id); return r ? `${id}（${r.planName || '无名'}，用户 ${r.userId ?? '-'}，${r.status}）` : `${id}（库里没有）`; });
  return { name: '名单', ok: !bad.length, detail: `${list.length} 份：${lines.join('；')}${bad.length ? ` —— 不是 active：${bad.join('、')}` : ''}` };
}

async function temporalCheck(): Promise<Check> {
  const address = process.env.TEMPORAL_ADDRESS;
  const namespace = process.env.TEMPORAL_NAMESPACE || 'default';
  const queue = process.env.ADVISOR_TASK_QUEUE || ADVISOR_TASK_QUEUE_DEFAULT;
  if (!address) return { name: 'Temporal', ok: false, detail: '接口进程的环境里没有 TEMPORAL_ADDRESS' };
  let connection: Connection | null = null;
  try {
    connection = await Connection.connect({ address, connectTimeout: '3s' });
    await connection.workflowService.describeNamespace({ namespace });
    const q = await connection.workflowService.describeTaskQueue({ namespace, taskQueue: { name: queue }, taskQueueType: 1 });
    const pollers = q.pollers?.length ?? 0;
    return { name: 'Temporal', ok: pollers > 0, detail: `${address} / ${namespace} 连得上；任务队列 ${queue} 上 ${pollers} 个 worker 在领流程任务${pollers ? '' : '（junshi-advisor 没在跑？）'}` };
  } catch (e) {
    return { name: 'Temporal', ok: false, detail: `${address} / ${namespace}：${(e as Error).message}` };
  } finally {
    await connection?.close().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  console.log(`库：${where()}　模式：${apply ? '写入（--apply）' : '只读（不加 --apply 不写）'}`);
  const wasOn = await isFeatureEnabled(ADVISOR_FLAG, false, { fresh: true });
  const payload = ((await featureFlagPayload(ADVISOR_FLAG)) ?? {}) as { grants?: unknown };
  const saved = Array.isArray(payload.grants) ? payload.grants.filter((x): x is string => typeof x === 'string' && !!x) : [];
  const next = [...saved.filter((id) => !remove.includes(id)), ...add.filter((id) => !saved.includes(id))];
  const willBeOn = turnOn ? true : turnOff ? false : wasOn;

  console.log(`\n现状：开关 ${ADVISOR_FLAG} ${wasOn ? '开' : '关'}；名单 ${saved.length} 份 ${JSON.stringify(saved)}`);
  console.log(`上限：${JSON.stringify(await advisorLimits())}`);
  const changes: string[] = [];
  if (add.some((id) => !saved.includes(id))) changes.push(`名单加上 ${add.filter((id) => !saved.includes(id)).join('、')}`);
  if (remove.some((id) => saved.includes(id))) changes.push(`名单拿掉 ${remove.filter((id) => saved.includes(id)).join('、')}`);
  if (willBeOn !== wasOn) changes.push(willBeOn ? '打开开关' : '关闭开关（所有人回到老的参谋团对话，名单保留）');
  console.log(`将要做：${changes.length ? changes.join('；') : '没有要改的'}`);

  const checks = [await tablesCheck(), await routeCheck(), await grantsCheck(next), await temporalCheck()];
  console.log('\n检查：');
  for (const c of checks) console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}：${c.detail}`);
  const failed = checks.filter((c) => !c.ok);
  if (willBeOn && failed.length) {
    console.error(`\n开关${wasOn ? '开着' : '要打开'}但检查没过：${failed.map((c) => c.name).join('、')}。${apply ? '没有写入。' : ''}`);
    if (apply || turnOn) process.exitCode = 1;
    if (apply) return;
  }
  if (!apply) { console.log('\n只读模式，没写。确认无误后同样的参数加 --apply。'); return; }
  if (!changes.length) { console.log('\n没有要改的。'); return; }

  if (next.join(',') !== saved.join(',')) await mergeFeatureFlagPayload(ADVISOR_FLAG, { grants: next });
  if (willBeOn !== wasOn) await setFeatureFlag(ADVISOR_FLAG, willBeOn);
  __clearFeatureCache();
  await recordAudit({ action: 'admin.flag.update', payload: { id: ADVISOR_FLAG, source: 'scripts/advisorEnable.ts', enabled: willBeOn, grants: next } });
  console.log(`\n已写入：${changes.join('；')}。接口进程的开关缓存最多 60 秒收敛。`);
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => { console.error(`[advisorEnable] ${(e as Error).message}`); await prisma.$disconnect(); process.exit(1); });
