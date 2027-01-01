// 参谋运行时的活动：流程里所有碰数据库、读文件、取时间的事都在这里（流程代码必须可重放）。
// 活动是「至少执行一次」：每个写操作都带去重键（消息）或按（流程编号 + 工具调用编号）幂等（写工具、奏折）。
// 业务规则一律调 server 里的函数（bridge.ts），这里只做参数校验、幂等和写消息。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { ApplicationFailure } from '@temporalio/common';
import type { AdvisorBrief, AdvisorCard, AdvisorScriptCard, AdvisorTaskStatus } from '../../shared/contracts';
import {
  ADVISOR_CORE_KEYS, ADVISOR_NAMES, ADVISOR_PRESENCE_TTL_MS, ORDER_SELECT, addDays, advisorAttachmentMaterial, advisorGrantList, advisorLimits, advisorSettings,
  advisorTaskTimeoutMs, applyWeekAdjustments, bizItemDef, bizRows, board, checkTopic, dateKey, draftTopics, gatherEvidence, generateWeekReview, grantTasks, isOpen, libraryPassages,
  itemOrEmpty, missingOf, now, permOf, prisma, profileExtras, profileNotes, profileSnapshot, putChatValue, putUserValue, queueRegistrationsQuietly, readOnboardingState, rememberFromChat, weekOf, weekReviewView,
  writeTopics, type AdvisorKey, type AdvisorLimits, type OrderRow, type StoredTopic,
} from './bridge.js';

// —— 测试 seam：在写进计划并提交之后、活动返回之前抛一次错（验证重试不会把写成的说成没写）。真实路径不走。 ——
let faultAfterWrite = 0;
export function __failAfterWriteForTest(times: number): void { faultAfterWrite = times; }

// —— 提示词（沿用 loadOpsPrompt 的约定：server/prompts/*.md，不写进代码） ——

const PROMPT_DIR = fileURLToPath(new URL('../../server/prompts/', import.meta.url));
function prompt(name: string): string {
  let t = '';
  try { t = readFileSync(join(PROMPT_DIR, name), 'utf8').trim(); } catch { /* 下面报 */ }
  if (!t) throw ApplicationFailure.nonRetryable(`提示词 ${name} 缺失`, 'AdvisorPromptMissing');
  return t;
}
export type Prompts = Record<AdvisorKey, string>;
const prompts = (): Prompts => Object.fromEntries(ADVISOR_CORE_KEYS.map((k) => [k, prompt(`advisor-${k}.md`)])) as Prompts;
const isAdvisorKey = (k: unknown): k is AdvisorKey => typeof k === 'string' && (ADVISOR_CORE_KEYS as readonly string[]).includes(k);

// —— 小工具 ——

