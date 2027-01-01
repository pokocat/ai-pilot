// 运营方案第二段：诊断、方案排序、开通通知（服务间）、今天页 / 计划页读。
// 契约 docs/OPS_PLAN_SEGMENT2_CONTRACT.md。第三段（选题、周复盘、制作回执）见 docs/OPS_PLAN_SEGMENT3_CONTRACT.md。全部在 FeatureFlag `ops-plan` 后面（缺省关）：
// 用户接口关着回 404，服务间接口关着回 503（声量AI 照退避重试）。
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { resolveUser } from '../services/context.js';
import { recordAudit } from '../services/audit.js';
import { BizProfileError, profileSnapshot } from '../services/businessProfile.js';
import { readOnboardingState } from '../services/bizOnboarding.js';
import { BIZ_MISSING_ORDER, bizItemDef } from '../data/businessProfile.js';
import { authorizePlanGrantCaller, PlanGrantError } from '../services/externalPlanGrant.js';
import {
  createOrReplayOpsGrant, findOpsGrant, listUserOpsGrants, opsGrantRequestSchema, opsGrantView, opsPlanEnabled,
  OpsPlanError, opsRevokeSchema, opsScheduleView, opsSettingsSchema, setTaskPublishTime, opsTodayView, revokeOpsGrant, userGrant,
} from '../services/opsPlanGrant.js';
import { diagnosisState, rankForUser, runDiagnosis } from '../services/opsDiagnosis.js';
import { generateTopicsForUser } from '../services/opsTopics.js';
import { applyWeekAdjustments, backfillWeek, generateWeekReview, weekReviewView } from '../services/opsWeekly.js';
import { receiptSchema, recordReceipt } from '../services/opsTaskEvents.js';
import { recognizeScreenshot, taskMetricsView, writeTaskMetrics } from '../services/opsMetrics.js';
import { opsDataView } from '../services/opsData.js';
import { weekFillView, writeWeekFill } from '../services/opsWeekFill.js';
import { generateComments } from '../services/opsComments.js';
import { bizRows, confirmBizForUser, writeBizForUser } from '../services/opsBiz.js';
import { BIZ_IMPORT_MAX_BYTES, bizImportView, bizImportsView, processBizImport, startBizImport } from '../services/opsBizImport.js';
import { deleteConversation, dropEmptyConversation, listConversations, patchConversation, sessionOf, touchSession, writableConversation } from '../services/opsConversation.js';
import { opsPendingView, pendingByConversation } from '../services/opsPending.js';
import { assertChatLeft, countChat, decideAction, existingTurn, opsChatView, requireJunshiPlan, routeAdvisor } from '../services/opsChat.js';
import {
  advisorMessagesView, advisorQuickAsksView, advisorTasksView, advisorWeekFilled, decideAdvisor, feedbackAdvisorMessage, readAdvisorMessages, sendAdvisorMessage,
} from '../services/advisorRuntime.js';
import { advisorEnabledFor } from '../services/advisorFlag.js';
import { applyOpsSettings, opsTeamView, requestSpecialist, setUpcomingPause, updateAdvisorSetting, weeklyReviewAfterFill } from '../services/opsTeam.js';
import { enqueueDurableGeneration, type OpsTurn } from '../services/generationRequest.js';
import { lobbySendSchema, lobbySession, lobbyView, prepareLobbyTurn } from '../services/opsLobby.js';
import { GenerationJobError } from '../services/generationJobs.js';
import { pipeGenerationSSE, setupGenerationSSE } from './generations.js';
import { prisma } from '../db.js';
import { OPS_CORE_ADVISORS } from '../data/opsAdvisors.js';
import type { MessageRef } from '../llm/schema.js';
import { z } from 'zod';
import type { BizProfileMissingItem } from '../../../shared/contracts';

