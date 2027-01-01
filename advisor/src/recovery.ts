// Temporal 连不上时老板的消息不丢：接口先把消息落库，再发信号；信号发不出去回 503 ADVISOR_RUNTIME_UNAVAILABLE（带 saved / seq，
// 告诉页面「消息已收到」）。这里负责恢复之后接着处理，不靠老板再点一次：
// worker 启动时扫一遍、之后每 ADVISOR_RESEND_SECONDS 秒（默认 60）扫一遍——名单里、生效中的开通，最近 24 小时、发出超过 1 分钟
// 还没有回复（reply:<seq>）的老板消息，给对话流程补发一次信号（signalWithStart，流程没在跑就起一条）。
// 补发重了没关系：对话流程处理前先看 reply:<seq>（activities.chatTurn），已回过的跳过，所以一条只回一次。
// 同一条每 10 分钟最多补一次，免得流程正在处理一条很长的消息时反复往收件箱里塞。超过 24 小时的不再补（太晚的回复反而让人糊涂）。
import type { Client } from '@temporalio/client';
import { ADVISOR_SIGNALS, ADVISOR_WORKFLOWS, advisorGrantList, chatWorkflowId, prisma, type AdvisorInboxItem } from './bridge.js';

export interface ResendOptions { minAgeMs?: number; maxAgeMs?: number; throttleMs?: number }

const lastSent = new Map<string, number>();

/** 扫一遍、补发信号。返回这次补发了哪几条（grantId:seq）。 */
export async function resendUnanswered(client: Client, taskQueue: string, o: ResendOptions = {}): Promise<string[]> {
  const minAge = o.minAgeMs ?? 60_000;
  const maxAge = o.maxAgeMs ?? 24 * 3600_000;
  const throttle = o.throttleMs ?? 10 * 60_000;
  const listed = await advisorGrantList();
  if (!listed.length) return [];
  const grants = (await prisma.opsPlanGrant.findMany({ where: { id: { in: listed }, status: 'active' }, select: { id: true } })).map((g) => g.id);
  if (!grants.length) return [];
  const t = Date.now();
  const boss = await prisma.advisorMessage.findMany({
    where: { grantId: { in: grants }, from: 'boss', kind: 'text', createdAt: { gte: new Date(t - maxAge), lte: new Date(t - minAge) } },
    select: { grantId: true, seq: true, conversationId: true }, orderBy: [{ grantId: 'asc' }, { seq: 'asc' }], take: 500,
  });
  if (!boss.length) return [];
  const replied = new Set((await prisma.advisorMessage.findMany({
    where: { grantId: { in: [...new Set(boss.map((b) => b.grantId))] }, dedupeKey: { in: [...new Set(boss.map((b) => `reply:${b.seq}`))] } },
    select: { grantId: true, dedupeKey: true },
  })).map((r) => `${r.grantId}:${r.dedupeKey}`));
  const sent: string[] = [];
  for (const b of boss) {
    const key = `${b.grantId}:${b.seq}`;
    if (replied.has(`${b.grantId}:reply:${b.seq}`) || t - (lastSent.get(key) ?? 0) < throttle) continue;
    const item: AdvisorInboxItem = { kind: 'boss', seq: b.seq };
    await client.workflow.signalWithStart(ADVISOR_WORKFLOWS.chat, {
      workflowId: chatWorkflowId(b.grantId, b.conversationId), taskQueue, args: [{ grantId: b.grantId }], signal: ADVISOR_SIGNALS.inbox, signalArgs: [item],
    });
    lastSent.set(key, t);
    sent.push(key);
  }
  for (const [k, at] of lastSent) if (t - at > maxAge) lastSent.delete(k);
  return sent;
}
