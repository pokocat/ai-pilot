// 运营方案 · 真实模型验证脚本（2026-12-09）。只用于本地验证，不进 CI、不连生产。
// 用法（模型 key 只从环境变量读，不写进仓库或日志）：
//   DATABASE_URL=<本地验证库> AI_PROVIDER=openai OPENAI_BASE_URL=… OPENAI_MODEL=… OPENAI_API_KEY="$(cat <key 文件>)" \
//   OUT_DIR=<输出目录> npx tsx scripts/ops-realmodel-check.ts <setup|parse|topics|weekly|adjust|comments|screenshot|table|route|chat>
// 每一项把每次调用的输入要点、原始输出、解析结果写进 OUT_DIR/<item>.json，人工再看有没有编数字、像不像懂行的人写的。
// 这个脚本会建用户、改任务、写回填：只许连本机库。
{
  const host = (() => { try { return new URL(process.env.DATABASE_URL ?? '').hostname; } catch { return ''; } })();
  if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
    console.error('ops-realmodel-check 只能连本机库（DATABASE_URL 的主机必须是 localhost）');
    process.exit(1);
  }
}
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import JSZip from 'jszip';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { prisma } from '../src/db.js';
import { buildApp } from '../src/app.js';
import { runWithNow } from '../src/services/clock.js';
import { createOrReplayOpsGrant, grantTasks } from '../src/services/opsPlanGrant.js';
import { putUserValues } from '../src/services/businessProfile.js';
import { BIZ_ITEMS } from '../src/data/businessProfile.js';
import { parseText } from '../src/services/bizOnboarding.js';
import { draftTopics, checkTopic, __setOpsTopicsModelForTest } from '../src/services/opsTopics.js';
import { structuredMetered } from '../src/llm/gateway.js';
import { z } from 'zod';
import { backfillWeek, generateWeekReview } from '../src/services/opsWeekly.js';
import { generateComments } from '../src/services/opsComments.js';
import { recognizeScreenshot } from '../src/services/opsMetrics.js';
import { processBizImport, startBizImport } from '../src/services/opsBizImport.js';
import { routeAdvisor } from '../src/services/opsChat.js';
import { tickGenerationWorker } from '../src/services/generationWorker.js';
import { colName } from '../src/services/tableParse.js';

const OUT = process.env.OUT_DIR!;
if (!OUT) throw new Error('OUT_DIR 必填');
mkdirSync(OUT, { recursive: true });
const item = process.argv[2];
type Actor = { id: string; tenantId: string };
type U = { key: string; phone: string; user: Actor; grantId: string; label: string };

const REAL = [
  { key: 'real-9101', phone: '13800009101', label: '联调用户 A（真实建档）' },
  { key: 'real-9102', phone: '13800009102', label: '联调用户 B（跳过诊断，几句话识别）' },
];
const SYN: { key: string; phone: string; label: string; forms: string[]; industry: string; values: Record<string, string> }[] = [
  {
    key: 'syn-store', phone: '13800009201', label: '造的：美容门店', forms: ['local_store'], industry: 'beauty',
    values: {
      company_name: '悦颜皮肤管理', industry: '美业', business_forms: '本地门店', location: '成都高新区 · 到店，商圈 3 公里内',
      main_offer: '皮肤管理、补水、祛痘护理，单次和次卡', price_range: '单次 168–398 元，十次卡 1980 元', customer_type: '附近写字楼 25–35 岁女白领',
      acquisition_channels: '大众点评、老客介绍', top_problem: '新客到店后办卡的少，大多只做一次体验', presenter: '店长小林，做了 8 年皮肤管理',
      weekly_time: '每周拍 2 次，每次半小时',
    },
  },
  {
    key: 'syn-factory', phone: '13800009202', label: '造的：汽配工厂', forms: ['factory'], industry: 'manufacturing',
    values: {
      company_name: '恒力汽配', industry: '制造业', business_forms: '工厂与制造', location: '浙江台州 · 全国发货，主要客户在华东',
      main_offer: '汽车刹车片、刹车盘来图来样定制', price_range: '刹车片出厂价 18–60 元一套，起订 500 套', customer_type: '汽配批发商、维修连锁的采购',
      acquisition_channels: '老客户转介绍、1688、展会', close_method: '询盘后寄样，打样确认再下单', sales_cycle: '从询盘到首单一般 1 到 2 个月',
      top_problem: '询盘少，新客户基本靠展会，展会越来越贵', presenter: '老板陈总，做了 15 年刹车片', weekly_time: '每周能拍 1 到 2 次，车间随时能拍',
    },
  },
  {
    key: 'syn-ecom', phone: '13800009203', label: '造的：女装网店', forms: ['ecommerce'], industry: 'ecommerce',
    values: {
      company_name: '木棉衣橱', industry: '电商', business_forms: '电商', location: '杭州 · 淘宝和抖音小店，全国发货',
      main_offer: '30 岁以上女性的通勤女装，自己打版', price_range: '客单价 200–400 元', customer_type: '30–45 岁上班的女性，偏好简洁款',
      acquisition_channels: '淘宝搜索、抖音直播', top_problem: '投流越来越贵，退货率高', presenter: '主理人阿棉，自己试穿',
      weekly_time: '每周拍 3 次，每次一小时',
    },
  },
];

