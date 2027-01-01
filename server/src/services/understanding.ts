import { prisma } from '../db.js';
import { loadStrategicProfile, loadForces } from './strategicProfile.js';
import { loadBattleForces, battleForcesLine } from './forces.js';
import type { ClientUnderstanding, ClientUnderstandingSection } from '../../../shared/contracts';

type UserForUnderstanding = {
  id: string;
  tenantId: string;
  name: string;
  tenant?: { name: string; industry?: string | null; stage?: string | null } | null;
};

const TITLE = '个人档案';
const SUBTITLE = '军师有多了解你的生意';

// extraJson 里这些键有专门处理（战略档案 md 整块注入 / 结构化天势字段），
// 不要再被 profileExtraLines 截断成 160 字塞进「创业路径」。
const RESERVED_EXTRA_KEYS = new Set(['dossier', 'bazi', '八字', '战略档案', 'decisionLog', 'prophecyLog']);

function clean(v: unknown, max = 120): string {
  return typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '';
}

export function isPlaceholderCustomerLabel(v: unknown): boolean {
  const s = clean(v, 40);
  if (!s) return true;
  if (/^(用户|企业|公司|租户)\d+$/.test(s)) return true;
  return ['用户', '企业', '公司', '微信用户', '匿名用户', '未命名', '测试用户', '测试企业'].includes(s);
}

export function meaningfulCustomerLabel(v: unknown, max = 120): string {
  const s = clean(v, max);
  return isPlaceholderCustomerLabel(s) ? '' : s;
}

function pushUnique(list: string[], value: unknown, max = 4) {
  const v = clean(value);
  if (v && !list.includes(v) && list.length < max) list.push(v);
}

function profileExtraLines(extra: unknown): string[] {
  if (!extra || typeof extra !== 'object') return [];
  const out: string[] = [];
  const aliases: Record<string, string> = {
    story: '创业经历',
    journey: '创业路径',
    path: '发展路径',
    founderStory: '创业故事',
    difficulty: '遇到困难',
    goal: '阶段目标',
    创业故事: '创业故事',
    创业路径: '创业路径',
    遇到困难: '遇到困难',
    阶段目标: '阶段目标',
  };
  const entries = Object.entries(extra as Record<string, unknown>);
  for (const [key, value] of entries) {
    if (RESERVED_EXTRA_KEYS.has(key)) continue;
    const text = clean(value, 160);
    if (!text) continue;
    const label = aliases[key] ?? (/[a-zA-Z]/.test(key) ? '' : key);
    pushUnique(out, label ? `${label}：${text}` : text, 4);
  }
  return out;
}

function section(key: string, title: string, items: string[], emptyText: string): ClientUnderstandingSection {
  return { key, title, items, emptyText };
}

