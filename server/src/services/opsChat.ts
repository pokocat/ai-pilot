// 运营方案第五段：参谋团对话（画板 6.1 对话栏）。契约 docs/OPS_PLAN_SEGMENT5_CONTRACT.md §2。
// 对话本身走现有持久生成链路（generationRequest → generationWorker），这里只管：
// 谁来接话（代码定）、给参谋看的材料、回答末尾协议块的解析、动作按权限执行、对话页的读。
import { Prisma, type OpsPlanGrant, type Session } from '@prisma/client';
import { z } from 'zod';
import type {
  ChatAsk, ChatReply, OpsAdvisorKey, OpsChatAction, OpsChatMessage, OpsChatView, OpsPlanStageView, OpsPlanTask, OpsReplyMeta,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { coerceJson, structured } from '../llm/gateway.js';
import { asksFromLoose, extractAsks } from '../llm/schema.js';
import { featureFlagPayload } from './featureFlag.js';
import {
  OPS_ADVISORS, OPS_CHAT_DAILY_DEFAULT, OPS_CORE_ADVISORS, OPS_RELAY_MAX, OPS_ROUTE_KEYWORDS,
  isCoreAdvisor, type OpsCoreAdvisor,
} from '../data/opsAdvisors.js';
import { OPS_BIZ_METRICS, opsBizDefsFor, opsBizLabel } from '../data/opsPlan.js';
import { BIZ_ITEMS, bizGroupOf, bizItemDef } from '../data/businessProfile.js';
import { LOBBY_PREFIX, OpsPlanError, grantTasks, isOpen, userGrant, type StoredTopic } from './opsPlanGrant.js';
import { addDays, weekOf } from './opsSchedule.js';
import { loadOpsPrompt, draftTopics, writeTopics } from './opsTopics.js';
import { queueRegistrationsQuietly } from './opsRegister.js';
import { applyWeekAdjustments, weekReviewView } from './opsWeekly.js';
import { chatFillStates, normalizeWriteValue, noteChatValue, profileExtras, profileSnapshot, BizProfileError } from './businessProfile.js';
import { readOnboardingState } from './bizOnboarding.js';
import { diagnosisState } from './opsDiagnosis.js';
import { userForm } from './opsMetrics.js';
import { bizRows, writeBizForUser } from './opsBiz.js';
import { advisorSettings, permOf, specialistCards, type AdvisorSettings } from './opsTeam.js';
import { advisorEnabledFor } from './advisorFlag.js';
import { conversationOf, sessionOf } from './opsConversation.js';
import { expiredActions } from './opsActionExpiry.js';
import { maskSensitive } from './sensitive.js';
import type { OpsTurn } from './generationRequest.js';
import type { MessageRef } from '../llm/schema.js';

type Actor = { id: string; tenantId: string };

/** 「日常安排」对应的会话（没有就建）；其他几段见 opsConversation。 */
export async function opsChatSession(user: Actor, row: OpsPlanGrant): Promise<Session> {
  return prisma.session.findUniqueOrThrow({ where: { id: await sessionOf(user, await conversationOf(user, row)) } });
}

// —— 每天条数 ——

/** 收费规则开关：true = 参谋团对话也要军师套餐、扣军师 token 额度（统筹的 B）；缺省 false（A）。 */
export async function requireJunshiPlan(): Promise<boolean> {
  const p = await featureFlagPayload('ops-plan') as { advisorRequireJunshiPlan?: unknown } | null;
  return p?.advisorRequireJunshiPlan === true;
}

export async function chatDailyLimit(): Promise<number> {
  const p = await featureFlagPayload('ops-plan') as { advisorDailyMessages?: unknown } | null;
  const n = Number(p?.advisorDailyMessages);
  return Number.isInteger(n) && n > 0 ? n : OPS_CHAT_DAILY_DEFAULT;
}

/** 发之前查：今天的条数用完 429。 */
export async function assertChatLeft(row: OpsPlanGrant): Promise<void> {
  const limit = await chatDailyLimit();
  const used = row.chatDate === dateKey(now()) ? row.chatCount : 0;
  if (used >= limit) throw new OpsPlanError(`今天的 ${limit} 条已经用完，明天 0 点恢复`, 429, 'OPS_CHAT_DAILY_LIMIT');
}

/** 真建了一轮才记一条（同一 clientRequestId 重发接回原来那轮，不再记）。并发时可能多出一两条，可以接受。 */
export async function countChat(grantId: string): Promise<void> {
  const today = dateKey(now());
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opschat:count:${grantId}`}))`;
    const g = await tx.opsPlanGrant.findUniqueOrThrow({ where: { id: grantId }, select: { chatDate: true, chatCount: true } });
    await tx.opsPlanGrant.update({ where: { id: grantId }, data: { chatDate: today, chatCount: (g.chatDate === today ? g.chatCount : 0) + 1 } });
  });
}

/** 同一 clientRequestId 已经建过的那一轮（重发时沿用当时定好的参谋，不重新分配）。 */
export async function existingTurn(userId: string, clientRequestId: string): Promise<OpsTurn | undefined> {
  const j = await prisma.generationJob.findUnique({ where: { userId_clientRequestId: { userId, clientRequestId } }, select: { requestJson: true } });
  return j ? turnOf(j.requestJson) : undefined;
}

