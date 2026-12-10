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
import { __setOpsCommentModelForTest, commentFacts, numbersOk } from '../src/services/opsComments.js';
import { mergeWeek } from '../src/services/opsMetrics.js';
import JSZip from 'jszip';
import { __setOpsBizImportModelForTest, cellValue, headerScale, readMapped } from '../src/services/opsBizImport.js';
import { cellAddr, colName, decodeCsv, parseCsvText, parseTableInProcess } from '../src/services/tableParse.js';
import { OPS_BIZ_METRICS } from '../src/data/opsPlan.js';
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
  __setOpsCommentModelForTest(null);
  __setOpsBizImportModelForTest(null);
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
  __setOpsCommentModelForTest(null);
  __setOpsBizImportModelForTest(null);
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
/** 用 jszip 拼一个最小的 xlsx：数字直接写，文字用 inlineStr。 */
async function xlsx(sheet: string, rows: (string | number | null)[][]): Promise<Buffer> {
  const z = new JSZip();
  z.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  z.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheet}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  z.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  const xml = rows.map((r, i) => `<row r="${i + 1}">${r.map((c, j) => {
    const ref = `${colName(j)}${i + 1}`;
    if (c == null) return '';
    return typeof c === 'number' ? `<c r="${ref}"><v>${c}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${c}</t></is></c>`;
  }).join('')}</row>`).join('');
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${xml}</sheetData></worksheet>`);
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
async function uploadTable(token: string, buf: Buffer, name: string, type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet') {
  const app = await getApp();
  const boundary = '----opsBizBoundary';
  const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`), buf, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url: '/api/ops-plan/biz/imports', headers: { 'x-user-id': token, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload });
  return { status: r.statusCode, body: r.json() as any };
}
async function waitImport(token: string, id: string) {
  for (let i = 0; i < 300; i++) {
    const r = await api('GET', `/api/ops-plan/biz/imports/${id}`, { token });
    if (r.body.status !== 'processing') return r.body;
    await new Promise((res) => setTimeout(res, 20));
  }
  throw new Error('导入一直在整理中');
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
    // 2026-12-09 真实模型验证：整周线索三步没填时页面合计是 0，给模型要写成没填，否则它拿每条的线索来「对账」；
    // 还要告诉它经营形态（工厂、电商别去提同城和店名）。
    assert.ok(seen.includes('经营形态：本地门店'), seen);
    // 按条回填的咨询数进整周合计（2026-12-09）：咨询 = 各条加起来，并注明；到店、核销仍是没填。
    assert.ok(seen.includes('｜咨询 2｜到店 -｜核销 -'), seen);
    assert.ok(seen.includes('本周到店、核销的整周合计没有填'), seen);
    assert.ok(seen.includes('本周咨询是各条内容回填的咨询加起来的'), seen);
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

describe('第四段补：两种粒度、点评核数（纯函数）', () => {
  test('账号整周有的项覆盖按条加起来的，不相加；按周填的线索覆盖每天的合计', () => {
    const posts = [{ published: true, metrics: { plays: 1000, completionRate: 30, followersGained: 5 } }, { published: true, metrics: { plays: 3000, completionRate: 40 } }];
    const base = weekSummary(posts, [{ leads: 4, consults: 2, deals: 0 }], 386);
    assert.equal(base.plays, 4000);
    const s = weekSummary(posts, [{ leads: 4, consults: 2, deals: 0 }], 386, { account: { plays: 11080, completionRate: 34 }, funnel: { deals: 1 } });
    assert.equal(s.plays, 11080, '不是 4000 + 11080');
    assert.equal(s.avgPlays, 5540);
    assert.equal(s.completionRate, 34);
    assert.equal(s.followersGained, 5, '账号整周没填的项用按条的');
    assert.deepEqual([s.leads, s.consults, s.deals], [4, 2, 1]);
    // 按条回填的线索：没按周填、也没每天填时才用它们的合计；每天填了就用每天的（不相加）。
    const perPost = [{ published: true, metrics: { plays: 1000, leads: 4 } }, { published: true, metrics: { plays: 800, leads: 2 } }, { published: true, metrics: null }];
    assert.equal(weekSummary(perPost, [], null).leads, 6);
    assert.equal(weekSummary(perPost, [], null).known.leads, true);
    assert.equal(weekSummary(perPost, [{ leads: 9, consults: 2, deals: 0 }], null).leads, 9);
    assert.equal(weekSummary(perPost, [], null, { funnel: { leads: 11 } }).leads, 11);
    assert.equal(weekSummary(posts, [], null).known.leads, false);
    const onlyWeek = weekSummary(posts, [], null, { funnel: { leads: 9 } });
    assert.deepEqual(onlyWeek.known, { leads: true, consults: false, deals: false });
    assert.deepEqual(mergeWeek({ plays: 4000, interactions: 80 }, { plays: 11080 }), { plays: 11080, interactions: 80 });
    assert.deepEqual(mergeWeek(null, null), null);
  });
  test('按条回填的咨询数（「今天」里的待办）算进数据页和周回填的线索合计', async () => {
    const { token, g, w1 } = await setup();
    const [a, b] = w1;
    await prisma.casefileOrder.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { opsStatus: 'published' } });
    for (const [t, n] of [[a, 4], [b, 2]] as const) {
      const r = await api('PUT', `/api/ops-plan/grants/${g.grantId}/tasks/${t.id}/metrics`, { token, body: { platform: 'other', metrics: { leads: n } } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const d = await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token });
    assert.equal(d.body.funnel.weeks[0].leads, 6);
    assert.equal(d.body.funnel.weeks[0].source, 'posts');
    assert.equal(d.body.funnel.weeks[0].consults, null);
    const fill = await api('GET', `/api/ops-plan/grants/${g.grantId}/weeks/1/fill`, { token });
    assert.equal(fill.status, 200, JSON.stringify(fill.body));
    assert.deepEqual(fill.body.funnel[0], { key: 'leads', label: '咨询', value: 6, source: 'posts', daily: null });
  });

  test('点评里的数字必须来自依据；依据变了指纹就变', () => {
    const t = { id: 't1', contentLabel: '干货', title: '冬天手干怎么护理', date: '2026-12-01' };
    const stage = { name: '定位期', startDate: '2026-11-01', endDate: '2026-12-31', metrics: [{ key: 'completion_rate', threshold: 30 }] };
    const f = commentFacts(t, { plays: 1560, completionRate: 37 }, [{ plays: 1000, completionRate: 33 }], stage, 'local_store');
    assert.ok(f.lines.some((l) => l.includes('完播率比达标线高 7')), f.lines.join('\n'));
    assert.ok(numbersOk('完播率 37%，比达标线高 7 个点，可以拍成 3 条系列', f.numbers));
    assert.ok(numbersOk('播放 1,560，开头再短一点', f.numbers));
    assert.ok(!numbersOk('有 12 人在问短甲', f.numbers));
    assert.ok(!numbersOk('比上周涨了 45%', f.numbers));
    assert.notEqual(commentFacts(t, { plays: 1600, completionRate: 37 }, [{ plays: 1000, completionRate: 33 }], stage, 'local_store').hash, f.hash);
  });
});