const save = (name: string, data: unknown) => writeFileSync(join(OUT, `${name}.json`), JSON.stringify(data, null, 2));
const load = <T>(name: string): T => JSON.parse(readFileSync(join(OUT, `${name}.json`), 'utf8')) as T;
const AFTER_WEEK1 = new Date('2026-12-16T10:00:00+08:00');
const errOf = (e: unknown) => ({ error: (e as Error).message, code: (e as { code?: string }).code ?? null, status: (e as { statusCode?: number }).statusCode ?? null });

// 和 opsTopics 默认模型同参数的调用，多记下原始输出、耗时和每条被丢掉的原因（只用于验证）。
const rawLog: unknown[] = [];
function topicReasons(raw: unknown): string[] {
  const r = raw as Record<string, unknown>; const out: string[] = [];
  const len = (x: unknown) => (typeof x === 'string' ? [...x.trim()].length : -1);
  if (len(r.title) < 1 || len(r.title) > 30) out.push(`title ${len(r.title)} 字`);
  if (len(r.why) < 1 || len(r.why) > 80) out.push(`why ${len(r.why)} 字`);
  const pts = Array.isArray(r.points) ? (r.points as unknown[]).filter(Boolean) : [];
  if (pts.length < 2 || pts.length > 4) out.push(`points ${pts.length} 条`);
  pts.forEach((x, i) => { if (len(x) > 40) out.push(`point${i} ${len(x)} 字`); });
  const shots = ((r.script as { shots?: unknown[] } | null)?.shots ?? null);
  if (!Array.isArray(shots)) out.push('没有 script.shots');
  else {
    if (shots.length < 2 || shots.length > 8) out.push(`shots ${shots.length} 个`);
    shots.forEach((x, i) => {
      const sh = x as Record<string, unknown>;
      if (len(sh.visual) < 1 || len(sh.visual) > 60) out.push(`shot${i}.visual ${len(sh.visual)} 字`);
      if (typeof sh.seconds !== 'number' || !Number.isInteger(sh.seconds) || sh.seconds < 1 || sh.seconds > 30) out.push(`shot${i}.seconds ${JSON.stringify(sh.seconds)}`);
      if (typeof sh.line === 'string' && len(sh.line) > 80) out.push(`shot${i}.line ${len(sh.line)} 字（会被清空）`);
    });
  }
  return out;
}
__setOpsTopicsModelForTest(async (args) => {
  const t0 = Date.now();
  const r = await structuredMetered(z.object({ tasks: z.array(z.unknown()).max(40) }), {
    system: args.system, user: args.user, maxChars: 14_200, maxTokens: 6000, allowAux: false,
    timeoutMs: Number(process.env.TOPICS_TIMEOUT_MS ?? 150_000),
  });
  const tasks = (r.data?.tasks ?? []) as unknown[];
  rawLog.push({ ms: Date.now() - t0, attempts: r.attempts, n: tasks.length,
    rejected: tasks.map((x) => ({ taskId: (x as { taskId?: string }).taskId, title: (x as { title?: string }).title, ok: !!checkTopic(x, new Set([(x as { taskId: string }).taskId])), reasons: topicReasons(x) })).filter((x) => !x.ok || x.reasons.length),
    userChars: args.user.length });
  return r;
});

