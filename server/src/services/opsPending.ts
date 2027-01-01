// 智囊团这边等老板确认的：奏折（参谋运行时）和「先问你」的建议（老对话）。今天页、对话列表、「计划」的数字都用这一份。
import type { OpsPlanGrant } from '@prisma/client';
import type { ChatReply, OpsPendingView } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now } from './clock.js';
import { memorialView } from './advisorBoard.js';
import { expiredActions } from './opsActionExpiry.js';
import { MESSAGE_SELECT, toChatMessage } from './opsChat.js';
import { grantLive } from './opsConversation.js';
import { userGrant } from './opsPlanGrant.js';

type Actor = { id: string; tenantId: string };

async function pendingIn(row: OpsPlanGrant): Promise<OpsPendingView> {
  if (!grantLive(row)) return { count: 0, memorials: [], actions: [] };
  const [memorials, messages] = await Promise.all([
    prisma.advisorMemorial.findMany({ where: { grantId: row.id, status: 'pending', expiresAt: { gt: now() } }, orderBy: { createdAt: 'desc' } }),
    prisma.message.findMany({
      where: { role: 'assistant', session: { opsGrantId: row.id }, contentJson: { path: ['ops', 'action', 'state'], equals: 'pending' } },
      orderBy: { createdAt: 'desc' }, take: 200, select: MESSAGE_SELECT,
    }),
  ]);
  const list = messages.map((m) => ({ m, at: m.createdAt, action: (m.contentJson as unknown as ChatReply).ops?.action })).filter((x) => x.action?.mode === 'confirm');
  const gone = await expiredActions(row, list);
  const open = list.filter((x) => !gone.has(x.action!));
  const [tasks, convs] = await Promise.all([
    memorials.length ? prisma.advisorTask.findMany({ where: { id: { in: memorials.map((m) => m.taskId) } }, select: { id: true, conversationId: true } }) : [],
    prisma.opsConversation.findMany({ where: { grantId: row.id, deletedAt: null }, select: { id: true, key: true, sessionId: true } }),
  ]);
  const daily = convs.find((c) => c.key === 'daily')?.id ?? null;
  return {
    count: memorials.length + open.length,
    memorials: memorials.map((m) => ({ ...memorialView(m), conversationId: tasks.find((t) => t.id === m.taskId)?.conversationId ?? daily })),
    actions: open.flatMap((x) => {
      const c = convs.find((v) => v.sessionId === x.m.sessionId);
      return c ? [{ conversationId: c.id, message: toChatMessage(x.m, new Map()) }] : [];
    }),
  };
}

export async function opsPendingView(user: Actor, grantId: string): Promise<OpsPendingView> {
  return pendingIn(await userGrant(user, grantId));
}

/** 每段对话等确认的几件。 */
export async function pendingByConversation(user: Actor, grantIds: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const rows = grantIds.length ? await prisma.opsPlanGrant.findMany({ where: { id: { in: grantIds }, userId: user.id, tenantId: user.tenantId } }) : [];
  for (const v of await Promise.all(rows.map(pendingIn))) {
    for (const id of [...v.memorials.map((m) => m.conversationId), ...v.actions.map((a) => a.conversationId)]) if (id) out.set(id, (out.get(id) ?? 0) + 1);
  }
  return out;
}