/** 参谋说的话按军师界面的规矩收一下：不要 Markdown 记号、不用破折号、不说「您」。 */
export function tidy(text: string): string {
  return text
    .replace(/\*\*|__|`/g, '')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/——|—/g, '，')
    .replace(/您/g, '你')
    .replace(/，{2,}/g, '，')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 600);
}

const mmdd = (d: string) => d.slice(5);
const NAME: Record<string, string> = { boss: '老板', jun: '诸葛', bian: '易谋', ip: '鸣璋', grow: '青衍', copy: '墨言', system: '系统' };

async function grantRow(grantId: string) {
  const row = await prisma.opsPlanGrant.findUnique({ where: { id: grantId } });
  if (!row) throw ApplicationFailure.nonRetryable(`开通不存在：${grantId}`, 'AdvisorGrantMissing');
  return row;
}

// —— 对话 ——

export interface Setup { prompts: Prompts; limits: AdvisorLimits; enabled: boolean }

/** 对话流程开始时读一次：提示词、上限、还在不在名单里。一条流程从头到尾用同一版提示词。 */
export async function loadChatSetup(input: { grantId: string }): Promise<Setup> {
  const enabled = (await advisorGrantList()).includes(input.grantId);
  return { prompts: prompts(), limits: await advisorLimits(), enabled };
}

export type ChatTurn = { skip: true } | { skip: false; text: string; to: AdvisorKey | null; toName: string | null; context: string; /** 老板这条在哪段对话，空 = 日常安排；回复写回同一段。 */ conversationId: string | null };

/** 处理老板的第 seq 条：已经回复过的跳过（信号重发、流程重启）；否则给出老板的话、点名给谁、最近的对话。 */
export async function chatTurn(input: { grantId: string; seq: number; history: number }): Promise<ChatTurn> {
  const msg = await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId: input.grantId, seq: input.seq } } });
  if (!msg || msg.from !== 'boss') return { skip: true };
  if (await board.findAdvisorMessage(input.grantId, `reply:${input.seq}`)) return { skip: true };
  const rows = await board.recentAdvisorMessages(input.grantId, msg.conversationId, input.history, input.seq - 1);
  const raw = (msg.metaJson as { to?: string | null } | null)?.to ?? null;
  const to = isAdvisorKey(raw) ? raw : null;
  return { skip: false, text: msg.text, to, toName: to ? NAME[to] : null, context: await contextText(input.grantId, rows), conversationId: msg.conversationId };
}

const CARD_NAME: Record<string, string> = {
  topics: '选题', review: '周复盘', plan_change: '计划调整', copy: '文案', reply: '评论回复', campaign: '活动建议', persona: '人设建议', tone: '口吻检查', note: '一份整理',
};
const MEMORIAL_STATE: Record<string, string> = { pending: '老板还没批', approved: '老板批准了', rejected: '老板驳回了', expired: '过期没批' };

async function contextText(grantId: string, rows: Awaited<ReturnType<typeof board.recentAdvisorMessages>>): Promise<string> {
  const ids = rows.filter((r) => r.kind === 'memorial').map((r) => (r.metaJson as { memorialId?: string } | null)?.memorialId).filter((x): x is string => !!x);
  const ms = new Map((ids.length ? await prisma.advisorMemorial.findMany({ where: { id: { in: ids } } }) : []).map((m) => [m.id, m]));
  const lines = rows.map((r) => {
    const who = NAME[r.from] ?? r.from;
    const meta = (r.metaJson ?? {}) as { card?: unknown; brief?: AdvisorBrief; memorialId?: string; to?: string | null };
    switch (r.kind) {
      case 'card': {
        const c = board.cardOf(meta.card);
        if (c?.type === 'script') return `${who}交了一条脚本：${c.date}《${c.title}》`;
        return `${who}交了${c ? CARD_NAME[c.type] ?? '一张卡' : '一张卡'}：${r.text}`;
      }
      case 'dispatch': return `${who}：${r.text}`;
      case 'memorial': {
        const m = meta.memorialId ? ms.get(meta.memorialId) : undefined;
        return `${who}递了奏折：${m?.summary ?? r.text}（${m ? MEMORIAL_STATE[m.status] ?? m.status : '状态不明'}${m?.reason ? `，原因：${m.reason}` : ''}）`;
      }
      default: {
        if (r.from !== 'boss') return `${who}：${r.text}`;
        const refs = board.refsOf(r.metaJson);
        const images = refs.filter((x) => x.kind === 'image').length;
        const texts = board.textsOf(r.metaJson).length;
        const extra = [meta.to ? `点名${NAME[meta.to] ?? meta.to}` : '', images ? `带了 ${images} 张图` : '', refs.length - images ? `引用了 ${refs.length - images} 份资料` : '', texts ? `带了 ${texts} 份文字附件` : '']
          .filter(Boolean).join('，');
        return `老板${extra ? `（${extra}）` : ''}：${r.text}`;
      }
    }
  });
  const today = dateKey(now());
  return [`今天是 ${today}（北京时间）。`, '【最近的对话，旧的在前】', lines.length ? lines.join('\n') : '（这段对话刚开始。老板以前可能在别的对话里聊过，这里看不到；他问起以前聊的，就说这是一段新对话，以前的在「历史」里，不要说他没聊过）'].join('\n');
}

export interface PostInput extends board.AppendInput { tidy?: boolean; to?: string | null }
/** 往消息流写一条（去重键幂等）。tidy=true 时按界面规矩收一下参谋说的话；to 是移交 / 派活交给谁。 */
export async function postMessage(input: PostInput): Promise<{ seq: number; created: boolean }> {
  const { tidy: wantTidy, to, ...rest } = input;
  const text = wantTidy ? tidy(rest.text) : rest.text;
  const meta = to ? { ...(rest.meta ?? {}), to } : rest.meta;
  const { row, created } = await board.appendAdvisorMessage({ ...rest, meta, text: text || '（没有内容）' });
  return { seq: row.seq, created };
}

/**
 * 老板第 seq 条带的附件整理成给参谋看的材料（server 的 advisorAttachmentMaterial，规则同老对话）；这条没带时用前面最近一批资料，都没有返回 null。
 * 这条带了附件时先挂「正在看附件」。读图结果存在那条消息上，重试不再调看图模型。
 */
export async function attachmentMaterial(input: { grantId: string; seq: number; workflowId: string; advisor: string }): Promise<string | null> {
  const msg = await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId: input.grantId, seq: input.seq } } });
  if (!msg) return null;
  if (board.refsOf(msg.metaJson).length || board.textsOf(msg.metaJson).length) await board.setAdvisorPresence({
    grantId: input.grantId, workflowId: input.workflowId, advisor: input.advisor as board.PresenceInput['advisor'], text: '正在看附件', ttlMs: ADVISOR_PRESENCE_TTL_MS,
  });
  return (await advisorAttachmentMaterial(input.grantId, input.seq)).text;
}

/** 这条流程干完了 / 停下来等批了 / 失败了：清掉「谁在干什么」。 */
export async function clearPresence(input: { workflowId: string }): Promise<void> {
  await board.clearAdvisorPresence(input.workflowId);
}

/** 收费开关开着时发的消息：回完按这一轮的真实 token 扣军师额度（只扣一次）。 */
export async function chargeReply(input: { grantId: string; seq: number; totalTokens: number }): Promise<{ charged: boolean }> {
  return board.chargeAdvisorReply(input.grantId, input.seq, input.totalTokens);
}

// —— 派活 ——

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');

/**
 * 对话里开一件事交给任务流程：诸葛派给某位参谋（by=jun，to 是谁），或参谋自己接下（by=to）。同一次工具调用只建一件、写一条派活记录。
 * 流程编号由任务 id 推出。权限和奏折照旧（任务流程里的写工具管）。
 */
export async function dispatchTask(input: { grantId: string; workflowId: string; callId: string; by: AdvisorKey; to: AdvisorKey; args: Record<string, unknown>; sourceSeq?: number | null }):
  Promise<{ ok: true; taskId: string; workflowId: string; created: boolean } | { ok: false; message: string }> {
  const a = input.args ?? {};
  const brief: AdvisorBrief = {
    goal: str(a.goal, 120), basis: str(a.basis, 200), decided: str(a.decided, 200) || '（没有）', deliver: str(a.deliver, 120), returnTo: str(a.returnTo, 20) || '诸葛',
  };
  const problems: string[] = [];
  if (!brief.goal) problems.push('goal（要做什么）不能空');
  if (!brief.deliver) problems.push('deliver（要交什么）不能空');
  if (!brief.basis) problems.push('basis（依据）不能空');
  const orderId = str(a.orderId, 64) || null;
  if (orderId && !(await prisma.casefileOrder.findFirst({ where: { id: orderId, opsGrantId: input.grantId }, select: { id: true } }))) {
    problems.push('orderId 不是这份计划里的内容，先用 read_plan 查 id');
  }
  if (problems.length) return { ok: false, message: `交接单不完整：${problems.join('；')}` };
  const limits = await advisorLimits();
  const source = input.sourceSeq ? await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId: input.grantId, seq: input.sourceSeq } }, select: { conversationId: true } }) : null;
  const r = await board.createAdvisorTask({
    conversationId: source?.conversationId ?? null,
    grantId: input.grantId, dedupeKey: `chat:${input.workflowId}:${input.callId}`, source: 'chat', advisor: input.to, orderId, sourceSeq: input.sourceSeq ?? null,
    title: brief.goal, brief, dailyCap: limits.dailyTasks,
  });
  if (!r.ok) return { ok: false, message: `今天派给参谋的事已经有 ${r.cap} 件了，到了上限，明天再派` };
  await board.appendAdvisorMessage({
    grantId: input.grantId, dedupeKey: `dispatch:${r.task.id}`, from: input.by, kind: 'dispatch', taskId: r.task.id,
    text: input.by === input.to ? `${NAME[input.to]}接下这件事：${brief.goal}` : `${NAME[input.by]}把这件事交给${NAME[input.to]}：${brief.goal}`, meta: { brief, to: input.to },
  });
  return { ok: true, taskId: r.task.id, workflowId: r.task.workflowId, created: r.created };
}

// —— 任务 ——

export interface TaskSetup extends Setup {
  grantId: string; advisor: AdvisorKey; title: string; brief: AdvisorBrief; orderId: string | null; source: string; status: AdvisorTaskStatus; sourceSeq: number | null;
}

export async function loadTask(input: { taskId: string }): Promise<TaskSetup> {
  const t = await prisma.advisorTask.findUniqueOrThrow({ where: { id: input.taskId } });
  return {
    grantId: t.grantId, advisor: isAdvisorKey(t.advisor) ? t.advisor : 'bian', title: t.title, brief: t.briefJson as unknown as AdvisorBrief, orderId: t.orderId, source: t.source, status: t.status as AdvisorTaskStatus, sourceSeq: t.sourceSeq,
    prompts: prompts(), limits: await advisorLimits(), enabled: (await advisorGrantList()).includes(t.grantId),
  };
}

/**
 * 一件事开工前占一个位置：同一份开通同时在干活的事（running）不超过 taskConcurrency 件，超了返回 false，流程隔一会儿再来（任务板上是排队）。
 * 已经占过位置的（重启后、批完接着做的）直接返回 true。等批的事不占位置。
 */
export async function claimSlot(input: { taskId: string }): Promise<boolean> {
  const t = await prisma.advisorTask.findUniqueOrThrow({ where: { id: input.taskId } });
  if (t.status !== 'queued') return true;
  const cap = (await advisorLimits()).taskConcurrency;
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`advisortask:${t.grantId}`}))`;
    const cur = await tx.advisorTask.findUniqueOrThrow({ where: { id: input.taskId }, select: { status: true } });
    if (cur.status !== 'queued') return true;
    const running = await tx.advisorTask.count({ where: { grantId: t.grantId, status: 'running' } });
    if (running >= cap) return false;
    await tx.advisorTask.update({ where: { id: input.taskId }, data: { status: 'running', startedAt: now() } });
    return true;
  });
}

export async function setTaskStatus(input: { taskId: string; status: AdvisorTaskStatus }): Promise<void> {
  await board.updateAdvisorTask(input.taskId, { status: input.status });
}

export interface UsageSnap { requests: number; inputTokens: number; outputTokens: number }

/** 一件事收尾：易谋自己把结果发到消息流（诸葛不转述），任务标完成或失败。没做成照实说，不装作做完了。 */
/**
 * 收尾话里参谋之间的交接（「卡片已送到诸葛那里」「诸葛那边可以收了」「给诸葛的结论：」）按小句去掉：提示词约束过，
 * 真实模型仍偶尔写（2026-12-11 复跑 2 遍里 1 遍）。只去含这些说法的那一小句，其余原样；去完是空的就保留原文。
 */
const HANDOVER = /[^，,；;。！？\n]*(给诸葛|交回(给)?诸葛|交给诸葛|送(到|给)诸葛|诸葛那[边里]|诸葛.{0,4}可以收)[^，,；;。！？\n]*[，,；;。！？]?/g;
export function dropHandover(text: string): string {
  const out = text.replace(HANDOVER, '').replace(/[，,；;]\s*(?=[。！？]|$)/g, '').replace(/\n{3,}/g, '\n\n').trim();
  if (!out) return text;
  return /[。！？]$/.test(out) || !/[。！？]$/.test(text) ? out : `${out}。`;
}

export async function finishTask(input: { taskId: string; grantId: string; workflowId: string; ok: boolean; text: string; usage: UsageSnap | null }): Promise<void> {
  await board.clearAdvisorPresence(input.workflowId);
  const text = input.ok ? dropHandover(tidy(input.text)) : input.text;
  const t = await prisma.advisorTask.findUniqueOrThrow({ where: { id: input.taskId }, select: { advisor: true } });
  await board.appendAdvisorMessage({
    grantId: input.grantId, dedupeKey: `result:${input.taskId}`, from: isAdvisorKey(t.advisor) ? t.advisor : 'bian', kind: input.ok ? 'text' : 'error', taskId: input.taskId, text: text || '这件事做完了。',
  });
  await board.updateAdvisorTask(input.taskId, {
    status: input.ok ? 'done' : 'failed', resultText: input.ok ? text : null, error: input.ok ? null : input.text, usage: input.usage ?? undefined,
  });
}