async function dailyLeft(row: OpsPlanGrant): Promise<number> {
  const used = row.chatDate === dateKey(now()) ? row.chatCount : 0;
  return Math.max(0, (await chatDailyLimit()) - used);
}

// —— 谁来接话 ——

const RouteSchema = z.object({ advisor: z.enum(OPS_CORE_ADVISORS) });
export type RouteModel = (args: { system: string; user: string }) => Promise<OpsCoreAdvisor | null>;
const defaultRouteModel: RouteModel = async (args) => (await structured(RouteSchema, {
  system: args.system, user: args.user, maxTokens: 40, allowAux: true,
}).catch(() => null))?.advisor ?? null;
let routeModel: RouteModel = defaultRouteModel;
export function __setOpsRouteModelForTest(fn: RouteModel | null): void { routeModel = fn ?? defaultRouteModel; }

export function keywordAdvisors(text: string): OpsCoreAdvisor[] {
  return (Object.keys(OPS_ROUTE_KEYWORDS) as (keyof typeof OPS_ROUTE_KEYWORDS)[])
    .filter((k) => OPS_ROUTE_KEYWORDS[k].some((w) => text.includes(w)));
}

export const handoffText = (to: string) => `诸葛把这条交给${OPS_ADVISORS[to].name}（${OPS_ADVISORS[to].role}）`;

/** @ 了谁就是谁；没 @ 先按关键词，只命中一位才算；否则问一次便宜的模型；都不行由诸葛接。 */
export async function routeAdvisor(grantId: string, text: string, to: OpsCoreAdvisor | null): Promise<OpsTurn> {
  if (to) return { grantId, to, advisor: to, handoff: null };
  const hits = keywordAdvisors(text);
  let advisor: OpsCoreAdvisor = 'jun';
  if (hits.length === 1) advisor = hits[0];
  else {
    const picked = await routeModel({
      system: `${loadOpsPrompt('ops-advisor-route.md')}\n\n输出 JSON：{"advisor":"jun"}`,
      user: text.slice(0, 600),
    }).catch(() => null);
    if (picked && isCoreAdvisor(picked)) advisor = picked;
  }
  return { grantId, to: null, advisor, handoff: advisor === 'jun' ? null : { from: 'jun', to: advisor, text: handoffText(advisor) } };
}

/**
 * 参谋团对话的模型用量，按开通汇总（供以后定价）。来源 token_usage：对话主调用按 sessionId 记账，
 * 按这份开通的各段对话加总（已删除的对话不在内）。谁来接话的辅助调用不挂会话，不在内（量很小）。
 */
export async function opsChatUsage(grantId: string): Promise<{ grantId: string; sessionId: string | null; messages: number; inputTokens: number; outputTokens: number; totalTokens: number; costYuan: number }> {
  const ids = (await prisma.session.findMany({ where: { opsGrantId: grantId }, orderBy: { createdAt: 'asc' }, select: { id: true } })).map((s) => s.id);
  if (!ids.length) return { grantId, sessionId: null, messages: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costYuan: 0 };
  const [agg, messages] = await Promise.all([
    prisma.tokenUsage.aggregate({ where: { sessionId: { in: ids } }, _sum: { inputTokens: true, outputTokens: true, totalTokens: true, costMicros: true } }),
    prisma.message.count({ where: { sessionId: { in: ids }, role: 'assistant' } }),
  ]);
  return {
    grantId, sessionId: ids[0], messages,
    inputTokens: agg._sum.inputTokens ?? 0, outputTokens: agg._sum.outputTokens ?? 0, totalTokens: agg._sum.totalTokens ?? 0,
    costYuan: Math.round((agg._sum.costMicros ?? 0) / 100) / 10_000,
  };
}

// —— 给参谋看的材料（拼进这一轮的系统提示词） ——

const MATERIAL_CHARS = 9000;

/** 企业资料那几行（参谋团和开通前的诸葛共用）。 */
async function profileLines(user: Actor): Promise<string[]> {
  const state = await readOnboardingState(user.id);
  const [snap, extras] = await Promise.all([profileSnapshot(user, state.answerFactIds), profileExtras(user)]);
  const M = ['【企业资料】'];
  const waiting: string[] = [];
  for (const d of BIZ_ITEMS) {
    const it = snap.items.get(d.key);
    if (!it?.value) continue;
    const sure = it.status === 'confirmed' ? it.value : it.replaces?.value;
    if (sure) M.push(`- ${d.label}：${sure}`);
    if (it.status !== 'confirmed') waiting.push(`${d.label}：${it.value}`);
  }
  for (const e of extras) M.push(`- ${e.label}：${e.value}`);
  if (M.length === 1) M.push('（还没有）');
  if (waiting.length) M.push(`【老板还没确认的】（不能当事实用，也不要写进方案和内容；要用先问老板）：${waiting.join('；')}`);
  return M;
}