describe('按账号填整周（MFill）', () => {
  test('表单项、预填每天合计、保存后合计不重复、复盘和数据页用同一个数', async () => {
    const { token, g, w1 } = await setup();
    const [a, b] = w1;
    await prisma.casefileOrder.updateMany({ where: { id: { in: [a.id, b.id] } }, data: { opsStatus: 'published' } });
    await api('PUT', `/api/ops-plan/grants/${g.grantId}/tasks/${a.id}/metrics`, { token, body: { platform: 'douyin', metrics: { plays: 1000, completionRate: 30, interactions: 70 } } });
    const cf = await prisma.casefileOrder.findUnique({ where: { id: a.id }, select: { casefileId: true, userId: true, tenantId: true } });
    await prisma.casefileMetric.createMany({ data: [
      { tenantId: cf!.tenantId, userId: cf!.userId, casefileId: cf!.casefileId, date: a.date, leads: 6, consults: 4, deals: 0 },
      { tenantId: cf!.tenantId, userId: cf!.userId, casefileId: cf!.casefileId, date: addDays(a.date, 1), leads: 3, consults: 2, deals: 0 },
    ] });
    const url = `/api/ops-plan/grants/${g.grantId}/weeks/1/fill`;
    let v = await api('GET', url, { token });
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.deepEqual(v.body.content.fields.map((f: any) => f.key), ['plays', 'completionRate', 'interactions', 'followers', 'localShare']);
    assert.deepEqual(v.body.funnel.map((f: any) => [f.label, f.value, f.source]), [['咨询', 9, 'daily'], ['到店', 6, 'daily'], ['核销', 0, 'daily']]);
    assert.equal(v.body.revenue.label, '本周营业额');
    assert.equal(v.body.revenue.value, null);
    assert.deepEqual(v.body.content.fromPosts, { plays: 1000, completionRate: 30, interactions: 70 });

    v = await api('PUT', url, { token, body: { platform: 'douyin', content: { plays: 11080, completionRate: 34, interactions: 878, localShare: 52 }, followers: 386, funnel: { deals: 1 }, revenue: 9800 } });
    assert.equal(v.status, 200, JSON.stringify(v.body));
    assert.equal(v.body.content.platforms[0].label, '抖音');
    assert.equal(v.body.content.total.plays, 11080, '账号整周数覆盖按条的，不相加');
    assert.equal(v.body.content.followers, 386);
    assert.deepEqual(v.body.funnel.map((f: any) => [f.value, f.source]), [[9, 'daily'], [6, 'daily'], [1, 'week']]);
    assert.equal(v.body.revenue.value, 9800);
    assert.equal(v.body.revenue.status, 'confirmed');
    assert.equal(await prisma.opsPostMetric.count({ where: { grantId: g.grantId, scope: 'week' } }), 1);

    const rv = await api('GET', `/api/ops-plan/grants/${g.grantId}/weeks/1/review`, { token });
    assert.equal(rv.body.summary.plays, 11080);
    assert.equal(rv.body.summary.deals, 1);
    assert.deepEqual(rv.body.missing, [], '填了账号整周数不再逐条追问');
    assert.equal(rv.body.missingFollowers, false);
    const d = await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token });
    const k = Object.fromEntries(d.body.kpis.map((x: any) => [x.key, x]));
    assert.equal(k.plays.value, 11080);
    assert.equal(k.localShare.value, 52);
    assert.equal(d.body.funnel.weeks[0].deals, 1);
    assert.equal(d.body.funnel.weeks[0].source, 'week');
    assert.equal(d.body.business.find((x: any) => x.key === 'revenue').periodLabel, '第 1 周');

    // 清空按周填的一项，回到每天的合计。
    v = await api('PUT', url, { token, body: { funnel: { deals: null } } });
    assert.deepEqual(v.body.funnel.map((f: any) => f.source), ['daily', 'daily', 'daily']);
    assert.equal((await api('PUT', url, { token, body: {} })).status, 400);
    assert.equal((await api('PUT', url, { token, body: { content: { completionRate: 120 } } })).status, 400);
    assert.equal((await api('PUT', url, { token, body: { content: { plays: 1 }, recognitionId: 'nope' } })).body.code, 'OPS_RECOGNITION_NOT_FOUND');
    assert.equal((await api('PUT', `/api/ops-plan/grants/${g.grantId}/weeks/3/fill`, { token, body: { followers: 1 } })).body.code, 'OPS_WEEK_NOT_STARTED');
    const other = await newUser();
    assert.equal((await api('GET', url, { token: other.token })).status, 404);
  });
});

