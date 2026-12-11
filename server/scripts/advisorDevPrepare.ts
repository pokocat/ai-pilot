// 参谋运行时 · 本机联调准备（只用于本机联调库，不要对预发 / 生产库跑）。
//
// 对 DATABASE_URL 指的库做三件事，可以重复跑：
//   ① 参谋运行时的模型路由（用途 advisor）指到 OPENAI_BASE_URL / OPENAI_MODEL / OPENAI_API_KEY 给的端点。
//      参谋运行时没配这条路由会直接失败，不回落环境变量；周复盘、重出选题走的辅助 / 对话档没配路由时本来就用环境变量，
//      这里不建，只打印它们现在走哪儿。
//   ② 打开 advisor-runtime 开关，把命令行给的开通 id 加进 payload.grants（只加，不删别的，payload 其它键原样保留）。
//      不给 id：只列出库里 active 的开通，什么都不写。
//   ③ 打印这份开通五位参谋的权限设置现状（哪些直接做、哪些要批）。
//
// 不动库结构（自己先跑 prisma db push），不删不改业务数据；只写 ai_credential / ai_endpoint / ai_route / ai_route_member 里
// 标签为「联调-参谋」的那一组，和 feature_flag 的 advisor-runtime 一行。密钥只写库，不打印。
//
// 用法（在 server/ 下）：
//   DATABASE_URL=... OPENAI_BASE_URL=... OPENAI_MODEL=... OPENAI_API_KEY=... npx tsx scripts/advisorDevPrepare.ts [开通 id]
//   已经有别的 advisor 路由时默认不动它；要换成环境变量这个端点，加 --replace-advisor-route。
import { prisma } from '../src/db.js';
import { featureFlagPayload, isFeatureEnabled, mergeFeatureFlagPayload, setFeatureFlag, __clearFeatureCache } from '../src/services/featureFlag.js';
import { ADVISOR_FLAG } from '../src/data/advisorRuntime.js';
import { advisorGrantList, advisorLimits } from '../src/services/advisorFlag.js';
import { advisorSettings } from '../src/services/opsTeam.js';
import { OPS_ADVISORS, OPS_CORE_ADVISORS } from '../src/data/opsAdvisors.js';
import { __resetAiRoutes, resolveRoute } from '../src/services/aiRoutes.js';

const LABEL = '联调-参谋';
const args = process.argv.slice(2);
const replace = args.includes('--replace-advisor-route');
const grantId = args.find((a) => !a.startsWith('--')) ?? '';

function dbName(): string {
  try { return new URL(process.env.DATABASE_URL ?? '').pathname.slice(1) || '(没写库名)'; } catch { return '(DATABASE_URL 读不出)'; }
}

async function listActive(): Promise<void> {
  const rows = await prisma.opsPlanGrant.findMany({
    where: { status: 'active' }, orderBy: { createdAt: 'desc' },
    select: { id: true, planName: true, userId: true, startAt: true, endAt: true, contentCount: true, createdAt: true },
  });
  if (!rows.length) { console.log('库里没有 active 的开通。'); return; }
  const listed = new Set(await advisorGrantList());
  console.log(`库里 active 的开通 ${rows.length} 份（带 * 的已在参谋运行时名单里）：`);
  for (const r of rows) {
    const d = (x: Date | null) => (x ? x.toISOString().slice(0, 10) : '-');
    console.log(`${listed.has(r.id) ? '*' : ' '} ${r.id}  ${r.planName || '(无名)'}  用户 ${r.userId ?? '-'}  ${d(r.startAt)}~${d(r.endAt)}  ${r.contentCount} 条  建于 ${d(r.createdAt)}`);
  }
  console.log('\n选一份再跑：npx tsx scripts/advisorDevPrepare.ts <开通 id>');
}

