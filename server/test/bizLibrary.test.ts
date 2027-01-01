// 资料专区（契约 docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md §10）：上传 → 整理 → 核对 → 生效。
// 只测规则：核对前别处读不到、冲突由用户选、原话对不上的不要、号码不记、删文件时保留或一起删、份数、失败重试、只碰本人。
// 模型、转写用 seam；提示词和文案不测。
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { getApp, closeApp, seedBaseline, cleanBusiness, api, login, uniquePhone } from './helpers.ts';
import { prisma } from '../src/db.ts';
import { setFeatureFlag } from '../src/services/featureFlag.ts';
import { __libraryIdleForTest, __setLibraryModelsForTest, locate, scanLibraryFiles } from '../src/services/bizLibrary.ts';
import { __setTranscriberForTest } from '../src/services/transcribe.ts';
import { isBankCard, isIdCard, maskSensitive } from '../src/services/sensitive.ts';
import { hybridSearch } from '../src/services/retrieval.ts';
import { libraryPassages } from '../src/services/bizLibraryView.ts';
import { profileExtras } from '../src/services/businessProfile.ts';

type Item = { key?: string | null; group?: string; label?: string; value: string; quote: string };
const MENU = '山野咖啡 2026 冬季价目表\n巴拿马 瑰夏  42\n美式 20\n桂花拿铁 32\n每周二、周五烘豆';
const ITEMS: Item[] = [
  { key: 'price_range', value: '20 至 42 元', quote: '巴拿马 瑰夏 42' },
  { key: null, group: 'product', label: '新品', value: '桂花拿铁，32 元', quote: '桂花拿铁 32' },
  { key: null, group: 'shop', label: '烘豆时间', value: '每周二、周五', quote: '每周二、周五烘豆' },
];
const model = (items: Item[], category = 'company') => __setLibraryModelsForTest({ extract: async () => ({ data: { category, items } as never, live: true }) });