describe('每条点评', () => {
  test('只给有回填的写；数字对不上的不出；数字改了旧点评不显示；失败与次数', async () => {
    const { token, g, w1 } = await setup();
    const [a, b, c] = w1;
    await prisma.casefileOrder.updateMany({ where: { id: { in: [a.id, b.id, c.id] } }, data: { opsStatus: 'published' } });
    const put = (id: string, m: Record<string, number>) => api('PUT', `/api/ops-plan/grants/${g.grantId}/tasks/${id}/metrics`, { token, body: { platform: 'douyin', metrics: m } });
    await put(a.id, { plays: 1000, completionRate: 30 });
    await put(b.id, { plays: 3000, completionRate: 40 });
    let d = await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token });
    const post = (id: string) => d.body.posts.find((p: any) => p.taskId === id);
    assert.equal(post(a.id).commentPending, true);
    assert.equal(post(a.id).comment, null);

    let seen = '';
    __setOpsCommentModelForTest(async ({ user }) => {
      seen = user;
      return { live: true, attempts: 1, data: { comments: [{ id: a.id, text: '完播率 30%，刚好压线，开头再短一点' }, { id: b.id, text: '有 12 人私信问价，值得多拍' }] } };
    });
    const r = await api('POST', `/api/ops-plan/grants/${g.grantId}/comments`, { token, body: { taskIds: [a.id, b.id, c.id] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(seen.includes(`id=${a.id}`) && seen.includes('完播率 30%'), seen);
    assert.deepEqual(r.body.comments.map((x: any) => [x.taskId, x.comment.by]), [[a.id, '诸葛']]);
    assert.deepEqual(r.body.skipped.map((x: any) => [x.taskId, x.reason]).sort(), [[b.id, 'unchecked'], [c.id, 'no_metrics']].sort());
    d = await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token });
    assert.equal(post(a.id).comment.text, '完播率 30%，刚好压线，开头再短一点');
    assert.equal(post(b.id).comment, null);
    assert.equal(post(b.id).commentPending, true);
    // 已是最新的不再写。
    const again = await api('POST', `/api/ops-plan/grants/${g.grantId}/comments`, { token, body: { taskIds: [a.id] } });
    assert.deepEqual(again.body.skipped, [{ taskId: a.id, reason: 'fresh' }]);
    // 数字改了，旧点评不显示。
    await put(a.id, { plays: 1500 });
    d = await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token });
    assert.equal(post(a.id).comment, null);
    assert.equal(post(a.id).commentPending, true);

    __setOpsCommentModelForTest(async () => ({ live: false, attempts: 0, data: null }));
    assert.equal((await api('POST', `/api/ops-plan/grants/${g.grantId}/comments`, { token, body: {} })).body.code, 'AI_UNAVAILABLE');
    __setOpsCommentModelForTest(async () => ({ live: true, attempts: 2, data: null }));
    assert.equal((await api('POST', `/api/ops-plan/grants/${g.grantId}/comments`, { token, body: {} })).body.code, 'OPS_COMMENT_FAILED');
    await prisma.opsPlanGrant.update({ where: { id: g.grantId }, data: { commentDate: dateKey(), commentCount: 5 } });
    assert.equal((await api('POST', `/api/ops-plan/grants/${g.grantId}/comments`, { token, body: {} })).status, 429);
    assert.equal((await api('POST', `/api/ops-plan/grants/${g.grantId}/comments`, { token, body: { taskIds: ['nope'] } })).status, 404);
  });
});

