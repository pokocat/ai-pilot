// 运营方案第二段：诊断、方案排序、开通通知（服务间）、今天页 / 计划页读。
// 契约 docs/OPS_PLAN_SEGMENT2_CONTRACT.md。全部在 FeatureFlag `ops-plan` 后面（缺省关）：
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
}
