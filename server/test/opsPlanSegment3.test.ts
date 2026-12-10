// 运营方案第三段：选题（失败不产假选题、只写未开始制作的、每日次数）、素材标记、计划页、
// 制作回执（防重 / 冲突 / 先后 / 退回 / 已发布 / 并发）、周复盘数字与采纳（已开始制作的不动、条数不变、留记录、幂等）、
// 没传素材就顺延、开关与权限。契约 docs/OPS_PLAN_SEGMENT3_CONTRACT.md。全程离线（jwks 打桩，模型走 seam）。
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto';
import { prisma } from '../src/db.js';
import { resetIdentityJwksCache } from '../src/services/identity.js';
import { resetIdentityUserCache } from '../src/services/identityProvisioning.js';
import { __resetPlanGate } from '../src/services/planGate.js';
import { setFeatureFlag, __clearFeatureCache } from '../src/services/featureFlag.js';
import { dateKey, runWithNow } from '../src/services/clock.js';
import { addDays, findSwap, mondayOf, weekOf, weekRange } from '../src/services/opsSchedule.js';
import { ORDER_SELECT, swapCandidates } from '../src/services/opsPlanGrant.js';
import { __setOpsTopicsModelForTest, checkTopic, rulesFor, weeksToGenerate, type TopicsModel } from '../src/services/opsTopics.js';
import { __setOpsWeeklyModelForTest, canReviewWeek, judgeTargets, weekSummary, weightedRate } from '../src/services/opsWeekly.js';
import { deadlinePassed, scanOpsSwaps } from '../src/services/opsTaskEvents.js';
import { __setOpsOutboxSenderForTest, flushOpsOutbox, OutboxSendError } from '../src/services/opsOutbox.js';
import { javaStrip, PRODUCTIONS_PATH, registerTaskOf, scanOpsRegistrations } from '../src/services/opsRegister.js';
import { OPS_MATERIAL_BY_TYPE } from '../src/data/opsPlan.js';
import { api, cleanBusiness, closeApp, getApp, login, seedBaseline, uniquePhone } from './helpers.js';

