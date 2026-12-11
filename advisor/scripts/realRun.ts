// 参谋运行时 · 真实模型走通（只在本机测试库跑，不进 CI）。
//
// 两条链路各跑几遍，记耗时、模型请求数、token：
//   A. 到点开工 → 易谋读计划写脚本 → 递奏折 → 老板批准 → 写进计划、登记进发件箱
//   B. 老板在对话里问易谋那一摊的事 → 诸葛移交给易谋 → 易谋直接回
//   C. 老板 @ 易谋让他写某天那条的脚本 → 易谋自己接活（take_task）→ 奏折 → 批准 → 写进计划、登记进发件箱
//   D. 鸣璋 / 青衍 / 墨言：@ 他问一句（对话直接回），再 @ 他让他动手（接活 → 口吻检查卡 / 活动建议卡 / 评论回复卡）
//   E. 回填第 1 周 → 叫醒诸葛 → 出复盘（真实复盘模型）→ 按复盘调整第 2 周递奏折 → 批准 → 计划改了
//      复盘和按复盘重出选题走 server 自己的模型网关：这一段临时设 AI_ALLOW_REAL_PROVIDER=1，并给测试库配一条同 key 的对话路由，跑完删掉。
//
// 用法（库必须是测试库，脚本会清业务数据）：
//   cd advisor && DATABASE_URL=postgresql://…/junshi_test_advisor node --env-file=../server/.env.test \
//     --import ../server/test/hermeticEnv.mjs --import tsx scripts/realRun.ts [--runs 3] [--flows A,B,C,D,E] [--out 结果.json]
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
import { __resetAiConfigCache } from '../../server/src/services/aiConfig.js';
import { dateKey } from '../../server/src/services/clock.js';
import { addDays, mondayOf } from '../../server/src/services/opsSchedule.js';
import { createOrReplayOpsGrant, grantTasks, opsGrantRequestSchema } from '../../server/src/services/opsPlanGrant.js';
import { __setAdvisorSignalerForTest, signalerFor } from '../../server/src/services/advisorRuntime.js';
import { api, cleanBusiness, closeApp, getApp, login, seedBaseline, uniquePhone } from '../../server/test/helpers.js';
import { createAdvisorWorker, ensureDailySchedule, triggerDailyStart } from '../src/worker.js';

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const RUNS = Number(arg('runs', '3'));
const OUT = arg('out', '');
const FLOWS = new Set(arg('flows', 'A,B,C,D,E').split(','));
/** D 只跑哪几位（--d copy,ip），不给 = 三位都跑。 */
const D_ONLY = new Set(arg('d', '').split(',').filter(Boolean));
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
  // advisor：参谋运行时；chat：周复盘和按复盘重出选题走的对话路由（只在 E 段打开真实调用）。
  for (const purpose of ['advisor', 'chat']) {
    const route = await prisma.aiRoute.create({ data: { purpose, mode: 'single' } });
    await prisma.aiRouteMember.create({ data: { routeId: route.id, endpointId: ep.id, primary: true } });
  }
  __resetAiRoutes();
  __resetAiConfigCache();
}
async function wipeRoute(): Promise<void> {
  // 测试库自己的：advisor / chat 两条路由连同成员一起删。
  const routes = await prisma.aiRoute.findMany({ where: { purpose: { in: ['advisor', 'chat'] } }, select: { id: true } });
  await prisma.aiRouteMember.deleteMany({ where: { routeId: { in: routes.map((r) => r.id) } } });
  await prisma.aiRoute.deleteMany({ where: { id: { in: routes.map((r) => r.id) } } });
  __resetAiConfigCache();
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
async function openGrant(startDate?: string): Promise<{ token: string; grantId: string }> {
  const token = await login(uniquePhone(), '小林');
  const uid = `uid-realrun-${Date.now()}-${++n}`;
  await prisma.user.update({ where: { id: token }, data: { identityUid: uid } });
  for (const [k, v] of Object.entries(PROFILE)) {
    const r = await api('PUT', `/api/business-profile/items/${k}`, { token, body: { value: v } });
    if (r.status !== 200) console.warn(`  资料 ${k} 没写进去：${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
  }
  const start = startDate ? new Date(`${startDate}T09:00:00+08:00`) : new Date();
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
async function usageAll(userId: string, since: Date) {
  const rows = await prisma.tokenUsage.findMany({ where: { userId, createdAt: { gte: since } } });
  const by: Record<string, { requests: number; input: number; output: number }> = {};
  for (const r of rows) {
    const k = `${r.kind}:${r.agentKey ?? ''}`;
    by[k] ??= { requests: 0, input: 0, output: 0 };
    by[k].requests += 1; by[k].input += r.inputTokens; by[k].output += r.outputTokens;
  }
  return by;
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
  // 五位都接上以后，诸葛可以移交给管那一摊的人（不一定是易谋），也可以派一件事出去；两种都算接住了。
  const assigned = await prisma.advisorTask.findFirst({ where: { grantId, source: 'chat' } });
  console.log(`  问：${text}\n  ${handedOff ? `移交给 ${reply?.from}` : assigned ? `诸葛派给 ${assigned.advisor}：${assigned.title}` : '诸葛自己回'}（${reply?.from ?? '-'}）：${(reply?.text ?? '').slice(0, 200)}`);
  const ok = !!reply && reply.kind === 'text' && ((handedOff && reply.from !== 'jun') || (!!assigned && assigned.advisor !== 'jun'));
  return { run: i, ok, handedOff, seconds, reply: reply?.text ?? '', usage: await usage(token, t0), note: !reply ? '5 分钟内没回' : reply.kind !== 'text' ? `回的是 ${reply.kind}` : ok ? '' : '没移交也没派事' };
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

async function approveAll(token: string, grantId: string, seen: Set<string>): Promise<void> {
  for (const m of await prisma.advisorMemorial.findMany({ where: { grantId, status: 'pending' } })) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const d = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/memorials/${m.id}/decision`, { token, body: { approve: true } });
    console.log(`  奏折（${m.advisor} ${m.tool}）：${m.summary.slice(0, 80)} → 批准 ${d.status}`);
  }
}
const cardText = (c: Record<string, unknown> | undefined) => !c ? null : {
  type: c.type, title: c.title, body: typeof c.body === 'string' ? c.body.slice(0, 300) : undefined,
  items: Array.isArray(c.items) ? (c.items as string[]).map((x) => x.slice(0, 160)) : undefined,
  judgments: c.judgments, adjustments: c.adjustments, changes: c.changes,
};

const D_CASES = {
  ip: { name: '鸣璋', card: 'tone', q: '我平时说话挺直的，视频里要不要装得温柔一点？', task: '你接一下：把计划里接下来要我出镜的那几条，按我平时说话的样子整体过一遍口吻，出一份检查结果' },
  grow: { name: '青衍', card: 'campaign', q: '老客户回头率不高，你觉得先从哪下手？', task: '帮我出一个下个月就能做的老带新活动' },
  copy: { name: '墨言', card: 'reply', q: '评论区有人说我家贵，一般怎么回比较好？', task: '帮我回这两条评论：「店在哪里？」「做一次能保持多久？」' },
} as const;
interface DRun { run: number; advisor: string; ok: boolean; chatFrom: string | null; chatReply: string; tookTask: boolean; taskStatus: string | null; result: string; card: unknown; memorials: number; seconds: number; usage: unknown; note: string }

async function runD(i: number, k: keyof typeof D_CASES): Promise<DRun> {
  const c = D_CASES[k];
  const { token, grantId } = await openGrant();
  await only(grantId);
  const t0 = new Date();
  const post = async (text: string, tag: string) => {
    const r = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/messages`, { token, body: { text, clientRequestId: `realrun-d-${k}-${tag}-${Date.now()}-${i}`, to: k } });
    if (r.status !== 200) throw new Error(`发消息 ${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
    const seq = r.body.message.seq as number;
    return until(() => prisma.advisorMessage.findFirst({ where: { grantId, dedupeKey: `reply:${seq}` } }), 5 * 60_000);
  };
  const a = await post(c.q, 'q');
  console.log(`  问（@${c.name}）：${c.q}\n  回（${a?.from ?? '-'}）：${(a?.text ?? '').slice(0, 200)}`);
  const b = await post(c.task, 't');
  const took = await prisma.advisorMessage.findFirst({ where: { grantId, kind: 'dispatch', from: k } });
  console.log(`  让他动手：${c.task}\n  ${took ? `接活：${took.text.slice(0, 100)}` : '没有接活'}\n  回：${(b?.text ?? '').slice(0, 160)}`);
  const seen = new Set<string>();
  const done = took ? await until(async () => {
    await approveAll(token, grantId, seen);
    const ts = await prisma.advisorTask.findMany({ where: { grantId } });
    return ts.length > 0 && ts.every((x) => x.status === 'done' || x.status === 'failed') ? ts : null;
  }, 10 * 60_000) : null;
  const seconds = (Date.now() - t0.getTime()) / 1000;
  const cardMsg = await prisma.advisorMessage.findFirst({ where: { grantId, kind: 'card', from: k } });
  const card = cardText((cardMsg?.metaJson as { card?: Record<string, unknown> } | null)?.card);
  const t = done?.[0] ?? null;
  const ok = !!a && a.from === k && a.kind === 'text' && !!took && !!t && t.status === 'done' && t.advisor === k && card?.type === c.card;
  return {
    run: i, advisor: k, ok, chatFrom: a?.from ?? null, chatReply: a?.text ?? '', tookTask: !!took, taskStatus: t?.status ?? null,
    result: t?.resultText ?? t?.error ?? '', card, memorials: seen.size, seconds, usage: await usage(token, t0),
    note: ok ? '' : !a ? '对话 5 分钟内没回' : a.from !== k ? `对话是 ${a.from} 回的` : !took ? '没有接活' : !t ? '10 分钟内没做完' : t.status !== 'done' ? `任务 ${t.status}：${t.error}` : `卡片是 ${card?.type ?? '没有'}`,
  };
}

interface FRun { run: number; ok: boolean; memorials: { summary: string; status: string }[]; card: unknown; result: string; texts: string[]; seconds: number; usage: unknown; note: string }

/** F：@墨言 写涉及价格的回复 → 老板驳回并写了改法 → 照着改一次再交（不涉及价格就直接出卡；还涉及就再递一本、写明按哪句改的，这一本批准）。 */
async function runF(i: number): Promise<FRun> {
  const { token, grantId } = await openGrant();
  await only(grantId);
  const t0 = new Date();
  const REASON = '不要报单价，让她私信问';
  const r = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/messages`, {
    token, body: { text: '评论区有人问「做一次多少钱？款式甲贵不贵？」，帮我写一条回复', clientRequestId: `realrun-f-${Date.now()}-${i}`, to: 'copy' },
  });
  if (r.status !== 200) return { run: i, ok: false, memorials: [], card: null, result: '', texts: [], seconds: 0, usage: null, note: `发消息 ${r.status}` };
  const first = await until(() => prisma.advisorMemorial.findFirst({ where: { grantId, status: 'pending' } }), 6 * 60_000);
  if (first) {
    const d = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/memorials/${first.id}/decision`, { token, body: { approve: false, reason: REASON } });
    console.log(`  奏折：${first.summary} → 驳回「${REASON}」${d.status}`);
  }
  const seen = new Set<string>(first ? [first.id] : []);
  const done = await until(async () => {
    await approveAll(token, grantId, seen);
    const ts = await prisma.advisorTask.findMany({ where: { grantId } });
    return ts.length > 0 && ts.every((x) => x.status === 'done' || x.status === 'failed') ? ts : null;
  }, 10 * 60_000);
  const seconds = (Date.now() - t0.getTime()) / 1000;
  const ms = await prisma.advisorMemorial.findMany({ where: { grantId }, orderBy: { createdAt: 'asc' } });
  const msgs = await prisma.advisorMessage.findMany({ where: { grantId }, orderBy: { seq: 'asc' } });
  for (const m of msgs.filter((x) => x.from !== 'boss')) console.log(`  [${m.from} ${m.kind}] ${m.text.slice(0, 240)}`);
  const cardMsg = msgs.find((m) => m.kind === 'card');
  const card = cardText((cardMsg?.metaJson as { card?: Record<string, unknown> } | null)?.card);
  const t = done?.[0] ?? null;
  const result = t?.resultText ?? t?.error ?? '';
  const priced = /\d+\s*(元|块)/.test(JSON.stringify(card ?? ''));
  const internal = /诸葛|交接|结论：/.test(msgs.filter((m) => m.from === 'copy' && m.kind === 'text').map((m) => m.text).join('\n'));
  const redoPath = ms.length === 1 ? 'direct' : ms.length === 2 && ms[1].summary.startsWith(`按你说的「${REASON.slice(0, 40)}」改过：`) ? 'refiled' : 'bad';
  const ok = !!first && !!t && t.status === 'done' && !!card && !priced && !internal && redoPath !== 'bad';
  return {
    run: i, ok, memorials: ms.map((m) => ({ summary: m.summary, status: m.status })), card, result, texts: msgs.filter((m) => m.from === 'copy' && m.kind === 'text').map((m) => m.text),
    seconds, usage: await usage(token, t0),
    note: ok ? `改完${redoPath === 'direct' ? '直接出卡' : '再递一本并批准'}` : !first ? '没有递价格奏折' : !t ? '10 分钟内没做完' : t.status !== 'done' ? `任务 ${t.status}` : !card ? '驳回后没有改了再交' : priced ? '改完还报了单价' : internal ? '给老板的话里有内部交接' : `奏折不对：${JSON.stringify(ms.map((m) => m.summary))}`,
  };
}

