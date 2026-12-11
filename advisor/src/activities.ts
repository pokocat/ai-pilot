// 参谋运行时的活动：流程里所有碰数据库、读文件、取时间的事都在这里（流程代码必须可重放）。
// 活动是「至少执行一次」：每个写操作都带去重键（消息）或按（流程编号 + 工具调用编号）幂等（写工具、奏折）。
// 业务规则一律调 server 里的函数（bridge.ts），这里只做参数校验、幂等和写消息。
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { ApplicationFailure } from '@temporalio/common';
import type { AdvisorBrief, AdvisorScriptCard, AdvisorTaskStatus } from '../../shared/contracts';
import {
  ADVISOR_CONNECTED_KEYS, ADVISOR_PRESENCE_TTL_MS, ORDER_SELECT, addDays, advisorAttachmentMaterial, advisorGrantList, advisorLimits, advisorSettings, board,
  checkTopic, dateKey, gatherEvidence, grantTasks, isOpen, missingOf, now, permOf, prisma, profileSnapshot,
  queueRegistrationsQuietly, readOnboardingState, weekOf, writeTopics, type AdvisorLimits, type OrderRow, type StoredTopic,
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
const prompts = () => ({ jun: prompt('advisor-jun.md'), bian: prompt('advisor-bian.md') });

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

export interface Setup { prompts: { jun: string; bian: string }; limits: AdvisorLimits; enabled: boolean }

/** 对话流程开始时读一次：提示词、上限、还在不在名单里。一条流程从头到尾用同一版提示词。 */
export async function loadChatSetup(input: { grantId: string }): Promise<Setup> {
  const enabled = (await advisorGrantList()).includes(input.grantId);
  return { prompts: prompts(), limits: await advisorLimits(), enabled };
}

export type ChatTurn = { skip: true } | { skip: false; text: string; to: string | null; toName: string | null; connected: boolean; context: string };

/**
 * 处理老板的第 seq 条：已经回复过的跳过（信号重发、流程重启）；否则给出老板的话、点名给谁、最近的对话。
 * 点名的人这一步还没接上（鸣璋、青衍、墨言）：connected=false，由诸葛接话照实说。
 */
export async function chatTurn(input: { grantId: string; seq: number; history: number }): Promise<ChatTurn> {
  const msg = await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId: input.grantId, seq: input.seq } } });
  if (!msg || msg.from !== 'boss') return { skip: true };
  if (await board.findAdvisorMessage(input.grantId, `reply:${input.seq}`)) return { skip: true };
  const rows = await board.recentAdvisorMessages(input.grantId, input.history, input.seq - 1);
  const to = (msg.metaJson as { to?: string | null } | null)?.to ?? null;
  const connected = !to || (ADVISOR_CONNECTED_KEYS as readonly string[]).includes(to);
  return { skip: false, text: msg.text, to, toName: to ? NAME[to] ?? to : null, connected, context: await contextText(input.grantId, rows) };
}

const MEMORIAL_STATE: Record<string, string> = { pending: '老板还没批', approved: '老板批准了', rejected: '老板驳回了', expired: '过期没批' };