const chatSendSchema = z.object({
  text: z.string().trim().min(1, '发送内容不能为空').max(4000),
  clientRequestId: z.string().trim().min(1).max(128),
  refs: z.array(z.unknown()).max(9).optional(),
  to: z.enum(OPS_CORE_ADVISORS).optional(),
  conversation: z.string().trim().min(1).max(64).optional(),
});

/**
 * 按周回填保存后：诸葛「你回填后生成周复盘」是直接做时接着生成那一周的复盘（只在还没生成过时，免得每次保存都调模型）；
 * 「按复盘调整下周计划」也是直接做时接着采纳。失败不影响回填本身。
 */
async function autoReviewAfterFill(user: { id: string; tenantId: string }, grantId: string, rawWeek: string): Promise<void> {
  try {
    const row = await userGrant(user, grantId);
    if (row.status !== 'active') return;
    // 参谋运行时名单里的开通：交给诸葛做一件事（复盘 + 按复盘调整），这里不再各做一遍。没叫醒不影响回填（到点开工时会补起）。
    if (await advisorEnabledFor(row.id)) {
      try { await advisorWeekFilled(user, row.id, Number(rawWeek)); } catch (e) { console.warn('[advisor] 回填后叫醒诸葛没成', row.id, rawWeek, (e as Error)?.message); }
      return;
    }
    const mode = await weeklyReviewAfterFill(row);
    if (mode === 'none') return;
    const week = Number(rawWeek);
    // 参谋团里暂停了这一周的复盘：不自动生成，等你在复盘页自己点（契约 §5.4）
    if (await prisma.opsUpcomingPause.findUnique({ where: { grantId_itemKey: { grantId: row.id, itemKey: `review:${week}` } }, select: { id: true } })) return;
    const done = await prisma.opsPlanWeekReview.findUnique({ where: { grantId_week: { grantId: row.id, week } }, select: { generatedAt: true } });
    if (done?.generatedAt) return;
    const view = await generateWeekReview(user, grantId, rawWeek);
    if (mode === 'auto_apply' && view.adjustments?.length) {
      await applyWeekAdjustments(user, grantId, rawWeek, { adjustmentIds: view.adjustments.slice(0, 3).map((a) => a.id) });
    }
  } catch { /* 复盘生成不了（还没到时候、模型不可用）不影响回填 */ }
}


/** 参谋团对话和开通前的诸葛对话共用：建单 → 同一套 SSE（多一个 advisor 事件）。onNew = 真建了新的一轮（重发接回原来那轮不算）。 */
async function streamOpsTurn(
  reply: FastifyReply, user: { id: string; tenantId: string }, sessionId: string,
  msg: { text: string; clientRequestId: string; refs?: MessageRef[] }, turn: OpsTurn, onNew?: () => Promise<void>, conversationId?: string,
): Promise<void> {
  const created = await enqueueDurableGeneration(user, { text: msg.text, clientRequestId: msg.clientRequestId, sessionId, refs: msg.refs }, undefined, undefined, turn);
  if (!created.attached && onNew) await onNew();
  await touchSession(sessionId);
  setupGenerationSSE(reply);
  reply.raw.write(`event: generation\ndata: ${JSON.stringify({ generationId: created.job.id, sessionId: created.job.sessionId, attached: created.attached, status: created.job.status, phase: created.job.phase, snapshotVersion: created.job.snapshotVersion })}\n\n`);
  reply.raw.write(`event: advisor\ndata: ${JSON.stringify({ advisor: turn.advisor, to: turn.to, handoff: turn.handoff, ...(conversationId ? { conversationId } : {}) })}\n\n`);
  reply.raw.write(`event: meta\ndata: ${JSON.stringify({ kind: created.kind, refNotices: created.refNotices, generationId: created.job.id })}\n\n`);
  await pipeGenerationSSE(reply, created.job.id, { compatibilityEvents: true });
  if (!reply.raw.writableEnded && !reply.raw.destroyed) reply.raw.end();
}

