// 运营方案第二段：排任务的取整、开通通知防重 / 挂起领取 / 撤销、诊断依据核对、开关。
// 契约 docs/OPS_PLAN_SEGMENT2_CONTRACT.md。全程离线（账号中心 jwks/userinfo 打桩，模型走 seam）。
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { prisma } from '../src/db.js';
import { resetIdentityJwksCache } from '../src/services/identity.js';
import { resetIdentityUserCache } from '../src/services/identityProvisioning.js';
import { __resetPlanGate } from '../src/services/planGate.js';
import { setFeatureFlag, __clearFeatureCache } from '../src/services/featureFlag.js';
import { dateKey } from '../src/services/clock.js';
import { apportion, planSchedule, splitStage } from '../src/services/opsSchedule.js';
import { rankPlans } from '../src/services/opsDiagnosis.js';
import { __setOpsDiagnosisModelForTest } from '../src/services/opsDiagnosis.js';
import { api, cleanBusiness, closeApp, getApp, login, seedBaseline, uniquePhone } from './helpers.js';
import type { OpsContentType } from '../../shared/contracts';

const ISSUER = 'https://id.example.test';
const CLIENT = 'aistar-junshi-grant';
const GRANT_AUD = 'junshi-plan-grant';
const originalFetch = globalThis.fetch;
let signer: { kid: string; privateKey: KeyObject; jwk: Record<string, unknown> };
let userinfoByUid = new Map<string, Record<string, unknown>>();

