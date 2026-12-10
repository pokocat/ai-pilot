// 运营方案 · 可跳过的建档：四道题随经营形态出选项、每题可跳过、老用户带出已有资料确认、
// 用几句话 / 一份介绍识别成答案建议（不落库）。答案直接写进企业资料各项，这里只记建档状态。
// 契约：docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md §4。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import type {
  BizOnboardingAnswers,
  BizOnboardingConfirmKnownRequest,
  BizOnboardingQuestionKey,
  BizOnboardingStatus,
  BizOnboardingSuggestion,
  BizOnboardingUpdateRequest,
  BizOnboardingView,
  BizProfileItemKey,
  BusinessFormKey,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import {
  BIZ_KNOWN_KEYS,
  BUSINESS_FORMS,
  ONBOARDING_QUESTIONS,
  acquisitionOptions,
  bizItemDef,
  businessFormKeyOf,
  onboardingCatalog,
  splitMulti,
  topProblemOptions,
  weeklyTimeOptions,
  type BizItemDef,
} from '../data/businessProfile.js';
import { industryChoices } from '../data/industryPacks.js';
import {
  BizProfileError,
  canDiagnoseFrom,
  confirmItem,
  confirmedForms,
  confirmedIndustryKey,
  deleteItem,
  itemOrEmpty,
  normalizeWriteValue,
  profileSnapshot,
  putUserValue,
  type ProfileSnapshot,
} from './businessProfile.js';
import { structuredMetered, observeImageBatch } from '../llm/gateway.js';
import { cacheGet, cacheSet } from './cache.js';
import { dateKey } from './clock.js';
import { detectDocType, parseDocument } from './docParse.js';
import { normalizeUploadedImage, ImageNormalizeError } from './imageNormalize.js';

type Actor = { id: string; tenantId: string };

interface OnboardingState {
  status: BizOnboardingStatus;
  mode?: 'new' | 'returning';
  skipped: BizOnboardingQuestionKey[];
  answerFactIds: string[];
  startedAt: string | null;
  completedAt: string | null;
  skippedAt: string | null;
  marketTipDismissedAt: string | null;
}

const EMPTY_STATE: OnboardingState = {
  status: 'not_started', skipped: [], answerFactIds: [],
  startedAt: null, completedAt: null, skippedAt: null, marketTipDismissedAt: null,
};
const ANSWER_ID_LIMIT = 60;

function parseState(raw: unknown): OnboardingState {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Partial<OnboardingState>;
  const statuses: BizOnboardingStatus[] = ['not_started', 'in_progress', 'completed', 'skipped'];
  return {
    status: statuses.includes(s.status as BizOnboardingStatus) ? s.status as BizOnboardingStatus : 'not_started',
    mode: s.mode === 'returning' || s.mode === 'new' ? s.mode : undefined,
    skipped: Array.isArray(s.skipped) ? s.skipped.filter((q): q is BizOnboardingQuestionKey => ONBOARDING_QUESTIONS.includes(q)) : [],
    answerFactIds: Array.isArray(s.answerFactIds) ? s.answerFactIds.filter((x): x is string => typeof x === 'string') : [],
    startedAt: s.startedAt ?? null,
    completedAt: s.completedAt ?? null,
    skippedAt: s.skippedAt ?? null,
    marketTipDismissedAt: s.marketTipDismissedAt ?? null,
  };
}

export async function readOnboardingState(userId: string): Promise<OnboardingState> {
  const row = await prisma.userJourney.findUnique({ where: { userId }, select: { bizOnboardingJson: true } });
  return parseState(row?.bizOnboardingJson);
}

/** 读-改-写建档状态：同一用户串行（advisory lock），第一次写时补 UserJourney 行。 */
async function mutateState(user: Actor, fn: (s: OnboardingState) => OnboardingState): Promise<OnboardingState> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bizonb:${user.id}`}))`;
    await tx.userJourney.createMany({ data: [{ tenantId: user.tenantId, userId: user.id }], skipDuplicates: true });
    const row = await tx.userJourney.findUnique({ where: { userId: user.id }, select: { bizOnboardingJson: true } });
    const next = fn(parseState(row?.bizOnboardingJson));
    next.answerFactIds = next.answerFactIds.slice(-ANSWER_ID_LIMIT);
    await tx.userJourney.update({ where: { userId: user.id }, data: { bizOnboardingJson: next as unknown as Prisma.InputJsonValue } });
    return next;
  });
}

// —— 视图 ——