/** 开通前那段单独放着，每段对话都看不到它的原文，这里带上老板自己说的最近几句。 */
async function saidBefore(user: Actor, grantId: string): Promise<string[]> {
  const conv = await prisma.opsConversation.findUnique({ where: { grantId_key: { grantId, key: 'before' } }, select: { sessionId: true } });
  if (!conv?.sessionId) return [];
  const rows = await prisma.message.findMany({ where: { sessionId: conv.sessionId, role: 'user' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 6, select: { contentJson: true } });
  return rows.reverse().map((r) => ((r.contentJson as { text?: string } | null)?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean);
}

export const isLobbyTurn = (turn: OpsTurn) => turn.grantId.startsWith(LOBBY_PREFIX);
const LOBBY_PAGE_LABEL: Record<string, string> = {
  welcome: '首页（还没开始诊断）', onboard: '诊断中（在回答 4 个问题）', diagnose: '诊断结果', market: '方案市场',
  market_skip: '方案市场（跳过了诊断）', plan: '方案详情', checkout: '开通页（确认提醒时间、参谋权限、付款）',
};

/** 开通前的诸葛：人设 + 开通前的规矩 + 企业资料、诊断、页面上的方案。 */
async function lobbySystemBlock(user: Actor, turn: OpsTurn): Promise<string> {
  const L = [
    '【本轮你的身份】（以下人设优先于上面的角色设定。）',
    loadOpsPrompt('ops-advisor-jun.md'),
    '',
    loadOpsPrompt('ops-lobby.md'),
  ];
  const M: string[] = ['', '======== 材料 ========', ...await profileLines(user)];
  const diag = (await diagnosisState(user)).diagnosis;
  if (diag) {
    M.push('【诊断】', `主要问题：${diag.mainProblem}`);
    diag.findings.forEach((f, i) => M.push(`发现 ${i + 1}：${f.text}`));
    M.push(`第一步：${diag.firstStep.title}。${diag.firstStep.detail}`);
    if (diag.recommendation) M.push(`推荐方案：${diag.recommendation.planName}${diag.recommendation.reason ? `（${diag.recommendation.reason}）` : ''}`);
    if (diag.general) M.push('（经营形态或行业没填，这份诊断是按行业一般情况写的。）');
  } else {
    M.push('【诊断】', '（还没做诊断）');
  }
  const lobby = turn.lobby;
  M.push('【老板现在在看的页面】', lobby?.page ? LOBBY_PAGE_LABEL[lobby.page] ?? lobby.page : '（没说）');
  M.push('【页面上的方案】（名称｜类型｜周期｜价格｜内容条数｜介绍｜阶段）');
  if (!lobby?.plans.length) M.push('（页面没给）');
  for (const p of lobby?.plans ?? []) {
    M.push(`- ${p.name}｜${p.kind === 'creator' ? '达人方案' : p.kind === 'official' ? '官方方案' : '-'}｜${p.cycleDays ? `${p.cycleDays} 天` : '-'}｜${p.priceYuan != null ? `¥${p.priceYuan}` : '页面没写价格'}｜${p.contentCount != null ? `${p.contentCount} 条` : '-'}｜${p.intro ?? '-'}｜${p.stages.length ? p.stages.map((s) => `${s.name} ${s.days} 天`).join('、') : '-'}`);
  }
  return `${L.join('\n')}\n${M.join('\n').slice(0, MATERIAL_CHARS)}`;
}

export async function opsSystemBlock(user: Actor, turn: OpsTurn): Promise<string> {
  if (isLobbyTurn(turn)) return lobbySystemBlock(user, turn);
  const row = await userGrant(user, turn.grantId);
  const def = OPS_ADVISORS[turn.advisor];
  const settings = await advisorSettings(row);
  const L: string[] = [
    '【本轮你的身份】（以下人设优先于上面的角色设定。你在参谋团的群里回老板的消息。）',
    loadOpsPrompt(`ops-advisor-${turn.advisor}.md`),
  ];
  if (turn.handoff) L.push(`（这条老板没指定找谁，诸葛分给了你。）`);
  if (turn.to) L.push(`（老板 @ 了你。）`);
  const mine = settings.get(turn.advisor);
  if (def.grants && mine) {
    L.push('', '【你的权限】');
    for (const g of def.grants) L.push(`- ${g.label}：${mine.grants[g.key] === 'auto' ? '直接做' : '先问老板'}`);
  }
  L.push('', loadOpsPrompt('ops-advisor-protocol.md'));

  const M: string[] = ['', '======== 材料 ========', ...await profileLines(user)];
  const before = await saidBefore(user, row.id);
  if (before.length) M.push('【开通方案前老板说过的】（只当背景，和这次说的不一致时以这次为准）', ...before.map((t) => `- ${t}`));
  M.push('【可以记的企业资料】', BIZ_ITEMS.map((d) => `${d.key}（${d.label}）`).join('、'));
  const form = await userForm(user);
  M.push('【可以记的经营数据】', opsBizDefsFor(form).map((d) => `${d.key}（${opsBizLabel(d, form)}，${d.unit}）`).join('、'));
  // 系统里真记着的数（2026-12-09 真实模型验证：参谋说「记上了」却没带动作，下一轮又照着自己说过的话说「已经记过」）。
  const biz = (await bizRows(user, form)).filter((b) => b.value != null);
  M.push('【系统里记着的经营数据】', biz.length
    ? biz.map((b) => `${b.label}${b.periodLabel ? `（${b.periodLabel}）` : ''}：${b.value} ${b.unit}${b.status === 'pending' ? '（待老板确认）' : ''}`).join('；')
    : '（还没有）');

  const diag = (await diagnosisState(user)).diagnosis;
  M.push('【诊断】', diag ? `主要问题：${diag.mainProblem}；第一步：${diag.firstStep.title}` : '（还没做诊断）');

  const startDate = dateKey(row.startAt!);
  const today = dateKey(now());
  const { stages, tasks } = await grantTasks(row);
  const stage = stages.find((s) => s.startDate <= today && today <= s.endDate) ?? null;
  const day = today < startDate ? 0 : Math.round((Date.parse(today) - Date.parse(startDate)) / 86_400_000) + 1;
  M.push('【方案】', `${row.planName}｜${stage ? `${stage.name}，` : ''}第 ${day} 天｜开始于 ${startDate}`);
  const week = Math.max(1, weekOf(startDate, today));
  M.push('【本周和下周的任务】（编号｜日期｜类型｜标题｜状态）');
  const near = tasks.filter((t) => t.week === week || t.week === week + 1);
  if (!near.length) M.push('（没有）');
  for (const t of near) M.push(`- ${t.id}｜${t.date}｜${t.contentLabel}｜${t.title ?? '（还没出选题）'}｜${t.statusLabel}${t.status === 'scheduled' || t.status === 'returned' ? '' : '（已开始制作）'}`);

  for (const w of [week - 1, week].filter((n) => n >= 1)) {
    const v = await weekReviewView(user, row.id, String(w)).catch(() => null);
    if (!v) continue;
    const s = v.summary;
    M.push(`【第 ${w} 周数据】（${v.startDate} 到 ${v.endDate}）`,
      `计划 ${s.planned} 条，发布 ${s.published} 条；播放 ${s.plays}；完播 ${s.completionRate ?? '-'}%；同城 ${s.localShare ?? '-'}%；涨粉 ${s.followersGained}；${v.funnelLabels[0]} ${s.leads}，${v.funnelLabels[1]} ${s.consults}，${v.funnelLabels[2]} ${s.deals}`);
    if (v.missing.length) M.push(`还没回填的内容：${v.missing.map((m) => m.title ?? m.date).join('、')}`);
    if (v.judgments?.length) M.push(`复盘判断：${v.judgments.map((j) => j.text).join('；')}`);
    const applied = new Set(v.applied.map((a) => a.adjustmentId));
    const open = (v.adjustments ?? []).filter((a) => !applied.has(a.id));
    if (open.length) M.push(`第 ${w} 周复盘还没采纳的调整：${open.map((a) => `${a.title}（${a.desc}）`).join('；')}`);
  }
  return `${L.join('\n')}\n${M.join('\n').slice(0, MATERIAL_CHARS)}`;
}

// —— 回答末尾的协议块 ——

const BlockSchema = z.object({
  relay: z.array(z.object({ advisor: z.string(), text: z.string() })).optional().catch(undefined),
  quote: z.string().optional().catch(undefined),
  action: z.object({ type: z.string(), label: z.string().optional(), params: z.record(z.unknown()).optional() }).optional().catch(undefined),
}).passthrough();
type Block = z.infer<typeof BlockSchema>;

/** 去掉末尾的 <ops>…</ops>（没写完的尾巴也去掉）。解析不出只要正文。 */
/**
 * 追问：标准 ```ask 照旧（extractAsks）；另收模型学着 <ops> 写成的 <ask>…</ask>（2026-12-09 三边联调，deepseek-v4.1-flash），
 * 标签一律从正文去掉（没写完的尾巴也去掉），能解析的并进 asks，最多 4 个。只在运营方案的对话里用，原军师对话不变。
 */
export function opsAsks(text: string): { text: string; asks?: ChatAsk[] } {
  const tagged: ChatAsk[] = [];
  let body = text.replace(/<ask>([\s\S]*?)<\/ask>/g, (_m, json: string) => { tagged.push(...(asksFromLoose(json.trim()) ?? [])); return ''; });
  const open = body.lastIndexOf('<ask>');
  if (open >= 0) { tagged.push(...(asksFromLoose(body.slice(open + 5).trim()) ?? [])); body = body.slice(0, open); }
  const a = extractAsks(body.replace(/\n{3,}/g, '\n\n').trim());
  const asks = [...(a.asks ?? []), ...tagged].slice(0, 4);
  return { text: a.text, ...(asks.length ? { asks } : {}) };
}

export function splitOpsBlock(text: string): { text: string; block: Block | null } {
  const at = text.lastIndexOf('<ops>');
  if (at < 0) return { text, block: null };
  const rest = text.slice(at + 5);
  const end = rest.indexOf('</ops>');
  const json = end >= 0 ? rest.slice(0, end) : rest;
  const clean = `${text.slice(0, at)}${end >= 0 ? rest.slice(end + 6) : ''}`.trim();
  const parsed = coerceJson(BlockSchema, json);
  return { text: clean, block: parsed.ok ? parsed.data : null };
}

const str = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const LABEL: Record<OpsChatAction['type'], string> = {
  retopic: '调整计划', apply_week: '采纳调整', revise: '提交修改', record_profile: '查看并确认', record_biz: '查看并确认',
};

/** 核对动作：参数照材料、谁能提、按权限定「直接做 / 先问你」。不合规的直接丢掉。 */
export async function checkAction(row: OpsPlanGrant, advisor: string, raw: Block['action'], settings: AdvisorSettings): Promise<OpsChatAction | null> {
  if (!raw) return null;
  const p = raw.params ?? {};
  const mk = (type: OpsChatAction['type'], params: Record<string, unknown>, mode: 'auto' | 'confirm'): OpsChatAction => ({
    type, label: str(raw.label, 12) ?? LABEL[type], params, state: 'pending', mode, result: null,
  });
  const task = async (open: boolean) => {
    const id = str(p.taskId, 64);
    if (!id) return null;
    const { rows } = await grantTasks(row);
    const o = rows.find((r) => r.id === id);
    if (!o) return null;
    return open ? (isOpen(o) ? o : null) : (o.opsStartedAt ? o : null);
  };
  switch (raw.type) {
    case 'retopic': {
      if (advisor !== 'bian' && advisor !== 'grow') return null;
      const direction = str(p.direction, 200);
      const o = await task(true);
      if (!o || !direction) return null;
      return mk('retopic', { taskId: o.id, direction }, permOf(settings, advisor, advisor === 'bian' ? 'swap_topics' : 'campaign_adjust'));
    }
    case 'apply_week': {
      if (advisor !== 'jun') return null;
      const week = Number(p.week);
      if (!Number.isInteger(week) || week < 1) return null;
      const v = await weekReviewView({ id: row.userId!, tenantId: row.tenantId! }, row.id, String(week)).catch(() => null);
      const applied = new Set(v?.applied.map((a) => a.adjustmentId) ?? []);
      if (!(v?.adjustments ?? []).some((a) => !applied.has(a.id))) return null;
      return mk('apply_week', { week }, permOf(settings, 'jun', 'adjust_plan'));
    }
    case 'revise': {
      if (advisor !== 'bian') return null;
      const note = str(p.note, 300);
      const o = await task(false);
      if (!o || !note) return null;
      return mk('revise', { taskId: o.id, note }, 'confirm');
    }
    case 'record_profile': {
      const key = str(p.key, 40);
      const value = str(p.value, 200);
      if (!key || !value || !bizItemDef(key)) return null;
      return mk('record_profile', { key, value }, 'auto');
    }
    case 'record_biz': {
      if (advisor !== 'jun' && advisor !== 'grow') return null;
      const key = str(p.key, 40);
      const value = Number(p.value);
      const month = typeof p.month === 'string' && /^\d{4}-\d{2}$/.test(p.month) ? p.month : null;
      if (!key || !OPS_BIZ_METRICS.some((d) => d.key === key) || !Number.isFinite(value)) return null;
      return mk('record_biz', { key, value, ...(month ? { month } : {}) }, 'auto');
    }
    default: return null;
  }
}

/** Worker 落库前：去掉协议块，挂上参谋、交接、接话、可复制的一段、动作。 */
export async function finishOpsReply(user: Actor, turn: OpsTurn, reply: ChatReply): Promise<ChatReply> {
  const { text, block } = splitOpsBlock(reply.text ?? '');
  if (isLobbyTurn(turn)) {
    // 开通前只有诸葛，没有接话、可复制的一段和动作；模型万一写了协议块也只去掉。
    const a = opsAsks(text);
    return {
      ...reply, text: a.text, ...(a.asks?.length ? { asks: a.asks } : {}),
      ops: { advisor: 'jun', to: null, handoff: null, relay: [], quote: null, tool: null, action: null },
    };
  }
  const row = await userGrant(user, turn.grantId).catch(() => null);
  const settings = row ? await advisorSettings(row).catch(() => null) : null;
  const relay = (block?.relay ?? [])
    .filter((r) => isCoreAdvisor(r.advisor) && r.advisor !== turn.advisor && r.text.trim())
    .slice(0, OPS_RELAY_MAX)
    .map((r) => ({ advisor: r.advisor as OpsAdvisorKey, text: r.text.trim().slice(0, 300) }));
  const ops: OpsReplyMeta = {
    advisor: turn.advisor as OpsAdvisorKey,
    to: (turn.to as OpsAdvisorKey | null) ?? null,
    handoff: turn.handoff as OpsReplyMeta['handoff'],
    relay,
    quote: str(block?.quote, 2000),
    tool: null,
    action: row && settings ? await checkAction(row, turn.advisor, block?.action, settings).catch(() => null) : null,
  };
  // 模型有时把 ```ask 写在协议块前面：网关只剥末尾的那段，协议块去掉后它才到末尾（2026-12-09 真实模型验证，正文里漏出原始 JSON）。
  const a = opsAsks(text);
  return { ...reply, text: a.text, ...(a.asks?.length ? { asks: a.asks } : {}), ops };
}

// —— 动作执行 ——

export const MESSAGE_SELECT = { id: true, sessionId: true, role: true, contentJson: true, refsJson: true, createdAt: true } as const;

async function patchAction(messageId: string, fn: (a: OpsChatAction) => OpsChatAction | null): Promise<OpsChatAction | null> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsaction:${messageId}`}))`;
    const m = await tx.message.findUniqueOrThrow({ where: { id: messageId }, select: { contentJson: true } });
    const c = m.contentJson as unknown as ChatReply;
    const cur = c?.ops?.action;
    if (!cur) return null;
    const next = fn(cur);
    if (!next) return null;
    await tx.message.update({ where: { id: messageId }, data: { contentJson: { ...c, ops: { ...c.ops!, action: next } } as unknown as Prisma.InputJsonValue } });
    return next;
  });
}