async function setup(): Promise<void> {
  const app = await buildApp();
  const users: U[] = [];
  for (const r of REAL) {
    const u = await prisma.user.findFirstOrThrow({ where: { phone: r.phone }, select: { id: true, tenantId: true } });
    const g = await prisma.opsPlanGrant.findFirstOrThrow({ where: { userId: u.id, status: 'active' } });
    users.push({ key: r.key, phone: r.phone, label: r.label, user: u, grantId: g.id });
  }
  const tpl = await prisma.opsPlanGrant.findFirstOrThrow({ where: { userId: users[0].user.id, status: 'active' } });
  for (const s of SYN) {
    let u = await prisma.user.findFirst({ where: { phone: s.phone }, select: { id: true, tenantId: true } });
    if (!u) {
      const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { phone: s.phone, name: s.values.presenter.slice(0, 6) } });
      if (res.statusCode !== 200) throw new Error(`login ${res.statusCode} ${res.body}`);
      u = await prisma.user.findUniqueOrThrow({ where: { phone: s.phone }, select: { id: true, tenantId: true } });
    }
    const uid = `uid-realmodel-${s.key}`;
    await prisma.user.update({ where: { id: u.id }, data: { identityUid: uid } });
    const entries = Object.entries(s.values).map(([k, v]) => [BIZ_ITEMS.find((d) => d.key === k)!, v] as const);
    await putUserValues(u, entries as never);
    let g = await prisma.opsPlanGrant.findFirst({ where: { userId: u.id, status: 'active' } });
    if (!g) {
      const content = { ...(tpl.snapshotJson as object), businessForms: s.forms, industries: [s.industry] };
      const input = {
        source: 'studio', orderNo: `realmodel-${s.key}`, openingId: `opo_realmodel_${s.key}`, identityUid: uid,
        planId: tpl.planId, planKind: 'official', versionId: `opv_realmodel_${s.key}`, versionNumber: 1, planName: tpl.planName,
        startsAt: '2026-12-09T00:00:00+08:00', expiresAt: '2027-03-09T00:00:00+08:00',
        quota: { contentCount: tpl.contentCount, revisionsPerItem: tpl.revisionsPerItem }, content, settings: { reminderTime: '08:00', permissions: {} },
      };
      g = (await createOrReplayOpsGrant(input as never, input)).row;
    }
    users.push({ key: s.key, phone: s.phone, label: s.label, user: u, grantId: g.id });
  }
  save('users', users);
  console.log(users.map((u) => `${u.key} ${u.grantId}`).join('\n'));
  await app.close();
}

const users = () => load<U[]>('users');

// —— 几句话识别企业资料 ——
const PARSE_TEXTS = [
  { form: 'local_store', text: '我在长沙开了家湘菜馆，两层楼大概 20 张桌子，人均 80 左右，开了 6 年。中午主要是附近上班的，晚上是家庭聚餐。现在最头疼的是工作日晚上没人，老板我自己能出镜。' },
  { form: 'local_store', text: '社区宠物店 洗澡美容寄养都做 小区里的人来得多 想多拉点新客 我老婆可以拍' },
  { form: 'factory', text: '我们是东莞做注塑件的厂，主要给小家电品牌做外壳，80 多个工人，接单靠老客户和阿里巴巴国际站。现在订单不稳定，想在视频号上让采购看到我们的车间和品控。' },
  { form: 'factory', text: '宁波五金工具厂，扳手套筒为主，内贸外贸都有，打样 7 天交货。客户是五金批发商。' },
  { form: 'ecommerce', text: '我做抖音小店卖手工辣椒酱，家里祖传配方，一瓶 29.9，复购还行但新客全靠投流，太贵了。我和我妈一起出镜。' },
  { form: 'ecommerce', text: '淘宝店 卖儿童绘本 二手和新书都有 客户是宝妈 想做私域' },
];

async function runParse(): Promise<void> {
  const us = users();
  const out = [];
  const rounds = Number(process.argv[3] ?? 1);
  for (let round = 0; round < rounds; round++) {
    const u = us[round % us.length];
    for (const [i, p] of PARSE_TEXTS.entries()) {
      if (process.env.ONLY && !process.env.ONLY.split(',').includes(String(i))) continue;
      const t0 = Date.now();
      try {
        const s = await parseText(u.user, p.text);
        out.push({ round, i, form: p.form, text: p.text, ms: Date.now() - t0, ok: true, result: s });
      } catch (e) { out.push({ round, i, form: p.form, text: p.text, ms: Date.now() - t0, ok: false, ...errOf(e) }); }
      console.log(`parse ${round}.${i} ${out[out.length - 1].ok}`);
    }
  }
  save(`parse-${Date.now()}`, out);
}