const QUESTION_ITEMS: Record<BizOnboardingQuestionKey, BizProfileItemKey[]> = {
  biz_type: ['business_forms', 'industry'],
  acquisition: ['acquisition_channels'],
  top_problem: ['top_problem'],
  weekly_time: ['weekly_time'],
  channels: ['publish_channels'],
};

function answersOf(s: ProfileSnapshot): BizOnboardingAnswers {
  const acq = s.confirmed.get('acquisition_channels');
  const ch = s.confirmed.get('publish_channels');
  return {
    businessForms: confirmedForms(s),
    industry: confirmedIndustryKey(s),
    acquisition: acq ? splitMulti(acq) : [],
    topProblem: s.confirmed.get('top_problem') ?? null,
    weeklyTime: s.confirmed.get('weekly_time') ?? null,
    publishChannels: ch ? splitMulti(ch) : [],
  };
}

function answeredOf(s: ProfileSnapshot, q: BizOnboardingQuestionKey): boolean {
  if (q === 'biz_type') return canDiagnoseFrom(s);
  return QUESTION_ITEMS[q].every((k) => !!s.confirmed.get(k));
}

function modeOf(state: OnboardingState, s: ProfileSnapshot): 'new' | 'returning' {
  if (state.mode) return state.mode;
  return BIZ_KNOWN_KEYS.some((k) => s.items.has(k)) ? 'returning' : 'new';
}

export async function buildOnboardingView(user: Actor, state?: OnboardingState): Promise<BizOnboardingView> {
  const st = state ?? await readOnboardingState(user.id);
  const snap = await profileSnapshot(user, st.answerFactIds);
  const mode = modeOf(st, snap);
  return {
    mode,
    status: st.status,
    questions: ONBOARDING_QUESTIONS.map((q) => ({
      key: q,
      state: answeredOf(snap, q) ? 'answered' as const : st.skipped.includes(q) ? 'skipped' as const : 'unanswered' as const,
    })),
    answers: answersOf(snap),
    known: mode === 'returning' ? BIZ_KNOWN_KEYS.map((k) => itemOrEmpty(snap, k)) : null,
    canDiagnose: canDiagnoseFrom(snap),
    marketTipDismissed: !!st.marketTipDismissedAt,
    catalog: onboardingCatalog(),
  };
}

// —— 答题 ——

function unknownQuestion(list: unknown): BizOnboardingQuestionKey[] {
  if (list == null) return [];
  if (!Array.isArray(list) || list.some((q) => !ONBOARDING_QUESTIONS.includes(q))) {
    throw new BizProfileError('有不认识的题目', 400, 'BIZ_ONBOARDING_UNKNOWN_QUESTION');
  }
  return list as BizOnboardingQuestionKey[];
}

/** 清空一项（建档里把某题答案清掉）：删掉显示着的那条，没有就算了。 */
async function clearItem(user: Actor, def: BizItemDef): Promise<void> {
  const snap = await profileSnapshot(user, []);
  const item = snap.items.get(def.key);
  if (!item) return;
  try { await deleteItem(user, def, item.ref); } catch (e) {
    if (!(e instanceof BizProfileError) || (e.code !== 'BIZ_PROFILE_ITEM_NOT_FOUND' && e.code !== 'BIZ_PROFILE_ITEM_CHANGED')) throw e;
  }
}

type Write = { def: BizItemDef; value: string | string[] | null };

function writesOf(a: Partial<BizOnboardingAnswers> | undefined): Write[] {
  if (!a || typeof a !== 'object') return [];
  const out: Write[] = [];
  const list = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x ?? '').trim()).filter(Boolean) : null);
  const one = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if ('businessForms' in a) { const v = list(a.businessForms); out.push({ def: bizItemDef('business_forms')!, value: v?.length ? v : null }); }
  if ('industry' in a) out.push({ def: bizItemDef('industry')!, value: one(a.industry) });
  if ('acquisition' in a) { const v = list(a.acquisition); out.push({ def: bizItemDef('acquisition_channels')!, value: v?.length ? v : null }); }
  if ('topProblem' in a) out.push({ def: bizItemDef('top_problem')!, value: one(a.topProblem) });
  if ('weeklyTime' in a) out.push({ def: bizItemDef('weekly_time')!, value: one(a.weeklyTime) });
  if ('publishChannels' in a) { const v = list(a.publishChannels); out.push({ def: bizItemDef('publish_channels')!, value: v?.length ? v : null }); }
  return out;
}

