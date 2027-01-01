// 运营方案第五段：参谋团对话（谁来接话由代码定、一次一位、@ 指定、按人筛选、交接说明、协议块解析、
// 动作按权限直接做 / 先问你）与参谋团页（权限、通知频率、暂停、专项暂未开放）。
// 契约 docs/OPS_PLAN_SEGMENT5_CONTRACT.md。全程离线（jwks 打桩，模型走 seam / mock）。
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { prisma } from '../src/db.js';
import { resetIdentityJwksCache } from '../src/services/identity.js';
import { resetIdentityUserCache } from '../src/services/identityProvisioning.js';
import { __resetPlanGate } from '../src/services/planGate.js';
import { setFeatureFlag, setFeatureFlagPayload, __clearFeatureCache } from '../src/services/featureFlag.js';
import { dateKey } from '../src/services/clock.js';
import { addDays, mondayOf } from '../src/services/opsSchedule.js';
import { ORDER_SELECT, grantTasks, type StoredTopic } from '../src/services/opsPlanGrant.js';
import { __setOpsTopicsModelForTest, cleanTags, type TopicsModel } from '../src/services/opsTopics.js';
import { __setOpsWeeklyModelForTest } from '../src/services/opsWeekly.js';
import {
  __setOpsRouteModelForTest, finishOpsReply, keywordAdvisors, opsAsks, opsChatSession, opsSystemBlock, routeAdvisor, runOpsAutoAction, splitOpsBlock,
} from '../src/services/opsChat.js';
import { tickGenerationWorker } from '../src/services/generationWorker.js';
import { confirmedOpsBiz } from '../src/services/opsBiz.js';
import { advisorSettings, permOf } from '../src/services/opsTeam.js';
import { lobbyPlans } from '../src/services/opsLobby.js';
import { bizMetricBlock } from '../src/services/bizMetric.js';
import type { ChatReply } from '../../shared/contracts';
import { __setOpsOutboxSenderForTest, flushPausesNow, pausesBody, PAUSES_PATH } from '../src/services/opsOutbox.js';
import { api, cleanBusiness, closeApp, getApp, login, seedBaseline, uniquePhone } from './helpers.js';

process.env.ADMIN_TOKEN = process.env.ADMIN_TOKEN || 'test-admin-token';
const ISSUER = 'https://id.example.test';
const CLIENT = 'aistar-junshi-grant';
const originalFetch = globalThis.fetch;
let signer: { kid: string; privateKey: KeyObject; jwk: Record<string, unknown> };

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = (obj: unknown) => b64url(Buffer.from(JSON.stringify(obj), 'utf8'));
function machineToken(): string {
  const t = Math.floor(Date.now() / 1000);
  const payload = { iss: ISSUER, iat: t, nbf: t, exp: t + 300, sub: CLIENT, azp: CLIENT, aud: ['junshi-plan-grant'], scope: ['junshi:plan.grant'] };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: signer.kid })}.${b64urlJson(payload)}`;
  return `${input}.${b64url(cryptoSign('sha256', Buffer.from(input, 'utf8'), signer.privateKey))}`;
}
let webUserinfo: Record<string, unknown> | null = null;
/** 声量AI 网页换到的用户令牌（aud 只有 junshi-api）。 */
function webToken(uid: string): string {
  const t = Math.floor(Date.now() / 1000);
  const payload = { iss: ISSUER, iat: t, nbf: t, exp: t + 300, sub: uid, azp: 'web-aiavatar', aud: ['junshi-api'], scope: ['openid', 'phone'], phone_verified: true };
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: signer.kid })}.${b64urlJson(payload)}`;
  return `${input}.${b64url(cryptoSign('sha256', Buffer.from(input, 'utf8'), signer.privateKey))}`;
}
async function uploadDoc(headers: Record<string, string>, name: string, content: string) {
  const boundary = '----junshiLobbyDoc1234567890';
  const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`;
  const res = await (await getApp()).inject({ method: 'POST', url: '/api/knowledge/upload', headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  return { status: res.statusCode, body: res.json() as any };
}
async function s2s(url: string, body: unknown) {
  const app = await getApp();
  const res = await app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken()}` }, payload: body as object });
  return { status: res.statusCode, body: res.json() as any };
}

const mix = (persona: number, knowledge: number, story: number, seeding: number, ad: number) => ({ persona, knowledge, story, seeding, ad });
const PLAN = {
  name: '90 天增长', cycleDays: 90, businessForms: ['local_store'], industries: ['beauty'],
  stages: [
    { name: '定位期', days: 30, mix: mix(35, 45, 20, 0, 0), adCapPercent: 0, metrics: [{ key: 'plays', threshold: 500 }] },
    { name: '涨粉期', days: 30, mix: mix(30, 35, 20, 15, 0), adCapPercent: 0, metrics: [] },
    { name: '转化期', days: 30, mix: mix(20, 30, 15, 25, 10), adCapPercent: 10, metrics: [] },
  ],
  rules: [],
};
let seq = 0;
async function newUser(opts: { junshiPlan?: boolean } = {}) {
  const token = await login(uniquePhone(), '测试老板');
  const uid = `uid-s5-${Date.now()}-${++seq}`;
  await prisma.user.update({
    where: { id: token },
    data: { identityUid: uid, ...(opts.junshiPlan === false ? { planId: null, planExpiresAt: null } : {}) },
  });
  __resetPlanGate();
  return { token, uid };
}
async function openGrant(uid: string, start: Date, permissions: Record<string, string> = {}) {
  const r = await s2s('/api/s2s/ops-plan-openings', {
    source: 'studio', orderNo: `ro-s5-${Date.now()}-${++seq}`, openingId: `opo_${seq}`, identityUid: uid,
    planId: 'official-90d', planKind: 'official', versionId: `opv_${seq}`, versionNumber: 1, planName: '官方 90 天增长方案',
    startsAt: start.toISOString(), expiresAt: new Date(start.getTime() + 90 * 86_400_000).toISOString(),
    quota: { contentCount: 78, revisionsPerItem: 2 }, content: PLAN,
    settings: { reminderTime: '08:00', permissions },
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { grantId: string; orderNo: string };
}
const shanghai = (date: string, hour = 9) => new Date(`${date}T${String(hour).padStart(2, '0')}:00:00+08:00`);
const rowsOf = (grantId: string) => prisma.casefileOrder.findMany({ where: { opsGrantId: grantId }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }], select: ORDER_SELECT });

const topics = (prefix: string): TopicsModel => async ({ user }) => {
  const section = user.split('【本周任务】')[1]?.split('【上周数据】')[0] ?? '';
  const ids = [...section.matchAll(/^- (\S+?)｜/gm)].map((m) => m[1]);
  return {
    live: true, attempts: 1,
    data: { tasks: ids.map((id, i) => ({
      taskId: id, title: `${prefix}${i}`, why: '定位期先讲清楚你是谁', points: ['开头报店名', '讲一件小事'], shootHint: null,
      script: { shots: [{ visual: '店门口', line: '我是楠哥', seconds: 5, shoot: false }, { visual: '手部特写', line: '', seconds: 8, shoot: true }] }, items: [], files: [], sessions: [],
    })) },
  };
};

/** 开始日 = 本周一；一位没有军师套餐、只买了运营方案的用户。 */
async function setup(permissions: Record<string, string> = {}, opts: { junshiPlan?: boolean } = { junshiPlan: false }) {
  const { token, uid } = await newUser(opts);
  const startDate = mondayOf(dateKey());
  const g = await openGrant(uid, shanghai(startDate, 0), permissions);
  const user = await prisma.user.findUniqueOrThrow({ where: { id: token }, select: { id: true, tenantId: true } });
  return { token, uid, g, user, startDate };
}

/** 发一条：SSE 在等 worker，旁边转 worker 直到这条做完。 */
async function send(token: string, grantId: string, body: Record<string, unknown>) {
  const app = await getApp();
  const p = app.inject({ method: 'POST', url: `/api/ops-plan/grants/${grantId}/chat`, headers: { 'content-type': 'application/json', 'x-user-id': token }, payload: body });
  for (let i = 0; i < 100; i++) {
    const done = await Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 20))]);
    if (done) break;
    await tickGenerationWorker();
  }
  const res = await p;
  return { status: res.statusCode, headers: res.headers, text: res.body };
}
const events = (sse: string) => sse.split('\n\n').filter(Boolean).map((b) => {
  const ev = /^event: (.+)$/m.exec(b)?.[1];
  const data = /^data: (.+)$/m.exec(b)?.[1];
  return { ev, data: data ? JSON.parse(data) : null };
});

