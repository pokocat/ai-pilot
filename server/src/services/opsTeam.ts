// 运营方案第五段：参谋团页（画板 6.2）——权限、通知频率、今天的协作、接下来 7 天、专项与数据参谋。
// 契约 docs/OPS_PLAN_SEGMENT5_CONTRACT.md §3、§6。
import { Prisma, type OpsPlanGrant } from '@prisma/client';
import { z } from 'zod';
import type { ChatReply, OpsAdvisorKey, OpsSpecialistCard, OpsTeamView } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { now, dateKey } from './clock.js';
import { featureFlagPayload } from './featureFlag.js';
import {
  OPS_ADVISORS, OPS_CADENCES, OPS_CORE_ADVISORS, OPS_PLUS_ADVISORS, isCoreAdvisor, type OpsCadence,
} from '../data/opsAdvisors.js';
import { OPS_BACKFILL_AT, OPS_MAKE_AT } from '../data/opsPlan.js';
import { expiredActions } from './opsActionExpiry.js';
import { OpsPlanError, grantTasks, lockOpsGrant, opsSettingsSchema, userGrant } from './opsPlanGrant.js';
import { addDays, mondayOf, weekOf } from './opsSchedule.js';
import { enqueuePauses, flushPausesNow } from './opsOutbox.js';

type Actor = { id: string; tenantId: string };
type Mode = 'auto' | 'confirm';
export type AdvisorSettings = Map<string, { cadence: OpsCadence; grants: Record<string, Mode> }>;

/** 开通时的四个权限：auto → 直接做，confirm / off → 先问你（off 也按最保守的先问你）。 */
function openingPerms(row: OpsPlanGrant): Record<string, string> {
  const s = row.settingsJson as { permissions?: Record<string, string> } | null;
  return s?.permissions ?? {};
}

export async function advisorSettings(row: OpsPlanGrant): Promise<AdvisorSettings> {
  const saved = new Map((await prisma.opsAdvisorSetting.findMany({ where: { grantId: row.id } })).map((r) => [r.advisorKey, r]));
  const opening = openingPerms(row);
  const out: AdvisorSettings = new Map();
  for (const k of OPS_CORE_ADVISORS) {
    const def = OPS_ADVISORS[k];
    const s = saved.get(k);
    const over = (s?.grantsJson as Record<string, Mode> | null) ?? {};
    const grants: Record<string, Mode> = {};
    for (const g of def.grants!) {
      const o = g.openingKey ? opening[g.openingKey] : undefined;
      grants[g.key] = over[g.key] ?? (o === 'auto' ? 'auto' : o === 'confirm' || o === 'off' ? 'confirm' : g.def);
    }
    out.set(k, { cadence: (OPS_CADENCES as readonly string[]).includes(s?.cadence ?? '') ? s!.cadence as OpsCadence : 'daily', grants });
  }
  return out;
}

export const permOf = (s: AdvisorSettings, advisor: string, key: string): Mode => s.get(advisor)?.grants[key] ?? 'confirm';

// —— 声量AI 改设置通知（SETTINGS） ——

const canon = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : x));

/**
 * 收下声量AI 的整份设置（第五段契约 §3.1）。只收版本号比已存的大的；同一版重发且内容一样算 applied（幂等），其余旧版 stale；撤销了 revoked。
 * 四个权限在军师参谋团页也能改：哪边最后改的算哪边——这次声量AI 改动了的权限，清掉军师页上对应的改动，没动的保留。
 * 不追溯：已经提出、等确认的动作不改；之后的动作（含下一次周复盘）按新的走。
 */