const ISSUER = 'https://id.example.test';
const CLIENT = 'aistar-junshi-grant';
const originalFetch = globalThis.fetch;
const STUDIO = 'https://studio.example.test';
/** 声量AI 服务间接口的假实现（走真实 defaultSender 时用）。 */
let studioFetch: ((path: string, body: any) => Response) | null = null;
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
  const uid = `uid-s3-${Date.now()}-${++seq}`;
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
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin === ISSUER && url.pathname === '/oauth2/jwks') {
      return new Response(JSON.stringify({ keys: [signer.jwk] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url.origin === STUDIO && studioFetch) return studioFetch(url.pathname, JSON.parse(String((init as RequestInit | undefined)?.body ?? 'null')));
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
});

describe('第三段规则（纯函数）', () => {
  test('周：第 1 周是开始日所在的自然周', () => {
    assert.equal(mondayOf('2026-12-09'), '2026-12-07');
    assert.equal(weekOf('2026-12-09', '2026-12-13'), 1);
    assert.equal(weekOf('2026-12-09', '2026-12-14'), 2);
    assert.deepEqual(weekRange('2026-12-09', 2), { startDate: '2026-12-14', endDate: '2026-12-20' });
  });

  test('顺延：同阶段里之后最近的 ai 未开始任务；截止是前一天 20:00', () => {
    const c = (id: string, date: string, material: 'shoot' | 'ai', o: Partial<{ stageIndex: number; open: boolean; swapped: boolean }> = {}) =>
      ({ id, date, material, stageIndex: 0, open: true, swapped: false, ...o });
    const all = [c('s', '2026-12-09', 'shoot'), c('a0', '2026-12-08', 'ai'), c('x', '2026-12-10', 'ai', { open: false }),
      c('y', '2026-12-11', 'ai', { stageIndex: 1 }), c('a2', '2026-12-13', 'ai'), c('a1', '2026-12-12', 'ai')];
    assert.equal(findSwap(all[0], all)?.id, 'a1');
    assert.equal(findSwap({ ...all[0], swapped: true }, all), null, '每条只顺延一次');
    assert.equal(findSwap(all[1], all), null, 'ai 任务不顺延');
    assert.equal(deadlinePassed('2026-12-09', { date: '2026-12-08', hour: 19 }), false);
    assert.equal(deadlinePassed('2026-12-09', { date: '2026-12-08', hour: 20 }), true);
    assert.equal(deadlinePassed('2026-12-09', { date: '2026-12-09', hour: 1 }), true);
  });

  test('自动出：周末 18 点以后加出下一周', () => {
    assert.deepEqual(weeksToGenerate('2026-12-01', { date: '2026-12-11', dow: 4, hour: 23 }), [2]);
    assert.deepEqual(weeksToGenerate('2026-12-01', { date: '2026-12-12', dow: 5, hour: 17 }), [2]);
    assert.deepEqual(weeksToGenerate('2026-12-01', { date: '2026-12-12', dow: 5, hour: 18 }), [2, 3]);
  });

  test('选题核对与方法规则按范围拼', () => {
    const script = { shots: [{ visual: '短甲特写', line: '手指短就选这三款', seconds: 8, shoot: true }, { visual: '三款对比', line: '', seconds: 12, shoot: true }] };
    const ok = { taskId: 't1', title: '短甲显手长的 3 个款', why: '评论区问得最多', points: ['先说结论', '三个款'], script, items: [], files: [], sessions: [] };
    assert.ok(checkTopic(ok, new Set(['t1'])));
    assert.equal(checkTopic({ ...ok, script: null }, new Set(['t1'])), null, '没有脚本保持待出');
    assert.equal(checkTopic({ ...ok, script: { shots: [script.shots[0]] } }, new Set(['t1'])), null, '镜头太少');
    assert.equal(checkTopic(ok, new Set(['t2'])), null, '不是这次给的任务');
    assert.equal(checkTopic({ ...ok, title: '长'.repeat(31) }, new Set(['t1'])), null);
    assert.equal(checkTopic({ ...ok, points: ['只有一条'] }, new Set(['t1'])), null);
    const rules = [{ text: 'A', scope: 'all' }, { text: 'B', scope: 'knowledge' }, { text: 'C', scope: '剧情' }, { text: 'D', scope: 'comment_reply' }, { text: 'E', scope: 'ad' }];
    assert.deepEqual(rulesFor(rules, ['knowledge', 'story']), ['A', 'B', 'C']);
  });

  test('复盘数字：按播放加权、没数据不算未达标', () => {
    assert.equal(weightedRate([{ plays: 1000, localShare: 40 }, { plays: 3000, localShare: 20 }], 'localShare'), 25);
    assert.equal(weightedRate([{ localShare: 40 }, { plays: 3000, localShare: 20 }], 'localShare'), 30, '缺播放退成简单平均');
    assert.equal(weightedRate([{ plays: 10 }], 'localShare'), null);
    const s = weekSummary([{ published: true, metrics: { plays: 400, localShare: 70 } }, { published: true, metrics: { plays: 800, localShare: 50 } }, { published: false, metrics: null }], [], 120);
    assert.equal(s.plays, 1200);
    assert.equal(s.published, 2);
    const t = judgeTargets([{ key: 'plays', threshold: 500 }, { key: 'local_play_share', threshold: 60 }, { key: 'deals', threshold: 1 }, { key: 'followers', threshold: 100 }], s);
    assert.deepEqual(t.map((x) => x.state), ['met', 'unmet', 'nodata', 'met']);
    assert.equal(t[0].value, 600, '播放按每条平均比');
  });

  test('登记前的校验照声量AI：Java strip 去掉控制字符后标题为空的不登记', () => {
    assert.equal(javaStrip('\u001c'), '');
    assert.equal(javaStrip(' \t\u001f标题\u0000 '), '标题');
    assert.equal('\u001c'.trim(), '\u001c', 'JS trim 去不掉它');
    const base: any = { id: 'ck1', contentType: 'persona', topicState: 'ready', title: '标题', format: '', form: '口播', durationSec: 30, script: null, points: [], publishAt: '2026-12-10T19:00:00+08:00', channels: null, needsMaterial: false, materialHint: null };
    assert.ok(registerTaskOf(base));
    assert.equal(registerTaskOf({ ...base, title: '\u001c' }), null);
    assert.equal(registerTaskOf({ ...base, contentType: 'vlog' }), null);
    assert.equal(registerTaskOf({ ...base, id: 'has space' }), null);
  });

  test('复盘允许的周：已结束，或本周周六以后', () => {
    assert.equal(canReviewWeek('2026-12-01', 1, { date: '2026-12-09', dow: 2 }), true);
    assert.equal(canReviewWeek('2026-12-01', 2, { date: '2026-12-09', dow: 2 }), false);
    assert.equal(canReviewWeek('2026-12-01', 2, { date: '2026-12-12', dow: 5 }), true);
    assert.equal(canReviewWeek('2026-12-01', 3, { date: '2026-12-12', dow: 5 }), false);
  });
});

describe('选题与计划页', () => {
  test('改当天发布时间：只改几点，换日期、已发布、已过的时间都拒；计划页跟着变', async () => {
    const { token, uid } = await newUser();
    const g = await openGrant(uid, new Date());
    const rows = await rowsOf(g.grantId);
    const today = dateKey();
    const [t, t2] = rows.filter((o) => o.date > today);
    const url = (id: string) => `/api/ops-plan/grants/${g.grantId}/tasks/${id}/publish-time`;
    const taskIn = async (id: string) => (await api('GET', `/api/ops-plan/grants/${g.grantId}/schedule`, { token })).body.stages.flatMap((x: any) => x.tasks).find((x: any) => x.id === id);
    assert.equal((await taskIn(t.id)).publishAt, `${t.date}T19:00:00+08:00`);
    const ok = await api('PUT', url(t.id), { token, body: { publishAt: `${t.date}T08:30:00+08:00` } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.publishAt, `${t.date}T08:30:00+08:00`);
    assert.equal((await taskIn(t.id)).publishAt, `${t.date}T08:30:00+08:00`);
    // 别的时区写法按北京时间取；秒丢掉。
    const utc = new Date(`${t.date}T13:15:42+08:00`).toISOString();
    assert.equal((await api('PUT', url(t.id), { token, body: { publishAt: utc } })).body.publishAt, `${t.date}T13:15:00+08:00`);
    // 换日期：拒。
    const moved = await api('PUT', url(t.id), { token, body: { publishAt: `${t2.date === t.date ? '2099-01-01' : t2.date}T08:30:00+08:00` } });
    assert.equal(moved.status, 409);
    assert.equal(moved.body.code, 'OPS_TASK_DATE_FIXED');
    assert.equal((await api('PUT', url(t.id), { token, body: { publishAt: '08:30' } })).status, 400);
    assert.equal((await api('PUT', url('nope'), { token, body: { publishAt: `${t.date}T08:30:00+08:00` } })).status, 404);
    await prisma.casefileOrder.update({ where: { id: t2.id }, data: { opsStatus: 'published' } });
    assert.equal((await api('PUT', url(t2.id), { token, body: { publishAt: `${t2.date}T08:30:00+08:00` } })).body.code, 'OPS_TASK_PUBLISHED');
    // 已经过了的时间：拒。
    const past = rows.find((o) => o.date <= today);
    if (past) assert.equal((await api('PUT', url(past.id), { token, body: { publishAt: `${past.date}T00:00:00+08:00` } })).body.code, 'OPS_PUBLISH_TIME_PAST');
  });

  test('开通时全部由 Agent 制作（这一期不排要拍的）；计划页按周给全', async () => {
    const { token, uid } = await newUser();
    const g = await openGrant(uid, new Date());
    const rows = await rowsOf(g.grantId);
    assert.ok(rows.every((o) => o.opsMaterial === 'ai'), '统筹 2026-12-10：不做人工剪辑，混剪上线前不排要你拍的内容');
    const sch = await api('GET', `/api/ops-plan/grants/${g.grantId}/schedule`, { token });
    assert.equal(sch.status, 200, JSON.stringify(sch.body));
    assert.equal(sch.body.weeks.reduce((n: number, w: any) => n + w.taskCount, 0), 78);
    assert.equal(sch.body.statusLabels.making, 'Agent 制作中');
    assert.ok(sch.body.stages.every((s: any) => s.tasks.every((x: any) => x.material === 'ai')));
    const t = sch.body.stages[0].tasks[0];
    assert.equal(t.topicState, 'pending');
    assert.equal(t.status, 'scheduled');
    assert.ok(t.format.endsWith('竖屏视频'));
  });

  test('模型失败不写；不合格的那条保持待出；已开始制作的不写；每天 5 次；别人 404', async () => {
    const { token, uid } = await newUser();
    const start = shanghai(mondayOf(dateKey()), 0);
    const g = await openGrant(uid, new Date(start.getTime() - 7 * 86_400_000));   // 本周是第 2 周，整周都有任务
    const url = `/api/ops-plan/grants/${g.grantId}/topics`;

    __setOpsTopicsModelForTest(deadModel);
    const dead = await api('POST', url, { token, body: {} });
    assert.equal(dead.status, 502);
    assert.ok((await rowsOf(g.grantId)).every((o) => o.opsTopicJson === null), '失败时一条都不写');

    // 第一条已开始制作（回执），第二条模型写得不合格。
    const week2 = (await rowsOf(g.grantId)).filter((o) => weekOf(dateKey(new Date(start.getTime() - 7 * 86_400_000)), o.date) === 2);
    assert.ok(week2.length >= 3);
    const r0 = await s2s(R, receipt(g, week2[0].id, 'pd0:1', 'production_started', new Date()));
    assert.equal(r0.status, 200, JSON.stringify(r0.body));
    __setOpsTopicsModelForTest(async (args) => {
      const out = await okTopics()(args);
      out.data!.tasks = (out.data!.tasks as any[]).map((t) => (t.taskId === week2[1].id ? { ...t, points: ['只有一条'] } : t));
      return out;
    });
    const ok = await api('POST', url, { token, body: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.week, 2);
    const after1 = new Map((await rowsOf(g.grantId)).map((o) => [o.id, o]));
    assert.equal(after1.get(week2[0].id)!.opsTopicJson, null, '已开始制作的不写');
    assert.equal(after1.get(week2[1].id)!.opsTopicJson, null, '不合格的保持待出');
    const t2 = after1.get(week2[2].id)!.opsTopicJson as any;
    assert.ok(t2.title);
    assert.equal(t2.basis.kind, 'general', '依据里的假文件 id 被丢掉；企业资料没填行业也指不出');
    assert.equal(t2.script.shots.length, 2);
    const aiDone = (await rowsOf(g.grantId)).find((o) => o.opsMaterial === 'ai' && o.opsTopicJson);
    if (aiDone) assert.ok((aiDone.opsTopicJson as any).script.shots.every((x: any) => x.shoot === false), '不用拍的内容镜头不标要你拍');
    // 声量AI 登记任务要的字段都在。
    const cur = await api('GET', '/api/ops-plan/current', { token });
    const ready = cur.body.week.flatMap((d: any) => d.tasks).find((x: any) => x.topicState === 'ready');
    for (const k of ['contentType', 'title', 'form', 'durationSec', 'script', 'points', 'publishAt', 'needsMaterial', 'materialHint']) assert.ok(k in ready, k);
    assert.match(ready.publishAt, /T19:00:00\+08:00$/);
    assert.equal(ok.body.pending, week2.length - ok.body.generated);
    // 已有选题的不重写：再出一次只补那条不合格的。
    __setOpsTopicsModelForTest(okTopics('新'));
    const again = await api('POST', url, { token, body: {} });
    assert.equal(again.body.generated, 1);
    assert.equal(((await prisma.casefileOrder.findUnique({ where: { id: week2[2].id } }))!.opsTopicJson as any).title, t2.title);
    // 次数：失败 1 + 成功 2 = 3，再 2 次到 5，第 6 次 429（没有待出的任务时不调模型、不占次数）。
    await prisma.$executeRaw`UPDATE casefile_order SET "opsTopicJson" = NULL WHERE "opsGrantId" = ${g.grantId} AND "opsStartedAt" IS NULL`;
    assert.equal((await api('POST', url, { token, body: {} })).status, 200);
    await prisma.$executeRaw`UPDATE casefile_order SET "opsTopicJson" = NULL WHERE "opsGrantId" = ${g.grantId} AND "opsStartedAt" IS NULL`;
    assert.equal((await api('POST', url, { token, body: {} })).status, 200);
    await prisma.$executeRaw`UPDATE casefile_order SET "opsTopicJson" = NULL WHERE "opsGrantId" = ${g.grantId} AND "opsStartedAt" IS NULL`;
    const over = await api('POST', url, { token, body: {} });
    assert.equal(over.status, 429);
    assert.equal(over.body.code, 'TOPICS_DAILY_LIMIT');
    // 只能本周或下一周；别人读写不到。
    assert.equal((await api('POST', url, { token, body: { week: 9 } })).status, 400);
    const other = await newUser();
    assert.equal((await api('POST', url, { token: other.token, body: {} })).status, 404);
    assert.equal((await api('GET', `/api/ops-plan/grants/${g.grantId}/weeks/1/review`, { token: other.token })).status, 404);
  });
});

describe('制作回执（声量AI §14.4）', () => {
  test('防重、冲突、先后、撤销、退回重出、失败、已发布、并发只记一条', async () => {
    const { uid } = await newUser();
    const g = await openGrant(uid, new Date());
    const [task, other] = await rowsOf(g.grantId);
    await prisma.casefileOrder.update({ where: { id: task.id }, data: { opsTopicJson: { title: '旧选题', why: 'x', points: ['a', 'b'], shootHint: null, script: null, basis: null, missing: [] } } });
    const t0 = Date.now();
    const at = (s: number) => new Date(t0 + s * 1000);

    assert.ok((await s2s(R, receipt(g, task.id, 'w1:1', 'produced', at(10)), null)).status >= 401, '没有机器令牌不收');
    const r1 = await s2s(R, receipt(g, task.id, 'w1:2', 'produced', at(10)));
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.deepEqual(r1.body, { status: 'recorded', taskStatus: 'review' });
    assert.deepEqual((await s2s(R, receipt(g, task.id, 'w1:2', 'produced', at(10)))).body, r1.body, '同号同内容：同一结果');
    const conflict = await s2s(R, receipt(g, task.id, 'w1:2', 'approved', at(10)));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'OPS_PLAN_RECEIPT_CONFLICT');
    // 晚到的旧回执只存档。
    const stale = await s2s(R, receipt(g, task.id, 'w1:1', 'production_started', at(5)));
    assert.deepEqual(stale.body, { status: 'recorded', taskStatus: 'review', stale: true });
    let row = (await prisma.casefileOrder.findUnique({ where: { id: task.id } }))!;
    assert.ok(row.opsStartedAt, '「开始制作」丢了也算开始');
    // 撤销：待发布 → 待确认（更晚的 produced）。
    await s2s(R, receipt(g, task.id, 'w1:3', 'approved', at(12)));
    assert.equal((await s2s(R, receipt(g, task.id, 'w1:4', 'produced', at(13)))).body.taskStatus, 'review');
    // 已发布 → 记完成；撤销已发布（更晚的 approved）→ 取消完成。
    assert.equal((await s2s(R, receipt(g, task.id, 'w1:5', 'published', at(20), { channels: ['抖音'] }))).body.taskStatus, 'published');
    row = (await prisma.casefileOrder.findUnique({ where: { id: task.id } }))!;
    assert.equal(row.done, true);
    assert.deepEqual((row.opsProductionJson as any).channels, ['抖音']);
    await s2s(R, receipt(g, task.id, 'w1:6', 'approved', at(21)));
    assert.equal((await prisma.casefileOrder.findUnique({ where: { id: task.id } }))!.done, false);
    // 不属于这笔开通的任务、不存在的开通：404。
    assert.equal((await s2s(R, receipt({ orderNo: 'ro-none' }, task.id, 'x:1', 'approved', at(30)))).status, 404);
    const x = await openGrant((await newUser()).uid, new Date());
    assert.equal((await s2s(R, receipt(x, task.id, 'x:2', 'approved', at(30)))).status, 404);
    // 退回：清掉选题，同一个任务重出，之后可以重新开始制作。
    assert.equal((await s2s(R, receipt(g, task.id, 'w1:7', 'returned', at(30)))).body.taskStatus, 'returned');
    row = (await prisma.casefileOrder.findUnique({ where: { id: task.id } }))!;
    assert.equal(row.opsTopicJson, null);
    assert.equal(row.opsStartedAt, null);
    assert.equal(await prisma.casefileOrder.count({ where: { opsGrantId: g.grantId } }), 78, '退回不加任务');
    // 制作失败：记 failed，算已开始制作（不改选题、不顺延）。
    await s2s(R, receipt(g, task.id, 'w2:1', 'production_started', at(40)));
    assert.equal((await s2s(R, receipt(g, task.id, 'w2:2', 'production_failed', at(41)))).body.taskStatus, 'failed');
    assert.ok((await prisma.casefileOrder.findUnique({ where: { id: task.id } }))!.opsStartedAt);
    // 并发：同一回执号同时到 5 次，只记一条；同一任务不同回执并发，状态按时间最晚的那条。
    const same = await Promise.all(Array.from({ length: 5 }, () => s2s(R, receipt(g, other.id, 'o1:1', 'produced', at(50)))));
    assert.ok(same.every((r) => r.status === 200));
    assert.equal(await prisma.opsPlanReceipt.count({ where: { receiptId: 'o1:1' } }), 1);
    const burst = await Promise.all([60, 70, 65, 55].map((sec, i) => s2s(R, receipt(g, other.id, `o1:${i + 2}`, ['produced', 'approved', 'produced', 'production_started'][i], at(sec)))));
    assert.ok(burst.every((r) => r.status === 200));
    assert.equal((await prisma.casefileOrder.findUnique({ where: { id: other.id } }))!.opsStatus, 'approved');
    // 开关关着：503。
    await setFeatureFlag('ops-plan', false);
    __clearFeatureCache();
    assert.equal((await s2s(R, receipt(g, task.id, 'w9:1', 'approved', at(80)))).status, 503);
  });

  test('声量AI 服务测试冻结的 7 条真实回执（UTC 微秒、撤销发布、channels 为空数组）', async () => {
    const { uid } = await newUser();
    const g = await openGrant(uid, new Date());
    const [task, other] = await rowsOf(g.grantId);
    const w = 'opr_05d99d76046a485d9bcd14aa41994dc9';
    const seqs = ['production_started', 'produced', 'production_started', 'produced', 'approved', 'published', 'approved'];
    const ats = ['355440', '361002', '370118', '388507', '401276', '412943', '418381'].map((us) => `2026-12-09T20:01:58.${us}Z`);
    const want = ['making', 'review', 'making', 'review', 'approved', 'published', 'approved'];
    for (let k = 0; k < 7; k += 1) {
      const body: Record<string, unknown> = { source: 'studio', receiptId: `${w}:${k + 1}`, orderNo: g.orderNo, taskId: task.id, event: seqs[k], at: ats[k], workId: w, revisionsLeft: k < 3 ? 2 : 1 };
      if (seqs[k] === 'published') body.channels = ['抖音'];
      const r = await s2s(R, body);
      assert.equal(r.status, 200, `${k + 1}: ${JSON.stringify(r.body)}`);
      assert.deepEqual(r.body, { status: 'recorded', taskStatus: want[k] }, `第 ${k + 1} 条`);
      const row = (await prisma.casefileOrder.findUnique({ where: { id: task.id } }))!;
      assert.equal(row.done, seqs[k] === 'published', `第 ${k + 1} 条之后的完成标记`);
    }
    assert.equal((await prisma.casefileOrder.findUnique({ where: { id: task.id } }))!.doneAt, null, '撤销发布清掉完成时间');
    // 任务 channels 为 null 时声量AI 发 []。
    const empty = await s2s(R, { source: 'studio', receiptId: 'opr_x:1', orderNo: g.orderNo, taskId: other.id, event: 'published', at: '2026-12-09T20:02:00.000001Z', workId: 'opr_x', revisionsLeft: 2, channels: [] });
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.equal(empty.body.taskStatus, 'published');
  });
});

describe('周复盘与下周调整', () => {
  test('回填 → 数字 → 判断与调整 → 采纳：已开始制作的不动、条数不变、留记录、幂等；失败整批不改', async () => {
    const { token, uid } = await newUser();
    const startDate = addDays(mondayOf(dateKey()), -7);
    const g = await openGrant(uid, shanghai(startDate, 0));
    const rows = await rowsOf(g.grantId);
    const w1 = rows.filter((o) => weekOf(startDate, o.date) === 1);
    const w2 = rows.filter((o) => weekOf(startDate, o.date) === 2);
    assert.ok(w1.length >= 2 && w2.some((o) => o.contentType === 'knowledge'));
    const base = `/api/ops-plan/grants/${g.grantId}/weeks/1`;

    // 回填：别人的任务 404；自己的按周汇总。
    const other = await newUser();
    const og = await openGrant(other.uid, shanghai(startDate, 0));
    const otherTask = (await rowsOf(og.grantId))[0];
    assert.equal((await api('PUT', `${base}/backfill`, { token, body: { posts: [{ taskId: otherTask.id, plays: 1 }] } })).status, 404);
    const bf = await api('PUT', `${base}/backfill`, { token, body: { followers: 386, posts: [{ taskId: w1[0].id, plays: 400, localShare: 70 }, { taskId: w1[1].id, plays: 800, localShare: 50 }] } });
    assert.equal(bf.status, 200, JSON.stringify(bf.body));
    assert.equal(bf.body.summary.plays, 1200);
    assert.equal(bf.body.summary.followers, 386);
    assert.deepEqual(bf.body.targets.map((t: any) => t.state), ['met', 'unmet', 'nodata']);
    assert.equal(bf.body.metCount, 1);
    assert.equal(bf.body.judgments, null);
    // 本周（第 2 周）还没结束：除非今天是周末。
    const dow = (new Date(`${dateKey()}T00:00:00Z`).getUTCDay() + 6) % 7;
    if (dow < 5) assert.equal((await api('POST', `/api/ops-plan/grants/${g.grantId}/weeks/2/review`, { token })).status, 409);

    // 先给第 2 周出好选题，再把其中一条干货标成已开始制作。
    assert.equal((await api('POST', `/api/ops-plan/grants/${g.grantId}/topics`, { token, body: { week: 2 } })).status, 200);
    const knowledge = (await rowsOf(g.grantId)).filter((o) => weekOf(startDate, o.date) === 2 && o.contentType === 'knowledge');
    const started = knowledge[0];
    assert.equal((await s2s(R, receipt(g, started.id, 'pdwk:1', 'production_started', new Date()))).status, 200);
    // 另一条已经做好、用户确认过、还没发布：调整会改它的选题并通知声量AI 放回待确认。
    const made = knowledge[1];
    assert.ok(made, '第 2 周至少两条干货');
    for (const [i, ev] of (['production_started', 'produced', 'approved'] as const).entries()) {
      assert.equal((await s2s(R, receipt(g, made.id, `pdmk:${i + 1}`, ev, new Date(Date.now() + i)))).status, 200);
    }

    // 生成：下周没有的类型、重复的类型丢掉。
    __setOpsWeeklyModelForTest(async () => ({
      live: true, attempts: 1,
      data: {
        judgments: [{ kind: 'hold', text: '暂缓挂团购' }, { kind: 'effective', text: '干货完播都在 37% 以上' }, { kind: 'improve', text: '剧情本地观众只占 38%' }],
        adjustments: [{ contentType: 'knowledge', title: '干货：选题换成评论区问得最多的', desc: '9 个咨询都来自干货评论区' },
          { contentType: 'ad', title: '广告：加团购', desc: 'x' }, { contentType: 'knowledge', title: '干货：重复', desc: 'x' }],
      },
    }));
    const gen = await api('POST', `${base}/review`, { token });
    assert.equal(gen.status, 200, JSON.stringify(gen.body));
    assert.deepEqual(gen.body.judgments.map((j: any) => j.kind), ['effective', 'improve', 'hold']);
    assert.equal(gen.body.adjustments.length, 1);
    const adj = gen.body.adjustments[0];
    assert.equal(adj.contentType, 'knowledge');
    assert.ok(!adj.taskIds.includes(started.id), '正在制作的不在可改范围');
    assert.ok(adj.taskIds.includes(made.id), '已做好、还没发布的在可改范围');
    assert.equal(adj.taskIds.length, knowledge.length - 1);

    // 采纳失败：整批不改。
    const beforeRows = await rowsOf(g.grantId);
    __setOpsTopicsModelForTest(deadModel);
    const fail = await api('POST', `${base}/review/apply`, { token, body: { adjustmentIds: [adj.id] } });
    assert.equal(fail.status, 502);
    assert.deepEqual((await rowsOf(g.grantId)).map((o) => o.opsTopicJson), beforeRows.map((o) => o.opsTopicJson));

    // 采纳成功。
    __setOpsTopicsModelForTest(okTopics('调整'));
    topicCalls = 0;
    const ap = await api('POST', `${base}/review/apply`, { token, body: { adjustmentIds: [adj.id] } });
    assert.equal(ap.status, 200, JSON.stringify(ap.body));
    assert.equal(topicCalls, 1, '一次模型调用');
    const afterRows = await rowsOf(g.grantId);
    assert.equal(afterRows.length, rows.length, '条数不变');
    const byId = new Map(afterRows.map((o) => [o.id, o]));
    assert.deepEqual(byId.get(started.id)!.opsTopicJson, beforeRows.find((o) => o.id === started.id)!.opsTopicJson, '已开始制作的不动');
    for (const id of adj.taskIds) {
      const o = byId.get(id)!;
      assert.ok((o.opsTopicJson as any).title.startsWith('调整'));
      assert.equal((o.opsAdjustJson as any).adjustmentId, adj.id);
      assert.equal(o.date, beforeRows.find((b) => b.id === id)!.date, '日期不变');
      assert.equal(o.contentType, 'knowledge', '类型不变');
    }
    for (const o of afterRows.filter((x) => x.contentType !== 'knowledge')) {
      assert.deepEqual(o.opsTopicJson, beforeRows.find((b) => b.id === o.id)!.opsTopicJson, '别的类型不动');
    }
    assert.equal(ap.body.applied.length, adj.taskIds.length);
    assert.ok(ap.body.applied.every((a: any) => a.before.title && a.after.title.startsWith('调整')));
    assert.equal(ap.body.adjustments[0].applied, true);
    // 已做好的那条：标 reopened，发件箱排一条通知；任务状态等声量AI 回执，军师不自己改。
    assert.deepEqual(ap.body.applied.filter((a: any) => a.reopened).map((a: any) => a.taskId), [made.id]);
    assert.deepEqual(ap.body.reopen.map((x: any) => [x.taskIds, x.status]), [[[made.id], 'pending']]);
    assert.equal(byId.get(made.id)!.opsStatus, 'approved');
    const box = await prisma.opsPlanOutbox.findFirstOrThrow({ where: { grantId: g.grantId, kind: 'reopen' } });
    assert.deepEqual(box.payloadJson, { requestId: `reopen_${g.grantId}_2_1`, orderNo: g.orderNo, taskIds: [made.id] });
    assert.equal(box.week, 2);
    const sent: any[] = [];
    __setOpsOutboxSenderForTest(async (path, body) => { sent.push({ path, body }); return { status: 'applied', reset: [made.id], unchanged: [], skipped: [] }; });
    try { assert.ok(await flushOpsOutbox(50) >= 1); } finally { __setOpsOutboxSenderForTest(null); }
    // 同一批里还有改了选题后重新登记的（register，§5.3）；这里只看放回待确认那条。
    assert.deepEqual(sent.filter((x) => x.path !== PRODUCTIONS_PATH).map((x) => [x.path, x.body]), [['/api/s2s/ops-plan/plan-adjustments', { requestId: `reopen_${g.grantId}_2_1`, orderNo: g.orderNo, taskIds: [made.id] }]]);
    const boxAfter = await prisma.opsPlanOutbox.findUniqueOrThrow({ where: { id: box.id } });
    assert.equal(boxAfter.status, 'sent');
    assert.deepEqual((boxAfter.resultJson as any).reset, [made.id]);
    // 声量AI 放回后发回执 produced + reason，任务回到待确认。
    const back = await s2s(R, receipt(g, made.id, 'pdmk:4', 'produced', new Date(Date.now() + 10), { reason: 'plan_adjusted' }));
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.taskStatus, 'review');
    const reasonOf = async () => ((await prisma.casefileOrder.findUniqueOrThrow({ where: { id: made.id }, select: { opsProductionJson: true } })).opsProductionJson as any).reason;
    assert.equal(await reasonOf(), 'plan_adjusted');
    // 用户提修改 → 修改没做成：produced + revision_failed，回到上一版待确认，记下原因（前端据此不提醒新成片）。
    assert.equal((await s2s(R, receipt(g, made.id, 'pdmk:5', 'production_started', new Date(Date.now() + 20)))).body.taskStatus, 'making');
    const failedRevision = await s2s(R, receipt(g, made.id, 'pdmk:6', 'produced', new Date(Date.now() + 30), { reason: 'revision_failed', revisionsLeft: 2 }));
    assert.equal(failedRevision.status, 200, JSON.stringify(failedRevision.body));
    assert.equal(failedRevision.body.taskStatus, 'review');
    assert.equal(await reasonOf(), 'revision_failed');
    assert.equal((await s2s(R, receipt(g, made.id, 'pdmk:7', 'produced', new Date(Date.now() + 40), { reason: 'nope' }))).status, 400);
    // 再采纳一次：幂等，不调模型。
    topicCalls = 0;
    const again = await api('POST', `${base}/review/apply`, { token, body: { adjustmentIds: [adj.id] } });
    assert.equal(again.status, 200);
    assert.equal(topicCalls, 0);
    assert.equal(again.body.applied.length, adj.taskIds.length);
    assert.equal(await prisma.opsPlanOutbox.count({ where: { grantId: g.grantId, kind: 'reopen' } }), 1, '再采纳不再通知');
    // 计划页上能看到改过的任务。
    const sch = await api('GET', `/api/ops-plan/grants/${g.grantId}/schedule`, { token });
    const t = sch.body.stages.flatMap((s: any) => s.tasks).find((x: any) => x.id === adj.taskIds[0]);
    assert.deepEqual(t.adjustedBy, { reviewWeek: 1, title: adj.title });
    assert.equal(sch.body.weeks[0].reviewed, true);
  });
});

describe('登记制作记录（§5.3）', () => {
  test('出好选题就排登记：8 天内、写法同前端；没变不再排；改时间只排那条；临时失败退避、4xx 不重试；开关关着不排', async () => {
    const { token, uid } = await newUser();
    const monday = mondayOf(dateKey());
    const g = await openGrant(uid, shanghai(addDays(monday, -7), 0));   // 本周是第 2 周
    await runWithNow(shanghai(monday, 9), async () => {
      const gen = await api('POST', `/api/ops-plan/grants/${g.grantId}/topics`, { token, body: {} });
      assert.equal(gen.status, 200, JSON.stringify(gen.body));
      const ready = (await rowsOf(g.grantId)).filter((o) => o.opsTopicJson);
      assert.ok(ready.length >= 3);
      assert.equal(ready.length, gen.body.generated);
      const boxes = await prisma.opsPlanOutbox.findMany({ where: { grantId: g.grantId, kind: 'register' } });
      assert.equal(boxes.length, 1, '出完选题马上排，不等定时');
      assert.deepEqual(new Set((boxes[0].payloadJson as any).taskIds), new Set(ready.map((o) => o.id)));
      assert.equal(await scanOpsRegistrations(), 0, '内容没变不再排');

      const sent: any[] = [];
      __setOpsOutboxSenderForTest(async (path, body) => { sent.push({ path, body }); return { success: true, data: { productions: [] } }; });
      try { assert.equal(await flushOpsOutbox(), 1); } finally { __setOpsOutboxSenderForTest(null); }
      assert.equal(sent[0].path, PRODUCTIONS_PATH);
      const body = sent[0].body;
      assert.equal(body.orderNo, g.orderNo);
      assert.equal(body.identityUid, uid);
      assert.equal(body.tasks.length, ready.length);
      assert.ok(body.tasks.every((t: any) => t.needsMaterial === false), '这一期全部由 Agent 制作');
      const ai = body.tasks[0];
      assert.deepEqual(Object.keys(ai).sort(), ['channels', 'durationSec', 'form', 'kind', 'materialHint', 'needsMaterial', 'points', 'publishAt', 'script', 'taskId', 'title']);
      assert.deepEqual(ai.channels, ['抖音'], '企业资料没填发布平台按抖音');
      assert.ok(ai.script.startsWith('1. 画面：店门口\n口播：我是滨江的楠哥（5 秒）\n2. 画面：手部特写'), ai.script);
      assert.equal(ai.materialShots, undefined, '不用拍的没有槽位');
      assert.match(ai.publishAt, /T19:00:00\+08:00$/);

      // 改发布时间：返回前同步登记这一条。
      const t = ready.find((o) => o.date > monday)!;
      const t2 = ready.filter((o) => o.date > monday).at(-1)!;
      assert.notEqual(t.id, t2.id);
      const putTime = (id: string, date: string, hm: string) => api('PUT', `/api/ops-plan/grants/${g.grantId}/tasks/${id}/publish-time`, { token, body: { publishAt: `${date}T${hm}:00+08:00` } });
      const sync: any[] = [];
      __setOpsOutboxSenderForTest(async (path, b) => { sync.push({ path, b }); return { success: true }; });
      try { assert.equal((await putTime(t2.id, t2.date, '07:00')).status, 200); } finally { __setOpsOutboxSenderForTest(null); }
      assert.deepEqual(sync.map((x) => [x.path, x.b.tasks.map((y: any) => [y.taskId, y.publishAt])]), [[PRODUCTIONS_PATH, [[t2.id, `${t2.date}T07:00:00+08:00`]]]]);
      // 声量AI 503：时间照样改好、接口照常返回，留一条待重试。
      __setOpsOutboxSenderForTest(async () => { throw new OutboxSendError('声量AI 返回 503', false); });
      try {
        const r = await putTime(t.id, t.date, '08:30');
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.publishAt, `${t.date}T08:30:00+08:00`);
      } finally { __setOpsOutboxSenderForTest(null); }
      const more = await prisma.opsPlanOutbox.findMany({ where: { grantId: g.grantId, kind: 'register', status: 'pending' } });
      assert.deepEqual(more.map((b) => (b.payloadJson as any).taskIds), [[t.id]]);
      let row = await prisma.opsPlanOutbox.findUniqueOrThrow({ where: { id: more[0].id } });
      assert.equal(row.status, 'pending');
      assert.equal(row.attempts, 1);
      assert.ok(row.nextAttemptAt > shanghai(monday, 9));
      await prisma.opsPlanOutbox.update({ where: { id: row.id }, data: { nextAttemptAt: new Date(0) } });
      const again: any[] = [];
      __setOpsOutboxSenderForTest(async (path, b) => { again.push(b); return { success: true }; });
      try { assert.equal(await flushOpsOutbox(), 1); } finally { __setOpsOutboxSenderForTest(null); }
      assert.equal(again[0].tasks[0].publishAt, `${t.date}T08:30:00+08:00`);
      // 4xx（如 409 OPS_PLAN_NOT_ACTIVE）不重试。
      await prisma.opsPlanOutbox.update({ where: { id: row.id }, data: { status: 'pending', nextAttemptAt: new Date(0) } });
      __setOpsOutboxSenderForTest(async () => { throw new OutboxSendError('声量AI 返回 409 OPS_PLAN_NOT_ACTIVE', true); });
      try { await flushOpsOutbox(); } finally { __setOpsOutboxSenderForTest(null); }
      row = await prisma.opsPlanOutbox.findUniqueOrThrow({ where: { id: row.id } });
      assert.equal(row.status, 'failed');
      // 整批被拒（声量AI 真实错误体 { error: { code: 'OPS_PLAN_TASK_INVALID' } }，走真实 defaultSender）：
      // 拆成单条重排，好的照常登记、只有它记指纹；坏的那条单独失败、记 rejected:，同样内容不再反复排。
      const two = ready.slice(0, 2).map((o) => o.id);
      await prisma.casefileOrder.updateMany({ where: { id: { in: two } }, data: { opsRegisteredHash: null } });
      const batch = await prisma.opsPlanOutbox.create({ data: { grantId: g.grantId, kind: 'register', requestId: `register_${g.grantId}_x`, payloadJson: { grantId: g.grantId, taskIds: two }, nextAttemptAt: new Date(0) } });
      const singles: string[][] = [];
      process.env.OPS_STUDIO_API_BASE = STUDIO;
      process.env.OPS_STUDIO_S2S_TOKEN = 'test-token';
      studioFetch = (path, b) => {
        assert.equal(path, PRODUCTIONS_PATH);
        if (b.tasks.length > 1 || b.tasks[0].taskId === two[1]) {
          return new Response(JSON.stringify({ success: false, error: { code: 'OPS_PLAN_TASK_INVALID', message: '任务缺少标题' } }), { status: 400, headers: { 'content-type': 'application/json' } });
        }
        singles.push(b.tasks.map((x: any) => x.taskId));
        return new Response(JSON.stringify({ success: true, data: { productions: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
      };
      try { await flushOpsOutbox(50); await flushOpsOutbox(50); } finally {
        studioFetch = null; delete process.env.OPS_STUDIO_API_BASE; delete process.env.OPS_STUDIO_S2S_TOKEN;
      }
      const batchRow = await prisma.opsPlanOutbox.findUniqueOrThrow({ where: { id: batch.id } });
      assert.equal(batchRow.status, 'split');
      assert.match(batchRow.lastError ?? '', /400 OPS_PLAN_TASK_INVALID/);
      const parts = await prisma.opsPlanOutbox.findMany({ where: { requestId: { startsWith: `register_${g.grantId}_x_` } }, orderBy: { requestId: 'asc' } });
      assert.deepEqual(parts.map((x) => [(x.payloadJson as any).taskIds[0], x.status]), [[two[0], 'sent'], [two[1], 'failed']]);
      assert.deepEqual(singles, [[two[0]]]);
      const hashOf = async (id: string) => (await prisma.casefileOrder.findUniqueOrThrow({ where: { id }, select: { opsRegisteredHash: true } })).opsRegisteredHash;
      assert.match((await hashOf(two[0])) ?? '', /^[0-9a-f]{32}$/, '登记成功的记指纹');
      assert.match((await hashOf(two[1])) ?? '', /^rejected:/, '被拒的不记成功指纹');
      assert.equal(await scanOpsRegistrations(), 0, '被拒的同样内容不再反复排');
      // 开关关着：不排。
      await prisma.casefileOrder.updateMany({ where: { opsGrantId: g.grantId }, data: { opsRegisteredHash: null } });
      await setFeatureFlag('ops-plan', false);
      __clearFeatureCache();
      assert.equal(await scanOpsRegistrations(), 0);
      await setFeatureFlag('ops-plan', true);
      __clearFeatureCache();
      assert.equal(await scanOpsRegistrations(), ready.length, '开关打开后定时补排');
      // 发前就不合规则的（标题只有 U+001C）：不登记，记 skipped:，同一份内容只打一次错误日志；内容变了再查，改好了照常排。
      const bad = ready[0];
      const setTitle = (title: string) => prisma.casefileOrder.update({ where: { id: bad.id }, data: { opsTopicJson: { ...(bad.opsTopicJson as object), title } } });
      __setOpsOutboxSenderForTest(async () => ({ success: true }));
      try { await flushOpsOutbox(50); } finally { __setOpsOutboxSenderForTest(null); }
      assert.equal(await prisma.opsPlanOutbox.count({ where: { grantId: g.grantId, status: 'pending' } }), 0);
      const logged: string[] = [];
      const origError = console.error;
      console.error = (...a: unknown[]) => { if (String(a[0]).includes('不合声量AI 登记规则')) logged.push(String(a[2])); else origError(...a); };
      try {
        await setTitle('\u001c');
        assert.equal(await scanOpsRegistrations(), 0);
        assert.equal(await scanOpsRegistrations(), 0);
        assert.deepEqual(logged, [bad.id], '同一份内容只记一次');
        assert.match((await prisma.casefileOrder.findUniqueOrThrow({ where: { id: bad.id } })).opsRegisteredHash ?? '', /^skipped:/);
        await setTitle('\u001c\u001f');
        await scanOpsRegistrations();
        assert.deepEqual(logged, [bad.id, bad.id], '内容变了再查');
        await setTitle('改好的标题');
        assert.equal(await scanOpsRegistrations(), 1, '改好了照常排');
        assert.equal(logged.length, 2);
      } finally { console.error = origError; }
    });
  });
});

describe('没传素材就顺延', () => {
  test('截止后和同阶段之后最近的 ai 任务对调；只顺延一次；已开始制作的不动', async () => {
    const { uid } = await newUser();
    const g = await openGrant(uid, new Date());
    // 这一期开通时不排要拍的（OPS_SHOOT_OPEN=false）；顺延逻辑留给混剪上线后，这里按 Plan 画板的类型手动标上再测。
    for (const [type, m] of Object.entries(OPS_MATERIAL_BY_TYPE)) {
      await prisma.casefileOrder.updateMany({ where: { opsGrantId: g.grantId, contentType: type }, data: { opsMaterial: m } });
    }
    const rows = await rowsOf(g.grantId);
    const all = swapCandidates(rows);
    const shoot = all.find((c) => c.material === 'shoot' && findSwap(c, all))!;
    const partner = findSwap(shoot, all)!;
    const blocked = all.filter((c) => c.material === 'shoot' && c.date === shoot.date && c.id !== shoot.id);
    // 截止前：不动。
    await runWithNow(shanghai(addDays(shoot.date, -1), 19), () => scanOpsSwaps());
    assert.equal((await prisma.casefileOrder.findUnique({ where: { id: shoot.id } }))!.date, shoot.date);
    // 另一条同日的 shoot 已开始制作：不动。
    for (const b of blocked) await prisma.casefileOrder.update({ where: { id: b.id }, data: { opsStartedAt: new Date(), opsStatus: 'making' } });
    const n = await runWithNow(shanghai(addDays(shoot.date, -1), 21), () => scanOpsSwaps());
    assert.ok(n >= 1);
    const s1 = (await prisma.casefileOrder.findUnique({ where: { id: shoot.id } }))!;
    const p1 = (await prisma.casefileOrder.findUnique({ where: { id: partner.id } }))!;
    assert.equal(s1.date, partner.date);
    assert.equal(p1.date, shoot.date);
    assert.ok(s1.opsSwappedAt);
    for (const b of blocked) assert.equal((await prisma.casefileOrder.findUnique({ where: { id: b.id } }))!.date, shoot.date);
    assert.equal(await prisma.casefileOrder.count({ where: { opsGrantId: g.grantId } }), rows.length);
    // 到了新日期的前一天 20 点后：不再顺延。
    await runWithNow(shanghai(addDays(partner.date, -1), 21), () => scanOpsSwaps());
    assert.equal((await prisma.casefileOrder.findUnique({ where: { id: shoot.id } }))!.date, partner.date);
  });
});