before(async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  signer = { kid: 'k1', privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' } };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin === ISSUER && url.pathname === '/oauth2/jwks') {
      return new Response(JSON.stringify({ keys: [signer.jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.origin === ISSUER && url.pathname === '/userinfo' && webUserinfo) {
      return new Response(JSON.stringify(webUserinfo), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`未打桩的外部请求：${url.toString()}`);
  }) as typeof fetch;
  await getApp();
  await seedBaseline();
});

after(async () => {
  globalThis.fetch = originalFetch;
  process.env.ID_ISSUER = '';
  delete process.env.JUNSHI_PLAN_GRANT_ENABLED;
  __setOpsTopicsModelForTest(null);
  __setOpsWeeklyModelForTest(null);
  __setOpsRouteModelForTest(null);
  await setFeatureFlagPayload('ops-plan', {});
  await setFeatureFlag('ops-plan', false);
  await closeApp();
});

beforeEach(async () => {
  await cleanBusiness();
  process.env.ID_ISSUER = ISSUER;
  process.env.ID_AUDIENCES = 'quickreel-api,junshi-api';
  process.env.JUNSHI_PLAN_GRANT_ENABLED = 'true';
  process.env.TEST_DEFAULT_PLAN_NAME = '入门版';
  resetIdentityJwksCache();
  resetIdentityUserCache();
  __resetPlanGate();
  __clearFeatureCache();
  await setFeatureFlag('ops-plan', true);
  await setFeatureFlagPayload('ops-plan', {});
  __setOpsTopicsModelForTest(topics('选题'));
  __setOpsWeeklyModelForTest(null);
  __setOpsRouteModelForTest(async () => null);
});

describe('谁来接话、协议块（纯函数）', () => {
  test('关键词只命中一位才算；@ 了谁就是谁；拿不准由诸葛接，不是诸葛接时带交接说明', async () => {
    assert.deepEqual(keywordAdvisors('下周的脚本开头怎么写'), ['bian']);
    assert.deepEqual(keywordAdvisors('团购活动的文案'), ['grow', 'copy']);
    assert.deepEqual(keywordAdvisors('这周怎么样'), []);
    assert.deepEqual(await routeAdvisor('g1', '团购活动的文案', 'ip'), { grantId: 'g1', to: 'ip', advisor: 'ip', handoff: null });
    const kw = await routeAdvisor('g1', '下周的脚本开头怎么写', null);
    assert.equal(kw.advisor, 'bian');
    assert.deepEqual(kw.handoff, { from: 'jun', to: 'bian', text: '诸葛把这条交给易谋（编导）' });
    // 命中多位：问一次便宜的模型；模型没答 / 答非所问 → 诸葛。
    let asked = 0;
    __setOpsRouteModelForTest(async () => { asked += 1; return 'copy'; });
    assert.equal((await routeAdvisor('g1', '团购活动的文案', null)).advisor, 'copy');
    __setOpsRouteModelForTest(async () => { asked += 1; return 'nobody' as never; });
    const fallback = await routeAdvisor('g1', '这周怎么样', null);
    assert.equal(fallback.advisor, 'jun');
    assert.equal(fallback.handoff, null);
    __setOpsRouteModelForTest(async () => { throw new Error('boom'); });
    assert.equal((await routeAdvisor('g1', '这周怎么样', null)).advisor, 'jun');
    assert.equal(asked, 2);
  });

  test('协议块：去掉末尾 <ops>…</ops>（没写完的尾巴也去掉），解析不出只要正文', () => {
    const r = splitOpsBlock('人设定好了。\n\n<ops>{"relay":[{"advisor":"bian","text":"脚本按新口吻改"}],"quote":"谢谢支持"}</ops>');
    assert.equal(r.text, '人设定好了。');
    assert.deepEqual(r.block?.relay, [{ advisor: 'bian', text: '脚本按新口吻改' }]);
    assert.equal(r.block?.quote, '谢谢支持');
    const cut = splitOpsBlock('好的。<ops>{"quote":"半');
    assert.equal(cut.text, '好的。');
    assert.equal(cut.block, null);
    assert.deepEqual(splitOpsBlock('没有协议块'), { text: '没有协议块', block: null });
  });
});

describe('参谋团对话', () => {
  test('开关关着 404', async () => {
    const { token, g } = await setup();
    await setFeatureFlag('ops-plan', false);
    assert.equal((await api('GET', `/api/ops-plan/grants/${g.grantId}/chat`, { token })).status, 404);
    assert.equal((await api('GET', `/api/ops-plan/grants/${g.grantId}/team`, { token })).status, 404);
  });

  test('只买了运营方案：能发、不扣军师额度；@ 指定、交接说明、按人筛选；会话不进现有列表；重发不重复记条数', async () => {
    const { token, g, user } = await setup();
    // 没有军师套餐：现有对话照旧被拦，运营方案的写接口放行。
    assert.equal((await api('POST', '/api/generate', { token, body: { text: '你好', clientRequestId: 'x-1' } })).status, 403);

    const first = await send(token, g.grantId, { text: '下周的脚本开头怎么写', clientRequestId: 'ops-1' });
    assert.equal(first.status, 200, first.text);
    assert.match(String(first.headers['cache-control']), /no-transform/);
    const ev = events(first.text);
    const adv = ev.find((e) => e.ev === 'advisor');
    const { conversationId, ...who } = adv!.data;
    assert.deepEqual(who, { advisor: 'bian', to: null, handoff: { from: 'jun', to: 'bian', text: '诸葛把这条交给易谋（编导）' } });
    assert.ok(ev.some((e) => e.ev === 'done'));

    const job = await prisma.generationJob.findFirstOrThrow({ where: { userId: user.id, clientRequestId: 'ops-1' } });
    assert.equal(job.quotaReserved, 0);
    assert.equal(job.settlementStatus, 'none', '不扣军师 token 额度：没有预留也没有结算');
    assert.equal((job.requestJson as any).ops.billJunshi, false);

    const second = await send(token, g.grantId, { text: '人设要不要换', clientRequestId: 'ops-2', to: 'ip' });
    assert.equal(second.status, 200, second.text);
    // 同一 clientRequestId 重发：接回原来那轮，不再记条数、不重新分配。
    const again = await send(token, g.grantId, { text: '人设要不要换', clientRequestId: 'ops-2', to: 'ip' });
    assert.equal(again.status, 200);

    const view = (await api('GET', `/api/ops-plan/grants/${g.grantId}/chat`, { token })).body;
    assert.equal(view.conversationId, conversationId, '不带 conversation 就是日常安排');
    assert.equal(view.title, '日常安排');
    assert.equal(view.header.sellJunshiPlan, false);
    assert.equal(view.header.diagnosed, false);
    assert.equal(view.advisors.length, 5);
    assert.equal(view.specialists.length, 8);
    assert.ok(view.specialists.every((s: any) => s.open === false && s.points === null));
    assert.equal(view.generating, null);
    assert.equal(view.dailyLeft, 48);
    assert.deepEqual(view.messages.map((m: any) => [m.mine, m.to, m.advisor]), [[true, null, null], [false, null, 'bian'], [true, 'ip', null], [false, 'ip', 'ip']]);
    assert.equal(view.messages[1].handoff.text, '诸葛把这条交给易谋（编导）');
    assert.ok(view.messages[1].text.length > 0);

    const onlyIp = (await api('GET', `/api/ops-plan/grants/${g.grantId}/chat?advisor=ip`, { token })).body;
    assert.deepEqual(onlyIp.messages.map((m: any) => [m.mine, m.advisor]), [[true, null], [false, 'ip']]);
    assert.equal((await api('GET', `/api/ops-plan/grants/${g.grantId}/chat?advisor=nobody`, { token })).status, 404);

    // 参谋团对话不进现有会话列表；现有 /generate 也不能往里写。
    const sessions = (await api('GET', '/api/sessions', { token })).body;
    assert.equal(sessions.length, 0);
    const other = await setup({}, { junshiPlan: true });
    const otherSession = await opsChatSession(other.user, await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: other.g.grantId } }));
    const sneaky = await api('POST', '/api/generate', { token: other.token, body: { text: '你好', sessionId: otherSession.id, clientRequestId: 'x-2' } });
    assert.equal(sneaky.status, 404);

    // 别人的开通看不到。
    assert.equal((await api('GET', `/api/ops-plan/grants/${g.grantId}/chat`, { token: other.token })).status, 404);
  });

  test('每天条数到了 429；参数不合法 400；撤销后不能再发', async () => {
    const { token, g } = await setup();
    await setFeatureFlagPayload('ops-plan', { advisorDailyMessages: 1 });
    assert.equal((await send(token, g.grantId, { text: '这周怎么样', clientRequestId: 'd-1' })).status, 200);
    const over = await send(token, g.grantId, { text: '还有呢', clientRequestId: 'd-2' });
    assert.equal(over.status, 429);
    assert.equal(JSON.parse(over.text).code, 'OPS_CHAT_DAILY_LIMIT');
    assert.equal(JSON.parse(over.text).error, '今天的 1 条已经用完，明天 0 点恢复');
    assert.equal((await send(token, g.grantId, { text: '', clientRequestId: 'd-3' })).status, 400);
    assert.equal((await send(token, g.grantId, { text: '找专项', clientRequestId: 'd-4', to: 'strat' })).status, 400);
    const sp = await api('POST', `/api/ops-plan/grants/${g.grantId}/specialists/strat/requests`, { token, body: { text: '做个体检', clientRequestId: 'sp-1' } });
    assert.equal(sp.status, 409);
    assert.equal(sp.body.code, 'OPS_SPECIALIST_CLOSED');
  });
});

