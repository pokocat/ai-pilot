// 运营方案 · 企业资料：把现有几处数据拼成画板 4.2 的六块，并提供逐项的填 / 改 / 确认 / 删。
// 不新建资料表：企业名称、行业、最想先解决的问题用现有列（Tenant.name / Profile.industry / Profile.pain），
// 其余项是 UserFact（biz.* 与两个现有 key）。BrandKit、案卷目标、Profile.stage、company.* 只作为旧数据带出，不往里写。
// 契约：docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md §2、§3。
import { createHash } from 'node:crypto';
import { Prisma, UserFactSourceType, UserFactStatus, type BizFinding, type UserFact } from '@prisma/client';
import type {
  BizLibraryView,
  BizMemoEntry,
  BizMemoView,
  BizPendingItem,
  BizProfileExtra,
  BizProfileGroupKey,
  BizProfileItem,
  BizProfileItemKey,
  BizProfileItemStatus,
  BizProfileMissingItem,
  BizProfileSection,
  BizProfileSource,
  BusinessFormKey,
  BusinessProfileView,
  GoalLadder,
  MemoryCategoryKey,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import {
  BIZ_GAPS,
  BIZ_ITEMS,
  BIZ_MISSING_ORDER,
  BIZ_SECTIONS,
  BIZ_VALUE_MAX,
  bizGroup,
  bizGroupOf,
  bizItemDef,
  bizLayout,
  businessFormKeyOf,
  businessFormLabel,
  splitMulti,
  type BizItemDef,
} from '../data/businessProfile.js';
import { INDUSTRY_PACKS, GENERIC_INDUSTRY, industryPackByKey, resolveIndustryPack } from '../data/industryPacks.js';
import { buildMemoryLibrary } from './memoryLibrary.js';
import { deleteUserMemory, rememberStated, updateOwnMemory } from './memory.js';
import { libraryView } from './bizLibraryView.js';
import { maskSensitive } from './sensitive.js';
import { bestUploadName, displayUploadName } from './uploadName.js';

type Db = Prisma.TransactionClient | typeof prisma;
type Actor = { id: string; tenantId: string };

const ACTIVE = [UserFactStatus.asserted, UserFactStatus.pending, UserFactStatus.confirmed];
const COMPANY_SCALE_KEYS = ['company.store_count', 'company.team_size', 'company.annual_revenue'];

export class BizProfileError extends Error {
  constructor(message: string, readonly statusCode: number, readonly code: string) { super(message); }
}

// —— 小工具 ——

export function normalizeBizText(value: string): string {
  return value.replace(/[\s，。；、：:！？!?.,]/g, '').toLowerCase();
}

function hash(value: string): string {
  return createHash('sha256').update(normalizeBizText(value)).digest('hex').slice(0, 12);
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

async function lockKey(tx: Prisma.TransactionClient, userId: string, factKey: string): Promise<void> {
  // 与 services/userFacts.ts 的 withFactLock 用同一个字符串，和对话里的事实抽取互斥。
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${userId}:${factKey}`}))`;
}

// —— 读：一次取齐 ——

interface Loaded {
  tenantName: string;
  profile: { id: string; industry: string | null; stage: string | null; pain: string | null; updatedAt: Date } | null;
  facts: UserFact[]; // 相关 key 的全部记录（含 rejected，用于旧数据的「删除」抑制）
  brandKit: { personaJson: unknown; voiceJson: unknown; generatedAt: Date; approvedAt: Date | null } | null;
  casefile: { goalsJson: unknown; updatedAt: Date } | null;
  answerFactIds: Set<string>;
  sessions: Map<string, { agentKey: string; agentName: string | null }>;
  documents: Map<string, string>;
  /** 来源文件已删除的：UserFact id → 当时的文件名。 */
  gone: Map<string, string>;
}

const FACT_KEYS = [...new Set([...BIZ_ITEMS.map((d) => d.factKey), ...COMPANY_SCALE_KEYS])];

async function load(db: Db, user: Actor, answerFactIds: string[]): Promise<Loaded> {
  const [tenant, profile, facts, brandKit, casefile] = await Promise.all([
    db.tenant.findUnique({ where: { id: user.tenantId }, select: { name: true } }),
    db.profile.findFirst({ where: { tenantId: user.tenantId }, orderBy: { updatedAt: 'desc' }, select: { id: true, industry: true, stage: true, pain: true, updatedAt: true } }),
    db.userFact.findMany({ where: { tenantId: user.tenantId, userId: user.id, factKey: { in: FACT_KEYS } }, orderBy: { createdAt: 'desc' } }),
    db.brandKit.findUnique({ where: { userId: user.id }, select: { personaJson: true, voiceJson: true, generatedAt: true, approvedAt: true } }),
    db.casefile.findFirst({ where: { userId: user.id, status: 'active' }, orderBy: { updatedAt: 'desc' }, select: { goalsJson: true, updatedAt: true } }),
  ]);
  const sessionIds = [...new Set(facts.map((f) => f.sourceSessionId).filter((x): x is string => !!x))];
  const documentIds = [...new Set(facts.map((f) => f.sourceDocumentId).filter((x): x is string => !!x))];
  const [sessionRows, docRows] = await Promise.all([
    sessionIds.length ? db.session.findMany({ where: { id: { in: sessionIds }, userId: user.id }, select: { id: true, agentKey: true } }) : [],
    documentIds.length ? db.knowledgeItem.findMany({ where: { id: { in: documentIds }, userId: user.id }, select: { id: true, fileName: true, title: true } }) : [],
  ]);
  const known = new Set(docRows.map((d) => d.id));
  const orphans = facts.filter((f) => f.sourceType === UserFactSourceType.document && (!f.sourceDocumentId || !known.has(f.sourceDocumentId))).map((f) => f.id);
  const goneRows = orphans.length ? await db.bizFinding.findMany({ where: { factId: { in: orphans }, userId: user.id }, select: { factId: true, documentName: true } }) : [];
  const agentNames = await agentNameMap(db, sessionRows.map((s) => s.agentKey));
  return {
    tenantName: tenant?.name?.trim() ?? '',
    profile,
    facts,
    brandKit,
    casefile,
    answerFactIds: new Set(answerFactIds),
    sessions: new Map(sessionRows.map((s) => [s.id, { agentKey: s.agentKey, agentName: agentNames.get(s.agentKey) ?? null }])),
    documents: new Map(docRows.map((d) => [d.id, displayUploadName(bestUploadName(d.fileName, d.title))])),
    gone: new Map(goneRows.map((r) => [r.factId!, r.documentName ?? ''])),
  };
}

async function agentNameMap(db: Db, keys: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(keys)];
  if (!uniq.length) return new Map();
  const rows = await db.agent.findMany({ where: { key: { in: uniq } }, select: { key: true, name: true } });
  return new Map(rows.map((r) => [r.key, r.name]));
}

// —— 每一项的「显示哪条」 ——

interface Resolved {
  def: BizItemDef;
  kind: 'fact' | 'column' | 'legacy';
  ref: string;
  value: string;
  status: BizProfileItemStatus;
  source: BizProfileSource;
  updatedAt: string | null;
  factId?: string;
  replaces?: { value: string; updatedAt: string | null } | null;
  /** 这一项有没有已确认的值（显示待确认新值时也可能有）。 */
  confirmedValue: string | null;
  /** 列项的来源记录：对话里「已填入」带的是它，撤销时也认。 */
  logRef?: string;
}

function factStatus(f: UserFact): BizProfileItemStatus {
  return f.status === UserFactStatus.confirmed ? 'confirmed' : 'pending';
}

function factUpdatedAt(f: UserFact): string | null {
  return iso(f.confirmedAt ?? f.assertedAt ?? f.createdAt);
}

function factSource(f: UserFact, d: Loaded): BizProfileSource {
  if (f.sourceType === UserFactSourceType.manual_edit) {
    return { kind: 'user', edited: !!f.supersedesId, via: d.answerFactIds.has(f.id) ? 'onboarding' : null, at: iso(f.createdAt) };
  }
  if (f.sourceType === UserFactSourceType.document) {
    const name = f.sourceDocumentId ? d.documents.get(f.sourceDocumentId) : undefined;
    if (name !== undefined) return { kind: 'document', documentId: f.sourceDocumentId, documentName: name, at: iso(f.createdAt) };
    return { kind: 'document', documentId: null, documentName: d.gone.get(f.id) || null, documentDeleted: true, at: iso(f.createdAt) };
  }
  const s = f.sourceSessionId ? d.sessions.get(f.sourceSessionId) : undefined;
  return { kind: 'chat', sessionId: f.sourceSessionId, agentKey: s?.agentKey ?? null, agentName: s?.agentName ?? null, at: iso(f.createdAt) };
}

function activeFacts(d: Loaded, factKey: string): UserFact[] {
  return d.facts.filter((f) => f.factKey === factKey && ACTIVE.includes(f.status as typeof ACTIVE[number]));
}

/** 有效记录里：已确认的那条 + 比它新的待确认（asserted / pending）。 */
function pickFacts(list: UserFact[]): { confirmed: UserFact | null; newer: UserFact | null } {
  const confirmed = list.find((f) => f.status === UserFactStatus.confirmed) ?? null;
  const newer = list.find((f) => f.status !== UserFactStatus.confirmed && (!confirmed || f.createdAt > confirmed.createdAt)) ?? null;
  return { confirmed, newer };
}

function fromFact(def: BizItemDef, f: UserFact, d: Loaded, replaces: UserFact | null): Resolved {
  return {
    def, kind: 'fact', ref: `fact:${f.id}`, factId: f.id,
    value: f.valueText, status: factStatus(f), source: factSource(f, d), updatedAt: factUpdatedAt(f),
    replaces: replaces ? { value: replaces.valueText, updatedAt: factUpdatedAt(replaces) } : null,
    confirmedValue: f.status === UserFactStatus.confirmed ? f.valueText : replaces?.valueText ?? null,
  };
}

function columnValue(def: BizItemDef, d: Loaded): string {
  if (def.column === 'tenant_name') return d.tenantName;
  if (def.column === 'profile_industry') return d.profile?.industry?.trim() ?? '';
  return d.profile?.pain?.trim() ?? '';
}

function resolveColumn(def: BizItemDef, d: Loaded): Resolved | null {
  const col = columnValue(def, d);
  const list = activeFacts(d, def.factKey);
  const pending = list.find((f) => f.status !== UserFactStatus.confirmed && normalizeBizText(f.valueText) !== normalizeBizText(col));
  if (pending) {
    return {
      def, kind: 'fact', ref: `fact:${pending.id}`, factId: pending.id,
      value: pending.valueText, status: 'pending', source: factSource(pending, d), updatedAt: factUpdatedAt(pending),
      replaces: col ? { value: col, updatedAt: def.column === 'tenant_name' ? null : iso(d.profile?.updatedAt) } : null,
      confirmedValue: col || null,
    };
  }
  if (!col) return null;
  const log = list.find((f) => f.status === UserFactStatus.confirmed && normalizeBizText(f.valueText) === normalizeBizText(col));
  const source: BizProfileSource = log
    ? factSource(log, d)
    : { kind: 'synced', at: def.column === 'tenant_name' ? null : iso(d.profile?.updatedAt) };
  return {
    def, kind: 'column', ref: `col:${def.key}:${hash(col)}`,
    value: col, status: 'confirmed', source, updatedAt: log ? factUpdatedAt(log) : source.at, confirmedValue: col,
    ...(log ? { logRef: `fact:${log.id}` } : {}),
  };
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()) : [];
}
function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** 旧数据带出（契约 §2.3）。返回 null = 没有可带出的。 */
function legacyOf(def: BizItemDef, d: Loaded): Omit<Resolved, 'def' | 'kind' | 'ref' | 'confirmedValue'> | null {
  switch (def.key) {
    case 'scale': {
      const parts = COMPANY_SCALE_KEYS.map((k) => {
        const { confirmed, newer } = pickFacts(activeFacts(d, k));
        return newer ?? confirmed;
      }).filter((f): f is UserFact => !!f);
      if (!parts.length) return null;
      const newest = [...parts].sort((a, b) => +b.createdAt - +a.createdAt)[0];
      return {
        value: parts.map((f) => f.valueText).join('，'),
        status: parts.every((f) => f.status === UserFactStatus.confirmed) ? 'confirmed' : 'pending',
        source: factSource(newest, d), updatedAt: factUpdatedAt(newest),
      };
    }
    case 'current_stage': {
      const band = d.profile?.stage?.trim();
      if (!band) return null;
      return { value: `年营收 ${band}`, status: 'confirmed', source: { kind: 'synced', at: iso(d.profile?.updatedAt) }, updatedAt: iso(d.profile?.updatedAt) };
    }
    case 'presenter': case 'persona': case 'reply_tone': case 'taboos': {
      if (!d.brandKit) return null;
      const persona = (d.brandKit.personaJson ?? {}) as Record<string, unknown>;
      const voice = (d.brandKit.voiceJson ?? {}) as Record<string, unknown>;
      const value = def.key === 'presenter' ? str(persona.name)
        : def.key === 'persona' ? str(persona.tagline)
          : def.key === 'reply_tone' ? str(persona.tone)
            : [...new Set([...strings(voice.taboos), ...strings(persona.doNots)])].join('；');
      if (!value) return null;
      const at = iso(d.brandKit.generatedAt);
      return { value, status: d.brandKit.approvedAt ? 'confirmed' : 'pending', source: { kind: 'brand_kit', at }, updatedAt: at };
    }
    case 'goal': {
      const g = (d.casefile?.goalsJson ?? null) as GoalLadder | null;
      if (!g) return null;
      const value = [
        g.weekly && `本周：${g.weekly}`, g.quarterly && `季度：${g.quarterly}`,
        g.annual && `年度：${g.annual}`, g.longTerm && `3-5 年：${g.longTerm}`,
      ].filter(Boolean).join('；');
      if (!value) return null;
      const at = g.updatedAt ?? iso(d.casefile?.updatedAt);
      return { value, status: 'confirmed', source: { kind: 'casefile', at }, updatedAt: at };
    }
    default:
      return null;
  }
}