const b64url = (buf: Buffer) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = (obj: unknown) => b64url(Buffer.from(JSON.stringify(obj), 'utf8'));
function sign(payload: Record<string, unknown>): string {
  const t = Math.floor(Date.now() / 1000);
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: signer.kid })}.${b64urlJson({ iss: ISSUER, iat: t, nbf: t, exp: t + 300, ...payload })}`;
  return `${input}.${b64url(cryptoSign('sha256', Buffer.from(input, 'utf8'), signer.privateKey))}`;
}
const machineToken = () => sign({ sub: CLIENT, azp: CLIENT, aud: [GRANT_AUD], scope: ['junshi:plan.grant'] });
const userToken = (uid: string) => sign({
  sub: uid, azp: 'web-junshi-studio', aud: ['junshi-api'], amr: ['sms'], phone_verified: true,
  scope: 'openid profile phone', exp: Math.floor(Date.now() / 1000) + 3600,
});

async function call(method: 'GET' | 'POST', url: string, opts: { bearer?: string; body?: unknown } = {}) {
  const app = await getApp();
  const headers: Record<string, string> = {};
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  const res = await app.inject({ method, url, headers, payload: opts.body as object | undefined });
  let body: any = null;
  try { body = res.json(); } catch { body = res.body; }
  return { status: res.statusCode, body };
}

async function linkedUser(uid: string) {
  userinfoByUid.set(uid, { sub: uid, phone_verified: true, phone_number: uniquePhone(), phone_number_verified: true });
  const me = await call('GET', '/api/me', { bearer: userToken(uid) });
  assert.equal(me.status, 200, JSON.stringify(me.body));
  return prisma.user.findUniqueOrThrow({ where: { identityUid: uid } });
}

const mix = (persona: number, knowledge: number, story: number, seeding: number, ad: number) => ({ persona, knowledge, story, seeding, ad });
const OFFICIAL_90 = {
  name: '90 天 增长', cycleDays: 90, businessForms: ['local_store'], industries: ['beauty'],
  stages: [
    { name: '定位期', days: 30, mix: mix(35, 50, 15, 0, 0), adCapPercent: 0, metrics: [{ key: 'plays', threshold: 500 }] },
    { name: '涨粉期', days: 30, mix: mix(30, 35, 20, 15, 0), adCapPercent: 0, metrics: [] },
    { name: '转化期', days: 30, mix: mix(20, 30, 15, 25, 10), adCapPercent: 10, metrics: [] },
  ],
  rules: [{ text: '开头三秒说清楚给谁看', scope: 'all', source: '官方' }],
};
let seq = 0;
function grantBody(over: Record<string, unknown> = {}) {
  const start = new Date();
  return {
    source: 'studio', orderNo: `ro-${Date.now()}${++seq}`, openingId: `opo_${seq}`, identityUid: `uid-${seq}-${Date.now()}`,
    planId: 'official-90d', planKind: 'official', versionId: `opv_${seq}`, versionNumber: 3, planName: '官方 90 天增长方案',
    ...window90(start),
    quota: { contentCount: 78, revisionsPerItem: 2 },
    settings: { reminderTime: '08:30', permissions: { produce_scripts: 'auto', reply_comments: 'auto', suggest_campaigns: 'auto', adjust_plan: 'confirm' } },
    amount: 299900,
    content: { ...OFFICIAL_90, priceCents: 299900, contentCount: 78, revisionsPerItem: 2, intro: '三个阶段', cases: [] },
    ...over,
  };
}
function window90(start: Date) {
  return { startsAt: start.toISOString(), expiresAt: new Date(start.getTime() + 90 * 86_400_000).toISOString() };
}
const postGrant = (body: unknown) => call('POST', '/api/s2s/ops-plan-openings', { bearer: machineToken(), body });

before(async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  signer = { kid: 'k1', privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' } };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === ISSUER && url.pathname === '/oauth2/jwks') {
      return new Response(JSON.stringify({ keys: [signer.jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.origin === ISSUER && url.pathname === '/userinfo') {
      const bearer = String(new Headers(init?.headers).get('authorization') ?? '').replace(/^Bearer\s+/i, '');
      const uid = JSON.parse(Buffer.from(bearer.split('.')[1], 'base64url').toString('utf8')).sub;
      return new Response(JSON.stringify(userinfoByUid.get(uid) ?? { sub: uid, phone_verified: false }), { status: 200, headers: { 'content-type': 'application/json' } });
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
  process.env.TEST_DEFAULT_PLAN_NAME = '入门版';
  __setOpsDiagnosisModelForTest(null);
  await setFeatureFlag('ops-plan', false);
  await closeApp();
});

beforeEach(async () => {
  await cleanBusiness();
  process.env.ID_ISSUER = ISSUER;
  process.env.ID_AUDIENCES = 'quickreel-api,junshi-api';
  process.env.JUNSHI_PLAN_GRANT_ENABLED = 'true';
  process.env.TEST_DEFAULT_PLAN_NAME = '入门版';
  userinfoByUid = new Map();
  resetIdentityJwksCache();
  resetIdentityUserCache();
  __resetPlanGate();
  __clearFeatureCache();
  await setFeatureFlag('ops-plan', true);
  __setOpsDiagnosisModelForTest(null);
});

describe('排任务的规则（纯函数）', () => {
  test('配比取整后总条数等于方案条数', () => {
    assert.deepEqual(apportion(10, [1, 1, 1]), [4, 3, 3]);
    // 固定样例：90 天 78 条三阶段。
    const { tasks, stages } = planSchedule(OFFICIAL_90, 78, '2026-11-16');
    assert.equal(tasks.length, 78);
    assert.deepEqual(stages.map((s) => s.count), [26, 26, 26]);
    // 随机样例：任意阶段 / 配比 / 条数，合计恒等，广告不超上限，日期都在阶段内。
    let r = 7;
    const rnd = (n: number) => { r = (r * 1103515245 + 12345) % 2147483648; return r % n; };
    for (let i = 0; i < 400; i++) {
      const stageN = 1 + rnd(4);
      const stagesIn = Array.from({ length: stageN }, (_, k) => ({
        name: `阶段${k}`, days: 1 + rnd(60),
        mix: mix(rnd(60), rnd(60), rnd(30), rnd(30), rnd(30) + (k === 0 ? 1 : 0)),
        adCapPercent: rnd(3) === 0 ? null : rnd(40), metrics: [],
      }));
      const count = 1 + rnd(300);
      const out = planSchedule({ stages: stagesIn }, count, '2026-01-01');
      assert.equal(out.tasks.length, count, `第 ${i} 组合计`);
      assert.equal(out.stages.reduce((a, s) => a + s.count, 0), count);
      out.stages.forEach((s, idx) => {
        const inStage = out.tasks.filter((t) => t.stageIndex === idx);
        assert.equal(inStage.length, s.count);
        assert.ok(inStage.every((t) => t.date >= s.startDate && t.date <= s.endDate), `第 ${i} 组阶段 ${idx} 日期越界`);
        const cap = stagesIn[idx].adCapPercent;
        if (cap != null) assert.ok(inStage.filter((t) => t.contentType === 'ad').length <= Math.floor((cap / 100) * s.count), `第 ${i} 组广告超上限`);
      });
    }
  });

  test('阶段内按配比分、同类不扎堆、前两天留给准备', () => {
    assert.deepEqual(splitStage(26, mix(35, 50, 15, 0, 0), 0), { persona: 9, knowledge: 13, story: 4, seeding: 0, ad: 0 });
    // 广告配比 50% 但上限 10%：多出来的挪给别的类型，合计不变。
    const capped = splitStage(20, mix(25, 25, 0, 0, 50), 10);
    assert.equal(capped.ad, 2);
    assert.equal(Object.values(capped).reduce((a, b) => a + b, 0), 20);
    const { tasks } = planSchedule(OFFICIAL_90, 78, '2026-11-16');
    assert.equal(tasks[0].date, '2026-11-18', 'Kickoff：第 3 天发第一条');
    const first = tasks.filter((t) => t.stageIndex === 0).map((t) => t.contentType);
    for (let i = 2; i < first.length; i++) {
      assert.ok(!(first[i] === first[i - 1] && first[i] === first[i - 2] && first[i] !== 'knowledge'), '非主类型不连排三条');
    }
  });

  test('方案排序：专门的排在通用前面，对不上的排最后', () => {
    const allForms = ['local_store', 'factory', 'wholesale', 'ecommerce', 'pro_service', 'personal_ip'] as const;
    const plans = [
      { id: 'generic', name: '通用', kind: 'official' as const, cycleDays: 90, businessForms: [...allForms], industries: [] },
      { id: 'factory', name: '工厂', kind: 'official' as const, cycleDays: 90, businessForms: ['factory' as const], industries: ['manufacturing'] },
      { id: 'beauty', name: '美业达人', kind: 'creator' as const, cycleDays: 60, businessForms: ['local_store' as const], industries: ['beauty'] },
    ];
    const r = rankPlans(plans, ['local_store'], 'beauty');
    assert.deepEqual(r.map((x) => x.planId), ['beauty', 'generic', 'factory']);
    assert.equal(r[2].score, 0);
    // 没填经营形态和行业：都是 0 分，按类型、周期、原顺序。
    assert.ok(rankPlans(plans, [], null).every((x) => x.score === 0));
  });
});

describe('开通通知', () => {
  test('同一开通通知发两次只排一次', async () => {
    const uid = `uid-dup-${Date.now()}`;
    const user = await linkedUser(uid);
    const body = grantBody({ identityUid: uid });
    const a = await postGrant(body);
    assert.equal(a.status, 200, JSON.stringify(a.body));
    assert.equal(a.body.status, 'applied');
    assert.equal(a.body.scheduledCount, 78);
    // 字段顺序不同、内容相同：照样认作同一笔。
    const reordered = Object.fromEntries(Object.entries(body).reverse());
    const b = await postGrant(reordered);
    assert.equal(b.status, 200);
    assert.equal(b.body.status, 'applied');
    assert.equal(b.body.replay, true);
    assert.equal(b.body.grantId, a.body.grantId);
    assert.equal(await prisma.casefileOrder.count({ where: { userId: user.id } }), 78);
    // 同单号不同内容（条数、介绍都算）→ 409，不多排。
    for (const changed of [{ ...body, quota: { contentCount: 26, revisionsPerItem: 2 } }, { ...body, content: { ...body.content, intro: '改了' } }]) {
      const c = await postGrant(changed);
      assert.equal(c.status, 409);
      assert.equal(c.body.code, 'OPS_PLAN_ORDER_CONFLICT');
    }
    // 同一 uid 已有在用的方案，另一笔订单 → 409 OPS_PLAN_ALREADY_ACTIVE。
    const other = await postGrant(grantBody({ identityUid: uid }));
    assert.equal(other.status, 409);
    assert.equal(other.body.code, 'OPS_PLAN_ALREADY_ACTIVE');
    assert.equal(await prisma.casefileOrder.count({ where: { userId: user.id } }), 78);
    // 并发两次同一通知：仍只排一次。
    const uid2 = `uid-dup2-${Date.now()}`;
    const user2 = await linkedUser(uid2);
    const body2 = grantBody({ identityUid: uid2 });
    const both = await Promise.all([postGrant(body2), postGrant(body2)]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 200]);
    assert.equal(await prisma.casefileOrder.count({ where: { userId: user2.id } }), 78);
    assert.equal((await prisma.opsPlanGrant.findFirstOrThrow({ where: { orderNo: body.orderNo } })).settingsJson !== null, true);
    // 案卷：用户没有进行中的案卷 → 按方案建一份，来源标「运营方案」。
    const cfs = await prisma.casefile.findMany({ where: { userId: user.id } });
    assert.equal(cfs.length, 1);
    assert.equal(cfs[0].sourceAgent, '运营方案');
    const orders = await prisma.casefileOrder.findMany({ where: { opsGrantId: a.body.grantId } });
    const types = new Set<OpsContentType>(orders.map((o) => o.contentType as OpsContentType));
    assert.deepEqual([...types].sort(), ['ad', 'knowledge', 'persona', 'seeding', 'story']);
    assert.ok(orders.every((o) => o.stageIndex != null && o.fromAgent === '运营方案'));
  });

  test('用户还没进过军师：挂起，第一次进来时领取并排任务', async () => {
    const uid = `uid-pend-${Date.now()}`;
    const r = await postGrant(grantBody({ identityUid: uid }));
    assert.equal(r.status, 202, JSON.stringify(r.body));
    assert.equal(r.body.status, 'pending');
    const user = await linkedUser(uid);
    const row = await prisma.opsPlanGrant.findFirstOrThrow({ where: { orderNo: r.body.orderNo } });
    assert.equal(row.status, 'active'); // 库内状态；接口回 applied
    assert.equal(row.userId, user.id);
    assert.equal(await prisma.casefileOrder.count({ where: { opsGrantId: row.id } }), 78);
    const again = await postGrant(grantBody({ identityUid: uid, orderNo: r.body.orderNo }));
    // 同单号内容不同（startsAt 变了）→ 冲突，不会重排。
    assert.equal(again.status, 409);
  });

  test('撤销后不再排新任务：未来没做的删掉，今天及以前、做完的保留', async () => {
    const uid = `uid-rev-${Date.now()}`;
    const user = await linkedUser(uid);
    // 开始于 20 天前：前面若干条已经过去。
    const start = new Date(Date.now() - 20 * 86_400_000);
    const body = grantBody({ identityUid: uid, ...window90(start) });
    const a = await postGrant(body);
    assert.equal(a.status, 200);
    const today = dateKey();
    const all = await prisma.casefileOrder.findMany({ where: { opsGrantId: a.body.grantId }, orderBy: { date: 'asc' } });
    const past = all.filter((o) => o.date <= today);
    const future = all.filter((o) => o.date > today);
    assert.ok(past.length > 0 && future.length > 0);
    await prisma.casefileOrder.update({ where: { id: future[0].id }, data: { done: true } });
    const rv = await call('POST', '/api/s2s/ops-plan-openings/revoke', { bearer: machineToken(), body: { source: 'studio', orderNo: body.orderNo, reason: '退款' } });
    assert.equal(rv.status, 200, JSON.stringify(rv.body));
    assert.equal(rv.body.status, 'revoked');
    const left = await prisma.casefileOrder.findMany({ where: { opsGrantId: a.body.grantId } });
    assert.equal(left.length, past.length + 1);
    assert.equal(rv.body.scheduledCount, left.length);
    // 重发开通 / 再撤销：都不再排。
    const replay = await postGrant(body);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.status, 'revoked');
    const rv2 = await call('POST', '/api/s2s/ops-plan-openings/revoke', { bearer: machineToken(), body: { source: 'studio', orderNo: body.orderNo } });
    assert.equal(rv2.body.status, 'revoked');
    assert.equal(await prisma.casefileOrder.count({ where: { opsGrantId: a.body.grantId } }), left.length);
    // 今天页不再有生效中的开通。
    const cur = await call('GET', '/api/ops-plan/current', { bearer: userToken(uid) });
    assert.equal(cur.status, 200);
    assert.equal(cur.body.grant, null);
    assert.equal(user.identityUid, uid);
  });

  test('撤销先到、挂起单被撤销：之后都不排任务', async () => {
    const uid = `uid-early-${Date.now()}`;
    const body = grantBody({ identityUid: uid });
    const rv = await call('POST', '/api/s2s/ops-plan-openings/revoke', { bearer: machineToken(), body: { source: 'studio', orderNo: body.orderNo } });
    assert.equal(rv.status, 200);
    const g = await postGrant(body);
    assert.equal(g.status, 200);
    assert.equal(g.body.status, 'revoked');
    // 挂起 → 撤销 → 用户进来：不领取。
    const body2 = grantBody({ identityUid: uid });
    assert.equal((await postGrant(body2)).status, 202);
    await call('POST', '/api/s2s/ops-plan-openings/revoke', { bearer: machineToken(), body: { source: 'studio', orderNo: body2.orderNo } });
    const user = await linkedUser(uid);
    assert.equal(await prisma.casefileOrder.count({ where: { userId: user.id } }), 0);
  });

  test('今天页、计划页；小程序案卷视图不列未来的方案任务', async () => {
    const uid = `uid-view-${Date.now()}`;
    await linkedUser(uid);
    const start = new Date(Date.now() - 2 * 86_400_000);
    const a = await postGrant(grantBody({ identityUid: uid, ...window90(start) }));
    const cur = await call('GET', '/api/ops-plan/current', { bearer: userToken(uid) });
    assert.equal(cur.status, 200, JSON.stringify(cur.body));
    assert.equal(cur.body.grant.id, a.body.grantId);
    assert.equal(cur.body.dayIndex, 3);
    assert.equal(cur.body.stage.name, '定位期');
    assert.equal(cur.body.nextStage.name, '涨粉期');
    assert.equal(cur.body.week.length, 7);
    assert.equal(cur.body.needsBusiness, true, '跳过诊断直接开通：提示说明生意');
    assert.ok(cur.body.missing.length > 0);
    const sch = await call('GET', `/api/ops-plan/grants/${a.body.grantId}/schedule`, { bearer: userToken(uid) });
    assert.equal(sch.status, 200);
    assert.equal(sch.body.stages.reduce((n: number, s: any) => n + s.tasks.length, 0), 78);
    const cf = await call('GET', '/api/casefile', { bearer: userToken(uid) });
    assert.equal(cf.status, 200);
    const today = dateKey();
    assert.ok(cf.body.casefile.orders.length > 0);
    assert.ok(cf.body.casefile.orders.every((o: any) => o.date <= today));
    // 别人读不到这份计划。
    const other = await linkedUser(`uid-other-${Date.now()}`);
    const x = await call('GET', `/api/ops-plan/grants/${a.body.grantId}/schedule`, { bearer: userToken(other.identityUid!) });
    assert.equal(x.status, 404);
  });

  test('开关关着：服务间 503、用户接口 404', async () => {
    await setFeatureFlag('ops-plan', false);
    const g = await postGrant(grantBody());
    assert.equal(g.status, 503);
    assert.equal(g.body.code, 'OPS_PLAN_DISABLED');
    const token = await login(uniquePhone(), '方案用户');
    for (const [m, u] of [['GET', '/api/ops-plan/current'], ['GET', '/api/business-profile/diagnosis'], ['POST', '/api/business-profile/diagnosis']] as const) {
      const r = await api(m, u, { token, body: m === 'POST' ? {} : undefined });
      assert.equal(r.status, 404, `${m} ${u}`);
    }
  });
});

describe('诊断', () => {
  test('依据只指真实记录，指不出的标按行业一般情况；每天一次', async () => {
    const token = await login(uniquePhone(), '诊断用户');
    const userId = token;
    const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
    // 建档：经营形态、行业、拍摄时间。
    const up = await api('PUT', '/api/business-profile/onboarding', { token, body: { answers: { businessForms: ['local_store'], industry: 'beauty', weeklyTime: '2 到 3 次' } } });
    assert.equal(up.status, 200, JSON.stringify(up.body));
    const session = await prisma.session.create({ data: { tenantId: user.tenantId, userId, agentKey: (await prisma.agent.findFirstOrThrow()).key, title: '聊新客' } });
    let seen = '';
    __setOpsDiagnosisModelForTest(async ({ user: u }) => {
      seen = u;
      return {
        live: true, attempts: 1,
        data: {
          mainProblem: '附近的人不知道你',
          findings: [
            { text: '客户主要靠老客介绍', items: ['business_forms', 'acquisition_channels', 'nope'], files: ['fake-file'], sessions: [session.id] },
            { text: '同城美甲竞争激烈', items: [], files: [], sessions: ['someone-else'] },
          ],
          firstStep: { title: '先发人设', detail: '每周 6 条', items: ['weekly_time'], files: [], sessions: [] },
          crew: { director: '拍店里日常', ip: '老板出镜', growth: '投同城', copy: '' },
          recommendPlanId: 'not-a-candidate', recommendReason: '瞎选的',
        },
      };
    });
    const plans = [
      { id: 'official-90d', name: '90 天 增长', kind: 'official', cycleDays: 90, businessForms: ['local_store'], industries: ['beauty'], priceCents: 1 },
      { id: 'factory-90d', name: '工厂 90 天', kind: 'official', cycleDays: 90, businessForms: ['factory'], industries: ['manufacturing'] },
      { bad: true },
    ];
    const r = await api('POST', '/api/business-profile/diagnosis', { token, body: { plans } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const d = r.body.diagnosis;
    assert.deepEqual(d.findings[0].basis.items.map((x: any) => x.key), ['business_forms']);
    assert.equal(d.findings[0].basis.files.length, 0);
    assert.deepEqual(d.findings[0].basis.sessions.map((x: any) => x.id), [session.id]);
    assert.equal(d.findings[0].basis.kind, 'evidence');
    assert.equal(d.findings[1].basis.kind, 'general');
    assert.equal(d.firstStep.basis.items[0].key, 'weekly_time');
    assert.equal(d.general, false);
    // 模型选了不在候选里的 → 取排序第一，理由置空。
    assert.deepEqual(d.recommendation, { planId: 'official-90d', planName: '90 天 增长', reason: null });
    assert.ok(!seen.includes('factory-90d'), '对不上的方案不给模型当候选');
    assert.ok(!JSON.stringify(d).includes('priceCents'));
    assert.deepEqual(d.crew.map((c: any) => c.role), ['director', 'ip', 'growth']);
    assert.equal(r.body.canRunToday, false);
    const again = await api('POST', '/api/business-profile/diagnosis', { token, body: {} });
    assert.equal(again.status, 429);
    assert.equal(again.body.code, 'DIAGNOSIS_DAILY_LIMIT');
    const got = await api('GET', '/api/business-profile/diagnosis', { token });
    assert.equal(got.body.diagnosis.id, d.id);
  });

  test('跳过建档也能诊断；模型不可用不算次数', async () => {
    const token = await login(uniquePhone(), '跳过用户');
    __setOpsDiagnosisModelForTest(async () => ({ live: false, attempts: 0, data: null }));
    const fail = await api('POST', '/api/business-profile/diagnosis', { token, body: {} });
    assert.equal(fail.status, 503);
    __setOpsDiagnosisModelForTest(async () => ({
      live: true, attempts: 1,
      data: { mainProblem: '先说清楚做什么生意', findings: [{ text: '资料太少', items: [], files: [], sessions: [] }],
        firstStep: { title: '补资料', detail: '每周 1 条', items: [], files: [], sessions: [] },
        crew: { director: '', ip: '', growth: '', copy: '' }, recommendPlanId: null, recommendReason: null },
    }));
    const ok = await api('POST', '/api/business-profile/diagnosis', { token, body: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.diagnosis.general, true);
    assert.equal(ok.body.diagnosis.recommendation, null);
    assert.ok(ok.body.diagnosis.missing.some((m: any) => m.key === 'business_forms'));
  });
});

