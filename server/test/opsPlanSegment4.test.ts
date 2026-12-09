// 运营方案第四段：每条内容每个平台的回填（留每次的值、合计口径）、截图识别（读不出不编、确认后才入库）、
// 数据页、行业对比（样本不够就是暂无对比）、复盘接回填（缺哪几条照实说）、开关与权限。
// 契约 docs/OPS_PLAN_SEGMENT4_CONTRACT.md。全程离线（jwks 打桩，模型走 seam）。
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { prisma } from '../src/db.js';
import { resetIdentityJwksCache } from '../src/services/identity.js';
import { resetIdentityUserCache } from '../src/services/identityProvisioning.js';
import { __resetPlanGate } from '../src/services/planGate.js';
import { setFeatureFlag, __clearFeatureCache } from '../src/services/featureFlag.js';
import { dateKey, runWithNow } from '../src/services/clock.js';
import sharp from 'sharp';
import { addDays, mondayOf, weekOf } from '../src/services/opsSchedule.js';
import { ORDER_SELECT } from '../src/services/opsPlanGrant.js';
import { __setOpsTopicsModelForTest, type TopicsModel } from '../src/services/opsTopics.js';
import { __setOpsWeeklyModelForTest, judgeTargets, weekSummary } from '../src/services/opsWeekly.js';
import { __setOpsRecognizeModelForTest, cleanRecognized, normalizeMetrics, totalOf } from '../src/services/opsMetrics.js';
import { benchValues, median } from '../src/services/opsData.js';
import { opsMetricBase, opsMetricLabel } from '../src/data/opsPlan.js';
import { api, cleanBusiness, closeApp, getApp, login, seedBaseline, uniquePhone } from './helpers.js';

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
async function s2s(url: string, body: unknown, bearer: string | null = machineToken()) {
  const app = await getApp();
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await app.inject({ method: 'POST', url, headers, payload: body as object });
  return { status: res.statusCode, body: res.json() as any };
}