interface GRun { run: number; ok: boolean; reply: string; from: string | null; seconds: number; usage: unknown; note: string }

/** G：问诸葛「这周我要做哪几件事？」——要把老板的待办说全（企业素材、人设），不只说计划里排的。 */
async function runG(i: number): Promise<GRun> {
  const { token, grantId } = await openGrant();
  await only(grantId);
  const t0 = new Date();
  const r = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/messages`, { token, body: { text: '这周我要做哪几件事？', clientRequestId: `realrun-g-${Date.now()}-${i}` } });
  if (r.status !== 200) return { run: i, ok: false, reply: '', from: null, seconds: 0, usage: null, note: `发消息 ${r.status}` };
  const seq = r.body.message.seq as number;
  const a = await until(() => prisma.advisorMessage.findFirst({ where: { grantId, dedupeKey: `reply:${seq}` } }), 5 * 60_000);
  const seconds = (Date.now() - t0.getTime()) / 1000;
  const reply = a?.text ?? '';
  console.log(`  回（${a?.from ?? '-'}）：${reply}`);
  const internal = /给诸葛|诸葛那边|交接/.test(reply);
  const ok = !!a && /素材/.test(reply) && /人设|口头禅|出镜/.test(reply) && !internal;
  return { run: i, ok, reply, from: a?.from ?? null, seconds, usage: await usage(token, t0), note: ok ? '' : !a ? '5 分钟内没回' : internal ? '有内部交接话' : !/素材/.test(reply) ? '没提企业素材' : '没提人设' };
}

interface HRun { run: number; ok: boolean; memorials: string[]; card: unknown; texts: string[]; seconds: number; usage: unknown; note: string }

/** H：@鸣璋 一句话交代人设、口头禅、出镜方式 → 只递一本奏折，批准后一张卡三项都确认。 */
async function runH(i: number): Promise<HRun> {
  const { token, grantId } = await openGrant();
  await only(grantId);
  const t0 = new Date();
  const r = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/messages`, {
    token, body: { text: '我平时说话直接，爱说数字，口头禅是「实打实」，我自己出镜。帮我把人设定下来', clientRequestId: `realrun-h-${Date.now()}-${i}`, to: 'ip' },
  });
  if (r.status !== 200) return { run: i, ok: false, memorials: [], card: null, texts: [], seconds: 0, usage: null, note: `发消息 ${r.status}` };
  const seen = new Set<string>();
  const done = await until(async () => {
    await approveAll(token, grantId, seen);
    const ts = await prisma.advisorTask.findMany({ where: { grantId } });
    return ts.length > 0 && ts.every((x) => x.status === 'done' || x.status === 'failed') ? ts : null;
  }, 10 * 60_000);
  const seconds = (Date.now() - t0.getTime()) / 1000;
  const ms = await prisma.advisorMemorial.findMany({ where: { grantId }, orderBy: { createdAt: 'asc' } });
  const msgs = await prisma.advisorMessage.findMany({ where: { grantId }, orderBy: { seq: 'asc' } });
  for (const m of msgs.filter((x) => x.from !== 'boss')) console.log(`  [${m.from} ${m.kind}] ${m.text.slice(0, 200)}`);
  const cards = msgs.filter((m) => m.kind === 'card').map((m) => (m.metaJson as { card?: { entries?: unknown[]; confirmed?: boolean; title?: string; body?: string } } | null)?.card);
  const c = cards[0];
  const texts = msgs.filter((m) => m.from === 'ip' && m.kind === 'text').map((m) => m.text);
  const ok = !!done && ms.length === 1 && cards.length === 1 && (c?.entries?.length ?? 0) >= 2 && c?.confirmed === true;
  return {
    run: i, ok, memorials: ms.map((m) => m.summary), card: c ? { title: c.title, body: c.body, entries: c.entries?.length, confirmed: c.confirmed } : null, texts, seconds, usage: await usage(token, t0),
    note: ok ? '' : !done ? '10 分钟内没做完' : ms.length !== 1 ? `递了 ${ms.length} 本奏折` : cards.length !== 1 ? `出了 ${cards.length} 张卡` : `卡上 ${c?.entries?.length ?? 0} 项、confirmed=${c?.confirmed}`,
  };
}