describe('开通前的诸葛对话（§11）', () => {
  async function sendLobby(token: string, body: Record<string, unknown>) {
    const app = await getApp();
    const p = app.inject({ method: 'POST', url: '/api/ops-plan/lobby/chat', headers: { 'content-type': 'application/json', 'x-user-id': token }, payload: body });
    for (let i = 0; i < 100; i++) {
      const done = await Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 20))]);
      if (done) break;
      await tickGenerationWorker();
    }
    const res = await p;
    return { status: res.statusCode, text: res.body };
  }

  test('没开通、没军师套餐也能问；只有诸葛；页面和方案进材料；不进会话列表；开通后单独一段、只能查看', async () => {
    const { token, uid } = await newUser({ junshiPlan: false });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: token }, select: { id: true, tenantId: true } });
    const empty = (await api('GET', '/api/ops-plan/lobby/chat', { token })).body;
    assert.deepEqual(empty, { sessionId: null, grantId: null, generating: null, messages: [], hasMore: false, dailyLeft: 20 });

    const plans = [
      { id: 'p90', name: '官方 90 天方案', kind: 'official', cycleDays: 90, priceYuan: 2999, contentCount: 78, stages: [{ name: '定位期', days: 30 }] },
      { id: '', name: '不合法的丢掉' },
    ];
    const r = await sendLobby(token, { text: '为什么先不挂团购', clientRequestId: 'lb-1', page: 'diagnose', plans });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(events(r.text).find((e) => e.ev === 'advisor')?.data, { advisor: 'jun', to: null, handoff: null });
    const view = (await api('GET', '/api/ops-plan/lobby/chat', { token })).body;
    assert.deepEqual(view.messages.map((m: any) => [m.mine, m.advisor, m.action]), [[true, null, null], [false, 'jun', null]]);
    assert.ok(view.messages[1].text.length > 0);
    assert.equal(view.dailyLeft, 19);
    // 同一 clientRequestId 重发接回原来那轮，不多算。
    assert.equal((await sendLobby(token, { text: '为什么先不挂团购', clientRequestId: 'lb-1' })).status, 200);
    assert.equal((await api('GET', '/api/ops-plan/lobby/chat', { token })).body.dailyLeft, 19);

    // 不扣军师 token 额度；材料里有页面、页面上的方案（照抄价格），没有参谋团的动作清单。
    const job = await prisma.generationJob.findFirstOrThrow({ where: { userId: user.id, clientRequestId: 'lb-1' } });
    assert.equal(job.quotaReserved, 0);
    const turn = (job.requestJson as any).ops;
    assert.equal(turn.grantId, `lobby:${user.id}`);
    assert.equal(turn.lobby.plans.length, 1);
    const sys = await opsSystemBlock(user, turn);
    assert.ok(sys.includes('【老板现在在看的页面】\n诊断结果'), sys.slice(-800));
    assert.ok(sys.includes('- 官方 90 天方案｜官方方案｜90 天｜¥2999｜78 条｜-｜定位期 30 天'), sys.slice(-800));
    assert.ok(sys.includes('（还没做诊断）') && !sys.includes('【可以记的企业资料】') && !sys.includes('<ops>'));

    // 不进现有会话列表，/generate 也写不进去。
    assert.equal((await api('GET', '/api/sessions', { token })).body.length, 0);
    assert.ok([403, 404].includes((await api('POST', '/api/generate', { token, body: { text: 'x', sessionId: view.sessionId, clientRequestId: 'lb-x' } })).status));

    // 开通：这段历史归到「开通方案前」，日常安排从头开始；之后开通前的入口 409。
    const g = await openGrant(uid, shanghai(mondayOf(dateKey()), 0));
    const after = (await api('GET', '/api/ops-plan/lobby/chat', { token })).body;
    assert.equal(after.grantId, g.grantId);
    assert.equal(after.sessionId, null);
    assert.deepEqual((await api('GET', `/api/ops-plan/grants/${g.grantId}/chat`, { token })).body.messages, []);
    const list = (await api('GET', '/api/ops-plan/conversations', { token })).body.items;
    assert.deepEqual(list.map((c: any) => [c.kind, c.group, c.readOnly, c.grantId]), [['daily', 'today', false, g.grantId], ['before', 'before', true, g.grantId]]);
    const chat = (await api('GET', `/api/ops-plan/grants/${g.grantId}/chat?conversation=${list[1].id}`, { token })).body;
    assert.equal(chat.sessionId, view.sessionId);
    assert.equal(chat.readOnly, true);
    assert.deepEqual(chat.messages.map((m: any) => [m.mine, m.advisor]), [[true, null], [false, 'jun']]);
    const closed = await send(token, g.grantId, { text: '接着问', clientRequestId: 'lb-3', conversation: list[1].id });
    assert.equal(closed.status, 409);
    assert.equal(JSON.parse(closed.text).code, 'OPS_CONVERSATION_READONLY');
    // 原文不进新对话，但老板说过的话当背景带上。
    const material = await opsSystemBlock(user, { grantId: g.grantId, to: null, advisor: 'jun', handoff: null });
    assert.ok(material.includes('【开通方案前老板说过的】') && material.includes('- 为什么先不挂团购'));
    const blocked = await sendLobby(token, { text: '还有呢', clientRequestId: 'lb-2' });
    assert.equal(blocked.status, 409);
    assert.equal(JSON.parse(blocked.text).code, 'OPS_PLAN_ALREADY_ACTIVE');

    // 出选题时看得到老板在对话里说过的（含开通前跟诸葛说的）：资料只写「美业」时靠它知道做美甲（2026-12-09 三边联调）。
    let seen = '';
    const base = topics('选题');
    __setOpsTopicsModelForTest(async (args) => { seen = args.user; return base(args); });
    assert.equal((await api('POST', `/api/ops-plan/grants/${g.grantId}/topics`, { token, body: { week: 1 } })).status, 200);
    assert.ok(seen.includes('【老板在对话里说过的】') && seen.includes('- 为什么先不挂团购'), seen.slice(0, 1500));
  });

  test('能带资料：网页用户没军师套餐也能上传，传完就能发，正文进这一轮和下一句追问，历史里看得到', async () => {
    const { token, uid } = await newUser({ junshiPlan: false });
    const web = { authorization: `Bearer ${webToken(uid)}` };
    const user = await prisma.user.findUniqueOrThrow({ where: { id: token }, select: { id: true, tenantId: true } });

    const { phone } = await prisma.user.findUniqueOrThrow({ where: { id: token }, select: { phone: true } });
    webUserinfo = { sub: uid, phone_verified: true, phone_number: phone, phone_number_verified: true };

    // 小程序老登录态照旧要套餐；网页令牌放行。
    const legacy = await uploadDoc({ 'x-user-id': token }, '报价.txt', '美甲 168 元');
    assert.equal(legacy.status, 403);
    assert.equal(legacy.body.code, 'PLAN_REQUIRED');
    const up = await uploadDoc(web, '门店介绍.txt', `滨江店主打手绘美甲，单次 168 元，周末约满。${'店里常年做基础护理。'.repeat(30)}尾款到店再付。`);
    assert.equal(up.status, 200, JSON.stringify(up.body));

    const refs = [{ kind: 'knowledge', id: up.body.id, label: '门店介绍.txt' }];
    const r = await sendLobby(token, { text: '看看这份介绍', clientRequestId: 'lf-1', page: 'welcome', refs });
    assert.equal(r.status, 200, r.text);
    const view = (await api('GET', '/api/ops-plan/lobby/chat', { token })).body;
    assert.deepEqual(view.messages[0].refs, refs);
    assert.equal(view.messages[1].refs, undefined);
    const job = await prisma.generationJob.findFirstOrThrow({ where: { userId: user.id, clientRequestId: 'lf-1' } });
    assert.deepEqual((job.requestJson as any).refs, refs);
    // 传完马上就发，正文由后端等好：这一轮给模型的材料里有全文；下一句没再带资料，全文还在。
    const material = async (clientRequestId: string) => JSON.stringify((await prisma.generationJob.findFirstOrThrow({ where: { userId: user.id, clientRequestId } })).contextJson);
    assert.ok((await material('lf-1')).includes('尾款到店再付'));
    assert.equal((await sendLobby(token, { text: '那价格呢', clientRequestId: 'lf-1b' })).status, 200);
    assert.ok((await material('lf-1b')).includes('尾款到店再付'));

    // 只收图片和资料；开关关着上传也照旧拦。
    assert.equal((await sendLobby(token, { text: 'x', clientRequestId: 'lf-2', refs: [{ kind: 'report', id: 'r1', label: '报告' }] })).status, 400);
    await setFeatureFlag('ops-plan', false);
    assert.equal((await uploadDoc(web, '报价.txt', '美甲 168 元')).status, 403);
  });

  test('每天条数到了 429；参数不合法 400；开关关着 404', async () => {
    const { token } = await newUser({ junshiPlan: false });
    await setFeatureFlagPayload('ops-plan', { lobbyDailyMessages: 1 });
    assert.equal((await sendLobby(token, { text: '哪个方案适合我', clientRequestId: 'lq-1', page: 'market' })).status, 200);
    const over = await sendLobby(token, { text: '还有呢', clientRequestId: 'lq-2' });
    assert.equal(over.status, 429);
    assert.equal(JSON.parse(over.text).code, 'OPS_LOBBY_DAILY_LIMIT');
    assert.equal((await sendLobby(token, { text: '', clientRequestId: 'lq-3' })).status, 400);
    assert.equal((await sendLobby(token, { text: 'x', clientRequestId: 'lq-4', page: 'nowhere' })).status, 400);
    assert.equal(lobbyPlans([{ id: 'a', name: 'A', priceYuan: -1 }, { id: 'b', name: 'B' }, { id: 'b', name: 'B2' }]).map((p) => p.id).join(), 'b');
    await setFeatureFlag('ops-plan', false);
    assert.equal((await api('GET', '/api/ops-plan/lobby/chat', { token })).status, 404);
  });
});