async function execute(user: Actor, row: OpsPlanGrant, sessionId: string, a: OpsChatAction, note?: string): Promise<string | Pick<OpsChatAction, 'result' | 'profile'>> {
  const p = a.params as Record<string, unknown>;
  switch (a.type) {
    case 'retopic': {
      const { rows } = await grantTasks(row);
      const o = rows.find((r) => r.id === p.taskId);
      if (!o || !isOpen(o)) throw new OpsPlanError('这条已经开始制作，不能再换选题', 409, 'OPS_TASK_STARTED');
      const week = weekOf(dateKey(row.startAt!), o.date);
      const { topics } = await draftTopics(row, week, {
        taskIds: [o.id], overwrite: true,
        directions: [{ contentType: (o.contentType ?? 'persona') as never, title: String(p.direction), desc: '' }],
      });
      if (!topics.size) throw new OpsPlanError('这次选题没写好，请再试一次', 502, 'TOPICS_INVALID');
      const written = await prisma.$transaction((tx) => writeTopics(tx, topics, true));
      if (!written.length) throw new OpsPlanError('这条已经开始制作，不能再换选题', 409, 'OPS_TASK_STARTED');
      await queueRegistrationsQuietly(row.id);
      const before = (o.opsTopicJson as StoredTopic | null)?.title;
      const after = topics.get(o.id)!.title;
      return before ? `已把《${before}》换成《${after}》` : `已出选题《${after}》`;
    }
    case 'apply_week': {
      const week = Number(p.week);
      const v = await weekReviewView(user, row.id, String(week));
      const applied = new Set(v.applied.map((x) => x.adjustmentId));
      const ids = (v.adjustments ?? []).filter((x) => !applied.has(x.id)).map((x) => x.id).slice(0, 3);
      if (!ids.length) return `第 ${week} 周的调整已经都采纳了`;
      await applyWeekAdjustments(user, row.id, String(week), { adjustmentIds: ids });
      return `已采纳第 ${week} 周复盘的 ${ids.length} 条调整`;
    }
    case 'revise':
      return note?.trim().slice(0, 60) || '已提交修改';
    case 'record_profile': {
      const def = bizItemDef(String(p.key))!;
      // 证件号、银行卡号不记（契约 §10.4）。
      if (maskSensitive(String(p.value)).found.length) return { result: '证件号和银行卡号不会记入资料' };
      const value = normalizeWriteValue(def, p.value);
      const noted = await noteChatValue(user, def, value, sessionId, true);
      if (!noted) return { result: `「${def.label}」已经是这样` };
      const page = bizGroupOf(def.key).page;
      return {
        result: noted.state === 'filled' ? `已填入「${page === 'person' ? '个人资料' : '企业资料'}」` : `「${def.label}」和现在的不一样，请核对`,
        profile: { key: def.key, label: def.label, value, page, ref: noted.ref, state: noted.state },
      };
    }
    case 'record_biz': {
      await writeBizForUser(user, String(p.key), { value: Number(p.value), ...(p.month ? { month: p.month } : {}), origin: 'chat', sessionId });
      const d = OPS_BIZ_METRICS.find((x) => x.key === p.key)!;
      return `已记下${opsBizLabel(d, await userForm(user))}，等你确认`;
    }
  }
}