function resolveItem(def: BizItemDef, d: Loaded): Resolved | null {
  if (def.column) return resolveColumn(def, d);
  const { confirmed, newer } = pickFacts(activeFacts(d, def.factKey));
  if (newer) return fromFact(def, newer, d, confirmed);
  if (confirmed) return fromFact(def, confirmed, d, null);
  const legacy = legacyOf(def, d);
  if (!legacy) return null;
  // 删除过的旧数据：主存储里有一条同文字的 rejected 记录就不再带出。
  const suppressed = d.facts.some((f) => f.factKey === def.factKey && f.status === UserFactStatus.rejected && normalizeBizText(f.valueText) === normalizeBizText(legacy.value));
  if (suppressed) return null;
  return { def, kind: 'legacy', ref: `legacy:${def.key}:${hash(legacy.value)}`, ...legacy, confirmedValue: legacy.status === 'confirmed' ? legacy.value : null };
}

// —— 对外的项 ——

function industryDisplay(raw: string): { value: string; values: string[] } {
  const exact = [...INDUSTRY_PACKS, GENERIC_INDUSTRY].find((p) => p.label === raw || p.shortLabel === raw);
  if (exact) return { value: exact.shortLabel, values: [exact.key] };
  return { value: raw, values: [resolveIndustryPack(raw).key] };
}