export async function applyOpsSettings(input: z.infer<typeof opsSettingsSchema>): Promise<{ status: 'applied' | 'stale' | 'revoked'; settingsRevision: number }> {
  return prisma.$transaction(async (tx) => {
    await lockOpsGrant(tx, input.source, input.orderNo);
    const row = await tx.opsPlanGrant.findUnique({ where: { source_orderNo: { source: input.source, orderNo: input.orderNo } } });
    if (!row) throw new OpsPlanError('没有这笔开通', 404, 'OPS_PLAN_NOT_FOUND');
    if (row.status === 'revoked') return { status: 'revoked' as const, settingsRevision: row.settingsRevision };
    if ((input.openingId && row.openingId && input.openingId !== row.openingId) || (input.identityUid && input.identityUid !== row.identityUid)) {
      throw new OpsPlanError('开通编号或用户和这笔开通对不上', 409, 'OPS_PLAN_ORDER_CONFLICT');
    }
    const next = {
      reminderTime: input.settings.reminderTime ?? null, permissions: input.settings.permissions,
      // 只在带了才存：老的设置通知原样重放仍判「已应用」。
      ...(input.settings.channels?.length ? { channels: input.settings.channels } : {}),
    };
    if (input.settingsRevision <= row.settingsRevision) {
      const same = input.settingsRevision === row.settingsRevision && canon(next) === canon(row.settingsJson);
      return { status: same ? 'applied' as const : 'stale' as const, settingsRevision: row.settingsRevision };
    }
    const prev = ((row.settingsJson as { permissions?: Record<string, string> } | null)?.permissions) ?? {};
    const changed = new Set(Object.keys({ ...prev, ...next.permissions }).filter((k) => prev[k] !== next.permissions[k]));
    for (const k of OPS_CORE_ADVISORS) {
      const keys = (OPS_ADVISORS[k].grants ?? []).filter((g) => g.openingKey && changed.has(g.openingKey)).map((g) => g.key);
      if (!keys.length) continue;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsadvisor:${row.id}:${k}`}))`;
      const cur = await tx.opsAdvisorSetting.findUnique({ where: { grantId_advisorKey: { grantId: row.id, advisorKey: k } } });
      const over = { ...((cur?.grantsJson as Record<string, Mode> | null) ?? {}) };
      if (!cur || !keys.some((g) => g in over)) continue;
      for (const g of keys) delete over[g];
      await tx.opsAdvisorSetting.update({ where: { id: cur.id }, data: { grantsJson: over as Prisma.InputJsonValue } });
    }
    await tx.opsPlanGrant.update({
      where: { id: row.id },
      data: { settingsJson: next as Prisma.InputJsonValue, settingsRevision: input.settingsRevision, settingsAt: now() },
    });
    return { status: 'applied' as const, settingsRevision: input.settingsRevision };
  });
}

// —— 专项参谋（按次，扣费在声量AI；默认关） ——

interface SpecialistConfig { enabled?: boolean; advisors?: Record<string, { points?: number }> }

/** 冻结 / 结算 / 释放接口和声量AI 对齐前，一律暂未开放（第 6 节）。 */
export const SPECIALIST_BILLING_READY = false;

export async function specialistCards(): Promise<OpsSpecialistCard[]> {
  const cfg = ((await featureFlagPayload('ops-plan')) as { specialists?: SpecialistConfig } | null)?.specialists ?? {};
  return OPS_PLUS_ADVISORS.map((k) => {
    const d = OPS_ADVISORS[k];
    const points = Number(cfg.advisors?.[k]?.points);
    const open = SPECIALIST_BILLING_READY && cfg.enabled === true && Number.isInteger(points) && points > 0;
    return { key: k as OpsAdvisorKey, name: d.name, title: d.title, skills: d.skills, duty: d.duty, out: d.out!, open, points: open ? points : null };
  });
}

export async function requestSpecialist(user: Actor, grantId: string, key: string): Promise<never> {
  await userGrant(user, grantId);
  const card = (await specialistCards()).find((c) => c.key === key);
  if (!card) throw new OpsPlanError('没有这位参谋', 404, 'OPS_ADVISOR_NOT_FOUND');
  throw new OpsPlanError(`${card.name}暂未开放`, 409, 'OPS_SPECIALIST_CLOSED');
}

// —— 参谋团页 ——

