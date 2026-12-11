// 运营方案 · 企业资料：把现有几处数据拼成画板 4.2 的六块，并提供逐项的填 / 改 / 确认 / 删。
// 不新建资料表：企业名称、行业、最想先解决的问题用现有列（Tenant.name / Profile.industry / Profile.pain），
// 其余项是 UserFact（biz.* 与两个现有 key）。BrandKit、案卷目标、Profile.stage、company.* 只作为旧数据带出，不往里写。
// 契约：docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md §2、§3。
import { createHash } from 'node:crypto';
import { Prisma, UserFactSourceType, UserFactStatus, type UserFact } from '@prisma/client';
import type {
  BizLibraryFile,
  BizLibraryFileState,
  BizLibraryView,
  BizMemoView,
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
  BIZ_ITEMS,
  BIZ_MISSING_ORDER,
  BIZ_SECTIONS,
  BIZ_VALUE_MAX,
  bizItemDef,
  businessFormKeyOf,
  businessFormLabel,
  splitMulti,
  type BizItemDef,
} from '../data/businessProfile.js';
import { BIZ_CATEGORIES, bizCategoryLabel } from '../data/bizCategories.js';
import { INDUSTRY_PACKS, GENERIC_INDUSTRY, industryPackByKey, resolveIndustryPack } from '../data/industryPacks.js';
import { buildMemoryLibrary } from './memoryLibrary.js';
import { deleteUserMemory, updateOwnMemory } from './memory.js';
import { getQuota } from './knowledgePipeline.js';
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
    return { kind: 'document', documentId: f.sourceDocumentId, documentName: f.sourceDocumentId ? d.documents.get(f.sourceDocumentId) ?? null : null, at: iso(f.createdAt) };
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

// —— 资料库 ——