describe('收费规则开关与用量', () => {
  test('切到「要军师套餐」：没套餐的 403；有套餐的照军师对话预留 token 额度；用量按开通可查', async () => {
    await setFeatureFlagPayload('ops-plan', { advisorRequireJunshiPlan: true });
    const a = await setup();
    const blocked = await send(a.token, a.g.grantId, { text: '这周怎么样', clientRequestId: 'b-1' });
    assert.equal(blocked.status, 403, blocked.text);
    assert.equal(JSON.parse(blocked.text).code, 'PLAN_REQUIRED');

    const b = await setup({}, { junshiPlan: true });
    const ok = await send(b.token, b.g.grantId, { text: '这周怎么样', clientRequestId: 'b-2' });
    assert.equal(ok.status, 200, ok.text);
    const job = await prisma.generationJob.findFirstOrThrow({ where: { userId: b.user.id, clientRequestId: 'b-2' } });
    assert.equal((job.requestJson as any).ops.billJunshi, true);
    assert.ok(job.quotaReserved > 0 || job.settlementStatus !== 'none', '要扣军师额度时照常预留');

    const usage = await api('GET', `/api/admin/ops-plan/grants/${b.g.grantId}/chat-usage`);
    assert.equal(usage.status, 200);
    assert.equal(usage.body.messages, 1);
    assert.equal(usage.body.totalTokens, 0, 'mock 不发起 provider，不记用量');
  });
});

describe('两份经营数据谁为准', () => {
  test('有生效中运营方案：已确认的运营方案数据为准，没有的项回落周报；待确认的不算；没有方案照旧', async () => {
    const a = await setup({}, { junshiPlan: true });
    const ws = mondayOf(dateKey());
    await prisma.bizMetricWeekly.create({ data: { tenantId: a.user.tenantId, userId: a.user.id, weekStart: ws, metricsJson: { avg_order_value: 50, cac: 30 } } });
    await prisma.opsBizMetric.create({ data: { tenantId: a.user.tenantId, userId: a.user.id, key: 'avg_order_value', period: '', value: 88, status: 'confirmed', sourceKind: 'manual', confirmedAt: new Date() } });
    await prisma.opsBizMetric.create({ data: { tenantId: a.user.tenantId, userId: a.user.id, key: 'revenue', period: '', value: 9999, status: 'pending', sourceKind: 'chat' } });
    const ops = await confirmedOpsBiz(a.user);
    // 参谋的材料里列出系统真记着的数，待确认的标出来（2026-12-09 真实模型验证：说「记上了」却没带动作，下一轮又说「已经记过」）。
    const sys = await opsSystemBlock(a.user, { grantId: a.g.grantId, to: null, advisor: 'jun', handoff: null });
    const recorded = sys.slice(sys.indexOf('【系统里记着的经营数据】'));
    assert.ok(recorded.includes('9999 元（待老板确认）') && recorded.includes('88 元'), recorded.slice(0, 300));
    assert.deepEqual(ops!.map((o) => [o.key, o.value]), [['avg_order_value', 88]]);
    const block = (await bizMetricBlock(a.user.id, null, ops))!;
    assert.ok(block.includes('88元') && block.includes('cac 30'), block);
    assert.ok(!block.includes('50') && !block.includes('9999'), block);

    // 撤销后（没有生效中的方案）：照旧只读周报。
    await prisma.opsPlanGrant.update({ where: { id: a.g.grantId }, data: { status: 'revoked' } });
    assert.equal(await confirmedOpsBiz(a.user), null);
    const old = (await bizMetricBlock(a.user.id, null, null))!;
    assert.ok(old.startsWith('【经营序列') && old.includes('avg_order_value 50'), old);
  });
});