function opsStreamFail(reply: FastifyReply, error: unknown) {
  if (reply.raw.headersSent) {
    const e = error as Error & { code?: string };
    if (!reply.raw.writableEnded && !reply.raw.destroyed) {
      reply.raw.write(`event: error\ndata: ${JSON.stringify({ message: e.message, code: e.code ?? 'INTERNAL' })}\n\n`);
      reply.raw.end();
    }
    return;
  }
  if (error instanceof GenerationJobError) {
    return reply.code(error.statusCode).send({ error: error.message, code: error.code, ...(error.generationId ? { generationId: error.generationId } : {}) });
  }
  const e = error as Error & { statusCode?: number; code?: string };
  if (!(error instanceof OpsPlanError) && e.statusCode && e.code) return reply.code(e.statusCode).send({ error: e.message, code: e.code });
  return fail(reply, error);
}

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof OpsPlanError) return reply.code(error.statusCode).send({ ...error.extra, error: error.message, code: error.code });
  if (error instanceof PlanGrantError || error instanceof BizProfileError) {
    return reply.code(error.statusCode).send({ error: error.message, code: error.code });
  }
  throw error;
}

async function requireOn(statusCode: 404 | 503) {
  if (!(await opsPlanEnabled())) throw new OpsPlanError('运营方案还没开放', statusCode, 'OPS_PLAN_DISABLED');
}

const userOf = (req: FastifyRequest) => resolveUser(req.headers['x-user-id'] as string | undefined);

