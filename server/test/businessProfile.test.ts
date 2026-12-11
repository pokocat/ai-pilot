// 运营方案第一段 · 企业资料与可跳过建档（契约 docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md）。
// 只测规则：落库位置、显示哪条、确认 / 删除、跳过与补答、老用户带出、权限隔离、套餐闸、并发、识别的错误口径。
// 文案、提示词不测。
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { getApp, closeApp, seedBaseline, cleanBusiness, api, login, uniquePhone } from './helpers.ts';
import { prisma } from '../src/db.ts';
import { activeUserFactsBlock } from '../src/services/userFacts.ts';
import { setFeatureFlag, __clearFeatureCache } from '../src/services/featureFlag.ts';
import { __setBizParseModelForTest } from '../src/services/bizOnboarding.ts';

async function userOf(token: string) {
  return prisma.user.findUniqueOrThrow({ where: { id: token }, select: { id: true, tenantId: true } });
}

function item(view: any, key: string) {
  for (const s of view.sections) for (const i of s.items) if (i.key === key) return i;
  return null;
}

const missingKeys = (view: any) => view.missing.map((m: any) => m.key);

async function anyAgentKey(): Promise<string> {
  return (await prisma.agent.findFirstOrThrow({ select: { key: true } })).key;
}

// 这组接口挂在运营方案开关后面（2026-12-12）；关着时的 404 见 test/featureFlagDefaults.test.ts。
before(async () => { await getApp(); await cleanBusiness(); await seedBaseline(); await setFeatureFlag('ops-plan', true); });
after(async () => { __setBizParseModelForTest(null); await closeApp(); });