function formsOf(text: string): BusinessFormKey[] {
  return splitMulti(text).map(businessFormKeyOf).filter((k): k is BusinessFormKey => !!k);
}

function toItem(r: Resolved): BizProfileItem {
  const base: BizProfileItem = {
    key: r.def.key, label: r.def.label, section: r.def.section, required: r.def.required,
    value: r.value, status: r.status, source: r.source, updatedAt: r.updatedAt, ref: r.ref,
    replaces: r.replaces ?? null,
  };
  if (r.def.key === 'industry') {
    const shown = industryDisplay(r.value);
    base.value = shown.value;
    base.values = shown.values;
    if (base.replaces) base.replaces = { ...base.replaces, value: industryDisplay(base.replaces.value).value };
  } else if (r.def.multi === 'forms') {
    base.values = formsOf(r.value);
  } else if (r.def.multi === 'labels') {
    base.values = splitMulti(r.value);
  }
  return base;
}

/** 空项（老用户确认列表里没值的那几项）。 */
function emptyItem(def: BizItemDef): BizProfileItem {
  return {
    key: def.key, label: def.label, section: def.section, required: def.required,
    value: null, status: 'pending', source: { kind: 'user', at: null }, updatedAt: null, ref: `empty:${def.key}`, replaces: null,
    ...(def.multi ? { values: [] } : {}),
  };
}

export interface ProfileSnapshot {
  items: Map<BizProfileItemKey, BizProfileItem>;
  /** 每项的已确认值（原文；行业为 Profile.industry 原文）。 */
  confirmed: Map<BizProfileItemKey, string>;
}

export async function profileSnapshot(user: Actor, answerFactIds: string[], db: Db = prisma): Promise<ProfileSnapshot> {
  const d = await load(db, user, answerFactIds);
  const items = new Map<BizProfileItemKey, BizProfileItem>();
  const confirmed = new Map<BizProfileItemKey, string>();
  for (const def of BIZ_ITEMS) {
    const r = resolveItem(def, d);
    if (!r) continue;
    items.set(def.key, toItem(r));
    if (r.confirmedValue) confirmed.set(def.key, r.confirmedValue);
  }
  return { items, confirmed };
}

export function itemOrEmpty(s: ProfileSnapshot, key: BizProfileItemKey): BizProfileItem {
  return s.items.get(key) ?? emptyItem(bizItemDef(key)!);
}

/** 能否出诊断：经营形态和行业都有已确认值。 */
export function canDiagnoseFrom(s: ProfileSnapshot): boolean {
  const forms = s.confirmed.get('business_forms');
  return !!(forms && formsOf(forms).length && s.confirmed.get('industry'));
}

