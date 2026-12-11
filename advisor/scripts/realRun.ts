// 参谋运行时 · 真实模型走通（只在本机测试库跑，不进 CI）。
//
// 两条链路各跑几遍，记耗时、模型请求数、token：
//   A. 到点开工 → 易谋读计划写脚本 → 递奏折 → 老板批准 → 写进计划、登记进发件箱
//   B. 老板在对话里问易谋那一摊的事 → 诸葛移交给易谋 → 易谋直接回
//   C. 老板 @ 易谋让他写某天那条的脚本 → 易谋自己接活（take_task）→ 奏折 → 批准 → 写进计划、登记进发件箱
//
// 用法（库必须是测试库，脚本会清业务数据）：
//   cd advisor && DATABASE_URL=postgresql://…/junshi_test_advisor node --env-file=../server/.env.test \
//     --import ../server/test/hermeticEnv.mjs --import tsx scripts/realRun.ts [--runs 3] [--out 结果.json]
// 模型：ADVISOR_REAL_BASE_URL / ADVISOR_REAL_MODEL（默认 OneToken deepseek-v4.1-flash），
//      key 从 ADVISOR_REAL_KEY_FILE 指的文件读（默认 ~/.onetoken/aistar-deepseek）。
//      key 只写进测试库的「参谋运行时」路由，跑完连同路由一起删掉；不打印、不进日志。
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { prisma } from '../../server/src/db.js';
import { __clearFeatureCache, setFeatureFlag, setFeatureFlagPayload } from '../../server/src/services/featureFlag.js';
import { __resetPlanGate } from '../../server/src/services/planGate.js';
import { __resetAiRoutes } from '../../server/src/services/aiRoutes.js';
import { createOrReplayOpsGrant, grantTasks, opsGrantRequestSchema } from '../../server/src/services/opsPlanGrant.js';
import { __setAdvisorSignalerForTest, signalerFor } from '../../server/src/services/advisorRuntime.js';
import { api, cleanBusiness, closeApp, getApp, login, seedBaseline, uniquePhone } from '../../server/test/helpers.js';
import { createAdvisorWorker, ensureDailySchedule, triggerDailyStart } from '../src/worker.js';

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const RUNS = Number(arg('runs', '3'));
const OUT = arg('out', '');
const BASE_URL = process.env.ADVISOR_REAL_BASE_URL || 'https://api.onetoken.love/v1';
const MODEL = process.env.ADVISOR_REAL_MODEL || 'deepseek-v4.1-flash';
const KEY_FILE = process.env.ADVISOR_REAL_KEY_FILE || join(homedir(), '.onetoken', 'aistar-deepseek');
const QUEUE = 'advisor-realrun';

const db = process.env.DATABASE_URL ?? '';
if (!/junshi_test/.test(db)) { console.error('只能在测试库上跑（DATABASE_URL 要含 junshi_test）'); process.exit(2); }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | null | undefined | false>, ms: number): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(500);
  }
}

async function seedRoute(): Promise<void> {
  const key = readFileSync(KEY_FILE, 'utf8').trim();
  await wipeRoute();
  const cred = await prisma.aiCredential.create({ data: { label: 'realrun-参谋', vendor: 'custom', apiKey: key } });
  const ep = await prisma.aiEndpoint.create({
    data: { label: 'realrun-参谋', credentialId: cred.id, dialect: 'openai_chat', provider: 'openai', baseUrl: BASE_URL, model: MODEL, temperature: 0.7, thinkingMode: 'disabled' },
  });
  const route = await prisma.aiRoute.create({ data: { purpose: 'advisor', mode: 'single' } });
  await prisma.aiRouteMember.create({ data: { routeId: route.id, endpointId: ep.id, primary: true } });
  __resetAiRoutes();
}
async function wipeRoute(): Promise<void> {
  await prisma.aiRoute.deleteMany({ where: { purpose: 'advisor' } });
  const eps = await prisma.aiEndpoint.findMany({ where: { label: 'realrun-参谋' }, select: { id: true, credentialId: true } });
  await prisma.aiEndpoint.deleteMany({ where: { id: { in: eps.map((e) => e.id) } } });
  await prisma.aiCredential.deleteMany({ where: { label: 'realrun-参谋' } });
  __resetAiRoutes();
}