// —— 易谋的读工具 ——

async function snapOf(grantId: string) {
  const row = await grantRow(grantId);
  const user = { id: row.userId!, tenantId: row.tenantId! };
  const state = await readOnboardingState(user.id);
  const snap = await profileSnapshot(user, state.answerFactIds);
  return { row, user, snap };
}

/** 读企业资料：已有的每一项、资料库里的文件名、还缺什么。 */
export async function readProfile(input: { grantId: string }): Promise<unknown> {
  const { user, snap } = await snapOf(input.grantId);
  const [ev, extras, notes] = await Promise.all([gatherEvidence(user, snap), profileExtras(user), profileNotes(user)]);
  return {
    items: [...[...ev.items.values()].map((v) => `${v.label}：${v.value}${v.confirmed ? '' : '（老板还没确认，不能当事实用）'}`), ...extras.map((e) => `${e.label}：${e.value}`)],
    notes: notes.map((n) => `${n.text}${n.confirmed ? '' : '（老板还没确认，不能当事实用）'}`),
    files: [...ev.files.values()].slice(0, 10).map((f) => `${f.fileName}${f.category ? `（${f.category}）` : ''}：${f.head.slice(0, 80)}`),
    missing: missingOf(snap).map((m) => m.label),
  };
}

/** 老板让记下的一件事，写进资料。回话照 result 说，没记上不能说记下了。 */
export async function remember(input: { grantId: string; name?: string; text: string; habit?: boolean }): Promise<unknown> {
  const { user } = await snapOf(input.grantId);
  try {
    const r = await rememberFromChat(user, input);
    const result = {
      filled: `已经填进资料的「${r.label}」`,
      pending: `和资料里现在的「${r.label}」不一样，要老板到「资料」里核对后才换成新的`,
      same: `「${r.label}」本来就是这样，没有改动`,
      noted: '已经记进「资料」的「诸葛记下的」，以后安排内容都会参考',
    }[r.state];
    return { ok: true, result };
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode) return { ok: false, problems: [(e as Error).message] };
    throw e;
  }
}

/** 在老板核对过的文件里查原文。查不到照实说，不许猜。 */
export async function searchFiles(input: { grantId: string; query: string }): Promise<unknown> {
  const { user } = await snapOf(input.grantId);
  const passages = await libraryPassages(user, input.query);
  return passages.length ? { passages } : { passages, note: '确认过的资料里没有写到，换个词再查一次；还没有就告诉老板资料里没写，不要猜' };
}

/** 读本周和下周的计划：每条的 id、日期、类型、素材、选题、状态、还能不能改。 */
export async function readPlan(input: { grantId: string }): Promise<unknown> {
  const row = await grantRow(input.grantId);
  const { tasks, stages } = await grantTasks(row);
  const today = dateKey(now());
  const week = Math.max(1, weekOf(dateKey(row.startAt!), today));
  const list = tasks.filter((t) => t.week === week || t.week === week + 1);
  return {
    today, week, stage: stages[list[0]?.stageIndex ?? 0]?.name ?? null,
    items: list.map((t) => ({
      orderId: t.id, date: t.date, week: t.week, type: t.contentLabel, material: t.materialLabel,
      title: t.title, hasScript: t.topicState === 'ready', status: t.statusLabel,
      canChange: t.status === 'scheduled' || t.status === 'returned',
    })),
  };
}

/** 读单条内容：选题、原因、要点、话题、脚本镜头。 */
export async function readItem(input: { grantId: string; orderId: string }): Promise<unknown> {
  const row = await grantRow(input.grantId);
  const { tasks } = await grantTasks(row);
  const t = tasks.find((x) => x.id === input.orderId);
  if (!t) return { ok: false, problems: ['计划里没有这条内容，先用 read_plan 查 orderId'] };
  return {
    ok: true, orderId: t.id, date: t.date, type: t.contentLabel, material: t.materialLabel, format: t.format, durationSec: t.durationSec,
    status: t.statusLabel, canChange: t.status === 'scheduled' || t.status === 'returned',
    title: t.title, why: t.why, points: t.points, topics: t.topics, shootHint: t.shootHint, script: t.script,
  };
}

// —— 诸葛和青衍的读工具：方案进度、回填的数据、经营数据 ——

/** 方案进度：现在第几天、哪个阶段，每个阶段的日期、广告占比上限、内容配比和完成情况。 */
export async function readProgress(input: { grantId: string }): Promise<unknown> {
  const row = await grantRow(input.grantId);
  const { stages, tasks } = await grantTasks(row);
  const today = dateKey(now());
  const startDate = dateKey(row.startAt!);
  const day = today < startDate ? 0 : Math.round((Date.parse(today) - Date.parse(startDate)) / 86_400_000) + 1;
  const stage = stages.find((x) => x.startDate <= today && today <= x.endDate) ?? null;
  const made = new Set(['review', 'approved', 'published']);
  return {
    today, day, week: Math.max(1, weekOf(startDate, today)), stage: stage?.name ?? null,
    stages: stages.map((x) => {
      const mine = tasks.filter((t) => t.stageIndex === x.index);
      const mix: Record<string, number> = {};
      mine.forEach((t) => { mix[t.contentLabel] = (mix[t.contentLabel] ?? 0) + 1; });
      return {
        name: x.name, startDate: x.startDate, endDate: x.endDate, adCapPercent: x.adCapPercent ?? null, mix,
        planned: mine.length, withScript: mine.filter((t) => t.topicState === 'ready').length,
        made: mine.filter((t) => made.has(t.status)).length, published: mine.filter((t) => t.status === 'published').length,
      };
    }),
  };
}

/** 第几周回填的数据和复盘：汇总、达标情况、判断、调整建议（含 id，采纳时用）、采纳过哪些、缺哪几条回填。 */
export async function readWeek(input: { grantId: string; week: number }): Promise<unknown> {
  const row = await grantRow(input.grantId);
  const user = { id: row.userId!, tenantId: row.tenantId! };
  const week = Number(input.week);
  if (!Number.isInteger(week) || week < 1) return { ok: false, problems: ['week 要是从 1 起的整数'] };
  try {
    const v = await weekReviewView(user, row.id, String(week));
    return {
      ok: true, week, startDate: v.startDate, endDate: v.endDate, stage: v.stageName, summary: v.summary,
      targets: v.targets.map((t) => ({ label: t.label, value: t.value, threshold: t.threshold, state: t.state })),
      reviewed: !!v.generatedAt, canGenerate: v.canGenerate, judgments: v.judgments,
      adjustments: v.adjustments?.map((x) => ({ id: x.id, title: x.title, desc: x.desc, applied: x.applied })) ?? null,
      missing: v.missing.map((m) => `${m.date}《${m.title ?? '未命名'}》`), missingFollowers: v.missingFollowers,
    };
  } catch (e) {
    return { ok: false, problems: [(e as Error).message] };
  }
}

/**
 * 老板这边的待办（诸葛回「我这周要做什么」用）：开工前的准备、等你批的奏折、等你确认的资料、要你拍的、要你回填的。
 * 企业素材传在声量AI「资产 · 企业素材」，军师这边看不到传没传：照实标「看不到」，让诸葛提醒一句而不是说已经传了或没传。
 * 2026-12-11 联调：老板问「这周我要做哪几件事」，诸葛只说了计划里的两条，没提今天页挂着的上传素材、选人设。
 */