async function runAction(user: Actor, row: OpsPlanGrant, messageId: string, sessionId: string, from: OpsChatAction['mode'], note?: string): Promise<OpsChatAction | null> {
  // 「先问你」的动作没做成（failed）时，你可以再点一次重试；直接做的动作不在这里重试。
  // decidedAt 记你点的时间，参谋团页的「今天的协作」靠它画「你 · 10:20 …」这一步。
  const open = (a: OpsChatAction) => a.state === 'pending' || (from === 'confirm' && a.state === 'failed');
  const claimed = await patchAction(messageId, (a) => (open(a) && a.mode === from
    ? { ...a, state: 'running', ...(from === 'confirm' ? { decidedAt: now().toISOString() } : {}) } : null));
  if (!claimed) return null;
  try {
    const out = await execute(user, row, sessionId, claimed, note);
    return patchAction(messageId, (a) => ({ ...a, state: 'done', ...(typeof out === 'string' ? { result: out } : out) }));
  } catch (error) {
    const msg = error instanceof OpsPlanError || error instanceof BizProfileError ? error.message : '没做成，请稍后再试';
    return patchAction(messageId, (a) => ({ ...a, state: 'failed', result: msg }));
  }
}

/** Worker 收尾后：权限是「直接做」的动作由服务端直接做。 */
export async function runOpsAutoAction(user: Actor, turn: OpsTurn, messageId: string): Promise<void> {
  const m = await prisma.message.findUnique({ where: { id: messageId }, select: MESSAGE_SELECT });
  const a = (m?.contentJson as unknown as ChatReply | null)?.ops?.action;
  if (!m || !a || a.mode !== 'auto' || a.state !== 'pending') return;
  const row = await userGrant(user, turn.grantId);
  if (row.status !== 'active') return;
  await runAction(user, row, messageId, m.sessionId, 'auto');
}