const mix = (persona: number, knowledge: number, story: number, seeding: number, ad: number) => ({ persona, knowledge, story, seeding, ad });
const PLAN = {
  name: '90 天增长', cycleDays: 90, businessForms: ['local_store'], industries: ['beauty'],
  stages: [
    { name: '定位期', days: 30, mix: mix(35, 45, 20, 0, 0), adCapPercent: 0, metrics: [{ key: 'plays', threshold: 500 }] },
    { name: '涨粉期', days: 30, mix: mix(30, 35, 20, 15, 0), adCapPercent: 0, metrics: [] },
    { name: '转化期', days: 30, mix: mix(20, 30, 15, 25, 10), adCapPercent: 10, metrics: [] },
  ],
  rules: [{ text: '开头三秒说清楚给谁看', scope: 'all', source: '官方' }],
};
const PROFILE: Record<string, string> = {
  company_name: '小林美甲', industry: '美业', business_forms: '本地门店', location: '杭州滨江，到店',
  main_offer: '美甲和手部护理，单色 88 元起，款式甲 168 元起', customer_type: '附近写字楼上班的年轻女生', presenter: '店主小林本人',
  selling_points: '用的是日本进口胶，保持三周不翘边',
};

let n = 0;
async function openGrant(): Promise<{ token: string; grantId: string }> {
  const token = await login(uniquePhone(), '小林');
  const uid = `uid-realrun-${Date.now()}-${++n}`;
  await prisma.user.update({ where: { id: token }, data: { identityUid: uid } });
  for (const [k, v] of Object.entries(PROFILE)) {
    const r = await api('PUT', `/api/business-profile/items/${k}`, { token, body: { value: v } });
    if (r.status !== 200) console.warn(`  资料 ${k} 没写进去：${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
  }
  const start = new Date();
  const body = {
    source: 'studio', orderNo: `ro-real-${Date.now()}-${n}`, openingId: `opo_real_${Date.now()}_${n}`, identityUid: uid,
    planId: 'official-90d', planKind: 'official', versionId: `opv_real_${Date.now()}_${n}`, versionNumber: 1, planName: '官方 90 天增长方案',
    startsAt: start.toISOString(), expiresAt: new Date(start.getTime() + 90 * 86_400_000).toISOString(),
    quota: { contentCount: 78, revisionsPerItem: 2 }, content: PLAN,
  };
  const { row } = await createOrReplayOpsGrant(opsGrantRequestSchema.parse(body), body);
  return { token, grantId: row.id };
}
async function only(grantId: string): Promise<void> {
  await setFeatureFlag('advisor-runtime', true);
  await setFeatureFlagPayload('advisor-runtime', { grants: [grantId] });
  __clearFeatureCache();
}
async function usage(userId: string, since: Date) {
  const rows = await prisma.tokenUsage.findMany({ where: { kind: 'advisor', userId, createdAt: { gte: since } } });
  return { requests: rows.length, input: rows.reduce((s, r) => s + r.inputTokens, 0), output: rows.reduce((s, r) => s + r.outputTokens, 0) };
}

interface ARun { run: number; ok: boolean; seconds: number; tasks: unknown[]; memorials: number; registered: number; cards: unknown[]; usage: unknown; note: string }
interface BRun { run: number; ok: boolean; handedOff: boolean; seconds: number; reply: string; usage: unknown; note: string }

async function runA(i: number, client: TestWorkflowEnvironment['client']): Promise<ARun> {
  const { token, grantId } = await openGrant();
  await only(grantId);
  await prisma.opsAdvisorSetting.upsert({
    where: { grantId_advisorKey: { grantId, advisorKey: 'bian' } },
    create: { grantId, advisorKey: 'bian', grantsJson: { produce_scripts: 'confirm' } }, update: { grantsJson: { produce_scripts: 'confirm' } },
  });
  const t0 = new Date();
  await triggerDailyStart(client);
  const approved = new Set<string>();
  const done = await until(async () => {
    for (const m of await prisma.advisorMemorial.findMany({ where: { grantId, status: 'pending' } })) {
      if (approved.has(m.id)) continue;
      approved.add(m.id);
      const r = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/memorials/${m.id}/decision`, { token, body: { approve: true } });
      console.log(`  奏折 ${m.tool}：${m.summary.slice(0, 60)} → 批准 ${r.status}`);
    }
    const ts = await prisma.advisorTask.findMany({ where: { grantId } });
    return ts.length > 0 && ts.every((t) => t.status === 'done' || t.status === 'failed') ? ts : null;
  }, 15 * 60_000);
  const seconds = (Date.now() - t0.getTime()) / 1000;
  const tasks = (done ?? await prisma.advisorTask.findMany({ where: { grantId } })).map((t) => ({
    title: t.title, status: t.status, requests: t.requests, inputTokens: t.inputTokens, outputTokens: t.outputTokens,
    seconds: t.startedAt && t.finishedAt ? (t.finishedAt.getTime() - t.startedAt.getTime()) / 1000 : null, result: t.resultText ?? t.error,
  }));
  const msgs = await prisma.advisorMessage.findMany({ where: { grantId }, orderBy: { seq: 'asc' } });
  const cards = msgs.filter((m) => m.kind === 'card').map((m) => {
    const c = (m.metaJson as { card?: { title?: string; why?: string; shots?: unknown[] } } | null)?.card;
    return { title: c?.title, why: c?.why, shots: c?.shots?.length ?? 0 };
  });
  const registered = await prisma.opsPlanOutbox.count({ where: { grantId, kind: 'register' } });
  const memorials = await prisma.advisorMemorial.count({ where: { grantId } });
  const ok = !!done && tasks.every((t) => t.status === 'done') && cards.length === tasks.length && registered >= 1 && memorials >= tasks.length;
  const note = !done ? '15 分钟内没做完' : ok ? '' : `任务 ${tasks.length}、奏折 ${memorials}、卡片 ${cards.length}、登记 ${registered}`;
  return { run: i, ok, seconds, tasks, memorials, registered, cards, usage: await usage(token, t0), note };
}