export async function readTodo(input: { grantId: string }): Promise<unknown> {
  const row = await grantRow(input.grantId);
  const user = { id: row.userId!, tenantId: row.tenantId! };
  const today = dateKey(now());
  const week = Math.max(1, weekOf(dateKey(row.startAt!), today));
  const state = await readOnboardingState(user.id);
  const snap = await profileSnapshot(user, state.answerFactIds);
  const PERSONA = ['persona', 'catchphrase', 'on_camera_style'] as const;
  const prep: string[] = [];
  if (!snap.items.has('business_forms')) prep.push('说明你做什么生意：经营形态还没填');
  for (const k of PERSONA) {
    const it = itemOrEmpty(snap, k);
    if (!it.value) prep.push(`人设「${it.label}」：还没定`);
    else if (it.status !== 'confirmed') prep.push(`人设「${it.label}」：记了「${it.value.slice(0, 40)}」，等你在企业资料里确认`);
  }
  const confirm = [...snap.items.values()]
    .filter((it) => !(PERSONA as readonly string[]).includes(it.key) && it.value && it.status !== 'confirmed')
    .map((it) => `${it.label}：「${it.value!.slice(0, 40)}」等你确认`);
  const approvals = (await prisma.advisorMemorial.findMany({ where: { grantId: row.id, status: 'pending' }, orderBy: { createdAt: 'asc' } }))
    .map((m) => `${ADVISOR_NAMES[m.advisor as AdvisorKey] ?? m.advisor}：${m.summary}`);
  const { tasks } = await grantTasks(row);
  const shoot = tasks
    .filter((t) => t.date >= today && t.date <= addDays(today, 6) && t.material === 'shoot' && t.topicState === 'ready' && (t.status === 'scheduled' || t.status === 'returned'))
    .map((t) => `${t.date}《${t.title ?? t.contentLabel}》要你拍${t.shootHint ? `：${t.shootHint}` : ''}`);
  const fill: string[] = [];
  for (const w of [week - 1, week].filter((x) => x >= 1)) {
    try {
      const v = await weekReviewView(user, row.id, String(w));
      // 粉丝数按周填：这一周过完才算差（2026-12-11 真实模型：开通第一天就说「第 1 周还差粉丝数」）。
      const parts = [...v.missing.map((m) => `${m.date}《${m.title ?? '未命名'}》的数据`), ...(v.missingFollowers && v.endDate < today ? ['粉丝数'] : [])];
      if (parts.length) fill.push(`第 ${w} 周（${v.startDate}~${v.endDate}）还差回填：${parts.join('、')}`);
    } catch { /* 这一周还没有可回填的 */ }
  }
  return {
    today, week,
    prep: [...prep, '上传企业素材（店面、产品的照片视频，传到声量AI「资产 · 企业素材」，制作视频用）：传没传这里看不到，没传过就提醒一句'],
    approvals, confirm, shoot, fill,
  };
}

/** 经营数据（客单价、复购这些，老板填的或导入的；pending 是还没确认的）。 */
export async function readBiz(input: { grantId: string }): Promise<unknown> {
  const row = await grantRow(input.grantId);
  const rows = await bizRows({ id: row.userId!, tenantId: row.tenantId! });
  return { items: rows.map((r) => ({ label: r.label, value: r.value, unit: r.unit, period: r.periodLabel, status: r.status })) };
}

// —— 写工具：每个工具属于一位参谋、对应一项权限（OPS_ADVISORS 的 grants），改数据的都调 server 里现有的规则函数 ——
//
//   工具               参谋   权限项             调的规则函数                                   改不改数据
//   write_script       易谋   produce_scripts    opsTopics.checkTopic + writeTopics             改计划
//   swap_topic         易谋   swap_topics        opsTopics.checkTopic + writeTopics             改计划
//   make_week_review   诸葛   weekly_review      opsWeekly.generateWeekReview                   出复盘
//   apply_adjustments  诸葛   adjust_plan        opsWeekly.applyWeekAdjustments                 改下一周计划
//   check_tone         鸣璋   check_tone         —                                              只出卡（口吻检查）
//   adjust_persona     鸣璋   adjust_persona     businessProfile.putChatValue / putUserValue    记进企业资料
//   suggest_campaign   青衍   suggest_campaigns  —                                              只出卡（活动建议）
//   campaign_retopic   青衍   campaign_adjust    opsTopics.draftTopics + writeTopics（同老对话的 retopic）  改计划
//   write_replies      墨言   reply_comments / 涉及价格时 price_replies  —                       只出卡（回复，复制就能用）
//   write_copy         墨言   （没有对应权限项，直接出）  —                                       只出卡（标题、朋友圈文案）
// 权限是「先问你」的，系统递奏折，批了才做；「直接做」的直接做。只出卡的工具批了才算定稿。

export type WriteTool = 'write_script' | 'swap_topic' | 'make_week_review' | 'apply_adjustments' | 'check_tone' | 'adjust_persona'
  | 'suggest_campaign' | 'campaign_retopic' | 'write_replies' | 'write_copy';
type Args = Record<string, unknown>;

const PRICE_WORDS = /\d+\s*(元|块|折)|价格|价钱|多少钱|优惠|打折|团购|便宜|贵/;
/** 回复里说到价格（模型自己标了，或者回复正文里有价格词）就走「涉及价格」那一项权限。 */
const aboutPrice = (a: Args) => a.aboutPrice === true || (Array.isArray(a.replies) && (a.replies as Args[]).some((r) => PRICE_WORDS.test(String(r?.reply ?? ''))));
/**
 * 公开写出了具体的数或优惠承诺：数字 + 元/块/折/起、¥ 数字、免费、包邮、打折、团购、优惠这类。
 * 只用在「老板驳回并写了改法之后重做的那一遍」：老板刚说完怎么回，只出现「价格私信我」「贵不贵看款式」这种没有数、没有承诺的，
 * 直接出卡不再递第二本；真要防的是参谋替老板公开报了数。模型自己标的 aboutPrice 这一遍不单独作数，以正文为准。
 */
const PRICE_COMMIT = /\d+(\.\d+)?\s*(元|块|折|起)|[¥￥]\s*\d|免费|包邮|打折|团购|优惠|半价|特价|立减|满减|买.{0,3}送/;
const pricePromised = (a: Args) => Array.isArray(a.replies) && (a.replies as Args[]).some((r) => PRICE_COMMIT.test(String(r?.reply ?? '')));

/** perm 的 revised：这一遍是老板驳回并写了改法之后的重做。 */
export const TOOL_RULES: Record<WriteTool, { advisor: AdvisorKey; perm: (a: Args, revised?: boolean) => string | null; cardOnly: boolean }> = {
  write_script: { advisor: 'bian', perm: () => 'produce_scripts', cardOnly: false },
  swap_topic: { advisor: 'bian', perm: () => 'swap_topics', cardOnly: false },
  make_week_review: { advisor: 'jun', perm: () => 'weekly_review', cardOnly: false },
  apply_adjustments: { advisor: 'jun', perm: () => 'adjust_plan', cardOnly: false },
  check_tone: { advisor: 'ip', perm: () => 'check_tone', cardOnly: true },
  adjust_persona: { advisor: 'ip', perm: () => 'adjust_persona', cardOnly: false },
  suggest_campaign: { advisor: 'grow', perm: () => 'suggest_campaigns', cardOnly: true },
  campaign_retopic: { advisor: 'grow', perm: () => 'campaign_adjust', cardOnly: false },
  write_replies: { advisor: 'copy', perm: (a, revised) => ((revised ? pricePromised(a) : aboutPrice(a)) ? 'price_replies' : 'reply_comments'), cardOnly: true },
  write_copy: { advisor: 'copy', perm: () => null, cardOnly: true },
};
export const isWriteTool = (t: unknown): t is WriteTool => typeof t === 'string' && t in TOOL_RULES;

/** 这份开通现在的权限：auto 直接做，confirm 先递奏折。没有对应权限项的工具（write_copy）直接做。 */
export async function permNow(input: { grantId: string; tool: WriteTool; args?: Args; revised?: boolean }): Promise<'auto' | 'confirm'> {
  const rule = TOOL_RULES[input.tool];
  const key = rule.perm(input.args ?? {}, input.revised);
  if (!key) return 'auto';
  const row = await grantRow(input.grantId);
  return permOf(await advisorSettings(row), rule.advisor, key);
}

const itemHash = (o: Pick<OrderRow, 'opsTopicJson' | 'opsStatus' | 'opsStartedAt' | 'date'>) =>
  createHash('sha256').update(JSON.stringify({ t: o.opsTopicJson ?? null, s: o.opsStatus ?? null, st: o.opsStartedAt?.toISOString() ?? null, d: o.date })).digest('hex').slice(0, 32);
const hashOf = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);

/** 参数不合格时给模型的提示（判定仍以 checkTopic 为准，这里只是把哪里不对说清楚）。 */
function hints(a: Args): string[] {
  const out: string[] = [];
  const title = str(a.title, 200);
  if (title.length < 1 || title.length > 30) out.push('title 要 1–30 字');
  const why = str(a.why, 200);
  if (!why || why.length > 80) out.push('why 要 1–80 字');
  const points = Array.isArray(a.points) ? a.points : [];
  if (points.length < 2 || points.length > 4 || points.some((p) => typeof p !== 'string' || !p.trim() || p.length > 40)) out.push('points 要 2–4 条，每条 1–40 字');
  const shots = Array.isArray(a.shots) ? a.shots as Args[] : [];
  if (shots.length < 2 || shots.length > 8) out.push('shots 要 2–8 镜');
  if (shots.some((x) => !str(x?.visual, 200) || str(x?.visual, 200).length > 60)) out.push('每镜 visual 要 1–60 字');
  if (shots.some((x) => typeof x?.line === 'string' && x.line.length > 80)) out.push('每镜 line 最多 80 字');
  if (shots.some((x) => !Number.isInteger(x?.seconds) || (x.seconds as number) < 1 || (x.seconds as number) > 30)) out.push('每镜 seconds 要是 1–30 的整数');
  return out.length ? out : ['参数不合格，按工具说明检查每个字段'];
}