/** ① advisor 路由。返回一句说明。 */
async function ensureAdvisorRoute(): Promise<string> {
  const baseUrl = (process.env.OPENAI_BASE_URL ?? '').trim();
  const model = (process.env.OPENAI_MODEL ?? '').trim();
  const apiKey = (process.env.OPENAI_API_KEY ?? '').trim();
  if (!baseUrl || !model || !apiKey) throw new Error('要 OPENAI_BASE_URL / OPENAI_MODEL / OPENAI_API_KEY 三个环境变量（参谋运行时的路由指到这里）');

  const existing = await prisma.aiRoute.findUnique({ where: { purpose: 'advisor' }, include: { members: { include: { endpoint: true } } } });
  const foreign = existing?.members.filter((m) => m.primary && m.endpoint.label !== LABEL) ?? [];
  if (foreign.length && !replace) {
    const f = foreign[0].endpoint;
    return `advisor 路由已经有别的主端点（${f.label}：${f.baseUrl} / ${f.model}），没动。要换成环境变量这个，加 --replace-advisor-route。`;
  }

  const cred = await prisma.aiCredential.findFirst({ where: { label: LABEL } });
  const credId = cred
    ? (await prisma.aiCredential.update({ where: { id: cred.id }, data: { apiKey, needsReview: false } })).id
    : (await prisma.aiCredential.create({ data: { label: LABEL, vendor: 'custom', apiKey } })).id;
  const epData = { credentialId: credId, dialect: 'openai_chat', provider: 'openai', baseUrl, model, temperature: 0.7, thinkingMode: 'disabled' };
  const ep = await prisma.aiEndpoint.findFirst({ where: { label: LABEL } });
  const epId = ep
    ? (await prisma.aiEndpoint.update({ where: { id: ep.id }, data: epData })).id
    : (await prisma.aiEndpoint.create({ data: { label: LABEL, ...epData } })).id;
  const route = existing ?? await prisma.aiRoute.create({ data: { purpose: 'advisor', mode: 'single' } });
  if (!route.enabled) await prisma.aiRoute.update({ where: { id: route.id }, data: { enabled: true } });
  if (foreign.length) await prisma.aiRouteMember.updateMany({ where: { routeId: route.id, endpointId: { not: epId } }, data: { primary: false } });
  await prisma.aiRouteMember.upsert({
    where: { routeId_endpointId: { routeId: route.id, endpointId: epId } },
    update: { primary: true, enabled: true }, create: { routeId: route.id, endpointId: epId, primary: true },
  });
  __resetAiRoutes();
  const r = await resolveRoute('advisor', true);
  const p = r?.endpoints.find((e) => e.primary);
  if (!p || p.provider === 'mock' || !p.apiKey) throw new Error('advisor 路由写进去了但解析不出可用端点（AI_CONFIG_V2=false？）');
  return `advisor 路由 → ${p.baseUrl} / ${p.model}（端点「${LABEL}」，key 已写库，不打印）`;
}

/** 周复盘 / 重出选题走辅助档（aux 路由 → AI_AUX_* → 对话档），对话档是 chat 路由 → 环境变量。只说明，不建。 */
async function describeOthers(): Promise<string[]> {
  const out: string[] = [];
  for (const purpose of ['aux', 'chat'] as const) {
    const r = await resolveRoute(purpose, true);
    const p = r?.endpoints.find((e) => e.primary) ?? r?.endpoints[0];
    out.push(p ? `${purpose} 路由在库里：${p.label}（${p.baseUrl} / ${p.model}），用它，不用环境变量`
      : `${purpose} 没配路由：走环境变量（AI_PROVIDER / OPENAI_*${purpose === 'aux' ? '，有 AI_AUX_* 先用它' : ''}）`);
  }
  return out;
}

async function main(): Promise<void> {
  console.log(`库：${dbName()}`);
  if (!grantId) { await listActive(); return; }

  const grant = await prisma.opsPlanGrant.findUnique({ where: { id: grantId } });
  if (!grant) throw new Error(`没有这份开通：${grantId}`);
  if (grant.status !== 'active') throw new Error(`这份开通的状态是 ${grant.status}，不是 active`);

  console.log(`\n① 模型`);
  console.log(`  ${await ensureAdvisorRoute()}`);
  for (const line of await describeOthers()) console.log(`  ${line}`);

  console.log(`\n② 开关 ${ADVISOR_FLAG}`);
  const list = await advisorGrantList();
  const wasOn = await isFeatureEnabled(ADVISOR_FLAG, false, { fresh: true });
  const payload = ((await featureFlagPayload(ADVISOR_FLAG)) ?? {}) as { grants?: unknown };
  const saved = Array.isArray(payload.grants) ? payload.grants.filter((x): x is string => typeof x === 'string' && !!x) : [];
  if (!saved.includes(grantId)) await mergeFeatureFlagPayload(ADVISOR_FLAG, { grants: [...saved, grantId] });
  if (!wasOn) await setFeatureFlag(ADVISOR_FLAG, true);
  __clearFeatureCache();
  const now = await advisorGrantList();
  console.log(`  开关：${wasOn ? '本来就开着' : '已打开'}；名单 ${list.length} → ${now.length} 份${saved.includes(grantId) ? '（这份本来就在）' : '（加上了这份）'}`);
  console.log(`  上限：${JSON.stringify(await advisorLimits())}`);
  const ops = (await featureFlagPayload('ops-plan')) as { advisorRequireJunshiPlan?: unknown } | null;
  console.log(`  对话收费规则 ops-plan.advisorRequireJunshiPlan = ${ops?.advisorRequireJunshiPlan === true}（true 时老板发消息要有没过期的军师套餐）`);

  console.log(`\n③ 五位参谋的权限（这份开通现在的设置）`);
  const s = await advisorSettings(grant);
  for (const k of OPS_CORE_ADVISORS) {
    const def = OPS_ADVISORS[k];
    const one = s.get(k)!;
    const perms = (def.grants ?? []).map((g) => `${g.label}：${one.grants[g.key] === 'auto' ? '直接做' : '要批'}`);
    console.log(`  ${def.name}（${k}，节奏 ${one.cadence}）`);
    for (const p of perms) console.log(`    · ${p}`);
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (e) => { console.error(`[advisorDevPrepare] ${(e as Error).message}`); await prisma.$disconnect(); process.exit(1); });