export function confirmedForms(s: ProfileSnapshot): BusinessFormKey[] {
  const v = s.confirmed.get('business_forms');
  return v ? formsOf(v) : [];
}

export function confirmedIndustryKey(s: ProfileSnapshot): string | null {
  const v = s.confirmed.get('industry');
  return v ? industryDisplay(v).values[0] : null;
}

// —— 军师记事 ——

const SP_FIELDS: Record<string, { field: 'mainContradiction' | 'positioning' | 'track' | 'stage'; prefix: string }> = {
  'sp-mc': { field: 'mainContradiction', prefix: '主要矛盾：' },
  'sp-pos': { field: 'positioning', prefix: '战略定位：' },
  'sp-track': { field: 'track', prefix: '聚焦赛道：' },
  'sp-stage': { field: 'stage', prefix: '当前阶段：' },
};

async function memoView(user: Actor): Promise<BizMemoView> {
  const lib = await buildMemoryLibrary(user.id);
  const ids = lib.groups.flatMap((g) => g.entries.map((e) => e.id)).filter((id) => !SP_FIELDS[id]);
  const rows = ids.length
    ? await prisma.memory.findMany({ where: { id: { in: ids }, userId: user.id }, select: { id: true, confirmedAt: true, agentKey: true, source: true, createdAt: true } })
    : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const names = await agentNameMap(prisma, rows.map((r) => r.agentKey));
  let pendingCount = 0;
  const groups = lib.groups.map((g) => ({
    category: g.category as MemoryCategoryKey,
    fill: g.fill,
    entries: g.entries.map((e) => {
      if (SP_FIELDS[e.id]) return { id: e.id, text: e.text, status: 'confirmed' as const, source: { kind: 'synced' as const, at: lib.updatedAt } };
      const r = byId.get(e.id);
      const status: BizProfileItemStatus = r?.confirmedAt ? 'confirmed' : 'pending';
      if (status === 'pending') pendingCount += 1;
      const at = iso(r?.createdAt);
      const source: BizProfileSource = r?.source === 'document'
        ? { kind: 'document', documentId: null, documentName: null, at }
        : { kind: 'chat', agentKey: r?.agentKey ?? null, agentName: r ? names.get(r.agentKey) ?? null : null, at };
      return { id: e.id, text: e.text, status, source };
    }),
  }));
  const topics = MEMO_TOPICS.map((t) => ({ key: t.key, title: t.title, hint: t.hint, entries: groups.filter((g) => t.from.includes(g.category)).flatMap((g) => g.entries as BizMemoEntry[]) }));
  return { total: lib.total, groups, topics, updatedAt: lib.updatedAt, pendingCount };
}

const MEMO_TOPICS: { key: BizMemoView['topics'][number]['key']; title: string; hint: string; from: MemoryCategoryKey[] }[] = [
  { key: 'you', title: '关于你', hint: '安排内容和沟通时参考', from: ['founder'] },
  { key: 'company', title: '关于企业', hint: '选题和分析数据时参考', from: ['company', 'status'] },
  { key: 'plans', title: '打算', hint: '制定下一阶段计划时参考', from: ['vision', 'strategy'] },
  { key: 'habits', title: '沟通习惯', hint: '回复和提醒时遵守', from: ['rapport'] },
];

// —— 从文件整理出来的 ——