const mix = (persona: number, knowledge: number, story: number, seeding: number, ad: number) => ({ persona, knowledge, story, seeding, ad });
const PLAN = {
  name: '90 天增长', cycleDays: 90, businessForms: ['local_store'], industries: ['beauty'],
  stages: [
    { name: '定位期', days: 30, mix: mix(35, 45, 20, 0, 0), adCapPercent: 0, metrics: [{ key: 'plays', threshold: 500 }, { key: 'local_play_share', threshold: 60 }, { key: 'deals', threshold: 1 }] },
    { name: '涨粉期', days: 30, mix: mix(30, 35, 20, 15, 0), adCapPercent: 0, metrics: [] },
    { name: '转化期', days: 30, mix: mix(20, 30, 15, 25, 10), adCapPercent: 10, metrics: [] },
  ],
  rules: [{ text: '开头三秒说清楚给谁看', scope: 'all', source: '官方' }, { text: '评论区先谢再答', scope: 'comment_reply', source: '官方' }],
};
let seq = 0;
async function newUser() {
  const token = await login(uniquePhone(), '测试老板');
  const uid = `uid-s4-${Date.now()}-${++seq}`;
  await prisma.user.update({ where: { id: token }, data: { identityUid: uid } });
  return { token, uid };
}
async function openGrant(uid: string, start: Date) {
  const r = await s2s('/api/s2s/ops-plan-openings', {
    source: 'studio', orderNo: `ro-s3-${Date.now()}-${++seq}`, openingId: `opo_${seq}`, identityUid: uid,
    planId: 'official-90d', planKind: 'official', versionId: `opv_${seq}`, versionNumber: 1, planName: '官方 90 天增长方案',
    startsAt: start.toISOString(), expiresAt: new Date(start.getTime() + 90 * 86_400_000).toISOString(),
    quota: { contentCount: 78, revisionsPerItem: 2 }, content: PLAN,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body as { grantId: string; orderNo: string; openingId: string; identityUid: string };
}
const R = '/api/s2s/ops-plan-receipts';
/** 声量AI §14.4 的制作回执。 */
const receipt = (g: { orderNo: string }, taskId: string, receiptId: string, event: string, at: Date | string, over: Record<string, unknown> = {}) => ({
  source: 'studio', receiptId, orderNo: g.orderNo, taskId, event, at: typeof at === 'string' ? at : at.toISOString(), workId: receiptId.split(':')[0], revisionsLeft: 2, ...over,
});
const rowsOf = (grantId: string) => prisma.casefileOrder.findMany({ where: { opsGrantId: grantId }, orderBy: [{ date: 'asc' }, { createdAt: 'asc' }], select: ORDER_SELECT });
/** 北京时间某天 00:00 对应的时刻 + 小时。 */
const shanghai = (date: string, hour = 9) => new Date(`${date}T${String(hour).padStart(2, '0')}:00:00+08:00`);

// —— 假模型 ——
let topicCalls = 0;
const okTopics = (prefix = '选题'): TopicsModel => async ({ user }) => {
  topicCalls += 1;
  const section = user.split('【本周任务】')[1]?.split('【上周数据】')[0] ?? '';
  const ids = [...section.matchAll(/^- (\S+?)｜/gm)].map((m) => m[1]);
  return {
    live: true, attempts: 1,
    data: { tasks: ids.map((id, i) => ({
      taskId: id, title: `${prefix}${i}·${id.slice(-4)}`, why: '定位期先讲清楚你是谁', points: ['开头报店名', '讲一件小事'], shootHint: '拍 3 段手部特写',
      script: { shots: [{ visual: '店门口', line: '我是滨江的楠哥', seconds: 5, shoot: true }, { visual: '手部特写', line: '', seconds: 10, shoot: true }] },
      items: ['industry'], files: ['不存在的文件'], sessions: [],
    })) },
  };
};
const deadModel: TopicsModel = async () => { topicCalls += 1; return { live: true, attempts: 2, data: null }; };

before(async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  signer = { kid: 'k1', privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' } };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.origin === ISSUER && url.pathname === '/oauth2/jwks') {
      return new Response(JSON.stringify({ keys: [signer.jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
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
  __setOpsRecognizeModelForTest(null);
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
  topicCalls = 0;
  __setOpsTopicsModelForTest(okTopics());
  __setOpsWeeklyModelForTest(null);
  __setOpsRecognizeModelForTest(null);
});


async function setProfile(token: string, industry = 'catering', forms: string[] = ['local_store']) {
  assert.equal((await api('PUT', '/api/business-profile/items/industry', { token, body: { value: industry } })).status, 200);
  assert.equal((await api('PUT', '/api/business-profile/items/business_forms', { token, body: { value: forms } })).status, 200);
}
/** 开始日 = 上上周一：第 1 周已经过完，任务日期都在今天之前。 */
async function setup() {
  const { token, uid } = await newUser();
  await setProfile(token);
  const startDate = addDays(mondayOf(dateKey()), -7);
  const g = await openGrant(uid, shanghai(startDate, 0));
  const rows = await rowsOf(g.grantId);
  const past = rows.filter((o) => o.date < dateKey());
  const future = rows.filter((o) => o.date > dateKey());
  return { token, uid, g, startDate, rows, past, future, w1: rows.filter((o) => weekOf(startDate, o.date) === 1) };
}
async function upload(token: string, grantId: string, buf: Buffer, name = 'shot.png', type = 'image/png', taskId?: string) {
  const app = await getApp();
  const boundary = '----opsMetricBoundary';
  const parts: Buffer[] = [];
  if (taskId) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="taskId"\r\n\r\n${taskId}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), buf, Buffer.from(`\r\n--${boundary}--\r\n`));
  const r = await app.inject({
    method: 'POST', url: `/api/ops-plan/grants/${grantId}/metrics/recognize`,
    headers: { 'x-user-id': token, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts),
  });
  return { status: r.statusCode, body: r.json() as any };
}
const png = () => sharp({ create: { width: 40, height: 40, channels: 3, background: '#ffffff' } }).png().toBuffer();

describe('第四段规则（纯函数）', () => {
  test('合计：计数相加、比例按播放加权；第三段的 consults 存成 leads', () => {
    assert.deepEqual(totalOf([{ plays: 1200, completionRate: 30, leads: 4 }, { plays: 1000, completionRate: 50 }]), { plays: 2200, completionRate: 39.1, leads: 4 });
    assert.equal(totalOf([]), null);
    assert.deepEqual(normalizeMetrics({ consults: 3, plays: 10 }), { plays: 10, leads: 3 });
  });
  test('截图识别：比例超出 0–100、计数不是整数的当没读出', () => {
    const f = cleanRecognized({ values: { plays: 1.5, completionRate: 120, interactions: 878, followers: 386, localShare: 52 } });
    const v = Object.fromEntries(f.map((x) => [x.key, x.value]));
    assert.equal(v.plays, null);
    assert.equal(v.completionRate, null);
    assert.equal(v.interactions, 878);
    assert.equal(v.followers, 386);
    assert.equal(v.localShare, 52);
    assert.equal(v.leads, null);
  });
  test('叫法按经营形态；方案里按形态写的指标按对应一步判断', () => {
    assert.equal(opsMetricLabel('local_store.leads', null), '咨询');
    assert.equal(opsMetricLabel('leads', 'factory'), '询盘');
    assert.equal(opsMetricLabel('deals', null), '成交');
    assert.equal(opsMetricBase('factory.deals'), 'deals');
    const s = weekSummary([{ published: true, metrics: { plays: 100 } }], [{ leads: 6, consults: 2, deals: 0 }], null);
    const t = judgeTargets([{ key: 'local_store.leads', threshold: 5 }, { key: 'local_store.deals', threshold: 1 }], s, 'local_store');
    assert.deepEqual(t.map((x) => [x.label, x.state]), [['咨询', 'met'], ['核销', 'unmet']]);
  });
  test('对比口径与中位数', () => {
    const v = benchValues({ posts: [{ plays: 1000, completionRate: 30, interactions: 50 }, { plays: 1000, completionRate: 40 }], leads: 3, consults: 4, deals: 1 });
    assert.equal(v.completion_rate, 35);
    assert.equal(v.engagement_rate, 5);
    assert.equal(v.leads_per_1k, 1.5);
    assert.equal(v.consult_to_deal, 25);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([1, 2, 3, 4]), 2.5);
    assert.equal(median([]), null);
  });
});

describe('回填（每条内容、每个平台）', () => {
  test('表单项、多次填写留记录、多平台合计、缓存、权限与校验', async () => {
    const { token, g, past, future } = await setup();
    const task = past[0];
    const url = `/api/ops-plan/grants/${g.grantId}/tasks/${task.id}/metrics`;
    const empty = await api('GET', url, { token });
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.deepEqual(empty.body.fields.map((f: any) => f.key), ['plays', 'completionRate', 'interactions', 'localShare', 'followersGained', 'leads']);
    assert.equal(empty.body.fields.find((f: any) => f.key === 'leads').label, '咨询');
    assert.deepEqual(empty.body.platforms, []);
    assert.equal(empty.body.total, null);

    let r = await api('PUT', url, { token, body: { platform: 'douyin', metrics: { plays: 1000, completionRate: 30, interactions: 80, consults: 4 } } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    r = await api('PUT', url, { token, body: { platform: 'douyin', metrics: { plays: 1200 } } });
    assert.deepEqual(r.body.platforms[0].current, { plays: 1200, completionRate: 30, interactions: 80, leads: 4 }, '没传的项沿用上一条');
    assert.equal(r.body.platforms[0].history.length, 2);
    assert.equal(r.body.platforms[0].history[1].metrics.plays, 1000, '保留每次的值');
    assert.equal(r.body.platforms[0].source, 'manual');
    r = await api('PUT', url, { token, body: { platform: 'shipinhao', metrics: { plays: 1000, completionRate: 50 } } });
    assert.deepEqual(r.body.platforms.map((p: any) => p.label), ['抖音', '视频号']);
    assert.deepEqual(r.body.total, { plays: 2200, completionRate: 39.1, interactions: 80, leads: 4 });
    assert.deepEqual((await prisma.casefileOrder.findUnique({ where: { id: task.id } }))!.opsMetricsJson, r.body.total, '任务上的缓存 = 合计');

    assert.equal((await api('PUT', `/api/ops-plan/grants/${g.grantId}/tasks/${future[0].id}/metrics`, { token, body: { platform: 'douyin', metrics: { plays: 1 } } })).body.code, 'OPS_TASK_NOT_PUBLISHED');
    assert.equal((await api('PUT', url, { token, body: { platform: 'douyin', metrics: {} } })).status, 400);
    assert.equal((await api('PUT', url, { token, body: { platform: 'douyin', metrics: { completionRate: 120 } } })).status, 400);
    assert.equal((await api('PUT', url, { token, body: { platform: 'weibo', metrics: { plays: 1 } } })).status, 400);
    assert.equal((await api('PUT', url, { token, body: { platform: 'douyin', metrics: { plays: 1 }, recognitionId: 'nope' } })).body.code, 'OPS_RECOGNITION_NOT_FOUND');
    const other = await newUser();
    assert.equal((await api('PUT', url, { token: other.token, body: { platform: 'douyin', metrics: { plays: 1 } } })).status, 404);
    assert.equal((await api('GET', url, { token: other.token })).status, 404);

    await setFeatureFlag('ops-plan', false);
    __clearFeatureCache();
    assert.equal((await api('GET', url, { token })).status, 404);
  });

  test('第三段周回填写进同一张表；复盘照实列出缺哪几条', async () => {
    const { token, g, w1 } = await setup();
    const [a, b, c] = w1;
    await prisma.casefileOrder.updateMany({ where: { id: { in: [a.id, b.id, c.id] } }, data: { opsStatus: 'published' } });
    const base = `/api/ops-plan/grants/${g.grantId}/weeks/1`;
    const bf = await api('PUT', `${base}/backfill`, { token, body: { posts: [{ taskId: a.id, plays: 400, consults: 2 }, { taskId: b.id, platform: 'douyin', plays: 800 }] } });
    assert.equal(bf.status, 200, JSON.stringify(bf.body));
    assert.equal(bf.body.summary.plays, 1200);
    assert.deepEqual((await prisma.opsPostMetric.findMany({ where: { taskId: { in: [a.id, b.id] } }, orderBy: { platform: 'asc' } })).map((x) => x.platform), ['douyin', 'other']);
    assert.deepEqual(bf.body.posts.find((p: any) => p.taskId === a.id).metrics, { plays: 400, leads: 2 });
    assert.deepEqual(bf.body.missing.map((m: any) => m.taskId), [c.id]);
    assert.equal(bf.body.missingFollowers, true);
    assert.deepEqual(bf.body.funnelLabels, ['咨询', '到店', '核销']);
    // 缺口写进给模型的数字里，复盘不拦。
    let seen = '';
    __setOpsWeeklyModelForTest(async ({ user }) => { seen = user; return { live: true, attempts: 1, data: { judgments: [{ kind: 'hold', text: '这周回填的数据还不够' }], adjustments: [] } }; });
    const gen = await api('POST', `${base}/review`, { token });
    assert.equal(gen.status, 200, JSON.stringify(gen.body));
    assert.ok(seen.includes('已发布但没有回填') && seen.includes('本周粉丝总数没有填'));
    assert.ok(seen.includes('咨询 2'), seen);
  });
});

describe('截图识别', () => {
  test('读出的数字不入库；确认后带识别号保存；读不出不编；次数与图片校验', async () => {
    const { token, g, past } = await setup();
    let seenImage = '';
    __setOpsRecognizeModelForTest(async ({ image }) => {
      seenImage = image.mediaType;
      return { live: true, attempts: 1, data: { platform: 'douyin', period: '近 7 天', values: { plays: 11080, completionRate: 34, interactions: 878, followers: 386, localShare: 52, leads: null } } };
    });
    const r = await upload(token, g.grantId, await png(), 'shot.png', 'image/png', past[0].id);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(seenImage, 'image/png');
    assert.equal(r.body.platform, 'douyin');
    assert.equal(r.body.period, '近 7 天');
    assert.equal(r.body.readCount, 5);
    assert.equal(r.body.fields.find((f: any) => f.key === 'leads').label, '咨询');
    assert.equal(r.body.fields.find((f: any) => f.key === 'leads').value, null);
    const rec = await prisma.opsMetricRecognition.findUnique({ where: { id: r.body.recognitionId } });
    assert.ok(rec?.imageKey.includes('/opsmetric/') || rec?.imageKey.startsWith('opsmetric/'));
    assert.equal(await prisma.opsPostMetric.count({ where: { grantId: g.grantId } }), 0, '识别不入库');

    const saved = await api('PUT', `/api/ops-plan/grants/${g.grantId}/tasks/${past[0].id}/metrics`, { token, body: { platform: 'douyin', metrics: { plays: 11080, completionRate: 34 }, recognitionId: r.body.recognitionId } });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.platforms[0].source, 'screenshot');
    // 别人的识别号不能用。
    const other = await setup();
    assert.equal((await api('PUT', `/api/ops-plan/grants/${other.g.grantId}/tasks/${other.past[0].id}/metrics`, { token: other.token, body: { platform: 'douyin', metrics: { plays: 1 }, recognitionId: r.body.recognitionId } })).body.code, 'OPS_RECOGNITION_NOT_FOUND');

    __setOpsRecognizeModelForTest(async () => ({ live: true, attempts: 1, data: { platform: null, period: null, values: { plays: null, completionRate: 300 } } }));
    assert.equal((await upload(token, g.grantId, await png())).body.code, 'OPS_METRICS_UNREADABLE');
    __setOpsRecognizeModelForTest(async () => ({ live: true, attempts: 2, data: null }));
    assert.equal((await upload(token, g.grantId, await png())).body.code, 'OPS_METRICS_UNREADABLE');
    __setOpsRecognizeModelForTest(async () => ({ live: false, attempts: 0, data: null }));
    assert.equal((await upload(token, g.grantId, await png())).body.code, 'AI_UNAVAILABLE');
    assert.equal((await upload(token, g.grantId, Buffer.from('not an image'), 'a.txt', 'text/plain')).body.code, 'BAD_IMAGE');
    await prisma.opsPlanGrant.update({ where: { id: g.grantId }, data: { recognizeDate: dateKey(), recognizeCount: 20 } });
    assert.equal((await upload(token, g.grantId, await png())).status, 429);
  });
});

describe('数据页与行业对比', () => {
  test('卡片、每条、线索三步叫法；同行不够 10 个是暂无对比，够了才给中位数', async () => {
    const { token, g, w1, startDate } = await setup();
    const [a, b] = w1;
    await prisma.casefileOrder.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { opsStatus: 'published' } });
    await api('PUT', `/api/ops-plan/grants/${g.grantId}/tasks/${a.id}/metrics`, { token, body: { platform: 'douyin', metrics: { plays: 1000, completionRate: 30, interactions: 70, localShare: 50 } } });
    await api('PUT', `/api/ops-plan/grants/${g.grantId}/tasks/${b.id}/metrics`, { token, body: { platform: 'douyin', metrics: { plays: 3000, completionRate: 40, interactions: 30, localShare: 60 } } });
    await api('PUT', `/api/ops-plan/grants/${g.grantId}/weeks/1/backfill`, { token, body: { followers: 386 } });
    const cf = await prisma.casefileOrder.findUnique({ where: { id: a.id }, select: { casefileId: true, userId: true, tenantId: true } });
    await prisma.casefileMetric.createMany({ data: [
      { tenantId: cf!.tenantId, userId: cf!.userId, casefileId: cf!.casefileId, date: a.date, leads: 6, consults: 3, deals: 0 },
      { tenantId: cf!.tenantId, userId: cf!.userId, casefileId: cf!.casefileId, date: b.date === a.date ? addDays(a.date, 1) : b.date, leads: 3, consults: 1, deals: 0 },
    ] });

    const d = await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token });
    assert.equal(d.status, 200, JSON.stringify(d.body));
    assert.equal(d.body.range, 'week');
    assert.ok(d.body.rangeLabel.startsWith('第 1 周'), d.body.rangeLabel);
    assert.deepEqual(d.body.kpis.map((k: any) => k.key), ['plays', 'completionRate', 'interactions', 'followers', 'localShare']);
    const k = Object.fromEntries(d.body.kpis.map((x: any) => [x.key, x]));
    assert.equal(k.plays.value, 4000);
    assert.equal(k.completionRate.value, 37.5);
    assert.equal(k.interactions.value, 100);
    assert.equal(k.followers.value, 386);
    assert.equal(k.localShare.value, 57.5);
    assert.equal(k.localShare.state, 'unmet', '定位期同城占比达标线 60');
    assert.ok(k.localShare.sub.includes('目标 60%'));
    assert.equal(k.plays.source.kind, 'manual');
    assert.equal(d.body.posts.length, 2);
    assert.deepEqual(d.body.posts[0].platforms, ['douyin']);
    assert.deepEqual(d.body.funnel.labels, ['咨询', '到店', '核销']);
    assert.equal(d.body.funnel.weeks[0].leads, 9);
    assert.equal(d.body.funnel.weeks[0].filledDays, 2);
    assert.equal(d.body.verdict, null);
    assert.ok(d.body.sources.find((s: any) => s.key === 'content-account').state === 'has');
    assert.ok(d.body.sources.find((s: any) => s.key === 'private').state === 'none');
    const bench = Object.fromEntries(d.body.bench.map((x: any) => [x.key, x]));
    assert.deepEqual(Object.keys(bench), ['completion_rate', 'engagement_rate', 'leads_per_1k', 'local_play_share']);
    assert.equal(bench.completion_rate.you, 37.5);
    assert.equal(bench.leads_per_1k.label, '每千次播放的咨询');
    assert.equal(bench.completion_rate.median, null);
    assert.ok(bench.completion_rate.basisText.startsWith('暂无对比'), bench.completion_rate.basisText);
    assert.equal((await api('GET', `/api/ops-plan/grants/${g.grantId}/data?range=bogus`, { token })).status, 400);
    assert.equal((await api('GET', `/api/ops-plan/grants/${g.grantId}/data?range=all`, { token })).body.range, 'all');

    // 10 个同行业同经营形态的同行，各有一条近 4 周的回填（完播 20、22 … 38）。另一个行业的不算。
    const addPeer = async (i: number, industry = 'catering') => {
      const p = await newUser();
      await setProfile(p.token, industry);
      const pg = await openGrant(p.uid, shanghai(startDate, 0));
      const t = (await rowsOf(pg.grantId)).find((o) => o.date < dateKey())!;
      await prisma.casefileOrder.update({ where: { id: t.id }, data: { opsMetricsJson: { plays: 1000, completionRate: 20 + i * 2 } } });
    };
    for (let i = 0; i < 9; i += 1) await addPeer(i);
    await addPeer(50, 'manufacturing');
    let b2 = (await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token })).body.bench[0];
    assert.equal(b2.median, null, '9 个同行不够');
    assert.ok(b2.basisText.includes('现有 9 个'), b2.basisText);
    await addPeer(9);
    b2 = (await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token })).body.bench[0];
    assert.equal(b2.basis, 'peers');
    assert.equal(b2.median, 29);
    assert.equal(b2.gap, 8.5);
    assert.ok(b2.basisText.includes('10 个账号'), b2.basisText);
  });
});