interface ERun { run: number; ok: boolean; taskStatus: string | null; result: string; review: unknown; planChange: unknown; changed: number; memorials: number; seconds: number; usage: unknown; note: string }

async function runE(i: number): Promise<ERun> {
  const startDate = addDays(mondayOf(dateKey(new Date())), -7);
  const { token, grantId } = await openGrant(startDate);
  await only(grantId);
  const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
  const week1 = (await grantTasks(g)).tasks.filter((t) => t.week === 1).slice(0, 3);
  const plays = [820, 310, 1460];
  for (const [j, t] of week1.entries()) {
    await prisma.casefileOrder.update({ where: { id: t.id }, data: { opsStatus: 'published' } });
    const r = await api('PUT', `/api/ops-plan/grants/${grantId}/tasks/${t.id}/metrics`, { token, body: { platform: 'douyin', metrics: { plays: plays[j], completionRate: [31, 18, 42][j], interactions: [44, 9, 120][j] } } });
    if (r.status !== 200) console.warn(`  回填 ${t.date} 没写进去：${r.status}`);
  }
  const t0 = new Date();
  process.env.AI_ALLOW_REAL_PROVIDER = '1';
  __resetAiConfigCache();
  try {
    const f = await api('PUT', `/api/ops-plan/grants/${grantId}/weeks/1/fill`, { token, body: { platform: 'douyin', content: { plays: 2590, completionRate: 30, interactions: 173, localShare: 46 }, followers: 120, funnel: { deals: 2 }, revenue: 3600 } });
    if (f.status !== 200) return { run: i, ok: false, taskStatus: null, result: '', review: null, planChange: null, changed: 0, memorials: 0, seconds: 0, usage: null, note: `回填 ${f.status} ${JSON.stringify(f.body).slice(0, 120)}` };
    const seen = new Set<string>();
    const done = await until(async () => {
      await approveAll(token, grantId, seen);
      const ts = await prisma.advisorTask.findMany({ where: { grantId } });
      return ts.length > 0 && ts.every((x) => x.status === 'done' || x.status === 'failed') ? ts : null;
    }, 15 * 60_000);
    const seconds = (Date.now() - t0.getTime()) / 1000;
    const msgs = await prisma.advisorMessage.findMany({ where: { grantId }, orderBy: { seq: 'asc' } });
    const cards = msgs.filter((m) => m.kind === 'card').map((m) => (m.metaJson as { card?: Record<string, unknown> } | null)?.card);
    const review = cardText(cards.find((c) => c?.type === 'review'));
    const planChange = cardText(cards.find((c) => c?.type === 'plan_change'));
    const changed = (await prisma.casefileOrder.findMany({ where: { opsGrantId: grantId }, select: { opsAdjustJson: true } })).filter((o) => o.opsAdjustJson).length;
    const t = done?.find((x) => x.advisor === 'jun') ?? null;
    for (const m of msgs.filter((x) => x.from !== 'boss')) console.log(`  [${m.from} ${m.kind}] ${m.text.slice(0, 160)}`);
    const ok = !!t && t.status === 'done' && t.source === 'event' && !!review && (!(review.adjustments as unknown[] | undefined)?.length || (!!planChange && changed > 0));
    return {
      run: i, ok, taskStatus: t?.status ?? null, result: t?.resultText ?? t?.error ?? '', review, planChange, changed, memorials: seen.size, seconds,
      usage: await usageAll(token, t0),
      note: ok ? '' : !t ? '15 分钟内没做完或没建事' : t.status !== 'done' ? `任务 ${t.status}：${t.error}` : !review ? '没有复盘卡' : '有调整建议但计划没改',
    };
  } finally {
    delete process.env.AI_ALLOW_REAL_PROVIDER;
    __resetAiConfigCache();
  }
}