export async function updateOnboarding(user: Actor, req: BizOnboardingUpdateRequest): Promise<BizOnboardingView> {
  const skip = unknownQuestion(req?.skip);
  const unskip = unknownQuestion(req?.unskip);
  const writes = writesOf(req?.answers);
  // 先校验全部值，避免写了一半才报错。
  const prepared = writes.map((w) => ({ def: w.def, text: w.value == null ? null : normalizeWriteValue(w.def, w.value) }));
  const modeBefore = (await buildOnboardingView(user)).mode;
  const ids: string[] = [];
  for (const p of prepared) {
    if (p.text == null) await clearItem(user, p.def);
    else ids.push(await putUserValue(user, p.def, p.text));
  }
  const at = new Date().toISOString();
  const state = await mutateState(user, (s) => {
    const skipped = new Set(s.skipped);
    for (const q of skip) skipped.add(q);
    for (const q of unskip) skipped.delete(q);
    for (const p of prepared) {
      if (p.text == null) continue;
      for (const [q, keys] of Object.entries(QUESTION_ITEMS)) if (keys.includes(p.def.key)) skipped.delete(q as BizOnboardingQuestionKey);
    }
    const status: BizOnboardingStatus = req?.done ? 'completed' : s.status === 'completed' ? 'completed' : 'in_progress';
    return {
      ...s,
      mode: s.mode ?? modeBefore,
      status,
      skipped: ONBOARDING_QUESTIONS.filter((q) => skipped.has(q)),
      answerFactIds: [...s.answerFactIds, ...ids],
      startedAt: s.startedAt ?? at,
      completedAt: status === 'completed' ? s.completedAt ?? at : s.completedAt,
    };
  });
  return buildOnboardingView(user, state);
}

export async function skipOnboarding(user: Actor): Promise<BizOnboardingView> {
  const modeBefore = (await buildOnboardingView(user)).mode;
  const at = new Date().toISOString();
  const state = await mutateState(user, (s) => ({
    ...s, mode: s.mode ?? modeBefore, status: s.status === 'completed' ? 'completed' : 'skipped', skippedAt: at, startedAt: s.startedAt ?? at,
  }));
  return buildOnboardingView(user, state);
}

export async function dismissMarketTip(user: Actor): Promise<BizOnboardingView> {
  const state = await mutateState(user, (s) => ({ ...s, marketTipDismissedAt: s.marketTipDismissedAt ?? new Date().toISOString() }));
  return buildOnboardingView(user, state);
}

export async function confirmKnown(user: Actor, req: BizOnboardingConfirmKnownRequest): Promise<BizOnboardingView> {
  const edits = req?.edits && typeof req.edits === 'object' ? req.edits : {};
  const prepared = Object.entries(edits).map(([key, value]) => {
    const def = bizItemDef(key);
    if (!def) throw new BizProfileError('不认识的资料项', 400, 'BIZ_PROFILE_UNKNOWN_KEY');
    return { def, text: normalizeWriteValue(def, value) };
  });
  const st = await readOnboardingState(user.id);
  const snap = await profileSnapshot(user, st.answerFactIds);
  for (const p of prepared) await putUserValue(user, p.def, p.text);
  const edited = new Set(prepared.map((p) => p.def.key));
  for (const key of BIZ_KNOWN_KEYS) {
    if (edited.has(key)) continue;
    const item = snap.items.get(key);
    if (!item || !item.value) continue;
    const def = bizItemDef(key)!;
    try {
      if (item.ref.startsWith('legacy:')) await putUserValue(user, def, normalizeWriteValue(def, item.value));
      else if (item.status === 'pending') await confirmItem(user, def, item.ref);
    } catch (e) {
      // 这期间被别处改了就跳过这一项，以对方为准；其它错误照常抛。
      if (!(e instanceof BizProfileError) || (e.code !== 'BIZ_PROFILE_ITEM_CHANGED' && e.code !== 'BIZ_PROFILE_ITEM_NOT_FOUND')) throw e;
    }
  }
  const at = new Date().toISOString();
  const state = await mutateState(user, (s) => ({
    ...s, mode: s.mode ?? 'returning', status: 'completed', startedAt: s.startedAt ?? at, completedAt: s.completedAt ?? at,
  }));
  return buildOnboardingView(user, state);
}

// —— 识别：几句话 / 一份介绍 → 答案建议（不落库） ——

export const PARSE_DAILY_LIMIT = 10;
const PARSE_TEXT_MAX = 2000;
const PARSE_FILE_MAX = 20 * 1024 * 1024;
const PARSE_MODEL_CHARS = 8000;