describe('动作：按权限直接做 / 先问你', () => {
  async function reply(ctx: Awaited<ReturnType<typeof setup>>, advisor: string, text: string) {
    const row = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: ctx.g.grantId } });
    const session = await opsChatSession(ctx.user, row);
    const turn = { grantId: row.id, to: null, advisor, handoff: null };
    const content = await finishOpsReply(ctx.user, turn, { text } as ChatReply);
    const m = await prisma.message.create({ data: { sessionId: session.id, role: 'assistant', contentJson: content as object } });
    return { m, content, turn, session };
  }

  test('```ask 写在协议块前面：去掉协议块后剥掉，选项照样出（2026-12-09 真实模型验证）', async () => {
    const ctx = await setup();
    const { content } = await reply(ctx, 'ip', '你更愿意哪种？\n\n```ask\n[{"q":"哪种出镜方式？","options":["边干边讲","有人提问我来答"]}]\n```\n<ops>{"relay":[]}</ops>');
    assert.equal(content.text, '你更愿意哪种？');
    assert.deepEqual(content.asks, [{ q: '哪种出镜方式？', options: ['边干边讲', '有人提问我来答'] }]);
  });

  test('追问写成 <ask> 标签（2026-12-09 三边联调）：标签去掉，能解析的并进选项；原来的 ```ask 照旧', async () => {
    const ctx = await setup();
    const { content } = await reply(ctx, 'jun', '先问你两件事。\n<ask>{"q":"下周想多接哪类客人？","options":["新客","老客带新客"]}</ask>\n<ask>[{"q":"每周能拍几次？","options":["1 次","2 到 3 次"]}]</ask>\n<ops>{"relay":[]}</ops>');
    assert.equal(content.text, '先问你两件事。');
    assert.deepEqual(content.asks, [{ q: '下周想多接哪类客人？', options: ['新客', '老客带新客'] }, { q: '每周能拍几次？', options: ['1 次', '2 到 3 次'] }]);
    // 没写完的标签、解析不出的标签：都从正文去掉。
    assert.deepEqual(opsAsks('好的。\n<ask>{"q":"半'), { text: '好的。' });
    assert.deepEqual(opsAsks('好的。<ask>不是 JSON</ask>'), { text: '好的。' });
    assert.deepEqual(opsAsks('哪种？\n\n```ask\n[{"q":"哪种？","options":["甲","乙"]}]\n```').asks, [{ q: '哪种？', options: ['甲', '乙'] }]);
  });

  test('易谋换选题默认先问你：点确认才换；拒绝后再点 409；谁能提、参数照材料，不合规的丢掉', async () => {
    const ctx = await setup();
    const gen = await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/topics`, { token: ctx.token, body: { week: 2 } });
    assert.equal(gen.status, 200, JSON.stringify(gen.body));
    const rows = await rowsOf(ctx.g.grantId);
    const t = rows.find((o) => o.opsTopicJson && o.date > dateKey())!;
    __setOpsTopicsModelForTest(topics('新方向'));

    const { m, content } = await reply(ctx, 'bian', `换一个更接地气的。\n<ops>{"relay":[{"advisor":"ip","text":"口吻我看过了"},{"advisor":"bian","text":"自己接自己"},{"advisor":"nobody","text":"x"}],"action":{"type":"retopic","params":{"taskId":"${t.id}","direction":"讲老客回头"}}}</ops>`);
    assert.equal(content.text, '换一个更接地气的。');
    assert.deepEqual(content.ops!.relay, [{ advisor: 'ip', text: '口吻我看过了' }]);
    assert.deepEqual({ ...content.ops!.action, params: undefined }, { type: 'retopic', label: '调整计划', params: undefined, state: 'pending', mode: 'confirm', result: null });

    // 诸葛不能换选题；不属于这份开通的任务、没方向的都丢掉。
    assert.equal((await reply(ctx, 'jun', `<ops>{"action":{"type":"retopic","params":{"taskId":"${t.id}","direction":"x"}}}</ops>`)).content.ops!.action, null);
    assert.equal((await reply(ctx, 'bian', '<ops>{"action":{"type":"retopic","params":{"taskId":"nope","direction":"x"}}}</ops>')).content.ops!.action, null);
    assert.equal((await reply(ctx, 'bian', `<ops>{"action":{"type":"retopic","params":{"taskId":"${t.id}"}}}</ops>`)).content.ops!.action, null);

    const url = `/api/ops-plan/grants/${ctx.g.grantId}/chat/actions/${m.id}`;
    const ok = await api('POST', url, { token: ctx.token, body: { decision: 'accept' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.action.state, 'done');
    assert.match(ok.body.action.result, /^已把《选题\d+》换成《新方向\d+》$/);
    const after = (await rowsOf(ctx.g.grantId)).find((o) => o.id === t.id)!;
    assert.match((after.opsTopicJson as unknown as StoredTopic).title, /^新方向/);
    assert.equal((await api('POST', url, { token: ctx.token, body: { decision: 'reject' } })).status, 409);

    // 拒绝：只改状态。
    const { m: m2 } = await reply(ctx, 'bian', `<ops>{"action":{"type":"retopic","params":{"taskId":"${t.id}","direction":"讲手艺"}}}</ops>`);
    const no = await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/chat/actions/${m2.id}`, { token: ctx.token, body: { decision: 'reject' } });
    assert.equal(no.body.action.state, 'rejected');
    assert.equal((await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/chat/actions/${m.id}x`, { token: ctx.token, body: { decision: 'accept' } })).status, 404);

    // 待你处理的条数：已处理的不算。
    const { m: m3 } = await reply(ctx, 'bian', `<ops>{"action":{"type":"retopic","params":{"taskId":"${t.id}","direction":"讲环境"}}}</ops>`);
    void m3;
    const view = (await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/chat`, { token: ctx.token })).body;
    assert.equal(view.advisors.find((a: any) => a.key === 'bian').pending, 1);
  });

  test('没做成的建议能再点重试或暂不处理；调模型第一下抛错自动再试一次；你处理过的事按时间进「今天的协作」（2026-12-10）', async () => {
    const ctx = await setup();
    assert.equal((await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/topics`, { token: ctx.token, body: { week: 2 } })).status, 200);
    const t = (await rowsOf(ctx.g.grantId)).find((o) => o.opsTopicJson && o.date > dateKey())!;
    const act = (id: string, decision: 'accept' | 'reject') =>
      api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/chat/actions/${id}`, { token: ctx.token, body: { decision } });
    const ask = async (direction: string) =>
      (await reply(ctx, 'bian', `<ops>{"action":{"type":"retopic","params":{"taskId":"${t.id}","direction":"${direction}"}}}</ops>`)).m.id;
    const invalid: TopicsModel = async () => ({ live: true, attempts: 2, data: null });

    // 没做成：记下原因和你点的时间；再点一次就是重试，做成后再点 409。
    __setOpsTopicsModelForTest(invalid);
    const m1 = await ask('讲老客回头');
    const failed = await act(m1, 'accept');
    assert.equal(failed.status, 200, JSON.stringify(failed.body));
    assert.equal(failed.body.action.state, 'failed');
    assert.ok(failed.body.action.result);
    assert.ok(failed.body.action.decidedAt);
    __setOpsTopicsModelForTest(topics('重试'));
    const ok = await act(m1, 'accept');
    assert.equal(ok.body.action.state, 'done');
    assert.match(ok.body.action.result, /《重试\d+》/);
    assert.equal((await act(m1, 'accept')).status, 409);

    // 没做成的也能暂不处理，原因清掉。
    __setOpsTopicsModelForTest(invalid);
    const m2 = await ask('讲手艺');
    assert.equal((await act(m2, 'accept')).body.action.state, 'failed');
    const no = await act(m2, 'reject');
    assert.equal(no.body.action.state, 'rejected');
    assert.equal(no.body.action.result, null);

    // 第一下抛错（网络、超时）：自动再试一次，用户看不到失败；两次都抛错才算没做成。
    // 出选题每天有次数上限，上面已经用了 5 次，清零免得撞上。
    await prisma.opsPlanGrant.update({ where: { id: ctx.g.grantId }, data: { topicGenCount: 0 } });
    let calls = 0;
    __setOpsTopicsModelForTest(async (args) => (++calls === 1 ? { live: true, attempts: 1, data: null } : topics('再试')(args)));
    const m3 = await ask('讲环境');
    assert.equal((await act(m3, 'accept')).body.action.state, 'done');
    assert.equal(calls, 2);
    calls = 0;
    __setOpsTopicsModelForTest(async () => { calls++; return { live: true, attempts: 1, data: null }; });
    const m4 = await ask('讲价格');
    const down = await act(m4, 'accept');
    assert.equal(down.body.action.state, 'failed');
    assert.equal(calls, 2);

    // 今天的协作：你处理过的三件按时间排进去（没做成的不算）；没做成的不算待你处理，所以链上没有「待你处理」这一步。
    const team = (await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/team`, { token: ctx.token })).body;
    const you = team.chain.filter((c: any) => c.advisor === null);
    assert.deepEqual(you.map((c: any) => c.done), [true, true, true]);
    const ats = team.chain.map((c: any) => c.at);
    assert.deepEqual(ats, [...ats].sort());
    assert.equal(team.pending, 0);
  });

  test('声量AI 改设置（SETTINGS）：只收更大的版本号；同版重发算 applied；改到的权限盖掉军师页的改动；撤销后 revoked', async () => {
    const ctx = await setup({ produce_scripts: 'auto', adjust_plan: 'confirm' });
    const row = () => prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: ctx.g.grantId } });
    const g0 = await row();
    const S = '/api/s2s/ops-plan-openings/settings';
    const body = (rev: number, permissions: Record<string, string>, reminderTime = '21:00') => ({
      source: 'studio', orderNo: g0.orderNo, openingId: g0.openingId, identityUid: g0.identityUid,
      settings: { reminderTime, permissions }, settingsRevision: rev, updatedAt: new Date().toISOString(),
    });
    // 军师参谋团页先把易谋的「写脚本」改成先问你、诸葛的「调整计划」改成直接做。
    for (const [k, grants] of [['bian', { produce_scripts: 'confirm' }], ['jun', { adjust_plan: 'auto' }]] as const) {
      assert.equal((await api('PUT', `/api/ops-plan/grants/${ctx.g.grantId}/team/advisors/${k}`, { token: ctx.token, body: { grants } })).status, 200);
    }
    // 声量AI 第 2 版先到：只改了 adjust_plan → 诸葛按声量AI 的，易谋保留军师页的改动。
    const v2 = { produce_scripts: 'auto', reply_comments: 'auto', suggest_campaigns: 'auto', adjust_plan: 'confirm' };
    let r = await s2s(S, body(2, { ...v2 }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { status: 'applied', settingsRevision: 2 });
    let st = await advisorSettings(await row());
    assert.equal(permOf(st, 'jun', 'adjust_plan'), 'auto', 'adjust_plan 没变（confirm → confirm），军师页的改动保留');
    assert.equal(permOf(st, 'bian', 'produce_scripts'), 'confirm');
    // 同一版重发、内容一样：applied；第 1 版晚到：stale，不改。
    assert.equal((await s2s(S, body(2, { ...v2 }))).body.status, 'applied');
    assert.equal((await s2s(S, body(1, { ...v2, adjust_plan: 'auto' }))).body.status, 'stale');
    assert.equal((await s2s(S, body(2, { ...v2, adjust_plan: 'auto' }))).body.status, 'stale');
    // 第 3 版改了 produce_scripts：盖掉军师页的「先问你」。
    r = await s2s(S, body(3, { ...v2, produce_scripts: 'confirm', adjust_plan: 'auto' }, '07:30'));
    assert.equal(r.body.status, 'applied');
    st = await advisorSettings(await row());
    assert.equal(permOf(st, 'bian', 'produce_scripts'), 'confirm');
    assert.equal(permOf(st, 'jun', 'adjust_plan'), 'auto');
    const g3 = await row();
    assert.equal(g3.settingsRevision, 3);
    assert.equal((g3.settingsJson as any).reminderTime, '07:30');
    const over = await prisma.opsAdvisorSetting.findMany({ where: { grantId: ctx.g.grantId } });
    assert.ok(over.every((o) => !('produce_scripts' in ((o.grantsJson as object) ?? {})) && !('adjust_plan' in ((o.grantsJson as object) ?? {}))), JSON.stringify(over));
    // 对不上的开通、没有的开通、坏参数。
    assert.equal((await s2s(S, { ...body(4, v2), identityUid: 'someone-else' })).status, 409);
    assert.equal((await s2s(S, { ...body(4, v2), orderNo: 'ro-none' })).status, 404);
    assert.equal((await s2s(S, { ...body(4, v2), settingsRevision: 0 })).status, 400);
    // 撤销后：revoked。
    await s2s('/api/s2s/ops-plan-openings/revoke', { source: 'studio', orderNo: g0.orderNo });
    assert.deepEqual((await s2s(S, body(5, v2))).body, { status: 'revoked', settingsRevision: 3 });
  });

  test('权限改成直接做：服务端直接换；记企业资料恒为直接做，原来没填的直接填入能撤销，和现在不一样的等核对', async () => {
    const ctx = await setup();
    const gen = await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/topics`, { token: ctx.token, body: { week: 2 } });
    assert.equal(gen.status, 200, JSON.stringify(gen.body));
    const t = (await rowsOf(ctx.g.grantId)).find((o) => o.opsTopicJson && o.date > dateKey())!;
    const put = await api('PUT', `/api/ops-plan/grants/${ctx.g.grantId}/team/advisors/bian`, { token: ctx.token, body: { grants: { swap_topics: 'auto' } } });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    __setOpsTopicsModelForTest(topics('自动'));
    const r = await reply(ctx, 'bian', `<ops>{"action":{"type":"retopic","params":{"taskId":"${t.id}","direction":"讲老客"}}}</ops>`);
    assert.equal(r.content.ops!.action!.mode, 'auto');
    await runOpsAutoAction(ctx.user, r.turn as never, r.m.id);
    const done = (await prisma.message.findUniqueOrThrow({ where: { id: r.m.id } })).contentJson as unknown as ChatReply;
    assert.equal(done.ops!.action!.state, 'done');
    // 先问你的动作服务端不会自己做；用户也不能点直接做的动作。
    assert.equal((await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/chat/actions/${r.m.id}`, { token: ctx.token, body: { decision: 'accept' } })).status, 409);

    const p = await reply(ctx, 'ip', '<ops>{"action":{"type":"record_profile","params":{"key":"catchphrase","value":"放心交给楠哥"}}}</ops>');
    assert.equal(p.content.ops!.action!.mode, 'auto');
    await runOpsAutoAction(ctx.user, p.turn as never, p.m.id);
    const pd = (await prisma.message.findUniqueOrThrow({ where: { id: p.m.id } })).contentJson as unknown as ChatReply;
    const itemOf = async () => (await api('GET', '/api/business-profile', { token: ctx.token })).body.sections.flatMap((s: any) => s.items).find((i: any) => i.key === 'catchphrase');
    const fill = async (id: string) => (await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/chat`, { token: ctx.token })).body.messages.find((m: any) => m.id === id).action.profile;
    assert.deepEqual([pd.ops!.action!.profile!.state, pd.ops!.action!.profile!.page], ['filled', 'person']);
    assert.deepEqual([(await itemOf()).value, (await itemOf()).status], ['放心交给楠哥', 'confirmed']);
    // 再说一次同样的：没有新填什么，不给撤销，免得撤掉已有的。
    const same = await reply(ctx, 'ip', '<ops>{"action":{"type":"record_profile","params":{"key":"catchphrase","value":"放心交给楠哥"}}}</ops>');
    await runOpsAutoAction(ctx.user, same.turn as never, same.m.id);
    assert.equal(await fill(same.m.id), undefined);
    // 换个说法：原来的不动，等核对。
    const diff = await reply(ctx, 'ip', '<ops>{"action":{"type":"record_profile","params":{"key":"catchphrase","value":"来了就是朋友"}}}</ops>');
    await runOpsAutoAction(ctx.user, diff.turn as never, diff.m.id);
    assert.equal((await fill(diff.m.id)).state, 'pending');
    assert.equal((await itemOf()).replaces.value, '放心交给楠哥');
    assert.equal((await api('DELETE', `/api/business-profile/items/catchphrase?ref=${encodeURIComponent((await itemOf()).ref)}`, { token: ctx.token })).status, 200);
    // 撤销已填入的。
    assert.equal((await api('DELETE', `/api/business-profile/items/catchphrase?ref=${encodeURIComponent((await fill(p.m.id)).ref)}`, { token: ctx.token })).status, 200);
    assert.equal((await fill(p.m.id)).state, 'undone');
    assert.equal(await itemOf(), undefined);
    // 证件号不记。
    const no = await reply(ctx, 'ip', '<ops>{"action":{"type":"record_profile","params":{"key":"persona","value":"身份证 11010519491231002X"}}}</ops>');
    await runOpsAutoAction(ctx.user, no.turn as never, no.m.id);
    assert.equal(await fill(no.m.id), undefined);

    // 记经营数据：只有诸葛、青衍能提。
    assert.equal((await reply(ctx, 'copy', '<ops>{"action":{"type":"record_biz","params":{"key":"revenue","value":80000}}}</ops>')).content.ops!.action, null);
    const b = await reply(ctx, 'grow', '<ops>{"action":{"type":"record_biz","params":{"key":"revenue","value":80000}}}</ops>');
    await runOpsAutoAction(ctx.user, b.turn as never, b.m.id);
    const biz = (await api('GET', '/api/ops-plan/biz', { token: ctx.token })).body.items.find((x: any) => x.key === 'revenue');
    assert.equal(biz.value, 80000);
    assert.equal(biz.status, 'pending');
  });
});