export async function opsPlanRoutes(app: FastifyInstance) {
  // —— 服务间：声量AI 开通 / 撤销 / 对账 ——

  app.post('/s2s/ops-plan-openings', async (req, reply) => {
    try {
      await authorizePlanGrantCaller(req.headers as Record<string, unknown>);
      await requireOn(503);
      const parsed = opsGrantRequestSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法', code: 'BAD_REQUEST' });
      const { row, replay } = await createOrReplayOpsGrant(parsed.data, req.body);
      const view = { ...opsGrantView(row), replay };
      return row.status === 'pending' ? reply.code(202).send(view) : view;
    } catch (error) { return fail(reply, error); }
  });

  app.post('/s2s/ops-plan-openings/revoke', async (req, reply) => {
    try {
      await authorizePlanGrantCaller(req.headers as Record<string, unknown>);
      await requireOn(503);
      const parsed = opsRevokeSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法', code: 'BAD_REQUEST' });
      return opsGrantView(await revokeOpsGrant(parsed.data));
    } catch (error) { return fail(reply, error); }
  });

  // 声量AI 改设置（SETTINGS，第五段契约 §3.1）：整份覆盖、只收更大的版本号；applied / stale / revoked 都是 200。
  app.post('/s2s/ops-plan-openings/settings', async (req, reply) => {
    try {
      await authorizePlanGrantCaller(req.headers as Record<string, unknown>);
      await requireOn(503);
      const parsed = opsSettingsSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法', code: 'BAD_REQUEST' });
      return await applyOpsSettings(parsed.data);
    } catch (error) { return fail(reply, error); }
  });

  app.get<{ Params: { source: string; orderNo: string } }>('/s2s/ops-plan-openings/:source/:orderNo', async (req, reply) => {
    try {
      await authorizePlanGrantCaller(req.headers as Record<string, unknown>);
      await requireOn(503);
      const row = await findOpsGrant(req.params.source, req.params.orderNo);
      if (!row) return reply.code(404).send({ error: '没有这笔开通', code: 'OPS_PLAN_NOT_FOUND' });
      return opsGrantView(row);
    } catch (error) { return fail(reply, error); }
  });

  // —— 用户：诊断与排序 ——

  app.get('/business-profile/diagnosis', async (req, reply) => {
    try {
      await requireOn(404);
      return await diagnosisState(await userOf(req));
    } catch (error) { return fail(reply, error); }
  });

  app.post('/business-profile/diagnosis', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const plans = (req.body as { plans?: unknown } | null)?.plans;
      const state = await runDiagnosis(user, plans);
      await recordAudit({
        tenantId: user.tenantId, userId: user.id, action: 'user.opsdiagnosis.run',
        payload: { diagnosisId: state.diagnosis!.id, recommendedPlanId: state.diagnosis!.recommendation?.planId ?? null, general: state.diagnosis!.general },
      });
      return state;
    } catch (error) { return fail(reply, error); }
  });

  app.post('/business-profile/plan-rank', async (req, reply) => {
    try {
      await requireOn(404);
      return await rankForUser(await userOf(req), (req.body as { plans?: unknown } | null)?.plans);
    } catch (error) { return fail(reply, error); }
  });

  // —— 用户：今天页、计划页 ——

  app.get('/ops-plan/current', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const state = await readOnboardingState(user.id);
      const snap = await profileSnapshot(user, state.answerFactIds);
      const missing: BizProfileMissingItem[] = BIZ_MISSING_ORDER.filter((k) => !snap.items.has(k))
        .map((k) => { const d = bizItemDef(k)!; return { key: k, label: d.label, section: d.section, placeholder: d.placeholder ?? '' }; });
      const diagnosed = !!(await diagnosisState(user)).diagnosis;
      return await opsTodayView(user, { missing, needsBusiness: !snap.items.has('business_forms'), diagnosed });
    } catch (error) { return fail(reply, error); }
  });

  app.get('/ops-plan/grants', async (req, reply) => {
    try {
      await requireOn(404);
      return { items: await listUserOpsGrants(await userOf(req)) };
    } catch (error) { return fail(reply, error); }
  });

  app.get<{ Params: { id: string } }>('/ops-plan/grants/:id/schedule', async (req, reply) => {
    try {
      await requireOn(404);
      return await opsScheduleView(await userOf(req), req.params.id);
    } catch (error) { return fail(reply, error); }
  });

  // —— 第三段：选题、周复盘、制作回执 ——

  app.post<{ Params: { id: string } }>('/ops-plan/grants/:id/topics', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const result = await generateTopicsForUser(user, req.params.id, (req.body as { week?: unknown } | null)?.week);
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.topics', payload: { grantId: req.params.id, week: result.week, generated: result.generated } });
      return result;
    } catch (error) { return fail(reply, error); }
  });

  app.put<{ Params: { id: string; week: string } }>('/ops-plan/grants/:id/weeks/:week/backfill', async (req, reply) => {
    try {
      await requireOn(404);
      return await backfillWeek(await userOf(req), req.params.id, req.params.week, req.body);
    } catch (error) { return fail(reply, error); }
  });

  // —— 第四段：回填、截图识别、数据页 ——

  // 确认成片页「提醒时间 · 修改」：只改当天几点，换日期 409（第三段契约 §1.1）。
  app.put<{ Params: { id: string; taskId: string } }>('/ops-plan/grants/:id/tasks/:taskId/publish-time', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const task = await setTaskPublishTime(user, req.params.id, req.params.taskId, req.body);
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.publish_time', payload: { grantId: req.params.id, taskId: req.params.taskId, publishAt: task.publishAt } });
      return task;
    } catch (error) { return fail(reply, error); }
  });

  app.get<{ Params: { id: string; taskId: string } }>('/ops-plan/grants/:id/tasks/:taskId/metrics', async (req, reply) => {
    try {
      await requireOn(404);
      return await taskMetricsView(await userOf(req), req.params.id, req.params.taskId);
    } catch (error) { return fail(reply, error); }
  });

  app.put<{ Params: { id: string; taskId: string } }>('/ops-plan/grants/:id/tasks/:taskId/metrics', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const view = await writeTaskMetrics(user, req.params.id, req.params.taskId, req.body);
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.metrics', payload: { grantId: req.params.id, taskId: req.params.taskId, platform: (req.body as { platform?: string } | null)?.platform ?? null, screenshot: !!(req.body as { recognitionId?: string } | null)?.recognitionId } });
      return view;
    } catch (error) { return fail(reply, error); }
  });

  app.post<{ Params: { id: string } }>('/ops-plan/grants/:id/metrics/recognize', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      let data;
      try { data = await req.file(); } catch { return reply.code(413).send({ error: '图片过大（上限 10MB）', code: 'FILE_TOO_LARGE' }); }
      if (!data) return reply.code(400).send({ error: '没有收到图片', code: 'BAD_IMAGE' });
      let buf: Buffer;
      try { buf = await data.toBuffer(); } catch { return reply.code(413).send({ error: '图片过大（上限 10MB）', code: 'FILE_TOO_LARGE' }); }
      const taskId = (data.fields as Record<string, { value?: string } | undefined> | undefined)?.taskId?.value || null;
      const out = await recognizeScreenshot(user, req.params.id, { buf, taskId });
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.recognize', payload: { grantId: req.params.id, taskId, readCount: out.readCount } });
      return out;
    } catch (error) { return fail(reply, error); }
  });

  app.get<{ Params: { id: string }; Querystring: { range?: string } }>('/ops-plan/grants/:id/data', async (req, reply) => {
    try {
      await requireOn(404);
      return await opsDataView(await userOf(req), req.params.id, req.query.range);
    } catch (error) { return fail(reply, error); }
  });

  // —— 第四段补：按账号填整周（MFill）、每条点评、经营数据 ——

  app.get<{ Params: { id: string; week: string } }>('/ops-plan/grants/:id/weeks/:week/fill', async (req, reply) => {
    try {
      await requireOn(404);
      return await weekFillView(await userOf(req), req.params.id, req.params.week);
    } catch (error) { return fail(reply, error); }
  });

  app.put<{ Params: { id: string; week: string } }>('/ops-plan/grants/:id/weeks/:week/fill', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const view = await writeWeekFill(user, req.params.id, req.params.week, req.body);
      const b = (req.body ?? {}) as { platform?: string; recognitionId?: string };
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.weekfill', payload: { grantId: req.params.id, week: Number(req.params.week), platform: b.platform ?? null, screenshot: !!b.recognitionId } });
      void autoReviewAfterFill(user, req.params.id, req.params.week);
      return view;
    } catch (error) { return fail(reply, error); }
  });

  app.post<{ Params: { id: string } }>('/ops-plan/grants/:id/comments', async (req, reply) => {
    try {
      await requireOn(404);
      return await generateComments(await userOf(req), req.params.id, req.body);
    } catch (error) { return fail(reply, error); }
  });

  app.get('/ops-plan/biz', async (req, reply) => {
    try {
      await requireOn(404);
      return { items: await bizRows(await userOf(req)) };
    } catch (error) { return fail(reply, error); }
  });

  app.put<{ Params: { key: string } }>('/ops-plan/biz/:key', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const items = await writeBizForUser(user, req.params.key, req.body);
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.biz', payload: { key: req.params.key, origin: (req.body as { origin?: string } | null)?.origin ?? 'user' } });
      return { items };
    } catch (error) { return fail(reply, error); }
  });

  // 经营数据表格导入（xlsx / csv，契约第四段 §4.3）：当场读表，后台整理，读出的记成待确认。
  app.post('/ops-plan/biz/imports', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      let data;
      try { data = await req.file({ limits: { fileSize: BIZ_IMPORT_MAX_BYTES } }); } catch { return reply.code(413).send({ error: '表格过大（上限 5MB）', code: 'FILE_TOO_LARGE' }); }
      if (!data) return reply.code(400).send({ error: '没有收到表格', code: 'BAD_TABLE' });
      let buf: Buffer;
      try { buf = await data.toBuffer(); } catch { return reply.code(413).send({ error: '表格过大（上限 5MB）', code: 'FILE_TOO_LARGE' }); }
      const row = await startBizImport(user, { buf, fileName: data.filename || 'table', mime: data.mimetype });
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.bizimport', payload: { importId: row.id, fileType: row.fileType, fileSize: row.fileSize } });
      // 整理在后台做（画板「AI 整理中」）；进程没了由定时任务 ops-plan-biz-import 接着做。
      setImmediate(() => { void processBizImport(row.id).catch(() => {}); });
      return reply.code(202).send(await bizImportView(user, row.id));
    } catch (error) { return fail(reply, error); }
  });

  app.get('/ops-plan/biz/imports', async (req, reply) => {
    try {
      await requireOn(404);
      return await bizImportsView(await userOf(req));
    } catch (error) { return fail(reply, error); }
  });

  app.get<{ Params: { id: string } }>('/ops-plan/biz/imports/:id', async (req, reply) => {
    try {
      await requireOn(404);
      return await bizImportView(await userOf(req), req.params.id);
    } catch (error) { return fail(reply, error); }
  });

  app.post<{ Params: { key: string } }>('/ops-plan/biz/:key/confirm', async (req, reply) => {
    try {
      await requireOn(404);
      return { items: await confirmBizForUser(await userOf(req), req.params.key, req.body) };
    } catch (error) { return fail(reply, error); }
  });

  app.get<{ Params: { id: string; week: string } }>('/ops-plan/grants/:id/weeks/:week/review', async (req, reply) => {
    try {
      await requireOn(404);
      return await weekReviewView(await userOf(req), req.params.id, req.params.week);
    } catch (error) { return fail(reply, error); }
  });

  app.post<{ Params: { id: string; week: string } }>('/ops-plan/grants/:id/weeks/:week/review', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const view = await generateWeekReview(user, req.params.id, req.params.week);
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.review', payload: { grantId: req.params.id, week: view.week, metCount: view.metCount, adjustments: view.adjustments?.length ?? 0 } });
      return view;
    } catch (error) { return fail(reply, error); }
  });

  app.post<{ Params: { id: string; week: string } }>('/ops-plan/grants/:id/weeks/:week/review/apply', async (req, reply) => {
    try {
      await requireOn(404);
      return await applyWeekAdjustments(await userOf(req), req.params.id, req.params.week, req.body);
    } catch (error) { return fail(reply, error); }
  });

  // —— 开通前的诸葛对话（第五段契约 §11）：只有诸葛，不要求军师套餐、不扣 token 额度，每天限条数 ——

  app.get<{ Querystring: { before?: string; limit?: string } }>('/ops-plan/lobby/chat', async (req, reply) => {
    try {
      await requireOn(404);
      return await lobbyView(await userOf(req), req.query ?? {});
    } catch (error) { return fail(reply, error); }
  });

  app.post('/ops-plan/lobby/chat', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const parsed = lobbySendSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
      const session = await lobbySession(user);
      const turn = await existingTurn(user.id, parsed.data.clientRequestId) ?? await prepareLobbyTurn(user, session, parsed.data);
      await streamOpsTurn(reply, user, session.id, { text: parsed.data.text, clientRequestId: parsed.data.clientRequestId, refs: parsed.data.refs }, turn);
      return;
    } catch (error) { return opsStreamFail(reply, error); }
  });

  // —— 军师对话（多段，2026-12-31）：列表、搜索、改名、置顶、删除。读和发仍走各自的消息接口，带 conversation ——

  app.get<{ Querystring: { q?: string; cursor?: string; limit?: string } }>('/ops-plan/conversations', async (req, reply) => {
    try {
      await requireOn(404);
      return await listConversations(await userOf(req), req.query ?? {}, pendingByConversation);
    } catch (error) { return fail(reply, error); }
  });
  // 微信小程序的 wx.request 发不了 PATCH，同一个处理也接受 PUT；两种写法都只改传来的字段
  app.route<{ Params: { id: string } }>({
    method: ['PATCH', 'PUT'], url: '/ops-plan/conversations/:id',
    handler: async (req, reply) => {
      try {
        await requireOn(404);
        return await patchConversation(await userOf(req), req.params.id, req.body);
      } catch (error) { return fail(reply, error); }
    },
  });
  app.delete<{ Params: { id: string } }>('/ops-plan/conversations/:id', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      await deleteConversation(user, req.params.id);
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.conversation.delete', payload: { conversationId: req.params.id } });
      return { ok: true };
    } catch (error) { return fail(reply, error); }
  });
  app.get<{ Params: { id: string } }>('/ops-plan/grants/:id/pending', async (req, reply) => {
    try {
      await requireOn(404);
      return await opsPendingView(await userOf(req), req.params.id);
    } catch (error) { return fail(reply, error); }
  });

  // —— 第五段：参谋团对话与参谋团页（docs/OPS_PLAN_SEGMENT5_CONTRACT.md） ——

  app.get<{ Params: { id: string }; Querystring: { conversation?: string; advisor?: string; before?: string; limit?: string } }>('/ops-plan/grants/:id/chat', async (req, reply) => {
    try {
      await requireOn(404);
      return await opsChatView(await userOf(req), req.params.id, req.query ?? {});
    } catch (error) { return fail(reply, error); }
  });

  // 发消息：同 /generate 的持久生成链路与 SSE 事件（no-transform），多一个 advisor 事件。
  app.post<{ Params: { id: string } }>('/ops-plan/grants/:id/chat', { config: { rateLimit: { max: 40, timeWindow: '1 minute' } } }, async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const row = await userGrant(user, req.params.id);
      if (row.status !== 'active') throw new OpsPlanError('这份方案已经撤销', 409, 'OPS_PLAN_REVOKED');
      const parsed = chatSendSchema.safeParse(req.body ?? {});
      if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
      const body = parsed.data;
      if (await advisorEnabledFor(row.id)) throw new OpsPlanError('这份方案已换到新的参谋团，请刷新页面', 409, 'ADVISOR_ENABLED');
      const { row: conv, created } = await writableConversation(user, row, body.conversation, body);
      try {
        let turn = await existingTurn(user.id, body.clientRequestId);
        if (!turn) {
          await assertChatLeft(row);
          turn = { ...await routeAdvisor(row.id, body.text, body.to ?? null), billJunshi: await requireJunshiPlan() };
        }
        await streamOpsTurn(reply, user, await sessionOf(user, conv), { text: body.text, clientRequestId: body.clientRequestId, refs: body.refs as MessageRef[] | undefined }, turn, () => countChat(row.id), conv.id);
      } catch (error) {
        if (created) await dropEmptyConversation(conv.id).catch(() => undefined);
        throw error;
      }
      return;
    } catch (error) { return opsStreamFail(reply, error); }
  });

  app.post<{ Params: { id: string; messageId: string } }>('/ops-plan/grants/:id/chat/actions/:messageId', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const msg = await decideAction(user, req.params.id, req.params.messageId, req.body);
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.chataction', payload: { grantId: req.params.id, messageId: req.params.messageId, type: msg.action?.type ?? null, state: msg.action?.state ?? null } });
      return msg;
    } catch (error) { return fail(reply, error); }
  });

  // —— 参谋运行时（第一步，只对 advisor-runtime 名单里的开通；docs/agents/08-backend.md §8.5） ——
  app.post<{ Params: { id: string } }>('/ops-plan/grants/:id/advisor/messages', { config: { rateLimit: { max: 40, timeWindow: '1 minute' } } }, async (req, reply) => {
    try {
      await requireOn(404);
      return await sendAdvisorMessage(await userOf(req), req.params.id, req.body);
    } catch (error) { return fail(reply, error); }
  });
  app.get<{ Params: { id: string }; Querystring: { after?: string; before?: string; limit?: string; changedSince?: string; conversation?: string } }>('/ops-plan/grants/:id/advisor/messages', async (req, reply) => {
    try {
      await requireOn(404);
      return await advisorMessagesView(await userOf(req), req.params.id, req.query ?? {});
    } catch (error) { return fail(reply, error); }
  });
  app.post<{ Params: { id: string } }>('/ops-plan/grants/:id/advisor/read', async (req, reply) => {
    try {
      await requireOn(404);
      return await readAdvisorMessages(await userOf(req), req.params.id, req.body);
    } catch (error) { return fail(reply, error); }
  });
  app.put<{ Params: { id: string; seq: string } }>('/ops-plan/grants/:id/advisor/messages/:seq/feedback', async (req, reply) => {
    try {
      await requireOn(404);
      return await feedbackAdvisorMessage(await userOf(req), req.params.id, req.params.seq, req.body);
    } catch (error) { return fail(reply, error); }
  });
  app.get<{ Params: { id: string } }>('/ops-plan/grants/:id/advisor/quick-asks', async (req, reply) => {
    try {
      await requireOn(404);
      return await advisorQuickAsksView(await userOf(req), req.params.id);
    } catch (error) { return fail(reply, error); }
  });
  app.post<{ Params: { id: string; memorialId: string } }>('/ops-plan/grants/:id/advisor/memorials/:memorialId/decision', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const out = await decideAdvisor(user, req.params.id, req.params.memorialId, req.body);
      if (out.changed) await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.advisor.decide', payload: { grantId: req.params.id, memorialId: req.params.memorialId, status: out.memorial.status } });
      return out;
    } catch (error) { return fail(reply, error); }
  });
  app.get<{ Params: { id: string }; Querystring: { status?: string; q?: string; conversation?: string; cursor?: string; limit?: string } }>('/ops-plan/grants/:id/advisor/tasks', async (req, reply) => {
    try {
      await requireOn(404);
      return await advisorTasksView(await userOf(req), req.params.id, req.query ?? {});
    } catch (error) { return fail(reply, error); }
  });

  app.get<{ Params: { id: string } }>('/ops-plan/grants/:id/team', async (req, reply) => {
    try {
      await requireOn(404);
      return await opsTeamView(await userOf(req), req.params.id);
    } catch (error) { return fail(reply, error); }
  });

  app.put<{ Params: { id: string; key: string } }>('/ops-plan/grants/:id/team/advisors/:key', async (req, reply) => {
    try {
      await requireOn(404);
      const user = await userOf(req);
      const view = await updateAdvisorSetting(user, req.params.id, req.params.key, req.body);
      await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'user.opsplan.advisor', payload: { grantId: req.params.id, advisor: req.params.key, body: req.body as object } });
      return view;
    } catch (error) { return fail(reply, error); }
  });

  app.put<{ Params: { id: string } }>('/ops-plan/grants/:id/team/upcoming', async (req, reply) => {
    try {
      await requireOn(404);
      return await setUpcomingPause(await userOf(req), req.params.id, req.body);
    } catch (error) { return fail(reply, error); }
  });

  app.post<{ Params: { id: string; key: string } }>('/ops-plan/grants/:id/specialists/:key/requests', async (req, reply) => {
    try {
      await requireOn(404);
      return await requestSpecialist(await userOf(req), req.params.id, req.params.key);
    } catch (error) { return fail(reply, error); }
  });

  // 声量AI 制作回执（声量AI ops-plan-system-design.md §14.4）。
  app.post('/s2s/ops-plan-receipts', async (req, reply) => {
    try {
      await authorizePlanGrantCaller(req.headers as Record<string, unknown>);
      await requireOn(503);
      const parsed = receiptSchema.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? '参数不合法', code: 'BAD_REQUEST' });
      return await recordReceipt(parsed.data, req.body);
    } catch (error) { return fail(reply, error); }
  });
}