/** 一串字符串：去空、截长、限条数。 */
function lines(v: unknown, max: number, len: number): string[] {
  return (Array.isArray(v) ? v : []).map((x) => str(x, len)).filter(Boolean).slice(0, max);
}

type Apply =
  | { kind: 'topic'; order: OrderRow; topic: StoredTopic; overwrite: boolean }
  | { kind: 'card' }
  | { kind: 'persona'; entries: { key: string; value: string }[] }
  | { kind: 'review'; week: number }
  | { kind: 'adjust'; week: number; ids: string[] }
  | { kind: 'retopic'; order: OrderRow; direction: string };

type Prepared =
  | { ok: true; card: AdvisorCard | null; summary: string; text: string; hash: string | null; orderId: string | null; apply: Apply }
  | { ok: false; problems: string[]; fixable: boolean };

async function openOrder(grantId: string, orderId: string): Promise<{ order: OrderRow } | { problems: string[]; fixable: boolean }> {
  const order = orderId ? await prisma.casefileOrder.findFirst({ where: { id: orderId, opsGrantId: grantId }, select: ORDER_SELECT }) : null;
  if (!order) return { problems: ['计划里没有这条内容，先用 read_plan 查 orderId'], fixable: true };
  if (!isOpen(order)) return { problems: ['这条已经开始制作了，不能再改'], fixable: false };
  return { order };
}

async function labelOf(grantId: string, orderId: string): Promise<string> {
  return (await grantTasks(await grantRow(grantId))).tasks.find((x) => x.id === orderId)?.contentLabel ?? '';
}

async function prepareTopic(grantId: string, tool: 'write_script' | 'swap_topic', a: Args): Promise<Prepared> {
  const got = await openOrder(grantId, str(a.orderId, 64));
  if (!('order' in got)) return { ok: false, ...got };
  const { order } = got;
  const old = order.opsTopicJson as StoredTopic | null;
  if (tool === 'write_script' && old) return { ok: false, problems: ['这条已经有选题和脚本了；要换掉用 swap_topic'], fixable: false };
  if (tool === 'swap_topic' && !old) return { ok: false, problems: ['这条还没有选题；用 write_script 写'], fixable: true };
  const raw = {
    taskId: order.id, title: a.title, why: a.why, points: a.points, shootHint: a.shootHint ?? null,
    topics: Array.isArray(a.topics) ? a.topics : [], script: { shots: Array.isArray(a.shots) ? a.shots : [] },
  };
  const t = checkTopic(raw, new Set([order.id]));
  if (!t) return { ok: false, problems: hints(a), fixable: true };
  const { snap } = await snapOf(grantId);
  const shoot = order.opsMaterial === 'shoot';
  const topic: StoredTopic = {
    title: t.title, why: t.why, points: t.points, topics: t.topics,
    shootHint: shoot ? (t.shootHint?.slice(0, 60) || null) : null,
    // 不用拍的内容，镜头一律不标「要你拍」（同 draftTopics）。
    script: { shots: t.script!.shots.map((x) => ({ ...x, shoot: shoot && x.shoot })) },
    basis: null, missing: missingOf(snap).map((m) => m.label),
  };
  const card: AdvisorScriptCard = {
    type: 'script', action: tool === 'write_script' ? 'write' : 'swap', orderId: order.id, date: order.date, contentLabel: await labelOf(grantId, order.id),
    title: topic.title, why: topic.why, points: topic.points, topics: topic.topics ?? [], shots: topic.script!.shots, replaced: old?.title ?? null,
  };
  return {
    ok: true, card, hash: itemHash(order), orderId: order.id, apply: { kind: 'topic', order, topic, overwrite: tool === 'swap_topic' },
    summary: tool === 'write_script' ? `写 ${mmdd(order.date)}《${topic.title}》的脚本，写进计划` : `把 ${mmdd(order.date)}《${old?.title ?? ''}》换成《${topic.title}》`,
    text: `${tool === 'write_script' ? `写好了 ${mmdd(order.date)}《${topic.title}》` : `把 ${mmdd(order.date)}《${old?.title ?? ''}》换成了《${topic.title}》`}，${madeNote(topic.script!.shots)}`,
  };
}

/**
 * 写进计划之后会怎样：这里只写选题和脚本、排登记给声量AI，不开始制作；页面上这条仍是「已排期」，发布前一晚 Agent 制作。
 * 不说「已交给制作」（2026-12-11 联调：老板看到「已交给制作」，页面却还是「已排期」和「交给 Agent 制作」按钮，以为没交成）。
 */
function madeNote(shots: { shoot?: boolean }[]): string {
  return shots.some((x) => x.shoot) ? '脚本已写进计划。标「要你拍」的镜头拍好传上来，发布前一晚由 Agent 制作。' : '脚本已写进计划，发布前一晚由 Agent 制作。';
}

const PERSONA_KEYS = ['persona', 'catchphrase', 'on_camera_style'] as const;