const ParseSchema = z.object({
  businessForms: z.array(z.string()).catch([]).default([]),
  industry: z.string().nullish().catch(null),
  acquisition: z.array(z.string()).catch([]).default([]),
  topProblem: z.string().nullish().catch(null),
  weeklyTime: z.string().nullish().catch(null),
});
type ParseRaw = z.infer<typeof ParseSchema>;
type ParseModel = (args: { system: string; user: string }) => Promise<{ data: ParseRaw | null; attempts: number; live: boolean }>;

const defaultParseModel: ParseModel = (args) => structuredMetered(ParseSchema, {
  system: args.system, user: args.user, maxChars: PARSE_MODEL_CHARS + 200, maxTokens: 600,
  // 用户在页面上等着看识别结果，不落到辅助小模型（见 gateway.structuredMetered 的 allowAux 说明）。
  allowAux: false,
});
let parseModel: ParseModel = defaultParseModel;
/** 测试 seam：规则测试不触达真实模型。 */
export function __setBizParseModelForTest(fn: ParseModel | null): void { parseModel = fn ?? defaultParseModel; }

type ImageReader = (img: { mediaType: string; base64: string }) => Promise<{ text: string; live: boolean }>;
const defaultImageReader: ImageReader = async (img) => {
  const out = await observeImageBatch({
    images: [{ index: 1, mediaType: img.mediaType, base64: img.base64 }],
    userQuestion: '这是一份企业介绍。请把图上的文字和能看出的经营信息（做什么生意、在哪、客户从哪来、遇到什么问题）原样整理出来。',
  });
  return { text: out.result, live: out.providerInvoked };
};
let imageReader: ImageReader = defaultImageReader;
export function __setBizImageReaderForTest(fn: ImageReader | null): void { imageReader = fn ?? defaultImageReader; }

function aiUnavailable(message = '识别服务暂时不可用，请稍后重试或直接回答下面的问题'): BizProfileError {
  return new BizProfileError(message, 503, 'AI_UNAVAILABLE');
}

let promptCache: string | null = null;
function loadParsePrompt(): string {
  if (promptCache) return promptCache;
  for (const p of [resolve(process.cwd(), 'prompts', 'business-profile-parse.md'), resolve(process.cwd(), 'server', 'prompts', 'business-profile-parse.md')]) {
    try {
      const t = readFileSync(p, 'utf8').trim();
      if (t) { promptCache = t; return t; }
    } catch { /* 试下一个 */ }
  }
  throw aiUnavailable('识别提示词缺失，暂时不能识别');
}

/** 提示词正文在提示词目录；这里只拼选项清单（选项的真源是 data/businessProfile.ts）。 */
function optionsBlock(): string {
  const cat = onboardingCatalog();
  const lines = [
    `经营形态（businessForms，可多选，填 key）：${cat.businessForms.map((f) => `${f.key}=${f.label}`).join('；')}`,
    `行业（industry，单选，填 key）：${cat.industries.map((i) => `${i.key}=${i.label}`).join('；')}`,
    ...cat.businessForms.map((f) => `经营形态为「${f.label}」时，客户从哪来（acquisition）可选：${cat.acquisitionByForm[f.key].join('、')}；最想先解决什么（topProblem）可选：${[...cat.topProblemByForm[f.key], ...cat.topProblemCommon].join('、')}`),
    `每周能抽出多少时间拍素材（weeklyTime）可选：${cat.weeklyTime.join('、')}`,
  ];
  return lines.join('\n');
}

/** 模型给的值只留落在选项里的；选项外的丢掉，不报错。 */
export function filterSuggestion(raw: ParseRaw): BizOnboardingSuggestion {
  const forms = [...new Set(raw.businessForms.map((x) => businessFormKeyOf(x)).filter((k): k is BusinessFormKey => !!k))];
  const inds = industryChoices();
  const ind = raw.industry ? inds.find((i) => i.key === raw.industry!.trim() || i.label === raw.industry!.trim())?.key ?? null : null;
  const acqOpts = acquisitionOptions(forms);
  const acquisition = [...new Set(raw.acquisition.map((x) => x.trim()).filter((x) => acqOpts.includes(x)))];
  const topOpts = topProblemOptions(forms);
  const topProblem = raw.topProblem && topOpts.includes(raw.topProblem.trim()) ? raw.topProblem.trim() : null;
  const weeklyTime = raw.weeklyTime && weeklyTimeOptions().includes(raw.weeklyTime.trim()) ? raw.weeklyTime.trim() : null;
  const answers: Partial<BizOnboardingAnswers> = {};
  const missing: BizOnboardingSuggestion['missing'] = [];
  if (forms.length) answers.businessForms = forms; else missing.push('business_forms');
  if (ind) answers.industry = ind; else missing.push('industry');
  if (acquisition.length) answers.acquisition = acquisition; else missing.push('acquisition');
  if (topProblem) answers.topProblem = topProblem; else missing.push('top_problem');
  if (weeklyTime) answers.weeklyTime = weeklyTime; else missing.push('weekly_time');
  return { answers, missing };
}