const decisionSchema = z.object({ decision: z.enum(['accept', 'reject']), result: z.string().max(60).optional() }).strict();

/** 用户点「先问你」的动作。 */
export async function decideAction(user: Actor, grantId: string, messageId: string, body: unknown): Promise<OpsChatMessage> {
  const parsed = decisionSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError('参数不合法', 400, 'BAD_REQUEST');
  const row = await userGrant(user, grantId);
  const m = await prisma.message.findFirst({
    where: { id: messageId, role: 'assistant', session: { opsGrantId: row.id, userId: user.id, tenantId: user.tenantId } },
    select: MESSAGE_SELECT,
  });
  const a = (m?.contentJson as unknown as ChatReply | null)?.ops?.action;
  if (!m || !a) throw new OpsPlanError('这条消息没有要处理的事', 404, 'OPS_ACTION_NOT_FOUND');
  // 没做成的（failed）也能再处理：重试或暂不处理。
  const open = (x: OpsChatAction) => x.state === 'pending' || x.state === 'failed';
  if (a.mode !== 'confirm' || !open(a)) throw new OpsPlanError('这件事已经处理过了', 409, 'OPS_ACTION_SETTLED');
  if (row.status === 'active' && (await expiredActions(row, [{ at: m.createdAt, action: a }])).size) throw new OpsPlanError('这条建议已过期，不能再确认', 409, 'OPS_ACTION_EXPIRED');
  if (parsed.data.decision === 'reject') {
    const done = await patchAction(m.id, (x) => (open(x) ? { ...x, state: 'rejected', result: null, decidedAt: now().toISOString() } : null));
    if (!done) throw new OpsPlanError('这件事已经处理过了', 409, 'OPS_ACTION_SETTLED');
  } else {
    if (row.status !== 'active') throw new OpsPlanError('这份方案已经撤销', 409, 'OPS_PLAN_REVOKED');
    const done = await runAction(user, row, m.id, m.sessionId, 'confirm', parsed.data.result);
    if (!done) throw new OpsPlanError('这件事已经处理过了', 409, 'OPS_ACTION_SETTLED');
  }
  const fresh = await prisma.message.findUniqueOrThrow({ where: { id: m.id }, select: MESSAGE_SELECT });
  return toChatMessage(fresh, new Map());
}