const firstLine = (t: string, n = 40) => {
  const s = t.replace(/\s+/g, ' ').trim();
  const cut = s.search(/[。！？\n]/);
  const one = cut > 0 ? s.slice(0, cut + 1) : s;
  return one.length > n ? `${one.slice(0, n)}…` : one;
};

const DATA_ADVISORS = ['shu', 're', 'ping', 'intel'];

export async function opsTeamView(user: Actor, grantId: string): Promise<OpsTeamView> {
  const row = await userGrant(user, grantId);
  const settings = await advisorSettings(row);
  const today = dateKey(now());
  const startDate = dateKey(row.startAt!);
  const endDate = row.endAt ? dateKey(row.endAt) : startDate;
  const { stages, tasks } = await grantTasks(row);
  const stage = stages.find((s) => s.startDate <= today && today <= s.endDate) ?? null;
  const day = today < startDate ? 0 : Math.round((Date.parse(today) - Date.parse(startDate)) / 86_400_000) + 1;
  const totalDays = Math.max(1, Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000) + 1);
  const monday = mondayOf(today);
  const sunday = addDays(monday, 6);

  // 各段对话一起算
  const inGrant = { opsGrantId: row.id, userId: user.id, tenantId: user.tenantId };
  const active = await prisma.session.findFirst({ where: { ...inGrant, activeGenerationId: { not: null } }, orderBy: { updatedAt: 'desc' }, select: { activeGenerationId: true } });
  const since = new Date(`${monday}T00:00:00+08:00`);
  const msgs = await prisma.message.findMany({
    where: { session: inGrant, role: 'assistant' }, orderBy: { createdAt: 'desc' }, take: 300,
    select: { contentJson: true, createdAt: true },
  });
  const replies = msgs.map((m) => ({ at: m.createdAt, c: m.contentJson as unknown as ChatReply })).filter((m) => m.c?.ops);
  const gone = await expiredActions(row, replies.map((r) => ({ at: r.at, action: r.c.ops!.action })));
  for (const a of gone) a.state = 'expired';

  // 每位：本周做完的事 = 回答里做成的动作；易谋另算本周出好的选题，诸葛另算本周生成的复盘。
  const log = new Map<string, { at: string; text: string }[]>(OPS_CORE_ADVISORS.map((k) => [k, []]));
  const pending = new Map<string, number>();
  for (const r of replies) {
    const a = r.c.ops!.action;
    const k = r.c.ops!.advisor;
    if (a?.mode === 'confirm' && a.state === 'pending') pending.set(k, (pending.get(k) ?? 0) + 1);
    if (a?.state === 'done' && r.at >= since && a.result) log.get(k)?.push({ at: r.at.toISOString(), text: a.result });
  }
  for (const t of tasks) {
    if (t.date >= monday && t.date <= sunday && t.title) log.get('bian')!.push({ at: `${t.date}T00:00:00+08:00`, text: `写好《${t.title}》` });
  }
  const reviews = await prisma.opsPlanWeekReview.findMany({ where: { grantId: row.id, generatedAt: { gte: since } }, select: { week: true, generatedAt: true } });
  for (const r of reviews) log.get('jun')!.push({ at: r.generatedAt!.toISOString(), text: `生成第 ${r.week} 周复盘` });

  const progress = await progressOf(active?.activeGenerationId ?? null, replies, tasks, today, Math.max(1, weekOf(startDate, today)), log);

  const advisors = OPS_CORE_ADVISORS.map((k) => {
    const d = OPS_ADVISORS[k];
    const s = settings.get(k)!;
    const mine = log.get(k)!.sort((a, b) => b.at.localeCompare(a.at));
    const p = pending.get(k) ?? 0;
    const latest = replies.find((r) => r.c.ops!.advisor === k);
    return {
      key: k as OpsAdvisorKey, name: d.name, role: d.role,
      state: (p ? '待你处理' : mine.length ? '已完成' : '空闲') as '待你处理' | '已完成' | '空闲',
      doing: latest ? firstLine(latest.c.text ?? '') : null,
      progress: progress.get(k) ?? null,
      pending: p,
      watch: d.watch ?? [],
      log: mine.slice(0, 5),
      grants: d.grants!.map((g) => ({ key: g.key, label: g.label, mode: s.grants[g.key] })),
      cadence: s.cadence,
    };
  });
  const pendingTotal = [...pending.values()].reduce((a, b) => a + b, 0);

  const todayStart = new Date(`${today}T00:00:00+08:00`);
  const todayIso = todayStart.toISOString();
  const chain: OpsTeamView['chain'] = [];
  for (const r of replies) {
    const o = r.c.ops!;
    // 参谋这一步写他说的话；动作做成了才写结果（没做成的原因不算参谋说的）。
    if (r.at >= todayStart) chain.push({ advisor: o.advisor, at: r.at.toISOString(), text: firstLine((o.action?.state === 'done' ? o.action.result : null) ?? r.c.text ?? '') });
    // 你今天处理过的事（确认并做成了、或暂不处理），按你点的时间排进链里：「你 · 10:20 同意易谋的建议」。
    const a = o.action;
    if (a?.mode === 'confirm' && a.decidedAt && a.decidedAt >= todayIso && (a.state === 'done' || a.state === 'rejected')) {
      const who = OPS_ADVISORS[o.advisor]?.name ?? '参谋';
      chain.push({ advisor: null, at: a.decidedAt, text: a.state === 'done' ? `同意${who}的建议` : `暂不处理${who}的建议`, done: true });
    }
  }
  chain.sort((x, y) => x.at.localeCompare(y.at));
  if (pendingTotal) chain.push({ advisor: null, at: now().toISOString(), text: `待你处理：${pendingTotal} 项` });

  return {
    lead: { stageName: stage?.name ?? '', day, totalDays },
    weekDone: [...log.values()].reduce((a, b) => a + b.length, 0),
    pending: pendingTotal,
    advisors,
    chain,
    upcoming: await upcomingOf(row, tasks, today),
    specialists: await specialistCards(),
    dataAdvisors: DATA_ADVISORS.map((k) => { const d = OPS_ADVISORS[k]; return { key: k, name: d.name, role: d.role, duty: d.duty, needs: d.needs! }; }),
  };
}