function extLabel(fileType: string | null, fileName: string): string {
  const raw = (fileType || fileName.split('.').pop() || '').toLowerCase().replace(/^.*\//, '');
  const map: Record<string, string> = {
    docx: 'DOC', doc: 'DOC', xlsx: 'XLS', xls: 'XLS', csv: 'XLS', pptx: 'PPT', ppt: 'PPT',
    jpeg: 'JPG', jpg: 'JPG', png: 'PNG', pdf: 'PDF', md: 'MD', markdown: 'MD', txt: 'TXT', html: 'HTML',
    mp4: 'MP4', mp3: 'MP3', m4a: 'M4A', 'vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOC',
  };
  return map[raw] ?? (raw ? raw.slice(0, 4).toUpperCase() : '文件');
}

function fileState(stage: string, status: string): BizLibraryFileState {
  if (status === 'failed') return 'failed';
  if (stage === 'confirmed') return 'done';
  if (stage === 'optimized') return 'pending';
  return status === 'ready' ? 'new' : 'organizing';
}

async function libraryView(user: Actor): Promise<BizLibraryView> {
  const where = { tenantId: user.tenantId, userId: user.id, sourceType: 'upload' };
  const [rows, grouped, staged, quota] = await Promise.all([
    prisma.knowledgeItem.findMany({
      where, orderBy: { createdAt: 'desc' }, take: 200,
      select: { id: true, fileName: true, title: true, fileType: true, stage: true, status: true, bizCategory: true, batchId: true, error: true, createdAt: true },
    }),
    prisma.knowledgeItem.groupBy({ by: ['bizCategory'], where, _count: { _all: true } }),
    prisma.knowledgeItem.groupBy({ by: ['stage', 'status'], where, _count: { _all: true } }),
    getQuota({ tenantId: user.tenantId, userId: user.id }),
  ]);
  const steps = { new: 0, organizing: 0, pending: 0, done: 0 };
  for (const g of staged) {
    const st = fileState(g.stage, g.status);
    if (st !== 'failed') steps[st] += g._count._all;
  }
  const byCat = new Map<string, number>();
  for (const g of grouped) {
    const key = g.bizCategory && BIZ_CATEGORIES.some((c) => c.key === g.bizCategory) ? g.bizCategory : 'unknown';
    byCat.set(key, (byCat.get(key) ?? 0) + g._count._all);
  }
  const files: BizLibraryFile[] = rows.map((r) => {
    const name = displayUploadName(bestUploadName(r.fileName, r.title));
    const category = r.bizCategory && BIZ_CATEGORIES.some((c) => c.key === r.bizCategory) ? r.bizCategory : 'unknown';
    return {
      id: r.id, fileName: name, ext: extLabel(r.fileType, name), category, categoryLabel: bizCategoryLabel(category),
      state: fileState(r.stage, r.status), extractedCount: null, batchId: r.batchId,
      error: r.status === 'failed' ? r.error ?? null : null, createdAt: r.createdAt.toISOString(),
    };
  });
  return {
    steps,
    categories: BIZ_CATEGORIES.map((c) => ({ key: c.key, label: c.label, count: byCat.get(c.key) ?? 0 })),
    files,
    quota,
    pendingCount: steps.pending,
  };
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
  return { total: lib.total, groups, updatedAt: lib.updatedAt, pendingCount };
}

// —— 汇总 ——

export async function buildBusinessProfileView(user: Actor, answerFactIds: string[]): Promise<BusinessProfileView> {
  const [snap, library, memo] = await Promise.all([
    profileSnapshot(user, answerFactIds),
    libraryView(user),
    memoView(user),
  ]);
  const sections: BizProfileSection[] = BIZ_SECTIONS.map((s) => {
    const items = BIZ_ITEMS.filter((d) => d.section === s.key).map((d) => snap.items.get(d.key)).filter((x): x is BizProfileItem => !!x);
    return { key: s.key, title: s.title, items, pendingCount: items.filter((i) => i.status === 'pending').length };
  });
  const missing: BizProfileMissingItem[] = BIZ_MISSING_ORDER
    .filter((k) => !snap.items.has(k))
    .map((k) => { const d = bizItemDef(k)!; return { key: k, label: d.label, section: d.section, placeholder: d.placeholder ?? '' }; });
  const pendingTotal = sections.reduce((a, s) => a + s.pendingCount, 0) + library.pendingCount + memo.pendingCount;
  return {
    companyName: snap.items.get('company_name')?.value ?? null,
    sections, missing, library, memo, pendingTotal,
    canDiagnose: canDiagnoseFrom(snap),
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

async function createConfirmed(tx: Prisma.TransactionClient, user: Actor, factKey: string, valueText: string, supersedesId: string | null): Promise<UserFact> {
  return tx.userFact.create({
    data: {
      tenantId: user.tenantId, userId: user.id, factKey, valueText,
      status: UserFactStatus.confirmed, sourceType: UserFactSourceType.manual_edit, sourceMessageIds: [],
      supersedesId, confidence: 1, confirmedAt: now(),
    },
  });
}

/**
 * 用户填或改（直接已确认）。返回写下（或沿用）的那条记录 id，供建档记「诊断时」。
 * 在调用方事务里执行，调用方负责加锁（lockKey）。
 */
async function putUserValueTx(tx: Prisma.TransactionClient, user: Actor, def: BizItemDef, text: string): Promise<string> {
  const current = await activeIn(tx, user, def.factKey);
  if (def.column) {
    await writeColumn(tx, user, def, text);
    const confirmedLog = current.find((f) => f.status === UserFactStatus.confirmed) ?? null;
    if (confirmedLog && normalizeBizText(confirmedLog.valueText) === normalizeBizText(text)) {
      await supersede(tx, current.filter((f) => f.id !== confirmedLog.id).map((f) => f.id));
      return confirmedLog.id;
    }
    await supersede(tx, current.map((f) => f.id));
    return (await createConfirmed(tx, user, def.factKey, text, confirmedLog?.id ?? null)).id;
  }
  const { confirmed, newer } = pickFacts(current);
  if (confirmed && normalizeBizText(confirmed.valueText) === normalizeBizText(text)) {
    await supersede(tx, current.filter((f) => f.id !== confirmed.id).map((f) => f.id));
    await tx.userFact.update({ where: { id: confirmed.id }, data: { reinforcedAt: now() } });
    return confirmed.id;
  }
  await supersede(tx, current.map((f) => f.id));
  return (await createConfirmed(tx, user, def.factKey, text, (newer ?? confirmed)?.id ?? null)).id;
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
  await prisma.$transaction(async (tx) => {
    await lockKey(tx, user.id, def.factKey);
    const current = await activeIn(tx, user, def.factKey);
    const same = current.find((f) => normalizeBizText(f.valueText) === normalizeBizText(text));
    if (same) {
      await tx.userFact.update({ where: { id: same.id }, data: { reinforcedAt: now() } });
      return;
    }
    if (def.column) {
      const d = await load(tx, user, []);
      if (normalizeBizText(columnValue(def, d)) === normalizeBizText(text)) return;
    }
    // 旧的待确认（还没人看过的推断）被这句新说法替代；已确认值保持不动。
    await supersede(tx, current.filter((f) => f.status !== UserFactStatus.confirmed).map((f) => f.id));
    await tx.userFact.create({
      data: {
        tenantId: user.tenantId, userId: user.id, factKey: def.factKey, valueText: text,
        status: UserFactStatus.pending, sourceType: UserFactSourceType.user_message, sourceMessageIds: [],
        sourceSessionId: sessionId, confidence: 1,
      },
    });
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
    if (r.ref !== ref) throw new BizProfileError('这一项刚刚有变化，请刷新后再试', 409, 'BIZ_PROFILE_ITEM_CHANGED');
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