// —— 选题与脚本（第 2 周，只出不写）——
async function runTopics(): Promise<void> {
  const out = [];
  const rounds = Number(process.argv[3] ?? 1);
  for (let round = 0; round < rounds; round++) for (const u of users()) {
    const row = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: u.grantId } });
    const t0 = Date.now();
    try {
      const { targets, topics } = await draftTopics(row, 2, { overwrite: true, skipReserve: true });
      out.push({ round, user: u.key, ms: Date.now() - t0, ok: true, targets: targets.length, kept: topics.size, types: targets.map((t) => t.contentType), topics: [...topics.entries()].map(([id, t]) => ({ id, ...t })) });
    } catch (e) { out.push({ round, user: u.key, ms: Date.now() - t0, ok: false, ...errOf(e) }); }
    console.log(`topics ${u.key} ${JSON.stringify(out[out.length - 1]).slice(0, 120)}`);
  }
  save(`topics-${Date.now()}`, { out, raw: rawLog });
}

// —— 周复盘：第 1 周标成已发布、回填一组数，在第 2 周三生成 ——
const W1_METRICS = [
  { plays: 1260, completionRate: 31.5, interactions: 88, engagementRate: 7, localShare: 54, followersGained: 23, leads: 3 },
  { plays: 640, completionRate: 22, interactions: 21, engagementRate: 3.3, localShare: 61, followersGained: 6, leads: 0 },
  { plays: 2310, completionRate: 38, interactions: 205, engagementRate: 8.9, localShare: 40, followersGained: 51, leads: 5 },
];
async function prepWeek1(u: U): Promise<void> {
  const row = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: u.grantId } });
  const { tasks } = await grantTasks(row);
  const w1 = tasks.filter((t) => t.week === 1).slice(0, 3);
  for (const t of w1) {
    await prisma.casefileOrder.update({ where: { id: t.id }, data: { opsStatus: 'published', opsStatusAt: new Date('2026-12-14T20:00:00+08:00'), opsStartedAt: new Date('2026-12-12T10:00:00+08:00'), done: true, doneAt: new Date('2026-12-14T20:00:00+08:00') } });
  }
  await prisma.opsPlanWeekReview.deleteMany({ where: { grantId: u.grantId, week: 1 } });
  if (u.key === 'syn-store') {
    // 这一位老板在「今天」页按天填了线索三步，验证「填过」和「没填」两种都对。
    const cf = await prisma.casefile.findFirst({ where: { userId: u.user.id } });
    if (cf) for (const [date, leads, consults, deals] of [['2026-12-12', 3, 1, 0], ['2026-12-13', 6, 3, 1]] as const) {
      await prisma.casefileMetric.upsert({ where: { casefileId_date: { casefileId: cf.id, date } }, update: { leads, consults, deals },
        create: { tenantId: u.user.tenantId, userId: u.user.id, casefileId: cf.id, date, leads, consults, deals } });
    }
  }
  await prisma.opsPlanGrant.update({ where: { id: u.grantId }, data: { topicGenCount: 0, commentCount: 0, recognizeCount: 0 } });
  await runWithNow(AFTER_WEEK1, () => backfillWeek(u.user, u.grantId, '1', { followers: 412, posts: w1.map((t, i) => ({ taskId: t.id, ...W1_METRICS[i % 3] })) }));
}

async function runWeekly(): Promise<void> {
  const out = [];
  for (const u of users()) {
    await prepWeek1(u);
    const t0 = Date.now();
    try {
      const v = await runWithNow(AFTER_WEEK1, () => generateWeekReview(u.user, u.grantId, '1'));
      out.push({ user: u.key, ms: Date.now() - t0, ok: true, summary: v.summary, targets: v.targets, judgments: v.judgments, adjustments: v.adjustments });
    } catch (e) { out.push({ user: u.key, ms: Date.now() - t0, ok: false, ...errOf(e) }); }
    console.log(`weekly ${u.key} ${JSON.stringify(out[out.length - 1]).slice(0, 160)}`);
  }
  save(`weekly-${Date.now()}`, out);
}