describe('企业资料汇总', () => {

  test('新用户：九个必填全在「还缺」，顺序照画板；没有任何项', async () => {
    const token = await login(uniquePhone(), '资料用户');
    await prisma.tenant.update({ where: { id: (await userOf(token)).tenantId }, data: { name: '' } });
    const r = await api('GET', '/api/business-profile', { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(missingKeys(r.body), ['company_name', 'industry', 'business_forms', 'location', 'main_offer', 'customer_type', 'presenter', 'top_problem', 'weekly_time']);
    assert.ok(r.body.missing.every((m: any) => m.placeholder.startsWith('例如：')));
    assert.equal(r.body.sections.length, 4);
    assert.ok(r.body.sections.every((s: any) => s.items.length === 0));
    assert.equal(r.body.canDiagnose, false);
    assert.equal(r.body.library.categories.length, 8);
  });

  test('落库：名称 / 行业 / 问题写现有列，其余写 UserFact；填了就从「还缺」里消失', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const u = await userOf(token);
    await api('PUT', '/api/business-profile/items/company_name', { token, body: { value: '麦香烘焙' } });
    await api('PUT', '/api/business-profile/items/industry', { token, body: { value: 'catering' } });
    await api('PUT', '/api/business-profile/items/business_forms', { token, body: { value: ['local_store', 'factory'] } });
    await api('PUT', '/api/business-profile/items/top_problem', { token, body: { value: '工作日下午客人少' } });
    const r = await api('PUT', '/api/business-profile/items/location', { token, body: { value: '杭州滨江' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));

    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { id: u.tenantId } });
    const profile = await prisma.profile.findFirstOrThrow({ where: { tenantId: u.tenantId } });
    assert.equal(tenant.name, '麦香烘焙');
    assert.equal(profile.industry, '餐饮 / 食品', '行业存行业包原名，小程序认得');
    assert.equal(tenant.industry, '餐饮 / 食品');
    assert.equal(profile.pain, '工作日下午客人少');
    const loc = await prisma.userFact.findFirstOrThrow({ where: { userId: u.id, factKey: 'biz.location' } });
    assert.equal(loc.status, 'confirmed');
    assert.equal(loc.sourceType, 'manual_edit');

    const ind = item(r.body, 'industry');
    assert.equal(ind.value, '餐饮');
    assert.deepEqual(ind.values, ['catering']);
    const forms = item(r.body, 'business_forms');
    assert.equal(forms.value, '本地门店、工厂与制造');
    assert.deepEqual(forms.values, ['local_store', 'factory']);
    assert.equal(item(r.body, 'company_name').source.kind, 'user');
    assert.equal(r.body.companyName, '麦香烘焙');
    assert.deepEqual(missingKeys(r.body), ['main_offer', 'customer_type', 'presenter', 'weekly_time']);
    assert.equal(r.body.canDiagnose, true);
  });

  test('改：新值已确认、旧的被替代、来源标「改过」；同值重填不新增记录', async () => {
    const token = await login(uniquePhone(), '资料用户');
    await api('PUT', '/api/business-profile/items/main_offer', { token, body: { value: '面包' } });
    const r = await api('PUT', '/api/business-profile/items/main_offer', { token, body: { value: '面包和蛋糕' } });
    const it = item(r.body, 'main_offer');
    assert.equal(it.value, '面包和蛋糕');
    assert.equal(it.status, 'confirmed');
    assert.equal(it.source.edited, true);
    await api('PUT', '/api/business-profile/items/main_offer', { token, body: { value: '面包和蛋糕。' } });
    const rows = await prisma.userFact.findMany({ where: { userId: token, factKey: 'biz.main_offer' } });
    assert.equal(rows.length, 2);
    assert.equal(rows.filter((f) => f.status === 'confirmed').length, 1);
  });

  test('对话里说的：待确认、带出原值；确认要对上 ref；列项确认前不动列', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const u = await userOf(token);
    const s = await prisma.session.create({ data: { tenantId: u.tenantId, userId: u.id, agentKey: await anyAgentKey() } });
    await api('PUT', '/api/business-profile/items/customer_type', { token, body: { value: '附近小区居民' } });
    const r = await api('PUT', '/api/business-profile/items/customer_type', { token, body: { value: '写字楼白领', origin: 'chat', sessionId: s.id } });
    const it = item(r.body, 'customer_type');
    assert.equal(it.status, 'pending');
    assert.equal(it.replaces.value, '附近小区居民');
    assert.equal(it.source.kind, 'chat');
    assert.equal(it.source.sessionId, s.id);
    assert.ok(it.source.agentKey);
    assert.ok(!missingKeys(r.body).includes('customer_type'), '待确认不算还缺');
    assert.equal(r.body.sections.find((x: any) => x.key === 'product').pendingCount, 1);

    const stale = await api('POST', '/api/business-profile/items/customer_type/confirm', { token, body: { ref: 'fact:nope' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'BIZ_PROFILE_ITEM_CHANGED');
    const ok = await api('POST', '/api/business-profile/items/customer_type/confirm', { token, body: { ref: it.ref } });
    assert.equal(ok.status, 200);
    assert.equal(item(ok.body, 'customer_type').status, 'confirmed');
    assert.equal(item(ok.body, 'customer_type').value, '写字楼白领');

    // 列项：对话里说了新名字，确认前 Tenant.name 不变
    await api('PUT', '/api/business-profile/items/company_name', { token, body: { value: '老名字' } });
    const c = await api('PUT', '/api/business-profile/items/company_name', { token, body: { value: '新名字', origin: 'chat', sessionId: s.id } });
    assert.equal((await prisma.tenant.findUniqueOrThrow({ where: { id: u.tenantId } })).name, '老名字');
    const ci = item(c.body, 'company_name');
    assert.equal(ci.status, 'pending');
    await api('POST', '/api/business-profile/items/company_name/confirm', { token, body: { ref: ci.ref } });
    assert.equal((await prisma.tenant.findUniqueOrThrow({ where: { id: u.tenantId } })).name, '新名字');

    // 别人的会话不能当来源
    const other = await login(uniquePhone(), '资料用户');
    const bad = await api('PUT', '/api/business-profile/items/goal', { token: other, body: { value: 'x', origin: 'chat', sessionId: s.id } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'BIZ_PROFILE_SESSION_INVALID');
  });

  test('删除：必填项回到「还缺」；列项删除清空列', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const u = await userOf(token);
    const a = await api('PUT', '/api/business-profile/items/weekly_time', { token, body: { value: '2 到 3 次' } });
    const ref = item(a.body, 'weekly_time').ref;
    const d = await api('DELETE', `/api/business-profile/items/weekly_time?ref=${encodeURIComponent(ref)}`, { token });
    assert.equal(d.status, 200);
    assert.equal(item(d.body, 'weekly_time'), null);
    assert.ok(missingKeys(d.body).includes('weekly_time'));

    const p = await api('PUT', '/api/business-profile/items/top_problem', { token, body: { value: '询盘太少' } });
    const pr = item(p.body, 'top_problem').ref;
    const d2 = await api('DELETE', `/api/business-profile/items/top_problem?ref=${encodeURIComponent(pr)}`, { token });
    assert.equal(d2.status, 200);
    assert.equal((await prisma.profile.findFirstOrThrow({ where: { tenantId: u.tenantId } })).pain, null);
    assert.ok(missingKeys(d2.body).includes('top_problem'));
    const again = await api('DELETE', `/api/business-profile/items/top_problem?ref=${encodeURIComponent(pr)}`, { token });
    assert.equal(again.status, 404);
  });

  test('旧数据带出：营收档、品牌资产包、案卷目标、规模；删除后不再带出', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const u = await userOf(token);
    await prisma.profile.create({ data: { tenantId: u.tenantId, stage: '100万-500万' } });
    await prisma.brandKit.create({ data: { tenantId: u.tenantId, userId: u.id, personaJson: { name: '王老板', tagline: '做了二十年面包', tone: '实在', doNots: ['不贬低同行'] }, voiceJson: { taboos: ['不说最便宜'] }, themeJson: {} } });
    await prisma.casefile.create({ data: { tenantId: u.tenantId, userId: u.id, title: 't', risksJson: [], goalsJson: { quarterly: '月营收 10 万', annual: '开第二家店' } } });
    await prisma.userFact.create({ data: { tenantId: u.tenantId, userId: u.id, factKey: 'company.team_size', valueText: '团队目前8人', status: 'confirmed', sourceType: 'user_message', sourceMessageIds: [] } });

    const r = await api('GET', '/api/business-profile', { token });
    const stage = item(r.body, 'current_stage');
    assert.equal(stage.value, '年营收 100万-500万');
    assert.equal(stage.source.kind, 'synced');
    const presenter = item(r.body, 'presenter');
    assert.equal(presenter.value, '王老板');
    assert.equal(presenter.source.kind, 'brand_kit');
    assert.equal(presenter.status, 'pending', '资产包没确认过 → 待确认');
    assert.equal(item(r.body, 'taboos').value, '不说最便宜；不贬低同行');
    assert.equal(item(r.body, 'goal').value, '季度：月营收 10 万；年度：开第二家店');
    assert.equal(item(r.body, 'goal').source.kind, 'casefile');
    assert.equal(item(r.body, 'scale').value, '团队目前8人');

    // 确认旧数据 → 写进企业资料；资产包本身不动
    const c = await api('POST', '/api/business-profile/items/presenter/confirm', { token, body: { ref: presenter.ref } });
    assert.equal(item(c.body, 'presenter').status, 'confirmed');
    assert.equal(item(c.body, 'presenter').source.kind, 'user');
    assert.equal((await prisma.brandKit.findUniqueOrThrow({ where: { userId: u.id } })).approvedAt, null);

    // 删除旧数据 → 不再带出；旧数据原样保留
    const d = await api('DELETE', `/api/business-profile/items/goal?ref=${encodeURIComponent(item(r.body, 'goal').ref)}`, { token });
    assert.equal(d.status, 200);
    assert.equal(item(d.body, 'goal'), null);
    assert.ok((await prisma.casefile.findFirstOrThrow({ where: { userId: u.id } })).goalsJson);
  });

  test('/facts 不出现企业资料记录；/facts/:id/confirm 不能确认它', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const u = await userOf(token);
    const s = await prisma.session.create({ data: { tenantId: u.tenantId, userId: u.id, agentKey: await anyAgentKey() } });
    await api('PUT', '/api/business-profile/items/price_range', { token, body: { value: '20-50 元', origin: 'chat', sessionId: s.id } });
    const list = await api('GET', '/api/facts', { token });
    assert.equal(list.status, 200);
    assert.ok(list.body.items.every((f: any) => !f.factKey.startsWith('biz.')));
    const f = await prisma.userFact.findFirstOrThrow({ where: { userId: u.id, factKey: 'biz.price_range' } });
    const r = await api('POST', `/api/facts/${f.id}/confirm`, { token, body: { action: 'confirm' } });
    assert.equal(r.status, 409);
    assert.equal((await prisma.userFact.findUniqueOrThrow({ where: { id: f.id } })).status, 'pending');
  });

  test('注入：默认关不带企业资料；开了带叫法前缀，列项日志不注入', async () => {
    const token = await login(uniquePhone(), '资料用户');
    await api('PUT', '/api/business-profile/items/business_forms', { token, body: { value: ['ecommerce'] } });
    await api('PUT', '/api/business-profile/items/company_name', { token, body: { value: '某某电商' } });
    __clearFeatureCache();
    const off = await activeUserFactsBlock(token);
    assert.ok(!off || !off.includes('经营形态'));
    await setFeatureFlag('biz-profile-context', true);
    __clearFeatureCache();
    try {
      const on = await activeUserFactsBlock(token);
      assert.ok(on?.includes('经营形态：电商'), on ?? 'null');
      assert.ok(!on?.includes('某某电商'));
    } finally {
      await setFeatureFlag('biz-profile-context', false);
      __clearFeatureCache();
    }
  });

  test('军师记事：确认 / 改 / 删；战略档案带出的几条改回原字段', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const u = await userOf(token);
    const agentKey = await anyAgentKey();
    const m = await prisma.memory.create({ data: { tenantId: u.tenantId, userId: u.id, agentKey, kind: 'fact', category: 'company', text: '主打现烤', source: 'conversation' } });
    const m2 = await prisma.memory.create({ data: { tenantId: u.tenantId, userId: u.id, agentKey, kind: 'fact', category: 'company', text: '要删的', source: 'conversation' } });
    await prisma.strategicProfile.create({ data: { tenantId: u.tenantId, userId: u.id, positioning: '社区烘焙' } });

    const v = await api('GET', '/api/business-profile', { token });
    assert.equal(v.body.memo.pendingCount, 2);
    const all = v.body.memo.groups.flatMap((g: any) => g.entries);
    assert.equal(all.find((e: any) => e.id === m.id).status, 'pending');
    assert.equal(all.find((e: any) => e.id === 'sp-pos').status, 'confirmed');

    const c = await api('POST', `/api/business-profile/memo/${m.id}/confirm`, { token });
    assert.equal(c.status, 200);
    assert.ok((await prisma.memory.findUniqueOrThrow({ where: { id: m.id } })).confirmedAt);
    const e = await api('PUT', '/api/business-profile/memo/sp-pos', { token, body: { text: '战略定位：社区现烤面包' } });
    assert.equal(e.status, 200);
    assert.equal((await prisma.strategicProfile.findUniqueOrThrow({ where: { userId: u.id } })).positioning, '社区现烤面包');
    const d = await api('DELETE', `/api/business-profile/memo/${m2.id}`, { token });
    assert.equal(d.status, 200);
    assert.equal(await prisma.memory.count({ where: { id: m2.id } }), 0);
    assert.equal(d.body.memo.pendingCount, 0);
  });

  test('资料库：只列本人上传，状态与分类计数', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const u = await userOf(token);
    const base = { tenantId: u.tenantId, userId: u.id, kind: 'document', text: '', sourceType: 'upload' };
    await prisma.knowledgeItem.create({ data: { ...base, fileName: '菜单.pdf', fileType: 'pdf', stage: 'staging', status: 'ready', bizCategory: 'company' } });
    await prisma.knowledgeItem.create({ data: { ...base, fileName: '介绍.docx', fileType: 'docx', stage: 'optimized', status: 'ready', bizCategory: 'growth' } });
    await prisma.knowledgeItem.create({ data: { ...base, fileName: '坏.pdf', fileType: 'pdf', stage: 'staging', status: 'failed', error: '解析失败' } });
    await prisma.knowledgeItem.create({ data: { ...base, sourceType: 'conversation', fileName: '不该出现.txt' } });
    const r = await api('GET', '/api/business-profile', { token });
    const lib = r.body.library;
    assert.equal(lib.files.length, 3);
    assert.deepEqual(lib.steps, { new: 1, organizing: 0, pending: 1, done: 0 });
    assert.equal(lib.pendingCount, 1);
    assert.equal(lib.files.find((f: any) => f.fileName === '坏.pdf').state, 'failed');
    assert.equal(lib.files.find((f: any) => f.fileName === '介绍.docx').ext, 'DOC');
    assert.equal(lib.categories.reduce((a: number, c: any) => a + c.count, 0), 3);
  });

  test('权限隔离：看不到、改不到、删不到别人的', async () => {
    const a = await login(uniquePhone(), '资料用户');
    const b = await login(uniquePhone(), '资料用户');
    const ua = await userOf(a);
    const ra = await api('PUT', '/api/business-profile/items/main_offer', { token: a, body: { value: 'A 的产品' } });
    const ref = item(ra.body, 'main_offer').ref;
    const mem = await prisma.memory.create({ data: { tenantId: ua.tenantId, userId: ua.id, agentKey: await anyAgentKey(), kind: 'fact', category: 'company', text: 'A 的记事', source: 'conversation' } });

    const vb = await api('GET', '/api/business-profile', { token: b });
    assert.equal(item(vb.body, 'main_offer'), null);
    assert.ok(vb.body.memo.groups.every((g: any) => g.entries.every((e: any) => e.id !== mem.id)));
    const del = await api('DELETE', `/api/business-profile/items/main_offer?ref=${encodeURIComponent(ref)}`, { token: b });
    assert.equal(del.status, 404);
    const cm = await api('POST', `/api/business-profile/memo/${mem.id}/confirm`, { token: b });
    assert.equal(cm.status, 404);
    const dm = await api('DELETE', `/api/business-profile/memo/${mem.id}`, { token: b });
    assert.equal(dm.status, 404);
    assert.equal(await prisma.memory.count({ where: { id: mem.id } }), 1);

    assert.equal((await api('GET', '/api/business-profile')).status, 401);
    assert.equal((await api('PUT', '/api/business-profile/items/main_offer', { body: { value: 'x' } })).status, 401);
  });

  test('输入规则：不认识的项 400、空值 400、过长 400', async () => {
    const token = await login(uniquePhone(), '资料用户');
    assert.equal((await api('PUT', '/api/business-profile/items/nope', { token, body: { value: 'x' } })).body.code, 'BIZ_PROFILE_UNKNOWN_KEY');
    assert.equal((await api('PUT', '/api/business-profile/items/goal', { token, body: { value: '  ' } })).body.code, 'BIZ_PROFILE_EMPTY_VALUE');
    assert.equal((await api('PUT', '/api/business-profile/items/goal', { token, body: { value: '字'.repeat(501) } })).body.code, 'BIZ_PROFILE_VALUE_TOO_LONG');
  });

  test('并发：同一项同时写两次，只留一条已确认', async () => {
    const token = await login(uniquePhone(), '资料用户');
    await Promise.all([
      api('PUT', '/api/business-profile/items/sales_cycle', { token, body: { value: '当天' } }),
      api('PUT', '/api/business-profile/items/sales_cycle', { token, body: { value: '一周' } }),
    ]);
    const active = await prisma.userFact.findMany({ where: { userId: token, factKey: 'biz.sales_cycle', status: 'confirmed' } });
    assert.equal(active.length, 1);
  });

  test('套餐闸：没开通也能填资料和建档；过期照常拦', async () => {
    const none = await login(uniquePhone(), '资料用户');
    await prisma.user.update({ where: { id: none }, data: { planId: null, planExpiresAt: null } });
    assert.equal((await api('PUT', '/api/business-profile/items/goal', { token: none, body: { value: '开第二家店' } })).status, 200);
    assert.equal((await api('PUT', '/api/business-profile/onboarding', { token: none, body: { skip: ['acquisition'] } })).status, 200);
    assert.equal((await api('POST', '/api/business-profile/onboarding/skip', { token: none })).status, 200);

    const expired = await login(uniquePhone(), '资料用户');
    await prisma.user.update({ where: { id: expired }, data: { planExpiresAt: new Date(Date.now() - 86_400_000) } });
    const r = await api('PUT', '/api/business-profile/items/goal', { token: expired, body: { value: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'PLAN_EXPIRED');
  });
});