/** 目录外的资料、还没核对的条目。文件名用现在的，删了的用当时记下的。 */
async function findingRows(user: Actor): Promise<(BizFinding & { document: { fileName: string | null; title: string | null; stage: string } | null })[]> {
  return prisma.bizFinding.findMany({
    where: { tenantId: user.tenantId, userId: user.id, OR: [{ status: 'pending' }, { status: 'confirmed', itemKey: null }] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 500,
    include: { document: { select: { fileName: true, title: true, stage: true } } },
  });
}

export function findingSource(f: BizFinding & { document?: { fileName: string | null; title: string | null } | null }): BizProfileSource {
  if (f.edited && f.status === 'confirmed') return { kind: 'user', edited: true, at: iso(f.decidedAt) };
  if (f.document) return { kind: 'document', documentId: f.documentId, documentName: displayUploadName(bestUploadName(f.document.fileName, f.document.title)), at: iso(f.createdAt) };
  return { kind: 'document', documentId: null, documentName: f.documentName, documentDeleted: true, at: iso(f.createdAt) };
}

/** 确认过的目录外资料（给参谋和制作团看的也是这些）。 */
export async function profileExtras(user: Actor): Promise<BizProfileExtra[]> {
  return toExtras(await findingRows(user));
}

function toExtras(rows: Awaited<ReturnType<typeof findingRows>>): BizProfileExtra[] {
  return rows.filter((f) => f.status === 'confirmed' && !f.itemKey)
    .map((f) => ({ id: f.id, group: f.groupKey as BizProfileGroupKey, label: f.label, value: f.value, source: findingSource(f), updatedAt: iso(f.decidedAt ?? f.updatedAt) }));
}

/** 「诸葛对你的了解」：只拼已确认的内容，不调模型，改了资料马上跟着变。 */
function profileSummary(snap: ProfileSnapshot, extras: BizProfileExtra[]): BusinessProfileView['summary'] {
  const used: BizProfileItemKey[] = [];
  const v = (key: BizProfileItemKey): string => {
    const raw = snap.confirmed.get(key)?.trim();
    if (!raw) return '';
    used.push(key);
    return (key === 'industry' ? industryDisplay(raw).value : raw).replace(/[。；;\s]+$/, '');
  };
  const join = (parts: (string | false)[], end = '。') => { const list = parts.filter(Boolean); return list.length ? list.join('，') + end : ''; };
  // 资料里常常自带前缀（「开店 3 年」「价格带 18-22 元」「主营面包」），拼句时不能再说一遍
  const line = (label: string, key: BizProfileItemKey, said?: RegExp) => { const t = v(key); return t && (said?.test(t) ? t : `${label}${t}`); };
  const text = [
    join([v('company_name') || v('industry'), v('location'), line('经营 ', 'operating_years', /^(经营|开店|开业|营业|成立|创办|从业|做了|开了)/), line('主营', 'main_offer', /^(主营|主打|主要|经营|提供|销售)/)]),
    join([line('客户主要是', 'customer_type', /^(客户|客群|顾客|客人|主要)/), line('价格 ', 'price_range', /^(价格|客单|均价|人均|单价)/)]),
    join([line('最想解决的是', 'top_problem', /^(最想|想解决)/), line('目标是', 'goal', /^目标/)]),
    join([line('出镜的是', 'presenter'), line('出镜方式：', 'on_camera_style'), line('不出现的画面：', 'avoid_shots')]),
  ].join('');
  const at = [...[...snap.items.values()].filter((i) => i.status === 'confirmed').map((i) => i.updatedAt), ...extras.map((e) => e.updatedAt)]
    .filter((x): x is string => !!x).sort().pop() ?? null;
  return { text: text || null, count: snap.confirmed.size + extras.length, updatedAt: at, basis: used.map((key) => ({ key, label: bizItemDef(key)!.label })) };
}

function pendingItems(snap: ProfileSnapshot, library: BizLibraryView, memo: BizMemoView, rows: Awaited<ReturnType<typeof findingRows>>): BizPendingItem[] {
  const open = rows.filter((f) => f.status === 'pending');
  const currentOf = (key: string | null, value: string) => {
    const def = key ? bizItemDef(key) : null;
    const it = def ? snap.items.get(def.key) : undefined;
    const cur = def ? snap.confirmed.get(def.key) : undefined;
    if (!def || !cur || normalizeBizText(cur) === normalizeBizText(value)) return null;
    return { value: def.key === 'industry' ? industryDisplay(cur).value : cur, updatedAt: (it?.status === 'confirmed' ? it.updatedAt : it?.replaces?.updatedAt) ?? null };
  };
  const files = library.files.filter((f) => f.state === 'pending').map((f): BizPendingItem => {
    const mine = open.filter((x) => x.documentId === f.id);
    return {
      kind: 'file', id: f.id, page: 'files', label: null, value: f.fileName, ref: null, current: null,
      source: { kind: 'document', documentId: f.id, documentName: f.fileName, at: f.createdAt },
      count: mine.length, conflicts: mine.filter((x) => currentOf(x.itemKey, x.value)).length,
    };
  });
  // 整份还没核对的文件，里面的条目跟着文件走；暂不使用的不提醒。
  const loose = open.filter((f) => !f.document || f.document.stage === 'confirmed').map((f): BizPendingItem => ({
    kind: 'finding', id: f.id, page: bizGroup(f.groupKey)?.page ?? 'company', label: f.label, value: f.value, ref: null,
    current: currentOf(f.itemKey, f.value), source: findingSource(f),
  }));
  const items = [...snap.items.values()].filter((i) => i.status === 'pending').map((i): BizPendingItem => ({
    kind: 'item', id: i.key, page: bizGroupOf(i.key).page, label: i.label, value: i.value ?? '', ref: i.ref, current: i.replaces ?? null, source: i.source,
  }));
  const memos = memo.topics.flatMap((t) => t.entries).filter((e) => e.status === 'pending').map((e): BizPendingItem => ({
    kind: 'memo', id: e.id, page: 'notes', label: null, value: e.text, ref: null, current: null, source: e.source,
  }));
  return [...files, ...loose, ...items, ...memos].sort((a, b) => (b.source.at ?? '').localeCompare(a.source.at ?? ''));
}

// —— 汇总 ——

export async function buildBusinessProfileView(user: Actor, answerFactIds: string[]): Promise<BusinessProfileView> {
  const [snap, library, memo, rows] = await Promise.all([
    profileSnapshot(user, answerFactIds),
    libraryView(user),
    memoView(user),
    findingRows(user),
  ]);
  const sections: BizProfileSection[] = BIZ_SECTIONS.map((s) => {
    const items = BIZ_ITEMS.filter((d) => d.section === s.key).map((d) => snap.items.get(d.key)).filter((x): x is BizProfileItem => !!x);
    return { key: s.key, title: s.title, items, pendingCount: items.filter((i) => i.status === 'pending').length };
  });
  const missing: BizProfileMissingItem[] = BIZ_MISSING_ORDER
    .filter((k) => !snap.items.has(k))
    .map((k) => { const d = bizItemDef(k)!; return { key: k, label: d.label, section: d.section, placeholder: d.placeholder ?? '' }; });
  const extras = toExtras(rows);
  const pendings = pendingItems(snap, library, memo, rows);
  return {
    companyName: snap.items.get('company_name')?.value ?? null,
    sections, missing, library, memo, pendingTotal: pendings.length,
    canDiagnose: canDiagnoseFrom(snap),
    layout: bizLayout(confirmedForms(snap).includes('local_store')),
    extras, pendings,
    summary: profileSummary(snap, extras),
    gaps: BIZ_GAPS.filter((g) => !snap.items.has(g.key)).map((g) => ({ key: g.key, label: bizItemDef(g.key)!.label, reason: g.reason })),
  };
}

// —— 写 ——

/** 把写入值规整成要存的文字；不合法抛 BizProfileError。 */
export function normalizeWriteValue(def: BizItemDef, value: unknown): string {
  const parts = Array.isArray(value) ? value.map((v) => String(v ?? '').trim()).filter(Boolean)
    : typeof value === 'string' ? [value.trim()] : [];
  let text: string;
  if (def.multi === 'forms') {
    const keys = parts.flatMap(splitMulti).map((p) => businessFormKeyOf(p) ?? p);
    const labels = [...new Set(keys.map((k) => businessFormLabel(k) ?? k))];
    text = labels.join('、');
  } else if (def.multi === 'labels') {
    text = [...new Set(parts.flatMap(splitMulti))].join('、');
  } else {
    text = parts.join('、');
  }
  if (def.key === 'industry' && text) {
    const pack = industryPackByKey(text) ?? [...INDUSTRY_PACKS, GENERIC_INDUSTRY].find((p) => p.label === text || p.shortLabel === text) ?? null;
    if (pack) text = pack.label;
  }
  if (!text) throw new BizProfileError('内容不能为空', 400, 'BIZ_PROFILE_EMPTY_VALUE');
  const max = def.column === 'tenant_name' ? 40 : BIZ_VALUE_MAX;
  if ([...text].length > max) throw new BizProfileError(`内容太长，最多 ${max} 字`, 400, 'BIZ_PROFILE_VALUE_TOO_LONG');
  return text;
}

async function writeColumn(tx: Prisma.TransactionClient, user: Actor, def: BizItemDef, value: string | null): Promise<void> {
  if (def.column === 'tenant_name') {
    await tx.tenant.update({ where: { id: user.tenantId }, data: { name: value ?? '' } });
    return;
  }
  const existing = await tx.profile.findFirst({ where: { tenantId: user.tenantId }, orderBy: { updatedAt: 'desc' }, select: { id: true } });
  const data = def.column === 'profile_industry' ? { industry: value } : { pain: value };
  if (existing) await tx.profile.update({ where: { id: existing.id }, data });
  else if (value !== null) await tx.profile.create({ data: { ...data, tenantId: user.tenantId } });
  if (def.column === 'profile_industry') await tx.tenant.update({ where: { id: user.tenantId }, data: { industry: value } });
}

const now = () => new Date();

async function supersede(tx: Prisma.TransactionClient, ids: string[]): Promise<void> {
  if (ids.length) await tx.userFact.updateMany({ where: { id: { in: ids } }, data: { status: UserFactStatus.superseded, supersededAt: now() } });
}

async function activeIn(tx: Prisma.TransactionClient, user: Actor, factKey: string): Promise<UserFact[]> {
  return tx.userFact.findMany({ where: { tenantId: user.tenantId, userId: user.id, factKey, status: { in: ACTIVE } }, orderBy: { createdAt: 'desc' } });
}

/** 已确认的值从哪来：用户自己填的、文件里整理出来经用户确认的、用户在对话里直接说的。 */
interface Origin { type: UserFactSourceType; documentId?: string; sessionId?: string | null }
const BY_USER: Origin = { type: UserFactSourceType.manual_edit };

async function createConfirmed(tx: Prisma.TransactionClient, user: Actor, factKey: string, valueText: string, supersedesId: string | null, origin: Origin = BY_USER): Promise<UserFact> {
  return tx.userFact.create({
    data: {
      tenantId: user.tenantId, userId: user.id, factKey, valueText,
      status: UserFactStatus.confirmed, sourceType: origin.type, sourceMessageIds: [],
      sourceDocumentId: origin.documentId ?? null, sourceSessionId: origin.sessionId ?? null,
      supersedesId, confidence: 1, confirmedAt: now(),
    },
  });
}

/**
 * 用户填或改（直接已确认）。返回写下（或沿用）的那条记录 id，供建档记「诊断时」。
 * 在调用方事务里执行，调用方负责加锁（lockKey）。
 */
async function putUserValueTx(tx: Prisma.TransactionClient, user: Actor, def: BizItemDef, text: string, origin: Origin = BY_USER): Promise<string> {
  const current = await activeIn(tx, user, def.factKey);
  if (def.column) {
    await writeColumn(tx, user, def, text);
    const confirmedLog = current.find((f) => f.status === UserFactStatus.confirmed) ?? null;
    if (confirmedLog && normalizeBizText(confirmedLog.valueText) === normalizeBizText(text)) {
      await supersede(tx, current.filter((f) => f.id !== confirmedLog.id).map((f) => f.id));
      return confirmedLog.id;
    }
    await supersede(tx, current.map((f) => f.id));
    return (await createConfirmed(tx, user, def.factKey, text, confirmedLog?.id ?? null, origin)).id;
  }
  const { confirmed, newer } = pickFacts(current);
  if (confirmed && normalizeBizText(confirmed.valueText) === normalizeBizText(text)) {
    await supersede(tx, current.filter((f) => f.id !== confirmed.id).map((f) => f.id));
    await tx.userFact.update({ where: { id: confirmed.id }, data: { reinforcedAt: now() } });
    return confirmed.id;
  }
  await supersede(tx, current.map((f) => f.id));
  return (await createConfirmed(tx, user, def.factKey, text, (newer ?? confirmed)?.id ?? null, origin)).id;
}

/** 核对文件时确认的一条：来源记这份文件；用户改过内容的算用户自己填的（删文件时不跟着删）。调用方在同一事务里改条目状态。 */
export async function putDocumentValueTx(tx: Prisma.TransactionClient, user: Actor, def: BizItemDef, text: string, documentId: string | null): Promise<string> {
  await lockKey(tx, user.id, def.factKey);
  return putUserValueTx(tx, user, def, text, documentId ? { type: UserFactSourceType.document, documentId } : BY_USER);
}

/** 这几项现在的已确认内容（核对页用来提示「和现在的不一样」）。 */
export async function currentValues(user: Actor): Promise<Map<BizProfileItemKey, { value: string; updatedAt: string | null; source: BizProfileSource }>> {
  const d = await load(prisma, user, []);
  const out = new Map<BizProfileItemKey, { value: string; updatedAt: string | null; source: BizProfileSource }>();
  for (const def of BIZ_ITEMS) {
    const r = resolveItem(def, d);
    if (!r?.confirmedValue) continue;
    const old = r.status === 'confirmed' ? null : pickFacts(activeFacts(d, def.factKey)).confirmed;
    out.set(def.key, {
      value: def.key === 'industry' ? industryDisplay(r.confirmedValue).value : r.confirmedValue,
      updatedAt: r.status === 'confirmed' ? r.updatedAt : r.replaces?.updatedAt ?? null,
      source: r.status === 'confirmed' ? r.source : old ? factSource(old, d) : { kind: 'synced', at: null },
    });
  }
  return out;
}

/** 删文件时选了「一起删除」：去掉由它填入、现在还在用的内容。 */
export async function dropDocumentFacts(tx: Prisma.TransactionClient, user: Actor, documentId: string): Promise<number> {
  const rows = await tx.userFact.findMany({ where: { tenantId: user.tenantId, userId: user.id, sourceDocumentId: documentId, status: { in: ACTIVE } } });
  for (const f of rows) {
    await lockKey(tx, user.id, f.factKey);
    const def = BIZ_ITEMS.find((d) => d.factKey === f.factKey);
    if (def?.column && f.status === UserFactStatus.confirmed && normalizeBizText(columnValue(def, await load(tx, user, []))) === normalizeBizText(f.valueText)) await writeColumn(tx, user, def, null);
    await tx.userFact.update({ where: { id: f.id }, data: { status: UserFactStatus.rejected, rejectedAt: now() } });
  }
  return rows.length;
}

/** 记下的那条现在怎么样了（对话里「已填入」那行用）。 */
export async function chatFillStates(user: Actor, refs: string[]): Promise<Map<string, 'filled' | 'pending' | 'undone'>> {
  const ids = refs.map((r) => r.replace(/^fact:/, ''));
  const rows = ids.length ? await prisma.userFact.findMany({ where: { id: { in: ids }, userId: user.id }, select: { id: true, status: true } }) : [];
  const out = new Map<string, 'filled' | 'pending' | 'undone'>();
  for (const r of rows) {
    if (r.status === UserFactStatus.rejected) out.set(`fact:${r.id}`, 'undone');
    else if (r.status === UserFactStatus.pending || r.status === UserFactStatus.asserted) out.set(`fact:${r.id}`, 'pending');
    else out.set(`fact:${r.id}`, 'filled'); // 已确认，或之后又改成了别的
  }
  return out;
}

export async function putUserValue(user: Actor, def: BizItemDef, text: string): Promise<string> {
  return prisma.$transaction(async (tx) => {
    await lockKey(tx, user.id, def.factKey);
    return putUserValueTx(tx, user, def, text);
  });
}

/** 批量写（建档、老用户确认）：每项各自一个事务，顺序执行。 */
export async function putUserValues(user: Actor, entries: Array<[BizItemDef, string]>): Promise<string[]> {
  const ids: string[] = [];
  for (const [def, text] of entries) ids.push(await putUserValue(user, def, text));
  return ids;
}

/** 对话里随口说的：记成待确认，不动已确认值和列。sessionId：老对话的会话；参谋运行时没有会话，传 null。 */
export async function putChatValue(user: Actor, def: BizItemDef, text: string, sessionId: string | null): Promise<void> {
  await noteChatValue(user, def, text, sessionId, false);
}

/**
 * stated = 用户在对话里直接说的（参谋的 record_profile）：这一项原来没有内容就直接填入，和现在的不一样才等确认。
 * 返回写下的那条；和现在的内容一样就什么都不写，返回 null。
 */
export async function noteChatValue(user: Actor, def: BizItemDef, text: string, sessionId: string | null, stated: boolean): Promise<{ ref: string; state: 'filled' | 'pending' } | null> {
  return prisma.$transaction(async (tx) => {
    await lockKey(tx, user.id, def.factKey);
    // 经营形态要对得上目录才算填好，对不上的等用户确认时改。
    if (stated && (def.multi !== 'forms' || formsOf(text).length) && !(await resolveInTx(tx, user, def))) {
      const id = await putUserValueTx(tx, user, def, text, { type: UserFactSourceType.user_message, sessionId });
      return { ref: `fact:${id}`, state: 'filled' as const };
    }
    const current = await activeIn(tx, user, def.factKey);
    const same = current.find((f) => normalizeBizText(f.valueText) === normalizeBizText(text));
    if (same) {
      await tx.userFact.update({ where: { id: same.id }, data: { reinforcedAt: now() } });
      // 已经是确认过的内容：没有新填什么，不给撤销，免得把用户自己填的撤掉。
      return same.status === UserFactStatus.confirmed ? null : { ref: `fact:${same.id}`, state: 'pending' as const };
    }
    if (def.column) {
      const d = await load(tx, user, []);
      if (normalizeBizText(columnValue(def, d)) === normalizeBizText(text)) return null;
    }
    // 旧的待确认（还没人看过的推断）被这句新说法替代；已确认值保持不动。
    await supersede(tx, current.filter((f) => f.status !== UserFactStatus.confirmed).map((f) => f.id));
    const row = await tx.userFact.create({
      data: {
        tenantId: user.tenantId, userId: user.id, factKey: def.factKey, valueText: text,
        status: UserFactStatus.pending, sourceType: UserFactSourceType.user_message, sourceMessageIds: [],
        sourceSessionId: sessionId, confidence: 1,
      },
    });
    return { ref: `fact:${row.id}`, state: 'pending' as const };
  });
}

async function resolveInTx(tx: Prisma.TransactionClient, user: Actor, def: BizItemDef): Promise<Resolved | null> {
  return resolveItem(def, await load(tx, user, []));
}

/** 确认显示着的那条待确认。已经是已确认且 ref 对得上 → 幂等返回。 */
export async function confirmItem(user: Actor, def: BizItemDef, ref: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockKey(tx, user.id, def.factKey);
    const r = await resolveInTx(tx, user, def);
    if (!r) throw new BizProfileError('这一项现在没有可确认的内容', 404, 'BIZ_PROFILE_ITEM_NOT_FOUND');
    if (r.ref !== ref) throw new BizProfileError('这一项刚刚有变化，请刷新后再试', 409, 'BIZ_PROFILE_ITEM_CHANGED');
    if (r.status === 'confirmed') return;
    if (r.kind === 'legacy') {
      await createConfirmed(tx, user, def.factKey, r.value, null);
      return;
    }
    const others = (await activeIn(tx, user, def.factKey)).filter((f) => f.id !== r.factId);
    await supersede(tx, others.map((f) => f.id));
    if (def.column) await writeColumn(tx, user, def, r.value);
    await tx.userFact.update({ where: { id: r.factId! }, data: { status: UserFactStatus.confirmed, confirmedAt: now() } });
  });
}