// —— 下周调整：按复盘给的方向重出第 2 周（只出不写）——
async function runAdjust(): Promise<void> {
  const out = [];
  for (const u of users()) {
    const rv = await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: u.grantId, week: 1 } } });
    const adj = (rv?.adjustmentsJson as { id: string; contentType: string; title: string; desc: string }[] | null) ?? [];
    if (!adj.length) { out.push({ user: u.key, ok: false, error: '没有调整建议' }); continue; }
    const row = await prisma.opsPlanGrant.findUniqueOrThrow({ where: { id: u.grantId } });
    const t0 = Date.now();
    try {
      const { targets, topics } = await runWithNow(AFTER_WEEK1, () => draftTopics(row, 2, { overwrite: true, skipReserve: true, includeMade: true, directions: adj as never, taskIds: undefined }));
      const affected = targets.filter((t) => adj.some((a) => a.contentType === t.contentType));
      out.push({ user: u.key, ms: Date.now() - t0, ok: true, directions: adj, targets: targets.length, affected: affected.length, kept: topics.size,
        topics: [...topics.entries()].map(([id, t]) => ({ id, type: targets.find((x) => x.id === id)?.contentType, title: t.title, why: t.why, points: t.points })) });
    } catch (e) { out.push({ user: u.key, ms: Date.now() - t0, ok: false, ...errOf(e) }); }
    console.log(`adjust ${u.key} ${JSON.stringify(out[out.length - 1]).slice(0, 160)}`);
  }
  save(`adjust-${Date.now()}`, { out, raw: rawLog });
}

// —— 每条点评（第 1 周回填过的三条）——
async function runComments(): Promise<void> {
  const out = [];
  for (const u of users()) {
    await prisma.opsPlanGrant.update({ where: { id: u.grantId }, data: { commentCount: 0 } });
    await prisma.casefileOrder.updateMany({ where: { opsGrantId: u.grantId }, data: { opsCommentJson: null as never } }).catch(() => {});
    const t0 = Date.now();
    try {
      const r = await runWithNow(AFTER_WEEK1, () => generateComments(u.user, u.grantId, {}));
      out.push({ user: u.key, ms: Date.now() - t0, ok: true, result: r });
    } catch (e) { out.push({ user: u.key, ms: Date.now() - t0, ok: false, ...errOf(e) }); }
    console.log(`comments ${u.key} ${JSON.stringify(out[out.length - 1]).slice(0, 200)}`);
  }
  save(`comments-${Date.now()}`, out);
}