type Task = Awaited<ReturnType<typeof grantTasks>>['tasks'][number];
type Progress = NonNullable<OpsTeamView['advisors'][number]['progress']>;

/**
 * 参谋团进展（画板 3.1 / 3.2 右栏）：每位一句状态，只从真实状态推，推不出就是 null。
 * 先后：正在回你 → 正在做的动作 → 等你确认 → 计划里在等的事（易谋：制作中 / 待上传素材 / 待出选题；诸葛：本周排期） → 本周做完的最后一件。
 */
async function progressOf(
  activeJobId: string | null, replies: { at: Date; c: ChatReply }[], tasks: Task[], today: string, week: number,
  log: Map<string, { at: string; text: string }[]>,
): Promise<Map<string, Progress>> {
  const out = new Map<string, Progress>();
  const set = (k: string, p: Progress) => { if (!out.has(k)) out.set(k, p); };
  if (activeJobId) {
    const job = await prisma.generationJob.findUnique({ where: { id: activeJobId }, select: { status: true, requestJson: true } });
    const req = job?.requestJson as { text?: string; ops?: { advisor?: string } } | null;
    if (job && req?.ops?.advisor && !['completed', 'truncated', 'failed', 'cancelled'].includes(job.status)) {
      set(req.ops.advisor, { kind: 'think', label: '写回复中', text: req.text ? `回你的「${firstLine(req.text, 20)}」` : '回你刚才的问题' });
    }
  }
  for (const r of replies) {
    const a = r.c.ops!.action;
    if (a?.state === 'running') set(r.c.ops!.advisor, { kind: 'work', label: '处理中', text: a.label });
  }
  for (const r of replies) {
    const a = r.c.ops!.action;
    if (a?.mode === 'confirm' && a.state === 'pending') set(r.c.ops!.advisor, { kind: 'wait', label: '待你确认', text: a.label });
  }
  const name = (t: Task) => (t.title ? `《${t.title}》` : t.contentLabel);
  const soon = tasks.filter((t) => t.date >= today && t.date <= addDays(today, 6));
  const making = soon.find((t) => t.status === 'making');
  if (making) set('bian', { kind: 'work', label: '制作中', text: `${name(making)}交给 Agent 制作中` });
  const shoot = soon.find((t) => t.material === 'shoot' && t.topicState === 'ready' && (t.status === 'scheduled' || t.status === 'returned'));
  if (shoot) set('bian', { kind: 'wait', label: '待上传素材', text: `${name(shoot)}等你拍${shoot.shootHint ? `：${shoot.shootHint}` : ''}` });
  const noTopic = soon.filter((t) => t.topicState === 'pending' && (t.status === 'scheduled' || t.status === 'returned'));
  if (noTopic.length) set('bian', { kind: 'wait', label: '待出选题', text: `接下来 7 天还有 ${noTopic.length} 条没出选题` });
  const thisWeek = tasks.filter((t) => t.week === week);
  if (thisWeek.length) {
    const counts = new Map<string, number>();
    thisWeek.forEach((t) => counts.set(t.contentLabel, (counts.get(t.contentLabel) ?? 0) + 1));
    set('jun', { kind: 'done', label: '已排期', text: `第 ${week} 周：${[...counts].map(([l, n]) => `${l} ${n}`).join('、')}` });
  }
  for (const [k, list] of log) {
    const last = [...list].sort((a, b) => b.at.localeCompare(a.at))[0];
    if (last) set(k, { kind: 'done', label: '已完成', text: last.text });
  }
  return out;
}

