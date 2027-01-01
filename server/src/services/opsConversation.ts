// 军师对话（多段）：有哪几段、叫什么、能不能写、列表和搜索。契约见 shared/contracts.d.ts 的 OpsConversation。
// 消息不搬家：老对话在 session / message，参谋运行时在 advisor_message（conversationId 空 = 日常安排）。
// 以前一份开通只有一段对话，升级不用迁移：第一次读到时按现有会话补出「日常安排」和开通前那段。
import { Prisma, type OpsConversation as Row, type OpsPlanGrant } from '@prisma/client';
import type { AdvisorCoreKey, ChatReply, OpsConversation, OpsConversationsView, OpsCoreAdvisorKey } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { dateKey, now } from './clock.js';
import { advisorGrantList } from './advisorFlag.js';
import { LOBBY_PREFIX, LOBBY_TITLE, OpsPlanError, lobbyKey } from './opsPlanGrant.js';
import { addDays } from './opsSchedule.js';
import { chatWorkflowId } from '../data/advisorRuntime.js';

type Actor = { id: string; tenantId: string };
type Tx = Prisma.TransactionClient;

export const DAILY_TITLE = '日常安排';
export const TITLE_MAX = 30;
const TITLE_AUTO = 18;
/** 参谋接话前这么久内算「正在回复」：刚发出去、流程还没开始写「谁在干什么」。 */
const WAIT_REPLY_MS = 2 * 60_000;
const FINAL_JOB = ['completed', 'truncated', 'failed', 'cancelled'];

