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
  OpsPlanError, opsRevokeSchema, opsScheduleView, opsTodayView, revokeOpsGrant,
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
import type { BizProfileMissingItem } from '../../../shared/contracts';

function fail(reply: FastifyReply, error: unknown) {
  if (error instanceof PlanGrantError || error instanceof OpsPlanError || error instanceof BizProfileError) {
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
      return await opsTodayView(user, { missing, needsBusiness: !snap.items.has('business_forms') });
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