/**
 * 接下来 7 天：由计划推出来（制作、每天的安排提醒、周日提醒回填、回填后的复盘），按时间先后排。时间照实际做的：
 * 声量AI 发布前一天 21:00 开工、每天按提醒时间发待办、周日 20:00 提醒回填（契约 §5.4）。已经过了时间的制作不再列。
 * `at` 是北京时间「YYYY-MM-DD HH:mm」或「YYYY-MM-DD 回填后」；文字照画板 6.2（「交给 Agent 制作 12-12《…》」）。
 * 没有人工剪辑（统筹 2026-12-10）：要拍的内容没有自动做的事，不列。
 */
async function upcomingOf(row: OpsPlanGrant, tasks: Task[], today: string): Promise<OpsTeamView['upcoming']> {
  const paused = new Set((await prisma.opsUpcomingPause.findMany({ where: { grantId: row.id }, select: { itemKey: true } })).map((p) => p.itemKey));
  const last = addDays(today, 6);
  const hhmm = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(now());
  const nowAt = `${today} ${hhmm}`;
  const items: Omit<OpsTeamView['upcoming'][number], 'paused'>[] = [];
  for (const t of tasks) {
    if (t.date < today || t.date > last || !(t.status === 'scheduled' || t.status === 'returned')) continue;
    if (t.material === 'shoot') continue;
    const name = t.title ? `《${t.title}》` : `的${t.contentLabel}`;
    const at = `${addDays(t.date, -1)} ${OPS_MAKE_AT}`;
    if (at > nowAt) items.push({ key: `make:${t.id}`, at, advisor: 'bian', text: `交给 Agent 制作 ${t.date.slice(5)}${name}` });
  }
  const reminder = (row.settingsJson as { reminderTime?: string | null } | null)?.reminderTime;
  if (reminder) {
    const date = hhmm < reminder ? today : addDays(today, 1);
    items.push({ key: `remind:${date}`, at: `${date} ${reminder}`, advisor: 'jun', text: '发送当天安排' });
  }
  const startDate = dateKey(row.startAt!);
  const sunday = addDays(mondayOf(today), 6);
  const week = Math.max(1, weekOf(startDate, today));
  items.push({ key: `backfill:${week}`, at: `${sunday} ${OPS_BACKFILL_AT}`, advisor: 'jun', text: '提醒你回填本周数据' });
  items.push({ key: `review:${week}`, at: `${sunday} 回填后`, advisor: 'jun', text: `生成第 ${week} 周复盘，附调整建议` });
  items.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return items.map((i) => ({ ...i, advisor: i.advisor as OpsAdvisorKey, paused: paused.has(i.key) }));
}