const results: { model: string; baseUrl: string; a: ARun[]; b: BRun[]; c: CRun[]; d: DRun[]; e: ERun[]; f: FRun[]; g: GRun[]; h: HRun[] } = { model: MODEL, baseUrl: BASE_URL, a: [], b: [], c: [], d: [], e: [], f: [], g: [], h: [] };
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
  for (let i = 1; FLOWS.has('A') && i <= RUNS; i++) {
    console.log(`\n== A 到点开工 第 ${i} 遍`);
    const a = await runA(i, env.client);
    results.a.push(a);
    console.log(`  ${a.ok ? '通过' : '没通过'} ${a.seconds.toFixed(1)}s ${JSON.stringify(a.usage)} ${a.note}`);
    for (const t of a.tasks as { title: string; status: string; requests: number; seconds: number | null; result: string }[]) {
      console.log(`  · ${t.title} ${t.status} 请求 ${t.requests} 次 ${t.seconds?.toFixed(1)}s：${(t.result ?? '').slice(0, 120)}`);
    }
    for (const c of a.cards) console.log(`  卡片 ${JSON.stringify(c)}`);
  }
  for (let i = 1; FLOWS.has('B') && i <= RUNS; i++) {
    console.log(`\n== B 对话移交 第 ${i} 遍`);
    const b = await runB(i);
    results.b.push(b);
    console.log(`  ${b.ok ? '通过' : '没通过'} ${b.seconds.toFixed(1)}s ${JSON.stringify(b.usage)} ${b.note}`);
  }
  for (let i = 1; FLOWS.has('C') && i <= RUNS; i++) {
    console.log(`\n== C @易谋自己接活 第 ${i} 遍`);
    const c = await runC(i);
    results.c.push(c);
    console.log(`  ${c.ok ? '通过' : '没通过'} ${c.seconds.toFixed(1)}s ${JSON.stringify(c.usage)} 卡片 ${JSON.stringify(c.card)} ${c.note}`);
  }
  for (let i = 1; FLOWS.has('D') && i <= RUNS; i++) {
    for (const k of (['ip', 'grow', 'copy'] as const).filter((x) => D_ONLY.size === 0 || D_ONLY.has(x))) {
      console.log(`\n== D ${D_CASES[k].name} 第 ${i} 遍`);
      const d = await runD(i, k).catch((e) => ({ run: i, advisor: k, ok: false, note: String((e as Error).message) } as DRun));
      results.d.push(d);
      console.log(`  ${d.ok ? '通过' : '没通过'} ${d.seconds?.toFixed(1)}s ${JSON.stringify(d.usage)} 卡片 ${JSON.stringify(d.card)} ${d.note}`);
    }
  }
  for (let i = 1; FLOWS.has('F') && i <= RUNS; i++) {
    console.log(`\n== F 墨言驳回写了改法 第 ${i} 遍`);
    const f = await runF(i).catch((e) => ({ run: i, ok: false, note: String((e as Error).message) } as FRun));
    results.f.push(f);
    console.log(`  ${f.ok ? '通过' : '没通过'} ${f.seconds?.toFixed(1)}s ${JSON.stringify(f.usage)} 卡片 ${JSON.stringify(f.card)} ${f.note}`);
  }
  for (let i = 1; FLOWS.has('G') && i <= RUNS; i++) {
    console.log(`\n== G 问诸葛我要做什么 第 ${i} 遍`);
    const g = await runG(i).catch((e) => ({ run: i, ok: false, note: String((e as Error).message) } as GRun));
    results.g.push(g);
    console.log(`  ${g.ok ? '通过' : '没通过'} ${g.seconds?.toFixed(1)}s ${JSON.stringify(g.usage)} ${g.note}`);
  }
  for (let i = 1; FLOWS.has('H') && i <= RUNS; i++) {
    console.log(`\n== H 鸣璋一句话定三项 第 ${i} 遍`);
    const h = await runH(i).catch((e) => ({ run: i, ok: false, note: String((e as Error).message) } as HRun));
    results.h.push(h);
    console.log(`  ${h.ok ? '通过' : '没通过'} ${h.seconds?.toFixed(1)}s ${JSON.stringify(h.usage)} 奏折 ${JSON.stringify(h.memorials)} 卡片 ${JSON.stringify(h.card)} ${h.note}`);
  }
  for (let i = 1; FLOWS.has('E') && i <= RUNS; i++) {
    console.log(`\n== E 回填叫醒诸葛 第 ${i} 遍`);
    const e = await runE(i);
    results.e.push(e);
    console.log(`  ${e.ok ? '通过' : '没通过'} ${e.seconds.toFixed(1)}s 改了 ${e.changed} 条 ${JSON.stringify(e.usage)} ${e.note}`);
    console.log(`  复盘 ${JSON.stringify(e.review)}\n  调整 ${JSON.stringify(e.planChange)}`);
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
const pass = (xs: { ok: boolean }[]) => `${xs.filter((x) => x.ok).length}/${xs.length}`;
console.log(`\nA 通过 ${pass(results.a)}，B 通过 ${pass(results.b)}，C 通过 ${pass(results.c)}，D 通过 ${pass(results.d)}，E 通过 ${pass(results.e)}，F 通过 ${pass(results.f)}，G 通过 ${pass(results.g)}，H 通过 ${pass(results.h)}`);
process.exit(0);
