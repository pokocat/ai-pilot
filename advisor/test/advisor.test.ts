// 参谋运行时：假模型 + 本地 Temporal 开发服务 + 军师测试库。
// 假模型不看「第几次被调」，只看请求里已经有哪些工具结果来决定下一步（无状态），所以重启 worker、几件事同时跑都不会乱。
// 覆盖：对话移交、@ 参谋、易谋自己接活、派活、批准、驳回（不执行、不登记）、重复批复、过期、批复信号丢了、等批时重启、干到一半重启、
// 写完没来得及返回就重试、到点开工（含暂停）、谁在干什么、模型失败显式失败、请求数上限、收费开关、名单外走老路、Temporal 连不上回明确错误码；
// 第二步：鸣璋 / 青衍 / 墨言对话和接活出卡、涉及价格的回复先问老板、回填叫醒诸葛复盘并调整下一周、名单里不跑老的定时选题、请别人看的次数上限、同时干活的上限。
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import type { Worker } from '@temporalio/worker';
import { Usage, type Model, type ModelRequest, type ModelResponse } from '@openai/agents-core';
import { prisma } from '../../server/src/db.js';
import { __clearFeatureCache, setFeatureFlag, setFeatureFlagPayload } from '../../server/src/services/featureFlag.js';
import { __resetPlanGate } from '../../server/src/services/planGate.js';
import { createOrReplayOpsGrant, grantTasks, opsGrantRequestSchema } from '../../server/src/services/opsPlanGrant.js';
import { __setAdvisorSignalerForTest, signalerFor } from '../../server/src/services/advisorRuntime.js';
import { dateKey, runWithNow } from '../../server/src/services/clock.js';
import { profileSnapshot, putChatValue } from '../../server/src/services/businessProfile.js';
import { readOnboardingState } from '../../server/src/services/bizOnboarding.js';
import { bizItemDef } from '../../server/src/data/businessProfile.js';
import { addDays, mondayOf } from '../../server/src/services/opsSchedule.js';
import { __setOpsTopicsModelForTest, scanOpsTopics, type TopicsModel } from '../../server/src/services/opsTopics.js';
import { __setOpsWeeklyModelForTest } from '../../server/src/services/opsWeekly.js';
import { recordAuxUsage, type UsageMeta } from '../../server/src/services/usage.js';
import { api, cleanBusiness, closeApp, getApp, login, seedBaseline, uniquePhone } from '../../server/test/helpers.js';
import { WORKFLOWS_PATH, advisorPlugin, createAdvisorWorker, ensureDailySchedule, triggerDailyStart } from '../src/worker.js';
import { __setAdvisorModelForTest } from '../src/model.js';
import { __failAfterWriteForTest, dropHandover, tidy } from '../src/activities.js';
import { resendUnanswered } from '../src/recovery.js';
import { replayRunning } from '../src/replayCheck.js';
import { getQuotaState } from '../../server/src/services/tokenQuota.js';
import { ingestChatImage } from '../../server/src/services/chatImage.js';
import { __setAdvisorImageObserverForTest, advisorAttachmentMaterial } from '../../server/src/services/advisorAttachments.js';

const QUEUE = 'advisor-test';
let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;
const plugin = advisorPlugin();

// 默认在本机起一个 Temporal 开发服务（createLocal）。设了 ADVISOR_TEST_TEMPORAL_ADDRESS 就连一个现成的 Temporal（比如线上同版本的 temporal-server
// 接真 PostgreSQL，见 docs/ADVISOR_RUNTIME_DEPLOYMENT.md 的验证记录），namespace 用 ADVISOR_TEST_TEMPORAL_NAMESPACE（要先建好）。
const TEST_TEMPORAL = process.env.ADVISOR_TEST_TEMPORAL_ADDRESS;
const TEST_NAMESPACE = (TEST_TEMPORAL && process.env.ADVISOR_TEST_TEMPORAL_NAMESPACE) || 'default';

async function startWorker(): Promise<void> {
  worker = await createAdvisorWorker({ connection: env.nativeConnection, client: env.client, taskQueue: QUEUE, namespace: TEST_NAMESPACE, plugin });
  running = worker.run();
}
async function restartWorker(): Promise<void> {
  worker.shutdown();
  await running;
  await startWorker();
}

// —— 假模型 ——