describe('可跳过的建档', () => {
  beforeEach(() => { __setBizParseModelForTest(null); });

  test('新用户：先答一题、跳一题、再补答；答案写进企业资料，来源记「建档」', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const g = await api('GET', '/api/business-profile/onboarding', { token });
    assert.equal(g.status, 200);
    assert.equal(g.body.mode, 'new');
    assert.equal(g.body.status, 'not_started');
    assert.equal(g.body.known, null);
    assert.equal(g.body.catalog.industries.length, 14);
    assert.equal(g.body.catalog.industries.at(-1).key, 'generic');

    const p1 = await api('PUT', '/api/business-profile/onboarding', { token, body: { answers: { businessForms: ['local_store'], industry: 'catering' }, skip: ['acquisition'] } });
    assert.equal(p1.status, 200, JSON.stringify(p1.body));
    assert.equal(p1.body.status, 'in_progress');
    assert.equal(p1.body.canDiagnose, true);
    const st = Object.fromEntries(p1.body.questions.map((q: any) => [q.key, q.state]));
    assert.deepEqual(st, { biz_type: 'answered', acquisition: 'skipped', top_problem: 'unanswered', weekly_time: 'unanswered', channels: 'unanswered' });

    // 补答跳过的题 → 变成已答；选项外的说法也收
    const p2 = await api('PUT', '/api/business-profile/onboarding', { token, body: { answers: { acquisition: ['老客介绍', '小红书'], topProblem: '新客太少' } } });
    const st2 = Object.fromEntries(p2.body.questions.map((q: any) => [q.key, q.state]));
    assert.equal(st2.acquisition, 'answered');
    assert.deepEqual(p2.body.answers.acquisition, ['老客介绍', '小红书']);
    // 第 5 题「主要在哪些平台发」：多选，写进企业资料「发布平台」
    const p3 = await api('PUT', '/api/business-profile/onboarding', { token, body: { answers: { publishChannels: ['抖音', '视频号'] } } });
    assert.equal(p3.body.questions.find((q: any) => q.key === 'channels').state, 'answered');
    assert.deepEqual(p3.body.answers.publishChannels, ['抖音', '视频号']);
    assert.deepEqual(p3.body.catalog.publishChannels, ['抖音', '视频号', '小红书', '快手']);

    const done = await api('PUT', '/api/business-profile/onboarding', { token, body: { done: true } });
    assert.equal(done.body.status, 'completed');

    const prof = await api('GET', '/api/business-profile', { token });
    assert.equal(item(prof.body, 'business_forms').source.via, 'onboarding');
    assert.equal(item(prof.body, 'top_problem').value, '新客太少');
    assert.equal(item(prof.body, 'acquisition_channels').value, '老客介绍、小红书');
  });

  test('全部跳过 → skipped；之后再答 → in_progress；不认识的题 400', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const s = await api('POST', '/api/business-profile/onboarding/skip', { token });
    assert.equal(s.body.status, 'skipped');
    assert.equal(s.body.canDiagnose, false);
    const p = await api('PUT', '/api/business-profile/onboarding', { token, body: { answers: { weeklyTime: '每天都行' } } });
    assert.equal(p.body.status, 'in_progress');
    const bad = await api('PUT', '/api/business-profile/onboarding', { token, body: { skip: ['nope'] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'BIZ_ONBOARDING_UNKNOWN_QUESTION');
  });

  test('清空某题答案 → 回到未答', async () => {
    const token = await login(uniquePhone(), '资料用户');
    await api('PUT', '/api/business-profile/onboarding', { token, body: { answers: { weeklyTime: '2 到 3 次' } } });
    const r = await api('PUT', '/api/business-profile/onboarding', { token, body: { answers: { weeklyTime: null } } });
    assert.equal(r.body.questions.find((q: any) => q.key === 'weekly_time').state, 'unanswered');
  });

  test('老用户：带出已有七项；确认后待确认 / 旧数据变已确认，改的照改', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const u = await userOf(token);
    await prisma.tenant.update({ where: { id: u.tenantId }, data: { name: '老店' } });
    await prisma.profile.create({ data: { tenantId: u.tenantId, industry: '餐饮 / 食品', stage: '100万-500万', pain: '没人来' } });
    const s = await prisma.session.create({ data: { tenantId: u.tenantId, userId: u.id, agentKey: await anyAgentKey() } });
    await api('PUT', '/api/business-profile/items/weekly_time', { token, body: { value: '每天都行', origin: 'chat', sessionId: s.id } });

    const g = await api('GET', '/api/business-profile/onboarding', { token });
    assert.equal(g.body.mode, 'returning');
    assert.deepEqual(g.body.known.map((i: any) => i.key), ['company_name', 'business_forms', 'industry', 'location', 'current_stage', 'top_problem', 'weekly_time']);
    assert.equal(g.body.known.find((i: any) => i.key === 'business_forms').value, null, '没有的项也列出来');
    assert.equal(g.body.known.find((i: any) => i.key === 'weekly_time').status, 'pending');

    const c = await api('POST', '/api/business-profile/onboarding/confirm-known', { token, body: { edits: { location: '杭州滨江' } } });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.equal(c.body.status, 'completed');
    assert.equal(c.body.mode, 'returning');
    const prof = await api('GET', '/api/business-profile', { token });
    assert.equal(item(prof.body, 'weekly_time').status, 'confirmed');
    assert.equal(item(prof.body, 'location').value, '杭州滨江');
    const stage = await prisma.userFact.findFirst({ where: { userId: u.id, factKey: 'biz.current_stage', status: 'confirmed' } });
    assert.equal(stage?.valueText, '年营收 100万-500万');
    assert.equal(c.body.canDiagnose, false, '经营形态还没答，诊断仍要补');
  });

  test('方案市场提示：关掉后记住', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const r = await api('POST', '/api/business-profile/onboarding/market-tip/dismiss', { token });
    assert.equal(r.body.marketTipDismissed, true);
    assert.equal((await api('GET', '/api/business-profile/onboarding', { token })).body.marketTipDismissed, true);
  });

  test('识别：没接模型 → 503，不给假结果', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const r = await api('POST', '/api/business-profile/onboarding/parse-text', { token, body: { text: '我在杭州开面包店' } });
    assert.equal(r.status, 503);
    assert.equal(r.body.code, 'AI_UNAVAILABLE');
  });

  test('识别：只留选项里的值、不落库；格式不对 502；空 / 过长 400；每天 10 次', async () => {
    const token = await login(uniquePhone(), '资料用户');
    __setBizParseModelForTest(async () => ({
      live: true, attempts: 1,
      data: { businessForms: ['local_store', '外星生意'], industry: 'catering', acquisition: ['老客介绍', '飞鸽传书'], topProblem: '新客太少', weeklyTime: '随便' },
    }));
    const r = await api('POST', '/api/business-profile/onboarding/parse-text', { token, body: { text: '我在杭州开面包店，靠老客介绍，想多来新客' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.answers, { businessForms: ['local_store'], industry: 'catering', acquisition: ['老客介绍'], topProblem: '新客太少' });
    assert.deepEqual(r.body.missing, ['weekly_time']);
    assert.equal(await prisma.userFact.count({ where: { userId: token } }), 0, '识别结果不落库');

    __setBizParseModelForTest(async () => ({ live: true, attempts: 2, data: null }));
    const bad = await api('POST', '/api/business-profile/onboarding/parse-text', { token, body: { text: '面包店' } });
    assert.equal(bad.status, 502);
    assert.equal(bad.body.code, 'BIZ_PROFILE_PARSE_INVALID');

    assert.equal((await api('POST', '/api/business-profile/onboarding/parse-text', { token, body: { text: ' ' } })).body.code, 'BIZ_PROFILE_PARSE_EMPTY');
    assert.equal((await api('POST', '/api/business-profile/onboarding/parse-text', { token, body: { text: '字'.repeat(2001) } })).body.code, 'BIZ_PROFILE_PARSE_TEXT_TOO_LONG');

    __setBizParseModelForTest(async () => ({ live: true, attempts: 1, data: { businessForms: [], acquisition: [] } }));
    let last = 0;
    for (let i = 0; i < 9; i++) last = (await api('POST', '/api/business-profile/onboarding/parse-text', { token, body: { text: '面包店' } })).status;
    assert.equal(last, 429, '已用 2 次 + 8 次到 10 次，第 9 次再请求被拦');
  });

  test('识别文件：读出文字后识别；不支持的类型 400', async () => {
    const token = await login(uniquePhone(), '资料用户');
    let seen = '';
    __setBizParseModelForTest(async ({ user }) => { seen = user; return { live: true, attempts: 1, data: { businessForms: ['ecommerce'], acquisition: [] } }; });
    const app = await getApp();
    const boundary = '----bizParseBoundary';
    const body = (name: string, type: string, content: string) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n${content}\r\n--${boundary}--\r\n`;
    const r = await app.inject({
      method: 'POST', url: '/api/business-profile/onboarding/parse-file',
      headers: { 'x-user-id': token, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body('intro.txt', 'text/plain', '我们是一家做淘宝店的电商公司'),
    });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().fileName, 'intro.txt');
    assert.deepEqual(r.json().answers, { businessForms: ['ecommerce'] });
    assert.ok(seen.includes('淘宝店'));
    assert.equal(await prisma.knowledgeItem.count({ where: { userId: token } }), 0, '不进资料库');

    const bad = await app.inject({
      method: 'POST', url: '/api/business-profile/onboarding/parse-file',
      headers: { 'x-user-id': token, 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body('a.exe', 'application/octet-stream', 'MZ'),
    });
    assert.equal(bad.statusCode, 400);
    assert.equal(bad.json().code, 'UNSUPPORTED_FILE_TYPE');
  });
});