async function contextText(grantId: string, rows: Awaited<ReturnType<typeof board.recentAdvisorMessages>>): Promise<string> {
  const ids = rows.filter((r) => r.kind === 'memorial').map((r) => (r.metaJson as { memorialId?: string } | null)?.memorialId).filter((x): x is string => !!x);
  const ms = new Map((ids.length ? await prisma.advisorMemorial.findMany({ where: { id: { in: ids } } }) : []).map((m) => [m.id, m]));
  const lines = rows.map((r) => {
    const who = NAME[r.from] ?? r.from;
    const meta = (r.metaJson ?? {}) as { card?: AdvisorScriptCard; brief?: AdvisorBrief; memorialId?: string; to?: string | null };
    switch (r.kind) {
      case 'card': return `${who}交了一条：${meta.card ? `${meta.card.date}《${meta.card.title}》` : r.text}`;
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
  return [`今天是 ${today}（北京时间）。`, '【最近的对话，旧的在前】', lines.length ? lines.join('\n') : '（还没有）'].join('\n');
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
 * 老板第 seq 条带的附件整理成给参谋看的材料（server 的 advisorAttachmentMaterial，规则同老对话）；没有附件返回 null。
 * 有附件时先挂「正在看附件」。读图结果存在那条消息上，重试不再调看图模型。
 */
export async function attachmentMaterial(input: { grantId: string; seq: number; workflowId: string; advisor: string }): Promise<string | null> {
  const msg = await prisma.advisorMessage.findUnique({ where: { grantId_seq: { grantId: input.grantId, seq: input.seq } } });
  if (!msg || (!board.refsOf(msg.metaJson).length && !board.textsOf(msg.metaJson).length)) return null;
  await board.setAdvisorPresence({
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
 * 对话里开一件事交给任务流程：诸葛派给易谋（by=jun），或易谋自己接下（by=bian）。同一次工具调用只建一件、写一条派活记录。
 * 流程编号由任务 id 推出。权限和奏折照旧（任务流程里的写工具管）。
 */
export async function dispatchTask(input: { grantId: string; workflowId: string; callId: string; by: 'jun' | 'bian'; args: Record<string, unknown> }):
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
  const r = await board.createAdvisorTask({
    grantId: input.grantId, dedupeKey: `chat:${input.workflowId}:${input.callId}`, source: 'chat', advisor: 'bian', orderId,
    title: brief.goal, brief, dailyCap: limits.dailyTasks,
  });
  if (!r.ok) return { ok: false, message: `今天派给参谋的事已经有 ${r.cap} 件了，到了上限，明天再派` };
  await board.appendAdvisorMessage({
    grantId: input.grantId, dedupeKey: `dispatch:${r.task.id}`, from: input.by, kind: 'dispatch', taskId: r.task.id,
    text: input.by === 'jun' ? `诸葛把这件事交给易谋：${brief.goal}` : `易谋接下这件事：${brief.goal}`, meta: { brief, to: 'bian' },
  });
  return { ok: true, taskId: r.task.id, workflowId: r.task.workflowId, created: r.created };
}

// —— 任务 ——

export interface TaskSetup extends Setup {
  grantId: string; title: string; brief: AdvisorBrief; orderId: string | null; source: string; status: AdvisorTaskStatus;
}

export async function loadTask(input: { taskId: string }): Promise<TaskSetup> {
  const t = await prisma.advisorTask.findUniqueOrThrow({ where: { id: input.taskId } });
  return {
    grantId: t.grantId, title: t.title, brief: t.briefJson as unknown as AdvisorBrief, orderId: t.orderId, source: t.source, status: t.status as AdvisorTaskStatus,
    prompts: prompts(), limits: await advisorLimits(), enabled: (await advisorGrantList()).includes(t.grantId),
  };
}

export async function taskStarted(input: { taskId: string }): Promise<void> {
  await board.updateAdvisorTask(input.taskId, { status: 'running' });
}

export async function setTaskStatus(input: { taskId: string; status: AdvisorTaskStatus }): Promise<void> {
  await board.updateAdvisorTask(input.taskId, { status: input.status });
}

export interface UsageSnap { requests: number; inputTokens: number; outputTokens: number }

/** 一件事收尾：易谋自己把结果发到消息流（诸葛不转述），任务标完成或失败。没做成照实说，不装作做完了。 */
export async function finishTask(input: { taskId: string; grantId: string; workflowId: string; ok: boolean; text: string; usage: UsageSnap | null }): Promise<void> {
  await board.clearAdvisorPresence(input.workflowId);
  const text = input.ok ? tidy(input.text) : input.text;
  await board.appendAdvisorMessage({
    grantId: input.grantId, dedupeKey: `result:${input.taskId}`, from: 'bian', kind: input.ok ? 'text' : 'error', taskId: input.taskId, text: text || '这件事做完了。',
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
  const ev = await gatherEvidence(user, snap);
  return {
    items: [...ev.items.values()].map((v) => `${v.label}：${v.value}`),
    files: [...ev.files.values()].slice(0, 10).map((f) => `${f.fileName}${f.category ? `（${f.category}）` : ''}：${f.head.slice(0, 80)}`),
    missing: missingOf(snap).map((m) => m.label),
  };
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

// —— 易谋的写工具：写脚本（produce_scripts）、换选题（swap_topics） ——

export type WriteTool = 'write_script' | 'swap_topic';
const PERM_KEY: Record<WriteTool, string> = { write_script: 'produce_scripts', swap_topic: 'swap_topics' };

/** 这份开通现在的权限：auto 直接做，confirm 先递奏折。 */
export async function permNow(input: { grantId: string; tool: WriteTool }): Promise<'auto' | 'confirm'> {
  const row = await grantRow(input.grantId);
  return permOf(await advisorSettings(row), 'bian', PERM_KEY[input.tool]);
}

const itemHash = (o: Pick<OrderRow, 'opsTopicJson' | 'opsStatus' | 'opsStartedAt' | 'date'>) =>
  createHash('sha256').update(JSON.stringify({ t: o.opsTopicJson ?? null, s: o.opsStatus ?? null, st: o.opsStartedAt?.toISOString() ?? null, d: o.date })).digest('hex').slice(0, 32);

/** 参数不合格时给模型的提示（判定仍以 checkTopic 为准，这里只是把哪里不对说清楚）。 */
function hints(a: Record<string, unknown>): string[] {
  const out: string[] = [];
  const title = str(a.title, 200);
  if (title.length < 1 || title.length > 30) out.push('title 要 1–30 字');
  const why = str(a.why, 200);
  if (!why || why.length > 80) out.push('why 要 1–80 字');
  const points = Array.isArray(a.points) ? a.points : [];
  if (points.length < 2 || points.length > 4 || points.some((p) => typeof p !== 'string' || !p.trim() || p.length > 40)) out.push('points 要 2–4 条，每条 1–40 字');
  const shots = Array.isArray(a.shots) ? a.shots as Record<string, unknown>[] : [];
  if (shots.length < 2 || shots.length > 8) out.push('shots 要 2–8 镜');
  if (shots.some((s) => !str(s?.visual, 200) || str(s?.visual, 200).length > 60)) out.push('每镜 visual 要 1–60 字');
  if (shots.some((s) => typeof s?.line === 'string' && s.line.length > 80)) out.push('每镜 line 最多 80 字');
  if (shots.some((s) => !Number.isInteger(s?.seconds) || (s.seconds as number) < 1 || (s.seconds as number) > 30)) out.push('每镜 seconds 要是 1–30 的整数');
  return out.length ? out : ['参数不合格，按工具说明检查每个字段'];
}

type Prepared =
  | { ok: true; order: OrderRow; topic: StoredTopic; card: AdvisorScriptCard; hash: string; summary: string }
  | { ok: false; problems: string[]; fixable: boolean };

async function prepareWrite(grantId: string, tool: WriteTool, a: Record<string, unknown>): Promise<Prepared> {
  const orderId = str(a.orderId, 64);
  const order = orderId ? await prisma.casefileOrder.findFirst({
    where: { id: orderId, opsGrantId: grantId },
    select: ORDER_SELECT,
  }) : null;
  if (!order) return { ok: false, problems: ['计划里没有这条内容，先用 read_plan 查 orderId'], fixable: true };
  if (!isOpen(order)) return { ok: false, problems: ['这条已经开始制作了，不能再改'], fixable: false };
  const old = order.opsTopicJson as StoredTopic | null;
  if (tool === 'write_script' && old) return { ok: false, problems: ['这条已经有选题和脚本了；要换掉用 swap_topic'], fixable: false };
  if (tool === 'swap_topic' && !old) return { ok: false, problems: ['这条还没有选题；用 write_script 写'], fixable: true };
  const shots = Array.isArray(a.shots) ? a.shots : [];
  const raw = {
    taskId: order.id, title: a.title, why: a.why, points: a.points, shootHint: a.shootHint ?? null,
    topics: Array.isArray(a.topics) ? a.topics : [], script: { shots },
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
  const contentLabel = (await grantTasks(await grantRow(grantId))).tasks.find((x) => x.id === order.id)?.contentLabel ?? '';
  const card: AdvisorScriptCard = {
    type: 'script', action: tool === 'write_script' ? 'write' : 'swap', orderId: order.id, date: order.date, contentLabel,
    title: topic.title, why: topic.why, points: topic.points, topics: topic.topics ?? [], shots: topic.script!.shots, replaced: old?.title ?? null,
  };
  const summary = tool === 'write_script'
    ? `写 ${mmdd(order.date)}《${topic.title}》的脚本并交给制作`
    : `把 ${mmdd(order.date)}《${old?.title ?? ''}》换成《${topic.title}》`;
  return { ok: true, order, topic, card, hash: itemHash(order), summary };
}

export interface WriteInput { grantId: string; taskId: string; workflowId: string; callId: string; tool: WriteTool; args: Record<string, unknown> }

/**
 * 执行写工具。同一流程的同一次调用只做一次（结果卡的去重键 effect:<流程>:<调用>，重试直接拿上次的结果）。
 * 递过奏折的：只有批准了才做，而且递折时那条内容的指纹变了（计划在批之前变了）就不做、在消息流里说明原因。
 * 没递奏折的：现在的权限必须是「直接做」。已经开始制作的内容不能改。
 */
export async function runWriteTool(input: WriteInput): Promise<unknown> {
  const effectKey = `effect:${input.workflowId}:${input.callId}`;
  const done = await board.findAdvisorMessage(input.grantId, effectKey);
  if (done) {
    // 上次已经写成（写进计划和结果卡是同一个事务）：直接拿上次的结果；登记给制作可能还没排上，再排一次（幂等）。
    const prev = (done.metaJson as { result?: { ok?: boolean } } | null)?.result ?? { ok: true };
    if (prev.ok) await queueRegistrationsQuietly(input.grantId);
    return prev;
  }
  const memorial = await board.findAdvisorMemorial(input.workflowId, input.callId);
  if (memorial && memorial.status !== 'approved') return { ok: false, problems: ['老板没有批准这件事，没做。不要再次提交'] };
  if (!memorial && (await permNow({ grantId: input.grantId, tool: input.tool })) === 'confirm') {
    return { ok: false, problems: ['这件事要先问老板；权限刚改成了先问你，请重新调用一次，系统会递奏折'] };
  }
  const p = await prepareWrite(input.grantId, input.tool, input.args);
  if (memorial) {
    const now0 = p.ok ? p.hash : (await currentHash(input.grantId, memorial.orderId));
    if (!p.ok || now0 !== memorial.itemHash) {
      const why = p.ok ? '这条内容在你批之前已经变了' : p.problems[0];
      const result = { ok: false, problems: [`计划在老板批准之前变了，没执行：${why}。交回时照实说，不要再提交`] };
      await board.appendAdvisorMessage({ grantId: input.grantId, dedupeKey: effectKey, from: 'bian', kind: 'error', taskId: input.taskId, text: `你批的「${memorial.summary}」没有执行：${why}。`, meta: { result } });
      return result;
    }
  }
  if (!p.ok) return { ok: false, problems: p.problems };
  const overwrite = input.tool === 'swap_topic';
  const result = { ok: true, orderId: p.order.id, date: p.order.date, title: p.topic.title, registered: true };
  const text = input.tool === 'write_script'
    ? `写好了 ${mmdd(p.order.date)}《${p.topic.title}》，已交给制作。`
    : `把 ${mmdd(p.order.date)}《${p.card.replaced ?? ''}》换成了《${p.topic.title}》，已交给制作。`;
  // 写进计划和结果卡放进同一个事务：要么都有要么都没有，重试时看到结果卡就是写成了（上面直接返回）。
  const out = await prisma.$transaction(async (tx) => {
    await board.lockAdvisorMessages(tx, input.grantId);
    const hit = await tx.advisorMessage.findUnique({ where: { grantId_dedupeKey: { grantId: input.grantId, dedupeKey: effectKey } } });
    if (hit) return (hit.metaJson as { result?: unknown } | null)?.result ?? { ok: true };
    const written = await writeTopics(tx, new Map([[p.order.id, p.topic]]), overwrite);
    if (!written.length) return { ok: false, problems: ['没写进去：这条刚刚开始制作，或者被别处改了。先 read_item 看现在的样子'] };
    await board.appendAdvisorMessageTx(tx, { grantId: input.grantId, dedupeKey: effectKey, from: 'bian', kind: 'card', taskId: input.taskId, text, meta: { card: p.card, result } });
    return result;
  });
  if ((out as { ok?: boolean }).ok) await queueRegistrationsQuietly(input.grantId);
  if (faultAfterWrite > 0) { faultAfterWrite -= 1; throw new Error('测试：写完之后、返回之前出错'); }
  return out;
}

async function currentHash(grantId: string, orderId: string | null): Promise<string | null> {
  if (!orderId) return null;
  const o = await prisma.casefileOrder.findFirst({ where: { id: orderId, opsGrantId: grantId }, select: { opsTopicJson: true, opsStatus: true, opsStartedAt: true, date: true } });
  return o ? itemHash(o) : null;
}

// —— 奏折 ——

export type FileResult = { ok: true; memorialId: string; waitMs: number } | { ok: false; problems: string[] };

/** 需要老板批的写工具被调用：先核参数（不合格的不打扰老板，交回模型改），再递一本奏折（同一次调用只递一本），任务标「等批准」。 */
export async function fileMemorial(input: WriteInput): Promise<FileResult> {
  const hit = await board.findAdvisorMemorial(input.workflowId, input.callId);
  const limits = await advisorLimits();
  let m = hit;
  if (!m) {
    const p = await prepareWrite(input.grantId, input.tool, input.args);
    if (!p.ok) return { ok: false, problems: p.problems };
    m = (await board.fileAdvisorMemorial({
      grantId: input.grantId, taskId: input.taskId, workflowId: input.workflowId, callId: input.callId, advisor: 'bian', tool: input.tool,
      orderId: p.order.id, args: { card: p.card, input: input.args }, summary: p.summary, itemHash: p.hash, hours: limits.approvalHours,
    })).row;
  }
  await board.appendAdvisorMessage({
    grantId: input.grantId, dedupeKey: `memorial:${m.id}`, from: 'bian', kind: 'memorial', taskId: input.taskId, text: `需要你确认：${m.summary}`, meta: { memorialId: m.id },
  });
  await board.updateAdvisorTask(input.taskId, { status: 'waiting' });
  await board.clearAdvisorPresence(input.workflowId);
  const slice = limits.approvalPollMinutes * 60_000;
  return { ok: true, memorialId: m.id, waitMs: Math.max(1000, Math.min(slice, m.expiresAt.getTime() - now().getTime())) };
}

/**
 * 流程醒来（收到批复信号，或这一小段到了）看奏折：以库里为准。还在待批、没到期：返回下一段等多久；到期了标过期。
 * 过期不另写消息：状态在奏折上，读消息流时带出来；易谋交回时照实说没执行。
 */
export async function memorialOutcome(input: { memorialId: string }): Promise<{ status: string; reason: string | null; waitMs: number }> {
  const limits = await advisorLimits();
  const { row: m, waitMs } = await board.checkAdvisorMemorial(input.memorialId, limits.approvalPollMinutes * 60_000);
  if (m.status !== 'pending') await board.updateAdvisorTask(m.taskId, { status: 'running' });
  return { status: m.status, reason: m.reason, waitMs };
}

// —— 到点开工 ——

/**
 * 每天看名单里的开通：明天起往后 lookaheadDays 天，还没开始制作、还没有选题和脚本的内容，各建一件事交给易谋。
 * 要老板拍的内容也一样（老板得先有脚本才知道拍什么），镜头按素材方式标「要你拍」（prepareWrite 管）。
 * 易谋那一档设成「暂停」、或这一项在「接下来 7 天」里被暂停（make:<内容 id>）的不建。返回还没起流程的那些（重跑时补起）。
 */
export async function createScheduledTasks(): Promise<{ tasks: { taskId: string; workflowId: string }[]; timeoutMs: number }> {
  const out: { taskId: string; workflowId: string }[] = [];
  const limits = await advisorLimits();
  const today = dateKey(now());
  const first = addDays(today, 1);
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
        goal: `给 ${t.date} 这条${t.contentLabel}写选题和脚本，交给制作`,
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
  }
  return { tasks: out, timeoutMs: Math.round((limits.approvalHours * 3 + 2) * 3_600_000) };
}