export async function buildClientUnderstanding(user: UserForUnderstanding): Promise<ClientUnderstanding> {
  const now = new Date();
  const tenantPromise = user.tenant
    ? Promise.resolve(user.tenant)
    : prisma.tenant.findUnique({ where: { id: user.tenantId }, select: { name: true, industry: true, stage: true } });

  const [tenant, profile, memories, projects, knowledge, sessions, reports] = await Promise.all([
    tenantPromise,
    prisma.profile.findFirst({ where: { tenantId: user.tenantId }, orderBy: { updatedAt: 'desc' } }),
    prisma.memory.findMany({
      where: {
        tenantId: user.tenantId,
        userId: user.id,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: [{ weight: 'desc' }, { createdAt: 'desc' }],
      take: 8,
    }),
    prisma.project.findMany({
      where: { tenantId: user.tenantId, userId: user.id, status: 'active' },
      orderBy: { updatedAt: 'desc' },
      take: 4,
    }),
    prisma.knowledgeItem.findMany({
      where: { tenantId: user.tenantId, userId: user.id, OR: [{ stage: 'confirmed' }, { extractState: null }] },
      orderBy: { createdAt: 'desc' },
      take: 6,
    }),
    prisma.session.findMany({
      where: { tenantId: user.tenantId, userId: user.id },
      orderBy: { updatedAt: 'desc' },
      take: 4,
    }),
    prisma.reportDoc.findMany({
      where: { tenantId: user.tenantId, userId: user.id },
      orderBy: { updatedAt: 'desc' },
      take: 4,
    }),
  ]);

  const userName = meaningfulCustomerLabel(user.name);
  const tenantName = meaningfulCustomerLabel(tenant?.name);

  const identity: string[] = [];
  pushUnique(identity, userName ? `服务对象：${userName}` : '');
  pushUnique(identity, tenantName ? `企业/品牌：${tenantName}` : '');
  pushUnique(identity, profile?.industry || tenant?.industry ? `行业：${profile?.industry ?? tenant?.industry}` : '');
  pushUnique(identity, profile?.stage || tenant?.stage ? `阶段：${profile?.stage ?? tenant?.stage}` : '');

  const journey = profileExtraLines(profile?.extraJson);
  for (const p of projects) pushUnique(journey, p.summary ? `项目《${p.name}》：${p.summary}` : `项目《${p.name}》正在推进`, 5);
  for (const s of sessions) pushUnique(journey, `近期讨论：${s.title}`, 5);

  const difficulties: string[] = [];
  pushUnique(difficulties, profile?.pain ? `当前最关注：${profile.pain}` : '');
  for (const m of memories) {
    if (/(难|痛点|问题|压力|瓶颈|现金流|增长|融资|组织|竞争|客户|获客|转化|利润)/.test(m.text)) {
      pushUnique(difficulties, m.text, 5);
    }
  }
  for (const k of knowledge) {
    if (/(todo|decision|insight)/i.test(k.kind)) pushUnique(difficulties, k.title ? `${k.title}：${k.text}` : k.text, 5);
  }

  const materials: string[] = [];
  for (const m of memories) pushUnique(materials, m.text, 6);
  for (const k of knowledge) pushUnique(materials, k.title ? `资料《${k.title}》` : k.text, 6);
  for (const r of reports) pushUnique(materials, `报告《${r.title}》v${r.currentVersion}`, 6);

  const nextQuestions: string[] = [];
  if (!userName) nextQuestions.push('以后军师怎么称呼你？');
  if (!tenantName) nextQuestions.push('你的公司、门店或品牌叫什么？');
  if (!profile?.industry) nextQuestions.push('你现在主要做哪个行业或品类？');
  if (!profile?.stage) nextQuestions.push('业务处在起步、增长、规模化还是稳定经营阶段？');
  if (!profile?.pain) nextQuestions.push('这段时间最卡你的经营问题是什么？');
  if (!journey.length) nextQuestions.push('你是怎么开始这门生意的，中间经历过哪几个关键转折？');

  const evidenceCount = {
    profile: profile ? 1 : 0,
    memories: memories.length,
    projects: projects.length,
    knowledge: knowledge.length,
    sessions: sessions.length,
  };
  const evidenceTotal = evidenceCount.profile + evidenceCount.memories + evidenceCount.projects + evidenceCount.knowledge + evidenceCount.sessions;
  const maturity = evidenceTotal === 0 && !identity.length ? 'empty' : nextQuestions.length > 2 ? 'forming' : 'ready';
  const summary = maturity === 'empty'
    ? '我还没有足够资料下判断。把基本情况补齐，后面的建议才能贴着你的真实业务走。'
    : maturity === 'forming'
      ? `我已经拿到 ${evidenceTotal} 条经营线索，能给初步判断；关键背景还得补，免得我替你假设业务事实。`
      : `我已经攒下 ${evidenceTotal} 条经营线索，后面咨询、复盘和出方案都能拿它当底稿。`;

  const updatedAtCandidates = [
    profile?.updatedAt,
    ...memories.map((m) => m.createdAt),
    ...projects.map((p) => p.updatedAt),
    ...knowledge.map((k) => k.createdAt),
    ...sessions.map((s) => s.updatedAt),
  ].filter(Boolean) as Date[];
  const updatedAt = updatedAtCandidates.length
    ? new Date(Math.max(...updatedAtCandidates.map((d) => d.getTime()))).toISOString()
    : null;

  // 战略档案 md：整块注入（§9.2 跨会话续接的核心），存在时作为专门 section，不走截断逻辑。
  const dossierRaw = profile?.extraJson && typeof profile.extraJson === 'object'
    ? (profile.extraJson as Record<string, unknown>).dossier
    : undefined;
  const dossierText = typeof dossierRaw === 'string' ? dossierRaw.trim().slice(0, 6000) : '';
  const sections: ClientUnderstandingSection[] = [
    section('identity', '经营身份', identity, '还没记录你的称呼、公司、行业和阶段。'),
    section('journey', '创业路径', journey, '还没形成创业路径。可以告诉军师：你怎么开始、做过哪些转折、现在走到哪一步。'),
    section('difficulties', '当前难题', difficulties, '还没记录明确难题。后续咨询会先追问关键约束，再给建议。'),
    section('materials', '已存资料', materials, '还没有长期线索。对话、案卷、方案和资料库都会慢慢存到这里。'),
  ];
  if (dossierText) sections.push(section('dossier', '战略档案（持续累积）', [dossierText], '还没有战略档案。'));

  // 战略档案真结论（战局 hero 优先展示「主要矛盾」而非通用摘要，修 hero 标签与内容不符）
  const strategic = await loadStrategicProfile(user.id).catch(() => null);
  const forces = await loadForces(user.id).catch(() => null); // L-6：市势/人势研判结论
  const battle = await loadBattleForces(user.id).catch(() => null); // V7-04：结构化三势

  return {
    title: TITLE,
    subtitle: SUBTITLE,
    maturity,
    summary,
    mainContradiction: strategic?.mainContradiction || null,
    positioning: strategic?.positioning || null,
    forces,
    battleForces: battle?.forces ?? null,
    battleForcesAt: battle?.at ?? null,
    sections,
    nextQuestions: nextQuestions.slice(0, 4),
    evidenceCount,
    updatedAt,
  };
}

export function understandingContextLines(understanding: ClientUnderstanding): string[] {
  const lines = [`${understanding.title}：${understanding.summary}`];
  for (const s of understanding.sections) {
    if (s.items.length) lines.push(`${s.title}：${s.items.join('；')}`);
  }
  const forcesLine = battleForcesLine(understanding.battleForces ?? null); // V7-04：三势摘要（禁 AI 自算）
  if (forcesLine) lines.push(forcesLine);
  if (understanding.nextQuestions.length) lines.push(`待补问题：${understanding.nextQuestions.join('；')}`);
  return lines;
}
