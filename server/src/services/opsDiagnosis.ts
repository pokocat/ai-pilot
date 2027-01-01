// 运营方案 · 诊断（第二段）。契约 docs/OPS_PLAN_SEGMENT2_CONTRACT.md §2、§6。
// - 结论的依据由模型指认，服务端逐个核对：只留真实存在的企业资料项 / 本人上传的文件 / 本人的会话，
//   核对后什么都不剩就是「按行业一般情况」（kind='general'）。
// - 方案排序由代码算（rankPlans），模型只从前 5 个候选里挑一个、写一句理由。
// - 每人每个北京时间自然日一次成功的诊断；模型失败不算次数，上一次的结果保留。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type {
  BizDiagnosis,
  BizDiagnosisBasis,
  BizDiagnosisState,
  BizProfileItemKey,
  BizProfileMissingItem,
  BusinessFormKey,
  OpsPlanRankItem,
  OpsPlanRankResult,
  OpsPlanSummary,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { retryThrownOnce, structuredMetered } from '../llm/gateway.js';
import { BIZ_ITEMS, BIZ_MISSING_ORDER, BUSINESS_FORMS, bizItemDef } from '../data/businessProfile.js';
import { GENERIC_INDUSTRY, INDUSTRY_PACKS } from '../data/industryPacks.js';
import { BizProfileError, confirmedForms, confirmedIndustryKey, profileSnapshot, type ProfileSnapshot } from './businessProfile.js';
import { readOnboardingState } from './bizOnboarding.js';
import { displayUploadName, bestUploadName } from './uploadName.js';

type Actor = { id: string; tenantId: string };

// —— 方案目录摘要（网页带来，只用于排序与写理由） ——

const ALL_FORMS = BUSINESS_FORMS.map((f) => f.key) as BusinessFormKey[];
const ALL_INDUSTRIES = [...INDUSTRY_PACKS.map((p) => p.key), GENERIC_INDUSTRY.key];
const PLAN_LIMIT = 50;

const summarySchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(40),
  kind: z.enum(['official', 'creator']),
  cycleDays: z.number().int().min(0).max(999).nullable().optional().transform((v) => v ?? null),
  businessForms: z.array(z.string()).max(12).default([]),
  industries: z.array(z.string()).max(30).default([]),
});

/** 不合法的那份丢掉、不报错（能自动处理的不让用户返工）。未知的形态 / 行业 key 过滤掉。 */
export function sanitizePlans(raw: unknown): OpsPlanSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: OpsPlanSummary[] = [];
  const seen = new Set<string>();
  for (const r of raw.slice(0, PLAN_LIMIT)) {
    const p = summarySchema.safeParse(r);
    if (!p.success || seen.has(p.data.id)) continue;
    seen.add(p.data.id);
    out.push({
      ...p.data,
      businessForms: [...new Set(p.data.businessForms.filter((f): f is BusinessFormKey => (ALL_FORMS as string[]).includes(f)))],
      industries: [...new Set(p.data.industries.filter((i) => ALL_INDUSTRIES.includes(i)))],
    });
  }
  return out;
}

/** 代码算的排序（契约 §2.5）。分数 0 = 不是候选，排最后。 */
export function rankPlans(plans: OpsPlanSummary[], forms: BusinessFormKey[], industryKey: string | null): OpsPlanRankItem[] {
  const scored = plans.map((p, order) => {
    const formAll = p.businessForms.length >= ALL_FORMS.length;
    const indAll = p.industries.length >= ALL_INDUSTRIES.length;
    const matchedForm = forms.length > 0 && p.businessForms.some((f) => forms.includes(f));
    const matchedIndustry = !!industryKey && p.industries.includes(industryKey);
    const score = (matchedForm ? (formAll ? 1 : 2) : 0) + (matchedIndustry ? (indAll ? 1 : 2) : 0);
    return { item: { planId: p.id, score, matchedForm, matchedIndustry }, kind: p.kind, cycle: p.cycleDays, order };
  });
  scored.sort((a, b) =>
    b.item.score - a.item.score
    || (a.kind === b.kind ? 0 : a.kind === 'creator' ? -1 : 1)
    || Math.abs((a.cycle ?? 9999) - 90) - Math.abs((b.cycle ?? 9999) - 90)
    || a.order - b.order);
  return scored.map((s) => s.item);
}