// —— 对话页 ——

type MessageRow = { id: string; role: string; contentJson: Prisma.JsonValue; refsJson?: Prisma.JsonValue; createdAt: Date };

export function toChatMessage(m: MessageRow, turns: Map<string, OpsTurn>): OpsChatMessage {
  const c = (m.contentJson ?? {}) as unknown as ChatReply & { text?: string };
  if (m.role === 'user') {
    const t = turns.get(m.id);
    const refs = Array.isArray(m.refsJson) ? m.refsJson as unknown as MessageRef[] : [];
    return {
      id: m.id, at: m.createdAt.toISOString(), mine: true, to: (t?.to as OpsAdvisorKey | null) ?? null, advisor: null,
      text: c.text ?? '', handoff: null, relay: [], quote: null, tool: null, action: null,
      ...(refs.length ? { refs } : {}),
    };
  }
  const o = c.ops;
  return {
    id: m.id, at: m.createdAt.toISOString(), mine: false, to: o?.to ?? null, advisor: o?.advisor ?? 'jun',
    text: c.text ?? '', handoff: o?.handoff ?? null, relay: o?.relay ?? [], quote: o?.quote ?? null, tool: o?.tool ?? null,
    action: o?.action ?? null,
    ...(c.asks?.length ? { asks: c.asks } : {}),
    ...(c.truncated ? { truncated: true } : {}),
  };
}

function involves(m: OpsChatMessage, k: string, turn: OpsTurn | undefined): boolean {
  if (m.mine) return turn?.to === k || turn?.advisor === k;
  return m.advisor === k || m.handoff?.to === k || m.relay.some((r) => r.advisor === k);
}

export const turnOf = (j: Prisma.JsonValue): OpsTurn | undefined => {
  const t = (j as { ops?: OpsTurn } | null)?.ops;
  return t && typeof t.advisor === 'string' ? t : undefined;
};

const VIEW_WINDOW = 1000;