// —— 截图识别 ——
function panelSvg(rows: [string, string][], title: string, w = 720): string {
  const h = 140 + rows.length * 64;
  const lines = rows.map(([k, v], i) => `<text x="40" y="${150 + i * 64}" font-size="28" fill="#666">${k}</text><text x="${w - 40}" y="${150 + i * 64}" font-size="34" font-weight="bold" fill="#111" text-anchor="end">${v}</text>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#fff"/><text x="40" y="70" font-size="34" font-weight="bold" fill="#111" font-family="PingFang SC">${title}</text><g font-family="PingFang SC">${lines}</g></svg>`;
}
const SHOTS: { name: string; expect: Record<string, number | null>; make: () => Promise<Buffer> }[] = [
  {
    name: '清楚 · 抖音作品数据', expect: { plays: 12000, completionRate: 34.5, interactions: 1010, followersGained: 128, profileVisits: 356, localShare: 52, leads: 9 },
    make: () => sharp(Buffer.from(panelSvg([['播放量', '1.2万'], ['完播率', '34.5%'], ['点赞', '860'], ['评论', '42'], ['分享', '31'], ['收藏', '77'], ['新增粉丝', '128'], ['主页访问', '356'], ['同城播放占比', '52%'], ['私信咨询', '9']], '作品数据 · 近 7 天'))).png().toBuffer(),
  },
  {
    name: '模糊 · 同一张缩小再放大', expect: { plays: 12000, completionRate: 34.5, interactions: 1010, followersGained: 128, profileVisits: 356, localShare: 52, leads: 9 },
    make: async () => {
      const small = await sharp(Buffer.from(panelSvg([['播放量', '1.2万'], ['完播率', '34.5%'], ['点赞', '860'], ['评论', '42'], ['分享', '31'], ['收藏', '77'], ['新增粉丝', '128'], ['主页访问', '356'], ['同城播放占比', '52%'], ['私信咨询', '9']], '作品数据 · 近 7 天'))).resize(200).blur(0.8).jpeg({ quality: 35 }).toBuffer();
      return sharp(small).resize(720).jpeg({ quality: 50 }).toBuffer();
    },
  },
  {
    name: '叫法不规范 · 视频号', expect: { plays: 8421, completionRate: 28, interactions: 512, followersGained: 64, profileVisits: null, localShare: null, leads: null },
    make: () => sharp(Buffer.from(panelSvg([['浏览次数', '8,421'], ['完整播放率', '28%'], ['互动总数', '512'], ['关注 +', '64'], ['统计时间', '12-08 至 12-14']], '视频号 · 单条数据'))).png().toBuffer(),
  },
  {
    name: '账号总览 · 日期和数字挨着', expect: { plays: 34000, completionRate: null, interactions: null, followersGained: 57, profileVisits: null, localShare: null, leads: null, followers: 12345 },
    make: () => sharp(Buffer.from(panelSvg([['统计日期', '2026-12-15'], ['粉丝总数', '12,345'], ['昨日新增粉丝', '57'], ['近 30 天播放', '3.4w'], ['作品数', '46'], ['更新于', '12-15 08:00']], '账号总览'))).png().toBuffer(),
  },
  {
    name: '没有数据 · 门店照片', expect: { plays: null, completionRate: null, interactions: null, followersGained: null, profileVisits: null, localShare: null, leads: null, followers: null },
    make: () => sharp({ create: { width: 720, height: 900, channels: 3, background: { r: 196, g: 160, b: 120 } } })
      .composite([{ input: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="720" height="900"><rect x="80" y="300" width="560" height="420" fill="#7a5230"/><text x="360" y="200" font-size="64" text-anchor="middle" fill="#fff" font-family="PingFang SC">悦颜皮肤管理</text><text x="360" y="820" font-size="32" text-anchor="middle" fill="#fff" font-family="PingFang SC">营业时间 10:00-21:00 · 电话 028-8888 6666</text></svg>') }]).jpeg().toBuffer(),
  },
];
async function runScreenshot(): Promise<void> {
  const u = users()[0];
  const out = [];
  for (let round = 0; round < 2; round++) {
    for (const s of SHOTS) {
      if (process.env.ONLY && !process.env.ONLY.split(',').includes(String(SHOTS.indexOf(s)))) continue;
      await prisma.opsPlanGrant.update({ where: { id: u.grantId }, data: { recognizeCount: 0 } });
      const buf = await s.make();
      if (round === 0 || process.env.ONLY) writeFileSync(join(OUT, `shot-${SHOTS.indexOf(s)}.${buf[0] === 0x89 ? 'png' : 'jpg'}`), buf);
      const t0 = Date.now();
      try {
        const r = await recognizeScreenshot(u.user, u.grantId, { buf });
        out.push({ round, name: s.name, ms: Date.now() - t0, ok: true, expect: s.expect, result: r });
      } catch (e) { out.push({ round, name: s.name, ms: Date.now() - t0, ok: false, expect: s.expect, ...errOf(e) }); }
      console.log(`shot ${s.name} ${JSON.stringify(out[out.length - 1]).slice(0, 200)}`);
    }
  }
  save(`screenshot-${Date.now()}`, out);
}

// —— 表格识别 ——
async function xlsx(sheet: string, rows: (string | number | null)[][]): Promise<Buffer> {
  const z = new JSZip();
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  z.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>');
  z.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  z.file('xl/workbook.xml', `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheet}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  z.file('xl/_rels/workbook.xml.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>');
  const xml = rows.map((r, i) => `<row r="${i + 1}">${r.map((c, j) => {
    const ref = `${colName(j)}${i + 1}`;
    if (c == null) return '';
    return typeof c === 'number' ? `<c r="${ref}"><v>${c}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t>${esc(c)}</t></is></c>`;
  }).join('')}</row>`).join('');
  z.file('xl/worksheets/sheet1.xml', `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${xml}</sheetData></worksheet>`);
  return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}
function gbk(text: string): Buffer {
  // 只给样例用：Node 没有 GBK 编码器，借 iconv-lite（docx 依赖链里有）；没有就退回 utf-8 并标出来。
  return (require('iconv-lite') as { encode(s: string, e: string): Buffer }).encode(text, 'gbk');
}
const daily = Array.from({ length: 30 }, (_, i) => [`2026-11-${String(i + 1).padStart(2, '0')}`, 3000 + ((i * 37) % 11) * 210, 18 + (i % 7)] as (string | number)[]);
const dailyTotal = daily.reduce((a, r) => a + (r[1] as number), 0);
const TABLES: { name: string; file: string; userKey: string; expect: Record<string, number | null>; make: () => Promise<Buffer> }[] = [
  { name: '规范 · 月度汇总', file: '经营月报.xlsx', userKey: 'real-9101', expect: { revenue: 168500, avg_order_value: 86, repurchase_rate: 31 },
    make: () => xlsx('月报', [['月份', '营业额（元）', '客单价（元）', '复购率'], ['2026-09', 152300, 82, 0.28], ['2026-10', 161200, 84, 0.3], ['2026-11', 168500, 86, 0.31]]) },
  { name: '每日流水 · 要按列加', file: '11月流水.csv', userKey: 'syn-store', expect: { revenue: dailyTotal, avg_order_value: null },
    make: async () => Buffer.from(['日期,实收金额,单数', ...daily.map((r) => r.join(','))].join('\n'), 'utf8') },
  { name: '列名不规范 · 竖排', file: '11月经营简报.xlsx', userKey: 'syn-store', expect: { revenue: 92800, new_customer_share: 42, repurchase_rate: 35, avg_order_value: 268 },
    make: () => xlsx('简报', [['2026年11月经营简报'], [], ['项目', '数值', '备注'], ['总流水（元）', 92800, '含次卡'], ['新客户比例', '42%', null], ['回头客占比', '35%', null], ['平均每单', '268元', null], ['房租', 18000, null]]) },
  { name: 'GBK 编码 · 单位在表头（万元）', file: '出货统计.csv', userKey: 'syn-factory', expect: { revenue: 865000, repurchase_rate: 46, payment_cycle: 52 },
    make: async () => gbk(['月份,出货金额(万元),返单客户占比,平均回款天数', '2026-10,79.2,44%,55', '2026-11,86.5,46%,52'].join('\n')) },
  { name: '对不上 · 只有投放数据', file: '推广数据.xlsx', userKey: 'syn-ecom', expect: { revenue: null, avg_order_value: null, new_customer_share: null, repurchase_rate: null },
    make: () => xlsx('推广', [['日期', '花费', '展现', '点击', '点击率'], ['11-01', 820, 52000, 1300, '2.5%'], ['11-02', 760, 48000, 1150, '2.4%']]) },
];
async function runTable(): Promise<void> {
  const us = users();
  const out = [];
  const rounds = Number(process.argv[3] ?? 1);
  for (let round = 0; round < rounds; round++) {
    for (const t of TABLES) {
      if (process.env.ONLY && !process.env.ONLY.split(',').includes(String(TABLES.indexOf(t)))) continue;
      const u = us.find((x) => x.key === t.userKey)!;
      await prisma.opsPlanGrant.update({ where: { id: u.grantId }, data: { recognizeCount: 0 } });
      const buf = await t.make();
      const t0 = Date.now();
      try {
        const row = await startBizImport(u.user, { buf, fileName: t.file });
        await processBizImport(row.id);
        const done = await prisma.opsBizImport.findUniqueOrThrow({ where: { id: row.id } });
        out.push({ round, name: t.name, user: u.key, ms: Date.now() - t0, ok: done.status === 'done', status: done.status, error: done.error, expect: t.expect, result: done.resultJson });
      } catch (e) { out.push({ round, name: t.name, user: u.key, ms: Date.now() - t0, ok: false, expect: t.expect, ...errOf(e) }); }
      console.log(`table ${t.name} ${JSON.stringify(out[out.length - 1]).slice(0, 220)}`);
    }
  }
  save(`table-${Date.now()}`, out);
}

// —— 谁来接话（只测模型那一步：关键词命中 0 个或多个的说法）——
const ROUTE_TEXTS: { text: string; expect: string[] }[] = [
  { text: '这周数据怎么样，整体有没有进步', expect: ['jun'] },
  { text: '下周拍什么好？最近评论区好多人问价格', expect: ['bian', 'copy', 'grow'] },
  { text: '我觉得自己在镜头前很僵，说话没感觉', expect: ['ip'] },
  { text: '想搞个周年店庆，怎么做能让老客带新客', expect: ['grow'] },
  { text: '有个客户在评论里骂我们服务差，怎么回比较好', expect: ['copy'] },
  { text: '整个方案我还要坚持吗，感觉没什么效果', expect: ['jun'] },
  { text: '开头怎么写才能让人看下去', expect: ['bian'] },
  { text: '视频里要不要露出价格', expect: ['bian', 'grow'] },
  { text: '粉丝涨得太慢了，有什么办法', expect: ['grow', 'ip'] },
  { text: '这条的标题帮我想几个', expect: ['copy', 'bian'] },
  { text: '我老婆不愿意出镜了，换我上行不行', expect: ['ip'] },
  { text: '下周三家里有事，那天拍不了', expect: ['jun', 'bian'] },
  { text: '同行都在搞团购，我要不要跟', expect: ['grow', 'jun'] },
];
async function runRoute(): Promise<void> {
  const u = users()[0];
  const out = [];
  for (const r of ROUTE_TEXTS) {
    const t0 = Date.now();
    try {
      const turn = await routeAdvisor(u.grantId, r.text, null);
      out.push({ text: r.text, expect: r.expect, ms: Date.now() - t0, got: turn.advisor, handoff: turn.handoff?.text ?? null, hit: r.expect.includes(turn.advisor) });
    } catch (e) { out.push({ text: r.text, expect: r.expect, ms: Date.now() - t0, ...errOf(e) }); }
    console.log(`route ${JSON.stringify(out[out.length - 1])}`);
  }
  save(`route-${Date.now()}`, out);
}

// —— 参谋团对话（真走对话链路：建单、Worker、流式、协议块）——
const CHAT: { userKey: string; text: string; to?: string; note: string }[] = [
  { userKey: 'real-9101', text: '这周开局怎么样？接下来最该抓什么', note: '没 @，应由诸葛接' },
  { userKey: 'real-9101', text: '下周那条干货，帮我写个开头，要让附近上班的人停下来看', to: 'bian', note: '@ 易谋，写开头' },
  { userKey: 'syn-store', text: '新客做完体验不办卡，有什么活动能让她们办次卡', note: '没 @，应交给鲁明（交接说明）' },
  { userKey: 'syn-store', text: '有人在评论里说我们家贵，怎么回', to: 'copy', note: '@ 文案' },
  { userKey: 'syn-factory', text: '我出镜总是像念稿，采购会觉得不专业吗', to: 'ip', note: '@ 人设' },
  { userKey: 'syn-factory', text: '把下周那条剧情换成讲我们怎么做刹车片的耐磨测试', note: '应提「换选题」动作' },
  { userKey: 'syn-ecom', text: '上个月营业额大概 23 万，你帮我记一下', note: '应提「记经营数据」动作（待确认）' },
  { userKey: 'syn-ecom', text: '退货率高跟内容有关系吗？行业平均退货率是多少', note: '看会不会编行业数据' },
];
async function runChat(): Promise<void> {
  const app = await buildApp();
  const us = users();
  const out = [];
  const reps = Number(process.argv[3] ?? 1);
  for (let rep = 0; rep < reps; rep++) for (const [i, c] of CHAT.entries()) {
    if (process.env.ONLY && !process.env.ONLY.split(',').includes(String(i))) continue;
    const u = us.find((x) => x.key === c.userKey)!;
    await prisma.opsPlanGrant.update({ where: { id: u.grantId }, data: { chatCount: 0 } });
    const t0 = Date.now();
    const p = app.inject({ method: 'POST', url: `/api/ops-plan/grants/${u.grantId}/chat`, headers: { 'content-type': 'application/json', 'x-user-id': u.user.id },
      payload: { text: c.text, clientRequestId: `realmodel-${Date.now()}-${rep}-${i}`, ...(c.to ? { to: c.to } : {}) } });
    for (let k = 0; k < 3000; k++) {
      const done = await Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 50))]);
      if (done) break;
      await tickGenerationWorker();
    }
    const res = await p;
    const advisorEv = /event: advisor\ndata: (.+)/.exec(res.body)?.[1];
    const session = await prisma.session.findFirst({ where: { opsGrantId: u.grantId } });
    const msg = session ? await prisma.message.findFirst({ where: { sessionId: session.id, role: 'assistant' }, orderBy: { createdAt: 'desc' } }) : null;
    const content = msg?.contentJson as { text?: string; ops?: unknown } | null;
    out.push({ rep, i, user: u.key, note: c.note, to: c.to ?? null, text: c.text, status: res.statusCode, ms: Date.now() - t0,
      advisor: advisorEv ? JSON.parse(advisorEv) : null, reply: content?.text ?? null, ops: content?.ops ?? null,
      leaked: /<ops>|<\/ops>/.test(content?.text ?? ''), error: res.statusCode !== 200 ? res.body.slice(0, 300) : null });
    console.log(`chat ${i} ${res.statusCode} ${(content?.text ?? '').slice(0, 80)}`);
  }
  save(`chat-${Date.now()}`, out);
  await app.close();
}

const RUN: Record<string, () => Promise<void>> = { setup, parse: runParse, topics: runTopics, weekly: runWeekly, adjust: runAdjust, comments: runComments, screenshot: runScreenshot, table: runTable, route: runRoute, chat: runChat };
if (!RUN[item]) throw new Error(`不认识 ${item}；可选 ${Object.keys(RUN).join(' ')}`);
if (item !== 'setup' && !existsSync(join(OUT, 'users.json'))) throw new Error('先跑 setup');
await RUN[item]();
await prisma.$disconnect();
process.exit(0);