/** 删除显示着的那条。删的是唯一一条时，必填项回到「还缺」。 */
export async function deleteItem(user: Actor, def: BizItemDef, ref: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await lockKey(tx, user.id, def.factKey);
    const r = await resolveInTx(tx, user, def);
    if (!r) throw new BizProfileError('这一项已经没有内容了', 404, 'BIZ_PROFILE_ITEM_NOT_FOUND');
    if (r.ref !== ref && r.logRef !== ref) throw new BizProfileError('这一项刚刚有变化，请刷新后再试', 409, 'BIZ_PROFILE_ITEM_CHANGED');
    if (r.kind === 'legacy') {
      await tx.userFact.create({
        data: {
          tenantId: user.tenantId, userId: user.id, factKey: def.factKey, valueText: r.value,
          status: UserFactStatus.rejected, sourceType: UserFactSourceType.manual_edit, sourceMessageIds: [], rejectedAt: now(),
        },
      });
      return;
    }
    if (r.kind === 'column') {
      await writeColumn(tx, user, def, null);
      const logs = (await activeIn(tx, user, def.factKey)).filter((f) => f.status === UserFactStatus.confirmed);
      if (logs.length) await tx.userFact.updateMany({ where: { id: { in: logs.map((f) => f.id) } }, data: { status: UserFactStatus.rejected, rejectedAt: now() } });
      return;
    }
    await tx.userFact.update({ where: { id: r.factId! }, data: { status: UserFactStatus.rejected, rejectedAt: now() } });
  });
}