export async function opsChatView(user: Actor, grantId: string, q: { conversation?: string; advisor?: string; before?: string; limit?: string }): Promise<OpsChatView> {
  const row = await userGrant(user, grantId);
  const filter = q.advisor && q.advisor !== 'all' ? q.advisor : null;
  if (filter && !isCoreAdvisor(filter)) throw new OpsPlanError('没有这位参谋', 404, 'OPS_ADVISOR_NOT_FOUND');
  const limit = Math.min(100, Math.max(1, Number(q.limit) || 30));
  const conv = await conversationOf(user, row, q.conversation);
  // 只查看的、换到参谋运行时的不建会话：没有就是空的
  const sessionId = conv.readOnly || await advisorEnabledFor(row.id) ? conv.sessionId : await sessionOf(user, conv);
  const session = sessionId ? await prisma.session.findUnique({ where: { id: sessionId }, select: { id: true, activeGenerationId: true } }) : null;
  const rows = !session ? [] : await prisma.message.findMany({
    where: { sessionId: session.id, role: { in: ['user', 'assistant'] } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: VIEW_WINDOW, select: MESSAGE_SELECT,
  });
  if (session && !q.before) await prisma.session.updateMany({ where: { id: session.id }, data: { lastReadAt: now() } });
  const jobs = !session ? [] : await prisma.generationJob.findMany({
    where: { sessionId: session.id, userMessageId: { in: rows.filter((r) => r.role === 'user').map((r) => r.id) } },
    select: { userMessageId: true, requestJson: true },
  });
  const turns = new Map<string, OpsTurn>();
  for (const j of jobs) { const t = turnOf(j.requestJson); if (t && j.userMessageId) turns.set(j.userMessageId, t); }
  let all = rows.map((r) => toChatMessage(r, turns));
  for (const a of await expiredActions(row, all.map((m) => ({ at: m.at, action: m.action })))) a.state = 'expired';
  const fills = all.flatMap((m) => (m.action?.profile ? [m.action.profile] : []));
  const fillNow = await chatFillStates(user, fills.map((f) => f.ref));
  for (const f of fills) f.state = fillNow.get(f.ref) ?? 'undone';
  const pending = new Map<string, number>();
  for (const m of all) {
    if (m.advisor && m.action?.mode === 'confirm' && m.action.state === 'pending') pending.set(m.advisor, (pending.get(m.advisor) ?? 0) + 1);
  }
  if (filter) all = all.filter((m) => involves(m, filter, turns.get(m.id)));
  if (q.before) {
    const i = all.findIndex((m) => m.id === q.before);
    all = i >= 0 ? all.slice(i + 1) : all;
  }
  const page = all.slice(0, limit);

  let generating: OpsChatView['generating'] = null;
  if (session?.activeGenerationId) {
    const job = await prisma.generationJob.findUnique({ where: { id: session.activeGenerationId }, select: { id: true, status: true, requestJson: true } });
    const t = job && !['completed', 'truncated', 'failed', 'cancelled'].includes(job.status) ? turnOf(job.requestJson) : undefined;
    if (job && t) generating = { generationId: job.id, advisor: t.advisor as OpsAdvisorKey };
  }

  const today = dateKey(now());
  const { stages, tasks } = await grantTasks(row);
  const stage = stages.find((s) => s.startDate <= today && today <= s.endDate) ?? null;
  const startDate = dateKey(row.startAt!);
  const day = today < startDate ? 0 : Math.round((Date.parse(today) - Date.parse(startDate)) / 86_400_000) + 1;
  return {
    sessionId: session?.id ?? '',
    conversationId: conv.id,
    title: conv.title,
    readOnly: conv.readOnly,
    header: {
      planName: row.planName,
      stageLine: stage ? `${stage.name} · 第 ${day} 天` : null,
      diagnosed: !!(await diagnosisState(user)).diagnosis,
      sellJunshiPlan: false,
    },
    advisors: OPS_CORE_ADVISORS.map((k) => ({ ...advisorCard(k), pending: pending.get(k) ?? 0 })),
    specialists: await specialistCards(),
    generating,
    messages: page.reverse(),
    hasMore: all.length > limit,
    dailyLeft: await dailyLeft(row),
    quickAsks: quickAsks(stages, tasks, today),
  };
}

/**
 * 输入框上方的快捷问题（画板 6.1）：每位最多 2 条，按当前计划拼，只用计划里真有的标题、阶段和类型，不带数字。
 * 画板上那几句是美甲店的示例，不照抄；跟生意无关的通用问法（露脸、口头禅、朋友圈）各家都能用。
 */
export function quickAsks(stages: OpsPlanStageView[], tasks: OpsPlanTask[], today: string): OpsChatView['quickAsks'] {
  const out: OpsChatView['quickAsks'] = [];
  const add = (advisor: OpsChatView['quickAsks'][number]['advisor'], text: string | null) => {
    if (text && out.filter((q) => q.advisor === advisor).length < 2) out.push({ advisor, text });
  };
  const stage = stages.find((s) => s.startDate <= today && today <= s.endDate) ?? null;
  const next = stage ? stages.find((s) => s.index === stage.index + 1) ?? null : stages.find((s) => s.startDate > today) ?? null;
  const open = (t: OpsPlanTask) => t.status === 'scheduled' || t.status === 'returned';
  const week = tasks.filter((t) => t.date >= today && t.date <= addDays(today, 6) && open(t));
  const shoot = week.find((t) => t.material === 'shoot');
  const titled = week.find((t) => t.title);

  add('jun', shoot ? '这周还要拍什么' : week.length ? '这周的安排为什么这样排' : null);
  add('jun', next ? `${next.name}什么时候开始` : null);
  add('bian', titled ? `《${titled.title}》开头怎么更抓人` : null);
  add('bian', stage ? `再写几个${tasks.find((t) => t.stageIndex === stage.index)?.contentLabel ?? ''}选题` : null);
  add('ip', '出镜要不要露脸');
  add('ip', '想一句口头禅');
  const selling = !!stage && (stage.adCapPercent ?? 0) > 0;
  add('grow', selling ? '团购定什么价合适' : '团购什么时候能挂');
  add('grow', '老客怎么带新客');
  add('copy', '帮我写条朋友圈');
  add('copy', '问价格的评论怎么回');
  return out;
}

export function advisorCard(k: string) {
  const d = OPS_ADVISORS[k];
  return { key: d.key as OpsAdvisorKey, name: d.name, role: d.role, title: d.title, skills: d.skills, duty: d.duty, tier: d.tier as 'core' | 'plus' };
}