async function prepareWrite(grantId: string, tool: WriteTool, a: Args): Promise<Prepared> {
  switch (tool) {
    case 'write_script':
    case 'swap_topic':
      return prepareTopic(grantId, tool, a);
    case 'check_tone': {
      const notes = lines(a.notes, 5, 80);
      const verdict = a.verdict === 'ok' ? 'ok' : a.verdict === 'adjust' ? 'adjust' : null;
      if (!verdict || !notes.length) return { ok: false, problems: ['verdict 要是 ok 或 adjust；notes 写 1 到 5 条，每条 80 字以内'], fixable: true };
      const orderId = str(a.orderId, 64) || null;
      const order = orderId ? await prisma.casefileOrder.findFirst({ where: { id: orderId, opsGrantId: grantId }, select: ORDER_SELECT }) : null;
      if (orderId && !order) return { ok: false, problems: ['计划里没有这条内容，先用 read_plan 查 orderId'], fixable: true };
      const title = (order?.opsTopicJson as StoredTopic | null)?.title ?? null;
      // 没有选题标题时用日期指明哪条；查的是老板给的一段话就叫「这段话」（2026-12-11 真实模型：卡片标题出过「口吻检查：这条」）。
      const head = title ? `《${title}》` : order ? `${mmdd(String(order.date))} 那条` : '这段话';
      const body = verdict === 'ok' ? `${head}的口吻对得上人设` : `${head}的口吻要调一调`;
      return {
        ok: true, card: { type: 'tone', title: `口吻检查：${head}`, body, items: [...notes, ...lines(a.lines, 3, 80).map((l) => `可以改成：${l}`)], suggestion: true },
        hash: null, orderId, apply: { kind: 'card' }, summary: `交一份${head}的口吻检查`, text: `${body}。`,
      };
    }
    case 'suggest_campaign': {
      const title = str(a.title, 30);
      const body = str(a.body, 300);
      const steps = lines(a.steps, 6, 80);
      if (!title || !body || !steps.length) return { ok: false, problems: ['title（30 字内）、body（300 字内）、steps（1 到 6 步）都要写'], fixable: true };
      return {
        ok: true, card: { type: 'campaign', title, body, items: steps, suggestion: true }, hash: null, orderId: null, apply: { kind: 'card' },
        summary: `提一个活动建议：${title}`, text: `提了一个活动建议：${title}。要不要按它调整计划，你定。`,
      };
    }
    case 'write_replies': {
      const replies = (Array.isArray(a.replies) ? a.replies as Args[] : []).map((r) => ({ comment: str(r?.comment, 200), reply: str(r?.reply, 200) }))
        .filter((r) => r.comment && r.reply).slice(0, 10);
      if (!replies.length) return { ok: false, problems: ['replies 写 1 到 10 条，每条有 comment（原评论）和 reply（回复）'], fixable: true };
      return {
        ok: true, card: { type: 'reply', title: `${replies.length} 条评论回复`, body: '', items: replies.map((r) => `评论：${r.comment}\n回复：${r.reply}`), suggestion: false },
        hash: null, orderId: null, apply: { kind: 'card' }, summary: `交 ${replies.length} 条评论回复${aboutPrice(a) ? '（涉及价格）' : ''}`,
        text: `写好了 ${replies.length} 条评论回复，复制就能用。`,
      };
    }
    case 'write_copy': {
      const title = str(a.title, 30);
      const versions = lines(a.versions, 3, 300);
      if (!title || !versions.length) return { ok: false, problems: ['title（写的是什么，30 字内）和 versions（1 到 3 版，每版 300 字内）都要写'], fixable: true };
      return {
        ok: true, card: { type: 'copy', title, body: str(a.note, 120), items: versions, suggestion: false }, hash: null, orderId: null, apply: { kind: 'card' },
        summary: `交${title}`, text: `${title}写好了，${versions.length} 版，复制就能用。`,
      };
    }
    case 'adjust_persona': {
      // 一次可以带多项（items），老板一句话交代的人设、口头禅、出镜方式合成一本奏折（2026-12-11 联调：拆成三本，老板点三次、等了两分多钟）。
      // 只给 key / value 的老写法照旧算一项。
      const raw = Array.isArray(a.items) && a.items.length ? (a.items as Args[]) : [{ key: a.key, value: a.value }];
      const entries: { key: typeof PERSONA_KEYS[number]; label: string; value: string }[] = [];
      for (const x of raw) {
        const key = str(x?.key, 40);
        const value = str(x?.value, 200);
        const def = (PERSONA_KEYS as readonly string[]).includes(key) ? bizItemDef(key) : null;
        if (!def || !value) return { ok: false, problems: [`每一项的 key 要是 ${PERSONA_KEYS.join(' / ')} 之一，value 写新的说法（200 字内）`], fixable: true };
        if (entries.some((e) => e.key === key)) return { ok: false, problems: [`「${def.label}」写了两次，一项只写一次`], fixable: true };
        entries.push({ key: key as typeof PERSONA_KEYS[number], label: def.label, value });
      }
      const labels = entries.map((e) => e.label);
      const one = entries.length === 1;
      const title = one ? `改「${labels[0]}」` : `定人设：${labels.join('、')} ${entries.length} 项`;
      // confirmed 先按「还没写」给 false（奏折上预览的就是这张），写进去时按批没批过改（commit 的 persona 分支）。itemKey 是第一项（只改一项时就是它）。
      return {
        ok: true,
        card: {
          type: 'persona', title, body: one ? entries[0].value : entries.map((e) => `${e.label}：${e.value}`).join('\n'), items: lines([a.why], 1, 120), suggestion: false,
          itemKey: entries[0].key, confirmed: false, entries: entries.map((e) => ({ itemKey: e.key, label: e.label, value: e.value })),
        },
        hash: null, orderId: null, apply: { kind: 'persona', entries: entries.map((e) => ({ key: e.key, value: e.value })) },
        // 奏折和消息里的标题只写改哪几项，新内容在卡片正文里。
        summary: one ? `改企业资料「${labels[0]}」` : title,
        text: one ? `「${labels[0]}」记成：${entries[0].value}。` : `${labels.map((l) => `「${l}」`).join('')}记好了。`,
      };
    }
    case 'make_week_review': {
      const week = Number(a.week);
      if (!Number.isInteger(week) || week < 1) return { ok: false, problems: ['week 要是从 1 起的整数'], fixable: true };
      return { ok: true, card: null, hash: null, orderId: null, apply: { kind: 'review', week }, summary: `生成第 ${week} 周的复盘`, text: `第 ${week} 周的复盘出来了。` };
    }
    case 'apply_adjustments': {
      const week = Number(a.week);
      if (!Number.isInteger(week) || week < 1) return { ok: false, problems: ['week 要是从 1 起的整数（复盘的那一周）'], fixable: true };
      const row = await grantRow(grantId);
      const user = { id: row.userId!, tenantId: row.tenantId! };
      let v;
      try { v = await weekReviewView(user, row.id, String(week)); } catch (e) { return { ok: false, problems: [(e as Error).message], fixable: false }; }
      if (!v.adjustments?.length) return { ok: false, problems: ['这一周还没有复盘或者没有调整建议，先 make_week_review'], fixable: false };
      const want = lines(a.adjustmentIds, 3, 64);
      const open = v.adjustments.filter((x) => !x.applied);
      const picked = (want.length ? open.filter((x) => want.includes(x.id)) : open).slice(0, 3);
      if (!picked.length) return { ok: false, problems: [want.length ? '这几条建议没有，或者已经采纳过了；用 read_week 看 id' : '这一周的调整都采纳过了'], fixable: false };
      const { tasks } = await grantTasks(row);
      const next = tasks.filter((t) => t.week === week + 1 && (t.status === 'scheduled' || t.status === 'returned'));
      const changes = picked.flatMap((x) => next.filter((t) => t.contentType === x.contentType)
        .map((t) => ({ adjustmentId: x.id, taskId: t.id, date: t.date, before: t.title, after: null as string | null })));
      return {
        ok: true, card: { type: 'plan_change', title: `按第 ${week} 周复盘调整第 ${week + 1} 周`, week, changes },
        hash: hashOf({ g: v.generatedAt, a: v.adjustments.map((x) => [x.id, x.applied]) }), orderId: null, apply: { kind: 'adjust', week, ids: picked.map((x) => x.id) },
        summary: `按第 ${week} 周复盘调整第 ${week + 1} 周：${picked.map((x) => x.title).join('；')}`, text: `按第 ${week} 周的复盘调整了第 ${week + 1} 周的计划。`,
      };
    }
    case 'campaign_retopic': {
      const got = await openOrder(grantId, str(a.orderId, 64));
      if (!('order' in got)) return { ok: false, ...got };
      const direction = str(a.direction, 120);
      if (!direction) return { ok: false, problems: ['direction 写这条按活动要换成什么方向（120 字内）'], fixable: true };
      const { order } = got;
      const label = await labelOf(grantId, order.id);
      return {
        ok: true, card: null, hash: itemHash(order), orderId: order.id, apply: { kind: 'retopic', order, direction },
        summary: `按活动把 ${mmdd(order.date)} 这条${label}换个方向：${direction}`, text: `按活动把 ${mmdd(order.date)} 这条${label}换了方向。`,
      };
    }
  }
}

export interface WriteInput {
  grantId: string; taskId: string; workflowId: string; callId: string; tool: WriteTool; args: Args;
  /** 递奏折时：老板驳回上一本写的原因（参谋照着改过再递），奏折摘要前面带上。 */
  revisedFor?: string | null;
}

type Done = { ok: boolean; problems?: string[]; [k: string]: unknown };