type Who = 'jun' | 'bian' | 'ip' | 'grow' | 'copy';
const WHO: [string, Who][] = [['你是诸葛', 'jun'], ['你是易谋', 'bian'], ['你是鸣璋', 'ip'], ['你是青衍', 'grow'], ['你是墨言', 'copy']];
type Brain = (req: ModelRequest, who: Who) => unknown[] | Promise<unknown[]>;
let brain: Brain = () => say('（没有设脚本）');
const calls: { who: Who; at: number }[] = [];
const fake: Model = {
  async getResponse(req: ModelRequest): Promise<ModelResponse> {
    const sys = String(req.systemInstructions ?? '');
    const who: Who = WHO.find(([p]) => sys.startsWith(p))?.[1] ?? 'bian';
    calls.push({ who, at: Date.now() });
    const output = await brain(req, who);
    return { usage: new Usage({ requests: 1, inputTokens: 100, outputTokens: 20, totalTokens: 120 }), output: output as ModelResponse['output'], responseId: `r${calls.length}` };
  },
  getStreamedResponse() { throw new Error('不用流式'); },
};
const say = (text: string) => [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }];
const call = (name: string, args: unknown, callId: string) => [{ type: 'function_call', callId, name, arguments: JSON.stringify(args), status: 'completed' }];
const items = (req: ModelRequest): any[] => (Array.isArray(req.input) ? req.input as any[] : [{ role: 'user', content: String(req.input) }]);
const all = (req: ModelRequest) => JSON.stringify(req.input);
let slowWriteMs = 0;
const called = (req: ModelRequest, name: string) => items(req).some((i) => i.type === 'function_call' && i.name === name);
const resultOf = (req: ModelRequest, name: string) => {
  const c = items(req).find((i) => i.type === 'function_call' && i.name === name);
  const r = c && items(req).find((i) => i.type === 'function_call_result' && i.callId === c.callId);
  return r ? JSON.stringify(r.output).replace(/\\"/g, '"') : '';
};
const orderIdIn = (req: ModelRequest) => /orderId=([A-Za-z0-9_-]+)/.exec(all(req))?.[1] ?? '';
const SCRIPT = (orderId: string) => ({
  orderId, title: '冷萃为什么要泡 12 小时', why: '老板说过冷萃是头天晚上泡、第二天早上滤，讲清楚做法让人记住店',
  points: ['泡 12 小时味道才出来', '第二天早上滤好就卖'], topics: ['冷萃', '咖啡做法'],
  shots: [
    { visual: '玻璃罐里的冷萃，晚上十点', line: '冷萃为什么要泡 12 小时？', seconds: 4, shoot: false },
    { visual: '早上过滤的特写', line: '头天晚上泡，第二天早上滤。', seconds: 8, shoot: false },
    { visual: '店门口出杯', line: '慢一点，才好喝。', seconds: 6, shoot: false },
  ],
});
/** 易谋在一件事里：先读计划，再写脚本，最后交回（交回的话里带上写脚本的结果，好核对驳回、过期时他照实说了）。 */
const bianTask = async (req: ModelRequest): Promise<unknown[]> => {
  if (!called(req, 'read_plan')) return call('read_plan', {}, 'c-plan');
  if (!called(req, 'write_script')) {
    if (slowWriteMs) await new Promise((res) => setTimeout(res, slowWriteMs));
    return call('write_script', SCRIPT(orderIdIn(req)), 'c-write');
  }
  const r = resultOf(req, 'write_script');
  return say(r.includes('"ok":true') ? '写好了《冷萃为什么要泡 12 小时》，交给制作了。' : `这条没有执行：${r.slice(0, 80)}`);
};
const bianBrain: Brain = (req, who) => (who === 'bian' ? (all(req).includes('【交接单】') ? bianTask(req) : say('开头第一句直接问冷萃为什么要泡 12 小时。')) : say('无'));

// —— 数据 ——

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
let n = 0;
/** startDate：方案从哪天开始（北京时间早上 9 点）；不给就是现在。 */
async function openGrant(startDate?: string): Promise<{ token: string; grantId: string }> {
  const token = await login(uniquePhone(), '测试老板');
  const uid = `uid-adv-${Date.now()}-${++n}`;
  await prisma.user.update({ where: { id: token }, data: { identityUid: uid } });
  const start = startDate ? new Date(`${startDate}T09:00:00+08:00`) : new Date();
  const body = {
    source: 'studio', orderNo: `ro-adv-${Date.now()}-${n}`, openingId: `opo_adv_${n}`, identityUid: uid,
    planId: 'official-90d', planKind: 'official', versionId: `opv_adv_${n}`, versionNumber: 1, planName: '官方 90 天增长方案',
    startsAt: start.toISOString(), expiresAt: new Date(start.getTime() + 90 * 86_400_000).toISOString(),
    quota: { contentCount: 78, revisionsPerItem: 2 }, content: PLAN,
  };
  const { row } = await createOrReplayOpsGrant(opsGrantRequestSchema.parse(body), body);
  assert.equal(row.status, 'active');
  return { token, grantId: row.id };
}
async function allow(grantIds: string[], extra: Record<string, unknown> = {}): Promise<void> {
  await setFeatureFlag('advisor-runtime', true);
  await setFeatureFlagPayload('advisor-runtime', { grants: grantIds, idleMinutes: 1, ...extra });
  __clearFeatureCache();
}
async function perm(grantId: string, grants: Record<string, 'auto' | 'confirm'>, cadence = 'daily', advisorKey: Who = 'bian'): Promise<void> {
  await prisma.opsAdvisorSetting.upsert({
    where: { grantId_advisorKey: { grantId, advisorKey } }, create: { grantId, advisorKey, grantsJson: grants, cadence }, update: { grantsJson: grants, cadence },
  });
}
/** 明天起、还没有选题的一条（不用拍的）。 */
async function openOrder(grantId: string): Promise<string> {
  const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
  const { tasks } = await grantTasks(g);
  const t = tasks.find((x) => x.date > dateKey(new Date()) && x.material === 'ai' && x.topicState === 'pending');
  assert.ok(t, '计划里要有一条明天起、不用拍、还没有选题的内容');
  return t.id;
}
async function until<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`等不到：${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
const messages = (grantId: string) => prisma.advisorMessage.findMany({ where: { grantId }, orderBy: { seq: 'asc' } });
const stream = async (token: string, grantId: string) => (await api('GET', `/api/ops-plan/grants/${grantId}/advisor/messages`, { token })).body;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const send = (token: string, grantId: string, text: string, crid: string, to?: string, extra: Record<string, unknown> = {}) =>
  api('POST', `/api/ops-plan/grants/${grantId}/advisor/messages`, { token, body: { text, clientRequestId: crid, ...(to ? { to } : {}), ...extra } });
const decide = (token: string, grantId: string, id: string, body: unknown) =>
  api('POST', `/api/ops-plan/grants/${grantId}/advisor/memorials/${id}/decision`, { token, body });
const pendingMemorial = (grantId: string) => until(() => prisma.advisorMemorial.findFirst({ where: { grantId, status: 'pending' } }), '奏折');
const doneTask = (grantId: string, count = 1) => until(async () => {
  const ts = await prisma.advisorTask.findMany({ where: { grantId } });
  return ts.length >= count && ts.every((t) => t.status === 'done' || t.status === 'failed') ? ts : null;
}, '任务做完');
const registered = (grantId: string) => prisma.opsPlanOutbox.count({ where: { grantId, kind: 'register' } });

/** 诸葛：老板要写脚本就派活；派完说一句；系统通知回「无」。 */
const junDispatch = (orderId: string): Brain => (req, who) => {
  if (who === 'bian') return bianBrain(req, who);
  if (all(req).includes('【系统通知')) return say('无');
  if (!called(req, 'assign_task')) {
    return call('assign_task', {
      to: 'bian', goal: '给冷萃那条写脚本', basis: '老板在对话里说要写', decided: '日期不改', deliver: `一条脚本（orderId=${orderId}）`, returnTo: '诸葛', orderId,
    }, 'c-assign');
  }
  return say('交给易谋了，他写好会自己来说。');
};

before(async () => {
  env = TEST_TEMPORAL
    ? await TestWorkflowEnvironment.createFromExistingServer({ address: TEST_TEMPORAL, namespace: TEST_NAMESPACE })
    : await TestWorkflowEnvironment.createLocal();
  process.env.ADVISOR_TASK_QUEUE = QUEUE;
  __setAdvisorSignalerForTest(signalerFor(env.client as never, QUEUE));
  __setAdvisorModelForTest(() => ({ model: fake, provider: 'test', name: 'fake-advisor' }));
  await getApp();
  await seedBaseline();
  await startWorker();
});

after(async () => {
  worker?.shutdown();
  await running;
  await env?.teardown();
  __setAdvisorSignalerForTest(null);
  __setAdvisorModelForTest(null);
  await setFeatureFlagPayload('advisor-runtime', {});
  await setFeatureFlag('advisor-runtime', false);
  await setFeatureFlag('ops-plan', false);
  await closeApp();
});

beforeEach(async () => {
  await cleanBusiness();
  process.env.TEST_DEFAULT_PLAN_NAME = '入门版';
  __resetPlanGate();
  __clearFeatureCache();
  await setFeatureFlag('ops-plan', true);
  calls.length = 0;
  slowWriteMs = 0;
  __failAfterWriteForTest(0);
  __setAdvisorImageObserverForTest(null);
  __setOpsWeeklyModelForTest(null);
  __setOpsTopicsModelForTest(null);
  brain = bianBrain;
});

/** 选题模型的假实现：给提示词里「本周任务」的每一条出一个选题（同 server 的 opsPlanSegment4 测试）。 */
let topicCalls = 0;
const okTopics: TopicsModel = async ({ user }) => {
  topicCalls += 1;
  const section = user.split('【本周任务】')[1]?.split('【上周数据】')[0] ?? '';
  const ids = [...section.matchAll(/^- (\S+?)｜/gm)].map((m) => m[1]);
  return {
    live: true, attempts: 1,
    data: { tasks: ids.map((id, i) => ({
      taskId: id, title: `调整后的选题${i}`, why: '按复盘换方向', points: ['开头报店名', '讲一件小事'], shootHint: null,
      script: { shots: [{ visual: '店门口', line: '我是滨江的楠哥', seconds: 5, shoot: false }, { visual: '手部特写', line: '', seconds: 10, shoot: false }] },
      items: [], files: [], sessions: [],
    })) },
  };
};
const cardOf = (m: { metaJson: unknown }) => (m.metaJson as { card?: { type?: string } } | null)?.card ?? null;

describe('文案收口（纯函数）', () => {
  test('去掉 Markdown 记号、破折号和「您」', () => {
    assert.equal(tidy('## 结论\n**您**好——这条先发'), '结论\n你好，这条先发');
  });
});

describe('参谋运行时', () => {
  test('对话：诸葛把易谋那一摊的问题移交给易谋，易谋直接回老板；同一条重发不再处理', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    brain = (req, who) => (who === 'jun' ? (called(req, 'transfer_to_bian') ? say('不该走到这里') : call('transfer_to_bian', {}, 'c-h')) : bianBrain(req, who));
    const r = await send(token, grantId, '周五那条的开头钩子怎么改更抓人？', 'crid-handoff-1');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.message.seq, 1);
    assert.equal(r.body.replay, false);
    const ms = await until(async () => { const m = await messages(grantId); return m.some((x) => x.dedupeKey === 'reply:1') ? m : null; }, '回复');
    assert.deepEqual(ms.map((m) => [m.seq, m.from, m.kind]), [[1, 'boss', 'text'], [2, 'jun', 'handoff'], [3, 'bian', 'text']]);
    assert.equal((ms[1].metaJson as { to?: string }).to, 'bian', '移交记下交给谁');
    assert.match(ms[2].text, /冷萃/);
    assert.equal(await prisma.advisorTask.count({ where: { grantId } }), 0, '移交不建任务');
    const again = await send(token, grantId, '周五那条的开头钩子怎么改更抓人？', 'crid-handoff-1');
    assert.equal(again.body.replay, true);
    await new Promise((res) => setTimeout(res, 1500));
    assert.equal((await messages(grantId)).length, 3, '重发不再处理');
    const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
    assert.equal(g.chatCount, 1, '重发不再记条数');
    const usage = await prisma.tokenUsage.findMany({ where: { kind: 'advisor', userId: token }, orderBy: { createdAt: 'asc' } });
    assert.deepEqual(usage.map((u) => u.agentKey), ['advisor:jun', 'advisor:bian'], '两次模型调用都记进 token_usage，记的是哪位参谋');
    const read = await api('GET', `/api/ops-plan/grants/${grantId}/advisor/messages?after=1`, { token });
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.messages.map((m: { seq: number }) => m.seq), [2, 3]);
    assert.equal(read.body.messages[0].to, 'bian');
    assert.equal(read.body.lastSeq, 3);
    assert.deepEqual(read.body.activity, [], '回完了就没有「正在输入」');
  });

  test('派活 → 奏折 → 批准：写进计划、登记给制作；同样的批复重发幂等，改判 409', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'confirm' });
    const orderId = await openOrder(grantId);
    brain = junDispatch(orderId);
    const r = await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-dispatch-1');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const m = await pendingMemorial(grantId);
    assert.equal(m.tool, 'write_script');
    const task = await prisma.advisorTask.findFirstOrThrow({ where: { grantId } });
    assert.equal(task.status, 'waiting');
    assert.equal(task.source, 'chat');
    assert.equal((task.briefJson as { deliver: string }).deliver, `一条脚本（orderId=${orderId}）`);
    assert.equal(await registered(grantId), 0, '没批之前不登记');
    const board = await api('GET', `/api/ops-plan/grants/${grantId}/advisor/tasks`, { token });
    assert.equal(board.body.tasks[0].memorials[0].status, 'pending');

    const ok = await decide(token, grantId, m.id, { approve: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.changed, true);
    const same = await decide(token, grantId, m.id, { approve: true });
    assert.equal(same.status, 200);
    assert.equal(same.body.changed, false, '同样的批复重发是幂等的');
    const flip = await decide(token, grantId, m.id, { approve: false, reason: '算了' });
    assert.equal(flip.status, 409);
    assert.equal(flip.body.code, 'MEMORIAL_DECIDED');

    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    const order = await prisma.casefileOrder.findUniqueOrThrow({ where: { id: orderId } });
    assert.equal((order.opsTopicJson as { title: string }).title, '冷萃为什么要泡 12 小时');
    assert.ok(await registered(grantId) >= 1, '写好就登记进发件箱');
    const ms = await messages(grantId);
    const kinds = ms.map((x) => `${x.from}:${x.kind}`);
    for (const k of ['boss:text', 'jun:dispatch', 'jun:text', 'bian:memorial', 'bian:card', 'bian:text']) assert.ok(kinds.includes(k), `消息流里要有 ${k}：${kinds.join(',')}`);
    assert.equal(ms.filter((x) => x.kind === 'card').length, 1, '结果卡只写一次');
    assert.ok(ms.every((x) => x.kind !== 'decision' && x.kind !== 'status'), '批复不另写消息，也没有状态行');
    assert.deepEqual(ms.map((x) => x.seq), ms.map((_, i) => i + 1), '序号从 1 连续');
    const view = await stream(token, grantId);
    const mem = view.messages.find((x: { kind: string }) => x.kind === 'memorial');
    assert.equal(mem.memorial.status, 'approved', '奏折在原处带出最新状态');
    assert.equal(mem.memorial.card.type, 'script', '结果卡带种类');
    assert.deepEqual(mem.memorial.seconds, [], '附议这一步不做，留空');
    assert.equal(view.messages.find((x: { kind: string }) => x.kind === 'card').card.type, 'script');
    assert.ok(mem.memorial.decidedAt);
    assert.equal(view.messages.find((x: { kind: string }) => x.kind === 'dispatch').to, 'bian');
    assert.deepEqual(view.activity, []);
    const after = await prisma.advisorTask.findUniqueOrThrow({ where: { id: t.id } });
    assert.equal(after.requests, 3, '这件事发给模型 3 次：读计划、写脚本、交回');
    await new Promise((res) => setTimeout(res, 1000));
    assert.equal(await prisma.tokenUsage.count({ where: { kind: 'advisor', userId: token } }), 5, '做完不再问诸葛：诸葛 2 次 + 易谋 3 次');
  });

  test('驳回：不执行、不登记，易谋照实交回原因；原因超过 60 字拒收', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'confirm' });
    const orderId = await openOrder(grantId);
    brain = junDispatch(orderId);
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-reject-1');
    const m = await pendingMemorial(grantId);
    const long = await decide(token, grantId, m.id, { approve: false, reason: '长'.repeat(61) });
    assert.equal(long.status, 400);
    const no = await decide(token, grantId, m.id, { approve: false, reason: '这周先不发干货' });
    assert.equal(no.status, 200, JSON.stringify(no.body));
    await doneTask(grantId);
    const order = await prisma.casefileOrder.findUniqueOrThrow({ where: { id: orderId } });
    assert.equal(order.opsTopicJson, null, '驳回不写选题');
    assert.equal(await registered(grantId), 0, '驳回不登记制作');
    const memorial = await prisma.advisorMemorial.findUniqueOrThrow({ where: { id: m.id } });
    assert.equal(memorial.status, 'rejected');
    assert.equal(memorial.reason, '这周先不发干货');
    const ms = await messages(grantId);
    assert.equal(ms.filter((x) => x.kind === 'card').length, 0);
    assert.match(ms.find((x) => x.dedupeKey === `result:${memorial.taskId}`)!.text, /没有执行/);
    const mem = (await stream(token, grantId)).messages.find((x: { kind: string }) => x.kind === 'memorial');
    assert.equal(mem.memorial.status, 'rejected');
    assert.equal(mem.memorial.reason, '这周先不发干货');
  });

  test('收尾话去掉参谋之间的交接小句，其余原样', () => {
    assert.equal(dropHandover('回复卡已交，请她私信说想法；卡片已送到诸葛那里。'), '回复卡已交，请她私信说想法。');
    assert.equal(dropHandover('两条回复已出，一长一短。诸葛那边可以收了。'), '两条回复已出，一长一短。');
    assert.equal(dropHandover('回复没交上去，老板没批。\n\n给诸葛的结论：这条没交付，方向和老板的意思有差。'), '回复没交上去，老板没批。\n\n方向和老板的意思有差。');
    assert.equal(dropHandover('写好了 12-13《冷萃》，脚本已写进计划。'), '写好了 12-13《冷萃》，脚本已写进计划。');
    assert.equal(dropHandover('交给诸葛。'), '交给诸葛。', '去完是空的就保留原文');
  });

  test('驳回写了改法：参谋照着改一次再交（不涉及要批的就直接出卡，还涉及就再递一本并写明按哪句改的）；最多一次；没写原因不重做', async () => {
    const priced = { replies: [{ comment: '多少钱一杯？', reply: '冷萃 19 元，周六第二杯半价' }] };
    const fixed = { replies: [{ comment: '多少钱一杯？', reply: '起订 20 杯，具体私信我' }] };
    const stillPriced = { replies: [{ comment: '多少钱一杯？', reply: '单杯 88 元起，私信我细说' }] };
    // 重做那一遍只看具体的数和优惠承诺：只出现「价格」一类的词、模型自己标了 aboutPrice 也直接出卡。
    const priceWordOnly = { replies: [{ comment: '多少钱一杯？', reply: '价格私信我，贵不贵看你要多少' }], aboutPrice: true };
    const lastOut = (req: ModelRequest) => { const r = items(req).filter((i) => i.type === 'function_call_result').pop(); return r ? JSON.stringify(r.output) : ''; };
    const copyBrain = (redo: unknown): Brain => (req, who) => {
      if (who !== 'copy') return say('无');
      if (all(req).includes('【交接单】')) {
        const n = items(req).filter((i) => i.type === 'function_call' && i.name === 'write_replies').length;
        if (n === 0) return call('write_replies', priced, 'c-p1');
        if (n === 1 && lastOut(req).includes('照着改一次')) return call('write_replies', redo, 'c-p2');
        if (n === 2 && lastOut(req).includes('照着改一次')) return call('write_replies', fixed, 'c-p3');
        return say('这条回复没交上去，按你说的不报价。');
      }
      return called(req, 'take_task') ? say('接了。') : call('take_task', { goal: '回评论', basis: '多少钱一杯？', decided: '没有', deliver: '回复', returnTo: '老板' }, 'c-take');
    };
    const cards = async (grantId: string) => (await messages(grantId)).filter((x) => x.kind === 'card');

    // 1) 写了改法，改完不涉及价格：直接出卡，只递过一本
    {
      const { token, grantId } = await openGrant();
      await allow([grantId]);
      brain = copyBrain(fixed);
      await send(token, grantId, '帮我回这条评论：多少钱一杯？', 'crid-redo-1', 'copy');
      const m = await pendingMemorial(grantId);
      assert.equal((await decide(token, grantId, m.id, { approve: false, reason: '不要报单价，只说起订量，让他私信' })).status, 200);
      const [t] = await doneTask(grantId);
      assert.equal(t.status, 'done');
      assert.equal(await prisma.advisorMemorial.count({ where: { grantId } }), 1);
      const cs = await cards(grantId);
      assert.equal(cs.length, 1, '改完直接出卡');
      assert.match(JSON.stringify(cardOf(cs[0])), /起订 20 杯/);
    }
    // 2) 改完还涉及价格：再递一本，摘要写明按哪句改的；再驳回就不再改（最多一次）
    {
      const { token, grantId } = await openGrant();
      await allow([grantId]);
      brain = copyBrain(stillPriced);
      await send(token, grantId, '帮我回这条评论：多少钱一杯？', 'crid-redo-2', 'copy');
      const m1 = await pendingMemorial(grantId);
      assert.equal((await decide(token, grantId, m1.id, { approve: false, reason: '不要报单价' })).status, 200);
      const m2 = await until(() => prisma.advisorMemorial.findFirst({ where: { grantId, status: 'pending', id: { not: m1.id } } }), '第二本奏折');
      assert.match(m2.summary, /^按你说的「不要报单价」改过：/);
      assert.equal((await decide(token, grantId, m2.id, { approve: false, reason: '还是有单价' })).status, 200);
      await doneTask(grantId);
      assert.equal(await prisma.advisorMemorial.count({ where: { grantId } }), 2, '第二次驳回后不再改');
      assert.equal((await cards(grantId)).length, 0);
    }
    // 2b) 改完只说「价格私信我」：没有数、没有承诺，直接出卡，不再递第二本
    {
      const { token, grantId } = await openGrant();
      await allow([grantId]);
      brain = copyBrain(priceWordOnly);
      await send(token, grantId, '帮我回这条评论：多少钱一杯？', 'crid-redo-2b', 'copy');
      const m = await pendingMemorial(grantId);
      assert.equal((await decide(token, grantId, m.id, { approve: false, reason: '不要报单价，让他私信' })).status, 200);
      await doneTask(grantId);
      assert.equal(await prisma.advisorMemorial.count({ where: { grantId } }), 1, '只说价格私信的不再递');
      const cs = await cards(grantId);
      assert.equal(cs.length, 1);
      assert.match(JSON.stringify(cardOf(cs[0])), /价格私信我/);
    }
    // 3) 没写原因：不重做
    {
      const { token, grantId } = await openGrant();
      await allow([grantId]);
      brain = copyBrain(fixed);
      await send(token, grantId, '帮我回这条评论：多少钱一杯？', 'crid-redo-3', 'copy');
      const m = await pendingMemorial(grantId);
      assert.equal((await decide(token, grantId, m.id, { approve: false })).status, 200);
      await doneTask(grantId);
      assert.equal(await prisma.advisorMemorial.count({ where: { grantId } }), 1);
      assert.equal((await cards(grantId)).length, 0);
    }
  });

  test('发布闸门：在跑的流程（等批的任务、闲着的对话）用同一份流程代码重放都通过；换成不兼容的流程代码重放报错', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'confirm' });
    const orderId = await openOrder(grantId);
    brain = junDispatch(orderId);
    assert.equal((await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-replay-1')).status, 200);
    const m = await pendingMemorial(grantId);
    await until(async () => (await prisma.advisorTask.findFirst({ where: { grantId, status: 'waiting' } })), '任务在等批');
    const same = await replayRunning(env.client as never, { workflowsPath: WORKFLOWS_PATH });
    assert.ok(same.replay_checked >= 2, `至少重放了等批的任务和对话：${JSON.stringify(same)}`);
    assert.deepEqual(same.failed, []);
    const bad = await replayRunning(env.client as never, { workflowsPath: fileURLToPath(new URL('./fixtures/incompatibleWorkflows.ts', import.meta.url)) });
    assert.equal(bad.failed.length, bad.replay_checked, '不兼容的流程代码，每条都重放失败');
    assert.ok(bad.failed.some((f) => f.workflowId === m.workflowId));
    assert.equal((await decide(token, grantId, m.id, { approve: true })).status, 200);
    await doneTask(grantId);
  });

  test('过期：到期没批标过期、不执行；过期后再批 409', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId], { approvalHours: 0.001 }); // 3.6 秒
    await perm(grantId, { produce_scripts: 'confirm' });
    const orderId = await openOrder(grantId);
    brain = junDispatch(orderId);
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-expire-1');
    const m = await pendingMemorial(grantId);
    const before = await stream(token, grantId);
    await doneTask(grantId);
    // 到期是流程自己标的，页面没动过：按 changedSince 轮询能拿到这条奏折变成了过期。
    const after = (await api('GET', `/api/ops-plan/grants/${grantId}/advisor/messages?after=${before.lastSeq}&changedSince=${before.rev}`, { token })).body;
    assert.ok(after.rev > before.rev, '到期记一个变更号');
    const upd = after.updated.find((x: { kind: string }) => x.kind === 'memorial');
    assert.equal(upd?.memorial?.status, 'expired', JSON.stringify(after.updated));
    const memorial = await prisma.advisorMemorial.findUniqueOrThrow({ where: { id: m.id } });
    assert.equal(memorial.status, 'expired');
    const late = await decide(token, grantId, m.id, { approve: true });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, 'MEMORIAL_EXPIRED');
    assert.equal((await prisma.casefileOrder.findUniqueOrThrow({ where: { id: orderId } })).opsTopicJson, null);
    assert.equal(await registered(grantId), 0);
    assert.equal((await stream(token, grantId)).messages.find((x: { kind: string }) => x.kind === 'memorial').memorial.status, 'expired', '过期记在奏折上，不另写消息');
  });

  test('等批时重启 worker：批了照常接着做，做过的模型调用不重做', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'confirm' });
    const orderId = await openOrder(grantId);
    brain = junDispatch(orderId);
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-restart-1');
    const m = await pendingMemorial(grantId);
    const before = calls.filter((c) => c.who === 'bian').length;
    assert.equal(before, 2);
    await restartWorker();
    const ok = await decide(token, grantId, m.id, { approve: true });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    assert.equal(calls.filter((c) => c.who === 'bian').length, 3, '重启后只多了批准之后那一次');
    assert.equal((await messages(grantId)).filter((x) => x.kind === 'card').length, 1);
  });

  test('干到一半重启 worker：做完的步骤不重做，结果卡只写一次', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'auto' });
    const orderId = await openOrder(grantId);
    let slowHit = false;
    const base = junDispatch(orderId);
    brain = async (req, who) => {
      if (who === 'bian' && all(req).includes('【交接单】') && called(req, 'read_plan') && !called(req, 'write_script') && !slowHit) {
        slowHit = true;
        await new Promise((res) => setTimeout(res, 3000));
      }
      return base(req, who);
    };
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-midrun-1');
    await until(async () => slowHit || null, '易谋写到一半');
    await restartWorker();
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    const bianCalls = calls.filter((c) => c.who === 'bian').length;
    assert.ok(bianCalls >= 3 && bianCalls <= 4, `正在进行的那一次最多重发一次，做完的不重做（实际 ${bianCalls}）`);
    const ms = await messages(grantId);
    assert.equal(ms.filter((x) => x.kind === 'card').length, 1);
    assert.equal(ms.filter((x) => x.kind === 'memorial').length, 0, '直接做的不递奏折');
    assert.equal((await prisma.casefileOrder.findUniqueOrThrow({ where: { id: orderId } })).opsTopicJson !== null, true);
  });

  test('到点开工：名单里的开通，明天起两天还没脚本的各建一件事；暂停的项和暂停的易谋不建', async () => {
    const a = await openGrant();
    const b = await openGrant();
    await allow([a.grantId, b.grantId]);
    await perm(a.grantId, { produce_scripts: 'auto' });
    await perm(b.grantId, { produce_scripts: 'auto' }, 'paused');
    const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: a.grantId } });
    const today = dateKey(new Date());
    // 要拍的内容也一样出选题和脚本（这一期素材方式全是 Agent 制作，代码里不再按素材方式跳过）。
    // 从今天起看：名单里的开通不跑老的定时选题了，今天还空着的也由这里补。
    const due = (await grantTasks(g)).tasks.filter((t) => t.date >= today && t.date <= addDays(today, 2) && t.topicState === 'pending');
    assert.ok(due.length >= 1, '计划里今天到后天要有内容');
    const pausedOne = due.length > 1 ? due[0] : null;
    if (pausedOne) await prisma.opsUpcomingPause.create({ data: { grantId: a.grantId, itemKey: `make:${pausedOne.id}` } });
    const want = due.filter((t) => t !== pausedOne).map((t) => t.id).sort();
    await ensureDailySchedule(env.client, QUEUE);
    await triggerDailyStart(env.client);
    const tasks = await doneTask(a.grantId, want.length);
    assert.deepEqual(tasks.map((t) => t.orderId).sort(), want);
    assert.ok(tasks.every((t) => t.source === 'schedule' && t.status === 'done'));
    assert.equal(await prisma.advisorTask.count({ where: { grantId: b.grantId } }), 0, '易谋暂停的开通不建');
    const ms = await messages(a.grantId);
    assert.equal(ms.filter((x) => x.kind === 'dispatch' && x.from === 'jun').length, want.length);
    assert.equal(ms.filter((x) => x.kind === 'card').length, want.length, '直接做的留一条结果卡');
    assert.ok(await registered(a.grantId) >= 1);
    // 再触发一次：同一天同一条不重复建
    await triggerDailyStart(env.client);
    await new Promise((res) => setTimeout(res, 2000));
    assert.equal(await prisma.advisorTask.count({ where: { grantId: a.grantId } }), want.length);
  });

  test('模型失败：这件事标失败，在消息流里照实说，不写任何内容', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const orderId = await openOrder(grantId);
    const base = junDispatch(orderId);
    brain = (req, who) => {
      if (who === 'bian' && all(req).includes('【交接单】')) throw new Error('上游 502');
      return base(req, who);
    };
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-fail-1');
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'failed');
    const ms = await messages(grantId);
    const err = ms.find((x) => x.dedupeKey === `result:${t.id}`)!;
    assert.equal(err.kind, 'error');
    assert.match(err.text, /没做成：模型这会儿调不通/);
    assert.deepEqual((await stream(token, grantId)).activity, [], '失败了也不挂着「正在干活」');
    assert.equal(ms.filter((x) => x.kind === 'card').length, 0);
    assert.equal((await prisma.casefileOrder.findUniqueOrThrow({ where: { id: orderId } })).opsTopicJson, null);
  });

  test('一件事的模型请求数到上限：停下标失败，说明原因', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId], { maxRequestsPerTask: 1 });
    await perm(grantId, { produce_scripts: 'auto' });
    const orderId = await openOrder(grantId);
    brain = junDispatch(orderId);
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-cap-1');
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'failed');
    assert.match(t.error ?? '', /上限/);
    assert.equal(t.requests, 1);
    assert.equal((await prisma.casefileOrder.findUniqueOrThrow({ where: { id: orderId } })).opsTopicJson, null);
  });

  test('写进计划之后、活动返回之前出错重试：不会说成没执行，卡只有一张，登记了制作', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'auto' });
    const orderId = await openOrder(grantId);
    brain = junDispatch(orderId);
    __failAfterWriteForTest(1);
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-fault-1');
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    const ms = await messages(grantId);
    assert.equal(ms.filter((x) => x.kind === 'card').length, 1);
    assert.equal(ms.filter((x) => x.kind === 'error').length, 0);
    assert.match(ms.find((x) => x.dedupeKey === `result:${t.id}`)!.text, /写好了/, '易谋拿到的是写成了');
    assert.ok(await registered(grantId) >= 1);
    assert.equal((await prisma.casefileOrder.findUniqueOrThrow({ where: { id: orderId } })).opsTopicJson !== null, true);
  });

  test('批复的信号丢了：接口照常返回已批的奏折（不回 503），流程下一小段醒来读库照常执行（不拖到过期）', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId], { approvalPollMinutes: 0.05 }); // 3 秒一段
    await perm(grantId, { produce_scripts: 'confirm' });
    const orderId = await openOrder(grantId);
    brain = junDispatch(orderId);
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-lost-1');
    const m = await pendingMemorial(grantId);
    const real = signalerFor(env.client as never, QUEUE);
    __setAdvisorSignalerForTest({ signalChat: real.signalChat, startTask: real.startTask, signalDecision: async () => { throw new Error('连不上'); } });
    try {
      const r = await decide(token, grantId, m.id, { approve: true });
      assert.equal(r.status, 200, '库里已经批了，对老板就是批成了');
      assert.equal(r.body.memorial.status, 'approved');
    } finally {
      __setAdvisorSignalerForTest(real);
    }
    assert.equal((await prisma.advisorMemorial.findUniqueOrThrow({ where: { id: m.id } })).status, 'approved', '库里已经批了');
    const [t] = await doneTask(grantId, 1);
    assert.equal(t.status, 'done');
    assert.equal((await messages(grantId)).filter((x) => x.kind === 'card').length, 1);
  });

  test('@ 参谋：@ 谁就由谁直接接，不经诸葛；to 只收五位核心参谋', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const seen: { who: Who; text: string }[] = [];
    brain = (req, who) => { seen.push({ who, text: all(req) }); return say(who === 'ip' ? '人设先不动，口头禅可以加一句。' : '开头直接问。'); };
    const bad = await send(token, grantId, '你好', 'crid-to-0', 'xyz');
    assert.equal(bad.status, 400);
    const r1 = await send(token, grantId, '开头怎么写', 'crid-to-1', 'bian');
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.message.to, 'bian', '点名随消息存进消息流');
    await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === 'reply:1'), '易谋回复');
    const r2 = await send(token, grantId, '我的人设要不要改', 'crid-to-2', 'ip');
    assert.equal(r2.status, 200);
    const reply2 = await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === `reply:${r2.body.message.seq}`), '鸣璋回复');
    assert.deepEqual(seen.map((x) => x.who), ['bian', 'ip'], '@ 谁就是谁接，不经诸葛');
    assert.match(seen[1].text, /点名问鸣璋/);
    assert.doesNotMatch(seen[1].text, /还没接上/);
    assert.equal(reply2.from, 'ip');
    assert.equal((await messages(grantId)).filter((x) => x.kind === 'handoff').length, 0);
  });

  test('易谋在对话里自己接活：建一件事（来源对话），记「易谋接下这件事」，后台做完交结果', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'auto' });
    const orderId = await openOrder(grantId);
    brain = (req, who) => {
      if (who === 'jun') return say('无');
      if (all(req).includes('【交接单】')) return bianTask(req);
      if (!called(req, 'take_task')) {
        return call('take_task', { goal: '给冷萃那条写脚本', basis: '老板让我写', decided: '日期不改', deliver: `一条脚本（orderId=${orderId}）`, returnTo: '诸葛', orderId }, 'c-take');
      }
      return say('接了，写好来说。');
    };
    const r = await send(token, grantId, '把冷萃那条写一条脚本', 'crid-take-1', 'bian');
    assert.equal(r.status, 200);
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    assert.equal(t.source, 'chat');
    const ms = await messages(grantId);
    const d = ms.find((x) => x.kind === 'dispatch')!;
    assert.equal(d.from, 'bian');
    assert.match(d.text, /^易谋接下这件事/);
    assert.equal(ms.filter((x) => x.kind === 'card').length, 1);
    assert.equal(ms.find((x) => x.dedupeKey === 'reply:1')!.from, 'bian');
  });

  test('谁在干什么：干活时读消息流带出「正在写脚本」，干完清掉；对话里是「正在输入」', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'auto' });
    const orderId = await openOrder(grantId);
    slowWriteMs = 2500;
    const base = junDispatch(orderId);
    let junSlow = true;
    brain = async (req, who) => {
      if (who === 'jun' && junSlow) { junSlow = false; await new Promise((res) => setTimeout(res, 2500)); }
      return base(req, who);
    };
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-presence-1');
    const typing = await until(async () => { const a = (await stream(token, grantId)).activity; return a.length ? a : null; }, '正在输入');
    assert.deepEqual(typing.map((a: { advisor: string; text: string }) => [a.advisor, a.text]), [['jun', '正在输入']]);
    const working = await until(async () => {
      const a = (await stream(token, grantId)).activity as { advisor: string; text: string; taskId: string | null; since: string }[];
      return a.find((x) => x.text === '正在写脚本') ?? null;
    }, '正在写脚本');
    assert.equal(working.advisor, 'bian');
    assert.ok(working.taskId);
    await doneTask(grantId);
    assert.deepEqual((await stream(token, grantId)).activity, []);
  });

  test('收费开关开着：没套餐 403，额度用完 402；回完按真实 token 扣一次', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await setFeatureFlagPayload('ops-plan', { advisorRequireJunshiPlan: true });
    __clearFeatureCache();
    try {
      brain = (req, who) => (who === 'jun' ? say('在，说吧。') : bianBrain(req, who));
      await getQuotaState(token);
      await prisma.tokenWallet.update({ where: { userId: token }, data: { quota: 100_000, balance: 0 } });
      const broke = await send(token, grantId, '你好', 'crid-bill-0');
      assert.equal(broke.status, 402);
      assert.equal(broke.body.code, 'INSUFFICIENT_QUOTA');
      await prisma.tokenWallet.update({ where: { userId: token }, data: { balance: 100_000 } });
      const before = (await getQuotaState(token)).balance;
      const r = await send(token, grantId, '你好', 'crid-bill-1');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      const reply = await until(async () => {
        const m = await prisma.advisorMessage.findFirst({ where: { grantId, dedupeKey: `reply:${r.body.message.seq}` } });
        return m && (m.metaJson as { chargedTokens?: number } | null)?.chargedTokens != null ? m : null;
      }, '扣额度');
      assert.equal((reply.metaJson as { chargedTokens: number }).chargedTokens, 120);
      const ratio = (await prisma.agent.findUnique({ where: { key: 'general' } }))?.billingRatio || 1;
      assert.equal(before - (await getQuotaState(token)).balance, Math.ceil(120 * ratio));
      await prisma.user.update({ where: { id: token }, data: { planId: null } });
      __resetPlanGate();
      const none = await send(token, grantId, '你好', 'crid-bill-2');
      assert.equal(none.status, 403);
      assert.equal(none.body.code, 'PLAN_REQUIRED');
    } finally {
      await setFeatureFlagPayload('ops-plan', {});
      __clearFeatureCache();
    }
  });

  test('附件：图片由看图模型读一遍（重试不重读）、文字附件超长截断写明、读消息流原样带回；别人的图 422', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const seen: string[] = [];
    brain = (req, who) => { seen.push(all(req)); return say(who === 'jun' ? '图里的价目表我看了，套餐价偏低。' : '好'); };
    let looks = 0;
    __setAdvisorImageObserverForTest(async (args) => {
      looks += 1;
      return { result: args.images.map((i) => `[图${i.index}] 一张蓝底的价目表，写着单色 99 元`).join('\n'), usage: { inputTokens: 300, outputTokens: 40, cachedInput: 0, billableTokens: 340 }, provider: 'mock', model: 'fake-vision', providerInvoked: true };
    });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: token }, select: { tenantId: true } });
    const img = await ingestChatImage({ tenantId: user.tenantId, userId: token, mime: 'image/png', buf: PNG, fileName: '价目表.png' });
    const other = await openGrant();
    const otherUser = await prisma.user.findUniqueOrThrow({ where: { id: other.token }, select: { tenantId: true } });
    const stranger = await ingestChatImage({ tenantId: otherUser.tenantId, userId: other.token, mime: 'image/png', buf: PNG, fileName: '别人的.png' });

    const bad = await send(token, grantId, '看看这张', 'crid-att-0', undefined, { refs: [{ kind: 'image', id: stranger.id, label: '别人的' }] });
    assert.equal(bad.status, 422);
    assert.equal(bad.body.code, 'REFERENCE_NOT_FOUND');
    assert.deepEqual(bad.body.missing, [stranger.id]);
    assert.equal((await send(token, grantId, '长文', 'crid-att-1', undefined, { texts: [1, 2, 3, 4].map(() => ({ text: 'x' })) })).status, 400, '文字附件最多 3 份');
    assert.equal((await send(token, grantId, 'x'.repeat(2001), 'crid-att-2')).status, 400, '正文最多 2000 字');

    const long1 = '甲'.repeat(9000);
    const long2 = '乙'.repeat(9000);
    const r = await send(token, grantId, '这是我的价目表和顾客评价，帮我看看', 'crid-att-3', undefined, {
      refs: [{ kind: 'image', id: img.id, label: '价目表' }], texts: [{ name: '顾客评价', text: long1 }, { text: long2 }],
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.message.refs, [{ kind: 'image', id: img.id, label: '价目表' }]);
    assert.deepEqual(r.body.message.texts.map((t: { name: string; chars: number }) => [t.name, t.chars]), [['顾客评价', 9000], ['文字附件 2', 9000]]);
    await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === `reply:${r.body.message.seq}`), '回复');
    const prompt = seen[0];
    assert.match(prompt, /单色 99 元/, '看图结果进了给参谋的材料');
    assert.match(prompt, /你没有看到原图/);
    assert.match(prompt, /只给了你前 8000 字，后面 1000 字没有给你看/);
    assert.ok(!prompt.includes('甲'.repeat(8001)), '每份最多给 8000 字');
    assert.equal(looks, 1);
    await advisorAttachmentMaterial(grantId, r.body.message.seq);
    assert.equal(looks, 1, '读过的图存在消息上，重试不再调看图模型');
    const back = (await stream(token, grantId)).messages.find((m: { seq: number }) => m.seq === r.body.message.seq);
    assert.equal(back.texts[0].text, long1, '读消息流带回原文');
    assert.equal(back.refs[0].id, img.id);
    // 追问没再带资料：前面那批的正文还在，图不重读
    const next = await send(token, grantId, '那顾客评价里提得最多的是什么', 'crid-att-4');
    await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === `reply:${next.body.message.seq}`), '追问的回复');
    assert.ok(seen.at(-1)!.includes('甲'.repeat(8000)), '追问也看得到资料正文');
    assert.equal(looks, 1);
  });

  test('往前翻、未读、有用 / 没用', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const LONG = '这周先把三条干货发出去，团购等第二周再挂，价格我们按你说的单色 99 元来定，别急着降价，先看数据';
    brain = (_req, who) => say(who === 'jun' ? LONG : '好');
    for (let i = 1; i <= 3; i++) {
      const r = await send(token, grantId, `第 ${i} 问`, `crid-page-${i}`);
      await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === `reply:${r.body.message.seq}`), `第 ${i} 个回复`);
    }
    const page = async (q: string) => (await api('GET', `/api/ops-plan/grants/${grantId}/advisor/messages${q}`, { token }));
    let v = (await page('?limit=2')).body;
    assert.deepEqual([v.messages.map((m: { seq: number }) => m.seq), v.hasMore, v.lastSeq], [[5, 6], true, 6], '都不带 = 最新一页');
    v = (await page('?before=5&limit=2')).body;
    assert.deepEqual([v.messages.map((m: { seq: number }) => m.seq), v.hasMore], [[3, 4], true]);
    v = (await page('?before=3&limit=2')).body;
    assert.deepEqual([v.messages.map((m: { seq: number }) => m.seq), v.hasMore], [[1, 2], false]);
    v = (await page('?after=4')).body;
    assert.deepEqual(v.messages.map((m: { seq: number }) => m.seq), [5, 6]);
    assert.equal((await page('?after=1&before=3')).status, 400);

    assert.equal(v.unread.count, 3, '三条参谋回复未读，老板自己发的不算');
    assert.equal(v.unread.readSeq, 0);
    assert.deepEqual([v.unread.latest.seq, v.unread.latest.advisor], [6, 'jun']);
    assert.equal(v.unread.latest.text, [...LONG].slice(0, 40).join(''));
    const read = (seq: number) => api('POST', `/api/ops-plan/grants/${grantId}/advisor/read`, { token, body: { seq } });
    assert.equal((await read(4)).body.unread.count, 1);
    assert.equal((await read(2)).body.unread.readSeq, 4, '只增不减');
    assert.deepEqual([(await read(999)).body.unread.readSeq, (await read(999)).body.unread.count], [6, 0], '超过最大序号按最大记');
    assert.equal((await api('POST', `/api/ops-plan/grants/${grantId}/advisor/read`, { token, body: { seq: -1 } })).status, 400);

    const fb = (seq: number, value: unknown) => api('PUT', `/api/ops-plan/grants/${grantId}/advisor/messages/${seq}/feedback`, { token, body: { value } });
    assert.deepEqual((await fb(2, 'up')).body, { seq: 2, feedback: 'up' });
    const mark = async (seq: number) => (await page('')).body.messages.find((m: { seq: number }) => m.seq === seq).feedback;
    assert.equal(await mark(2), 'up');
    assert.equal(await mark(4), null);
    assert.equal(await mark(1), null);
    await fb(2, 'down');
    assert.equal(await mark(2), 'down', '可以改');
    await fb(2, null);
    assert.equal(await mark(2), null, '可以取消');
    assert.equal((await fb(1, 'up')).status, 400, '老板自己的话不能评价');
    assert.equal((await fb(99, 'up')).status, 404);
    assert.equal((await fb(2, 'meh')).status, 400);
    const peer = await openGrant();
    assert.equal((await api('PUT', `/api/ops-plan/grants/${grantId}/advisor/messages/2/feedback`, { token: peer.token, body: { value: 'up' } })).status, 404, '别人的开通碰不到');
  });

  test('快捷问题：按当前计划拼，五位都有，每位最多 2 条', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const r = await api('GET', `/api/ops-plan/grants/${grantId}/advisor/quick-asks`, { token });
    assert.equal(r.status, 200);
    const by = new Map<string, number>();
    for (const q of r.body.quickAsks as { advisor: string; text: string }[]) by.set(q.advisor, (by.get(q.advisor) ?? 0) + 1);
    for (const k of ['ip', 'grow', 'copy']) assert.ok(by.get(k), `${k} 有快捷问题`);
    assert.ok([...by.values()].every((n) => n <= 2));
  });

  test('鸣璋、青衍、墨言：对话里各答一句；诸葛不带 @ 移交给鸣璋；各自接活出卡（口吻检查、活动建议、评论回复）', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const orderId = await openOrder(grantId);
    brain = (req, who) => {
      const text = all(req);
      if (who === 'jun') return called(req, 'transfer_to_ip') ? say('不该走到这里') : call('transfer_to_ip', {}, 'c-h-ip');
      if (text.includes('【交接单】')) {
        if (who === 'ip') return called(req, 'check_tone') ? say('查完了，开头要改一句。')
          : call('check_tone', { orderId, verdict: 'adjust', notes: ['开头太像广告'], lines: ['我是滨江的楠哥，今天说说冷萃'] }, 'c-tone');
        if (who === 'grow') return called(req, 'suggest_campaign') ? say('活动建议交了。')
          : call('suggest_campaign', { title: '周六冷萃第二杯半价', body: '周六下午客流低，用第二杯拉复购，成本按一杯原料算', steps: ['周五发预告', '周六到店出示'] }, 'c-camp');
        if (who === 'copy') return called(req, 'write_replies') ? say('回复写好了。')
          : call('write_replies', { replies: [{ comment: '店在哪？', reply: '滨江路 12 号，导航搜店名就到' }] }, 'c-rep');
      }
      if (called(req, 'take_task')) return say('接了，做完来说。');
      if (text.includes('【老板刚发的，点名问') && text.split('【老板刚发的').pop()!.includes('帮我')) {
        return call('take_task', { goal: '帮老板做一件事', basis: '老板在对话里说的', decided: '没有', deliver: '一张卡', returnTo: '诸葛', orderId }, `c-take-${who}`);
      }
      return say(`${who}：这事我来答。`);
    };
    // 各答一句
    for (const [i, k] of (['ip', 'grow', 'copy'] as const).entries()) {
      const r = await send(token, grantId, '这事你怎么看', `crid-three-${i}`, k);
      const reply = await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === `reply:${r.body.message.seq}`), `${k} 回复`);
      assert.equal(reply.from, k);
      assert.equal(reply.kind, 'text');
    }
    // 没 @：诸葛移交给鸣璋
    const h = await send(token, grantId, '我说话像不像老板', 'crid-three-h');
    const hr = await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === `reply:${h.body.message.seq}`), '移交后回复');
    assert.equal(hr.from, 'ip');
    const ho = (await messages(grantId)).find((x) => x.kind === 'handoff')!;
    assert.equal(ho.from, 'jun');
    assert.equal((ho.metaJson as { to?: string }).to, 'ip');
    assert.equal(ho.text, '诸葛请鸣璋来答');
    // 各自接活 → 出卡
    for (const [i, k] of (['ip', 'grow', 'copy'] as const).entries()) {
      assert.equal((await send(token, grantId, '帮我做一下', `crid-three-t${i}`, k)).status, 200);
    }
    const tasks = await doneTask(grantId, 3);
    assert.deepEqual(tasks.map((t) => [t.advisor, t.source, t.status]).sort(), [['copy', 'chat', 'done'], ['grow', 'chat', 'done'], ['ip', 'chat', 'done']]);
    const ms = await messages(grantId);
    assert.deepEqual(ms.filter((x) => x.kind === 'card').map((x) => [x.from, cardOf(x)?.type]).sort(), [['copy', 'reply'], ['grow', 'campaign'], ['ip', 'tone']]);
    assert.ok(ms.some((x) => x.kind === 'dispatch' && x.text.startsWith('鸣璋接下这件事')));
    const view = await stream(token, grantId);
    const tone = view.messages.find((x: any) => x.card?.type === 'tone');
    assert.equal(tone.card.suggestion, true);
    assert.match(tone.card.items.join('\n'), /可以改成：我是滨江的楠哥/);
    assert.equal(await registered(grantId), 0, '只出卡的不动计划、不登记制作');
  });

  test('对话里接下的事：干活的参谋看得到老板那条消息带的附件（文字附件、存下的看图结果）', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    let taskSaw = '';
    brain = (req, who) => {
      if (who !== 'copy') return say('无');
      if (all(req).includes('【交接单】')) { taskSaw = all(req); return say('照着写好了。'); }
      return called(req, 'take_task') ? say('接了。') : call('take_task', { goal: '照截图写回复', basis: '老板发了评论截图', decided: '没有', deliver: '回复', returnTo: '老板' }, 'c-take');
    };
    const r = await send(token, grantId, '照这个写一条回复', 'crid-src-1', 'copy', { texts: [{ name: '评论截图里的字', text: '顾客说：做完第三天就翘边了，能补吗？' }] });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    assert.equal(t.sourceSeq, r.body.message.seq, '记下是哪条消息引出的');
    assert.match(taskSaw, /【老板那条消息带的附件】/);
    assert.match(taskSaw, /做完第三天就翘边了/, '文字附件进了干活参谋的材料');
    const board = await api('GET', `/api/ops-plan/grants/${grantId}/advisor/tasks`, { token });
    assert.equal(board.body.tasks[0].sourceSeq, r.body.message.seq);
  });

  test('墨言写的回复说到价格：走「写涉及价格的回复」先问老板，批了才出回复卡；同样的再调一次不再递奏折', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const replies = { replies: [{ comment: '多少钱一杯？', reply: '冷萃 19 元，周六第二杯半价' }] };
    let second = '';
    brain = (req, who) => {
      if (who !== 'copy') return say('无');
      if (all(req).includes('【交接单】')) {
        const n = items(req).filter((i) => i.type === 'function_call' && i.name === 'write_replies').length;
        if (n === 0) return call('write_replies', replies, 'c-price');
        if (n === 1 && resultOf(req, 'write_replies').includes('"ok":true')) return call('write_replies', replies, 'c-price-2');
        const last = items(req).filter((i) => i.type === 'function_call_result').pop();
        second = last ? JSON.stringify(last.output) : '';
        return say('回复写好了。');
      }
      return called(req, 'take_task') ? say('接了。') : call('take_task', { goal: '回评论', basis: '老板贴的评论：多少钱一杯？', decided: '没有', deliver: '回复', returnTo: '老板' }, 'c-take');
    };
    await send(token, grantId, '帮我回这条评论：多少钱一杯？', 'crid-price-1', 'copy');
    const m = await pendingMemorial(grantId);
    assert.equal(m.tool, 'write_replies');
    assert.equal(m.advisor, 'copy');
    const board = await api('GET', `/api/ops-plan/grants/${grantId}/advisor/tasks`, { token });
    const mv = board.body.tasks[0].memorials[0];
    assert.equal(mv.card.type, 'reply');
    assert.deepEqual(mv.seconds, []);
    assert.equal((await messages(grantId)).filter((x) => x.kind === 'card').length, 0, '没批之前不出卡');
    const s0 = await stream(token, grantId);
    assert.deepEqual(s0.updated, [], '不带 changedSince 不给 updated');
    assert.equal((await decide(token, grantId, m.id, { approve: true })).status, 200);
    // 别处批的（另一台设备、今天页）：轮询只拿新消息，按 changedSince 能知道旧的那条奏折变了。
    const poll = async (since: number) => (await api('GET', `/api/ops-plan/grants/${grantId}/advisor/messages?after=${s0.lastSeq}&changedSince=${since}`, { token })).body;
    const p1 = await poll(s0.rev);
    assert.ok(p1.rev > s0.rev);
    const changed = p1.updated.find((x: { kind: string }) => x.kind === 'memorial');
    assert.ok(changed && changed.seq <= s0.lastSeq, '给的是序号不超过 after 的旧消息');
    assert.equal(changed.memorial.status, 'approved');
    assert.deepEqual((await poll(p1.rev)).updated.filter((x: { kind: string }) => x.kind === 'memorial'), [], '拿过的不再给');
    assert.equal((await api('GET', `/api/ops-plan/grants/${grantId}/advisor/messages?changedSince=-1`, { token })).status, 400);
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    const card = (await messages(grantId)).find((x) => x.kind === 'card')!;
    assert.equal(card.from, 'copy');
    assert.equal(cardOf(card)?.type, 'reply');
    // 2026-12-11 真实模型：批过的又原样调了一次。不再递第二本，交回模型「已经递过」。
    assert.equal(await prisma.advisorMemorial.count({ where: { grantId } }), 1);
    assert.equal((await messages(grantId)).filter((x) => x.kind === 'card').length, 1);
    assert.match(second, /已经递过/);
  });

  test('老板问店里的事：诸葛在对话里能看资料、查确认过的文件原文，没核对的查不到，也不派任务', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
    const doc = { tenantId: g.tenantId!, userId: g.userId!, kind: 'document', sourceType: 'upload', fileType: 'txt', status: 'ready', extractState: 'done' };
    await prisma.knowledgeItem.create({ data: { ...doc, title: '常见问题.txt', fileName: '常见问题.txt', stage: 'confirmed', text: '吐司切片冷冻可放两周，吃前烤三分钟。' } });
    await prisma.knowledgeItem.create({ data: { ...doc, title: '旧说明.txt', fileName: '旧说明.txt', stage: 'optimized', text: '吐司冷冻可放半年。' } });
    let profile = '';
    let files = '';
    brain = (req, who) => {
      if (who !== 'jun') return say('无');
      if (!called(req, 'read_profile')) return call('read_profile', {}, 'c-profile');
      if (!called(req, 'search_files')) return call('search_files', { query: '冷冻多久' }, 'c-files');
      profile = resultOf(req, 'read_profile');
      files = resultOf(req, 'search_files');
      return say('切片冷冻可以放两周，吃前烤三分钟。');
    };
    await send(token, grantId, '吐司冷冻能放多久？', 'crid-files-1');
    await until(async () => files, 'search_files 的结果');
    assert.match(profile, /missing/);
    assert.match(files, /可放两周/);
    assert.doesNotMatch(files, /半年/, '没核对的文件不给参谋看');
    assert.equal(await prisma.advisorTask.count({ where: { grantId } }), 0);
  });

  test('老板让记一下：资料项直接填、和现在的不一样等确认、其余进「诸葛记下的」；号码不记；下次读得到', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
    const user = { id: g.userId!, tenantId: g.tenantId! };
    const asks: [string, Record<string, unknown>][] = [
      ['c-new', { text: '每天 7 点到 21 点', name: '营业时间' }], ['c-diff', { text: '每天 8 点到 20 点', name: '营业时间' }],
      ['c-note', { text: '门口有 6 个免费车位' }], ['c-card', { text: '收款卡号 6222020200112233446' }],
    ];
    let profile = '';
    brain = (req, who) => {
      if (who !== 'jun') return say('无');
      const next = asks.find(([id]) => !items(req).some((i) => i.type === 'function_call' && i.callId === id));
      if (next) return call('remember', next[1], next[0]);
      if (!called(req, 'read_profile')) return call('read_profile', {}, 'c-profile');
      profile = all(req);
      return say('记下了。');
    };
    await send(token, grantId, '门口有 6 个免费车位，记一下', 'crid-remember-1');
    await until(async () => profile, 'read_profile 的结果');
    const hours = await prisma.userFact.findMany({ where: { userId: user.id, valueText: { contains: '点到' } }, orderBy: { createdAt: 'asc' } });
    assert.deepEqual(hours.map((f) => [f.valueText, f.status]), [['每天 7 点到 21 点', 'confirmed'], ['每天 8 点到 20 点', 'pending']]);
    const notes = await prisma.memory.findMany({ where: { userId: user.id } });
    assert.deepEqual(notes.map((n) => [n.text, !!n.confirmedAt]), [['门口有 6 个免费车位', true]]);
    assert.match(profile, /门口有 6 个免费车位/);
    assert.equal(await prisma.advisorTask.count({ where: { grantId } }), 0);
  });

  test('诸葛回「我要做什么」：read_todo 读得到老板的待办（说明生意、人设没定 / 待确认、企业素材提醒、等你批的）', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
    await putChatValue({ id: g.userId!, tenantId: g.tenantId! }, bizItemDef('catchphrase')!, '说干就干', null);
    let todo = '';
    brain = (req, who) => {
      if (who !== 'jun') return say('无');
      if (!called(req, 'read_todo')) return call('read_todo', {}, 'c-todo');
      todo = resultOf(req, 'read_todo');
      return say('这周你要做三件事：说明生意、定人设、传企业素材。');
    };
    await send(token, grantId, '这周我要做哪几件事？', 'crid-todo-1');
    await until(async () => todo, 'read_todo 的结果');
    assert.match(todo, /说明你做什么生意：经营形态还没填/);
    assert.match(todo, /人设「人设」：还没定/);
    assert.match(todo, /人设「口头禅」：记了「说干就干」，等你在企业资料里确认/);
    assert.match(todo, /上传企业素材[^"]*看不到/, '企业素材照实说看不到');
    assert.match(todo, /"approvals":\[\]/);
    assert.doesNotMatch(todo, /粉丝数/, '这一周还没过完，不说差粉丝数');
  });

  test('鸣璋改人设：人设卡带改的是哪一项（itemKey）和记成已确认还是待确认（confirmed）', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    let n = 0;
    brain = (req, who) => {
      if (who !== 'ip') return say('无');
      if (all(req).includes('【交接单】')) {
        return called(req, 'adjust_persona') ? say('改好了。')
          : call('adjust_persona', n === 1 ? { key: 'catchphrase', value: '说干就干', why: '老板常这么说' } : { key: 'on_camera_style', value: '直着说，语速慢一点', why: '老板说不装温柔' }, 'c-persona');
      }
      return called(req, 'take_task') ? say('接了。') : call('take_task', { goal: '改资料', basis: '老板说的', decided: '没有', deliver: '改好', returnTo: '老板' }, `c-take-${n}`);
    };
    const personaCards = async () => (await stream(token, grantId)).messages.filter((m: { kind: string; card?: { type: string } }) => m.kind === 'card' && m.card?.type === 'persona').map((m: { card: unknown }) => m.card);
    // 直接做：记成待确认，confirmed=false
    await perm(grantId, { adjust_persona: 'auto' }, 'daily', 'ip');
    await send(token, grantId, '把我的出镜方式改一下', 'crid-persona-1', 'ip');
    await doneTask(grantId);
    let cards = await personaCards();
    assert.equal(cards.length, 1);
    assert.deepEqual([cards[0].itemKey, cards[0].confirmed], ['on_camera_style', false]);
    // 先问老板：奏折上预览的卡 confirmed=false，批了之后结果卡 confirmed=true
    n = 1;
    await perm(grantId, { adjust_persona: 'confirm' }, 'daily', 'ip');
    await send(token, grantId, '把我的口头禅改一下', 'crid-persona-2', 'ip');
    const m = await pendingMemorial(grantId);
    const board = await api('GET', `/api/ops-plan/grants/${grantId}/advisor/tasks`, { token });
    const preview = board.body.tasks.flatMap((t: { memorials: { id: string; card: { itemKey: string; confirmed: boolean } }[] }) => t.memorials).find((x: { id: string }) => x.id === m.id).card;
    assert.deepEqual([preview.itemKey, preview.confirmed], ['catchphrase', false]);
    assert.equal((await decide(token, grantId, m.id, { approve: true })).status, 200);
    await doneTask(grantId, 2);
    cards = await personaCards();
    assert.equal(cards.length, 2);
    assert.deepEqual([cards[1].itemKey, cards[1].confirmed], ['catchphrase', true]);
  });

  test('鸣璋一次定三项：一本奏折（标题短、正文分项），批准后三项都记成已确认；卡上带 entries', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { adjust_persona: 'confirm' }, 'daily', 'ip');
    const items = [
      { key: 'persona', value: '说话直接、爱用数字的实在老板' },
      { key: 'catchphrase', value: '实打实' },
      { key: 'on_camera_style', value: '本人出镜，直接对着镜头说' },
    ];
    brain = (req, who) => {
      if (who !== 'ip') return say('无');
      if (all(req).includes('【交接单】')) return called(req, 'adjust_persona') ? say('三项都定好了。') : call('adjust_persona', { items, why: '你说平时说话直接、爱说数字' }, 'c-persona-3');
      return called(req, 'take_task') ? say('接了。') : call('take_task', { goal: '定人设', basis: '老板的原话', decided: '没有', deliver: '三项人设', returnTo: '老板' }, 'c-take-3');
    };
    await send(token, grantId, '我平时说话直接，爱说数字，口头禅是「实打实」，我自己出镜。帮我把人设定下来', 'crid-persona-3', 'ip');
    const m = await pendingMemorial(grantId);
    assert.equal(m.summary, '定人设：人设、口头禅、出镜方式 3 项', '标题只写改哪几项');
    const board = await api('GET', `/api/ops-plan/grants/${grantId}/advisor/tasks`, { token });
    const preview = board.body.tasks[0].memorials[0].card;
    assert.equal(preview.body, '人设：说话直接、爱用数字的实在老板\n口头禅：实打实\n出镜方式：本人出镜，直接对着镜头说');
    assert.deepEqual(preview.entries.map((e: { itemKey: string }) => e.itemKey), ['persona', 'catchphrase', 'on_camera_style']);
    assert.equal(preview.confirmed, false);
    assert.equal((await decide(token, grantId, m.id, { approve: true })).status, 200);
    await doneTask(grantId);
    assert.equal(await prisma.advisorMemorial.count({ where: { grantId } }), 1, '只递一本');
    const cardMsg = (await messages(grantId)).find((x) => x.kind === 'card')!;
    const c = cardOf(cardMsg) as { confirmed: boolean; entries: unknown[] };
    // 回给模型的结果说清批过的已是已确认，收尾不要再让老板去确认。
    assert.match(String((cardMsg.metaJson as { result?: { note?: string } }).result?.note), /不用老板再去企业资料确认/);
    assert.equal(c.confirmed, true);
    assert.equal(c.entries.length, 3);
    const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
    const snap = await profileSnapshot({ id: g.userId!, tenantId: g.tenantId! }, (await readOnboardingState(g.userId!)).answerFactIds);
    for (const it of items) {
      const v = snap.items.get(it.key as 'persona');
      assert.deepEqual([v?.value, v?.status], [it.value, 'confirmed'], it.key);
    }
  });

  test('青衍按活动换方向：批过的那条换个说法再递也不递第二本', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    __setOpsTopicsModelForTest(okTopics);
    const orderId = await openOrder(grantId);
    let second = '';
    brain = (req, who) => {
      if (who !== 'grow') return say('无');
      if (all(req).includes('【交接单】')) {
        const n = items(req).filter((i) => i.type === 'function_call' && i.name === 'campaign_retopic').length;
        if (n === 0) return call('campaign_retopic', { orderId, direction: '讲周六第二杯半价' }, 'c-re-1');
        if (n === 1) return call('campaign_retopic', { orderId, direction: '讲周六第二杯半价，结尾带一句到店出示' }, 'c-re-2');
        const last = items(req).filter((i) => i.type === 'function_call_result').pop();
        second = last ? JSON.stringify(last.output) : '';
        return say('换好了。');
      }
      return called(req, 'take_task') ? say('接了。') : call('take_task', { goal: '按活动换一条', basis: '周六活动', decided: '没有', deliver: '换方向', returnTo: '老板' }, 'c-take');
    };
    await send(token, grantId, '帮我按周六活动换一条内容', 'crid-re-1', 'grow');
    const m = await pendingMemorial(grantId);
    assert.equal(m.tool, 'campaign_retopic');
    assert.equal((await decide(token, grantId, m.id, { approve: true })).status, 200);
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    assert.equal(await prisma.advisorMemorial.count({ where: { grantId } }), 1, '同一条批过了，换个说法也不递第二本');
    assert.match(second, /已经按你递的改过了/);
  });

  test('辅助出口的用量按调用方给的 kind 记（参谋运行时记 advisor，缺省 aux）', async () => {
    const { token } = await openGrant();
    recordAuxUsage('fake-model', 'openai', 'x', 'y', { auxKind: 'advisor', agentKey: 'advisor:jun:week_review', userId: token }, { inputTokens: 120, outputTokens: 30, cachedInput: 0 });
    recordAuxUsage('fake-model', 'openai', 'x', 'y', { userId: token }, { inputTokens: 10, outputTokens: 5, cachedInput: 0 });
    const rows = await until(async () => { const r = await prisma.tokenUsage.findMany({ where: { userId: token } }); return r.length >= 2 ? r : null; }, '用量');
    assert.deepEqual(rows.map((r) => [r.kind, r.agentKey, r.inputTokens]).sort(), [['advisor', 'advisor:jun:week_review', 120], ['aux', null, 10]]);
  });

  test('回填叫醒诸葛：出第 1 周复盘 → 按复盘调整第 2 周递奏折 → 批准后下一周的选题改了；再回填不重复做', async () => {
    const startDate = addDays(mondayOf(dateKey(new Date())), -7);
    const { token, grantId } = await openGrant(startDate);
    await allow([grantId]);
    const g = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } });
    const next = (await grantTasks(g)).tasks.filter((t) => t.week === 2 && (t.status === 'scheduled' || t.status === 'returned'));
    assert.ok(next.length, '第 2 周要有还没制作的内容');
    const type = next[0].contentType;
    let reviews = 0;
    const metas: (UsageMeta | undefined)[] = [];
    __setOpsWeeklyModelForTest(async (args) => {
      reviews += 1;
      metas.push(args.usageMeta);
      return { live: true, attempts: 1, data: { judgments: [{ kind: 'improve', text: '播放没到 500' }], adjustments: [{ contentType: type, title: '换成评论区问得最多的', desc: '咨询都来自评论区' }] } };
    });
    __setOpsTopicsModelForTest(async (args) => { metas.push(args.usageMeta); return okTopics(args); });
    // 起流程第一次失败（Temporal 抖了一下）：回填后重试一次就起来了，不用等第二天。
    const real = signalerFor(env.client as never, QUEUE);
    let startFails = 1;
    __setAdvisorSignalerForTest({ ...real, startTask: async (...a) => { if (startFails-- > 0) throw new Error('连不上'); return real.startTask(...a); } });
    brain = (req, who) => {
      if (who !== 'jun' || !all(req).includes('【交接单】')) return say('无');
      if (!called(req, 'make_week_review')) return call('make_week_review', { week: 1 }, 'c-rev');
      if (!called(req, 'apply_adjustments')) return call('apply_adjustments', { week: 1 }, 'c-adj');
      return say(resultOf(req, 'apply_adjustments').includes('"ok":true') ? '第 1 周复盘做完，第 2 周按建议改了。' : '调整没做成。');
    };
    const url = `/api/ops-plan/grants/${grantId}/weeks/1/fill`;
    const f = await api('PUT', url, { token, body: { followers: 386 } });
    assert.equal(f.status, 200, JSON.stringify(f.body));
    const m = await pendingMemorial(grantId);
    assert.equal(m.tool, 'apply_adjustments');
    assert.equal(m.advisor, 'jun');
    // 奏折先写、任务随后标「等批准」：等它标上再看。
    const task = await until(() => prisma.advisorTask.findFirst({ where: { grantId, status: 'waiting' } }), '任务标等批准');
    assert.deepEqual([task.advisor, task.source, task.dedupeKey, task.status], ['jun', 'event', 'review:1', 'waiting']);
    let ms = await messages(grantId);
    assert.ok(ms.some((x) => x.kind === 'dispatch' && x.from === 'jun' && /回填了第 1 周/.test(x.text)));
    const review = ms.find((x) => x.kind === 'card')!;
    assert.equal(cardOf(review)?.type, 'review', '复盘是直接做的：先出复盘卡');
    assert.equal(reviews, 1);
    const board = await api('GET', `/api/ops-plan/grants/${grantId}/advisor/tasks`, { token });
    assert.equal(board.body.tasks[0].memorials[0].card.type, 'plan_change');
    const before = await prisma.casefileOrder.findMany({ where: { opsGrantId: grantId }, select: { id: true, opsAdjustJson: true } });
    assert.equal(before.filter((o) => o.opsAdjustJson).length, 0, '没批之前不改计划');

    assert.equal((await decide(token, grantId, m.id, { approve: true })).status, 200);
    await doneTask(grantId);
    const after = await prisma.casefileOrder.findMany({ where: { opsGrantId: grantId }, select: { id: true, opsAdjustJson: true } });
    const changed = after.filter((o) => o.opsAdjustJson);
    assert.ok(changed.length >= 1, '批了之后第 2 周的内容按复盘改了');
    assert.ok(changed.every((o) => (o.opsAdjustJson as { reviewWeek: number }).reviewWeek === 1));
    ms = await messages(grantId);
    const pc = ms.filter((x) => x.kind === 'card').map(cardOf).find((c) => c?.type === 'plan_change') as { changes: unknown[] } | undefined;
    assert.ok(pc && pc.changes.length === changed.length, '调整卡列出改了哪几条');
    __setAdvisorSignalerForTest(real);
    assert.ok(startFails < 0, '起流程失败过一次、重试起来了');
    // 复盘、按复盘重出选题的模型调用记在参谋名下（kind=advisor），老网页路径不给就照旧记 aux。
    assert.deepEqual(metas.map((x) => [x?.auxKind, x?.agentKey, x?.userId]), [['advisor', 'advisor:jun:week_review', token], ['advisor', 'advisor:jun:adjust_plan', token]]);
    const rv = await api('GET', `/api/ops-plan/grants/${grantId}/weeks/1/review`, { token });
    assert.ok(rv.body.generatedAt);
    assert.equal(rv.body.applied.length, changed.length);

    // 再回填一次：已经复盘过，不再建事，也不再调复盘模型
    await api('PUT', url, { token, body: { followers: 390 } });
    await new Promise((res) => setTimeout(res, 1500));
    assert.equal(await prisma.advisorTask.count({ where: { grantId } }), 1);
    assert.equal(reviews, 1);
  });

  test('名单里的开通不跑老的定时选题（ops-plan-topics），名单外照旧', async () => {
    // 时间钉死在某个周三上午：方案周一开始（前 2 天准备，周三起有内容），老的定时选题只出本周。
    // 不钉的话，周六、周日 18:00 前开的方案本周没有内容（第一条落到下周一），这条会随跑的日子变红（2026-12-12 周六零点复现）。
    const inList = await openGrant('2026-12-07');
    const outList = await openGrant('2026-12-07');
    await allow([inList.grantId]);
    __setOpsTopicsModelForTest(okTopics);
    topicCalls = 0;
    await runWithNow(new Date('2026-12-09T10:00:00+08:00'), () => scanOpsTopics());
    const withTopic = async (grantId: string) => (await prisma.casefileOrder.findMany({ where: { opsGrantId: grantId }, select: { opsTopicJson: true } })).filter((o) => o.opsTopicJson).length;
    assert.equal(await withTopic(inList.grantId), 0, '名单里的：选题由易谋按到点开工写');
    assert.ok(await withTopic(outList.grantId) > 0, '名单外的照旧自动出选题');
    assert.ok(topicCalls >= 1);
  });

  test('一件事里请别人看一眼：记谁请谁看和回话，最多 3 次，用量算进这件事', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'auto' });
    const orderId = await openOrder(grantId);
    const dispatch = junDispatch(orderId);
    const helperTools = new Set<string>();
    brain = (req, who) => {
      if (who === 'ip') { for (const t of req.tools ?? []) helperTools.add(t.name); return say('口吻对得上，开头再口语一点。'); }
      if (who === 'jun') return dispatch(req, who);
      if (!all(req).includes('【交接单】')) return say('无');
      const asks = items(req).filter((i) => i.type === 'function_call' && i.name === 'ask_colleague').length;
      if (asks < 4) return call('ask_colleague', { advisor: 'ip', question: `第 ${asks + 1} 次：开头这句像不像老板说的？` }, `c-ask-${asks + 1}`);
      if (!called(req, 'write_script')) return call('write_script', SCRIPT(orderIdIn(req)), 'c-write');
      return say('写好了。');
    };
    await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-consult-1');
    const [t] = await doneTask(grantId);
    assert.equal(t.status, 'done');
    const ms = await messages(grantId);
    const asked = ms.filter((x) => x.kind === 'dispatch' && x.from === 'bian' && x.taskId === t.id);
    assert.equal(asked.length, 3, '请了 3 次，第 4 次被拦');
    assert.ok(asked.every((x) => (x.metaJson as { to?: string }).to === 'ip' && x.text.startsWith('易谋请鸣璋看一眼')));
    assert.equal(ms.filter((x) => x.from === 'ip' && x.kind === 'text' && x.taskId === t.id).length, 3);
    assert.equal(calls.filter((c) => c.who === 'ip').length, 3);
    // 易谋 6 次（4 次请人看 + 写 + 交回），鸣璋 3 次，每次假模型记 100 输入
    assert.equal(t.inputTokens, 900);
    assert.equal(ms.filter((x) => x.kind === 'card').length, 1);
    // 帮忙看的只给读工具：只回文字，不出卡（真实模型里鸣璋帮忙看时自己出过一张口吻检查卡）。
    assert.ok(helperTools.size > 0 && [...helperTools].every((n) => n.startsWith('read_') || n === 'search_files'), [...helperTools].join(','));
  });

  test('同时干活的事有上限：上限 1 时排队，一件做完下一件才开工', async () => {
    const { grantId } = await openGrant();
    await allow([grantId], { taskConcurrency: 1, queuePollSeconds: 1, lookaheadDays: 4 });
    await perm(grantId, { produce_scripts: 'auto' });
    slowWriteMs = 800;
    await ensureDailySchedule(env.client, QUEUE);
    await triggerDailyStart(env.client);
    let sawQueued = false;
    const tasks = await until(async () => {
      const ts = await prisma.advisorTask.findMany({ where: { grantId } });
      if (ts.filter((x) => x.status === 'running').length > 1) throw new Error('同时在干活的超过 1 件');
      if (ts.some((x) => x.status === 'queued') && ts.some((x) => x.status === 'running')) sawQueued = true;
      return ts.length >= 2 && ts.every((x) => x.status === 'done') ? ts : null;
    }, '都做完', 120_000);
    assert.ok(sawQueued, '有一件在干时其余在排队');
    const spans = tasks.map((x) => [x.startedAt!.getTime(), x.finishedAt!.getTime()]).sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < spans.length; i++) assert.ok(spans[i][0] >= spans[i - 1][1], '前一件做完后一件才开工');
  });

  test('多段对话：各回各的，前文、未读、正在干什么都分开；安排的事记着来源，结果回到那段；有事没做完不能删，删了任务还在', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    await perm(grantId, { produce_scripts: 'auto' });
    const orderId = await openOrder(grantId);
    const seen: Record<string, string> = {};
    const base = junDispatch(orderId);
    brain = (req, who) => {
      const asked = ['海报配色', '冷萃那条'].filter((k) => all(req).includes(k));
      if (who === 'jun') seen[asked.join('+')] = all(req);
      return asked.includes('冷萃那条') || who === 'bian' ? base(req, who) : say('用暖黄。');
    };
    const list = async (q = '') => (await api('GET', `/api/ops-plan/conversations${q}`, { token })).body;
    const page = async (id: string, q = '') => (await api('GET', `/api/ops-plan/grants/${grantId}/advisor/messages?conversation=${id}${q}`, { token })).body;
    const del = (id: string) => api('DELETE', `/api/ops-plan/conversations/${id}`, { token });

    const first = await send(token, grantId, '海报配色用什么', 'crid-multi-1', undefined, { conversation: 'new' });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const a = first.body.conversationId;
    assert.equal((await send(token, grantId, '海报配色用什么', 'crid-multi-1', undefined, { conversation: 'new' })).body.conversationId, a, '重发还是同一段');
    await until(async () => (await messages(grantId)).find((m) => m.dedupeKey === 'reply:1'), '第一段的回复');
    slowWriteMs = 1500;
    const b = (await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-multi-2', undefined, { conversation: 'new' })).body.conversationId;
    await until(async () => (await page(b)).activity.some((x: { taskId: string | null }) => x.taskId), '第二段里在干活');
    assert.deepEqual((await page(a)).activity, []);
    const busy = await del(b);
    assert.deepEqual([busy.status, busy.body.code, busy.body.openTasks], [409, 'OPS_CONVERSATION_BUSY', 1]);
    await doneTask(grantId);
    await until(async () => (await messages(grantId)).find((m) => m.kind === 'card'), '结果');
    assert.ok(!Object.keys(seen).some((k) => k.includes('+')), '一段对话看不到另一段说过的');

    const inA = await page(a), inB = await page(b);
    assert.deepEqual(inA.messages.map((m: { from: string }) => m.from), ['boss', 'jun']);
    assert.ok(inB.messages.some((m: { kind: string }) => m.kind === 'card') && inB.messages.some((m: { kind: string }) => m.kind === 'dispatch'));
    assert.deepEqual((await stream(token, grantId)).messages, [], '日常安排里没有它们');
    assert.equal(inA.unread.count, 1);
    const read = await api('POST', `/api/ops-plan/grants/${grantId}/advisor/read`, { token, body: { seq: inA.lastSeq, conversation: a } });
    assert.equal(read.body.unread.count, 0);
    assert.ok((await page(b)).unread.count > 0, '只标了那一段');

    const l = await list();
    assert.deepEqual(l.items.map((c: { id: string; source: string; title: string }) => [c.title, c.source]), [['日常安排', 'advisor'], ['帮我把冷萃那条写一条脚本', 'advisor'], ['海报配色用什么', 'advisor']]);
    assert.deepEqual((await list(`?q=${encodeURIComponent('暖黄')}`)).items.map((c: { id: string }) => c.id), [a]);
    const tasks = async (q = '') => (await api('GET', `/api/ops-plan/grants/${grantId}/advisor/tasks${q}`, { token })).body;
    assert.deepEqual((await tasks()).tasks.map((t: { conversation: unknown }) => t.conversation), [{ id: b, title: '帮我把冷萃那条写一条脚本' }]);
    assert.equal((await tasks(`?conversation=${a}`)).tasks.length, 0);
    assert.deepEqual([(await tasks('?status=failed')).tasks.length, (await tasks('?status=failed')).counts.done], [0, 1]);
    assert.equal((await tasks('?status=what')).status ?? 400, 400);

    await until(async () => (await del(b)).status === 200, '做完就能删', 10_000);
    assert.equal((await page(b)).code, 'OPS_CONVERSATION_NOT_FOUND');
    assert.deepEqual((await tasks()).tasks.map((t: { conversation: unknown }) => t.conversation), [{ id: b, title: null }], '任务保留');
    assert.ok((await messages(grantId)).filter((m) => m.conversationId === b).every((m) => m.text === '' && m.metaJson === null), '内容清掉');
    assert.equal((await send(token, grantId, '帮我把冷萃那条写一条脚本', 'crid-multi-2', undefined, { conversation: 'new' })).status, 404);
  });

  test('以前在老对话里聊过的开通换到参谋运行时：日常安排用新的消息流，老的那段留着查看', async () => {
    const { token, grantId } = await openGrant();
    await allow([]);
    const old = (await api('GET', `/api/ops-plan/grants/${grantId}/chat`, { token })).body;
    await prisma.message.create({ data: { sessionId: old.sessionId, role: 'user', contentJson: { text: '老对话里说的' } } });
    await allow([grantId]);
    const l = (await api('GET', '/api/ops-plan/conversations', { token })).body.items;
    assert.deepEqual(l.map((c: { title: string; source: string; readOnly: boolean }) => [c.title, c.source, c.readOnly]), [['日常安排', 'advisor', false], ['之前的对话', 'chat', true]]);
    assert.equal((await api('GET', `/api/ops-plan/grants/${grantId}/chat?conversation=${l[1].id}`, { token })).body.messages[0].text, '老对话里说的');
    assert.equal((await stream(token, grantId)).conversationId, l[0].id);
    assert.equal((await send(token, grantId, '接着说', 'crid-old-1', undefined, { conversation: l[1].id })).body.code, 'OPS_CONVERSATION_READONLY');
  });

  test('名单外的开通走老路：新接口 409，老的参谋团对话照常', async () => {
    const { token, grantId } = await openGrant();
    await allow(['someone-else']);
    const r = await send(token, grantId, '你好', 'crid-off-1');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'ADVISOR_NOT_ENABLED');
    assert.equal((await api('GET', `/api/ops-plan/grants/${grantId}/advisor/messages`, { token })).status, 409);
    const old = await api('GET', `/api/ops-plan/grants/${grantId}/chat`, { token });
    assert.equal(old.status, 200, JSON.stringify(old.body));
    await setFeatureFlag('advisor-runtime', false);
    __clearFeatureCache();
    assert.equal((await send(token, grantId, '你好', 'crid-off-2')).body.code, 'ADVISOR_NOT_ENABLED', '开关关着也是老路');
  });

  test('开关开着但 Temporal 连不上：回 503 ADVISOR_RUNTIME_UNAVAILABLE，不回落；恢复后同一条重发接着处理', async () => {
    const { token, grantId } = await openGrant();
    await allow([grantId]);
    __setAdvisorSignalerForTest({ signalChat: async () => { throw new Error('连不上'); }, signalDecision: async () => { throw new Error('连不上'); }, startTask: async () => { throw new Error('连不上'); } });
    try {
      const r = await send(token, grantId, '你好', 'crid-down-1');
      assert.equal(r.status, 503);
      assert.equal(r.body.code, 'ADVISOR_RUNTIME_UNAVAILABLE');
      assert.deepEqual([r.body.saved, r.body.seq], [true, 1], '消息已经落库，页面据此说「已收到」');
      const r2 = await send(token, grantId, '在吗', 'crid-down-2');
      assert.deepEqual([r2.status, r2.body.saved, r2.body.seq], [503, true, 2]);
    } finally {
      __setAdvisorSignalerForTest(signalerFor(env.client as never, QUEUE));
    }
    brain = (req, who) => (who === 'jun' ? say('在，说吧。') : bianBrain(req, who));
    const again = await send(token, grantId, '你好', 'crid-down-1');
    assert.equal(again.status, 200);
    assert.equal(again.body.replay, true);
    await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === 'reply:1'), '恢复后的回复');
    // 第二条老板没再点：worker 的补发扫到它（还没回复），补一次信号，照常回复；再扫不重复补（已回 / 10 分钟内补过）。
    assert.deepEqual(await resendUnanswered(env.client as never, QUEUE, { minAgeMs: 0 }), [`${grantId}:2`]);
    await until(async () => (await messages(grantId)).find((x) => x.dedupeKey === 'reply:2'), '补发后的回复');
    assert.deepEqual(await resendUnanswered(env.client as never, QUEUE, { minAgeMs: 0 }), []);
    assert.equal((await messages(grantId)).filter((x) => x.dedupeKey === 'reply:2').length, 1);
    assert.equal((await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId } })).chatCount, 2);
  });
});