describe('经营数据（已确认 / 待确认）', () => {
  test('叫法与项目按经营形态；用户填的已确认；对话里记下的待确认，确认要带 ref', async () => {
    const { token, g, w1 } = await setup();
    let r = await api('GET', '/api/ops-plan/biz', { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.items.map((x: any) => x.label), ['营业额', '客单价', '新客占比', '复购率']);
    const f = await newUser();
    await setProfile(f.token, 'manufacturing', ['factory']);
    assert.deepEqual((await api('GET', '/api/ops-plan/biz', { token: f.token })).body.items.map((x: any) => x.label), ['出货额', '平均订单金额', '返单率', '回款周期']);

    r = await api('PUT', '/api/ops-plan/biz/revenue', { token, body: { value: 42000, month: '2026-11' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    let rev = r.body.items.find((x: any) => x.key === 'revenue');
    assert.deepEqual([rev.value, rev.periodLabel, rev.status, rev.source.kind], [42000, '11 月', 'confirmed', 'manual']);

    assert.equal((await api('PUT', '/api/ops-plan/biz/repurchase_rate', { token, body: { value: 30, origin: 'chat' } })).body.code, 'SESSION_NOT_FOUND');
    const o = await prisma.casefileOrder.findUnique({ where: { id: w1[0].id }, select: { userId: true, tenantId: true } });
    const sess = await prisma.session.create({ data: { userId: o!.userId!, tenantId: o!.tenantId!, agentKey: 'general', title: '聊复购' } });
    r = await api('PUT', '/api/ops-plan/biz/repurchase_rate', { token, body: { value: 30, origin: 'chat', sessionId: sess.id } });
    let rp = r.body.items.find((x: any) => x.key === 'repurchase_rate');
    assert.deepEqual([rp.value, rp.status, rp.source.kind, rp.source.ref], [30, 'pending', 'chat', sess.id]);
    assert.equal((await api('POST', '/api/ops-plan/biz/repurchase_rate/confirm', { token, body: { ref: 'stale' } })).body.code, 'OPS_BIZ_CHANGED');
    r = await api('POST', '/api/ops-plan/biz/repurchase_rate/confirm', { token, body: { ref: rp.ref } });
    rp = r.body.items.find((x: any) => x.key === 'repurchase_rate');
    assert.equal(rp.status, 'confirmed');
    assert.equal((await api('POST', '/api/ops-plan/biz/repurchase_rate/confirm', { token: f.token, body: { ref: rp.ref } })).body.code, 'OPS_BIZ_CHANGED', '别人的确认不了');

    assert.equal((await api('PUT', '/api/ops-plan/biz/repurchase_rate', { token, body: { value: 120 } })).status, 400);
    assert.equal((await api('PUT', '/api/ops-plan/biz/profit', { token, body: { value: 1 } })).status, 404);
    const d = await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token });
    assert.equal(d.body.business.find((x: any) => x.key === 'revenue').value, 42000);
    assert.equal(d.body.sources.find((s: any) => s.key === 'finance').state, 'has');
  });
});

describe('经营数据表格导入（xlsx / csv）', () => {
  test('读表与取数（纯函数）：单位、比例、地址、csv 引号与 GB18030、上限；只有总额能按列加；未来月份不认', async () => {
    const def = (k: string) => OPS_BIZ_METRICS.find((d) => d.key === k)!;
    assert.equal(cellValue(0.32, def('repurchase_rate')), 32);
    assert.equal(cellValue('35%', def('repurchase_rate')), 35);
    assert.equal(cellValue(150, def('repurchase_rate')), null);
    assert.equal(cellValue('1.2万', def('revenue')), 12000);
    assert.equal(cellValue('¥3,420', def('revenue')), 3420);
    assert.equal(cellValue('12天', def('payment_cycle')), 12);
    assert.equal(cellValue('营业额', def('revenue')), null);
    assert.deepEqual(cellAddr('B12'), { row: 11, col: 1 });
    assert.equal(cellAddr('AA1')!.col, 26);
    assert.equal(colName(27), 'AB');
    assert.equal(cellAddr('B0'), null);
    assert.deepEqual(parseCsvText('a,"b,c","d""e"\r\n1,2,3'), [['a', 'b,c', 'd"e'], ['1', '2', '3']]);
    assert.equal(decodeCsv(Buffer.from([0xd3, 0xaa, 0xd2, 0xb5, 0xb6, 0xee])), '营业额');
    assert.equal(decodeCsv(Buffer.from('\uFEFF营业额', 'utf8')), '营业额');
    await assert.rejects(parseTableInProcess(Buffer.from(Array.from({ length: 2001 }, (_, i) => `${i},1`).join('\n')), 'big.csv'), /超过 2000 行/);
    await assert.rejects(parseTableInProcess(Buffer.from(''), 'empty.csv'), /空的/);
    await assert.rejects(parseTableInProcess(Buffer.from('x'), 'a.pdf'), /只支持 xlsx 和 csv/);

    const t = { type: 'csv' as const, sheets: [{ name: 'Sheet1', rows: [['日', '营业额', '客单价'], ['1', 100, 50], ['2', 200, 60]] }] };
    const got = readMapped(t, { items: [
      { key: 'revenue', sum: 'B2:B3', month: '2999-01' },
      { key: 'avg_order_value', sum: 'C2:C3' },
      { key: 'profit', cell: 'B2' },
    ] }, 'local_store', '2026-12-09');
    assert.deepEqual(got, [{ key: 'revenue', value: 300, period: '', cell: 'Sheet1!B2:B3' }]);

    // 单位写在列头 / 行名 / 表头「单位：」上（2026-12-09 真实模型验证读成 86.5 元）；比例和天数不乘；格子自带「万」不重复乘。
    const wan = { type: 'csv' as const, sheets: [{ name: 'Sheet1', rows: [
      ['月份', '出货金额(万元)', '返单客户占比', '平均回款天数'], ['2026-10', '79.2', '44%', '55'], ['2026-11', '86.5', '46%', '52'],
    ] }] };
    assert.equal(headerScale(wan.sheets[0].rows, 2, 1), 10_000);
    assert.deepEqual(readMapped(wan, { items: [
      { key: 'revenue', cell: 'B3', month: '2026-11' }, { key: 'repurchase_rate', cell: 'C3' }, { key: 'payment_cycle', cell: 'D3' },
    ] }, 'factory', '2026-12-09').map((x) => [x.key, x.value]), [['revenue', 865_000], ['repurchase_rate', 46], ['payment_cycle', 52]]);
    const vertical = { type: 'xlsx' as const, sheets: [{ name: '简报', rows: [['项目', '数值'], ['总流水（万元）', 9.28], ['客单价（元）', 268], ['营业额', '1.2万']] }] };
    assert.deepEqual(readMapped(vertical, { items: [{ key: 'revenue', cell: 'B2' }, { key: 'avg_order_value', cell: 'B3' }] }, 'local_store', '2026-12-09')
      .map((x) => x.value), [92_800, 268]);
    assert.equal(readMapped(vertical, { items: [{ key: 'revenue', cell: 'B4' }] }, 'local_store', '2026-12-09')[0].value, 12_000);
    const titled = { type: 'xlsx' as const, sheets: [{ name: 'S', rows: [['11 月流水（单位：千元）'], ['日', '金额'], ['1', 12], ['2', 8]] }] };
    assert.equal(readMapped(titled, { items: [{ key: 'revenue', sum: 'B3:B4' }] }, 'local_store', '2026-12-09')[0].value, 20_000);
  });

  test('当场读表、后台整理（财务经营显示整理中）；读出的记成待确认、来源是文件；对不上的不写；坏文件当场报错；与截图共用次数', async () => {
    const { token, g } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let seen = '';
    __setOpsBizImportModelForTest(async ({ user }) => {
      seen = user;
      await gate;
      return { live: true, attempts: 1, data: { items: [
        { key: 'revenue', sheet: '流水', sum: 'B2:B4', month: '2026-11' },
        { key: 'avg_order_value', sheet: '流水', cell: 'C5' },
        { key: 'repurchase_rate', sheet: '流水', cell: 'D2' },
        { key: 'new_customer_share', sheet: '流水', cell: 'A1' },
        { key: 'profit', sheet: '流水', cell: 'B2' },
      ] } };
    });
    const raw = await xlsx('流水', [['日期', '营业额', '客单价', '复购率'], ['11-01', 1000, null, 0.32], ['11-02', 2000], ['11-03', 3000], [null, null, '168元']]);
    const up = await uploadTable(token, raw, '11 月流水.xlsx');
    assert.equal(up.status, 202, JSON.stringify(up.body));
    assert.equal(up.body.status, 'processing');
    const d = await api('GET', `/api/ops-plan/grants/${g.grantId}/data`, { token });
    const fin = d.body.sources.find((s: any) => s.key === 'finance');
    assert.deepEqual([fin.state, fin.file], ['busy', '11 月流水.xlsx']);
    release();
    const done = await waitImport(token, up.body.id);
    assert.equal(done.status, 'done', JSON.stringify(done));
    assert.deepEqual(done.read.map((x: any) => [x.key, x.value, x.periodLabel, x.cell]),
      [['revenue', 6000, '11 月', '流水!B2:B4'], ['avg_order_value', 168, null, '流水!C5'], ['repurchase_rate', 32, null, '流水!D2']]);
    assert.match(seen, /B2=1000/);
    assert.match(seen, /revenue：营业额（元），可以按一列或一行加起来/);
    const items = (await api('GET', '/api/ops-plan/biz', { token })).body.items;
    const rev = items.find((x: any) => x.key === 'revenue');
    assert.deepEqual([rev.value, rev.status, rev.source.kind, rev.source.ref], [6000, 'pending', 'document', '11 月流水.xlsx']);
    assert.equal(items.find((x: any) => x.key === 'new_customer_share').value, null, '对不上的不写');
    assert.equal((await api('GET', '/api/ops-plan/biz/imports', { token })).body.items.length, 1);

    const bad = await uploadTable(token, Buffer.from('%PDF-1.4'), 'a.pdf', 'application/pdf');
    assert.deepEqual([bad.status, bad.body.code], [400, 'BAD_TABLE']);
    await prisma.opsPlanGrant.update({ where: { id: g.grantId }, data: { recognizeDate: dateKey(), recognizeCount: 20 } });
    const over = await uploadTable(token, Buffer.from('营业额\n100'), 'a.csv', 'text/csv');
    assert.deepEqual([over.status, over.body.code], [429, 'RECOGNIZE_DAILY_LIMIT']);
    const other = await newUser();
    const none = await uploadTable(other.token, Buffer.from('营业额\n100'), 'a.csv', 'text/csv');
    assert.deepEqual([none.status, none.body.code], [409, 'OPS_PLAN_INACTIVE']);
    assert.equal((await api('GET', `/api/ops-plan/biz/imports/${up.body.id}`, { token: other.token })).status, 404);
  });
});