function userMatch(snap: ProfileSnapshot) {
  return { forms: confirmedForms(snap), industryKey: confirmedIndustryKey(snap) };
}

export async function rankForUser(user: Actor, rawPlans: unknown): Promise<OpsPlanRankResult> {
  const plans = sanitizePlans(rawPlans);
  const state = await readOnboardingState(user.id);
  const snap = await profileSnapshot(user, state.answerFactIds);
  const { forms, industryKey } = userMatch(snap);
  const ranking = rankPlans(plans, forms, industryKey);
  const diag = await latestDiagnosis(user.id);
  const recommended = diag?.recommendation?.planId && plans.some((p) => p.id === diag.recommendation!.planId)
    ? diag.recommendation.planId
    : ranking.find((r) => r.score > 0)?.planId ?? null;
  return { ranking, recommendedPlanId: recommended };
}

// —— 模型 ——

const ids = z.array(z.string()).catch([]).default([]);
const DiagSchema = z.object({
  mainProblem: z.string().trim().min(1).max(200),
  findings: z.array(z.object({ text: z.string().trim().min(1).max(400), items: ids, files: ids, sessions: ids })).min(1).max(5),
  firstStep: z.object({ title: z.string().trim().min(1).max(60), detail: z.string().trim().min(1).max(400), items: ids, files: ids, sessions: ids }),
  crew: z.object({
    director: z.string().trim().max(120).catch(''), ip: z.string().trim().max(120).catch(''),
    growth: z.string().trim().max(120).catch(''), copy: z.string().trim().max(120).catch(''),
  }).catch({ director: '', ip: '', growth: '', copy: '' }),
  recommendPlanId: z.string().nullish().catch(null),
  recommendReason: z.string().trim().max(200).nullish().catch(null),
});
type DiagRaw = z.infer<typeof DiagSchema>;
type DiagModel = (args: { system: string; user: string }) => Promise<{ data: DiagRaw | null; attempts: number; live: boolean }>;

const MODEL_CHARS = 12_000;
const defaultModel: DiagModel = (args) => structuredMetered(DiagSchema, {
  system: args.system, user: args.user, maxChars: MODEL_CHARS + 200, maxTokens: 1500,
  // 用户在页面上等诊断结果，不落辅助小模型。
  allowAux: false,
});
let diagModel: DiagModel = defaultModel;
/** 测试 seam：规则测试不触达真实模型。 */
export function __setOpsDiagnosisModelForTest(fn: DiagModel | null): void { diagModel = fn ?? defaultModel; }

let promptCache: string | null = null;
function loadPrompt(): string {
  if (promptCache) return promptCache;
  for (const p of [resolve(process.cwd(), 'prompts', 'ops-plan-diagnosis.md'), resolve(process.cwd(), 'server', 'prompts', 'ops-plan-diagnosis.md')]) {
    try {
      const t = readFileSync(p, 'utf8').trim();
      if (t) { promptCache = t; return t; }
    } catch { /* 试下一个 */ }
  }
  throw new BizProfileError('诊断提示词缺失，暂时不能诊断', 503, 'AI_UNAVAILABLE');
}

// —— 给模型看的记录 ——

const FILE_LIMIT = 20;
const SESSION_LIMIT = 10;

export interface Evidence {
  items: Map<string, { label: string; value: string; confirmed: boolean }>;
  files: Map<string, { fileName: string; category: string | null; head: string }>;
  sessions: Map<string, { title: string; agentName: string | null; at: string }>;
}