/** 标题取第一句话。 */
export function titleOf(text: string): string {
  const first = text.trim().split(/[\n。！？!?；;]/).map((s) => s.replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
  const chars = [...first];
  return chars.length > TITLE_AUTO ? `${chars.slice(0, TITLE_AUTO).join('')}…` : first || '新对话';
}

export const grantLive = (g: Pick<OpsPlanGrant, 'status' | 'endAt'>) => g.status === 'active' && (!g.endAt || g.endAt > now());

const lock = (tx: Tx, userId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsconv:${userId}`}))`;

const GRANT_SELECT = { id: true, status: true, planName: true, startAt: true, endAt: true, appliedAt: true, createdAt: true } as const;
type GrantRow = Prisma.OpsPlanGrantGetPayload<{ select: typeof GRANT_SELECT }>;

/** 补齐每份开通的「日常安排」，把还没登记的会话登记上。返回这个人的全部对话（含已删除的墓碑）。 */
async function ensure(user: Actor): Promise<{ rows: Row[]; grants: GrantRow[]; advisorOn: Set<string> }> {
  const advisorOn = new Set(await advisorGrantList());
  const mine = { userId: user.id, tenantId: user.tenantId };
  const load = async (tx: Tx | typeof prisma) => {
    const grants = await tx.opsPlanGrant.findMany({ where: { ...mine, status: { in: ['active', 'revoked'] } }, orderBy: [{ appliedAt: 'desc' }, { createdAt: 'desc' }], select: GRANT_SELECT });
    const [rows, sessions] = await Promise.all([
      tx.opsConversation.findMany({ where: mine }),
      tx.session.findMany({ where: { ...mine, opsGrantId: { in: [...grants.map((g) => g.id), lobbyKey(user.id)] }, messages: { some: {} } }, orderBy: { createdAt: 'asc' }, select: { id: true, opsGrantId: true, createdAt: true } }),
    ]);
    const known = new Set(rows.map((r) => r.sessionId));
    return { grants, rows, loose: sessions.filter((s) => !known.has(s.id)) };
  };
  const first = await load(prisma);
  const daily = (rows: Row[], g: GrantRow) => rows.find((r) => r.grantId === g.id && r.key === 'daily');
  const settled = !first.loose.length && first.grants.every((g) => { const d = daily(first.rows, g); return d && !(advisorOn.has(g.id) && d.sessionId); });
  if (settled) return { ...first, advisorOn };

  return prisma.$transaction(async (tx) => {
    await lock(tx, user.id);
    const { grants, rows, loose } = await load(tx);
    const lastMessage = async (sessionId: string) => (await tx.message.findFirst({ where: { sessionId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }))?.createdAt ?? null;
    const add = async (data: Omit<Prisma.OpsConversationUncheckedCreateInput, 'userId' | 'tenantId'>) => { rows.push(await tx.opsConversation.create({ data: { ...mine, ...data } })); };
    for (const g of grants) {
      const own = loose.filter((s) => s.opsGrantId === g.id).map((s) => s.id);
      const on = advisorOn.has(g.id);
      let d = daily(rows, g);
      if (d?.sessionId && on) {
        // 换到参谋运行时之后，「日常安排」读新的消息流，老的那段单独留着查看。
        own.unshift(d.sessionId);
        const moved = await tx.opsConversation.update({ where: { id: d.id }, data: { sessionId: null } });
        rows[rows.indexOf(d)] = moved;
        d = moved;
      }
      if (!d) {
        const sessionId = on ? null : own.shift() ?? null;
        const last = sessionId ? await lastMessage(sessionId)
          : (await tx.advisorMessage.findFirst({ where: { grantId: g.id, conversationId: null }, orderBy: { seq: 'desc' }, select: { createdAt: true } }))?.createdAt;
        await add({ grantId: g.id, key: 'daily', kind: 'daily', title: DAILY_TITLE, sessionId, lastAt: last ?? g.appliedAt ?? g.createdAt });
      } else if (!on && !d.sessionId && own.length) {
        rows[rows.indexOf(d)] = await tx.opsConversation.update({ where: { id: d.id }, data: { sessionId: own.shift()! } });
      }
      for (const sessionId of own) {
        const last = await lastMessage(sessionId);
        if (!last) continue;
        const before = last <= (g.appliedAt ?? g.createdAt) && !rows.some((r) => r.grantId === g.id && r.key === 'before');
        await add({ grantId: g.id, key: before ? 'before' : `session:${sessionId}`, kind: before ? 'before' : 'chat', title: before ? LOBBY_TITLE : '之前的对话', sessionId, lastAt: last });
      }
    }
    for (const s of loose.filter((x) => x.opsGrantId === lobbyKey(user.id))) {
      const last = await lastMessage(s.id);
      if (last) await add({ grantId: lobbyKey(user.id), key: 'lobby', kind: 'before', title: LOBBY_TITLE, sessionId: s.id, lastAt: last });
    }
    return { grants, rows, advisorOn };
  });
}

export type Conversation = Row & { readOnly: boolean };
const notFound = () => new OpsPlanError('这段对话不存在或已删除', 404, 'OPS_CONVERSATION_NOT_FOUND');

/** 老对话（session）还是参谋运行时（advisor）。 */
const isAdvisorConv = (r: Row, advisorOn: Set<string>) => !r.sessionId && advisorOn.has(r.grantId);
function readOnlyOf(r: Row, grant: Pick<OpsPlanGrant, 'status' | 'endAt'> | undefined, advisorOn: Set<string>): boolean {
  if (r.grantId.startsWith(LOBBY_PREFIX)) return false;
  return !grant || !grantLive(grant) || r.kind === 'before' || (!!r.sessionId && advisorOn.has(r.grantId));
}

/** 读：某份开通的一段对话。不带就是「日常安排」。 */
export async function conversationOf(user: Actor, grant: OpsPlanGrant, ref?: string | null): Promise<Conversation> {
  const { rows, advisorOn } = await ensure(user);
  const row = rows.find((r) => r.grantId === grant.id && !r.deletedAt && (ref && ref !== 'daily' ? r.id === ref : r.key === 'daily'));
  if (!row) throw notFound();
  return { ...row, readOnly: readOnlyOf(row, grant, advisorOn) };
}

/** 发消息：'new' 新开一段（同一 clientRequestId 只开一段），其余找到那段并确认还能写。 */
export async function writableConversation(user: Actor, grant: OpsPlanGrant, ref: string | undefined, input: { clientRequestId: string; text: string }): Promise<{ row: Conversation; created: boolean }> {
  if (grant.status !== 'active') throw new OpsPlanError('这份方案已经撤销', 409, 'OPS_PLAN_REVOKED');
  if (!grantLive(grant)) throw new OpsPlanError('方案已到期，以前的对话只能查看', 409, 'OPS_PLAN_EXPIRED');
  if (ref !== 'new') {
    const row = await conversationOf(user, grant, ref);
    if (row.readOnly) throw new OpsPlanError('这段对话只能查看，请新建对话', 409, 'OPS_CONVERSATION_READONLY');
    return { row, created: false };
  }
  await ensure(user);
  const key = `new:${input.clientRequestId}`;
  return prisma.$transaction(async (tx) => {
    await lock(tx, user.id);
    const hit = await tx.opsConversation.findUnique({ where: { grantId_key: { grantId: grant.id, key } } });
    if (hit?.deletedAt) throw notFound();
    const row = hit ?? await tx.opsConversation.create({ data: { userId: user.id, tenantId: user.tenantId, grantId: grant.id, key, kind: 'chat', title: titleOf(input.text), lastAt: now() } });
    return { row: { ...row, readOnly: false }, created: !hit };
  });
}

/** 老对话：这段对应的会话，没有就建。 */
export async function sessionOf(user: Actor, conv: Row): Promise<string> {
  if (conv.sessionId) return conv.sessionId;
  return prisma.$transaction(async (tx) => {
    await lock(tx, user.id);
    const cur = await tx.opsConversation.findUniqueOrThrow({ where: { id: conv.id } });
    if (cur.deletedAt) throw notFound();
    if (cur.sessionId) return cur.sessionId;
    const s = await tx.session.create({ data: { tenantId: user.tenantId, userId: user.id, agentKey: 'general', title: cur.title.slice(0, 40), opsGrantId: cur.grantId }, select: { id: true } });
    await tx.opsConversation.update({ where: { id: cur.id }, data: { sessionId: s.id } });
    return s.id;
  });
}

/** 老对话来了新消息：列表按它排。 */
export const touchSession = (sessionId: string) => prisma.opsConversation.updateMany({ where: { sessionId }, data: { lastAt: now() } });

/** 新开的一段第一条就没发成（审核没过、额度不够）：撤掉，不留空对话。已经有消息的不动。 */
export async function dropEmptyConversation(id: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const c = await tx.opsConversation.findUnique({ where: { id } });
    if (!c || c.kind !== 'chat') return;
    if (c.sessionId && await tx.message.count({ where: { sessionId: c.sessionId } })) return;
    if (await tx.advisorMessage.count({ where: { grantId: c.grantId, conversationId: c.id } })) return;
    await tx.opsConversation.delete({ where: { id } });
    if (c.sessionId) await tx.session.deleteMany({ where: { id: c.sessionId, activeGenerationId: null } });
  });
}

// —— 列表和搜索 ——

const clean = (text: string, max: number) => [...text.replace(/```[\s\S]*?```/g, ' ').replace(/[*#`>|]/g, '').replace(/\s+/g, ' ').trim()].slice(0, max).join('');
function around(text: string, q: string): string {
  const t = clean(text, 4000);
  const at = t.toLowerCase().indexOf(q.toLowerCase());
  const from = Math.max(0, at - 12);
  return `${from ? '…' : ''}${t.slice(from, from + 60)}`;
}
type Hit = { id: string; text: string; at: Date };

/** 每段对话里最近一条说到 q 的消息。 */
async function searchText(rows: Row[], advisorOn: Set<string>, q: string): Promise<Map<string, Hit>> {
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const bySession = new Map(rows.filter((r) => r.sessionId).map((r) => [r.sessionId!, r.id]));
  const adv = rows.filter((r) => isAdvisorConv(r, advisorOn));
  const daily = new Map(adv.filter((r) => r.key === 'daily').map((r) => [r.grantId, r.id]));
  const [a, b] = await Promise.all([
    bySession.size ? prisma.$queryRaw<Hit[]>`
      SELECT DISTINCT ON ("sessionId") "sessionId" AS id, "contentJson"->>'text' AS text, "createdAt" AS at FROM message
      WHERE "sessionId" IN (${Prisma.join([...bySession.keys()])}) AND role IN ('user', 'assistant') AND "contentJson"->>'text' ILIKE ${like}
      ORDER BY "sessionId", "createdAt" DESC` : [],
    adv.length ? prisma.$queryRaw<(Hit & { grantId: string })[]>`
      SELECT DISTINCT ON ("grantId", "conversationId") COALESCE("conversationId", '') AS id, "grantId", text, "createdAt" AS at FROM advisor_message
      WHERE "grantId" IN (${Prisma.join([...new Set(adv.map((r) => r.grantId))])}) AND text ILIKE ${like}
      ORDER BY "grantId", "conversationId", seq DESC` : [],
  ]);
  const out = new Map<string, Hit>();
  for (const h of a) out.set(bySession.get(h.id)!, h);
  for (const h of b) { const id = h.id || daily.get(h.grantId); if (id) out.set(id, h); }
  return out;
}

const isCore = (v: unknown): v is OpsCoreAdvisorKey => typeof v === 'string' && ['jun', 'bian', 'ip', 'grow', 'copy'].includes(v);

/** 列表里的一行。pendingOf 由调用方给（待确认的算法在 opsChat / advisorBoard，别在这里另写一套）。 */
async function viewOf(r: Row, ctx: { grant?: GrantRow; current: GrantRow | null; advisorOn: Set<string>; pinnedGroup: boolean; pending: number; hit?: OpsConversation['match'] }): Promise<OpsConversation | null> {
  const t = now();
  const lobby = r.grantId.startsWith(LOBBY_PREFIX);
  const advisor = isAdvisorConv(r, ctx.advisorOn);
  let last: OpsConversation['last'] = null;
  let replying = false, unread = 0, openTasks = 0;
  if (r.sessionId) {
    const s = await prisma.session.findUnique({ where: { id: r.sessionId }, select: { lastReadAt: true, activeGeneration: { select: { status: true } }, messages: { where: { role: { in: ['user', 'assistant'] } }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1, select: { role: true, contentJson: true, createdAt: true } } } });
    const m = s?.messages[0];
    const c = (m?.contentJson ?? {}) as unknown as ChatReply;
    if (m) last = { text: clean(c.text ?? '', 60), at: m.createdAt.toISOString(), advisor: m.role === 'user' ? null : isCore(c.ops?.advisor) ? c.ops!.advisor as OpsCoreAdvisorKey : 'jun' };
    replying = !!s?.activeGeneration && !FINAL_JOB.includes(s.activeGeneration.status);
    // 升级前的会话没记过读到哪，按读过算
    unread = m?.role === 'assistant' && s?.lastReadAt && m.createdAt > s.lastReadAt ? 1 : 0;
  } else if (advisor) {
    const at = { grantId: r.grantId, conversationId: r.key === 'daily' ? null : r.id };
    const m = await prisma.advisorMessage.findFirst({ where: at, orderBy: { seq: 'desc' } });
    if (m) last = { text: clean(m.text, 60), at: m.createdAt.toISOString(), advisor: isCore(m.from) ? m.from as AdvisorCoreKey : null };
    const readSeq = r.key === 'daily' ? (await prisma.advisorReader.findUnique({ where: { grantId: r.grantId } }))?.readSeq ?? 0 : r.readSeq;
    unread = await prisma.advisorMessage.count({ where: { ...at, seq: { gt: readSeq }, from: { not: 'boss' } } });
    openTasks = await prisma.advisorTask.count({ where: { ...at, status: { in: ['queued', 'running', 'waiting'] } } });
    replying = m?.from === 'boss' && t.getTime() - m.createdAt.getTime() < WAIT_REPLY_MS
      || !!(await prisma.advisorPresence.findFirst({ where: { workflowId: chatWorkflowId(r.grantId, at.conversationId), expiresAt: { gt: t } }, select: { id: true } }));
  }
  const current = !lobby && r.grantId === ctx.current?.id;
  // 空的只有「日常安排」要显示：刚开通时还没有消息
  if (!last && !(current && r.key === 'daily')) return null;
  const at = last?.at ?? r.lastAt.toISOString();
  const day = dateKey(new Date(at)), today = dateKey(t);
  const pinned = !!r.pinnedAt || current && r.key === 'daily';
  const g = ctx.grant;
  return {
    id: r.id, grantId: lobby ? null : r.grantId, kind: r.kind as OpsConversation['kind'], source: r.sessionId ? (lobby ? 'lobby' : 'chat') : advisor ? 'advisor' : 'chat',
    title: r.title, last, at, pinned, readOnly: readOnlyOf(r, g, ctx.advisorOn), replying, unread, pending: ctx.pending, openTasks,
    group: !lobby && !current ? 'past' : pinned ? (ctx.pinnedGroup ? 'pinned' : 'today') : r.kind === 'before' && !lobby ? 'before' : day === today ? 'today' : day > addDays(today, -7) ? 'week' : 'earlier',
    plan: !lobby && !current && g ? { name: g.planName, startDate: dateKey(g.startAt ?? g.createdAt), endDate: g.endAt ? dateKey(new Date(g.endAt.getTime() - 1)) : dateKey(g.startAt ?? g.createdAt) } : null,
    ...(ctx.hit ? { match: ctx.hit } : {}),
  };
}

export async function listConversations(user: Actor, q: { q?: string; cursor?: string; limit?: string }, pendingOf: (user: Actor, grantIds: string[]) => Promise<Map<string, number>>): Promise<OpsConversationsView> {
  const { rows, grants, advisorOn } = await ensure(user);
  const current = grants.find(grantLive) ?? null;
  const rank = (r: Row) => r.grantId === current?.id && r.key === 'daily' ? 3 : r.pinnedAt ? 2 : r.grantId === current?.id || r.grantId.startsWith(LOBBY_PREFIX) ? 1 : 0;
  // 当前方案的在前：日常安排、置顶、其余按时间；开通前那段在它们后面；以前方案的在最后。
  const section = (r: Row) => rank(r) * 10 + (r.kind === 'before' && !r.grantId.startsWith(LOBBY_PREFIX) ? 0 : 1);
  let all = rows.filter((r) => !r.deletedAt).sort((a, b) => section(b) - section(a) || b.lastAt.getTime() - a.lastAt.getTime() || (a.id < b.id ? 1 : -1));
  const words = (q.q ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const hits = new Map<string, OpsConversation['match']>();
  if (words) {
    const inText = await searchText(all, advisorOn, words);
    const title = all.filter((r) => r.title.toLowerCase().includes(words.toLowerCase()));
    for (const r of title) hits.set(r.id, { in: 'title', text: r.title, at: r.lastAt.toISOString() });
    const text = all.filter((r) => !hits.has(r.id) && inText.has(r.id)).sort((a, b) => inText.get(b.id)!.at.getTime() - inText.get(a.id)!.at.getTime());
    for (const r of text) { const h = inText.get(r.id)!; hits.set(r.id, { in: 'text', text: around(h.text, words), at: h.at.toISOString() }); }
    all = [...title, ...text];
  }
  const limit = Math.min(100, Math.max(1, Number(q.limit) || 30));
  const from = q.cursor ? all.findIndex((r) => r.id === q.cursor) + 1 : 0;
  const page = all.slice(from, from + limit);
  const pending = page.length ? await pendingOf(user, [...new Set(page.map((r) => r.grantId))].filter((id) => !id.startsWith(LOBBY_PREFIX))) : new Map<string, number>();
  const pinnedGroup = all.some((r) => r.pinnedAt);
  const items = await Promise.all(page.map((r) => viewOf(r, { grant: grants.find((g) => g.id === r.grantId), current, advisorOn, pinnedGroup, pending: pending.get(r.id) ?? 0, hit: hits.get(r.id) })));
  return { items: items.filter((x): x is OpsConversation => !!x), total: all.length, next: from + limit < all.length ? page.at(-1)!.id : null };
}

// —— 改名、置顶、删除 ——

async function mine(user: Actor, id: string): Promise<Row> {
  const { rows } = await ensure(user);
  const row = rows.find((r) => r.id === id && !r.deletedAt);
  if (!row) throw notFound();
  return row;
}

export async function patchConversation(user: Actor, id: string, body: unknown): Promise<{ id: string; title: string; pinned: boolean }> {
  const b = (body ?? {}) as { title?: unknown; pinned?: unknown };
  const row = await mine(user, id);
  if (row.key === 'daily') throw new OpsPlanError(`「${DAILY_TITLE}」是固定的，不能修改`, 409, 'OPS_CONVERSATION_FIXED');
  const data: Prisma.OpsConversationUpdateInput = {};
  if (b.title !== undefined) {
    const title = typeof b.title === 'string' ? b.title.replace(/\s+/g, ' ').trim() : '';
    if (!title || [...title].length > TITLE_MAX) throw new OpsPlanError(`标题要 1 到 ${TITLE_MAX} 个字`, 400, 'BAD_REQUEST');
    data.title = title;
  }
  if (b.pinned !== undefined) {
    if (typeof b.pinned !== 'boolean') throw new OpsPlanError('参数不合法', 400, 'BAD_REQUEST');
    data.pinnedAt = b.pinned ? now() : null;
  }
  const r = await prisma.opsConversation.update({ where: { id: row.id }, data });
  return { id: r.id, title: r.title, pinned: !!r.pinnedAt };
}

/** 内容真删，不能恢复；智囊团做过的事和批复记录保留在任务里。消息流的序号不能重用，所以留下空行。 */
export async function deleteConversation(user: Actor, id: string): Promise<void> {
  const row = await mine(user, id);
  if (row.key === 'daily') throw new OpsPlanError(`「${DAILY_TITLE}」是固定的，不能删除`, 409, 'OPS_CONVERSATION_FIXED');
  const busy = (openTasks: number) => new OpsPlanError(openTasks ? `还有 ${openTasks} 件任务没有完成，完成或停止后可以删除` : '正在回复，回复完可以删除', 409, 'OPS_CONVERSATION_BUSY', { openTasks });
  const t = now();
  await prisma.$transaction(async (tx) => {
    await lock(tx, user.id);
    if (row.sessionId) {
      // 和建单抢的是同一行：正在生成时不能删，否则模型接着花钱、结果没处放（同 DELETE /sessions/:id）。
      await tx.$queryRaw`SELECT id FROM session WHERE id = ${row.sessionId} FOR UPDATE`;
      const s = await tx.session.findUnique({ where: { id: row.sessionId }, select: { activeGeneration: { select: { status: true } } } });
      if (s?.activeGeneration && !FINAL_JOB.includes(s.activeGeneration.status)) throw busy(0);
      await tx.message.deleteMany({ where: { sessionId: row.sessionId } });
      await tx.session.deleteMany({ where: { id: row.sessionId } });
    } else {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`advisormsg:${row.grantId}`}))`;
      const at = { grantId: row.grantId, conversationId: row.id };
      const open = await tx.advisorTask.count({ where: { ...at, status: { in: ['queued', 'running', 'waiting'] } } });
      if (open) throw busy(open);
      const last = await tx.advisorMessage.findFirst({ where: at, orderBy: { seq: 'desc' }, select: { from: true, createdAt: true } });
      const waiting = last?.from === 'boss' && t.getTime() - last.createdAt.getTime() < WAIT_REPLY_MS;
      if (waiting || await tx.advisorPresence.count({ where: { workflowId: chatWorkflowId(row.grantId, row.id), expiresAt: { gt: t } } })) throw busy(0);
      const seqs = (await tx.advisorMessage.findMany({ where: at, select: { seq: true } })).map((m) => m.seq);
      await tx.advisorFeedback.deleteMany({ where: { grantId: row.grantId, seq: { in: seqs } } });
      await tx.advisorMessage.updateMany({ where: at, data: { text: '', metaJson: Prisma.DbNull } });
    }
    await tx.opsConversation.update({ where: { id: row.id }, data: { deletedAt: t, title: '', sessionId: null, pinnedAt: null } });
  });
}