// —— 军师记事的写 ——

/** 「诸葛记下的」给参谋和制作团看的部分：对话里提到、资料项装不下的事。新的在前。 */
export async function profileNotes(user: Actor, take = 40): Promise<{ text: string; confirmed: boolean }[]> {
  const rows = await prisma.memory.findMany({
    where: { tenantId: user.tenantId, userId: user.id, category: { not: null }, OR: [{ expiresAt: null }, { expiresAt: { gt: now() } }] },
    orderBy: { createdAt: 'desc' }, take, select: { text: true, confirmedAt: true },
  });
  return rows.map((r) => ({ text: r.text, confirmed: !!r.confirmedAt }));
}

/**
 * 用户在对话里让记的一件事。说的是某个资料项（name 对得上目录）就填那一项：原来没有直接填入，和现在的不一样等他核对；
 * 其余的记进「诸葛记下的」。同一句再记一次不会多出一条。
 */
export async function rememberFromChat(user: Actor, input: { name?: string; text: string; habit?: boolean }): Promise<{ state: 'filled' | 'pending' | 'same' | 'noted'; label: string | null }> {
  const text = input.text.replace(/\s+/g, ' ').trim();
  if (!text) throw new BizProfileError('内容不能为空', 400, 'BIZ_PROFILE_EMPTY_VALUE');
  if ([...text].length > BIZ_VALUE_MAX) throw new BizProfileError(`内容太长，最多 ${BIZ_VALUE_MAX} 字`, 400, 'BIZ_PROFILE_VALUE_TOO_LONG');
  if (maskSensitive(text).found.length) throw new BizProfileError('证件号和银行卡号不会记入资料', 400, 'BIZ_PROFILE_SENSITIVE');
  const name = input.name?.trim();
  const def = name ? BIZ_ITEMS.find((d) => d.label === name || d.key === name) : undefined;
  if (def) {
    const noted = await noteChatValue(user, def, normalizeWriteValue(def, text), null, true);
    return { state: noted?.state ?? 'same', label: def.label };
  }
  await rememberStated({ tenantId: user.tenantId, userId: user.id, agentKey: 'general', category: input.habit ? 'rapport' : 'company', text });
  return { state: 'noted', label: null };
}