describe('参谋团页', () => {
  test('前端第 2 件：话题、计划发布平台、参谋团进展、快捷问题', async () => {
    const ctx = await setup();
    const base = topics('选题');
    __setOpsTopicsModelForTest(async (args) => {
      const out = await base(args);
      for (const t of (out.data!.tasks as any[])) t.topics = ['#美甲', '美甲', '杭州 美甲', '这个话题太长了超过了十五个字的上限'];
      return out;
    });
    assert.equal((await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/topics`, { token: ctx.token, body: { week: 1 } })).status, 200);
    const row = () => prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: ctx.g.grantId } });
    let tasks = (await grantTasks(await row())).tasks;
    const ready = tasks.filter((t) => t.topicState === 'ready');
    assert.ok(ready.length > 0);
    assert.ok(ready.every((t) => JSON.stringify(t.topics) === JSON.stringify(['美甲', '杭州美甲'])), JSON.stringify(ready[0].topics));
    assert.ok(tasks.filter((t) => t.topicState === 'pending').every((t) => t.topics === null));
    assert.deepEqual(cleanTags(['＃短甲', ' ', '短甲', 'a', 'b', 'c', 'd', 'e']), ['短甲', 'a', 'b', 'c', 'd']);

    // 发布平台：声量AI 设置没带 channels 时按企业资料里的「发布平台」，没填按抖音；设置通知带 channels 后排进计划；已发布的用回执里实际发到的。
    assert.ok(tasks.every((t) => JSON.stringify(t.channels) === '["抖音"]'), JSON.stringify(tasks[0]?.channels));
    assert.equal((await api('PUT', '/api/business-profile/items/publish_channels', { token: ctx.token, body: { value: ['视频号', '小红书'] } })).status, 200);
    assert.deepEqual((await grantTasks(await row())).tasks[0].channels, ['视频号', '小红书']);
    const g0 = await row();
    const settings = (rev: number, channels?: string[]) => ({
      source: 'studio', orderNo: g0.orderNo, openingId: g0.openingId, identityUid: g0.identityUid,
      settings: { reminderTime: '21:00', permissions: {}, ...(channels ? { channels } : {}) }, settingsRevision: rev,
    });
    assert.equal((await s2s('/api/s2s/ops-plan-openings/settings', settings(1, ['抖音', '视频号']))).body.status, 'applied');
    assert.equal((await s2s('/api/s2s/ops-plan-openings/settings', settings(1, ['抖音', '视频号']))).body.status, 'applied', '同版重放');
    await prisma.casefileOrder.update({ where: { id: tasks[0].id }, data: { opsStatus: 'published', opsProductionJson: { workId: null, revisionsLeft: null, channels: ['抖音'] } } });
    tasks = (await grantTasks(await row())).tasks;
    assert.deepEqual(tasks[0].channels, ['抖音']);
    assert.deepEqual(tasks[1].channels, ['抖音', '视频号']);
    // 不带 channels 的老通知：按原样存，平台回到企业资料里的发布平台。
    assert.equal((await s2s('/api/s2s/ops-plan-openings/settings', settings(2))).body.status, 'applied');
    assert.equal((await row()).settingsJson && 'channels' in ((await row()).settingsJson as object), false);
    assert.deepEqual((await grantTasks(await row())).tasks[1].channels, ['视频号', '小红书']);

    // 参谋团进展：诸葛按本周实际排期；没事做的为 null。
    const team = (await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/team`, { token: ctx.token })).body;
    const prog = Object.fromEntries(team.advisors.map((a: any) => [a.key, a.progress]));
    assert.equal(prog.jun.kind, 'done');
    assert.equal(prog.jun.label, '已排期');
    assert.match(prog.jun.text, /^第 1 周：/);
    assert.equal(prog.ip, null);
    assert.ok(prog.bian && ['wait', 'work', 'done'].includes(prog.bian.kind), JSON.stringify(prog.bian));

    // 快捷问题：每位最多 2 条；只用计划里真有的标题和阶段。
    const chat = (await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/chat`, { token: ctx.token })).body;
    const by = (k: string) => chat.quickAsks.filter((q: any) => q.advisor === k).map((q: any) => q.text);
    for (const k of ['jun', 'bian', 'ip', 'grow', 'copy']) assert.ok(by(k).length >= 1 && by(k).length <= 2, k);
    assert.ok(by('jun').includes('涨粉期什么时候开始'), JSON.stringify(by('jun')));
    assert.ok(by('grow').includes('团购什么时候能挂'), '定位期没有广告配额，不问定价');
    assert.ok(chat.quickAsks.every((q: any) => !/\d/.test(q.text.replace(/《.*》/, ''))), '不带数字');
  });

  test('权限按开通时的选择起步、可改；通知频率；暂停；专项暂未开放、数据参谋待上线', async () => {
    const ctx = await setup({ produce_scripts: 'confirm', reply_comments: 'off', adjust_plan: 'auto' });
    const url = `/api/ops-plan/grants/${ctx.g.grantId}/team`;
    const v = (await api('GET', url, { token: ctx.token })).body;
    assert.equal(v.advisors.length, 5);
    const grantsOf = (view: any, k: string) => Object.fromEntries(view.advisors.find((a: any) => a.key === k).grants.map((g: any) => [g.key, g.mode]));
    assert.deepEqual(grantsOf(v, 'jun'), { weekly_review: 'auto', adjust_plan: 'auto' });
    assert.deepEqual(grantsOf(v, 'bian'), { produce_scripts: 'confirm', swap_topics: 'confirm' });
    assert.deepEqual(grantsOf(v, 'copy'), { reply_comments: 'confirm', price_replies: 'confirm' });
    assert.deepEqual(grantsOf(v, 'grow'), { suggest_campaigns: 'auto', campaign_adjust: 'confirm' });
    assert.equal(v.lead.stageName, '定位期');
    assert.equal(v.lead.totalDays, 91);
    assert.equal(v.specialists.length, 8);
    assert.ok(v.specialists.every((s: any) => !s.open));
    assert.deepEqual(v.dataAdvisors.map((d: any) => d.key), ['shu', 're', 'ping', 'intel']);
    assert.ok(v.upcoming.some((u: any) => u.key.startsWith('backfill:') && u.advisor === 'jun' && u.at === `${addDays(mondayOf(dateKey()), 6)} 20:00`), '周日 20:00 提醒回填');
    assert.ok(v.upcoming.some((u: any) => u.key.startsWith('remind:') && u.at.endsWith('08:00') && u.text === '发送当天安排'));
    assert.ok(v.upcoming.filter((u: any) => u.key.startsWith('make:')).every((u: any) => u.at.endsWith(' 21:00')), '声量AI 发布前一天 21:00 开工');

    const put = await api('PUT', `${url}/advisors/copy`, { token: ctx.token, body: { cadence: 'confirm_only', grants: { price_replies: 'auto' } } });
    assert.equal(put.status, 200);
    const copy = put.body.advisors.find((a: any) => a.key === 'copy');
    assert.equal(copy.cadence, 'confirm_only');
    assert.deepEqual(grantsOf(put.body, 'copy'), { reply_comments: 'confirm', price_replies: 'auto' });
    assert.equal((await api('PUT', `${url}/advisors/copy`, { token: ctx.token, body: { grants: { swap_topics: 'auto' } } })).status, 400);
    assert.equal((await api('PUT', `${url}/advisors/strat`, { token: ctx.token, body: { cadence: 'daily' } })).status, 404);
    assert.equal((await api('PUT', `${url}/advisors/copy`, { token: ctx.token, body: { cadence: 'hourly' } })).status, 400);

    const key = v.upcoming.find((u: any) => u.key.startsWith('backfill:')).key;
    const paused = await api('PUT', `${url}/upcoming`, { token: ctx.token, body: { key, paused: true } });
    assert.equal(paused.body.upcoming.find((u: any) => u.key === key).paused, true);
    // 改暂停当场排一条同步给声量AI（契约 §5.4）：已有一条在等就不再多排，发的时候按当时的暂停整份现拼
    const boxes = () => prisma.opsPlanOutbox.findMany({ where: { grantId: ctx.g.grantId, kind: 'pauses' } });
    assert.equal((await boxes()).length, 1);
    const sent: any[] = [];
    __setOpsOutboxSenderForTest(async (path, body) => { sent.push({ path, body }); return { success: true, data: { status: 'applied' } }; });
    try { assert.equal(await flushPausesNow(ctx.g.grantId), true); } finally { __setOpsOutboxSenderForTest(null); }
    assert.deepEqual([sent[0].path, sent[0].body.orderNo, sent[0].body.keys], [PAUSES_PATH, ctx.g.orderNo, [key]]);
    assert.ok(sent[0].body.revision > 0);
    const resumed = await api('PUT', `${url}/upcoming`, { token: ctx.token, body: { key, paused: false } });
    assert.equal(resumed.body.upcoming.find((u: any) => u.key === key).paused, false);
    const later = (await boxes()).find((b) => b.status === 'pending')!;
    assert.deepEqual((await pausesBody(ctx.g.grantId))!.keys, [], '恢复后整份里不再有它');
    assert.ok(later);
    assert.equal((await api('PUT', `${url}/upcoming`, { token: ctx.token, body: { key: 'rm -rf', paused: true } })).status, 400);
  });

  test('左侧对话：有生效中的运营方案不卖开通军师；没诊断不说已诊断', async () => {
    const ctx = await setup();
    const cur = (await api('GET', '/api/ops-plan/current', { token: ctx.token })).body;
    assert.equal(cur.sellJunshiPlan, false);
    assert.equal(cur.diagnosed, false);
    const nobody = await newUser();
    const none = (await api('GET', '/api/ops-plan/current', { token: nobody.token })).body;
    assert.deepEqual(none, { grant: null, diagnosed: false, sellJunshiPlan: true });
  });
});

describe('军师多段对话（2026-12-31）', () => {
  type Ctx = Awaited<ReturnType<typeof setup>>;
  const list = async (token: string, q = '') => (await api('GET', `/api/ops-plan/conversations${q}`, { token })).body;
  const view = async (ctx: Ctx, id: string) => (await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/chat?conversation=${id}`, { token: ctx.token })).body;
  const open = async (ctx: Ctx, text: string, crid: string) => {
    const r = await send(ctx.token, ctx.g.grantId, { text, clientRequestId: crid, conversation: 'new' });
    assert.equal(r.status, 200, r.text);
    return events(r.text).find((e) => e.ev === 'advisor')!.data.conversationId as string;
  };
  const say = async (id: string, content: object, createdAt = new Date()) => {
    const c = await prisma.opsConversation.findUniqueOrThrow({ where: { id } });
    return prisma.message.create({ data: { sessionId: c.sessionId!, role: 'assistant', contentJson: content, createdAt } });
  };

  test('新建：发出第一条才有，标题取第一句；各段只有自己的消息；重发还是同一段；没发成不留空对话', async () => {
    const ctx = await setup();
    await send(ctx.token, ctx.g.grantId, { text: '今天做什么', clientRequestId: 'c-0' });
    const a = await open(ctx, '七夕活动怎么做？预算两千，想拉新客', 'c-1');
    const again = await send(ctx.token, ctx.g.grantId, { text: '七夕活动怎么做？预算两千，想拉新客', clientRequestId: 'c-1', conversation: 'new' });
    assert.equal(events(again.text).find((e) => e.ev === 'advisor')!.data.conversationId, a);
    await send(ctx.token, ctx.g.grantId, { text: '那海报呢', clientRequestId: 'c-2', conversation: a });
    const b = await open(ctx, '老客户流失怎么办', 'c-3');
    assert.notEqual(a, b);

    const l = await list(ctx.token);
    assert.deepEqual(l.items.map((c: any) => [c.title, c.kind, c.pinned, c.source]), [['日常安排', 'daily', true, 'chat'], ['老客户流失怎么办', 'chat', false, 'chat'], ['七夕活动怎么做', 'chat', false, 'chat']]);
    assert.equal(l.total, 3);
    assert.deepEqual((await view(ctx, a)).messages.filter((m: any) => m.mine).map((m: any) => m.text), ['七夕活动怎么做？预算两千，想拉新客', '那海报呢']);
    assert.deepEqual((await view(ctx, b)).messages.filter((m: any) => m.mine).map((m: any) => m.text), ['老客户流失怎么办']);
    const page = await list(ctx.token, '?limit=2');
    assert.equal(page.items.length, 2);
    assert.deepEqual((await list(ctx.token, `?limit=2&cursor=${page.next}`)).items.map((c: any) => c.id), [a]);

    // 每天的条数按整份开通算；第一条就被拦下的不留空对话。
    await prisma.opsPlanGrant.update({ where: { id: ctx.g.grantId }, data: { chatDate: dateKey(), chatCount: 1000 } });
    const no = await send(ctx.token, ctx.g.grantId, { text: '再开一段', clientRequestId: 'c-4', conversation: 'new' });
    assert.equal(no.status, 429, no.text);
    assert.equal(await prisma.opsConversation.count({ where: { userId: ctx.user.id } }), 3);
    assert.equal((await send(ctx.token, ctx.g.grantId, { text: 'x', clientRequestId: 'c-5', conversation: 'nope' })).status, 404);
  });

  test('改名、置顶、删除：日常安排固定；删除真删内容、正在回复时不能删；别人的 404', async () => {
    const ctx = await setup();
    await list(ctx.token);
    const a = await open(ctx, '七夕活动怎么做', 'd-1');
    const b = await open(ctx, '老客户流失怎么办', 'd-2');
    const daily = (await list(ctx.token)).items[0].id;
    for (const [m, body] of [['PATCH', { title: 'x' }], ['DELETE', undefined]] as const) {
      const r = await api(m, `/api/ops-plan/conversations/${daily}`, { token: ctx.token, body });
      assert.deepEqual([r.status, r.body.code], [409, 'OPS_CONVERSATION_FIXED']);
    }
    assert.deepEqual((await api('PATCH', `/api/ops-plan/conversations/${a}`, { token: ctx.token, body: { title: ' 七夕  拉新 ', pinned: true } })).body, { id: a, title: '七夕 拉新', pinned: true });
    assert.deepEqual((await list(ctx.token)).items.map((c: any) => [c.id, c.group]), [[daily, 'pinned'], [a, 'pinned'], [b, 'today']]);
    // 小程序只能发 PUT：和 PATCH 是同一个处理，没传的字段不动
    assert.deepEqual((await api('PUT', `/api/ops-plan/conversations/${a}`, { token: ctx.token, body: { title: '七夕活动' } })).body, { id: a, title: '七夕活动', pinned: true });
    await api('PUT', `/api/ops-plan/conversations/${a}`, { token: ctx.token, body: { title: '七夕 拉新' } });
    for (const body of [{ title: '' }, { title: '长'.repeat(31) }, { pinned: 'yes' }]) assert.equal((await api('PATCH', `/api/ops-plan/conversations/${a}`, { token: ctx.token, body })).status, 400);
    const other = await setup();
    for (const [m, body] of [['PATCH', { title: 'x' }], ['DELETE', undefined]] as const) assert.equal((await api(m, `/api/ops-plan/conversations/${a}`, { token: other.token, body })).status, 404);

    const { sessionId } = await prisma.opsConversation.findUniqueOrThrow({ where: { id: a } });
    const job = await prisma.generationJob.findFirstOrThrow({ where: { sessionId: sessionId! } });
    await prisma.generationJob.update({ where: { id: job.id }, data: { status: 'running' } });
    await prisma.session.update({ where: { id: sessionId! }, data: { activeGenerationId: job.id } });
    assert.equal((await list(ctx.token)).items[1].replying, true);
    const busy = await api('DELETE', `/api/ops-plan/conversations/${a}`, { token: ctx.token });
    assert.deepEqual([busy.status, busy.body.code, busy.body.openTasks], [409, 'OPS_CONVERSATION_BUSY', 0]);
    await prisma.generationJob.update({ where: { id: job.id }, data: { status: 'completed' } });
    await prisma.session.update({ where: { id: sessionId! }, data: { activeGenerationId: null } });
    assert.deepEqual((await api('DELETE', `/api/ops-plan/conversations/${a}`, { token: ctx.token })).body, { ok: true });
    assert.equal(await prisma.message.count({ where: { sessionId: sessionId! } }), 0);
    assert.deepEqual((await list(ctx.token)).items.map((c: any) => c.id), [daily, b]);
    assert.equal((await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/chat?conversation=${a}`, { token: ctx.token })).status, 404);
    // 删掉的那段，同一个请求号重发也不会让它回来。
    assert.equal((await send(ctx.token, ctx.g.grantId, { text: '七夕活动怎么做', clientRequestId: 'd-1', conversation: 'new' })).status, 404);
  });

  test('搜索：标题命中在前，内容命中给前后文；通配符按字面找', async () => {
    const ctx = await setup();
    const a = await open(ctx, '七夕活动怎么做', 'e-1');
    const b = await open(ctx, '老客户流失怎么办', 'e-2');
    await say(b, { text: '可以在**七夕活动**前三天发一次满 50% 返券，把老客请回来' });
    const r = await list(ctx.token, `?q=${encodeURIComponent('七夕活动')}`);
    assert.deepEqual(r.items.map((c: any) => [c.id, c.match.in]), [[a, 'title'], [b, 'text']]);
    assert.ok(r.items[1].match.text.includes('七夕活动前三天'), r.items[1].match.text);
    assert.deepEqual((await list(ctx.token, `?q=${encodeURIComponent('50%')}`)).items.map((c: any) => c.id), [b]);
    assert.equal((await list(ctx.token, `?q=${encodeURIComponent('_%_')}`)).items.length, 0);
    assert.equal((await list(ctx.token, `?q=${encodeURIComponent('没说过的话')}`)).total, 0);
  });

  test('到期：以前的对话只能查看，归到那份方案下；还能接着咨询', async () => {
    const ctx = await setup();
    const a = await open(ctx, '七夕活动怎么做', 'f-1');
    await prisma.opsPlanGrant.update({ where: { id: ctx.g.grantId }, data: { endAt: new Date(Date.now() - 1000) } });
    const l = (await list(ctx.token)).items;
    assert.deepEqual(l.map((c: any) => [c.id, c.group, c.readOnly, c.plan?.name]), [[a, 'past', true, '官方 90 天增长方案']], '没说过话的日常安排不列');
    assert.equal((await view(ctx, a)).readOnly, true);
    for (const conversation of [a, 'new', undefined]) {
      const r = await send(ctx.token, ctx.g.grantId, { text: '还能问吗', clientRequestId: `f-${conversation}`, conversation });
      assert.deepEqual([r.status, JSON.parse(r.text).code], [409, 'OPS_PLAN_EXPIRED']);
    }
    assert.equal((await api('GET', '/api/ops-plan/lobby/chat', { token: ctx.token })).body.grantId, null);
    assert.deepEqual((await api('PATCH', `/api/ops-plan/conversations/${a}`, { token: ctx.token, body: { title: '七夕' } })).body.title, '七夕');
  });

  test('升级前只有一段对话：原会话就是日常安排，两次同时读也只登记一次', async () => {
    const ctx = await setup();
    await prisma.opsConversation.deleteMany({ where: { userId: ctx.user.id } });
    const s = await prisma.session.create({ data: { tenantId: ctx.user.tenantId, userId: ctx.user.id, agentKey: 'general', title: '参谋团', opsGrantId: ctx.g.grantId } });
    await prisma.message.create({ data: { sessionId: s.id, role: 'user', contentJson: { text: '以前说的' } } });
    const [x, y] = await Promise.all([list(ctx.token), list(ctx.token)]);
    assert.deepEqual(x.items.map((c: any) => [c.kind, c.last.text]), [['daily', '以前说的']]);
    assert.deepEqual(x.items[0].id, y.items[0].id);
    const v = (await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/chat`, { token: ctx.token })).body;
    assert.deepEqual([v.sessionId, v.messages.length], [s.id, 1]);
  });

  test('待你确认：各段一起数、指明在哪段；说的那件事变了或放了 7 天就过期，不能再确认', async () => {
    const ctx = await setup();
    assert.equal((await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/topics`, { token: ctx.token, body: { week: 2 } })).status, 200);
    const [t1, t2] = (await rowsOf(ctx.g.grantId)).filter((o) => o.opsTopicJson && o.date > dateKey());
    const a = await open(ctx, '换几个选题', 'h-1');
    const ask = (taskId: string, at?: Date) => say(a, { text: '建议换一个', ops: { advisor: 'bian', to: null, handoff: null, relay: [], action: { type: 'retopic', label: '调整计划', params: { taskId, direction: '讲老客' }, state: 'pending', mode: 'confirm', result: null } } }, at);
    const m1 = await ask(t1.id);
    const m2 = await ask(t2.id);
    await ask(t2.id, new Date(Date.now() - 8 * 86_400_000));
    const pending = async () => (await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/pending`, { token: ctx.token })).body;
    const p = await pending();
    assert.equal(p.count, 2);
    assert.deepEqual(p.actions.map((x: any) => [x.conversationId, x.message.id]).sort(), [[a, m1.id], [a, m2.id]].sort());
    assert.equal((await list(ctx.token)).items.find((c: any) => c.id === a).pending, 2);

    await prisma.casefileOrder.update({ where: { id: t1.id }, data: { opsStartedAt: new Date() } });
    assert.equal((await pending()).count, 1);
    const states = (await view(ctx, a)).messages.filter((m: any) => m.action).map((m: any) => m.action.state).sort();
    assert.deepEqual(states, ['expired', 'expired', 'pending']);
    assert.equal((await api('GET', `/api/ops-plan/grants/${ctx.g.grantId}/team`, { token: ctx.token })).body.pending, 1);
    const late = await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/chat/actions/${m1.id}`, { token: ctx.token, body: { decision: 'accept' } });
    assert.deepEqual([late.status, late.body.code], [409, 'OPS_ACTION_EXPIRED']);
    assert.equal((await api('POST', `/api/ops-plan/grants/${ctx.g.grantId}/chat/actions/${m2.id}`, { token: ctx.token, body: { decision: 'reject' } })).status, 200);
    assert.equal((await pending()).count, 0);
  });
});

void addDays;
