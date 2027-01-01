// 运营方案开通前的诸葛对话（网页左栏，画板 1.1–2.3）。契约 docs/OPS_PLAN_SEGMENT5_CONTRACT.md §11。
// 固定的话术和按钮（开场、六个经营形态、诊断中、诊断后的三个去向、方案市场和开通页的说明）由前端照画板写；
// 这里只管老板自由提问：只有诸葛、带企业资料和诊断做上下文、流式、每天限条数、不要求军师套餐、不扣 token 额度。
// 开通时这段对话归到那份开通下，单独一段、只能查看（opsPlanGrant.attachLobby）；方案到期后再来问，另开新的一段。
import type { Session } from '@prisma/client';
import { z } from 'zod';
import type { OpsLobbyView } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { featureFlagPayload } from './featureFlag.js';
import { OpsPlanError, lobbyKey } from './opsPlanGrant.js';
import { MESSAGE_SELECT, toChatMessage, turnOf } from './opsChat.js';
import type { OpsLobbyPlan, OpsTurn } from './generationRequest.js';

type Actor = { id: string; tenantId: string };

export const OPS_LOBBY_PAGES = ['welcome', 'onboard', 'diagnose', 'market', 'market_skip', 'plan', 'checkout'] as const;
/** 未开通用户每天能问几条（运营开关 ops-plan 的 payload.lobbyDailyMessages）。 */
export const OPS_LOBBY_DAILY_DEFAULT = 20;

const planSchema = z.object({
  id: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(60),
  kind: z.enum(['official', 'creator']).nullish(),
  cycleDays: z.number().int().min(1).max(1000).nullish(),
  priceYuan: z.number().finite().min(0).max(1_000_000).nullish(),
  contentCount: z.number().int().min(0).max(5000).nullish(),
  intro: z.string().trim().max(300).nullish(),
  stages: z.array(z.object({ name: z.string().trim().min(1).max(20), days: z.number().int().min(1).max(1000) })).max(6).nullish(),
});

export const lobbySendSchema = z.object({
  text: z.string().trim().min(1, '发送内容不能为空').max(2000),
  clientRequestId: z.string().trim().min(1).max(128),
  page: z.enum(OPS_LOBBY_PAGES).nullish(),
  plans: z.array(z.unknown()).max(20).optional(),
  /** 带的图片和资料：先经 /chat/image-upload、/knowledge/upload 传上来拿 id。只收这两种，张数和合计大小由 enqueueDurableGeneration 查。 */
  refs: z.array(z.object({ kind: z.enum(['image', 'knowledge']), id: z.string().trim().min(1).max(64), label: z.string().trim().max(200).default('') })).max(9).optional(),
});

/** 页面上的方案摘要：只当对话上下文（老板自己页面上看到的），不合法的丢掉、不报错；最多 6 份。 */
export function lobbyPlans(raw: unknown[] | undefined): OpsLobbyPlan[] {
  const out: OpsLobbyPlan[] = [];
  for (const r of raw ?? []) {
    const p = planSchema.safeParse(r);
    if (!p.success || out.some((o) => o.id === p.data.id)) continue;
    const d = p.data;
    out.push({
      id: d.id, name: d.name, kind: d.kind ?? null, cycleDays: d.cycleDays ?? null, priceYuan: d.priceYuan ?? null,
      contentCount: d.contentCount ?? null, intro: d.intro ?? null, stages: d.stages ?? [],
    });
    if (out.length >= 6) break;
  }
  return out;
}

export async function lobbyDailyLimit(): Promise<number> {
  const p = await featureFlagPayload('ops-plan') as { lobbyDailyMessages?: unknown } | null;
  const n = Number(p?.lobbyDailyMessages);
  return Number.isInteger(n) && n > 0 ? n : OPS_LOBBY_DAILY_DEFAULT;
}

/** 生效中、在期内的那份开通（有就该用参谋团对话）。 */
export async function activeGrantId(userId: string): Promise<string | null> {
  const t = now();
  const g = await prisma.opsPlanGrant.findFirst({
    where: { userId, status: 'active', OR: [{ endAt: null }, { endAt: { gt: t } }] }, orderBy: { appliedAt: 'desc' }, select: { id: true },
  });
  return g?.id ?? null;
}

async function findLobby(user: Actor): Promise<Session | null> {
  return prisma.session.findFirst({ where: { userId: user.id, tenantId: user.tenantId, opsGrantId: lobbyKey(user.id) } });
}

export async function lobbySession(user: Actor): Promise<Session> {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opslobby:${user.id}`}))`;
    const found = await tx.session.findFirst({ where: { userId: user.id, tenantId: user.tenantId, opsGrantId: lobbyKey(user.id) } });
    if (found) return found;
    return tx.session.create({ data: { tenantId: user.tenantId, userId: user.id, agentKey: 'general', title: '诸葛', opsGrantId: lobbyKey(user.id) } });
  });
}

/** 今天（北京时间）已经问了几条：数会话里今天的提问。同一 clientRequestId 重发接回原来那轮，不多算。 */
async function usedToday(sessionId: string | null): Promise<number> {
  if (!sessionId) return 0;
  const since = new Date(`${dateKey(now())}T00:00:00+08:00`);
  return prisma.message.count({ where: { sessionId, role: 'user', createdAt: { gte: since } } });
}

/** 发之前：已开通 409（改用参谋团对话）、今天用完 429；返回这一轮（只有诸葛）。 */
export async function prepareLobbyTurn(user: Actor, session: Session, body: z.infer<typeof lobbySendSchema>): Promise<OpsTurn> {
  if (await activeGrantId(user.id)) throw new OpsPlanError('方案已经开通，请在参谋团对话里问', 409, 'OPS_PLAN_ALREADY_ACTIVE');
  const limit = await lobbyDailyLimit();
  if (await usedToday(session.id) >= limit) throw new OpsPlanError(`今天的 ${limit} 条已经用完，明天 0 点恢复`, 429, 'OPS_LOBBY_DAILY_LIMIT');
  return {
    grantId: lobbyKey(user.id), to: null, advisor: 'jun', handoff: null, billJunshi: false,
    lobby: { page: body.page ?? null, plans: lobbyPlans(body.plans) },
  };
}

export async function lobbyView(user: Actor, q: { before?: string; limit?: string }): Promise<OpsLobbyView> {
  const grantId = await activeGrantId(user.id);
  const session = await findLobby(user);
  const limit = Math.min(100, Math.max(1, Number(q.limit) || 30));
  const left = Math.max(0, (await lobbyDailyLimit()) - await usedToday(session?.id ?? null));
  if (!session) return { sessionId: null, grantId, generating: null, messages: [], hasMore: false, dailyLeft: left };
  const rows = await prisma.message.findMany({
    where: { sessionId: session.id, role: { in: ['user', 'assistant'] } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1000, select: MESSAGE_SELECT,
  });
  let all = rows.map((r) => toChatMessage(r, new Map<string, OpsTurn>()));
  if (q.before) {
    const i = all.findIndex((m) => m.id === q.before);
    all = i >= 0 ? all.slice(i + 1) : all;
  }
  let generating: OpsLobbyView['generating'] = null;
  if (session.activeGenerationId) {
    const job = await prisma.generationJob.findUnique({ where: { id: session.activeGenerationId }, select: { id: true, status: true, requestJson: true } });
    if (job && turnOf(job.requestJson) && !['completed', 'truncated', 'failed', 'cancelled'].includes(job.status)) generating = { generationId: job.id };
  }
  return { sessionId: session.id, grantId, generating, messages: all.slice(0, limit).reverse(), hasMore: all.length > limit, dailyLeft: left };
}