export async function gatherEvidence(user: Actor, snap: ProfileSnapshot): Promise<Evidence> {
  const items = new Map<string, { label: string; value: string; confirmed: boolean }>();
  for (const def of BIZ_ITEMS) {
    const it = snap.items.get(def.key);
    if (it?.value) items.set(def.key, { label: def.label, value: it.value, confirmed: it.status === 'confirmed' });
  }
  const [fileRows, sessionRows] = await Promise.all([
    prisma.knowledgeItem.findMany({
      // 资料专区的文件要核对过才能当依据；老上传流程的照旧。
      where: { tenantId: user.tenantId, userId: user.id, sourceType: 'upload', status: { not: 'failed' }, OR: [{ stage: 'confirmed' }, { extractState: null }] },
      orderBy: { createdAt: 'desc' }, take: FILE_LIMIT,
      select: { id: true, fileName: true, title: true, bizCategory: true, text: true },
    }),
    prisma.session.findMany({
      where: { tenantId: user.tenantId, userId: user.id },
      orderBy: { updatedAt: 'desc' }, take: SESSION_LIMIT,
      select: { id: true, title: true, updatedAt: true, agent: { select: { name: true } } },
    }),
  ]);
  const files = new Map(fileRows.map((f) => [f.id, {
    fileName: displayUploadName(bestUploadName(f.fileName, f.title)),
    category: f.bizCategory, head: f.text.replace(/\s+/g, ' ').slice(0, 200),
  }]));
  const sessions = new Map(sessionRows.map((s) => [s.id, { title: s.title, agentName: s.agent?.name ?? null, at: s.updatedAt.toISOString() }]));
  return { items, files, sessions };
}

export function missingOf(snap: ProfileSnapshot): BizProfileMissingItem[] {
  return BIZ_MISSING_ORDER.filter((k) => !snap.items.has(k))
    .map((k) => { const d = bizItemDef(k)!; return { key: k, label: d.label, section: d.section, placeholder: d.placeholder ?? '' }; });
}

function userPrompt(ev: Evidence, missing: BizProfileMissingItem[], candidates: OpsPlanSummary[]): string {
  const formLabel = (k: string) => BUSINESS_FORMS.find((f) => f.key === k)?.label ?? k;
  const indLabel = (k: string) => [...INDUSTRY_PACKS, GENERIC_INDUSTRY].find((p) => p.key === k)?.shortLabel ?? k;
  const lines: string[] = ['【企业资料】'];
  if (!ev.items.size) lines.push('（还没有）');
  for (const [key, v] of ev.items) lines.push(`- ${key}（${v.label}${v.confirmed ? '' : '，待确认'}）：${v.value}`);
  lines.push('', '【资料库】');
  if (!ev.files.size) lines.push('（还没有）');
  for (const [id, f] of ev.files) lines.push(`- ${id}：${f.fileName}${f.category ? `（${f.category}）` : ''}｜${f.head}`);
  lines.push('', '【对话】');
  if (!ev.sessions.size) lines.push('（还没有）');
  for (const [id, s] of ev.sessions) lines.push(`- ${id}：${s.title}${s.agentName ? `（${s.agentName}）` : ''}`);
  lines.push('', '【还缺的资料】', missing.length ? missing.map((m) => m.label).join('、') : '（没有）');
  lines.push('', '【候选方案】');
  if (!candidates.length) lines.push('（没有）');
  for (const p of candidates) {
    lines.push(`- ${p.id}：${p.name}｜${p.cycleDays ? `${p.cycleDays} 天` : '周期不定'}｜${p.kind === 'creator' ? '达人方案' : '官方方案'}｜适合：${p.businessForms.map(formLabel).join('、') || '不限'}；${p.industries.map(indLabel).join('、') || '不限'}`);
  }
  return lines.join('\n').slice(0, MODEL_CHARS);
}

/** 只留真实存在的记录；什么都不剩 = 按行业一般情况。 */
export function verifyBasis(ev: Evidence, raw: { items: string[]; files: string[]; sessions: string[] }): BizDiagnosisBasis {
  const items = [...new Set(raw.items)].filter((k) => ev.items.has(k)).map((k) => ({ key: k as BizProfileItemKey, label: ev.items.get(k)!.label }));
  const files = [...new Set(raw.files)].filter((id) => ev.files.has(id)).map((id) => ({ id, fileName: ev.files.get(id)!.fileName }));
  const sessions = [...new Set(raw.sessions)].filter((id) => ev.sessions.has(id)).map((id) => ({ id, ...ev.sessions.get(id)! }));
  return { kind: items.length || files.length || sessions.length ? 'evidence' : 'general', items, files, sessions };
}

/** 画板「用到的企业资料」的顺序。 */
const USED_ORDER: BizProfileItemKey[] = ['business_forms', 'industry', 'location', 'acquisition_channels', 'close_method', 'top_problem', 'current_stage', 'weekly_time'];