/** 真正去做（批过了，或者权限是直接做）。改数据的调 server 的规则函数；结果卡和写入尽量放在同一个事务里。 */
async function commit(input: WriteInput, p: Extract<Prepared, { ok: true }>, approved: boolean, effectKey: string): Promise<Done> {
  const from = TOOL_RULES[input.tool].advisor;
  const card = (c: AdvisorCard | null, text: string, result: Done) => ({ grantId: input.grantId, dedupeKey: effectKey, from, kind: 'card' as const, taskId: input.taskId, text, meta: { card: c, result } });
  const row = await grantRow(input.grantId);
  const user = { id: row.userId!, tenantId: row.tenantId! };
  const fail = (e: unknown): Done => ({ ok: false, problems: [(e as Error)?.message || '没做成'] });
  const a = p.apply;
  switch (a.kind) {
    case 'topic':
    case 'card': {
      const result: Done = a.kind === 'topic'
        ? { ok: true, orderId: a.order.id, date: a.order.date, title: a.topic.title, registered: true }
        : { ok: true, delivered: true };
      // 写进计划和结果卡放进同一个事务：要么都有要么都没有，重试时看到结果卡就是写成了。
      const out = await prisma.$transaction(async (tx) => {
        await board.lockAdvisorMessages(tx, input.grantId);
        const hit = await tx.advisorMessage.findUnique({ where: { grantId_dedupeKey: { grantId: input.grantId, dedupeKey: effectKey } } });
        if (hit) return ((hit.metaJson as { result?: Done } | null)?.result ?? { ok: true }) as Done;
        if (a.kind === 'topic') {
          const written = await writeTopics(tx, new Map([[a.order.id, a.topic]]), a.overwrite);
          if (!written.length) return { ok: false, problems: ['没写进去：这条刚刚开始制作，或者被别处改了。先 read_item 看现在的样子'] };
        }
        await board.appendAdvisorMessageTx(tx, card(p.card, p.text, result));
        return result;
      });
      if (out.ok && a.kind === 'topic') await queueRegistrationsQuietly(input.grantId);
      return out;
    }
    case 'persona': {
      // 批过的（老板点了批准）记成已确认；直接做的记成待确认，老板在企业资料里确认（同老对话的 record_profile）。两个函数同值重写都是幂等的。
      // 一本奏折里的几项一起写：批准就都记成已确认，直接做就都记成待确认；驳回走不到这里，一项都不写。
      const defs = a.entries.map((e) => ({ def: bizItemDef(e.key)!, value: e.value }));
      try {
        for (const { def, value } of defs) {
          if (approved) await putUserValue(user, def, value);
          else await putChatValue(user, def, value, null);
        }
      } catch (e) { return fail(e); }
      // 回给模型说清是哪种：批过的已经是已确认，不要再让老板去确认（2026-12-11 联调：批准后鸣璋还说「你在企业资料里点确认就正式生效」）。
      const result: Done = {
        ok: true, keys: a.entries.map((e) => e.key), confirmed: approved,
        note: approved ? '老板已经批准，这几项已经记成已确认、已经生效，不用老板再去企业资料确认，收尾时不要提确认'
          : '直接做的：这几项记成了待确认（已经生效），收尾时提醒老板在企业资料里确认',
      };
      const names = defs.map((d) => `「${d.def.label}」`).join('');
      const text = defs.length === 1
        ? (approved ? `${names}已经改成：${defs[0].value}。` : `${names}记成：${defs[0].value}，等你在企业资料里确认。`)
        : (approved ? `${names}都改好了，已经是确认过的。` : `${names}都记下了，等你在企业资料里确认。`);
      // 卡上带改的哪一项、记成了已确认还是待确认，页面据此放「去确认」入口。
      await board.appendAdvisorMessage(card(p.card ? { ...p.card, confirmed: approved } as AdvisorCard : null, text, result));
      return result;
    }
    case 'review': {
      // 已经生成过就不再调复盘模型（重试、重复叫醒都一样），卡片照库里的复盘出。
      let v;
      try {
        v = await weekReviewView(user, row.id, String(a.week));
        if (!v.generatedAt) v = await generateWeekReview(user, row.id, String(a.week), { usageMeta: stepUsage(user, 'jun', 'week_review') });
      } catch (e) { return fail(e); }
      const c: AdvisorCard = {
        type: 'review', title: `第 ${v.week} 周复盘`, week: v.week, startDate: v.startDate, endDate: v.endDate, metCount: v.metCount, targetCount: v.targets.length,
        judgments: v.judgments ?? [], adjustments: (v.adjustments ?? []).map((x) => ({ id: x.id, title: x.title, desc: x.desc })),
      };
      const result: Done = { ok: true, week: v.week, metCount: v.metCount, targetCount: v.targets.length, adjustments: c.adjustments };
      await board.appendAdvisorMessage(card(c, `第 ${v.week} 周复盘出来了：${v.targets.length} 项指标，达标 ${v.metCount} 项。`, result));
      return result;
    }
    case 'adjust': {
      let v;
      try { v = await applyWeekAdjustments(user, row.id, String(a.week), { adjustmentIds: a.ids }, { usageMeta: stepUsage(user, 'jun', 'adjust_plan') }); } catch (e) { return fail(e); }
      await queueRegistrationsQuietly(input.grantId);
      const { tasks } = await grantTasks(row);
      const dateOf = new Map(tasks.map((t) => [t.id, t.date]));
      const changes = v.applied.filter((x) => a.ids.includes(x.adjustmentId))
        .map((x) => ({ adjustmentId: x.adjustmentId, taskId: x.taskId, date: dateOf.get(x.taskId) ?? null, before: x.before.title, after: x.after.title }));
      const c: AdvisorCard = { type: 'plan_change', title: `按第 ${a.week} 周复盘调整第 ${a.week + 1} 周`, week: a.week, changes };
      const result: Done = { ok: true, week: a.week, changed: changes.length };
      await board.appendAdvisorMessage(card(c, `按第 ${a.week} 周的复盘改了第 ${a.week + 1} 周的 ${changes.length} 条内容。`, result));
      return result;
    }
    case 'retopic': {
      // 同老对话的 retopic：按方向重出这一条的选题（draftTopics，会调选题模型），写进计划（writeTopics），登记给制作。
      const week = weekOf(dateKey(row.startAt!), a.order.date);
      let topics: Map<string, StoredTopic>;
      try {
        ({ topics } = await draftTopics(row, week, {
          taskIds: [a.order.id], overwrite: true, directions: [{ contentType: (a.order.contentType ?? 'persona') as never, title: a.direction, desc: '' }],
          usageMeta: stepUsage(user, 'grow', 'campaign_retopic'),
        }));
      } catch (e) { return fail(e); }
      const topic = topics.get(a.order.id);
      if (!topic) return { ok: false, problems: ['这次选题没写好，再试一次或者照实交回'] };
      const old = a.order.opsTopicJson as StoredTopic | null;
      const c: AdvisorScriptCard = {
        type: 'script', action: 'swap', orderId: a.order.id, date: a.order.date, contentLabel: await labelOf(input.grantId, a.order.id),
        title: topic.title, why: topic.why, points: topic.points, topics: topic.topics ?? [], shots: topic.script?.shots ?? [], replaced: old?.title ?? null,
      };
      const result: Done = { ok: true, orderId: a.order.id, title: topic.title, registered: true };
      const out = await prisma.$transaction(async (tx) => {
        await board.lockAdvisorMessages(tx, input.grantId);
        const hit = await tx.advisorMessage.findUnique({ where: { grantId_dedupeKey: { grantId: input.grantId, dedupeKey: effectKey } } });
        if (hit) return ((hit.metaJson as { result?: Done } | null)?.result ?? { ok: true }) as Done;
        const written = await writeTopics(tx, topics, true);
        if (!written.length) return { ok: false, problems: ['这条已经开始制作，不能再换选题'] };
        await board.appendAdvisorMessageTx(tx, card(c, `按活动把 ${mmdd(a.order.date)}《${old?.title ?? ''}》换成了《${topic.title}》，${madeNote(c.shots)}`, result));
        return result;
      });
      if (out.ok) await queueRegistrationsQuietly(input.grantId);
      return out;
    }
  }
}

/**
 * 执行写工具。同一流程的同一次调用只做一次（结果卡的去重键 effect:<流程>:<调用>，重试直接拿上次的结果）。
 * 递过奏折的：只有批准了才做，而且递折时的指纹变了（计划在批之前变了）就不做、在消息流里说明原因。
 * 没递奏折的：现在的权限必须是「直接做」。
 */
export async function runWriteTool(input: WriteInput): Promise<unknown> {
  const effectKey = `effect:${input.workflowId}:${input.callId}`;
  const done = await board.findAdvisorMessage(input.grantId, effectKey);
  if (done) {
    // 上次已经做成（写入和结果卡同一个事务，或者规则函数本身幂等）：直接拿上次的结果；登记给制作再排一次（幂等）。
    const prev = (done.metaJson as { result?: { ok?: boolean } } | null)?.result ?? { ok: true };
    if (prev.ok && !TOOL_RULES[input.tool].cardOnly) await queueRegistrationsQuietly(input.grantId);
    return prev;
  }
  const memorial = await board.findAdvisorMemorial(input.workflowId, input.callId);
  if (memorial && memorial.status !== 'approved') return { ok: false, problems: ['老板没有批准这件事，没做。不要再次提交'] };
  if (!memorial && (await permNow({ grantId: input.grantId, tool: input.tool, args: input.args, revised: !!input.revisedFor })) === 'confirm') {
    return { ok: false, problems: ['这件事要先问老板；权限刚改成了先问你，请重新调用一次，系统会递奏折'] };
  }
  const p = await prepareWrite(input.grantId, input.tool, input.args);
  if (memorial && (!p.ok || (memorial.itemHash && p.hash !== memorial.itemHash))) {
    const why = p.ok ? '这件事涉及的内容在你批之前已经变了' : p.problems[0];
    const result = { ok: false, problems: [`计划在老板批准之前变了，没执行：${why}。交回时照实说，不要再提交`] };
    await board.appendAdvisorMessage({ grantId: input.grantId, dedupeKey: effectKey, from: TOOL_RULES[input.tool].advisor, kind: 'error', taskId: input.taskId, text: `你批的「${memorial.summary}」没有执行：${why}。`, meta: { result } });
    return result;
  }
  if (!p.ok) return { ok: false, problems: p.problems };
  const out = await commit(input, p, !!memorial, effectKey);
  if (faultAfterWrite > 0) { faultAfterWrite -= 1; throw new Error('测试：写完之后、返回之前出错'); }
  return out;
}