async function assertMemo(user: Actor, id: string): Promise<void> {
  if (SP_FIELDS[id]) return;
  const row = await prisma.memory.findFirst({ where: { id, tenantId: user.tenantId, userId: user.id }, select: { id: true } });
  if (!row) throw new BizProfileError('这条记事不存在或已删除', 404, 'BIZ_MEMO_NOT_FOUND');
}

export async function confirmMemo(user: Actor, id: string): Promise<void> {
  await assertMemo(user, id);
  if (SP_FIELDS[id]) return; // 战略档案带出的几条本来就算已确认
  await prisma.memory.updateMany({ where: { id, tenantId: user.tenantId, userId: user.id, confirmedAt: null }, data: { confirmedAt: now() } });
}

export async function editMemo(user: Actor, id: string, text: string): Promise<void> {
  const t = text.trim();
  if (!t) throw new BizProfileError('内容不能为空', 400, 'BIZ_PROFILE_EMPTY_VALUE');
  if ([...t].length > BIZ_VALUE_MAX) throw new BizProfileError(`内容太长，最多 ${BIZ_VALUE_MAX} 字`, 400, 'BIZ_PROFILE_VALUE_TOO_LONG');
  await assertMemo(user, id);
  const sp = SP_FIELDS[id];
  if (sp) {
    const v = t.startsWith(sp.prefix) ? t.slice(sp.prefix.length).trim() : t;
    const r = await prisma.strategicProfile.updateMany({ where: { userId: user.id, tenantId: user.tenantId }, data: { [sp.field]: sp.field === 'stage' ? v.slice(0, 60) : v.slice(0, 300) } });
    if (!r.count) throw new BizProfileError('这条记事不存在或已删除', 404, 'BIZ_MEMO_NOT_FOUND');
    return;
  }
  await updateOwnMemory(user.tenantId, user.id, id, t);
  await prisma.memory.updateMany({ where: { id, tenantId: user.tenantId, userId: user.id }, data: { confirmedAt: now() } });
}

export async function deleteMemo(user: Actor, id: string): Promise<void> {
  await assertMemo(user, id);
  const sp = SP_FIELDS[id];
  if (sp) {
    await prisma.strategicProfile.updateMany({ where: { userId: user.id, tenantId: user.tenantId }, data: { [sp.field]: '' } });
    return;
  }
  await deleteUserMemory(user.tenantId, user.id, id);
}