async function runParse(user: Actor, text: string): Promise<BizOnboardingSuggestion> {
  const rlKey = `bizparse:rl:${user.id}:${dateKey()}`;
  const used = (await cacheGet<number>(rlKey)) ?? 0;
  if (used >= PARSE_DAILY_LIMIT) throw new BizProfileError('今天的识别次数已用完，可以直接回答下面的问题', 429, 'RATE_LIMITED');
  const system = `${loadParsePrompt()}\n\n【可选的值】\n${optionsBlock()}`;
  const out = await parseModel({ system, user: text.slice(0, PARSE_MODEL_CHARS) });
  if (out.attempts > 0) await cacheSet(rlKey, used + 1, 24 * 60 * 60 * 1000);
  if (!out.live) throw aiUnavailable();
  if (!out.data) {
    // 只跑了一轮就没结果 = 那一轮调用本身失败（超时 / 上游错误）；跑满两轮 = 返回了但格式不对。
    if (out.attempts <= 1) throw aiUnavailable();
    throw new BizProfileError('这次没识别好，请再试一次或直接回答下面的问题', 502, 'BIZ_PROFILE_PARSE_INVALID');
  }
  return filterSuggestion(out.data);
}

export async function parseText(user: Actor, text: unknown): Promise<BizOnboardingSuggestion> {
  const t = typeof text === 'string' ? text.trim() : '';
  if (!t) throw new BizProfileError('先写几句你的生意', 400, 'BIZ_PROFILE_PARSE_EMPTY');
  if ([...t].length > PARSE_TEXT_MAX) throw new BizProfileError(`最多 ${PARSE_TEXT_MAX} 字`, 400, 'BIZ_PROFILE_PARSE_TEXT_TOO_LONG');
  return { ...(await runParse(user, t)), fileName: null };
}

const IMAGE_EXT = /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp|tiff?)$/i;

export async function parseFile(user: Actor, file: { buf: Buffer; fileName: string; mime?: string }): Promise<BizOnboardingSuggestion> {
  if (!file.buf.length) throw new BizProfileError('空文件', 400, 'UNSUPPORTED_FILE_TYPE');
  if (file.buf.length > PARSE_FILE_MAX) throw new BizProfileError('文件过大（上限 20MB）', 413, 'FILE_TOO_LARGE');
  let text: string;
  const isImage = (file.mime ?? '').startsWith('image/') || IMAGE_EXT.test(file.fileName);
  if (isImage) {
    let img;
    try {
      img = await normalizeUploadedImage(file.buf, { accept: ['jpg', 'png', 'webp'], maxBytes: 4 * 1024 * 1024 });
    } catch (e) {
      if (e instanceof ImageNormalizeError) throw new BizProfileError(e.message, e.statusCode, e.code);
      throw new BizProfileError('图片无法读取', 400, 'IMAGE_DECODE_FAILED');
    }
    let read;
    try {
      read = await imageReader({ mediaType: img.mime, base64: img.buf.toString('base64') });
    } catch {
      throw aiUnavailable();
    }
    if (!read.live) throw aiUnavailable();
    text = read.text.trim();
  } else {
    if (!detectDocType(file.fileName, file.mime)) throw new BizProfileError('支持 PDF、Word、PPT、Excel、文本或图片', 400, 'UNSUPPORTED_FILE_TYPE');
    try {
      text = (await parseDocument(file.buf, file.fileName, file.mime)).text;
    } catch {
      throw new BizProfileError('没能从文件里读出文字，可能是扫描件，换成图片或直接写几句也可以', 400, 'BIZ_PROFILE_PARSE_NO_TEXT');
    }
  }
  if (!text) throw new BizProfileError('没能从文件里读出文字，可能是扫描件，换成图片或直接写几句也可以', 400, 'BIZ_PROFILE_PARSE_NO_TEXT');
  return { ...(await runParse(user, text)), fileName: file.fileName };
}