// —— 存取 ——

function parseDiagnosis(v: unknown): BizDiagnosis | null {
  return v && typeof v === 'object' && typeof (v as BizDiagnosis).id === 'string' ? (v as BizDiagnosis) : null;
}

async function latestDiagnosis(userId: string): Promise<BizDiagnosis | null> {
  const row = await prisma.userJourney.findUnique({ where: { userId }, select: { opsDiagnosisJson: true } });
  return parseDiagnosis(row?.opsDiagnosisJson);
}

const ranToday = (d: BizDiagnosis | null) => !!d && dateKey(new Date(d.createdAt)) === dateKey(now());

export async function diagnosisState(user: Actor): Promise<BizDiagnosisState> {
  const d = await latestDiagnosis(user.id);
  return { diagnosis: d, canRunToday: !ranToday(d) };
}

function dailyLimit() {
  return new BizProfileError('今天已经诊断过了，明天可以再诊断一次', 429, 'DIAGNOSIS_DAILY_LIMIT');
}

export async function runDiagnosis(user: Actor, rawPlans: unknown): Promise<BizDiagnosisState> {
  if (ranToday(await latestDiagnosis(user.id))) throw dailyLimit();
  const plans = sanitizePlans(rawPlans);
  const state = await readOnboardingState(user.id);
  const snap = await profileSnapshot(user, state.answerFactIds);
  const { forms, industryKey } = userMatch(snap);
  const ranking = rankPlans(plans, forms, industryKey);
  const candidates = ranking.filter((r) => r.score > 0).slice(0, 5).map((r) => plans.find((p) => p.id === r.planId)!);
  const ev = await gatherEvidence(user, snap);
  const missing = missingOf(snap);
  const system = loadPrompt();
  const out = await retryThrownOnce(() => diagModel({ system, user: userPrompt(ev, missing, candidates) }));
  if (!out.live) throw new BizProfileError('诊断服务暂时不可用，请稍后再试', 503, 'AI_UNAVAILABLE');
  if (!out.data) {
    if (out.attempts <= 1) throw new BizProfileError('诊断服务暂时不可用，请稍后再试', 503, 'AI_UNAVAILABLE');
    throw new BizProfileError('这次没诊断好，请再试一次', 502, 'DIAGNOSIS_INVALID');
  }
  const raw = out.data;
  const picked = candidates.find((p) => p.id === raw.recommendPlanId) ?? null;
  const fallback = candidates[0] ?? null;
  const rec = picked ?? fallback;
  const diagnosis: BizDiagnosis = {
    id: randomUUID(),
    createdAt: now().toISOString(),
    mainProblem: raw.mainProblem,
    findings: raw.findings.slice(0, 3).map((f) => ({ text: f.text, basis: verifyBasis(ev, f) })),
    firstStep: { title: raw.firstStep.title, detail: raw.firstStep.detail, basis: verifyBasis(ev, raw.firstStep) },
    crew: (['director', 'ip', 'growth', 'copy'] as const).filter((r) => raw.crew[r]).map((role) => ({ role, text: raw.crew[role] })),
    usedItems: USED_ORDER.filter((k) => ev.items.has(k)).map((k) => ({ key: k, label: ev.items.get(k)!.label, value: ev.items.get(k)!.value })),
    missing,
    general: !ev.items.has('business_forms') || !ev.items.has('industry'),
    recommendation: rec ? { planId: rec.id, planName: rec.name, reason: picked ? raw.recommendReason?.trim() || null : null } : null,
    ranking,
  };
  // 写入时再核一次「今天一次」：并发的两次请求只留先写进去的那次。
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsdiag:${user.id}`}))`;
    await tx.userJourney.createMany({ data: [{ tenantId: user.tenantId, userId: user.id }], skipDuplicates: true });
    const row = await tx.userJourney.findUnique({ where: { userId: user.id }, select: { opsDiagnosisJson: true } });
    if (ranToday(parseDiagnosis(row?.opsDiagnosisJson))) throw dailyLimit();
    await tx.userJourney.update({ where: { userId: user.id }, data: { opsDiagnosisJson: diagnosis as unknown as Prisma.InputJsonValue } });
  });
  return { diagnosis, canRunToday: false };
}