// —— 奏折 ——

/**
 * 写工具里调的 server 模型（诸葛出复盘、按复盘调整重出选题、青衍按活动重出选题）：记成 kind=advisor，
 * agentKey = advisor:<参谋>:<哪一步>，和参谋自己的调用一起算成本（老网页路径不给，照旧记 aux）。
 */
function stepUsage(user: { id: string; tenantId: string }, advisor: AdvisorKey, step: string) {
  return { auxKind: 'advisor', productCode: 'junshi', agentKey: `advisor:${advisor}:${step}`, userId: user.id, tenantId: user.tenantId };
}

/** 键排好序的 JSON：比较两次调用的参数是不是一样。 */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

export type FileResult = { ok: true; memorialId: string; waitMs: number } | { ok: false; problems: string[] };

/** 需要老板批的写工具被调用：先核参数（不合格的不打扰老板，交回模型改），再递一本奏折（同一次调用只递一本），任务标「等批准」。 */
export async function fileMemorial(input: WriteInput): Promise<FileResult> {
  const hit = await board.findAdvisorMemorial(input.workflowId, input.callId);
  const limits = await advisorLimits();
  const advisor = TOOL_RULES[input.tool].advisor;
  let m = hit;
  if (!m) {
    // 同一件事里同一个工具、同样的参数已经递过：不再递第二本（2026-12-11 真实模型：青衍批过的换方向又原样调了一次）。
    const same = (await prisma.advisorMemorial.findMany({ where: { workflowId: input.workflowId, tool: input.tool }, orderBy: { createdAt: 'asc' } }))
      .find((x) => stableJson((x.argsJson as { input?: unknown } | null)?.input) === stableJson(input.args));
    if (same) {
      if (same.status !== 'pending') return { ok: false, problems: [`同样的内容这件事里已经递过（${same.status === 'approved' ? '老板批了，已经做了' : '老板没批'}），不要再提交，直接收尾说明`] };
      m = same;
    }
  }
  if (!m) {
    const p = await prepareWrite(input.grantId, input.tool, input.args);
    if (!p.ok) return { ok: false, problems: p.problems };
    // 老板没批、写了原因，参谋照着改过再递：奏折上写明是按哪句意见改的。
    if (input.revisedFor) p.summary = `按你说的「${input.revisedFor.slice(0, 40)}」改过：${p.summary}`;
    // 同一件事里同一条内容、同一个工具已经批过：换个说法也不再递（2026-12-11 真实模型：青衍批过 12-20 换方向，又换了几个字递一本）。老板没批的可以改了再递。
    if (p.orderId && (await prisma.advisorMemorial.findFirst({ where: { workflowId: input.workflowId, tool: input.tool, orderId: p.orderId, status: 'approved' } }))) {
      return { ok: false, problems: ['这条内容这件事里已经按你递的改过了（老板批了），不要再递，直接收尾说明'] };
    }
    m = (await board.fileAdvisorMemorial({
      grantId: input.grantId, taskId: input.taskId, workflowId: input.workflowId, callId: input.callId, advisor, tool: input.tool,
      orderId: p.orderId, args: { card: p.card, input: input.args }, summary: p.summary, itemHash: p.hash, hours: limits.approvalHours,
    })).row;
  }
  await board.appendAdvisorMessage({
    grantId: input.grantId, dedupeKey: `memorial:${m.id}`, from: advisor, kind: 'memorial', taskId: input.taskId, text: `需要你确认：${m.summary}`, meta: { memorialId: m.id },
  });
  await board.updateAdvisorTask(input.taskId, { status: 'waiting' });
  await board.clearAdvisorPresence(input.workflowId);
  const slice = limits.approvalPollMinutes * 60_000;
  return { ok: true, memorialId: m.id, waitMs: Math.max(1000, Math.min(slice, m.expiresAt.getTime() - now().getTime())) };
}

/**
 * 流程醒来（收到批复信号，或这一小段到了）看奏折：以库里为准。还在待批、没到期：返回下一段等多久；到期了标过期。
 * 过期不另写消息：状态在奏折上，读消息流时带出来；参谋交回时照实说没执行。
 */
export async function memorialOutcome(input: { memorialId: string }): Promise<{ status: string; reason: string | null; waitMs: number }> {
  const limits = await advisorLimits();
  const { row: m, waitMs } = await board.checkAdvisorMemorial(input.memorialId, limits.approvalPollMinutes * 60_000);
  if (m.status !== 'pending') await board.updateAdvisorTask(m.taskId, { status: 'running' });
  return { status: m.status, reason: m.reason, waitMs };
}

// —— 到点开工 ——

/**
 * 每天看名单里的开通：今天起到往后 lookaheadDays 天，还没开始制作、还没有选题和脚本的内容，各建一件事交给易谋。
 * 从今天起：名单里的开通不再跑老的 ops-plan-topics，今天还空着的只有这里补（已开始制作的本来就不是 pending）。
 * 要老板拍的内容也一样（老板得先有脚本才知道拍什么），镜头按素材方式标「要你拍」（prepareWrite 管）。
 * 易谋那一档设成「暂停」、或这一项在「接下来 7 天」里被暂停（make:<内容 id>）的不建。
 * 返回还没起流程的那些：今天新建的，加上最近 3 天还在排队的（不管哪来的：对话派的、回填叫醒的，起流程时 Temporal 连不上留下的）。
 * 已经在跑、只是在等位置的那些也是排队状态，再起一次会被认出来，不会起两条。
 */
export async function createScheduledTasks(): Promise<{ tasks: { taskId: string; workflowId: string }[]; timeoutMs: number }> {
  const out: { taskId: string; workflowId: string }[] = [];
  const limits = await advisorLimits();
  const today = dateKey(now());
  const first = today;
  const last = addDays(today, limits.lookaheadDays);
  for (const grantId of await advisorGrantList()) {
    const row = await prisma.opsPlanGrant.findUnique({ where: { id: grantId } });
    if (!row || row.status !== 'active' || !row.userId || !row.startAt) continue;
    if ((await advisorSettings(row)).get('bian')?.cadence === 'paused') continue;
    const paused = new Set((await prisma.opsUpcomingPause.findMany({ where: { grantId }, select: { itemKey: true } })).map((p) => p.itemKey));
    const { tasks } = await grantTasks(row);
    for (const t of tasks) {
      if (t.date < first || t.date > last || t.topicState !== 'pending') continue;
      if (!(t.status === 'scheduled' || t.status === 'returned') || paused.has(`make:${t.id}`)) continue;
      const brief: AdvisorBrief = {
        goal: `给 ${t.date} 这条${t.contentLabel}写选题和脚本，写进计划`,
        basis: `计划第 ${t.week} 周 ${t.date}，${t.contentLabel}，${t.materialLabel}；现在还没有选题和脚本`,
        decided: '日期、内容类型、素材方式都不改',
        deliver: `一条选题和脚本（用 write_script 写 orderId=${t.id}）`,
        returnTo: '诸葛',
      };
      const r = await board.createAdvisorTask({
        grantId, dedupeKey: `make:${t.id}:${t.date}`, source: 'schedule', advisor: 'bian', orderId: t.id,
        title: `写 ${mmdd(t.date)} ${t.contentLabel}的脚本`, brief, dailyCap: limits.dailyTasks,
      });
      if (!r.ok) { console.warn('[advisor] 今天的事到上限了，到点开工没建', grantId, t.id); break; }
      if (r.created) {
        await board.appendAdvisorMessage({
          grantId, dedupeKey: `dispatch:${r.task.id}`, from: 'jun', kind: 'dispatch', taskId: r.task.id,
          text: `到点开工：${mmdd(t.date)} 这条${t.contentLabel}还没有脚本，交给易谋写`, meta: { brief, to: 'bian' },
        });
      }
      if (r.task.status === 'queued') out.push({ taskId: r.task.id, workflowId: r.task.workflowId });
    }
    // 还在排队的事（回填叫醒、对话派的，起流程时 Temporal 连不上留下的）：这里补起（流程已经在跑的，起的时候会被认出来，不会起两条）。
    const stuck = await prisma.advisorTask.findMany({
      where: { grantId, status: 'queued', createdAt: { gte: new Date(now().getTime() - 3 * 86_400_000) } }, select: { id: true, workflowId: true },
    });
    for (const t of stuck) if (!out.some((o) => o.taskId === t.id)) out.push({ taskId: t.id, workflowId: t.workflowId });
  }
  return { tasks: out, timeoutMs: advisorTaskTimeoutMs(limits) };
}