async function upload(token: string, name: string, content: string | Buffer, url = '/api/business-profile/library/files', mime = 'text/plain') {
  const b = `b${Math.random().toString(16).slice(2)}`;
  const payload = Buffer.concat([
    Buffer.from(`--${b}\r\ncontent-disposition: form-data; name="originalName"\r\n\r\n${name}\r\n--${b}\r\ncontent-disposition: form-data; name="file"; filename="${encodeURIComponent(name)}"\r\ncontent-type: ${mime}\r\n\r\n`),
    Buffer.isBuffer(content) ? content : Buffer.from(content), Buffer.from(`\r\n--${b}--\r\n`),
  ]);
  const res = await (await getApp()).inject({ method: 'POST', url, headers: { 'x-user-id': token, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
  return { status: res.statusCode, body: res.json() as any };
}
const view = async (token: string) => (await api('GET', '/api/business-profile', { token })).body as any;
const fileOf = async (token: string, id: string) => (await api('GET', `/api/business-profile/library/files/${id}`, { token })).body as any;
const post = (token: string, path: string, body: unknown = {}) => api('POST', `/api/business-profile/${path}`, { token, body });
const itemOf = (v: any, key: string) => v.sections.flatMap((s: any) => s.items).find((i: any) => i.key === key);
const userOf = (token: string) => prisma.user.findUniqueOrThrow({ where: { id: token }, select: { id: true, tenantId: true } });

async function ready(items = ITEMS, name = '饮品价目表.txt', text = MENU) {
  const token = await login(uniquePhone(), '资料用户');
  model(items);
  const up = await upload(token, name, text);
  assert.equal(up.status, 200, JSON.stringify(up.body));
  await __libraryIdleForTest();
  return { token, id: up.body.file.id as string, user: await userOf(token) };
}

before(async () => { await getApp(); await cleanBusiness(); await seedBaseline(); await setFeatureFlag('ops-plan', true); });
afterEach(async () => { await __libraryIdleForTest(); __setLibraryModelsForTest(null); __setTranscriberForTest(null); });
after(async () => { await closeApp(); });

describe('整理和核对', () => {
  test('整理完等核对：原话能定位，核对前资料、检索都读不到', async () => {
    const { token, id, user } = await ready();
    const f = await fileOf(token, id);
    assert.equal(f.file.state, 'pending');
    assert.equal(f.file.extractedCount, 3);
    assert.equal(f.file.category, 'company');
    assert.deepEqual(f.items.map((i: any) => [i.key, i.label, i.group]), [['price_range', '价格带', 'product'], [null, '新品', 'product'], [null, '烘豆时间', 'shop']]);
    assert.equal(f.text.slice(f.items[0].start, f.items[0].end), '巴拿马 瑰夏  42', '空格数不一样也能定位');
    const v = await view(token);
    assert.equal(itemOf(v, 'price_range'), undefined);
    assert.deepEqual(v.extras, []);
    assert.deepEqual(v.pendings.map((p: any) => [p.kind, p.count, p.conflicts]), [['file', 3, 0]]);
    assert.equal(v.pendingTotal, 1);
    assert.deepEqual(await hybridSearch({ tenantId: user.tenantId, userId: user.id, query: '桂花拿铁' }), []);
  });

  test('确认：选中的填进资料并标来源，没选的留着；文件从此能检索；重复提交不重复写', async () => {
    const { token, id, user } = await ready();
    const items = (await fileOf(token, id)).items;
    const body = { items: [{ id: items[0].id, action: 'use' }, { id: items[1].id, action: 'use', value: '桂花拿铁，32 元，限时' }] };
    const r = await post(token, `library/files/${id}/confirm`, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((r.body as any).file.state, 'done');
    assert.equal((await post(token, `library/files/${id}/confirm`, body)).status, 200);
    const v = await view(token);
    const price = itemOf(v, 'price_range');
    assert.equal(price.status, 'confirmed');
    assert.deepEqual([price.source.kind, price.source.documentName], ['document', '饮品价目表.txt']);
    assert.deepEqual(v.extras.map((e: any) => [e.label, e.value, e.source.kind]), [['新品', '桂花拿铁，32 元，限时', 'user']]);
    assert.deepEqual(v.pendings.map((p: any) => [p.kind, p.label, p.page]), [['finding', '烘豆时间', 'company']]);
    assert.deepEqual(v.library.files[0].filled, { person: 0, company: 2 });
    assert.equal(await prisma.userFact.count({ where: { userId: user.id, factKey: 'biz.price_range' } }), 1);
    assert.ok((await hybridSearch({ tenantId: user.tenantId, userId: user.id, query: '桂花拿铁' })).length > 0);
    // 剩下那条单独确认，再改，再删。
    assert.equal((await post(token, `findings/${items[2].id}/confirm`)).status, 200);
    const edited = await api('PUT', `/api/business-profile/findings/${items[2].id}`, { token, body: { value: '每周五' } });
    assert.equal((edited.body as any).extras.find((e: any) => e.label === '烘豆时间').value, '每周五');
    const gone = await api('DELETE', `/api/business-profile/findings/${items[2].id}`, { token });
    assert.equal((gone.body as any).extras.length, 1);
    assert.equal((gone.body as any).pendingTotal, 0);
  });

  test('和现在的不一样：标出冲突；保留则原值不动，更新则换成新的；和现在一样的不再列出', async () => {
    const token = await login(uniquePhone(), '资料用户');
    await api('PUT', '/api/business-profile/items/price_range', { token, body: { value: '18 至 38 元' } });
    await api('PUT', '/api/business-profile/items/main_offer', { token, body: { value: '咖啡' } });
    model([...ITEMS, { key: 'main_offer', value: '咖啡', quote: '山野咖啡' }]);
    for (const [name, action, want] of [['a.txt', 'keep', '18 至 38 元'], ['b.txt', 'use', '20 至 42 元']] as const) {
      const id = (await upload(token, name, MENU)).body.file.id;
      await __libraryIdleForTest();
      const f = await fileOf(token, id);
      assert.ok(!f.items.some((i: any) => i.key === 'main_offer'));
      const price = f.items.find((i: any) => i.key === 'price_range');
      assert.equal(price.current.value, '18 至 38 元');
      assert.equal((await view(token)).pendings.find((p: any) => p.id === id).conflicts, 1);
      assert.equal((await post(token, `library/files/${id}/confirm`, { items: [{ id: price.id, action }] })).status, 200);
      assert.equal(itemOf(await view(token), 'price_range').value, want);
    }
  });

  test('改过的内容不合格时一条都不写', async () => {
    const { token, id } = await ready();
    const items = (await fileOf(token, id)).items;
    const r = await post(token, `library/files/${id}/confirm`, { items: [{ id: items[0].id, action: 'use' }, { id: items[1].id, action: 'use', value: ' ' }] });
    assert.equal((r.body as any).code, 'BIZ_PROFILE_EMPTY_VALUE');
    assert.equal(itemOf(await view(token), 'price_range'), undefined);
    assert.equal((await fileOf(token, id)).file.state, 'pending');
  });

  test('原话对不上、没有叫法的丢掉；同一项只留一条', async () => {
    const { token, id } = await ready([
      { key: 'price_range', value: '20 至 42 元', quote: '美式 20' }, { key: 'price_range', value: '20 至 50 元', quote: '美式 20' },
      { key: 'best_margin', value: '拿铁', quote: '拿铁毛利最高' }, { key: null, label: ' ', value: '20 元', quote: '美式 20' }, { key: 'nope', label: '入门饮品', value: '美式', quote: '美式 20' },
    ]);
    assert.deepEqual((await fileOf(token, id)).items.map((i: any) => [i.key, i.label, i.value]), [['price_range', '价格带', '20 至 42 元'], [null, '入门饮品', '美式']]);
  });

  test('暂不使用：不再提醒、别处读不到，之后还能再核对；已在用的不能停用', async () => {
    const { token, id } = await ready();
    assert.equal(((await post(token, `library/files/${id}/hold`)).body as any).file.state, 'unused');
    assert.equal((await view(token)).pendingTotal, 0);
    assert.equal(((await post(token, `library/files/${id}/confirm`, { items: [] })).body as any).file.state, 'done');
    assert.equal(((await post(token, `library/files/${id}/hold`)).body as any).code, 'BIZ_FILE_IN_USE');
  });
});

describe('删除和替换', () => {
  for (const facts of ['keep', 'remove'] as const) test(`删除文件：${facts === 'keep' ? '保留填入的内容，来源标已删除' : '一起删除它填入的，用户改过的留下'}`, async () => {
    const { token, id } = await ready();
    const items = (await fileOf(token, id)).items;
    await post(token, `library/files/${id}/confirm`, { items: [{ id: items[0].id, action: 'use' }, { id: items[1].id, action: 'use' }, { id: items[2].id, action: 'use', value: '每周五' }] });
    const r = await api('DELETE', `/api/business-profile/library/files/${id}?facts=${facts}`, { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const v = r.body as any;
    assert.equal(v.library.files.length, 0);
    if (facts === 'keep') {
      assert.deepEqual([itemOf(v, 'price_range').source.documentDeleted, itemOf(v, 'price_range').source.documentName], [true, '饮品价目表.txt']);
      assert.equal(v.extras.length, 2);
      assert.equal(v.extras.find((e: any) => e.label === '新品').source.documentDeleted, true);
    } else {
      assert.equal(itemOf(v, 'price_range'), undefined);
      assert.deepEqual(v.extras.map((e: any) => e.value), ['每周五']);
    }
    assert.equal((await api('GET', `/api/business-profile/library/files/${id}`, { token })).status, 404);
  });

  test('同名文件：上传时告诉前一份，替换后只剩新的，已填的内容先留着', async () => {
    const { token, id } = await ready();
    const first = (await fileOf(token, id)).items;
    await post(token, `library/files/${id}/confirm`, { items: [{ id: first[0].id, action: 'use' }] });
    const again = await upload(token, '饮品价目表.txt', `${MENU}\n改`);
    assert.equal(again.body.sameName.id, id);
    await __libraryIdleForTest();
    assert.equal((await post(token, `library/files/${again.body.file.id}/replace`, { old: id })).status, 200);
    const v = await view(token);
    assert.deepEqual(v.library.files.map((f: any) => f.id), [again.body.file.id]);
    assert.equal(itemOf(v, 'price_range').value, '20 至 42 元');
    const other = await upload(token, '别的.txt', MENU);
    await __libraryIdleForTest();
    assert.equal(((await post(token, `library/files/${other.body.file.id}/replace`, { old: again.body.file.id })).body as any).code, 'BIZ_FILE_NOT_SAME_NAME');
  });
});

describe('失败、重试、份数', () => {
  test('模型没做成：标失败能重试；正文已经读出来就不用再传；重试成功后照常核对', async () => {
    const token = await login(uniquePhone(), '资料用户');
    __setLibraryModelsForTest({ extract: async () => ({ data: null, live: true }) });
    const id = (await upload(token, 'a.txt', MENU)).body.file.id;
    await __libraryIdleForTest();
    const bad = (await fileOf(token, id)).file;
    assert.deepEqual([bad.state, bad.errorCode, bad.canOrganize], ['failed', 'AI_UNAVAILABLE', true]);
    assert.equal(((await post(token, `library/files/${id}/confirm`, { items: [] })).body as any).code, 'BIZ_FILE_NOT_READY');
    model(ITEMS);
    assert.equal((await post(token, `library/files/${id}/organize`)).status, 200);
    await __libraryIdleForTest();
    const ok = (await fileOf(token, id)).file;
    assert.deepEqual([ok.state, ok.error], ['pending', null]);
    assert.equal(((await post(token, `library/files/${id}/organize`)).body as any).code, 'BIZ_FILE_NOT_READY');
    assert.equal((await view(token)).library.quota.usedDocs, 1, '重试不多算一份');
  });

  test('图片：读出文字再整理；什么都没认出来标「没有文字」；录音没接服务不收，接了能转', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const extract = async () => ({ data: { category: 'company', items: ITEMS } as never, live: true });
    __setLibraryModelsForTest({ extract, image: async () => ({ text: MENU, live: true }) });
    const a = (await upload(token, '价目表.png', png, undefined, 'image/png')).body.file.id;
    await __libraryIdleForTest();
    assert.equal((await fileOf(token, a)).items.length, 3);
    __setLibraryModelsForTest({ extract, image: async () => ({ text: '没有识别到内容', live: true }) });
    const b = (await upload(token, '空.png', png, undefined, 'image/png')).body.file.id;
    await __libraryIdleForTest();
    assert.equal((await fileOf(token, b)).file.errorCode, 'NO_TEXT');
    assert.equal((await upload(token, '备忘.m4a', 'x', undefined, 'audio/mp4')).body.code, 'UNSUPPORTED_FILE_TYPE');
    assert.equal((await view(token)).library.accept.audio, false);
    __setTranscriberForTest(async () => MENU);
    assert.equal((await view(token)).library.accept.audio, true);
    const c = (await upload(token, '备忘.m4a', 'x', undefined, 'audio/mp4')).body.file.id;
    await __libraryIdleForTest();
    assert.equal((await fileOf(token, c)).file.state, 'pending');
    assert.equal((await upload(token, '流水.xls', 'x')).body.code, 'UNSUPPORTED_FILE_TYPE');
  });

  test('没读出文字的不占份数；查原文只查核对过的', async () => {
    const token = await login(uniquePhone(), '资料用户');
    const bad = await upload(token, '坏文件.pdf', '%PDF-1.4\n坏掉的文件', undefined, 'application/pdf');
    await __libraryIdleForTest();
    assert.equal((await fileOf(token, bad.body.file.id)).file.state, 'failed');
    assert.equal((await view(token)).library.quota.usedDocs, 0);

    const { token: owner, id, user } = await ready();
    assert.deepEqual(await libraryPassages(user, '桂花拿铁 价格'), []);
    await post(owner, `library/files/${id}/confirm`, { items: (await fileOf(owner, id)).items.map((i: any) => ({ id: i.id, action: 'use' })) });
    const [hit] = await libraryPassages(user, '桂花拿铁 价格');
    assert.equal(hit.file, '饮品价目表.txt');
    assert.match(hit.text, /桂花拿铁 32/);
    assert.deepEqual(await libraryPassages(await userOf(token), '桂花拿铁'), [], '查不到别人的');
  });

  test('份数用完：文件照样保存，标未整理；腾不出份数时不能整理', async () => {
    const { token, user } = await ready();
    await prisma.knowledgeItem.createMany({ data: Array.from({ length: 29 }, (_, i) => ({ tenantId: user.tenantId, userId: user.id, kind: 'document', text: 'x', sourceType: 'upload', fileName: `${i}.txt`, fileSize: 1 })) });
    const up = await upload(token, '新员工手册.txt', MENU);
    assert.equal(up.status, 200);
    assert.deepEqual([up.body.file.state, up.body.file.errorCode, up.body.file.canOrganize], ['new', 'QUOTA', true]);
    assert.equal((await view(token)).library.quota.usedDocs, 30);
    assert.equal(((await post(token, `library/files/${up.body.file.id}/organize`)).body as any).code, 'KNOWLEDGE_QUOTA');
    await prisma.knowledgeItem.deleteMany({ where: { userId: user.id, fileName: '0.txt' } });
    assert.equal((await post(token, `library/files/${up.body.file.id}/organize`)).status, 200);
    await __libraryIdleForTest();
    assert.equal((await fileOf(token, up.body.file.id)).file.state, 'pending');
  });

  test('进程断在半路：定时任务接着做，试过 3 次的标失败；做的过程中文件被删不会写回', async () => {
    const { token, id } = await ready();
    const old = new Date(Date.now() - 3600_000);
    await prisma.knowledgeItem.update({ where: { id }, data: { stage: 'staging', extractState: 'running', extractAt: old, extractAttempts: 1 } });
    await scanLibraryFiles();
    const f = await fileOf(token, id);
    assert.deepEqual([f.file.state, f.items.length], ['pending', 3], '重做不会留下两份条目');
    await prisma.knowledgeItem.update({ where: { id }, data: { stage: 'staging', extractState: 'running', extractAt: old, extractAttempts: 3 } });
    await scanLibraryFiles();
    assert.equal((await fileOf(token, id)).file.state, 'failed');
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    __setLibraryModelsForTest({ extract: async () => { await gate; return { data: { items: ITEMS } as never, live: true }; } });
    const late = (await upload(token, 'late.txt', MENU)).body.file.id;
    assert.equal((await api('DELETE', `/api/business-profile/library/files/${late}`, { token })).status, 200);
    open();
    await __libraryIdleForTest();
    assert.equal(await prisma.bizFinding.count({ where: { documentName: 'late.txt' } }), 0);
  });
});

describe('号码、对话里的文件、范围', () => {
  test('证件号、银行卡号：正文隐去、不成条目，先处理原文件才能核对', async () => {
    assert.ok(isIdCard('11010519491231002X') && !isIdCard('110105194912310021'));
    assert.ok(isBankCard('6222021234567890128') === isBankCard('6222021234567890128'));
    assert.equal(maskSensitive('订单 202612310001234567，电话 13800138000').found.length, 0);
    const { token, id } = await ready([...ITEMS, { key: null, group: 'intro', label: '证件', value: '11010519491231002X', quote: '证件' }], '营业资料.txt', `${MENU}\n证件 110105 19491231 002X\n卡号 4111 1111 1111 1111`);
    const f = await fileOf(token, id);
    assert.ok(!/19491231|4111/.test(f.text), f.text);
    assert.equal(f.file.sensitive, true);
    assert.equal(f.items.length, 3);
    assert.equal(((await post(token, `library/files/${id}/confirm`, { items: [] })).body as any).code, 'BIZ_FILE_SENSITIVE');
    const kept = (await post(token, `library/files/${id}/text-only`)).body as any;
    assert.deepEqual([kept.file.sensitive, kept.file.hasOriginal], [false, false]);
    assert.equal((await post(token, `library/files/${id}/confirm`, { items: [] })).status, 200);
  });

  test('对话里发的文件：带 origin 走核对，不带的照旧直接能用；粘贴文字同样要核对', async () => {
    const token = await login(uniquePhone(), '资料用户');
    model(ITEMS);
    const a = await upload(token, '聊天.txt', MENU, '/api/knowledge/upload?origin=chat');
    assert.equal(a.status, 200, JSON.stringify(a.body));
    await __libraryIdleForTest();
    const f = (await fileOf(token, a.body.id)).file;
    assert.deepEqual([f.state, f.origin], ['pending', 'chat']);
    const row = await prisma.knowledgeItem.findUniqueOrThrow({ where: { id: a.body.id } });
    assert.equal(row.status, 'ready', '带着它的那段对话能引用正文');
    const b = await upload(token, '老页面.txt', MENU, '/api/knowledge/upload');
    for (let i = 0; i < 50 && (await prisma.knowledgeItem.findUniqueOrThrow({ where: { id: b.body.id } })).status !== 'ready'; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal((await fileOf(token, b.body.id)).file.state, 'done');
    const c = await post(token, 'library/text', { text: MENU, title: '冬季菜单' });
    await __libraryIdleForTest();
    assert.deepEqual([(c.body as any).file.fileName, (await fileOf(token, (c.body as any).file.id)).file.state], ['冬季菜单.txt', 'pending']);
  });

  test('搜索和筛选：按内容、类目、状态；翻页不重不漏', async () => {
    const { token, id, user } = await ready();
    const at = Date.now() - 60_000;
    await prisma.knowledgeItem.createMany({ data: Array.from({ length: 60 }, (_, i) => ({ tenantId: user.tenantId, userId: user.id, kind: 'document', text: '合同正文', sourceType: 'upload', fileName: `合同${i}.txt`, createdAt: new Date(at) })) });
    const list = async (q: string) => (await api('GET', `/api/business-profile/library/files?${q}`, { token })).body as any;
    assert.deepEqual((await list(`q=${encodeURIComponent('瑰夏')}`)).files.map((f: any) => f.id), [id]);
    assert.deepEqual((await list('category=company')).files.map((f: any) => f.id), [id]);
    assert.deepEqual((await list('state=pending')).files.map((f: any) => f.id), [id]);
    const p1 = await list('state=done');
    const p2 = await list(`state=done&after=${encodeURIComponent(p1.next)}`);
    assert.equal(new Set([...p1.files, ...p2.files].map((f: any) => f.id)).size, 60);
    assert.equal(p2.next, null);
  });

  test('只碰本人的文件和条目', async () => {
    const { token, id } = await ready();
    const items = (await fileOf(token, id)).items;
    const other = await login(uniquePhone(), '别人');
    for (const r of [
      await api('GET', `/api/business-profile/library/files/${id}`, { token: other }), await post(other, `library/files/${id}/confirm`, { items: [] }),
      await api('DELETE', `/api/business-profile/library/files/${id}?facts=remove`, { token: other }), await post(other, `findings/${items[0].id}/confirm`),
    ]) assert.equal(r.status, 404);
    assert.equal((await fileOf(token, id)).file.state, 'pending');
  });

  test('概览：了解只用已确认的；分组随经营形态变', async () => {
    const { token, user } = await ready();
    assert.equal((await view(token)).summary.text?.includes('价格') ?? false, false);
    await api('PUT', '/api/business-profile/items/business_forms', { token, body: { value: ['local_store'] } });
    const v = (await api('PUT', '/api/business-profile/items/main_offer', { token, body: { value: '手冲咖啡' } })).body as any;
    assert.ok(v.summary.text.includes('手冲咖啡'));
    assert.ok(v.summary.basis.some((b: any) => b.key === 'main_offer'));
    assert.equal(v.layout.find((g: any) => g.key === 'shop').title, '门店信息');
    const keys = v.layout.flatMap((g: any) => g.fields.map((f: any) => f.key));
    assert.equal(new Set(keys).size, keys.length);
    assert.equal(keys.length, 32);
    assert.ok(v.gaps.some((g: any) => g.key === 'best_margin'));
    assert.deepEqual(await profileExtras(user), []);
  });

  test('套餐到期：买过运营方案的仍能改资料；没买过的照旧拦', async () => {
    for (const [bought, status] of [[true, 200], [false, 403]] as const) {
      const token = await login(uniquePhone(), '资料用户');
      const user = await userOf(token);
      await prisma.user.update({ where: { id: token }, data: { planExpiresAt: new Date(Date.now() - 86_400_000) } });
      if (bought) await prisma.opsPlanGrant.create({ data: { source: 'studio', orderNo: `t-${token}`, identityUid: token, userId: user.id, tenantId: user.tenantId, status: 'active', endAt: new Date(Date.now() - 1000) } as never });
      assert.equal((await api('PUT', '/api/business-profile/items/goal', { token, body: { value: 'x' } })).status, status);
    }
  });

  test('locate：跨行、特殊字符', () => {
    assert.deepEqual(locate('a (b)\n c', '(b) c'), [2, 8]);
    assert.equal(locate('abc', 'x'), null);
  });
});