const settingSchema = z.object({
  cadence: z.enum(OPS_CADENCES).optional(),
  grants: z.record(z.string().max(40), z.enum(['auto', 'confirm'])).optional(),
}).strict();

export async function updateAdvisorSetting(user: Actor, grantId: string, key: string, body: unknown): Promise<OpsTeamView> {
  const row = await userGrant(user, grantId);
  if (!isCoreAdvisor(key)) throw new OpsPlanError('没有这位参谋', 404, 'OPS_ADVISOR_NOT_FOUND');
  const parsed = settingSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError('参数不合法', 400, 'BAD_REQUEST');
  const allowed = new Set(OPS_ADVISORS[key].grants!.map((g) => g.key));
  const grants = parsed.data.grants ?? {};
  if (Object.keys(grants).some((g) => !allowed.has(g))) throw new OpsPlanError('这位参谋没有这项权限', 400, 'BAD_REQUEST');
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsadvisor:${row.id}:${key}`}))`;
    const cur = await tx.opsAdvisorSetting.findUnique({ where: { grantId_advisorKey: { grantId: row.id, advisorKey: key } } });
    const merged = { ...((cur?.grantsJson as Record<string, Mode> | null) ?? {}), ...grants };
    await tx.opsAdvisorSetting.upsert({
      where: { grantId_advisorKey: { grantId: row.id, advisorKey: key } },
      create: { grantId: row.id, advisorKey: key, cadence: parsed.data.cadence ?? 'daily', grantsJson: merged as Prisma.InputJsonValue },
      update: { ...(parsed.data.cadence ? { cadence: parsed.data.cadence } : {}), grantsJson: merged as Prisma.InputJsonValue },
    });
  });
  return opsTeamView(user, grantId);
}

const pauseSchema = z.object({ key: z.string().regex(/^(make|remind|backfill|review):[A-Za-z0-9_:-]{1,64}$/), paused: z.boolean() }).strict();

export async function setUpcomingPause(user: Actor, grantId: string, body: unknown): Promise<OpsTeamView> {
  const row = await userGrant(user, grantId);
  const parsed = pauseSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError('参数不合法', 400, 'BAD_REQUEST');
  const where = { grantId_itemKey: { grantId: row.id, itemKey: parsed.data.key } };
  if (parsed.data.paused) await prisma.opsUpcomingPause.upsert({ where, create: { grantId: row.id, itemKey: parsed.data.key }, update: {} });
  else await prisma.opsUpcomingPause.deleteMany({ where: { grantId: row.id, itemKey: parsed.data.key } });
  // 到点的事大多由声量AI 做（制作、每日待办、回填提醒），当场同步过去；发不出去的由定时补发（契约 §5.4）
  if (row.source === 'studio') {
    try { await enqueuePauses(row.id); await flushPausesNow(row.id); } catch (e) { console.warn('[ops-plan] 同步暂停失败', row.id, (e as Error).message); }
  }
  return opsTeamView(user, grantId);
}

/** 第四段按周回填保存后：诸葛「你回填后生成周复盘」是直接做时由服务端接着生成；「按复盘调整下周计划」也是直接做时接着采纳。 */
export async function weeklyReviewAfterFill(row: OpsPlanGrant): Promise<'none' | 'auto' | 'auto_apply'> {
  const s = await advisorSettings(row);
  if (permOf(s, 'jun', 'weekly_review') !== 'auto') return 'none';
  return permOf(s, 'jun', 'adjust_plan') === 'auto' ? 'auto_apply' : 'auto';
}