const B_QUESTIONS = [
  '下周那条干货视频，开头三秒怎么写才能让写字楼的女生停下来？',
  '这周的脚本里，哪一条最适合我自己出镜讲？讲的时候要注意什么？',
  '易谋，明天那条的标题能不能再口语一点？给我两个说法。',
];
async function runB(i: number): Promise<BRun> {
  const { token, grantId } = await openGrant();
  await only(grantId);
  const t0 = new Date();
  const text = B_QUESTIONS[(i - 1) % B_QUESTIONS.length];
  const r = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/messages`, { token, body: { text, clientRequestId: `realrun-b-${Date.now()}-${i}` } });
  if (r.status !== 200) return { run: i, ok: false, handedOff: false, seconds: 0, reply: '', usage: null, note: `发消息 ${r.status} ${JSON.stringify(r.body).slice(0, 120)}` };
  const seq = r.body.message.seq as number;
  const reply = await until(() => prisma.advisorMessage.findFirst({ where: { grantId, dedupeKey: `reply:${seq}` } }), 5 * 60_000);
  const seconds = (Date.now() - t0.getTime()) / 1000;
  const handedOff = !!(await prisma.advisorMessage.findFirst({ where: { grantId, dedupeKey: `handoff:${seq}` } }));
  console.log(`  问：${text}\n  ${handedOff ? '移交给易谋' : '诸葛自己回'}（${reply?.from ?? '-'}）：${(reply?.text ?? '').slice(0, 200)}`);
  const ok = !!reply && reply.kind === 'text' && handedOff && reply.from === 'bian';
  return { run: i, ok, handedOff, seconds, reply: reply?.text ?? '', usage: await usage(token, t0), note: !reply ? '5 分钟内没回' : reply.kind !== 'text' ? `回的是 ${reply.kind}` : handedOff ? '' : '没移交' };
}

const env = await TestWorkflowEnvironment.createLocal();
let worker: Awaited<ReturnType<typeof createAdvisorWorker>> | null = null;
let running: Promise<void> = Promise.resolve();
interface CRun { run: number; ok: boolean; tookTask: boolean; seconds: number; reply: string; card: unknown; usage: unknown; note: string }

async function runC(i: number): Promise<CRun> {
  const { token, grantId } = await openGrant();
  await only(grantId);
  await prisma.opsAdvisorSetting.upsert({
    where: { grantId_advisorKey: { grantId, advisorKey: 'bian' } },
    create: { grantId, advisorKey: 'bian', grantsJson: { produce_scripts: 'confirm' } }, update: { grantsJson: { produce_scripts: 'confirm' } },
  });
  const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
  const today = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10);
  const item = (await grantTasks(g)).tasks.find((t) => t.date > today && t.topicState === 'pending');
  if (!item) return { run: i, ok: false, tookTask: false, seconds: 0, reply: '', card: null, usage: null, note: '计划里没有还没脚本的内容' };
  const t0 = new Date();
  const text = `${item.date.slice(5)} 那条${item.contentLabel}，你直接帮我写一条脚本吧`;
  const r = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/messages`, { token, body: { text, clientRequestId: `realrun-c-${Date.now()}-${i}`, to: 'bian' } });
  if (r.status !== 200) return { run: i, ok: false, tookTask: false, seconds: 0, reply: '', card: null, usage: null, note: `发消息 ${r.status}` };
  const seq = r.body.message.seq as number;
  const reply = await until(() => prisma.advisorMessage.findFirst({ where: { grantId, dedupeKey: `reply:${seq}` } }), 5 * 60_000);
  const took = await prisma.advisorMessage.findFirst({ where: { grantId, kind: 'dispatch', from: 'bian' } });
  console.log(`  问（@易谋）：${text}\n  ${took ? `接活：${took.text}` : '没有接活'}\n  回：${(reply?.text ?? '').slice(0, 160)}`);
  const approved = new Set<string>();
  const done = took ? await until(async () => {
    for (const m of await prisma.advisorMemorial.findMany({ where: { grantId, status: 'pending' } })) {
      if (approved.has(m.id)) continue;
      approved.add(m.id);
      const d = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/memorials/${m.id}/decision`, { token, body: { approve: true } });
      console.log(`  奏折 ${m.summary.slice(0, 60)} → 批准 ${d.status}`);
    }
    const ts = await prisma.advisorTask.findMany({ where: { grantId } });
    return ts.length > 0 && ts.every((x) => x.status === 'done' || x.status === 'failed') ? ts : null;
  }, 10 * 60_000) : null;
  const seconds = (Date.now() - t0.getTime()) / 1000;
  const cardMsg = await prisma.advisorMessage.findFirst({ where: { grantId, kind: 'card' } });
  const c = (cardMsg?.metaJson as { card?: { title?: string; shots?: unknown[] } } | null)?.card;
  const registered = await prisma.opsPlanOutbox.count({ where: { grantId, kind: 'register' } });
  const ok = !!took && !!done && done.every((x) => x.status === 'done' && x.source === 'chat') && !!c && registered >= 1;
  return {
    run: i, ok, tookTask: !!took, seconds, reply: reply?.text ?? '', card: c ? { title: c.title, shots: c.shots?.length ?? 0 } : null, usage: await usage(token, t0),
    note: ok ? '' : !took ? '易谋没有接活' : !done ? '10 分钟内没做完' : `卡片 ${c ? 1 : 0}、登记 ${registered}`,
  };
}

const results: { model: string; baseUrl: string; a: ARun[]; b: BRun[]; c: CRun[] } = { model: MODEL, baseUrl: BASE_URL, a: [], b: [], c: [] };
try {
  process.env.ADVISOR_TASK_QUEUE = QUEUE;
  __setAdvisorSignalerForTest(signalerFor(env.client as never, QUEUE));
  await getApp();
  await cleanBusiness();
  await seedBaseline();
  process.env.TEST_DEFAULT_PLAN_NAME = '入门版';
  __resetPlanGate();
  await setFeatureFlag('ops-plan', true);
  await seedRoute();
  worker = await createAdvisorWorker({ connection: env.nativeConnection, client: env.client, taskQueue: QUEUE });
  running = worker.run();
  await ensureDailySchedule(env.client, QUEUE);
  for (let i = 1; i <= RUNS; i++) {
    console.log(`\n== A 到点开工 第 ${i} 遍`);
    const a = await runA(i, env.client);
    results.a.push(a);
    console.log(`  ${a.ok ? '通过' : '没通过'} ${a.seconds.toFixed(1)}s ${JSON.stringify(a.usage)} ${a.note}`);
    for (const t of a.tasks as { title: string; status: string; requests: number; seconds: number | null; result: string }[]) {
      console.log(`  · ${t.title} ${t.status} 请求 ${t.requests} 次 ${t.seconds?.toFixed(1)}s：${(t.result ?? '').slice(0, 120)}`);
    }
    for (const c of a.cards) console.log(`  卡片 ${JSON.stringify(c)}`);
  }
  for (let i = 1; i <= RUNS; i++) {
    console.log(`\n== B 对话移交 第 ${i} 遍`);
    const b = await runB(i);
    results.b.push(b);
    console.log(`  ${b.ok ? '通过' : '没通过'} ${b.seconds.toFixed(1)}s ${JSON.stringify(b.usage)} ${b.note}`);
  }
  for (let i = 1; i <= RUNS; i++) {
    console.log(`\n== C @易谋自己接活 第 ${i} 遍`);
    const c = await runC(i);
    results.c.push(c);
    console.log(`  ${c.ok ? '通过' : '没通过'} ${c.seconds.toFixed(1)}s ${JSON.stringify(c.usage)} 卡片 ${JSON.stringify(c.card)} ${c.note}`);
  }
} finally {
  if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 2));
  await wipeRoute().catch(() => {});
  worker?.shutdown();
  await running.catch(() => {});
  await env.teardown();
  await setFeatureFlagPayload('advisor-runtime', {}).catch(() => {});
  await setFeatureFlag('advisor-runtime', false).catch(() => {});
  await closeApp();
}
console.log(`\nA 通过 ${results.a.filter((x) => x.ok).length}/${results.a.length}，B 通过 ${results.b.filter((x) => x.ok).length}/${results.b.length}，C 通过 ${results.c.filter((x) => x.ok).length}/${results.c.length}`);
process.exit(0);
