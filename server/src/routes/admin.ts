// 运营后台 API（《投产开发指导》§7）：概览看板 / 每日献策 / 智能体（提示词+记忆）/ 问卷 / 套餐。
// 鉴权：本插件内所有 /admin/* 路由统一走 requireAdmin 前置校验（共享密钥 ADMIN_TOKEN 或 role=admin 账号）。
import { opsChatUsage } from '../services/opsChat.js';
import type { FastifyInstance } from 'fastify';
import {
  PRODUCT, isProductCode, productCodes, productLedgerSlices,
} from '../services/products.js';
import { prisma, utcTimestamp } from '../db.js';
import { getAiConfig, effectiveProvider, mergedTestConfig } from '../services/aiConfig.js';
import {
  checkEndpoint, hasBlocking, blockingMessage, draftFromEndpointUpsert, checkRoutePurpose,
  checkEndpointRoutes, checkPrimaryPurpose, checkPoolMembershipPurpose,
} from '../services/aiValidation.js';
import { probeEndpointById, ALL_PROBES, type ProbeKind } from '../services/aiProbe.js';
import { DIALECTS } from '../llm/dialects.js';
import { v2Status, PURPOSES, type AiPurpose } from '../services/aiRoutes.js';
import {
  v2View, createEndpoint, updateEndpoint, deleteEndpoint, updateCredential,
  saveRoute, setPrimary, setPoolMembership,
} from '../services/aiV2Admin.js';
import type { AiEndpointUpsert, AiRouteUpsert } from '../llm/schema.js';
import { poolStatus } from '../services/llmPool.js';
import { pingModel, pingAgentRuntime, generateDeliverable, chatComplete } from '../llm/gateway.js';
import { buildSandboxContext } from '../services/context.js';
import {
  requireAdmin, actorOf, isSuperActor, requireAgentAccess, actorAccountId, type AdminActor,
  requireProductAccess, accessibleProductCodes,
} from '../services/adminAuth.js';
import {
  createOperator, listAccounts, setAccountDisabled, setAccountRole, resetAccountPassword,
} from '../services/adminAccount.js';
import { recomputeDraftDirty, publishDraft, rollbackToVersion, listVersions, getVersionDetail } from '../services/agentVersions.js';
import { startEvalRun, suggestTier, PRICING_TIERS, latestEvalScore } from '../services/evals.js';
import { encryptSecret, decryptSecretSafe } from '../services/secretBox.js';
import { tokenUsageSummary } from '../services/usage.js';
import { listTraces, getTrace } from '../services/trace.js';
import { parseAdminRange } from '../services/adminRange.js';
import { listAdminSessions, getAdminSession } from '../services/adminSessions.js';
import { adminAuditView } from '../services/adminAuditView.js';
import { listModerationLogs } from '../services/moderation.js';
import { isoSecond, recordAudit, maskAuditPhone } from '../services/audit.js';
import { getCreativeConfig, updateCreativeConfig, publicCreativeConfig } from '../services/creative/config.js';
import { dryRunVisualProvider } from '../services/creative/visualProvider.js';
import {
  createDirectionSampleFromJob,
  getDirectionSampleFileForAdmin,
  listDirectionSamples,
  publishDirectionSample,
} from '../services/creative/directionSamples.js';
import { clonePricing, clonePricingView, updateClonePricing } from '../services/video/pricing.js';
import {
  CLIP_OPS_PRODUCT, UNANCHORED_STATUSES, clipOpsSummary, holdStatusLabel, listClipHolds, normalizeHoldStatus,
  listClipTemplates, setClipTemplateStatus, clipGenerationPricing, clipVendorOverview,
  saveClipGenerationPricing, publishClipTemplateFromProject,
} from '../services/video/opsConsole.js';
// 手工对单复用定时任务那条判定路径，不另写一套 —— 两套规则迟早分叉。
import { videoSubmissionProbe } from '../services/video/maintenance.js';
import { attachVideoJob, markVideoSubmissionUnknown, refundVideoHold, settleVideoJob } from '../services/video/credits.js';
import { bustPlanGate } from '../services/planGate.js';
import { prescriptionFunnel } from '../services/prescription.js';
import { activationSourceCounts } from '../services/activation.js';
import { setFeatureFlag, mergeFeatureFlagPayload, isComplianceFlag } from '../services/featureFlag.js';
import {
  REFERRAL_RISK_FLAG, REFERRAL_RISK_PAYLOAD_KEY, REFERRAL_RISK_DEF, REFERRAL_RISK_MIN, REFERRAL_RISK_MAX,
} from './adminReferral.js';
import {
  DISTRIBUTION_FLAG, DISTRIBUTION_HOLD_FLAG, DISTRIBUTION_HOLD_KEY,
  DISTRIBUTION_HOLD_DEF, DISTRIBUTION_HOLD_MIN, DISTRIBUTION_HOLD_MAX,
} from '../services/commission.js';
import { WENCE_FLAG, normalizeChips, effectiveArms } from '../services/wence.js';
import {
  ALERT_CONFIG_DEFS, PUBLIC_LAUNCH_MONITOR_FLAG,
  feishuStatus, setFeishuTarget, sendFeishuCard, formatAlertCard,
} from '../services/alertConfig.js';
import { REVIEW_GRACE_PER_DAY, getQuotaState, getPlanStatus, setQuota, packRemainingOf } from '../services/tokenQuota.js';
import { getBalance, grantCredits, chargeCredits } from '../services/credits.js';
import { skuPackAmount } from '../services/purchase.js';
import { now, dayStart } from '../services/clock.js';
import { selectableMeta, listDefs, createTool, updateTool, deleteTool, dryRunTool } from '../services/skillTools.js';
import { aggregateToolStats } from '../services/toolStats.js';
import { knowledgeView, reembedAll } from '../services/knowledgeAdmin.js';
import { retrievalDebug } from '../services/retrievalDebug.js';
import { userContextView } from '../services/adminUserContext.js';
import { deleteUserMemory, listAgentMemories, deleteAgentMemory } from '../services/memory.js';
import { getKnowledgeDetail, deleteKnowledge, reembedItem, ingestUploadedFile } from '../services/knowledge.js';
import type { AiEndpointTest } from '../llm/schema.js';
import type {
  AdminAuditItem, AdminAuditListView, AdminSessionListView, AdminSessionDetail, AdminUserItem, AdminUsageView, AdminTokenUsageView,
  AdminAgentCreate, AdminAgentUpdate, AdminUserDetail, AdminUserAgentRow, AdminImpersonateResult, AgentBilling,
  AgentProviderMode, AgentRuntimeUpdate, AgentRuntimeView, AiTestResult, SkillsConfig, SkillToolMeta,
  AdminTraceListView, AdminTraceDetail, AdminModerationLogView, AdminAgentMemoryView, SkillToolDef, SkillToolUpsert, AgentToolDryRunResult, ToolStatsView,
  AdminAccountItem, CreateAdminAccountRequest, UpdateAdminAccountRequest,
  AgentVersionListView, AgentVersionItem, AgentVersionDetail, PublishAgentRequest, PublishAgentResult, RollbackAgentRequest,
  SandboxRequest, SandboxResult, SandboxTarget,
  EvalSetItem, EvalSetDetail, EvalCaseItem, EvalCaseContext, UpsertEvalSetRequest, UpsertEvalCaseRequest,
  EvalRunItem, EvalRunDetail, EvalCaseResultItem, StartEvalRunRequest, PricingTier,
  AdminProjectItem, AdminReportItem,
  AdminEcoTool, AdminEcoToolCreate, AdminEcoToolUpdate, AdminPrescriptionFunnel,
  AdminBenchmark, AdminBenchmarkUpsert,
  AdminUserUsage, AdminTokenAgg, AdminPaymentsView, AdminPaymentItem, AdminPaymentStuckItem, AdminPayReconcileResult,
  AdminCreativeConfig, AdminCreativeConfigUpdate, AdminCreativeDryRunResult, AdminCreativeJobsView, AdminCreativeJobItem,
  AdminCreativeDirectionSample, CreateCreativeDirectionSampleRequest,
  AdminCreativeJobAudienceRequest, AdminCreativeJobAudienceResult,
  AdminClonePricing, AdminClonePricingUpdate,
  AdminClipOpsView, AdminClipHoldListView, AdminClipReconcileResult, ClipAdminTemplate, ClipGenerationPricing,
  ClipVendorOverview, ClipGenerationPricingUpdate, ClipTemplateFromProject,
} from '../../../shared/contracts';
import { reconcileOrder, refundWechatOrder, isMockOrder } from '../services/wechatPay.js';
import { applyPlanPurchase } from '../services/purchase.js';
import {
  MAX_TIER_RANK, planFamilyKey, planTierRank, publicUsageLabel, publicUsageLevel,
  type PlanRuleFields,
} from '../services/planRules.js';
import { effectivePrice, planPromotion, promoActive, type PlanPricingFields } from '../services/planPricing.js';
import { isExpired, daysRemaining } from '../services/planTime.js';
import { signUserToken, jwtEnabled } from '../services/userToken.js';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { papayConfigured } from '../services/wechatPapay.js';

// 功能开关目录（P0-2 / D-10）：label/desc/compliance/kind 写死在代码；DB 存 enabled(toggle) 或 payload(number)。
// number 类：payloadKey=payload 里的字段名；def=默认值；min/max=校验区间；unit=单位标签。
// arms（A/B 实验开关，2026-08-08）：kind 仍是 toggle（开/关是主操作），另在 payload.arms 里存各臂权重；
//   PATCH 传 { arms: {...} } 才动权重，只传 enabled 不覆盖已配权重（featureFlag.upsert 分字段写）。
type FlagDef = {
  id: string; label: string; desc: string; compliance: boolean;
  kind: 'toggle' | 'number'; payloadKey?: string; def?: number; min?: number; max?: number; unit?: string;
  arms?: string[]; // 允许的实验臂名（配了才接受 PATCH 的 arms 字段）
  defaultEnabled?: boolean;
};
const FEATURE_FLAG_CATALOG: FlagDef[] = [
  { id: 'fortune', label: '命理能力', desc: '关闭即全产品下线八字/命盘/天时日历/送你一卦，对话不再引用命盘（合规一键降级）', compliance: isComplianceFlag('fortune'), kind: 'toggle' },
  // D-10 复盘保底额度：额度耗尽时复盘类调用每日仍放行的次数（覆盖「日复盘+军令生成+2-3 次追问」动线，默认 6）。
  { id: 'review-grace', label: '复盘保底额度', desc: '月度 token 额度耗尽时，复盘类对话每日仍放行的次数（保住留存动线）', compliance: false, kind: 'number', payloadKey: 'perDay', def: REVIEW_GRACE_PER_DAY, min: 0, max: 50, unit: '次/日' },
  // 问策入口 A/B（WP1）：关闭 = 全量 control（现状军师列表，零改动）。开启后按 payload.arms 权重稳定分桶；
  // **未配权重即按 DEFAULT_ARMS 三臂均分**（口径唯一真源在 services/wence.ts 的 effectiveArms，
  // 展示与分桶共用它——开关拨开了就必须真的在分流，静默零分流最难发现）。
  // 服务端在 /me.features.wenceForm 下发分组；主动消息注入也受本开关管（关 → reason='disabled'）。
  { id: WENCE_FLAG, label: '问策入口改版 A/B', desc: '关闭即全量走现状军师列表；开启后按权重分组 control（现状）/ dock（列表页+输入坞）/ chat（对话即 tab），未配权重时三臂均分', compliance: false, kind: 'toggle', arms: ['control', 'dock', 'chat'] },
  // 邀请归因窗口：捕获到邀请码距注册超过这么多天就不再归因（services/referral.ts 读它）。
  // 登记在这里才算真的「归运营配置」——只写在代码默认值里、要改得连数据库，等于没有入口。
  // 与奖励配置（flag `referral`）分属两个 id：一个 flag 一个语义，理由见 services/referral.ts 的注释。
  { id: 'referral-window', label: '邀请归因窗口', desc: '用户点开分享后多少天内注册仍算这次邀请（超过即不建立关系，只留归因记录）', compliance: false, kind: 'number', payloadKey: 'window', def: 30, min: 1, max: 365, unit: '天' },
  // 邀请风控聚集阈值：同一 IP 在窗口期内注册多少个带码新号就进「邀请增长 · 风控关联」视图。
  // **另立一个 flag id 而不是复用 'referral' 的 payload**：当初是为躲 number 分支的整块覆盖写
  // （已于 2026-08-18 改成 mergeFeatureFlagPayload），现在保持分开只是因为一个 flag 一个数更清楚。
  // 区间与默认值从 routes/adminReferral.ts 引用，保证「这里能改的范围」与「视图判定用的范围」同源。
  // 公理 5：这只是预警线——超阈值只进视图，关系照常绑定、注册照常放行，本页没有任何封禁动作。
  {
    id: REFERRAL_RISK_FLAG, label: '邀请风控聚集阈值',
    desc: '同一 IP 在所选窗口内注册多少个带码新号就列入风控视图（只预警不阻断：关系照常绑定、注册照常放行）',
    compliance: false, kind: 'number', payloadKey: REFERRAL_RISK_PAYLOAD_KEY,
    def: REFERRAL_RISK_DEF, min: REFERRAL_RISK_MIN, max: REFERRAL_RISK_MAX, unit: '个新号/IP',
  },
  // 代理分销总开关（2026-09-02）。**默认关**：开始给渠道计提是商务决策，不该因为代码上线就自动发生。
  // 常量与判定同源（services/commission.ts），后台能拨的开关就是计提时读的那一个。
  {
    id: DISTRIBUTION_FLAG, label: '代理分销计提',
    desc: '关闭即完全不计提（佣金只发后台登记的签约代理，普通邀请人无佣金）。开启后**不追溯历史订单**，只对此后成交的单计提；`suspended` 状态的代理**不计提**（不是延后计提，解除暂停也不会补算）',
    compliance: false, kind: 'toggle', defaultEnabled: false,
  },
  // 冻结期：计提后先 pending，过期且订单未退款才转 confirmed（可结算）。0 = 不冻结，须运营显式配。
  {
    id: DISTRIBUTION_HOLD_FLAG, label: '佣金冻结期',
    desc: '佣金计提后冻结多少天才可结算（退款观察窗）。冻结期内退款直接冲销，不留应付；已结算后退款另落一条负额追回行，下一张结算单净额抵扣',
    compliance: false, kind: 'number', payloadKey: DISTRIBUTION_HOLD_KEY,
    def: DISTRIBUTION_HOLD_DEF, min: DISTRIBUTION_HOLD_MIN, max: DISTRIBUTION_HOLD_MAX, unit: '天',
  },
  {
    id: PUBLIC_LAUNCH_MONITOR_FLAG,
    label: '正式开放增长监控',
    desc: '只在产品已对外开放或开始投放后开启；开启后连续 72 小时无新注册才告警',
    compliance: false,
    kind: 'toggle',
    defaultEnabled: false,
  },
  // 监控告警阈值（监控大盘二期）：注册表在 services/alertConfig.ts，默认值=压测方案 §7 口径。
  // 值经 /api/metrics 的 junshi_alert_config 指标喂给 Prometheus 告警规则，改动 ≤75s 生效（60s 缓存 + 一个抓取周期）。
  ...ALERT_CONFIG_DEFS.map((d): FlagDef => ({
    id: d.id, label: `告警 · ${d.label}`,
    desc: `${d.desc}（默认 ${d.def}${d.unit}；后台改完约 1 分钟内生效，无需发版）`,
    compliance: false, kind: 'number', payloadKey: 'value', def: d.def, min: d.min, max: d.max, unit: d.unit,
  })),
];

// 把 service 抛出的 {statusCode, code} 错误统一回成 HTTP 响应。
function sendErr(reply: import('fastify').FastifyReply, e: unknown, fallback = 400) {
  const err = e as { statusCode?: number; code?: string; message?: string; daysLost?: number | null };
  return reply.code(err.statusCode ?? fallback).send({
    error: err.message ?? '操作失败',
    code: err.code,
    ...(err.daysLost !== undefined ? { daysLost: err.daysLost } : {}),
  });
}

// 操作者可见/可编辑的 agent → 角色映射；超管返回 null（=全部可编辑）。用于列表过滤与 canEdit。
async function agentRoleMap(actor: AdminActor): Promise<Map<string, string> | null> {
  if (isSuperActor(actor)) return null;
  const accId = actorAccountId(actor);
  if (!accId) return new Map();
  const rows = await prisma.agentCollaborator.findMany({ where: { accountId: accId }, select: { agentKey: true, role: true } });
  return new Map(rows.map((r) => [r.agentKey, r.role]));
}

// 仅 owner/master/legacy 超管可执行（账户管理、新建 agent）。
function requireSuper(actor: AdminActor): void {
  if (!isSuperActor(actor)) throw Object.assign(new Error('需要 owner 权限'), { statusCode: 403, code: 'OWNER_ONLY' });
}

// 操作者展示名（写进审计 payload.by，便于多运营溯源）。
function actorName(actor: AdminActor): string {
  return actor.kind === 'account' ? actor.username : actor.kind === 'master' ? '主密钥' : '管理员';
}

// 组装某 agent 的版本历史视图（解析 createdBy → username，标注当前已发布版本）。
async function versionListView(agentKey: string): Promise<AgentVersionListView> {
  const agent = await prisma.agent.findUnique({ where: { key: agentKey }, select: { publishedVersionId: true, draftDirty: true } });
  const versions = await listVersions(agentKey);
  const byIds = [...new Set(versions.map((v) => v.createdBy).filter((x): x is string => !!x))];
  const accounts = byIds.length ? await prisma.adminAccount.findMany({ where: { id: { in: byIds } }, select: { id: true, username: true } }) : [];
  const nameMap = new Map(accounts.map((a) => [a.id, a.username]));
  return {
    agentKey,
    publishedVersionId: agent?.publishedVersionId ?? null,
    draftDirty: agent?.draftDirty ?? false,
    versions: versions.map((v): AgentVersionItem => ({
      id: v.id, version: v.version, status: v.status as AgentVersionItem['status'],
      label: v.label, changeSummary: v.changeSummary,
      billing: v.billing as AgentVersionItem['billing'], price: v.price, billingRatio: v.billingRatio,
      isPublished: v.id === agent?.publishedVersionId,
      createdBy: v.createdBy ? nameMap.get(v.createdBy) ?? null : null,
      createdAt: isoSecond(v.createdAt),
      publishedAt: v.publishedAt ? isoSecond(v.publishedAt) : null,
    })),
  };
}

// operator 的 agent 归属 = AgentCollaborator(role=editor) 集合。整体替换为给定 agentKeys。
async function syncCollaborators(accountId: string, agentKeys: string[]): Promise<void> {
  const keys = [...new Set((agentKeys ?? []).filter((k) => typeof k === 'string' && k.trim()))];
  const existing = keys.length ? await prisma.agent.findMany({ where: { key: { in: keys } }, select: { key: true } }) : [];
  const valid = existing.map((e) => e.key);
  await prisma.$transaction([
    prisma.agentCollaborator.deleteMany({ where: { accountId } }),
    ...valid.map((key) => prisma.agentCollaborator.create({ data: { accountId, agentKey: key, role: 'editor' } })),
  ]);
}

// 列出某账户负责的 agentKeys（用于账户列表回显）。
async function collaboratorKeysByAccount(): Promise<Map<string, string[]>> {
  const rows = await prisma.agentCollaborator.findMany({ select: { accountId: true, agentKey: true } });
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const arr = map.get(r.accountId) ?? [];
    arr.push(r.agentKey);
    map.set(r.accountId, arr);
  }
  return map;
}

// 沙盒被测目标：'draft'=草稿 | {versionId}=某历史版本 | 其它（'published'/未传）=已发布版本。
function sandboxTarget(t?: SandboxTarget): 'draft' | { versionId: string } | undefined {
  if (t === 'draft') return 'draft';
  if (t && typeof t === 'object' && t.versionId) return { versionId: t.versionId };
  return undefined;
}

// 沙盒展示用的 provider/model（近似运行时实际路由）。
async function sandboxProviderInfo(eff: {
  providerMode: string; apiBaseUrl: string | null; apiKey: string | null; apiModel: string | null; difyBaseUrl: string | null; difyApiKey: string | null;
}): Promise<{ provider: string; model: string }> {
  if (eff.providerMode === 'dify' && eff.difyBaseUrl && eff.difyApiKey) return { provider: 'dify', model: 'dify' };
  if (eff.providerMode === 'openai' && eff.apiBaseUrl && eff.apiKey) {
    const cfg = await getAiConfig();
    return { provider: 'openai', model: eff.apiModel || cfg.model };
  }
  const cfg = await getAiConfig();
  const ep = effectiveProvider(cfg);
  return { provider: ep, model: ep === 'mock' ? 'template' : cfg.model };
}

// 评测：从 set/case/run 反查 agentKey（用于无 :key 路由的按 agent 授权）。
async function agentKeyOfSet(setId: string): Promise<string | null> {
  const s = await prisma.evalSet.findUnique({ where: { id: setId }, select: { agentKey: true } });
  return s?.agentKey ?? null;
}
async function agentKeyOfCase(caseId: string): Promise<string | null> {
  const c = await prisma.evalCase.findUnique({ where: { id: caseId }, select: { set: { select: { agentKey: true } } } });
  return c?.set.agentKey ?? null;
}
// StartEvalRun 的 target → PreviewTarget + 展示标签。
async function evalTargetAndLabel(t?: SandboxTarget): Promise<{ target?: 'draft' | { versionId: string }; label: string }> {
  if (t === 'draft') return { target: 'draft', label: '草稿' };
  if (t && typeof t === 'object' && t.versionId) {
    const v = await prisma.agentVersion.findUnique({ where: { id: t.versionId }, select: { version: true } });
    return { target: { versionId: t.versionId }, label: v ? `v${v.version}` : '指定版本' };
  }
  return { target: undefined, label: '已发布' };
}

const BILLINGS: AgentBilling[] = ['free', 'unlock', 'metered'];
function normalizeBilling(b: unknown): AgentBilling {
  return BILLINGS.includes(b as AgentBilling) ? (b as AgentBilling) : 'free';
}
const AGENT_TYPES = ['general', 'advisory', 'creative', 'custom'] as const;
function normalizeAgentType(type: unknown): typeof AGENT_TYPES[number] {
  return AGENT_TYPES.includes(type as typeof AGENT_TYPES[number]) ? type as typeof AGENT_TYPES[number] : 'custom';
}

const PROVIDER_MODES: AgentProviderMode[] = ['inherit', 'openai', 'dify'];

// 库 skillsConfig → 规范化 SkillsConfig。tools 保留所有非空字符串（内置名或自定义工具 key）；
// 失效/已删的 key 运行时解析自动跳过，不在此处硬卡（解耦 DB）。
function normalizeSkills(raw: unknown): SkillsConfig {
  const s = (raw as Partial<SkillsConfig> | null) ?? null;
  const tools = Array.isArray(s?.tools) ? [...new Set(s!.tools.filter((t): t is string => typeof t === 'string' && !!t.trim()))] : [];
  return { enabled: !!s?.enabled, tools };
}

// 库行 → 脱敏的接入视图（不回明文 key）。
function runtimeView(a: {
  providerMode: string; apiBaseUrl: string | null; apiModel: string | null; apiTemperature: number | null; apiKey: string | null;
  difyBaseUrl: string | null; difyApiKey: string | null; difyInputs: unknown; skillsConfig: unknown;
}): AgentRuntimeView {
  return {
    providerMode: (PROVIDER_MODES.includes(a.providerMode as AgentProviderMode) ? a.providerMode : 'inherit') as AgentProviderMode,
    apiBaseUrl: a.apiBaseUrl ?? '',
    apiModel: a.apiModel ?? '',
    apiTemperature: a.apiTemperature ?? null,
    hasApiKey: !!(a.apiKey && a.apiKey.trim()),
    difyBaseUrl: a.difyBaseUrl ?? '',
    hasDifyKey: !!(a.difyApiKey && a.difyApiKey.trim()),
    difyInputs: (a.difyInputs as Record<string, string> | null) ?? {},
    skills: normalizeSkills(a.skillsConfig),
  };
}

// 接入更新入参 → Prisma 写入字段。key 仅在显式传入时更新（空串=清空、undefined=不动，避免脱敏回显覆盖真实 key）。
function runtimeData(rt?: AgentRuntimeUpdate): Prisma.AgentUpdateInput {
  if (!rt) return {};
  const d: Prisma.AgentUpdateInput = {};
  if (rt.providerMode !== undefined) d.providerMode = PROVIDER_MODES.includes(rt.providerMode) ? rt.providerMode : 'inherit';
  if (rt.apiBaseUrl !== undefined) d.apiBaseUrl = rt.apiBaseUrl.trim() || null;
  if (rt.apiModel !== undefined) d.apiModel = rt.apiModel.trim() || null;
  if (rt.apiTemperature !== undefined) d.apiTemperature = rt.apiTemperature; // P2-7：null=清空（跟随全局）
  if (rt.apiKey !== undefined) d.apiKey = rt.apiKey ? encryptSecret(rt.apiKey) : null;
  if (rt.difyBaseUrl !== undefined) d.difyBaseUrl = rt.difyBaseUrl.trim() || null;
  if (rt.difyApiKey !== undefined) d.difyApiKey = rt.difyApiKey ? encryptSecret(rt.difyApiKey) : null;
  if (rt.difyInputs !== undefined) d.difyInputs = (rt.difyInputs ?? {}) as Prisma.InputJsonValue;
  if (rt.skills !== undefined) d.skillsConfig = normalizeSkills(rt.skills) as unknown as Prisma.InputJsonValue;
  return d;
}

export async function adminRoutes(app: FastifyInstance) {
  // 鉴权：拦截本插件内全部 /admin/* 路由（adminRoutes 为独立封装上下文，不影响其它路由）。
  app.addHook('preHandler', requireAdmin);

  // 运营方案参谋团对话的模型用量（按开通汇总，供定价；docs/OPS_PLAN_SEGMENT5_CONTRACT.md §10）。
  app.get<{ Params: { id: string } }>('/admin/ops-plan/grants/:id/chat-usage', async (req) => opsChatUsage(req.params.id));

  // —— 知识库视图 + 存量维度体检/重嵌（嵌入来源变更后存量会维度不匹配、向量召回静默失效）——
  app.get('/admin/knowledge', async () => knowledgeView());
  app.post('/admin/knowledge/reembed', async () => {
    const r = await reembedAll();
    await recordAudit({ action: 'admin.knowledge.reembed', payload: { chunks: r.chunks, memories: r.memories, dim: r.dim } });
    return r;
  });

  // —— 检索调试台：对某用户跑真实检索，看命中 / 融合分 / rerank 前后 / 记忆召回 / 最终注入上下文 ——
  app.post<{ Body: { userId?: string; query?: string; agentKey?: string } }>('/admin/retrieval-test', async (req, reply) => {
    const userId = (req.body?.userId || '').trim();
    const query = (req.body?.query || '').trim();
    if (!userId || !query) return reply.code(400).send({ error: '缺少 userId 或 query' });
    const result = await retrievalDebug(userId, query, (req.body?.agentKey || '').trim() || undefined);
    if (!result) return reply.code(404).send({ error: '用户不存在' });
    return result;
  });

  // —— 端点池实时健康态（只读）——
  // 谁在冷却、几点恢复。**改分流模式请走 `PUT /admin/ai-routes/chat`**：
  // 分流是 chat 路由的属性，此前写 `AiSetting.routingMode` 再投影，那是拷贝式生效的最后一处残留。
  app.get('/admin/ai-routing', async () => poolStatus());

  // 方言目录（后台下拉 + 「确认固化」用）。代码常量，运营只选不改。
  app.get('/admin/ai-dialects', async () => ({ dialects: DIALECTS }));

  /* ── 归一化接入配置：后台直接读写四张表（三期收尾）──────────────────────
   * 此前后台写旧表、V2 靠投影，三笔债一笔没收。现在这组接口是唯一写路径：
   * 「生效」＝改 primary 指针（没有拷贝）、换 key 改凭证一处（不再复制 N 份）、
   * 每个用途一条路由（辅助档终于能在后台配）。 */
  app.get('/admin/ai-v2', async () => v2View());

  app.post<{ Body: AiEndpointUpsert }>('/admin/ai-endpoints', async (req, reply) => {
    const b = req.body;
    if (!b?.label?.trim() || !b.provider) return reply.code(400).send({ error: '缺少展示名或协议' });
    const draft = await draftFromEndpointUpsert(b);
    const issues = await checkEndpoint(draft);
    if (hasBlocking(issues)) return reply.code(409).send({ error: blockingMessage(issues), code: 'AI_CONFIG_INVALID', issues });
    const id = await createEndpoint(b);
    await recordAudit({ action: 'admin.ai.endpoint.add', payload: { id, provider: b.provider, model: b.model ?? '' } });
    return { id, issues };
  });

  app.patch<{ Params: { id: string }; Body: AiEndpointUpsert }>('/admin/ai-endpoints/:id', async (req, reply) => {
    const draft = await draftFromEndpointUpsert(req.body ?? ({} as AiEndpointUpsert), req.params.id);
    const issues = [...await checkEndpoint(draft), ...await checkEndpointRoutes(req.params.id, draft)];
    if (hasBlocking(issues)) return reply.code(409).send({ error: blockingMessage(issues), code: 'AI_CONFIG_INVALID', issues });
    if (!(await updateEndpoint(req.params.id, req.body ?? {}))) return reply.code(404).send({ error: '接入点不存在' });
    await recordAudit({ action: 'admin.ai.endpoint.update', payload: { id: req.params.id } });
    return { ok: true, issues };
  });

  app.delete<{ Params: { id: string } }>('/admin/ai-endpoints/:id', async (req, reply) => {
    const r = await deleteEndpoint(req.params.id);
    if (!r.ok) return reply.code(409).send({ error: r.reason });
    await recordAudit({ action: 'admin.ai.endpoint.delete', payload: { id: req.params.id } });
    return { ok: true };
  });

  // 换 key 的唯一入口：改这一条，它下面所有端点一起生效。
  app.patch<{ Params: { id: string }; Body: { label?: string; vendor?: string; apiKey?: string } }>(
    '/admin/ai-credentials/:id',
    async (req, reply) => {
      const result = await updateCredential(req.params.id, req.body ?? {});
      if (!result.ok) {
        return reply.code(result.reason === '凭证不存在' ? 404 : 400).send({ error: result.reason });
      }
      await recordAudit({ action: 'admin.ai.credential.update', payload: { id: req.params.id, rotated: !!req.body?.apiKey } });
      return { ok: true };
    },
  );

  app.put<{ Params: { purpose: string }; Body: AiRouteUpsert }>('/admin/ai-routes/:purpose', async (req, reply) => {
    const purpose = req.params.purpose as AiPurpose;
    if (!PURPOSES.includes(purpose)) return reply.code(400).send({ error: `未知用途 ${purpose}` });
    const issues = await checkRoutePurpose(purpose, req.body ?? {});
    if (hasBlocking(issues)) return reply.code(409).send({ error: blockingMessage(issues), code: 'AI_CONFIG_INVALID', issues });
    await saveRoute(purpose, req.body ?? {});
    await recordAudit({ action: 'admin.ai.route.update', payload: { purpose, mode: req.body?.mode ?? '' } });
    return { ok: true, issues };
  });

  // 「设为生效」＝把某用途的 primary 指针指过去。没有任何字段拷贝。
  app.post<{ Params: { purpose: string; id: string } }>('/admin/ai-routes/:purpose/primary/:id', async (req, reply) => {
    const purpose = req.params.purpose as AiPurpose;
    if (!PURPOSES.includes(purpose)) return reply.code(400).send({ error: `未知用途 ${purpose}` });
    // 资源不存在仍保持 404；不要让关系校验先把它改写成 409，客户端依赖这层语义。
    if (!await prisma.aiEndpoint.findUnique({ where: { id: req.params.id }, select: { id: true } })) {
      return reply.code(404).send({ error: '接入点不存在' });
    }
    const issues = await checkPrimaryPurpose(purpose, req.params.id);
    if (hasBlocking(issues)) return reply.code(409).send({ error: blockingMessage(issues), code: 'AI_CONFIG_INVALID', issues });
    if (!(await setPrimary(purpose, req.params.id))) return reply.code(404).send({ error: '接入点不存在' });
    await recordAudit({ action: 'admin.ai.route.primary', payload: { purpose, id: req.params.id } });
    return { ok: true, issues };
  });

  // 入池 / 出池 ＝ chat 路由的成员增删。
  app.post<{ Params: { id: string }; Body: { inPool: boolean } }>('/admin/ai-endpoints/:id/pool', async (req, reply) => {
    const inPool = !!req.body?.inPool;
    const issues = await checkPoolMembershipPurpose(req.params.id, inPool);
    if (hasBlocking(issues)) return reply.code(409).send({ error: blockingMessage(issues), code: 'AI_CONFIG_INVALID', issues });
    const r = await setPoolMembership(req.params.id, inPool);
    if (!r.ok) return reply.code(409).send({ error: r.reason });
    await recordAudit({ action: 'admin.ai.route.pool', payload: { id: req.params.id, inPool } });
    return { ok: true, issues };
  });

  // 归一化配置（三期）就绪状态：迁移跑没跑、各用途路由长什么样、有没有待确认的凭证。
  // 首次生产迁移与发布验收必须看这里；ready=false 时运行时虽会回落旧快照，但后台新写只进 V2。
  app.get('/admin/ai-v2-status', async () => v2Status());

  // 探活：用「添加/编辑端点表单」的字段直测。`endpointId` 传入且 key 留空则取该端点凭证里的 key。
  // 必带 poolBypass —— 测的必须是被测端点本身，不能被端点池改写（见 aiConfig 里的长注释）。
  app.post<{ Body: AiEndpointTest }>('/admin/ai-endpoints/test', async (req) => {
    return pingModel(await mergedTestConfig(req.body ?? ({} as AiEndpointTest)));
  });

  // 深度检测：按项跑（连通性 / 模型范围 / thinking 写法 / 工具 / 流式 / 长输出 / 嵌入 / 重排）。
  // 结果**直接写端点表并回填能力标记**——探活说「这个模型不支持思考」，校验器下一秒就开始拦截。
  app.post<{ Params: { id: string }; Body: { kinds?: ProbeKind[] } }>('/admin/ai-endpoints/:id/probe', async (req, reply) => {
    const asked = req.body?.kinds?.length ? req.body.kinds : (['connectivity'] as ProbeKind[]);
    const kinds = asked.filter((k) => ALL_PROBES.includes(k));
    if (!kinds.length) return reply.code(400).send({ error: '没有可执行的检测项' });
    const outcome = await probeEndpointById(req.params.id, kinds, now());
    if (!outcome) return reply.code(404).send({ error: '接入点不存在' });
    await recordAudit({ action: 'admin.ai.endpoint.probe', payload: { id: req.params.id, kinds: kinds.join(','), ok: outcome.ok } });
    return outcome;
  });

  // agent 可勾选的工具（内置 + 启用的自定义工具）。
  app.get('/admin/skill-tools', async (): Promise<SkillToolMeta[]> => selectableMeta());

  // P2-10：per-tool 运行观测（成功率/错误率/延迟），可选按 agentKey + 天数过滤。
  app.get<{ Querystring: { agentKey?: string; days?: string } }>('/admin/tool-stats', async (req): Promise<ToolStatsView> => {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    const stats = await aggregateToolStats({ agentKey: req.query.agentKey, days });
    return { sinceDays: days, stats };
  });

  // P2-10：单工具试跑（运营配置后验证工具真能执行）。
  app.post<{ Params: { key: string; name: string }; Body: { args?: Record<string, unknown> } }>('/admin/agents/:key/tools/:name/dry-run', async (req, reply): Promise<AgentToolDryRunResult | void> => {
    try { await requireAgentAccess(actorOf(req), req.params.key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    return dryRunTool(req.params.key, req.params.name, req.body?.args ?? {});
  });

  // —— 技能库：运营自助管理的自定义 HTTP 工具 CRUD ——
  app.get('/admin/skill-tools/custom', async (): Promise<SkillToolDef[]> => listDefs());
  app.post<{ Body: SkillToolUpsert }>('/admin/skill-tools/custom', async (req, reply): Promise<SkillToolDef | void> => {
    try {
      const def = await createTool(req.body ?? ({} as SkillToolUpsert));
      await recordAudit({ action: 'admin.skilltool.create', payload: { key: def.key } });
      return def;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.patch<{ Params: { id: string }; Body: SkillToolUpsert }>('/admin/skill-tools/custom/:id', async (req, reply): Promise<SkillToolDef | void> => {
    try {
      const def = await updateTool(req.params.id, req.body ?? ({} as SkillToolUpsert));
      if (!def) return reply.code(404).send({ error: 'not found' });
      await recordAudit({ action: 'admin.skilltool.update', payload: { id: req.params.id, key: def.key } });
      return def;
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });
  app.delete<{ Params: { id: string } }>('/admin/skill-tools/custom/:id', async (req, reply): Promise<{ ok: boolean } | void> => {
    const ok = await deleteTool(req.params.id);
    if (!ok) return reply.code(404).send({ error: 'not found' });
    await recordAudit({ action: 'admin.skilltool.delete', payload: { id: req.params.id } });
    return { ok: true };
  });

  // —— 概览看板 ——
  app.get<{ Querystring: { days?: string; from?: string; to?: string } }>('/admin/overview', async (req) => {
    const at = now();
    const today = dayStart(at); // Asia/Shanghai 当日 00:00 对应的 UTC 瞬时
    const range = parseAdminRange(req.query, 7);
    const span = range.toExclusive.getTime() - range.from.getTime();
    const previousFrom = new Date(range.from.getTime() - span);
    const previousTo = range.from;
    // 环比：所选区间 vs 前一等长区间；前期为 0 或无数据 → null（前端显示「—」，绝不硬编码箭头）。
    const pct = (a: number, b: number): number | null => (b > 0 ? Math.round(((a - b) / b) * 100) : null);
    const sumSpent = (r: { _sum: { delta: number | null } }) => Math.abs(r._sum.delta ?? 0); // delta<0 的绝对值和
    const [
      tenants, users, deliverables, sessions, agents, activeToday, recentAudits,
      usersInRange, usersPrevious, delivInRange, delivPrevious, spentTotal, spentInRange, spentPrevious,
      activeInRange, activePrevious, costInRange, costPrevious,
    ] = await Promise.all([
      prisma.tenant.count(),
      prisma.user.count(),
      prisma.deliverable.count(),
      prisma.session.count(),
      prisma.agent.count({ where: { enabled: true } }),
      prisma.session.findMany({ where: { updatedAt: { gte: today } }, select: { userId: true }, distinct: ['userId'] }),
      prisma.auditLog.findMany({ orderBy: { createdAt: 'desc' }, take: 4 }),
      prisma.user.count({ where: { createdAt: { gte: range.from, lt: range.toExclusive } } }),
      prisma.user.count({ where: { createdAt: { gte: previousFrom, lt: previousTo } } }),
      prisma.deliverable.count({ where: { createdAt: { gte: range.from, lt: range.toExclusive } } }),
      prisma.deliverable.count({ where: { createdAt: { gte: previousFrom, lt: previousTo } } }),
      prisma.creditLedger.aggregate({ where: { delta: { lt: 0 } }, _sum: { delta: true } }),
      prisma.creditLedger.aggregate({ where: { delta: { lt: 0 }, createdAt: { gte: range.from, lt: range.toExclusive } }, _sum: { delta: true } }),
      prisma.creditLedger.aggregate({ where: { delta: { lt: 0 }, createdAt: { gte: previousFrom, lt: previousTo } }, _sum: { delta: true } }),
      prisma.session.findMany({ where: { updatedAt: { gte: range.from, lt: range.toExclusive } }, select: { userId: true }, distinct: ['userId'] }),
      prisma.session.findMany({ where: { updatedAt: { gte: previousFrom, lt: previousTo } }, select: { userId: true }, distinct: ['userId'] }),
      prisma.tokenUsage.aggregate({ where: { createdAt: { gte: range.from, lt: range.toExclusive } }, _sum: { costMicros: true } }),
      prisma.tokenUsage.aggregate({ where: { createdAt: { gte: previousFrom, lt: previousTo } }, _sum: { costMicros: true } }),
    ]);
    const spent = sumSpent(spentTotal);
    const rangeCostMicros = costInRange._sum.costMicros ?? 0;
    return {
      range: range.view,
      stats: [
        { t: '区间新增用户', v: String(usersInRange), deltaPct: pct(usersInRange, usersPrevious), sub: `累计 ${users} · ${tenants} 个租户` },
        { t: '区间活跃用户', v: String(activeInRange.length), deltaPct: pct(activeInRange.length, activePrevious.length), sub: `今日 ${activeToday.length} · 累计 ${sessions} 个会话` },
        { t: '区间产出成果', v: String(delivInRange), deltaPct: pct(delivInRange, delivPrevious), sub: `累计 ${deliverables} · ${agents} 个功能上架` },
        { t: '区间钻石消耗', v: String(sumSpent(spentInRange)), deltaPct: pct(sumSpent(spentInRange), sumSpent(spentPrevious)), sub: `累计 ${spent}` },
        { t: '区间 Token 成本', v: (rangeCostMicros / 1e6).toFixed(2), deltaPct: pct(rangeCostMicros, costPrevious._sum.costMicros ?? 0), sub: `${range.view.days} 天 · 元` },
      ],
      live: { tenants, deliverables, sessions, agents },
      feed: recentAudits.length
        ? recentAudits.map((a) => ({ icon: auditIcon(a.action), t: auditLabel(a.action), m: String(a.action), v: isoSecond(a.createdAt).replace('T', ' ').replace('Z', '') }))
        : [{ icon: 'alert', t: '暂无审计事件', m: '用户产生操作后会自动写入审计日志', v: '-' }],
    };
  });

  // —— 只读看板：项目 / 报告（跨租户运营视图，纯读不改；知识库看板见 /admin/knowledge）——
  app.get<{ Querystring: { limit?: string } }>('/admin/projects', async (req): Promise<AdminProjectItem[]> => {
    const take = Math.min(200, Math.max(1, Number(req.query.limit ?? 100)));
    const rows = await prisma.project.findMany({
      orderBy: { updatedAt: 'desc' }, take,
      include: { tenant: { select: { name: true } }, _count: { select: { sessions: true, reports: true, knowledge: true } } },
    });
    return rows.map((p) => ({
      id: p.id, name: p.name, tenantName: p.tenant?.name ?? '', status: p.status,
      sessions: p._count.sessions, reports: p._count.reports, knowledge: p._count.knowledge,
      updatedAt: p.updatedAt.toISOString(),
    }));
  });

  app.get<{ Querystring: { limit?: string } }>('/admin/reports', async (req): Promise<AdminReportItem[]> => {
    const take = Math.min(200, Math.max(1, Number(req.query.limit ?? 100)));
    const rows = await prisma.reportDoc.findMany({
      orderBy: { updatedAt: 'desc' }, take,
      include: { tenant: { select: { name: true } }, agent: { select: { name: true } } },
    });
    return rows.map((r) => ({
      id: r.id, title: r.title, type: r.type, tenantName: r.tenant?.name ?? '',
      agentName: r.agent?.name ?? null, currentVersion: r.currentVersion, updatedAt: r.updatedAt.toISOString(),
    }));
  });

  // —— 会话工作台：跨用户检索、状态筛选与消息/生成/调用链详情（只读）——
  app.get<{ Querystring: {
    days?: string; from?: string; to?: string; q?: string; status?: string; agentKey?: string; page?: string; pageSize?: string;
  } }>('/admin/sessions', async (req): Promise<AdminSessionListView> => {
    const range = parseAdminRange(req.query, 30);
    return listAdminSessions({
      ...range,
      range: range.view,
      q: req.query.q,
      status: req.query.status,
      agentKey: req.query.agentKey,
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.pageSize) || 30,
    });
  });
  app.get<{ Params: { id: string }; Querystring: { before?: string; limit?: string } }>(
    '/admin/sessions/:id',
    async (req, reply): Promise<AdminSessionDetail | void> => {
      const detail = await getAdminSession(req.params.id, req.query.before, Number(req.query.limit) || 80);
      if (!detail) return reply.code(404).send({ error: '会话不存在' });
      return detail;
    },
  );

  // —— 用户管理：小程序注册用户、账号来源、会话/成果/算力概览 ——
  app.get('/admin/users', async (): Promise<AdminUserItem[]> => {
    return buildAdminUsers();
  });

  // 单用户详情 + 智能体开通管理（运营决定「给哪个用户开通哪个智能体」）
  app.get<{ Params: { id: string } }>('/admin/users/:id', async (req, reply): Promise<AdminUserDetail | void> => {
    const users = await buildAdminUsers();
    const user = users.find((u) => u.id === req.params.id);
    if (!user) return reply.code(404).send({ error: 'user not found' });
    const [agents, owned] = await Promise.all([
      prisma.agent.findMany({ where: { billing: 'unlock' }, orderBy: { sort: 'asc' } }),
      prisma.userAgent.findMany({ where: { userId: req.params.id } }),
    ]);
    const ownedMap = new Map(owned.map((o) => [o.agentKey, o]));
    const rows: AdminUserAgentRow[] = agents.map((a) => {
      const row = ownedMap.get(a.key);
      return {
        key: a.key, name: a.name, role: a.role, icon: a.icon,
        billing: a.billing as AgentBilling, price: a.price,
        owned: !!row, source: row?.source ?? null,
        grantedAt: row ? isoSecond(row.createdAt) : null,
      };
    });
    return { user, agents: rows };
  });

  // 后台为用户开通智能体（免费开通，记 admin_grant）
  app.post<{ Params: { id: string }; Body: { agentKey: string } }>('/admin/users/:id/agents', async (req, reply) => {
    const agentKey = (req.body?.agentKey ?? '').trim();
    const [user, agent] = await Promise.all([
      prisma.user.findUnique({ where: { id: req.params.id } }),
      agentKey ? prisma.agent.findUnique({ where: { key: agentKey } }) : null,
    ]);
    if (!user) return reply.code(404).send({ error: 'user not found' });
    if (!agent) return reply.code(404).send({ error: 'agent not found' });
    await prisma.userAgent.upsert({
      where: { userId_agentKey: { userId: user.id, agentKey } },
      update: {},
      create: { userId: user.id, agentKey, source: 'admin_grant', pricePaid: 0 },
    });
    await recordAudit({
      tenantId: user.tenantId, userId: user.id,
      action: 'admin.user.agent.grant', payload: { agentKey, agentName: agent.name },
    });
    return { ok: true };
  });

  // 后台取消用户的智能体开通
  app.delete<{ Params: { id: string; key: string } }>('/admin/users/:id/agents/:key', async (req) => {
    await prisma.userAgent.deleteMany({ where: { userId: req.params.id, agentKey: req.params.key } });
    const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { tenantId: true } });
    await recordAudit({
      tenantId: user?.tenantId ?? undefined, userId: req.params.id,
      action: 'admin.user.agent.revoke', payload: { agentKey: req.params.key },
    });
    return { ok: true };
  });

  // 附身登录（impersonation，owner-only）：为目标用户签发短时（2h）登录态 token，
  // 运营凭 H5 链接（?imp_token=…）以其身份登入排查线上问题。配 APP_JWT_SECRET → 2h JWT（带 imp 标记，
  // 便于事后从 token 辨认是谁附身）；未配 → 返回明文 userId（与现状安全水位一致，不额外劣化）。全程留审计。
  app.post<{ Params: { id: string } }>('/admin/users/:id/impersonate', async (req, reply): Promise<AdminImpersonateResult | void> => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, tenantId: true, identityTokenVersion: true } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    const by = actorName(actor);
    const IMP_TTL_SEC = 2 * 60 * 60; // 附身 token 有效期 2 小时（够排查，又短到降低泄漏风险）
    const enabled = jwtEnabled();
    const ttlSec = enabled ? IMP_TTL_SEC : null; // 明文口径下 token 不过期，如实记 null
    await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'admin.user.impersonate', payload: { actor: by, ttlSec } });
    if (enabled) {
      const token = signUserToken(user.id, { ttlSec: IMP_TTL_SEC, extra: { imp: by, iv: user.identityTokenVersion } });
      return { token, expiresAt: new Date(Date.now() + IMP_TTL_SEC * 1000).toISOString() };
    }
    return { token: user.id, expiresAt: null, warning: '未配置 APP_JWT_SECRET，token 为明文 userId 且不会过期' };
  });

  // —— S1：单用户用量下钻（额度 / 套餐 / token 聚合 / 钻石 / 支付 / 开通归因）纯读 ——
  app.get<{ Params: { id: string }; Querystring: { days?: string } }>('/admin/users/:id/usage', async (req, reply): Promise<AdminUserUsage | void> => {
    const userId = req.params.id;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { plan: { select: { name: true } } } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days ?? 30)) || 30));
    const since = new Date(now().getTime() - days * 864e5);

    // 额度：先判钱包是否存在（null=无钱包），存在才复用 getQuotaState（会做惰性月度重置）。
    const wallet0 = await prisma.tokenWallet.findUnique({ where: { userId }, select: { periodKey: true } });
    let quota: AdminUserUsage['quota'] = null;
    if (wallet0) {
      const st = await getQuotaState(userId);
      const w1 = await prisma.tokenWallet.findUnique({ where: { userId }, select: { periodKey: true } });
      quota = { limit: st.quota, used: st.used, remaining: st.balance, unlimited: st.unlimited, periodKey: w1?.periodKey ?? wallet0.periodKey };
    }

    const [ps, subscription] = await Promise.all([
      getPlanStatus(userId),
      prisma.subscriptionContract.findFirst({ where: { userId, status: { in: ['pending', 'active', 'cancel_pending', 'failed'] } }, orderBy: { createdAt: 'desc' } }),
    ]);
    const subscriptionPlan = subscription ? await prisma.plan.findUnique({ where: { id: subscription.planId }, select: { name: true } }) : null;
    const plan: AdminUserUsage['plan'] = {
      planName: user.plan?.name ?? null,
      expiresAt: ps.expiresAt,
      daysLeft: ps.daysRemaining,
      status: !user.plan ? 'none' : ps.expired ? 'expired' : 'active',
      subscription: subscription ? { id: subscription.id, status: subscription.status as 'pending' | 'active' | 'cancel_pending' | 'cancelled' | 'failed', nextBillingAt: subscription.nextBillingAt?.toISOString() ?? null, planName: subscriptionPlan?.name ?? '方案' } : null,
    };

    const tokenWhere = { userId, createdAt: { gte: since } };
    const [totalAgg, modelGroups, agentGroups, dayRows, credits, payments, activations] = await Promise.all([
      prisma.tokenUsage.aggregate({ where: tokenWhere, _sum: { inputTokens: true, outputTokens: true, totalTokens: true, costMicros: true }, _count: { _all: true } }),
      prisma.tokenUsage.groupBy({ by: ['model'], where: tokenWhere, _sum: { totalTokens: true, costMicros: true }, _count: { _all: true }, orderBy: { _sum: { totalTokens: 'desc' } }, take: 20 }),
      prisma.tokenUsage.groupBy({ by: ['agentKey'], where: tokenWhere, _sum: { totalTokens: true, costMicros: true }, _count: { _all: true }, orderBy: { _sum: { totalTokens: 'desc' } }, take: 20 }),
      // byDay：Asia/Shanghai 日历日键（列为 UTC naive → 先按 UTC 解释再转上海，与 clock.dateKey 一致）。
      prisma.$queryRaw<{ day: string; total: bigint | number }[]>`
        SELECT to_char((("createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai')::date, 'YYYY-MM-DD') AS day,
               COALESCE(SUM("totalTokens"), 0) AS total
        FROM token_usage
        WHERE "userId" = ${userId} AND "createdAt" >= ${utcTimestamp(since)}
        GROUP BY 1 ORDER BY 1`,
      prisma.creditLedger.findMany({ where: { userId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 20 }),
      prisma.paymentOrder.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 10, select: { outTradeNo: true, amount: true, status: true, paidAt: true, attrSource: true } }),
      prisma.activationEvent.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 10, select: { itemType: true, itemKey: true, source: true, createdAt: true } }),
    ]);
    const toAgg = (key: string, g: { _sum: { totalTokens: number | null; costMicros: number | null }; _count: { _all: number } }): AdminTokenAgg =>
      ({ key, totalTokens: g._sum.totalTokens ?? 0, costMicros: g._sum.costMicros ?? 0, calls: g._count._all });
    return {
      quota,
      plan,
      tokens: {
        totalTokens: totalAgg._sum.totalTokens ?? 0,
        inputTokens: totalAgg._sum.inputTokens ?? 0,
        outputTokens: totalAgg._sum.outputTokens ?? 0,
        costMicros: totalAgg._sum.costMicros ?? 0,
        calls: totalAgg._count._all,
        byModel: modelGroups.map((g) => toAgg(g.model, g)),
        byAgent: agentGroups.map((g) => toAgg(g.agentKey ?? '未标注', g)),
        byDay: dayRows.map((r) => ({ day: r.day, totalTokens: Number(r.total) })),
      },
      credits: credits.map((c) => ({ delta: c.delta, reason: c.reason, balance: c.balance, at: isoSecond(c.createdAt) })),
      payments: payments.map((p) => ({ orderNo: tail6(p.outTradeNo), amount: p.amount, status: p.status, paidAt: p.paidAt ? isoSecond(p.paidAt) : null, attrSource: p.attrSource })),
      activations: activations.map((a) => ({ itemType: a.itemType, itemKey: a.itemKey, source: a.source, at: isoSecond(a.createdAt) })),
    };
  });

  // —— S2：三个资金/额度运营写端点（owner-only + 审计 before/after）——
  // 调整/重置月度 token 额度。mode=reset_to_plan 取用户当前套餐额度；mode=set 直接设定（-1=不限量）。
  app.post<{ Params: { id: string }; Body: { mode?: string; quota?: number } }>('/admin/users/:id/token-quota', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const userId = req.params.id;
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true, planActivatedAt: true, plan: { select: { tokenQuotaPerMonth: true } } } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    const mode = req.body?.mode;
    let target: number;
    if (mode === 'reset_to_plan') {
      if (!user.plan) return reply.code(400).send({ error: '用户当前无套餐，无法按套餐重置额度', code: 'NO_PLAN' });
      target = user.plan.tokenQuotaPerMonth;
    } else if (mode === 'set') {
      const q = req.body?.quota;
      if (typeof q !== 'number' || !Number.isInteger(q) || (q < 0 && q !== -1)) {
        return reply.code(400).send({ error: 'quota 需为 -1（不限量）或 ≥0 的整数', code: 'BAD_QUOTA' });
      }
      target = q;
    } else {
      return reply.code(400).send({ error: 'mode 需为 reset_to_plan 或 set', code: 'BAD_MODE' });
    }
    const before = await getQuotaState(userId);
    await setQuota(user.tenantId, userId, target, user.planActivatedAt);
    const after = await getQuotaState(userId);
    const snap = (s: typeof before) => ({ quota: s.quota, balance: s.balance, used: s.used, unlimited: s.unlimited, packBalance: s.packBalance });
    await recordAudit({ tenantId: user.tenantId, userId, action: 'admin.user.quota.set', payload: { by: actorName(actor), mode, quota: target, before: snap(before), after: snap(after) } });
    return { ok: true, quota: after };
  });

  // 新额度控制：临时增量单独记账，不覆盖已用量；恢复标准时撤销所有有效增量并保留 used。
  app.get<{ Params: { id: string } }>('/admin/users/:id/token-quota-detail', async (req, reply) => {
    const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, planId: true, plan: { select: { name: true } } } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    const state = await getQuotaState(user.id);
    const wallet = await prisma.tokenWallet.findUnique({ where: { userId: user.id } });
    const adjustments = await prisma.tokenQuotaAdjustment.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'desc' } });
    return {
      userId: user.id, planId: user.planId, planName: user.plan?.name ?? null,
      quota: state.quota, used: state.used, remaining: state.balance, periodKey: wallet?.periodKey ?? '',
      // 增购算力包剩余（永久有效直到用完）：运营查账要能看出 remaining 里有多少不是本月额度。
      packBalance: state.packBalance,
      adjustments: adjustments.map((item) => ({
        id: item.id, delta: item.delta, reason: item.reason, operatorId: item.operatorId,
        startsAt: item.startsAt.toISOString(), expiresAt: item.expiresAt?.toISOString() ?? null, revokedAt: item.revokedAt?.toISOString() ?? null,
      })),
    };
  });

  app.post<{ Params: { id: string }; Body: { delta?: number; reason?: string; expiresAt?: string | null } }>('/admin/users/:id/token-quota-adjustments', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const delta = req.body?.delta;
    const reason = (req.body?.reason ?? '').trim();
    const expiresAt = req.body?.expiresAt ? new Date(req.body.expiresAt) : null;
    if (typeof delta !== 'number' || !Number.isInteger(delta) || delta === 0) return reply.code(400).send({ error: '临时加额必须是非 0 整数', code: 'BAD_DELTA' });
    if (!reason || reason.length > 100) return reply.code(400).send({ error: '原因必填且不超过 100 字', code: 'BAD_REASON' });
    if (expiresAt && (!Number.isFinite(expiresAt.getTime()) || expiresAt <= now())) return reply.code(400).send({ error: '失效时间必须晚于当前时间', code: 'BAD_EXPIRES_AT' });
    const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { tenantId: true } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    await getQuotaState(req.params.id); // 确保钱包存在并完成周期切换
    let row;
    try {
      row = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`quota:${req.params.id}`}))`;
        const wallet = await tx.tokenWallet.findUniqueOrThrow({ where: { userId: req.params.id } });
        if (wallet.quota >= 0 && wallet.balance + delta < 0) throw Object.assign(new Error('调整后剩余额度不能小于 0'), { code: 'QUOTA_ADJUSTMENT_OVERDRAW', statusCode: 409 });
        const created = await tx.tokenQuotaAdjustment.create({
          data: { tenantId: user.tenantId, userId: req.params.id, delta, reason, operatorId: actorAccountId(actor), expiresAt },
        });
        // 临时加额抬高 balance 前先把 packBalance 归到派生值（packBalance := packRemaining，恒为等值或收缩，
        // 不改变任何可见口径），否则「已被吃掉的 pack」会因 balance 变大而被 clamp 口径复活。
        if (wallet.quota >= 0) {
          await tx.tokenWallet.update({
            where: { userId: req.params.id },
            data: { quota: { increment: delta }, balance: { increment: delta }, packBalance: packRemainingOf(wallet) },
          });
        }
        return created;
      });
    } catch (e) { return sendErr(reply, e); }
    await recordAudit({ tenantId: user.tenantId, userId: req.params.id, action: 'admin.user.quota.adjust', payload: { by: actorName(actor), adjustmentId: row.id, delta, reason, expiresAt: expiresAt?.toISOString() ?? null } });
    return reply.code(201).send({ ok: true, id: row.id });
  });

  app.post<{ Params: { id: string } }>('/admin/users/:id/token-quota/restore-plan', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { tenantId: true, plan: { select: { tokenQuotaPerMonth: true } } } });
    if (!user?.plan) return reply.code(400).send({ error: '用户当前无套餐，无法恢复标准额度', code: 'NO_PLAN' });
    await getQuotaState(req.params.id);
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`quota:${req.params.id}`}))`;
      const wallet = await tx.tokenWallet.findUniqueOrThrow({ where: { userId: req.params.id } });
      // 增购包不参与「恢复标准额度」：先把 pack 剩余从余额里剥出来，算清月度已用，再把 pack 原样叠回。
      const pack = packRemainingOf(wallet);
      const used = wallet.quota < 0 ? 0 : Math.max(0, wallet.quota - Math.max(0, wallet.balance - pack));
      const quota = user.plan!.tokenQuotaPerMonth;
      await tx.tokenWallet.update({
        where: { userId: req.params.id },
        data: { quota, balance: quota < 0 ? -1 : quota - used + pack, packBalance: pack },
      });
      await tx.tokenQuotaAdjustment.updateMany({ where: { userId: req.params.id, revokedAt: null }, data: { revokedAt: now() } });
    });
    await recordAudit({ tenantId: user.tenantId, userId: req.params.id, action: 'admin.user.quota.restore_plan', payload: { by: actorName(actor), quota: user.plan.tokenQuotaPerMonth } });
    return { ok: true };
  });

  // 补发/扣减钻石（CreditLedger）。走 credits 服务的入账函数，reason 存成 admin:{reason}；负 delta 越界 400。
  app.post<{ Params: { id: string }; Body: { delta?: number; reason?: string } }>('/admin/users/:id/credits', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const userId = req.params.id;
    const delta = req.body?.delta;
    const reason = (req.body?.reason ?? '').trim();
    if (typeof delta !== 'number' || !Number.isInteger(delta) || delta === 0) {
      return reply.code(400).send({ error: 'delta 需为非 0 整数', code: 'BAD_DELTA' });
    }
    if (!reason || reason.length > 50) {
      return reply.code(400).send({ error: 'reason 必填且不超过 50 字', code: 'BAD_REASON' });
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    const before = await getBalance(userId);
    // 越界拒绝（不 clamp）：有限余额下扣减不得使余额 < 0。
    if (delta < 0 && before >= 0 && before + delta < 0) {
      return reply.code(400).send({ error: '扣减后余额将为负，已拒绝', code: 'BALANCE_UNDERFLOW' });
    }
    const stored = `admin:${reason}`;
    if (delta > 0) await grantCredits(user.tenantId, userId, delta, stored, PRODUCT.junshi);
    else await chargeCredits(user.tenantId, userId, -delta, stored, PRODUCT.junshi);
    const after = await getBalance(userId);
    await recordAudit({ tenantId: user.tenantId, userId, action: 'admin.user.credits.adjust', payload: { by: actorName(actor), delta, reason: stored, before, after } });
    return { ok: true, balance: after };
  });

  // 延长套餐有效期（仅推 planExpiresAt = max(now, 现值) + days，不触碰权益快照/锚点/钱包）。
  app.post<{ Params: { id: string }; Body: { days?: number } }>('/admin/users/:id/plan-extend', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const userId = req.params.id;
    const days = req.body?.days;
    if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 366) {
      return reply.code(400).send({ error: 'days 需为 1~366 的整数', code: 'BAD_DAYS' });
    }
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true, planId: true, planExpiresAt: true } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    if (!user.planId) return reply.code(400).send({ error: '用户当前无套餐，无法延长有效期', code: 'NO_PLAN' });
    const at = now();
    const baseMs = Math.max(at.getTime(), user.planExpiresAt ? user.planExpiresAt.getTime() : at.getTime());
    const next = new Date(baseMs + days * 864e5);
    await prisma.user.update({ where: { id: userId }, data: { planExpiresAt: next } });
    bustPlanGate(userId); // 过期账号被延期后立即恢复可写（禁写闸缓存 30s）
    await recordAudit({ tenantId: user.tenantId, userId, action: 'admin.user.plan.extend', payload: { by: actorName(actor), days, before: user.planExpiresAt ? isoSecond(user.planExpiresAt) : null, after: isoSecond(next) } });
    return { ok: true, planExpiresAt: next.toISOString() };
  });

  // 订单筛选条件（列表/导出共用）：时间窗 + 状态 + q 搜索（单号包含 / 用户名 / 手机号）。
  async function paymentListWhere(args: { since: Date; status: string; q: string }): Promise<Prisma.PaymentOrderWhereInput> {
    const base: Prisma.PaymentOrderWhereInput = { createdAt: { gte: args.since }, ...(args.status ? { status: args.status } : {}) };
    if (!args.q) return base;
    const users = await prisma.user.findMany({
      where: { OR: [{ name: { contains: args.q } }, { phone: { contains: args.q } }] },
      select: { id: true },
      take: 200,
    });
    return { ...base, OR: [{ outTradeNo: { contains: args.q } }, { userId: { in: users.map((u) => u.id) } }] };
  }

  // —— S4：支付订单列表 + 汇总（读）+ 搜索/分页（P2）——
  app.get<{ Querystring: { status?: string; days?: string; q?: string; page?: string; pageSize?: string } }>('/admin/payments', async (req): Promise<AdminPaymentsView> => {
    const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days ?? 30)) || 30));
    const since = new Date(now().getTime() - days * 864e5);
    const status = (req.query.status ?? '').trim();
    const q = (req.query.q ?? '').trim().slice(0, 64);
    const page = Math.max(1, Math.floor(Number(req.query.page ?? 1)) || 1);
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(req.query.pageSize ?? 20)) || 20));
    const PAID = ['paid', 'applied']; // 已支付口径：paid 及其后继终态 applied
    const listWhere = await paymentListWhere({ since, status, q });
    // 营收口径只认 provider='wechat'（真实收款）：测试期模拟支付单（PAY_MOCK_SUCCESS，provider='mock' +
    // snapshotJson.mock=true）与沙箱单都没有真实资金，计进「期内实收 / 客单价 / 按天曲线」就是往
    // 经营看板里灌假钱——假钱比缺个数字更糟。它们仍出现在下方 items 列表里，并带 mock 标记。
    const [orders, total, paidAgg, dayRows] = await Promise.all([
      prisma.paymentOrder.findMany({ where: listWhere, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
      prisma.paymentOrder.count({ where: listWhere }),
      prisma.paymentOrder.aggregate({ where: { provider: 'wechat', paidAt: { gte: since }, status: { in: PAID } }, _sum: { amount: true }, _count: { _all: true } }),
      prisma.$queryRaw<{ day: string; amount: bigint | number }[]>`
        SELECT to_char((("paidAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Shanghai')::date, 'YYYY-MM-DD') AS day,
               COALESCE(SUM("amount"), 0) AS amount
        FROM payment_order
        WHERE "paidAt" >= ${utcTimestamp(since)} AND "status" IN ('paid', 'applied') AND "provider" = 'wechat'
        GROUP BY 1 ORDER BY 1`,
    ]);
    // 卡单清单（P0）：paid 未 applied = 收钱未发权益（资损，最高优先）；created 超 30 分钟 = 回调可能丢失/用户未支付。
    // 近 30 天窗口、各取 50 条；带完整单号供微信商户平台查单与手动补账。
    const stuckSince = new Date(now().getTime() - 30 * 864e5);
    const stuckRows = await prisma.paymentOrder.findMany({
      where: {
        createdAt: { gte: stuckSince },
        appliedAt: null,
        OR: [
          { status: 'paid' },
          { status: 'created', createdAt: { lt: new Date(now().getTime() - 30 * 60_000) } },
        ],
      },
      orderBy: [{ status: 'desc' }, { createdAt: 'desc' }], // paid 排前（资损优先）
      take: 100,
    });
    const userIds = [...new Set([...orders, ...stuckRows].map((o) => o.userId))];
    const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }) : [];
    const nameMap = new Map(users.map((u) => [u.id, u.name]));
    const items: AdminPaymentItem[] = orders.map((o) => ({
      orderNo: tail6(o.outTradeNo),
      outTradeNo: o.outTradeNo,
      userName: nameMap.get(o.userId) ?? '—',
      amount: o.amount,
      status: o.status,
      attrSource: o.attrSource,
      paidAt: o.paidAt ? isoSecond(o.paidAt) : null,
      createdAt: isoSecond(o.createdAt),
      mock: isMockOrder(o), // 列表可见但显式标出：这单是测试期模拟支付，未计入上面的营收金额
    }));
    const stuck: AdminPaymentStuckItem[] = stuckRows.map((o) => ({
      outTradeNo: o.outTradeNo,
      userName: nameMap.get(o.userId) ?? '—',
      amount: o.amount,
      status: o.status,
      kind: o.status === 'paid' ? 'paid_unapplied' : 'created_stale',
      provider: o.provider,
      planId: o.planId,
      skuKey: o.skuKey,
      paidAt: o.paidAt ? isoSecond(o.paidAt) : null,
      createdAt: isoSecond(o.createdAt),
      mock: isMockOrder(o),
    }));
    return {
      summary: {
        paidAmount: paidAgg._sum.amount ?? 0,
        paidCount: paidAgg._count._all,
        byDay: dayRows.map((r) => ({ day: r.day, amount: Number(r.amount) })),
      },
      items,
      stuck,
      total,
      page,
      pageSize,
    };
  });

  // 订单导出 CSV（P2，仅 owner/master——含手机号）：与列表同一套筛选（days/status/q），上限 5000 行，审计留痕。
  app.get<{ Querystring: { status?: string; days?: string; q?: string } }>('/admin/payments/export', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const days = Math.min(365, Math.max(1, Math.floor(Number(req.query.days ?? 30)) || 30));
    const since = new Date(now().getTime() - days * 864e5);
    const status = (req.query.status ?? '').trim();
    const q = (req.query.q ?? '').trim().slice(0, 64);
    const listWhere = await paymentListWhere({ since, status, q });
    const orders = await prisma.paymentOrder.findMany({ where: listWhere, orderBy: { createdAt: 'desc' }, take: 5000 });
    const userIds = [...new Set(orders.map((o) => o.userId))];
    const users = userIds.length ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, phone: true } }) : [];
    const userMap = new Map(users.map((u) => [u.id, u]));
    // 例行 QA 安全修复：CSV/公式注入防护。用户昵称（u?.name）是最长 20 字的自由文本
    // （见 routes/meta.ts PUT /me），若以 = + - @ 开头，Excel/Numbers/Sheets 打开本 CSV
    // 时会把该字段当公式执行（如恶意昵称 `=HYPERLINK("http://evil","x")`），造成运营
    // 打开导出文件时被动执行任意公式（数据外泄等）。加一个前导单引号中和，Excel 按纯
    // 文本渲染，不影响正常内容可读性。
    const esc = (v: unknown) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
      return `"${s.replace(/"/g, '""')}"`;
    };
    const itemName = (o: { snapshotJson: unknown; skuKey: string | null; planId: string }) => {
      const snap = (o.snapshotJson ?? null) as { plan?: { name?: string }; sku?: { name?: string } } | null;
      return snap?.plan?.name ?? snap?.sku?.name ?? (o.skuKey ?? o.planId);
    };
    // 「模拟单」列：导出常被拿去对账/算营收，必须让人在表格里一眼把测试期假单剔掉。
    const header = ['商户单号', '用户', '手机号', '商品', '金额(元)', '状态', '模拟单', '归因', '下单时间', '支付时间', '退款时间'];
    const lines = orders.map((o) => {
      const u = userMap.get(o.userId);
      return [
        o.outTradeNo, u?.name ?? '', u?.phone ?? '', itemName(o), (o.amount / 100).toFixed(2), o.status,
        isMockOrder(o) ? 'mock' : '',
        o.attrSource ?? '', isoSecond(o.createdAt), o.paidAt ? isoSecond(o.paidAt) : '', o.refundedAt ? isoSecond(o.refundedAt) : '',
      ].map(esc).join(',');
    });
    await recordAudit({ action: 'admin.pay.export', payload: { by: actorName(actor), days, status: status || null, q: q || null, rows: orders.length } });
    // BOM 前缀让 Excel 正确识别 UTF-8 中文。
    const csv = '﻿' + [header.map(esc).join(','), ...lines].join('\r\n');
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="payments-${days}d.csv"`)
      .send(csv);
  });

  // 手动查单补账（P0）：对单笔订单主动向微信查单并幂等入账（与回调/轮询共用 markPaidAndApply 底座，
  // 不会重复发放）。供运营处置卡单：微信说已付 → 补发权益；终态失败 → 标 failed；未支付 → 保持不动。
  app.post<{ Params: { outTradeNo: string } }>('/admin/payments/:outTradeNo/reconcile', async (req, reply): Promise<AdminPayReconcileResult | void> => {
    const actor = actorOf(req);
    const outTradeNo = req.params.outTradeNo.trim();
    const order = await prisma.paymentOrder.findUnique({ where: { outTradeNo } });
    if (!order) return reply.code(404).send({ error: '订单不存在', code: 'ORDER_NOT_FOUND' });
    let r: { applied: boolean; reason?: string; tradeState?: string };
    try {
      r = await reconcileOrder(outTradeNo);
    } catch (e) {
      const err = e as { message?: string; statusCode?: number; code?: string };
      return reply.code(err.statusCode === 404 ? 409 : 502).send({
        error: err.code === 'WECHAT_PAY_ORDER_NOT_EXIST' ? '微信侧不存在该交易（用户未调起支付或单已转历史）' : (err.message ?? '查单失败'),
        code: err.code ?? 'WECHAT_PAY_QUERY_FAILED',
      });
    }
    const after = await prisma.paymentOrder.findUnique({ where: { outTradeNo }, select: { status: true } });
    await recordAudit({
      tenantId: order.tenantId, userId: order.userId, action: 'admin.pay.reconcile',
      payload: { by: actorName(actor), outTradeNo, applied: r.applied, reason: r.reason ?? null, tradeState: r.tradeState ?? null, statusBefore: order.status, statusAfter: after?.status ?? order.status },
    });
    return { ok: true, applied: r.applied, reason: r.reason, tradeState: r.tradeState, status: after?.status ?? order.status };
  });

  // 退款（P1，仅 owner/master）：全额原路退回 + 幂等权益回收（模块停用/凭据收回/套餐立即到期+追回未消耗算力）。
  // 服务层已写 user.pay.refund 审计；此处再落 admin.pay.refund 记操作人。UI 后续补，先提供端点。
  app.post<{ Params: { outTradeNo: string }; Body: { reason?: string } }>('/admin/payments/:outTradeNo/refund', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const outTradeNo = req.params.outTradeNo.trim();
    const reason = (req.body?.reason ?? '').trim();
    const order = await prisma.paymentOrder.findUnique({ where: { outTradeNo } });
    if (!order) return reply.code(404).send({ error: '订单不存在', code: 'ORDER_NOT_FOUND' });
    try {
      const r = await refundWechatOrder(outTradeNo, { reason, by: actorName(actor) });
      await recordAudit({
        tenantId: order.tenantId, userId: order.userId, action: 'admin.pay.refund',
        payload: { by: actorName(actor), outTradeNo, amount: order.amount, reason: reason || null, refundId: r.refundId, wechatStatus: r.wechatStatus },
      });
      return { ok: true, refundId: r.refundId, wechatStatus: r.wechatStatus };
    } catch (e) {
      const err = e as { message?: string; statusCode?: number; code?: string };
      return reply.code(err.statusCode ?? 502).send({ error: err.message ?? '退款失败', code: err.code ?? 'WECHAT_PAY_REFUND_FAILED' });
    }
  });

  // 套餐档位次序：price<0（企业版·私有化，面议）是**最高档**，不是「比 0 还便宜」。
  // 直接比 price 会把「企业版 → 入门版」判成升级（400 > -1），从而把不限期权益静默换成 1 个月。
  // 手动开通套餐（P2，仅 owner/master）：给任意用户直接发放套餐权益（含无套餐用户，补齐 plan-extend 的 NO_PLAN 缺口）。
  // 复用 applyPlanPurchase（与支付/演示同一发放口径，签名与 C 端行为一字不动），source='admin_grant'。
  //
  // ★ 不许静默烧掉用户剩余时长（真实投诉形态：「客服帮我升级，结果少了 20 天」）。applyPlanPurchase 的
  //   isRenewal 只认「同套餐」，改成别的套餐即 planExpiresAt = computeExpiry(now, period) —— 手里的付费
  //   剩余时长直接归零。C 端下单路径早有降级守卫 + 折算，只有运营这条是裸的。现在：
  //   ① 升级 / 同档改档（目标档位 ≥ 当前档位）且当前是付费未过期 → **结转**剩余天数到新到期日（审计 carriedDays）；
  //   ② 会缩短的改档（降级；或当前不限期而目标有到期日）→ 未给 force 一律 409，文案带确切损失天数 + 两个套餐名，
  //      用户套餐**一点不动**；给了 force 照常执行并审计 daysLost + force。运营的超级权限保留，只是不许静默造成损失。
  //   ③ 同套餐（续费）不在此列：applyPlanPurchase 自己走 renewExpiry 叠加时长，再结转会双算。
  //   ④ planExpiresAt = null（不限期：企业版 / 历史人工改库）**不当成 0 天**——daysRemaining 返回 null，
  //      既无天数可结转，也不能报「还有 0 天」；它换成限期档属于「会缩短」，须 force 并在文案里说清是不限期。
  app.post<{ Params: { id: string }; Body: { planId?: string; force?: boolean } }>('/admin/users/:id/plan', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const planId = (req.body?.planId ?? '').trim();
    if (!planId) return reply.code(400).send({ error: '缺少 planId', code: 'PLAN_ID_REQUIRED' });
    const plan = await prisma.plan.findUnique({ where: { id: planId } });
    if (!plan) return reply.code(404).send({ error: '套餐不存在', code: 'PLAN_NOT_FOUND' });
    const force = req.body?.force === true;
    let result;
    try {
      result = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`entitlement:${req.params.id}`}))`;
        const user = await tx.user.findUnique({
          where: { id: req.params.id },
          select: { id: true, tenantId: true, planId: true, planExpiresAt: true, plan: { select: { id: true, name: true, price: true, period: true, planFamilyKey: true, tierRank: true } } },
        });
        if (!user) throw Object.assign(new Error('用户不存在'), { code: 'USER_NOT_FOUND', statusCode: 404 });
        const at = now();
        const cur = user.plan;
        const protectable = !!cur && cur.price !== 0 && !isExpired(user.planExpiresAt, at) && cur.id !== plan.id;
        const remaining = daysRemaining(user.planExpiresAt, at);
        const targetDated = plan.price > 0;
        const shortens = protectable && (planTierRank(plan) < planTierRank(cur!) || (remaining === null && targetDated));
        const carriedDays = protectable && !shortens && targetDated && remaining !== null && remaining > 0 ? remaining : 0;
        if (shortens && !force) {
          throw Object.assign(new Error(remaining === null
            ? `当前套餐「${cur!.name}」为不限期方案，改为「${plan.name}」后将变成限期方案，且没有剩余天数可折算；确认要改请带 force=true 重试`
            : `将「${cur!.name}」改为「${plan.name}」会让该用户损失剩余 ${remaining} 天有效期（不折算、不退现）；确认要改请带 force=true 重试`), {
            code: 'PLAN_CHANGE_SHORTENS', statusCode: 409, daysLost: remaining,
          });
        }
        const purchase = await applyPlanPurchase({ id: user.id, tenantId: user.tenantId }, plan, { reason: `${plan.name} · 运营开通`, source: 'admin_grant' }, tx);
        let expiresAt = purchase.expiresAt;
        if (carriedDays > 0 && expiresAt) {
          expiresAt = new Date(expiresAt.getTime() + carriedDays * 864e5);
          await tx.user.update({ where: { id: user.id }, data: { planExpiresAt: expiresAt } });
        }
        return { user, purchase, expiresAt, carriedDays, shortens, remaining };
      });
    } catch (e) { return sendErr(reply, e); }
    const { user, purchase: r, expiresAt, carriedDays, shortens, remaining } = result;
    bustPlanGate(user.id);
    await recordAudit({
      tenantId: user.tenantId, userId: user.id, action: 'admin.user.plan.grant',
      payload: {
        by: actorName(actor), planId: plan.id, planName: plan.name, beforePlanId: user.planId,
        beforeExpiresAt: user.planExpiresAt ? isoSecond(user.planExpiresAt) : null,
        expiresAt: expiresAt ? isoSecond(expiresAt) : null, grantedCredits: r.grantedCredits,
        // 时长去向必须可追溯：结转了几天 / 强制改档损失了几天（不限期 → 限期记 null，天数无从计量）。
        carriedDays,
        ...(shortens ? { daysLost: remaining, force: true } : {}),
      },
    });
    return { ok: true, planId: plan.id, planName: plan.name, expiresAt: expiresAt ? expiresAt.toISOString() : null, grantedCredits: r.grantedCredits, carriedDays };
  });

  // 手动发放/收回模块（P2，仅 owner/master）：UserModule source='admin'（与购买发放 source='purchase' 区分）。
  app.post<{ Params: { id: string }; Body: { moduleKey?: string } }>('/admin/users/:id/modules', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, tenantId: true } });
    if (!user) return reply.code(404).send({ error: '用户不存在', code: 'USER_NOT_FOUND' });
    const moduleKey = (req.body?.moduleKey ?? '').trim();
    if (!moduleKey) return reply.code(400).send({ error: '缺少 moduleKey', code: 'MODULE_KEY_REQUIRED' });
    await prisma.userModule.upsert({
      where: { userId_moduleKey: { userId: user.id, moduleKey } },
      update: { enabled: true, hidden: false, source: 'admin' },
      create: { tenantId: user.tenantId, userId: user.id, moduleKey, enabled: true, source: 'admin' },
    });
    await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'admin.user.module.grant', payload: { by: actorName(actor), moduleKey } });
    return { ok: true, moduleKey, enabled: true };
  });
  app.delete<{ Params: { id: string; key: string } }>('/admin/users/:id/modules/:key', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { id: true, tenantId: true } });
    if (!user) return reply.code(404).send({ error: '用户不存在', code: 'USER_NOT_FOUND' });
    const r = await prisma.userModule.updateMany({ where: { userId: user.id, moduleKey: req.params.key }, data: { enabled: false } });
    await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'admin.user.module.revoke', payload: { by: actorName(actor), moduleKey: req.params.key, found: r.count > 0 } });
    return { ok: true, moduleKey: req.params.key, enabled: false };
  });

  /* ─────────── 海报成品图（canvas_design 创作任务）运营配置与任务台 ───────────
   * 配置持久化 = FeatureFlag 单行 id='creative-poster'（enabled + payload），理由见
   * services/creative/config.ts 文件头：不新增只有一行的配置表、复用现成的读缓存/写失效路径、
   * 与 review-grace / 告警阈值同一心智。apiKey 写入加密、读出只回 hasKey。
   * 权限：改价与供应商密钥直接影响营收与外部调用 → 写操作一律 requireSuper（与套餐改价、资金三写同级）；
   *      读（配置/任务列表）沿用插件级 requireAdmin，运营值班可看。
   */
  /** 视觉哲学快照的列表口径：超上限截断并显式标注（不静默截断，运营要知道自己看的是节选）。 */
  const PROMPT_SNAPSHOT_MAX = 2000;
  const clipPromptSnapshot = (s: string): string =>
    s.length > PROMPT_SNAPSHOT_MAX ? `${s.slice(0, PROMPT_SNAPSHOT_MAX)}…（已截断，共 ${s.length} 字）` : s;

  app.get('/admin/creative/config', async (): Promise<AdminCreativeConfig> => {
    return publicCreativeConfig(await getCreativeConfig({ fresh: true }));
  });

  app.put<{ Body: AdminCreativeConfigUpdate }>('/admin/creative/config', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const before = publicCreativeConfig(await getCreativeConfig({ fresh: true }));
    try {
      const after = await updateCreativeConfig(req.body ?? {});
      await recordAudit({
        action: 'admin.creative.config.update',
        payload: {
          by: actorName(actor),
          // 审计只记「可复核的差异」，绝不记密钥本身（连密文都不记）。
          before: { enabled: before.enabled, price: before.pricePerPoster, dailyLimit: before.dailyLimit, visualEnabled: before.visual.enabled, hasKey: before.visual.hasKey },
          after: { enabled: after.enabled, price: after.pricePerPoster, dailyLimit: after.dailyLimit, visualEnabled: after.visual.enabled, hasKey: after.visual.hasKey },
          keyChanged: req.body?.visual?.apiKey !== undefined,
        },
      });
      return after;
    } catch (e) {
      return sendErr(reply, e, 422);
    }
  });

  // 供应商连通性试跑：真发一次最小请求，只回「通/不通 + 耗时」，不落任何资产、不回上游响应原文。
  app.post('/admin/creative/provider/dry-run', async (req, reply): Promise<AdminCreativeDryRunResult | void> => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const r = await dryRunVisualProvider();
    await recordAudit({ action: 'admin.creative.provider.dryRun', payload: { by: actorName(actor), ok: r.ok, ms: r.ms } });
    return r;
  });

  app.get('/admin/creative/direction-samples', async (): Promise<AdminCreativeDirectionSample[]> => {
    return listDirectionSamples();
  });

  // 后台样例预览取图（含未发布草稿）。鉴权靠本插件的全局 requireAdmin。
  // 未配 OSS 的环境（本地/测试）才会用到：配了 OSS 时 previewUrl 是签名 URL，不经过服务端。
  // 审核动线要看的恰恰是草稿，而 C 端那条无鉴权路由只发已发布 → 草稿必须有这条自己的出口。
  app.get<{ Params: { id: string } }>('/admin/creative/direction-samples/:id/file', async (req, reply) => {
    const file = await getDirectionSampleFileForAdmin(req.params.id);
    if (!file) return reply.code(404).send({ error: '样例不存在', code: 'NOT_FOUND' });
    return reply
      .header('content-type', file.mimeType)
      .header('cache-control', 'private, max-age=0, no-store')
      .send(file.buffer);
  });

  app.post<{ Body: CreateCreativeDirectionSampleRequest }>('/admin/creative/direction-samples', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    try {
      const sample = await createDirectionSampleFromJob({
        directionKey: req.body?.directionKey,
        sourceJobId: String(req.body?.sourceJobId ?? '').trim(),
        createdBy: actorName(actor),
      });
      await recordAudit({
        action: 'admin.creative.directionSample.create',
        payload: { by: actorName(actor), sampleId: sample.id, directionKey: sample.directionKey, sourceJobId: sample.sourceJobId },
      });
      return sample;
    } catch (e) {
      return sendErr(reply, e, 422);
    }
  });

  app.post<{ Params: { id: string } }>('/admin/creative/direction-samples/:id/publish', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    try {
      const sample = await publishDirectionSample(req.params.id);
      await recordAudit({
        action: 'admin.creative.directionSample.publish',
        payload: { by: actorName(actor), sampleId: sample.id, directionKey: sample.directionKey },
      });
      return sample;
    } catch (e) {
      return sendErr(reply, e, 422);
    }
  });

  // 任务列表（含用户脱敏标识、成本、错误、是否已退款、是否降级、视觉哲学快照）。
  //
  // promptSnapshot 按需截断：那是六个维度的整段文字（LLM 真金白银生成的，此前**没有任何读者** ——
  // 任务台不展示、C 端也不展示），全量带进列表会让 20 行的响应体涨到几十 KB。2000 字符足够运营
  // 判断"这一版的美学立场是什么"，要全文就去看单任务。
  app.get<{ Querystring: { status?: string; page?: string; pageSize?: string } }>('/admin/creative/jobs', async (req): Promise<AdminCreativeJobsView> => {
    const status = (req.query.status ?? '').trim();
    const page = Math.max(1, Math.floor(Number(req.query.page ?? 1)) || 1);
    const pageSize = Math.min(100, Math.max(1, Math.floor(Number(req.query.pageSize ?? 20)) || 20));
    const where: Prisma.CreativeJobWhereInput = status ? { status } : {};
    const [rows, total, byStatus, refunded] = await Promise.all([
      prisma.creativeJob.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
      prisma.creativeJob.count({ where }),
      prisma.creativeJob.groupBy({ by: ['status'], _count: { _all: true } }),
      prisma.creativeJob.count({ where: { refundedAt: { not: null } } }),
    ]);
    const userIds = [...new Set(rows.map((r) => r.userId))];
    const sampleSources = rows.length
      ? await prisma.creativeDirectionSample.findMany({
        where: { sourceJobId: { in: rows.map((r) => r.id) } }, select: { sourceJobId: true },
      })
      : [];
    const sampleSourceIds = new Set(sampleSources.map((row) => row.sourceJobId));
    const users = userIds.length
      ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, phone: true } })
      : [];
    const userMap = new Map(users.map((u) => [u.id, u]));
    const assetCounts = rows.length
      ? await prisma.creativeAsset.groupBy({ by: ['jobId'], where: { jobId: { in: rows.map((r) => r.id) } }, _count: { _all: true } })
      : [];
    const assetMap = new Map(assetCounts.map((a) => [a.jobId, a._count._all]));
    const countOf = (s: string) => byStatus.find((g) => g.status === s)?._count._all ?? 0;
    return {
      items: rows.map((j): AdminCreativeJobItem => {
        const u = userMap.get(j.userId);
        const brief = ((j.requestJson ?? {}) as { brief?: { templateKey?: unknown; tier?: unknown } }).brief;
        const result = (j.resultJson ?? {}) as {
          degraded?: unknown; engine?: unknown; rounds?: unknown; aiEngineError?: unknown;
          aiMode?: unknown; styleKey?: unknown; photoError?: unknown;
        };
        return {
          id: j.id,
          audience: j.audience === 'internal' ? 'internal' : 'user',
          sampleSource: sampleSourceIds.has(j.id),
          // 脱敏：昵称 + 掩码手机号（与订单列表同口径，不出全量手机号）。
          userLabel: `${u?.name ?? '—'}${u?.phone ? ` · ${maskAuditPhone(u.phone) ?? ''}` : ''}`,
          agentKey: j.agentKey,
          kind: j.kind,
          status: j.status,
          progress: j.progress,
          templateKey: typeof brief?.templateKey === 'string' ? brief.templateKey : null,
          // 档位：档位上线前的老任务 brief 里没有这个字段 → null，不臆断成 'standard'
          // （那会让"这单到底收没收高级价"在任务台上说不清）。
          tier: typeof brief?.tier === 'string' ? brief.tier : null,
          engine: j.engine,
          // 排版引擎：老任务（本轮之前成功的）resultJson 里没有 engine 字段 → null，不臆断成 'template'。
          layoutEngine: typeof result.engine === 'string' ? result.engine : null,
          rounds: typeof result.rounds === 'number' ? result.rounds : null,
          // AI 创作路线与风格档（2026-07-30 影像主导模式）：老任务没有这两个字段 → null，不臆断。
          aiMode: typeof result.aiMode === 'string' ? result.aiMode : null,
          styleKey: typeof result.styleKey === 'string' ? result.styleKey : null,
          ...(typeof result.aiEngineError === 'string' && result.aiEngineError
            ? { aiEngineError: result.aiEngineError.slice(0, 300) }
            : {}),
          // 影像路线尝试过但降级成 graphic 的原因（任务仍成功 → 不能只走「失败原因」那条路径）。
          ...(typeof result.photoError === 'string' && result.photoError
            ? { photoError: result.photoError.slice(0, 300) }
            : {}),
          provider: j.provider,
          // 老任务（本轮之前成功的）resultJson 里没有这个字段 → 一律按 false，不臆断。
          degraded: result.degraded === true,
          creditCost: j.creditCost,
          charged: !!j.chargedAt,
          refunded: !!j.refundedAt,
          errorCode: j.errorCode,
          errorMessage: j.errorMessage,
          attempts: j.attempts,
          assetCount: assetMap.get(j.id) ?? 0,
          ...(j.promptSnapshot ? { promptSnapshot: clipPromptSnapshot(j.promptSnapshot) } : {}),
          createdAt: isoSecond(j.createdAt),
          completedAt: j.completedAt ? isoSecond(j.completedAt) : null,
        };
      }),
      total, page, pageSize,
      summary: {
        pending: countOf('pending'), running: countOf('running'), succeeded: countOf('succeeded'),
        failed: countOf('failed'), cancelled: countOf('cancelled'), refunded,
      },
    };
  });

  // 运营验收 / E2E 任务只能在任务台排障，不得出现在手机号用户的作品库或详情页。
  // 默认 user，只有超管能显式切 internal；恢复 user 同样留审计，避免“作品怎么没了”无从追溯。
  app.post<{ Params: { id: string }; Body: AdminCreativeJobAudienceRequest }>(
    '/admin/creative/jobs/:id/audience',
    async (req, reply): Promise<AdminCreativeJobAudienceResult | void> => {
      const actor = actorOf(req);
      try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
      const audience = req.body?.audience;
      if (audience !== 'user' && audience !== 'internal') {
        return reply.code(422).send({ error: 'audience 只能是 user 或 internal', code: 'AUDIENCE_INVALID' });
      }
      const existing = await prisma.creativeJob.findUnique({ where: { id: req.params.id }, select: { id: true, audience: true } });
      if (!existing) return reply.code(404).send({ error: '任务不存在', code: 'NOT_FOUND' });
      if (audience === 'user') {
        const sampleSource = await prisma.creativeDirectionSample.findFirst({
          where: { sourceJobId: existing.id }, select: { id: true },
        });
        if (sampleSource) {
          return reply.code(409).send({
            error: '该任务已作为方向样例来源，必须保持内部任务', code: 'DIRECTION_SAMPLE_SOURCE_INTERNAL',
          });
        }
      }
      await prisma.creativeJob.update({ where: { id: existing.id }, data: { audience } });
      await recordAudit({
        action: 'admin.creative.job.audience',
        payload: { by: actorName(actor), jobId: existing.id, before: existing.audience, after: audience },
      });
      return { ok: true, jobId: existing.id, audience };
    },
  );

  // 重试失败任务：failed → pending + attempts 清零。**不重复扣费**，也**不动 chargedAt/refundedAt**。
  //
  // 为什么一个字段都不能碰（想清楚再改，这里是资金路径）：
  //   失败任务通常已经幂等退过款（refundedAt 非空），语义是「这次没交付，钱已还给用户」。
  //   运营点重试 = 出于善意再免费跑一次，成功则用户白得一张（这正是运营处置系统性失败时想要的）。
  //   若把 refundedAt 清空想「让这笔钱重新算作已消费」，会踩两个坑：
  //     ① 重试再失败 → refundJob 抢占成功 → 又退一次 10 钻，而用户只付过一次 → 白送 10 钻（资损）；
  //     ② 退款幂等这条不变式被破坏，之后任何一条失败路径都可能重复退。
  //   所以：保留 refundedAt，让 refundJob 天然把后续退款请求判为「已退过」。
  app.post<{ Params: { id: string } }>('/admin/creative/jobs/:id/retry', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const job = await prisma.creativeJob.findUnique({ where: { id: req.params.id } });
    if (!job) return reply.code(404).send({ error: '任务不存在', code: 'NOT_FOUND' });
    if (job.status !== 'failed') {
      return reply.code(409).send({ error: `只有失败任务可重试（当前 ${job.status}）`, code: 'JOB_NOT_RETRIABLE' });
    }
    const r = await prisma.creativeJob.updateMany({
      where: { id: job.id, status: 'failed' },
      data: { status: 'pending', progress: null, attempts: 0, errorCode: null, errorMessage: null, completedAt: null, startedAt: null },
    });
    if (r.count === 0) return reply.code(409).send({ error: '任务状态已变化，请刷新重试', code: 'JOB_NOT_RETRIABLE' });
    await recordAudit({
      tenantId: job.tenantId, userId: job.userId, action: 'admin.creative.job.retry',
      payload: {
        by: actorName(actor), jobId: job.id, prevErrorCode: job.errorCode, prevAttempts: job.attempts,
        // 已退款的任务重试成功 = 免费补发一张，落审计便于成本核对。
        alreadyRefunded: !!job.refundedAt, creditCost: job.creditCost,
      },
    });
    return { ok: true, jobId: job.id, status: 'pending' };
  });

  /* ─────────── 短视频克隆动作的钻石定价（数字人 / 专属声音） ───────────
   * 与上面那段海报配置同一套路，理由也同一套：配置持久化 = FeatureFlag 单行
   * id='video-clone-pricing' 的 payload（详见 services/video/pricing.ts 文件头），
   * 写操作 requireSuper（改价直接影响营收，与套餐改价、海报改价同级），读沿用插件级 requireAdmin。
   *
   * 在此之前这四个价只存在于 pricing.ts 的 FALLBACK 常量里 —— 也就是说「定价归运营后台」
   * 这条铁律对克隆动作只是纸面上的：运营没有任何入口能改，`configured` 永远是 false。
   * 这两个路由就是把它变成真的。
   *
   * GET 用 fresh=true 绕过 60s 读缓存：后台必须读得回自己刚写的值，否则运营会以为没保存上
   * 而重复提交（C 端热路径照旧走缓存，见 GET /video/clone-pricing）。
   */
  /* ── 平台后台：按产品分区 ────────────────────────────────────────────────
   *
   * 不给每个小程序各配一个后台。产品专属的面很少（爱速拍只有模板、单价、供应商对账），
   * 而共享的那些 —— AI 端点与路由、账号与角色、审计、SKU、钱包流水 —— 复制 N 份的代价
   * 远大于收益，其中角色管理最不该分叉。所以是**一个后台、按产品分区、权限键用 productCode**。
   */

  /** 当前操作者能看见哪些产品。后台据此渲染分区；超管拿到全集。 */
  app.get('/admin/products', async (req) => {
    const actor = actorOf(req);
    const allowed = await accessibleProductCodes(actor);
    const all = productCodes();
    return {
      all,
      accessible: allowed === null ? all : all.filter((c) => allowed.has(c)),
      /** 超管：隐式全部，前端据此不显示「申请授权」这类入口。 */
      superActor: isSuperActor(actor),
    };
  });

  /**
   * 分产品的钻石账。
   *
   * 一个账号一个钱包，归属记在流水行上（credit_ledger.productCode）：
   * delta>0 记「从哪个产品的充值入口卖出去的」，delta<0 记「花在哪个产品上」。
   * 「军师打通爱速拍出片」因此不需要跨钱包转账，收入与消耗各归各的，账仍然是通的。
   *
   * 归属为空的历史流水单列 `unattributed`，不摊进任何产品 —— 摊了就是编造归属。
   */
  app.get<{ Querystring: { from?: string; to?: string } }>('/admin/products/ledger', async (req, reply) => {
    const actor = actorOf(req);
    // 不传 to 就没有上界（见 productLedgerSlices 里那段关于库钟的注释）。
    const to = req.query?.to ? new Date(req.query.to) : undefined;
    const anchor = to ?? new Date();
    const from = req.query?.from ? new Date(req.query.from) : new Date(anchor.getTime() - 30 * 24 * 3600 * 1000);
    if (Number.isNaN(from.getTime()) || (to && Number.isNaN(to.getTime())) || (to && from >= to)) {
      return reply.code(422).send({ error: '时间区间非法', code: 'ADMIN_RANGE_INVALID' });
    }
    // 窗口上限。没有上限的话 `from=1970-01-01` 会让四次聚合扫全表，事务撞上超时后整屏 500。
    // 与其让它跑到超时再报错，不如在这里说清楚「最多看两年」。
    const MAX_WINDOW_MS = 730 * 24 * 3600 * 1000;
    if (anchor.getTime() - from.getTime() > MAX_WINDOW_MS) {
      return reply.code(422).send({ error: '时间范围最多两年，请缩小区间', code: 'ADMIN_RANGE_TOO_WIDE' });
    }
    const slices = await productLedgerSlices(from, to);
    const allowed = await accessibleProductCodes(actor);
    // 只给看得见的产品。unattributed 是历史遗留，只有超管该看到 —— 普通运营看到它
    // 只会以为自己产品的账少了一块。
    const visible = allowed === null ? slices : slices.filter((row) => allowed.has(row.productCode));
    return { from: from.toISOString(), to: to ? to.toISOString() : null, slices: visible };
  });

  /** 某个运营账号被授权了哪些产品。 */
  app.get<{ Params: { id: string } }>('/admin/accounts/:id/products', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const rows = await prisma.adminProductAccess.findMany({
      where: { accountId: req.params.id },
      select: { productCode: true, role: true, createdAt: true },
      orderBy: { productCode: 'asc' },
    });
    return { accountId: req.params.id, grants: rows };
  });

  /**
   * 授予 / 调整 / 收回一个运营账号对某产品的权限。
   * `role: null` = 收回。只有超管能改，且每次都留审计 —— 权限变更是最需要能倒查的一类操作。
   */
  app.put<{ Params: { id: string }; Body: { productCode?: string; role?: 'viewer' | 'editor' | null } }>(
    '/admin/accounts/:id/products', async (req, reply) => {
      const actor = actorOf(req);
      try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
      const productCode = String(req.body?.productCode ?? '');
      if (!isProductCode(productCode)) {
        return reply.code(422).send({ error: '未知的产品码', code: 'ADMIN_PRODUCT_UNKNOWN' });
      }
      const account = await prisma.adminAccount.findUnique({ where: { id: req.params.id }, select: { id: true } });
      if (!account) return reply.code(404).send({ error: '运营账号不存在', code: 'ADMIN_ACCOUNT_NOT_FOUND' });
      const role = req.body?.role ?? null;
      if (role !== null && role !== 'viewer' && role !== 'editor') {
        return reply.code(422).send({ error: 'role 只能是 viewer / editor / null', code: 'ADMIN_ROLE_INVALID' });
      }
      if (role === null) {
        await prisma.adminProductAccess.deleteMany({ where: { accountId: req.params.id, productCode } });
      } else {
        await prisma.adminProductAccess.upsert({
          where: { productCode_accountId: { productCode, accountId: req.params.id } },
          create: { productCode, accountId: req.params.id, role },
          update: { role },
        });
      }
      await recordAudit({
        tenantId: null, userId: null, action: 'admin.product.access',
        payload: { accountId: req.params.id, productCode, role, by: actorAccountId(actor) ?? 'master' },
      });
      return { ok: true, productCode, role };
    });

  /* ─────────── 爱速拍 · 出片对账台 ───────────
   * VideoCreditHold 是唯一一张记着「用户的钻石已经扣了、片子还没交付」的表，
   * 在这之前运营后台一行都读不到它。定时任务（video-maintenance-sweep /
   * clip-render-notification）已经在兜底，但兜底失败时没人看得见 —— 这几条路由是那双眼睛。
   */

  app.get<{ Querystring: { days?: string; from?: string; to?: string } }>(
    '/admin/video/ops', async (req, reply): Promise<AdminClipOpsView | undefined> => {
      try { await requireProductAccess(actorOf(req), CLIP_OPS_PRODUCT, 'viewer'); }
      catch (e) { sendErr(reply, e, 403); return undefined; }
      const range = parseAdminRange(req.query, 30);
      return clipOpsSummary(range.from, range.toExclusive);
    });

  app.get<{ Querystring: { status?: string; days?: string; from?: string; to?: string; page?: string; pageSize?: string } }>(
    '/admin/video/holds', async (req, reply): Promise<AdminClipHoldListView | undefined> => {
      try { await requireProductAccess(actorOf(req), CLIP_OPS_PRODUCT, 'viewer'); }
      catch (e) { sendErr(reply, e, 403); return undefined; }
      const range = parseAdminRange(req.query, 30);
      return listClipHolds({
        // 非法状态当「不筛」而不是报错：这是个筛选器，不是业务参数，
        // 前端换个词、链接被手改过，都不该让页面变成一个错误。
        status: normalizeHoldStatus(req.query.status),
        from: range.from,
        toExclusive: range.toExclusive,
        page: Number(req.query.page) || 1,
        pageSize: Number(req.query.pageSize) || 30,
      });
    });

  /**
   * 手工对单：按 clientRequestId 向上游查单，能补交就补交，明确被拒才退款。
   *
   * 判定完全复用 videoSubmissionProbe + 定时任务那条路径，这里不另写一套规则 ——
   * 两套判定迟早会分叉，而分叉的结果是「定时任务说该退、手工说不该退」这种最难查的账。
   *
   * 三条硬规矩：
   *   · 只处理还没拿到上游锚点的单。已经有 jobId 的由 clip-render-notification 推进，
   *     手工插一脚只会和它抢同一行。
   *   · 问不清（网络错、上游 5xx）**绝不退款** —— 上游可能已经在跑了，退了就是白送一次出片。
   *   · refunded 是终点，不许被写回 settled（refundVideoHold / settleVideoJob 自己守着）。
   */
  app.post<{ Params: { id: string } }>(
    '/admin/video/holds/:id/reconcile', async (req, reply): Promise<AdminClipReconcileResult | undefined> => {
      const actor = actorOf(req);
      // 两道闸叠加，同 clone-pricing：动钱的操作保持超管门槛，产品维度是额外一道。
      try { requireSuper(actor); } catch (e) { sendErr(reply, e, 403); return undefined; }
      try { await requireProductAccess(actor, CLIP_OPS_PRODUCT, 'editor'); }
      catch (e) { sendErr(reply, e, 403); return undefined; }

      const hold = await prisma.videoCreditHold.findUnique({ where: { id: req.params.id } });
      if (!hold) { reply.code(404).send({ error: '这单不存在', code: 'CLIP_HOLD_NOT_FOUND' }); return undefined; }
      if (hold.upstreamJobId || !(UNANCHORED_STATUSES as readonly string[]).includes(hold.status)) {
        reply.code(409).send({
          error: `这单是「${holdStatusLabel(hold.status)}」，不需要也不能手工查单：拿到上游任务号之后由出片完成扫描推进`,
          code: 'CLIP_HOLD_NOT_RECONCILABLE',
        });
        return undefined;
      }

      const probe = await videoSubmissionProbe(hold).catch(() => ({ outcome: 'unknown' as const }));
      let refunded = false;
      let message = '';
      if (probe.outcome === 'accepted') {
        // attachVideoJob 是条件更新：这单在我们查上游那几秒里可能已经被别的路径退款或结算了。
        // 回填没落上就别宣称回填成功 —— 运营看到「已回填」却查不到任务号，只会以为后台在骗人。
        const attached = await attachVideoJob(hold.id, probe.jobId);
        if (attached && probe.status && probe.status !== 'queued') await settleVideoJob(probe.jobId, probe.status);
        message = attached
          ? `上游其实收了（任务 ${probe.jobId}），已回填任务号，后续交给出片完成扫描`
          : `上游其实收了（任务 ${probe.jobId}），但这单在查单期间已被其它路径收口，未改动它的状态`;
      } else if (probe.outcome === 'rejected') {
        const row = await refundVideoHold(hold.id, probe.reason ?? 'submit_rejected').catch(() => null);
        refunded = row?.status === 'refunded';
        message = refunded
          ? `上游明确拒绝（${probe.reason ?? '未给原因'}），${hold.credits} 钻石已退回`
          : '上游明确拒绝，但这单已经是终态，未重复退款';
      } else {
        await markVideoSubmissionUnknown(hold.id);
        message = '上游没给准话（网络错或 5xx）。这单原样保留，不退款 —— 上游可能已经在跑了，退了就是白送一次出片。稍后再试';
      }

      await recordAudit({
        tenantId: hold.tenantId, userId: hold.userId, action: 'admin.clip.hold.reconcile',
        payload: { holdId: hold.id, outcome: probe.outcome, refunded, credits: hold.credits, by: actorAccountId(actor) ?? 'master' },
      });
      const after = await prisma.videoCreditHold.findUnique({ where: { id: hold.id } });
      return {
        outcome: probe.outcome,
        status: after?.status ?? hold.status,
        statusLabel: holdStatusLabel(after?.status ?? hold.status),
        upstreamJobId: after?.upstreamJobId ?? null,
        refunded,
        message,
      };
    });

  /* ─────────── 爱速拍 · 模板货架 ───────────
   * 模板就是爱速拍的首页，内容即产品。这两条代理到 AIStar 的 service token 运营面
   * （ClipServiceAdminController），只做看和上下架 —— 创建与整体编辑是内容创作，不在后台做。
   */

  app.get('/admin/video/templates', async (req, reply): Promise<ClipAdminTemplate[] | undefined> => {
    try { await requireProductAccess(actorOf(req), CLIP_OPS_PRODUCT, 'viewer'); }
    catch (e) { sendErr(reply, e, 403); return undefined; }
    // 上游挂了要如实报 502，不能吞成空数组 —— 「一个模板都没有」和「问不到」在运营眼里
    // 是完全不同的两件事，前者会让人以为货架被清空了。
    try { return await listClipTemplates(); }
    catch (e) { sendErr(reply, e, 502); return undefined; }
  });

  app.put<{ Params: { id: string }; Body: { status?: string } }>(
    '/admin/video/templates/:id/status', async (req, reply): Promise<ClipAdminTemplate | undefined> => {
      const actor = actorOf(req);
      // 上下架直接改变小程序首页看得到什么，是对外动作，与改价同级：超管 + 产品 editor 两道叠加。
      try { requireSuper(actor); } catch (e) { sendErr(reply, e, 403); return undefined; }
      try { await requireProductAccess(actor, CLIP_OPS_PRODUCT, 'editor'); }
      catch (e) { sendErr(reply, e, 403); return undefined; }
      const status = req.body?.status;
      if (status !== 'published' && status !== 'draft') {
        reply.code(422).send({ error: '状态只能是 published 或 draft', code: 'CLIP_TEMPLATE_STATUS_INVALID' });
        return undefined;
      }
      let row: ClipAdminTemplate;
      try { row = await setClipTemplateStatus(req.params.id, status); }
      catch (e) { sendErr(reply, e, 502); return undefined; }
      await recordAudit({
        action: 'admin.clip.template.status',
        payload: { templateId: req.params.id, status, by: actorAccountId(actor) ?? 'master' },
      });
      return row;
    });

  /**
   * 六档生成单价（只读）。配在 AIStar 的 Spring 配置里，后台改不了 —— 见
   * services/video/opsConsole.ts 的 clipGenerationPricing。至少让运营看得见：
   * 连单价是多少都不知道，就没法判断「这个价对不对」。
   */
  /**
   * 供应商（石榴）总览：额度快照 + 与我方 DB 的对账。**只读，实时打上游。**
   *
   * 独立运营要能回答两件事：数字人 / 声音的槽位还剩几个（用完了用户就练不了新形象，
   * 而且是在用户点下去之后才失败），以及两边有没有对不上的对象（孤儿 = 供应商那边有、
   * 我们这边没有，每个月照样按它收钱）。
   */
  app.get('/admin/video/vendor', async (req, reply): Promise<ClipVendorOverview | undefined> => {
    try { await requireProductAccess(actorOf(req), CLIP_OPS_PRODUCT, 'viewer'); }
    catch (e) { sendErr(reply, e, 403); return undefined; }
    try { return await clipVendorOverview(); }
    catch (e) { sendErr(reply, e, 502); return undefined; }
  });

  app.get('/admin/video/generation-pricing', async (req, reply): Promise<ClipGenerationPricing | undefined> => {
    try { await requireProductAccess(actorOf(req), CLIP_OPS_PRODUCT, 'viewer'); }
    catch (e) { sendErr(reply, e, 403); return undefined; }
    try { return await clipGenerationPricing(); }
    catch (e) { sendErr(reply, e, 502); return undefined; }
  });

  /**
   * 整组核定六档生成单价。
   *
   * 两道闸叠加，与克隆定价同一形制：改价是营收动作（requireSuper），
   * 外加产品维度（requireProductAccess editor）。落审计 —— 改价必须能倒查是谁改的。
   */
  app.put<{ Body: ClipGenerationPricingUpdate }>(
    '/admin/video/generation-pricing', async (req, reply): Promise<ClipGenerationPricing | undefined> => {
      const actor = actorOf(req);
      try { requireSuper(actor); } catch (e) { sendErr(reply, e, 403); return undefined; }
      try { await requireProductAccess(actor, CLIP_OPS_PRODUCT, 'editor'); }
      catch (e) { sendErr(reply, e, 403); return undefined; }

      const b = req.body ?? ({} as ClipGenerationPricingUpdate);
      const KEYS = [
        'creditPerAvatarSecond', 'creditPerImage', 'creditPerT2vSecond',
        'creditPerI2vSecond', 'creditPerAssemble', 'creditPerKChar',
      ] as const;
      // 六个都要给。少给一个就落到上游的「整组核定」语义里，把没人看过的兜底值升格成
      // 「运营配过的价」—— 在这里先挡一道，报错话术比上游的更贴运营的语境。
      //
      // **上限必须在这里就卡死。** 只查 isInteger 和非负是不够的（codex 2026-09-11 审出）：
      // 传 4294967296 能过这一关，到了 Java 侧 `Number.intValue()` 截断成 0 ——
      // 一个「太大了」的输入静默变成「这一档免费」。用 isSafeInteger + 上限双重挡住：
      // 前者排掉超出 double 精度的数（再大的数连相等比较都不可靠），后者对齐上游的 MAX。
      const MAX_PRICE = 1_000_000;
      const bad = KEYS.filter((k) => {
        const v = b[k];
        return !Number.isSafeInteger(v) || (v as number) < 0 || (v as number) > MAX_PRICE;
      });
      if (bad.length) {
        reply.code(422).send({
          error: `这六档要一起核定，每档都得是 0 到 ${MAX_PRICE} 之间的整数（缺 / 不合法：${bad.join('、')}）`,
          code: 'CLIP_PRICING_INVALID',
        });
        return undefined;
      }
      // 逐字段取，不用 Object.fromEntries 拼 —— 那样拼出来的是 index signature，
      // 类型上与契约不重合，真漏一个字段编译器也不会说话。
      const next: ClipGenerationPricingUpdate = {
        creditPerAvatarSecond: b.creditPerAvatarSecond,
        creditPerImage: b.creditPerImage,
        creditPerT2vSecond: b.creditPerT2vSecond,
        creditPerI2vSecond: b.creditPerI2vSecond,
        creditPerAssemble: b.creditPerAssemble,
        creditPerKChar: b.creditPerKChar,
      };
      let row: ClipGenerationPricing;
      try {
        row = await saveClipGenerationPricing({ ...next, operator: actorAccountId(actor) ?? 'master' });
      } catch (e) { sendErr(reply, e, 502); return undefined; }
      await recordAudit({
        action: 'admin.clip.generation-pricing',
        payload: { ...next, by: actorAccountId(actor) ?? 'master' },
      });
      return row;
    });

  /**
   * 把一条**自己的**草稿存成模板。
   *
   * 属主取的是**当前后台账号上绑的那个小程序账号**（AdminAccount.linkedUserId），
   * 不接受请求体传 —— 上游那句「只能存自己的草稿」得由这一侧把「自己」定死才成立。
   */
  app.post<{ Body: ClipTemplateFromProject }>(
    '/admin/video/templates/from-project', async (req, reply): Promise<ClipAdminTemplate | undefined> => {
      const actor = actorOf(req);
      try { requireSuper(actor); } catch (e) { sendErr(reply, e, 403); return undefined; }
      try { await requireProductAccess(actor, CLIP_OPS_PRODUCT, 'editor'); }
      catch (e) { sendErr(reply, e, 403); return undefined; }

      const b = req.body ?? ({} as ClipTemplateFromProject);
      const required = { projectId: b.projectId, name: b.name, industry: b.industry, themeKey: b.themeKey, description: b.description };
      const blank = Object.entries(required).filter(([, v]) => !String(v ?? '').trim()).map(([k]) => k);
      if (blank.length) {
        reply.code(422).send({ error: `还缺：${blank.join('、')}`, code: 'CLIP_TEMPLATE_INVALID' });
        return undefined;
      }

      // **属主只认账号上绑的那一个，不接受请求体里传进来的 userId。**
      // 原来是信 body（codex 2026-09-11 审出）：超管填任意受害者的 userId + projectId，
      // 上游的属主校验会以**受害者**的身份通过 —— 别人的私有草稿就被复制成了全平台模板。
      // 上游那句「只能存自己的草稿」得由这一侧把「自己」定死才成立。
      const accountId = actorAccountId(actor);
      const linked = accountId
        ? (await prisma.adminAccount.findUnique({ where: { id: accountId }, select: { linkedUserId: true } }))?.linkedUserId
        : null;
      if (!linked) {
        reply.code(409).send({
          error: accountId
            ? '这个后台账号还没绑定小程序账号。到「配置 · 运营账户」里绑定之后，才能把自己的草稿存成模板'
            : '主令牌没有对应的小程序账号，改用后台账号登录再操作',
          code: 'ADMIN_ACCOUNT_NOT_LINKED',
        });
        return undefined;
      }
      const user = await prisma.user.findUnique({ where: { id: linked }, select: { id: true, tenantId: true } });
      if (!user) { reply.code(404).send({ error: '绑定的小程序账号已不存在，请重新绑定', code: 'ADMIN_USER_NOT_FOUND' }); return undefined; }

      let row: ClipAdminTemplate;
      try {
        row = await publishClipTemplateFromProject(user.id, user.tenantId, {
          projectId: String(b.projectId).trim(),
          name: String(b.name).trim(),
          industry: String(b.industry).trim(),
          themeKey: String(b.themeKey).trim(),
          description: String(b.description).trim(),
          ...(b.templateId ? { templateId: String(b.templateId).trim() } : {}),
          ...(b.keepText === false ? { keepText: false } : {}),
        });
      } catch (e) { sendErr(reply, e, 502); return undefined; }
      await recordAudit({
        tenantId: user.tenantId, userId: user.id, action: 'admin.clip.template.from-project',
        payload: { templateId: row.id, projectId: b.projectId, by: actorAccountId(actor) ?? 'master' },
      });
      return row;
    });

  app.get('/admin/video/clone-pricing', async (req, reply): Promise<AdminClonePricing | undefined> => {
    // 爱速拍的面：非超管要被授予 quickreel 才看得到
    try { await requireProductAccess(actorOf(req), PRODUCT.quickreel, 'viewer'); }
    catch (e) { sendErr(reply, e, 403); return undefined; }
    return clonePricingView(await clonePricing({ fresh: true }));
  });

  app.put<{ Body: AdminClonePricingUpdate }>('/admin/video/clone-pricing', async (req, reply) => {
    const actor = actorOf(req);
    // 两道闸叠加，不是替换：
    //   · requireSuper —— 既有政策，改价是营收动作，与套餐改价、海报改价同级（videoClonePricing 用例写明了）。
    //     加产品分区不该顺手把营收管控放松掉，那是两件事。
    //   · requireProductAccess —— 新加的产品维度。超管隐式拥有全部产品，所以这一道对他是空转；
    //     它挡的是「以后把改价下放给产品运营」时，别忘了他还得先被授予这个产品。
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    try { await requireProductAccess(actor, PRODUCT.quickreel, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    const before = clonePricingView(await clonePricing({ fresh: true }));
    try {
      const after = clonePricingView(await updateClonePricing(req.body ?? {}));
      await recordAudit({
        action: 'admin.video.clonePricing.update',
        payload: {
          by: actorName(actor),
          // 四档全记 before/after：改价是可复核动作，事后要能答「谁在什么时候把哪一档从多少改到多少」。
          before, after,
          // 首次核定要单独看得出来：这一笔把 TODO(定价待运营核定) 的兜底价换成了真实定价，
          // 是这套价格从「占位」变成「承诺」的那一刻。
          firstTimeConfigured: !before.configured,
        },
      });
      return after;
    } catch (e) {
      return sendErr(reply, e, 422);
    }
  });

  // —— 用户上下文中心：个人档案 + 长期记忆（按顾问）+ 知识库文档（观测与纠偏） ——
  app.get<{ Params: { id: string } }>('/admin/users/:id/context', async (req, reply) => {
    const view = await userContextView(req.params.id);
    if (!view) return reply.code(404).send({ error: 'user not found' });
    return view;
  });

  // 删除某用户的一条长期记忆（纠正脏记忆 / 隐私删除）
  app.delete<{ Params: { id: string; mid: string } }>('/admin/users/:id/memories/:mid', async (req, reply) => {
    const user = await prisma.user.findUnique({ where: { id: req.params.id }, select: { tenantId: true } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    await deleteUserMemory(user.tenantId, req.params.id, req.params.mid);
    await recordAudit({ tenantId: user.tenantId, userId: req.params.id, action: 'admin.user.memory.delete', payload: { memoryId: req.params.mid } });
    return { ok: true };
  });

  // —— P1-C4：按 agent 跨用户浏览/纠正记忆（治理 auto-learn 写入的脏记忆，此前后台只能按单用户查删）——
  app.get<{ Params: { key: string }; Querystring: { limit?: string; tenantId?: string } }>('/admin/agents/:key/memories', async (req): Promise<AdminAgentMemoryView> => {
    // tenantId 可选：传入则限定单租户作用域（治理时聚焦某企业），不传 = 平台级全量。
    const tenantId = req.query.tenantId?.trim() || undefined;
    return { items: await listAgentMemories(req.params.key, Number(req.query.limit) || 200, tenantId) };
  });
  app.delete<{ Params: { key: string; mid: string }; Querystring: { tenantId?: string } }>('/admin/agents/:key/memories/:mid', async (req, reply) => {
    const tenantId = req.query.tenantId?.trim() || undefined;
    const ok = await deleteAgentMemory(req.params.key, req.params.mid, tenantId);
    if (!ok) return reply.code(404).send({ error: 'not found' });
    await recordAudit({ tenantId, action: 'admin.agent.memory.delete', payload: { agentKey: req.params.key, memoryId: req.params.mid, tenantScoped: !!tenantId } });
    return { ok: true };
  });

  // 某用户知识项详情（切片钻入 + 每片向量维度）
  app.get<{ Params: { id: string; kid: string } }>('/admin/users/:id/knowledge/:kid', async (req, reply) => {
    const item = await prisma.knowledgeItem.findFirst({
      where: { id: req.params.kid, userId: req.params.id },
      select: { tenantId: true },
    });
    if (!item) return reply.code(404).send({ error: 'knowledge not found' });
    const detail = await getKnowledgeDetail(item.tenantId, req.params.kid);
    if (!detail) return reply.code(404).send({ error: 'knowledge not found' });
    return detail;
  });

  // 删除某用户知识项（含 OSS 原件）
  app.delete<{ Params: { id: string; kid: string } }>('/admin/users/:id/knowledge/:kid', async (req, reply) => {
    const item = await prisma.knowledgeItem.findFirst({
      where: { id: req.params.kid, userId: req.params.id },
      select: { tenantId: true },
    });
    if (!item) return reply.code(404).send({ error: 'knowledge not found' });
    await deleteKnowledge(item.tenantId, req.params.kid);
    await recordAudit({ tenantId: item.tenantId, userId: req.params.id, action: 'admin.user.knowledge.delete', payload: { itemId: req.params.kid } });
    return { ok: true };
  });

  // 重嵌某用户知识项（从已存正文重新切片+向量化）
  app.post<{ Params: { id: string; kid: string } }>('/admin/users/:id/knowledge/:kid/reembed', async (req, reply) => {
    const item = await prisma.knowledgeItem.findFirst({
      where: { id: req.params.kid, userId: req.params.id },
      select: { tenantId: true },
    });
    if (!item) return reply.code(404).send({ error: 'knowledge not found' });
    const r = await reembedItem(item.tenantId, req.params.kid);
    await recordAudit({ tenantId: item.tenantId, userId: req.params.id, action: 'admin.user.knowledge.reembed', payload: { itemId: req.params.kid, chunks: r.chunks } });
    return r;
  });

  // 后台代用户上传文档（multipart 单文件）
  app.post<{ Params: { id: string } }>('/admin/users/:id/knowledge/upload', async (req, reply) => {
    const user = await prisma.user.findUnique({ where: { id: req.params.id } });
    if (!user) return reply.code(404).send({ error: 'user not found' });
    let data;
    try { data = await req.file(); } catch { return reply.code(413).send({ error: '文件过大（上限 20MB）' }); }
    if (!data) return reply.code(400).send({ error: '未收到文件' });
    let buf: Buffer;
    try { buf = await data.toBuffer(); } catch { return reply.code(413).send({ error: '文件过大（上限 20MB）' }); }
    if (data.file.truncated || buf.length > 20 * 1024 * 1024) return reply.code(413).send({ error: '文件过大（上限 20MB）' });
    if (!buf.length) return reply.code(400).send({ error: '空文件' });
    const r = await ingestUploadedFile({ tenantId: user.tenantId, userId: user.id, fileName: data.filename || '未命名文件', mime: data.mimetype, buf });
    await recordAudit({ tenantId: user.tenantId, userId: user.id, action: 'admin.user.knowledge.upload', payload: { itemId: r.id, fileName: data.filename } });
    return r;
  });

  // —— 消耗管理：按用户汇总算力赠送、消耗与余额 ——
  /**
   * 钻石消耗。`?product=` 把「发放 / 消耗」切到某个产品；不传 = 全部合计（原行为）。
   *
   * 余额相关的两个数（currentBalanceTotal / unlimitedUsers）**不跟着切**：钱包只有一个，
   * 没有「爱速拍的余额」这回事。切了就是造一个不存在的负债数出来。
   */
  app.get<{ Querystring: { product?: string } }>('/admin/usage', async (req, reply): Promise<AdminUsageView | undefined> => {
    const actor = actorOf(req);
    const raw = String(req.query?.product ?? '').trim();
    if (raw && !isProductCode(raw)) {
      reply.code(422).send({ error: '未知的产品码', code: 'ADMIN_PRODUCT_UNKNOWN' });
      return undefined;
    }
    // 想按产品看，就得有那个产品的权限。
    if (raw) {
      try { await requireProductAccess(actor, raw, 'viewer'); }
      catch (e) { sendErr(reply, e, 403); return undefined; }
    }
    // **不传 product 不等于放行全量。** 原来只在传了 product 时才查权限，于是一个
    // 没有任何产品授权的 operator 只要不带这个参数（或带 `?product=%20`，trim 后为空），
    // 就能拿到全平台的用户名单与汇总 —— 这个查询串成了绕过分区的后门
    // （codex 2026-09-11 审出）。现在：超管照旧看全量；非超管一律收窄到自己被授予的产品，
    // 一个都没有就是空视图，而不是全量。
    const allowed = await accessibleProductCodes(actor);
    const scope = raw ? [raw] : (allowed === null ? undefined : [...allowed]);
    const users = await buildAdminUsers(scope);
    const activeSince = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [reportCount, creditEvents] = await Promise.all([
      prisma.deliverable.count(),
      prisma.creditLedger.count(scope ? { where: { productCode: { in: scope } } } : undefined),
    ]);
    return {
      productCode: raw || null,
      summary: {
        registeredUsers: users.length,
        activeUsers: users.filter((u) => u.lastSessionAt && new Date(u.lastSessionAt) >= activeSince).length,
        totalGranted: users.reduce((sum, u) => sum + u.totalGranted, 0),
        totalSpent: users.reduce((sum, u) => sum + u.totalSpent, 0),
        currentBalanceTotal: users.reduce((sum, u) => sum + (u.creditBalance > 0 ? u.creditBalance : 0), 0),
        unlimitedUsers: users.filter((u) => u.creditBalance < 0).length,
        reportCount,
        creditEvents,
      },
      users: [...users].sort((a, b) => b.totalSpent - a.totalSpent),
    };
  });

  // —— Token 用量看板（计费 P1·旁路统计，不参与按次扣费）：近 N 天 token 与估算成本，按模型/天/Top 用户 ——
  app.get<{ Querystring: { days?: string; from?: string; to?: string } }>('/admin/token-usage', async (req): Promise<AdminTokenUsageView> => {
    const range = parseAdminRange(req.query, 30);
    return tokenUsageSummary({ ...range, range: range.view });
  });

  // —— 可观测（调用诊断）：每次 LLM 调用的耗时/状态/错误/工具调用，含错误与 mock ——
  app.get<{ Querystring: {
    days?: string; from?: string; to?: string; status?: string; agentKey?: string; page?: string; pageSize?: string;
  } }>('/admin/observability', async (req): Promise<AdminTraceListView> => {
    const range = parseAdminRange(req.query, 7);
    return listTraces({
      ...range,
      range: range.view,
      status: req.query.status,
      agentKey: req.query.agentKey,
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.pageSize) || 50,
    });
  });
  app.get<{ Params: { id: string } }>('/admin/observability/:id', async (req, reply): Promise<AdminTraceDetail | void> => {
    const t = await getTrace(req.params.id);
    if (!t) return reply.code(404).send({ error: 'not found' });
    return t;
  });

  // —— P1-B5：审核日志（此前 moderation_log 写完无读取入口，运营看不到拦了什么）——
  app.get<{ Querystring: { verdict?: string; refType?: string; limit?: string } }>('/admin/moderation-logs', async (req): Promise<AdminModerationLogView> => {
    return { items: await listModerationLogs({ verdict: req.query.verdict, refType: req.query.refType, limit: Number(req.query.limit) || 100 }) };
  });

  // 新审计工作台接口：服务端筛选 + 精确分页 + 自定义日期；旧数组接口保留给兼容调用与历史测试。
  app.get<{ Querystring: {
    days?: string; from?: string; to?: string; includeAdmin?: string; includeMetrics?: string;
    action?: string; userId?: string; status?: string; q?: string; page?: string; pageSize?: string;
  } }>('/admin/audit-view', async (req): Promise<AdminAuditListView> => {
    const range = parseAdminRange(req.query, 30);
    return adminAuditView({
      ...range,
      range: range.view,
      includeAdmin: req.query.includeAdmin === 'true' || req.query.includeAdmin === '1',
      includeMetrics: req.query.includeMetrics === 'true' || req.query.includeMetrics === '1',
      action: req.query.action,
      userId: req.query.userId,
      status: req.query.status,
      q: req.query.q,
      page: Number(req.query.page) || 1,
      pageSize: Number(req.query.pageSize) || 50,
    });
  });

  // —— 审计日志：默认看用户 API / 登录尝试；后台自身行为可用 includeAdmin=true 显式查看 ——
  app.get<{ Querystring: { limit?: string; userId?: string; action?: string; includeAdmin?: string; includeMetrics?: string } }>(
    '/admin/audit-logs',
    async (req): Promise<AdminAuditItem[]> => {
      const take = Math.min(Math.max(Number(req.query.limit ?? 100) || 100, 1), 200);
      const includeAdmin = req.query.includeAdmin === 'true' || req.query.includeAdmin === '1';
      const includeMetrics = req.query.includeMetrics === 'true' || req.query.includeMetrics === '1';
      const exclusions: Prisma.AuditLogWhereInput[] = [];
      if (!includeAdmin && !req.query.action) exclusions.push({ action: { startsWith: 'admin.' } });
      const where: Prisma.AuditLogWhereInput = {
        ...(req.query.userId ? { userId: req.query.userId } : {}),
        ...(req.query.action ? { action: req.query.action } : {}),
        ...(exclusions.length ? { NOT: exclusions } : {}),
      };
      // 兼容修复前已经写入的 Prometheus 抓取记录。Prisma 的 JSON path `NOT equals`
      // 会把「payload 里根本没有 path」的正常业务日志也按 SQL NULL 一起排掉，不能直接塞进 where。
      // 因此分批向后取并在服务层跳过 /api/metrics，直到凑满用户要看的数量；新抓取已不再入库。
      const logs = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20 && logs.length < take; page++) {
        const batch = await prisma.auditLog.findMany({
          where,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: includeMetrics ? take : 500,
          ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        });
        if (!batch.length) break;
        for (const log of batch) {
          const payload = log.payloadJson as { path?: unknown } | null;
          if (!includeMetrics && payload?.path === '/api/metrics') continue;
          logs.push(log);
          if (logs.length >= take) break;
        }
        cursor = batch[batch.length - 1]?.id;
        if (batch.length < (includeMetrics ? take : 500)) break;
      }
      const userIds = [...new Set(logs.map((l) => l.userId).filter(Boolean))] as string[];
      const tenantIds = [...new Set(logs.map((l) => l.tenantId).filter(Boolean))] as string[];
      const [users, tenants] = await Promise.all([
        userIds.length
          ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, phone: true, tenantId: true } })
          : [],
        tenantIds.length
          ? prisma.tenant.findMany({ where: { id: { in: tenantIds } }, select: { id: true, name: true } })
          : [],
      ]);
      const userMap = new Map(users.map((u) => [u.id, u]));
      const tenantMap = new Map(tenants.map((t) => [t.id, t.name]));
      return logs.map((l) => {
        const u = l.userId ? userMap.get(l.userId) : null;
        const payload = auditPayload(l.payloadJson);
        return {
          id: l.id,
          action: l.action,
          summary: auditSummary(l.action, payload),
          method: stringOrNull(payload.method),
          path: stringOrNull(payload.path),
          statusCode: numberOrNull(payload.statusCode),
          ip: stringOrNull(nested(payload, 'request', 'ip')),
          userAgent: stringOrNull(nested(payload, 'request', 'userAgent')),
          userId: l.userId,
          userName: u?.name ?? null,
          userPhone: u ? displayPhone(u.phone) : null,
          tenantId: l.tenantId,
          tenantName: l.tenantId ? tenantMap.get(l.tenantId) ?? null : null,
          payload: l.payloadJson,
          at: isoSecond(l.createdAt),
        };
      });
    },
  );

  // —— 每日献策库 ——
  app.get('/admin/sayings', async () => {
    return prisma.saying.findMany({ orderBy: { sort: 'asc' } });
  });
  app.post<{ Body: { text: string } }>('/admin/sayings', async (req) => {
    const count = await prisma.saying.count();
    const saying = await prisma.saying.create({ data: { text: req.body.text, enabled: true, sort: count } });
    await recordAudit({ action: 'admin.saying.create', payload: { id: saying.id } });
    return saying;
  });
  app.patch<{ Params: { id: string }; Body: { enabled?: boolean; text?: string } }>(
    '/admin/sayings/:id',
    async (req) => {
      const saying = await prisma.saying.update({ where: { id: req.params.id }, data: req.body });
      await recordAudit({ action: 'admin.saying.update', payload: { id: saying.id, enabled: saying.enabled } });
      return saying;
    },
  );
  app.delete<{ Params: { id: string } }>('/admin/sayings/:id', async (req) => {
    await prisma.saying.delete({ where: { id: req.params.id } });
    await recordAudit({ action: 'admin.saying.delete', payload: { id: req.params.id } });
    return { ok: true };
  });

  // —— 问策模板池（WP1）：提示问题 pill 词池(hint) + 进场主动消息(proactive) ——
  // 与献策库同范式（GET/POST/PATCH/DELETE + recordAudit）。**内容归运营，代码不 seed**：
  // 空池是合法状态（hints 回 []，proactive 回 empty-pool 且不建会话）。UI 见后续包。
  const WENCE_KINDS = new Set(['hint', 'proactive']);
  const shapeTemplate = (t: { id: string; kind: string; text: string; chipsJson: unknown; enabled: boolean; sort: number; createdAt: Date; updatedAt: Date }) => ({
    id: t.id, kind: t.kind, text: t.text, chips: normalizeChips(t.chipsJson),
    enabled: t.enabled, sort: t.sort, createdAt: isoSecond(t.createdAt), updatedAt: isoSecond(t.updatedAt),
  });

  app.get<{ Querystring: { kind?: string } }>('/admin/wence-templates', async (req, reply) => {
    const kind = req.query?.kind;
    if (kind !== undefined && !WENCE_KINDS.has(kind)) return reply.code(400).send({ error: 'kind 只能是 hint 或 proactive', code: 'BAD_KIND' });
    const rows = await prisma.wenceTemplate.findMany({
      where: kind ? { kind } : undefined,
      orderBy: [{ kind: 'asc' }, { sort: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map(shapeTemplate);
  });

  app.post<{ Body: { kind?: string; text?: string; chips?: unknown; enabled?: boolean; sort?: number } }>('/admin/wence-templates', async (req, reply) => {
    const b = req.body ?? {};
    if (!b.kind || !WENCE_KINDS.has(b.kind)) return reply.code(400).send({ error: 'kind 只能是 hint 或 proactive', code: 'BAD_KIND' });
    const text = String(b.text ?? '').trim();
    if (!text) return reply.code(400).send({ error: '文案不能为空', code: 'BAD_TEXT' });
    // sort 未给时排到同 kind 末尾（与献策库的 count 口径一致，但按 kind 分池计数）。
    const sort = typeof b.sort === 'number' && Number.isFinite(b.sort) ? Math.floor(b.sort) : await prisma.wenceTemplate.count({ where: { kind: b.kind } });
    const chips = normalizeChips(b.chips);
    const row = await prisma.wenceTemplate.create({
      data: { kind: b.kind, text, chipsJson: chips ?? undefined, enabled: b.enabled ?? true, sort },
    });
    await recordAudit({ action: 'admin.wenceTemplate.create', payload: { id: row.id, kind: row.kind, enabled: row.enabled } });
    return shapeTemplate(row);
  });

  app.patch<{ Params: { id: string }; Body: { kind?: string; text?: string; chips?: unknown; enabled?: boolean; sort?: number } }>(
    '/admin/wence-templates/:id',
    async (req, reply) => {
      const b = req.body ?? {};
      const data: Record<string, unknown> = {};
      if (b.kind !== undefined) {
        if (!WENCE_KINDS.has(b.kind)) return reply.code(400).send({ error: 'kind 只能是 hint 或 proactive', code: 'BAD_KIND' });
        data.kind = b.kind;
      }
      if (b.text !== undefined) {
        const text = String(b.text).trim();
        if (!text) return reply.code(400).send({ error: '文案不能为空', code: 'BAD_TEXT' });
        data.text = text;
      }
      // chips 显式传 null / [] = 清空这一排（与「没传该字段」区分开，否则运营删不掉已配的 chips）。
      if (b.chips !== undefined) data.chipsJson = normalizeChips(b.chips) ?? Prisma.DbNull;
      if (typeof b.enabled === 'boolean') data.enabled = b.enabled;
      if (typeof b.sort === 'number' && Number.isFinite(b.sort)) data.sort = Math.floor(b.sort);
      const row = await prisma.wenceTemplate.findUnique({ where: { id: req.params.id } });
      if (!row) return reply.code(404).send({ error: '模板不存在', code: 'TEMPLATE_NOT_FOUND' });
      const updated = await prisma.wenceTemplate.update({ where: { id: req.params.id }, data });
      await recordAudit({ action: 'admin.wenceTemplate.update', payload: { id: updated.id, kind: updated.kind, enabled: updated.enabled } });
      return shapeTemplate(updated);
    },
  );

  app.delete<{ Params: { id: string } }>('/admin/wence-templates/:id', async (req, reply) => {
    const row = await prisma.wenceTemplate.findUnique({ where: { id: req.params.id } });
    if (!row) return reply.code(404).send({ error: '模板不存在', code: 'TEMPLATE_NOT_FOUND' });
    await prisma.wenceTemplate.delete({ where: { id: req.params.id } });
    await recordAudit({ action: 'admin.wenceTemplate.delete', payload: { id: req.params.id, kind: row.kind } });
    return { ok: true };
  });

  // —— 智能体配置（含 计费/价格 + System 提示词 + Agent Memory + 版本化） ——
  // 多运营：operator 仅见自己负责的 agent；owner/master 见全部。
  app.get('/admin/agents', async (req) => {
    const roles = await agentRoleMap(actorOf(req)); // null = 超管（全部可编辑）
    const [agents, sessionGroups, deliverableGroups, ownerGroups] = await Promise.all([
      prisma.agent.findMany({ orderBy: { sort: 'asc' } }),
      prisma.session.groupBy({ by: ['agentKey'], _count: { _all: true } }),
      prisma.deliverable.groupBy({ by: ['agentKey'], _count: { _all: true } }),
      prisma.userAgent.groupBy({ by: ['agentKey'], _count: { _all: true } }),
    ]);
    const sessions = new Map(sessionGroups.map((g) => [g.agentKey, g._count._all]));
    const deliverables = new Map(deliverableGroups.map((g) => [g.agentKey, g._count._all]));
    const owners = new Map(ownerGroups.map((g) => [g.agentKey, g._count._all]));
    const visible = roles ? agents.filter((a) => roles.has(a.key)) : agents;
    // 已发布版本号
    const pubIds = visible.map((a) => a.publishedVersionId).filter((x): x is string => !!x);
    const pubVers = pubIds.length
      ? await prisma.agentVersion.findMany({ where: { id: { in: pubIds } }, select: { id: true, version: true } })
      : [];
    const verMap = new Map(pubVers.map((v) => [v.id, v.version]));
    return visible.map((a) => ({
      key: a.key, name: a.name, role: a.role, icon: a.icon, type: a.type,
      gift: a.gift, billing: a.billing, price: a.price, billingRatio: a.billingRatio, meterUnit: a.meterUnit, enabled: a.enabled, deliverableKey: a.deliverableKey,
      ownerCount: owners.get(a.key) ?? 0,
      sessionCount: sessions.get(a.key) ?? 0,
      deliverableCount: deliverables.get(a.key) ?? 0,
      updatedAt: isoSecond(a.updatedAt),
      publishedVersionId: a.publishedVersionId,
      publishedVersion: a.publishedVersionId ? verMap.get(a.publishedVersionId) ?? null : null,
      draftDirty: a.draftDirty,
      canEdit: roles ? roles.get(a.key) === 'editor' : true,
    }));
  });
  app.get<{ Params: { key: string } }>('/admin/agents/:key', async (req, reply) => {
    try { await requireAgentAccess(actorOf(req), req.params.key, 'viewer'); } catch (e) { return sendErr(reply, e, 403); }
    const a = await prisma.agent.findUnique({ where: { key: req.params.key } });
    if (!a) return reply.code(404).send({ error: 'not found' });
    const pub = a.publishedVersionId ? await prisma.agentVersion.findUnique({ where: { id: a.publishedVersionId }, select: { version: true } }) : null;
    const roles = await agentRoleMap(actorOf(req));
    return {
      key: a.key, name: a.name, role: a.role, icon: a.icon, type: a.type,
      gift: a.gift, billing: a.billing, price: a.price, billingRatio: a.billingRatio, meterUnit: a.meterUnit,
      enabled: a.enabled, systemPrompt: a.systemPrompt, memoryConfig: a.memoryConfig,
      deliverableKey: a.deliverableKey, greet: a.greet, memText: a.memText, learnText: a.learnText,
      runtime: runtimeView(a),
      publishedVersionId: a.publishedVersionId,
      publishedVersion: pub?.version ?? null,
      draftDirty: a.draftDirty,
      canEdit: roles ? roles.get(a.key) === 'editor' : true,
    };
  });
  // 新增智能体（仅 owner/超管可上架更多智能体）。key 唯一；缺省字段给安全默认值。
  app.post<{ Body: AdminAgentCreate }>('/admin/agents', async (req, reply) => {
    try { requireSuper(actorOf(req)); } catch (e) { return sendErr(reply, e, 403); }
    const b = req.body ?? ({} as AdminAgentCreate);
    const key = (b.key ?? '').trim();
    const name = (b.name ?? '').trim();
    if (!/^[a-z][a-z0-9_]{1,30}$/.test(key)) {
      return reply.code(400).send({ error: 'key 仅限小写字母/数字/下划线，且字母开头', code: 'BAD_KEY' });
    }
    if (!name) return reply.code(400).send({ error: '名称不能为空', code: 'BAD_NAME' });
    if (await prisma.agent.findUnique({ where: { key } })) {
      return reply.code(409).send({ error: 'key 已存在', code: 'KEY_EXISTS' });
    }
    const billing = normalizeBilling(b.billing);
    const maxSort = await prisma.agent.aggregate({ _max: { sort: true } });
    const a = await prisma.agent.create({
      data: {
        key,
        name,
        role: (b.role ?? '').trim() || '自定义智能体',
        icon: b.icon || 'spark',
        type: normalizeAgentType(b.type),
        gift: billing === 'free',
        billing,
        price: billing === 'free' ? 0 : Math.max(0, Math.trunc(b.price ?? 0)),
        billingRatio: typeof b.billingRatio === 'number' && b.billingRatio > 0 ? b.billingRatio : 1,
        meterUnit: b.meterUnit === 'image' ? 'image' : 'text',
        enabled: b.enabled ?? false,
        greet: b.greet || `你好，我是${name}。`,
        chipsJson: [],
        memText: '',
        learnText: '记忆已更新',
        systemPrompt: b.systemPrompt || `你是「${name}」，请专注于商业场景，给出可执行的建议与产出。`,
        deliverableKey: b.deliverableKey ?? null,
        memoryConfig: { longTerm: true, autoLearn: true, intensity: 'balanced', retentionDays: 180, sources: ['conversation', 'document'] },
        sort: (maxSort._max.sort ?? 0) + 1,
      },
    });
    await recordAudit({ action: 'admin.agent.create', payload: { key: a.key, name: a.name, billing: a.billing, price: a.price } });
    return { ok: true, key: a.key };
  });
  app.patch<{ Params: { key: string }; Body: AdminAgentUpdate }>(
    '/admin/agents/:key',
    async (req, reply) => {
      const actor = actorOf(req);
      try { await requireAgentAccess(actor, req.params.key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
      const before = await prisma.agent.findUnique({ where: { key: req.params.key } });
      if (!before) return reply.code(404).send({ error: 'not found' });
      const b = req.body ?? {};
      const billing = b.billing !== undefined ? normalizeBilling(b.billing) : undefined;
      const targetBilling = billing ?? (before.billing as AgentBilling);
      const a = await prisma.agent.update({
        where: { key: req.params.key },
        data: {
          name: b.name?.trim() || undefined,
          role: b.role?.trim() || undefined,
          icon: b.icon || undefined,
          type: b.type === undefined ? undefined : normalizeAgentType(b.type),
          // 只有计费方式本身发生更新时才联动 gift；文案等窄字段 PATCH 不得顺带重写权益字段。
          gift: billing === undefined ? undefined : targetBilling === 'free',
          billing,
          // free 计费价格强制归零；否则按入参（非负整数）
          price: billing === 'free' ? 0 : (typeof b.price === 'number' ? Math.max(0, Math.trunc(b.price)) : undefined),
          billingRatio: typeof b.billingRatio === 'number' && b.billingRatio > 0 ? b.billingRatio : undefined,
          meterUnit: b.meterUnit === 'text' || b.meterUnit === 'image' ? b.meterUnit : undefined,
          greet: typeof b.greet === 'string' && b.greet.trim() ? b.greet : undefined,
          memText: typeof b.memText === 'string' && b.memText.trim() ? b.memText : undefined,
          learnText: typeof b.learnText === 'string' && b.learnText.trim() ? b.learnText : undefined,
          deliverableKey: b.deliverableKey === undefined ? undefined : (b.deliverableKey || null),
          systemPrompt: b.systemPrompt,
          memoryConfig: b.memoryConfig as object | undefined,
          enabled: typeof b.enabled === 'boolean' ? b.enabled : undefined,
          ...runtimeData(b.runtime), // 接入方式（跟随全局 / 自定义端点 / Dify 应用）
        },
      });
      const enabledChanged = typeof b.enabled === 'boolean' && before.enabled !== b.enabled;
      const draftDirty = await recomputeDraftDirty(a.key); // 编辑草稿后按 草稿 vs 已发布 精确重算
      await recordAudit({
        action: enabledChanged ? (a.enabled ? 'admin.agent.publish' : 'admin.agent.unpublish') : 'admin.agent.update',
        payload: {
          key: a.key,
          name: a.name,
          enabled: a.enabled,
          billing: a.billing,
          price: a.price,
          systemPromptChanged: typeof b.systemPrompt === 'string',
          greetChanged: typeof b.greet === 'string',
          memTextChanged: typeof b.memText === 'string',
          learnTextChanged: typeof b.learnText === 'string',
          memoryConfigChanged: !!b.memoryConfig,
          providerMode: a.providerMode,
          runtimeChanged: !!b.runtime,
          draftDirty,
          by: actorName(actor),
        },
      });
      return { ok: true, key: a.key, draftDirty };
    },
  );

  // 测试某个智能体的接入连接（提交未保存的改动；key 留空则用已存 key）。
  app.post<{ Params: { key: string }; Body: AgentRuntimeUpdate }>(
    '/admin/agents/:key/test',
    async (req, reply): Promise<AiTestResult | void> => {
      try { await requireAgentAccess(actorOf(req), req.params.key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
      const a = await prisma.agent.findUnique({ where: { key: req.params.key } });
      if (!a) return reply.code(404).send({ error: 'not found' });
      const rt = req.body ?? {};
      const mode = (rt.providerMode ?? a.providerMode) as AgentProviderMode;
      if (mode === 'dify') {
        return pingAgentRuntime({
          mode: 'dify',
          difyBaseUrl: rt.difyBaseUrl ?? a.difyBaseUrl ?? undefined,
          difyApiKey: (rt.difyApiKey && rt.difyApiKey.length ? rt.difyApiKey : decryptSecretSafe(a.difyApiKey)) || undefined,
          difyInputs: rt.difyInputs ?? (a.difyInputs as Record<string, string> | null) ?? undefined,
        });
      }
      if (mode === 'openai') {
        return pingAgentRuntime({
          mode: 'openai',
          baseUrl: rt.apiBaseUrl ?? a.apiBaseUrl ?? undefined,
          model: rt.apiModel ?? a.apiModel ?? undefined,
          apiKey: (rt.apiKey && rt.apiKey.length ? rt.apiKey : decryptSecretSafe(a.apiKey)) || undefined,
        });
      }
      return { ok: false, provider: 'inherit', error: '当前为「跟随全局模型」，请到「模型配置」页测试连接' };
    },
  );

  // —— 版本化：历史 / 发布 / 回滚 ——
  app.get<{ Params: { key: string } }>('/admin/agents/:key/versions', async (req, reply): Promise<AgentVersionListView | void> => {
    try { await requireAgentAccess(actorOf(req), req.params.key, 'viewer'); } catch (e) { return sendErr(reply, e, 403); }
    const a = await prisma.agent.findUnique({ where: { key: req.params.key }, select: { key: true } });
    if (!a) return reply.code(404).send({ error: 'not found' });
    return versionListView(req.params.key);
  });

  // P1-A6：查看单个版本完整内容（回滚前可审，不再「盲滚」）。
  app.get<{ Params: { key: string; vid: string } }>('/admin/agents/:key/versions/:vid', async (req, reply): Promise<AgentVersionDetail | void> => {
    try { await requireAgentAccess(actorOf(req), req.params.key, 'viewer'); } catch (e) { return sendErr(reply, e, 403); }
    const d = await getVersionDetail(req.params.key, req.params.vid);
    if (!d) return reply.code(404).send({ error: 'not found' });
    return d;
  });

  // 发布：把当前草稿冻结成新版本并指向它（C 端立即切到新版本）。
  app.post<{ Params: { key: string }; Body: PublishAgentRequest }>('/admin/agents/:key/publish', async (req, reply): Promise<PublishAgentResult | void> => {
    const actor = actorOf(req);
    try { await requireAgentAccess(actor, req.params.key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    try {
      const r = await publishDraft(req.params.key, { accountId: actorAccountId(actor), label: req.body?.label });
      // P1-A2：发布软门（opt-in）。设 EVAL_GATE_MIN>0 后，最近评测分低于阈值仅警示、不拦截（block vs warn 属产品策略，默认 warn）。
      let warning: string | null = null;
      const gateMin = Number(process.env.EVAL_GATE_MIN);
      if (Number.isFinite(gateMin) && gateMin > 0) {
        const score = await latestEvalScore(req.params.key);
        if (score == null) warning = '尚无评测分，建议先跑一次评测再发布。';
        else if (score < gateMin) warning = `最近评测分 ${score.toFixed(1)} 低于阈值 ${gateMin}，建议先调教/复评再发布。`;
      }
      await recordAudit({ action: 'admin.agentversion.publish', payload: { key: req.params.key, version: r.version, changed: r.changed, by: actorName(actor), warning } });
      return { ok: true, ...r, warning };
    } catch (e) { return sendErr(reply, e); }
  });

  // 回滚：把已发布指针重指到某历史版本（不动草稿）。
  app.post<{ Params: { key: string }; Body: RollbackAgentRequest }>('/admin/agents/:key/rollback', async (req, reply) => {
    const actor = actorOf(req);
    try { await requireAgentAccess(actor, req.params.key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    const versionId = (req.body?.versionId ?? '').trim();
    if (!versionId) return reply.code(400).send({ error: '缺少 versionId', code: 'BAD_VERSION' });
    try {
      const r = await rollbackToVersion(req.params.key, versionId);
      await recordAudit({ action: 'admin.agentversion.rollback', payload: { key: req.params.key, version: r.version, by: actorName(actor) } });
      return { ok: true, version: r.version };
    } catch (e) { return sendErr(reply, e); }
  });

  // —— 调教沙盒：用草稿/某版本即时试跑，返回产出 + 诊断指标 ——
  // 不真扣额度（creditCost=0、不挂 userId），但**成本照实入账**：kind='sandbox' 单独成档、可过滤。
  // 2026-08 对账教训：早先「不写 token_usage」让沙盒调用的约 ¥45 完全查不到出处，而七牛照样计费。
  app.post<{ Params: { key: string }; Body: SandboxRequest }>('/admin/agents/:key/sandbox', async (req, reply): Promise<SandboxResult | void> => {
    try { await requireAgentAccess(actorOf(req), req.params.key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    const b = req.body ?? ({} as SandboxRequest);
    const text = (b.text ?? '').trim();
    if (!text) return reply.code(400).send({ error: '请输入测试消息', code: 'EMPTY_TEXT' });
    const built = await buildSandboxContext({ agentKey: req.params.key, userMessage: text, target: sandboxTarget(b.target), profile: b.profile });
    if (!built) return reply.code(404).send({ error: 'agent not found' });
    const { ctx, effective } = built;
    const t0 = Date.now();
    const total = (u: { inputTokens: number; outputTokens: number }) => Math.max(0, u.inputTokens) + Math.max(0, u.outputTokens);
    const ratio = effective.billingRatio > 0 ? effective.billingRatio : 1;
    try {
      const { provider, model } = await sandboxProviderInfo(effective);
      const base = {
        source: effective.source, versionId: effective.versionId, versionNumber: effective.versionNumber,
        billingRatio: effective.billingRatio,
      };
      if (effective.deliverableKey) {
        const { result: deliverable, usage } = await generateDeliverable(ctx, { agentKey: effective.key, sandbox: true });
        const tt = total(usage);
        return {
          ...base, kind: 'report', deliverable, charged: Math.ceil(tt * ratio),
          trace: { provider, model, status: 'ok', latencyMs: Date.now() - t0, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInput: usage.cachedInput, totalTokens: tt, toolCalls: 0, iterations: 0, errorMessage: null },
        };
      }
      const { result: replyChat, usage } = await chatComplete(ctx, { agentKey: effective.key, sandbox: true });
      const tt = total(usage);
      return {
        ...base, kind: 'chat', reply: replyChat, charged: Math.ceil(tt * ratio),
        trace: { provider, model, status: 'ok', latencyMs: Date.now() - t0, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInput: usage.cachedInput, totalTokens: tt, toolCalls: 0, iterations: 0, errorMessage: null },
      };
    } catch (e) {
      const err = e as Error & { code?: string; statusCode?: number };
      return reply.code(err.statusCode ?? 500).send({ error: err.message, code: err.code });
    }
  });

  // —— 评测：黄金测试集 CRUD + 跑分 + 建议定价档位 ——
  app.get('/admin/pricing-tiers', async (): Promise<PricingTier[]> => PRICING_TIERS);

  app.get<{ Params: { key: string } }>('/admin/agents/:key/eval-sets', async (req, reply): Promise<EvalSetItem[] | void> => {
    try { await requireAgentAccess(actorOf(req), req.params.key, 'viewer'); } catch (e) { return sendErr(reply, e, 403); }
    const sets = await prisma.evalSet.findMany({ where: { agentKey: req.params.key }, orderBy: { createdAt: 'desc' }, include: { _count: { select: { cases: true } } } });
    return sets.map((s) => ({ id: s.id, agentKey: s.agentKey, name: s.name, caseCount: s._count.cases, createdAt: isoSecond(s.createdAt) }));
  });
  app.post<{ Params: { key: string }; Body: UpsertEvalSetRequest }>('/admin/agents/:key/eval-sets', async (req, reply): Promise<EvalSetItem | void> => {
    const actor = actorOf(req);
    try { await requireAgentAccess(actor, req.params.key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    const name = (req.body?.name ?? '').trim() || '未命名评测集';
    const s = await prisma.evalSet.create({ data: { agentKey: req.params.key, name, createdBy: actorAccountId(actor) } });
    return { id: s.id, agentKey: s.agentKey, name: s.name, caseCount: 0, createdAt: isoSecond(s.createdAt) };
  });
  app.get<{ Params: { id: string } }>('/admin/eval-sets/:id', async (req, reply): Promise<EvalSetDetail | void> => {
    const key = await agentKeyOfSet(req.params.id);
    if (!key) return reply.code(404).send({ error: 'not found' });
    try { await requireAgentAccess(actorOf(req), key, 'viewer'); } catch (e) { return sendErr(reply, e, 403); }
    const s = await prisma.evalSet.findUnique({ where: { id: req.params.id }, include: { cases: { orderBy: { sort: 'asc' } } } });
    if (!s) return reply.code(404).send({ error: 'not found' });
    return {
      id: s.id, agentKey: s.agentKey, name: s.name, caseCount: s.cases.length, createdAt: isoSecond(s.createdAt),
      cases: s.cases.map((c): EvalCaseItem => ({ id: c.id, input: c.input, rubric: c.rubric, weight: c.weight, sort: c.sort, context: (c.contextJson as EvalCaseContext | null) ?? null })),
    };
  });
  app.patch<{ Params: { id: string }; Body: UpsertEvalSetRequest }>('/admin/eval-sets/:id', async (req, reply) => {
    const key = await agentKeyOfSet(req.params.id);
    if (!key) return reply.code(404).send({ error: 'not found' });
    try { await requireAgentAccess(actorOf(req), key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    await prisma.evalSet.update({ where: { id: req.params.id }, data: { name: (req.body?.name ?? '').trim() || undefined } });
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/admin/eval-sets/:id', async (req, reply) => {
    const key = await agentKeyOfSet(req.params.id);
    if (!key) return reply.code(404).send({ error: 'not found' });
    try { await requireAgentAccess(actorOf(req), key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    await prisma.evalSet.delete({ where: { id: req.params.id } });
    return { ok: true };
  });
  app.post<{ Params: { id: string }; Body: UpsertEvalCaseRequest }>('/admin/eval-sets/:id/cases', async (req, reply): Promise<EvalCaseItem | void> => {
    const key = await agentKeyOfSet(req.params.id);
    if (!key) return reply.code(404).send({ error: 'not found' });
    try { await requireAgentAccess(actorOf(req), key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    const b = req.body ?? ({} as UpsertEvalCaseRequest);
    const input = (b.input ?? '').trim();
    if (!input) return reply.code(400).send({ error: '用例输入不能为空', code: 'EMPTY_INPUT' });
    const maxSort = await prisma.evalCase.aggregate({ where: { setId: req.params.id }, _max: { sort: true } });
    const c = await prisma.evalCase.create({
      data: {
        setId: req.params.id, input, rubric: b.rubric?.trim() || null,
        weight: typeof b.weight === 'number' && b.weight > 0 ? b.weight : 1,
        sort: (maxSort._max.sort ?? 0) + 1,
        contextJson: (b.context ?? undefined) as Prisma.InputJsonValue | undefined,
      },
    });
    return { id: c.id, input: c.input, rubric: c.rubric, weight: c.weight, sort: c.sort, context: (c.contextJson as EvalCaseContext | null) ?? null };
  });
  app.patch<{ Params: { id: string }; Body: UpsertEvalCaseRequest }>('/admin/eval-cases/:id', async (req, reply) => {
    const key = await agentKeyOfCase(req.params.id);
    if (!key) return reply.code(404).send({ error: 'not found' });
    try { await requireAgentAccess(actorOf(req), key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    const b = req.body ?? {};
    await prisma.evalCase.update({
      where: { id: req.params.id },
      data: {
        input: typeof b.input === 'string' && b.input.trim() ? b.input.trim() : undefined,
        rubric: b.rubric === undefined ? undefined : (b.rubric.trim() || null),
        weight: typeof b.weight === 'number' && b.weight > 0 ? b.weight : undefined,
        sort: typeof b.sort === 'number' ? b.sort : undefined,
        contextJson: b.context === undefined ? undefined : ((b.context ?? Prisma.JsonNull) as Prisma.InputJsonValue),
      },
    });
    return { ok: true };
  });
  app.delete<{ Params: { id: string } }>('/admin/eval-cases/:id', async (req, reply) => {
    const key = await agentKeyOfCase(req.params.id);
    if (!key) return reply.code(404).send({ error: 'not found' });
    try { await requireAgentAccess(actorOf(req), key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    await prisma.evalCase.delete({ where: { id: req.params.id } });
    return { ok: true };
  });

  // 跑分（后台异步，前端轮询 run 状态）
  app.post<{ Params: { key: string }; Body: StartEvalRunRequest }>('/admin/agents/:key/eval-runs', async (req, reply): Promise<{ runId: string } | void> => {
    const actor = actorOf(req);
    try { await requireAgentAccess(actor, req.params.key, 'editor'); } catch (e) { return sendErr(reply, e, 403); }
    const setId = (req.body?.setId ?? '').trim();
    if (!setId) return reply.code(400).send({ error: '缺少 setId', code: 'BAD_SET' });
    try {
      const { target, label } = await evalTargetAndLabel(req.body?.target);
      const runId = await startEvalRun({ agentKey: req.params.key, setId, target, targetLabel: label, accountId: actorAccountId(actor) });
      await recordAudit({ action: 'admin.eval.run', payload: { key: req.params.key, setId, target: label, by: actorName(actor) } });
      return { runId };
    } catch (e) { return sendErr(reply, e); }
  });
  app.get<{ Params: { key: string } }>('/admin/agents/:key/eval-runs', async (req, reply): Promise<EvalRunItem[] | void> => {
    try { await requireAgentAccess(actorOf(req), req.params.key, 'viewer'); } catch (e) { return sendErr(reply, e, 403); }
    const runs = await prisma.evalRun.findMany({ where: { agentKey: req.params.key }, orderBy: { createdAt: 'desc' }, take: 30, include: { _count: { select: { results: true } } } });
    return runs.map((r): EvalRunItem => ({
      id: r.id, agentKey: r.agentKey, setId: r.setId, targetRef: r.targetRef, targetLabel: r.targetLabel,
      status: r.status, score: r.score, judgeModel: r.judgeModel, note: r.note, caseCount: r._count.results, createdAt: isoSecond(r.createdAt),
    }));
  });
  app.get<{ Params: { id: string } }>('/admin/eval-runs/:id', async (req, reply): Promise<EvalRunDetail | void> => {
    const run = await prisma.evalRun.findUnique({ where: { id: req.params.id }, include: { results: { orderBy: { createdAt: 'asc' } } } });
    if (!run) return reply.code(404).send({ error: 'not found' });
    try { await requireAgentAccess(actorOf(req), run.agentKey, 'viewer'); } catch (e) { return sendErr(reply, e, 403); }
    return {
      id: run.id, agentKey: run.agentKey, setId: run.setId, targetRef: run.targetRef, targetLabel: run.targetLabel,
      status: run.status, score: run.score, judgeModel: run.judgeModel, note: run.note, caseCount: run.results.length, createdAt: isoSecond(run.createdAt),
      results: run.results.map((r): EvalCaseResultItem => ({
        id: r.id, caseId: r.caseId, input: r.input, output: r.output, judgeScore: r.judgeScore, judgeNote: r.judgeNote,
        inputTokens: r.inputTokens, outputTokens: r.outputTokens, latencyMs: r.latencyMs,
      })),
      suggested: run.status === 'done' ? suggestTier(run.score) : null,
    };
  });

  // —— 多运营账户管理（仅 owner/超管）——
  app.get('/admin/accounts', async (req, reply): Promise<AdminAccountItem[] | void> => {
    try { requireSuper(actorOf(req)); } catch (e) { return sendErr(reply, e, 403); }
    const [rows, keyMap] = await Promise.all([listAccounts(), collaboratorKeysByAccount()]);
    return rows.map((r) => ({ ...r, agentKeys: r.role === 'owner' ? [] : keyMap.get(r.id) ?? [] }));
  });
  app.post<{ Body: CreateAdminAccountRequest }>('/admin/accounts', async (req, reply): Promise<AdminAccountItem | void> => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const b = req.body ?? ({} as CreateAdminAccountRequest);
    try {
      const acc = await createOperator(b.username, b.password, b.role);
      if (acc.role !== 'owner' && Array.isArray(b.agentKeys)) await syncCollaborators(acc.id, b.agentKeys);
      await recordAudit({ action: 'admin.account.create', payload: { username: acc.username, role: acc.role, by: actorName(actor) } });
      const keyMap = await collaboratorKeysByAccount();
      return { ...acc, agentKeys: acc.role === 'owner' ? [] : keyMap.get(acc.id) ?? [] };
    } catch (e) { return sendErr(reply, e); }
  });
  app.patch<{ Params: { id: string }; Body: UpdateAdminAccountRequest }>('/admin/accounts/:id', async (req, reply): Promise<AdminAccountItem | void> => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const b = req.body ?? {};
    try {
      let row = (await listAccounts()).find((a) => a.id === req.params.id);
      if (!row) return reply.code(404).send({ error: '账户不存在', code: 'NOT_FOUND' });
      if (typeof b.role === 'string') row = await setAccountRole(req.params.id, b.role);
      if (typeof b.disabled === 'boolean') row = await setAccountDisabled(req.params.id, b.disabled);
      if (typeof b.password === 'string' && b.password) await resetAccountPassword(req.params.id, b.password);
      if (Array.isArray(b.agentKeys) && row.role !== 'owner') await syncCollaborators(req.params.id, b.agentKeys);
      // 绑定 / 解绑这个后台账号在小程序里对应的那个用户。空串 = 解绑。
      // 「把自己的草稿存成模板」只认这一列（见 schema 里 linkedUserId 的注释）。
      if (typeof b.linkedUserId === 'string') {
        const v = b.linkedUserId.trim();
        if (v) {
          const u = await prisma.user.findUnique({ where: { id: v }, select: { id: true } });
          if (!u) return reply.code(404).send({ error: '要绑定的账号不存在', code: 'ADMIN_USER_NOT_FOUND' });
        }
        await prisma.adminAccount.update({ where: { id: req.params.id }, data: { linkedUserId: v || null } });
      }
      await recordAudit({ action: 'admin.account.update', payload: { id: req.params.id, username: row.username, by: actorName(actor) } });
      const keyMap = await collaboratorKeysByAccount();
      return { ...row, agentKeys: row.role === 'owner' ? [] : keyMap.get(row.id) ?? [] };
    } catch (e) { return sendErr(reply, e); }
  });

  // —— 建档问卷 ——
  app.get('/admin/survey', async () => prisma.surveyQuestion.findMany({ orderBy: { sort: 'asc' } }));
  app.patch<{ Params: { id: string }; Body: { title?: string; optionsJson?: string[]; enabled?: boolean } }>(
    '/admin/survey/:id',
    async (req) => {
      const q = await prisma.surveyQuestion.update({ where: { id: req.params.id }, data: req.body });
      await recordAudit({ action: 'admin.survey.update', payload: { id: q.id, key: q.key, enabled: q.enabled } });
      return q;
    },
  );

  // —— 功能开关（P0-2）：命理等合规开关一键降级。fortune 关 → 全产品命理端点 403 + 前端隐藏 ——
  // 开关目录写死在代码（label/desc/compliance），DB 只存 enabled；未落库的开关按默认开呈现。
  // 把 catalog 定义 + DB 行组装成对外的 AdminFeatureFlag（toggle 带 enabled；number 带 value/min/max/unit）。
  const shapeFlag = (f: FlagDef, row?: { enabled: boolean; payload: unknown } | null) => {
    // 未落库的开关按 catalog 默认呈现：实验类（arms）默认**关**，其余默认开——
    // 「行还没建」不该等于「实验已对全量用户开启」。
    const base = {
      id: f.id, label: f.label, desc: f.desc, compliance: f.compliance, kind: f.kind,
      enabled: row?.enabled ?? f.defaultEnabled ?? !f.arms,
    };
    if (f.kind === 'number') {
      const payload = (row?.payload ?? null) as Record<string, unknown> | null;
      const raw = payload && f.payloadKey ? payload[f.payloadKey] : undefined;
      const value = typeof raw === 'number' ? raw : (f.def ?? 0);
      return { ...base, value, min: f.min, max: f.max, unit: f.unit };
    }
    if (f.arms) {
      // 展示与运行时**共用** effectiveArms：未配/非法 payload 在分桶侧会兜底成三臂均分，
      // 这里就必须显示均分而不是 0/0/0——否则运营看到的权重不是实际生效的权重。
      return { ...base, arms: effectiveArms(row?.payload ?? null) };
    }
    return base;
  };

  app.get('/admin/flags', async () => {
    const rows = await prisma.featureFlag.findMany();
    const byId = new Map(rows.map((r) => [r.id, r]));
    return FEATURE_FLAG_CATALOG.map((f) => shapeFlag(f, byId.get(f.id)));
  });
  app.patch<{ Params: { id: string }; Body: { enabled?: boolean; value?: number; arms?: Record<string, number> } }>('/admin/flags/:id', async (req, reply) => {
    const def = FEATURE_FLAG_CATALOG.find((f) => f.id === req.params.id);
    if (!def) return reply.code(404).send({ error: '未知功能开关', code: 'FLAG_NOT_FOUND' });
    // A/B 权重（arms）：与 enabled 是两件独立的事，可单独提交，也可与 enabled 同批提交。
    // 校验从严——权重全 0 或含未知臂名会让分桶静默全落 control，那种「开了但没生效」最难查。
    if (def.arms && req.body?.arms !== undefined) {
      const raw = req.body.arms;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reply.code(400).send({ error: 'arms 必须是对象', code: 'BAD_ARMS' });
      const arms: Record<string, number> = {};
      let total = 0;
      for (const [k, v] of Object.entries(raw)) {
        if (!def.arms.includes(k)) return reply.code(400).send({ error: `未知实验臂：${k}`, code: 'BAD_ARMS' });
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 100) return reply.code(400).send({ error: '每臂权重需在 0-100 之间', code: 'BAD_ARMS' });
        arms[k] = Math.floor(n);
        total += arms[k];
      }
      if (total <= 0) return reply.code(400).send({ error: '权重总和必须大于 0', code: 'BAD_ARMS' });
      // 合并写：只动 payload.arms，同 flag payload 上的其他键（若有）不受影响。
      await mergeFeatureFlagPayload(def.id, { arms });
      await recordAudit({ action: 'admin.flag.update', payload: { id: def.id, arms } });
      if (typeof req.body?.enabled !== 'boolean') {
        const row = await prisma.featureFlag.findUnique({ where: { id: def.id } });
        return shapeFlag(def, row);
      }
    }
    if (def.kind === 'number') {
      // D-10：数值配置（复盘保底 perDay），改动即时生效（普通 flag payload 60s 缓存内收敛）。
      const value = Number(req.body?.value);
      const min = def.min ?? 0;
      const max = def.max ?? Number.MAX_SAFE_INTEGER;
      if (!Number.isFinite(value) || value < min || value > max) {
        return reply.code(400).send({ error: `数值需在 ${min}-${max} 之间`, code: 'BAD_VALUE' });
      }
      const v = Math.floor(value);
      // 合并写：只动 payload[payloadKey]，同 flag payload 上的其他键原样保留
      // （整块覆盖写时，运营改一个数值会把同 payload 的其他运营配置静默抹掉）。
      await mergeFeatureFlagPayload(def.id, { [def.payloadKey!]: v });
      await recordAudit({ action: 'admin.flag.update', payload: { id: def.id, value: v } });
      const row = await prisma.featureFlag.findUnique({ where: { id: def.id } });
      return shapeFlag(def, row);
    }
    if (typeof req.body?.enabled !== 'boolean') return reply.code(400).send({ error: 'enabled 必须是布尔' });
    await setFeatureFlag(def.id, req.body.enabled); // 立即清缓存（合规开关本就直读 DB）
    await recordAudit({ action: 'admin.flag.update', payload: { id: def.id, enabled: req.body.enabled } });
    // 带 payload 的开关（arms）要回读整行——不能拿 payload:null 拼回包，否则运营会以为权重被清了。
    if (def.arms) return shapeFlag(def, await prisma.featureFlag.findUnique({ where: { id: def.id } }));
    return shapeFlag(def, { enabled: req.body.enabled, payload: null });
  });

  // —— 告警通知渠道（监控大盘二期）：飞书群机器人 webhook，存库加密、掩码回显 ——
  // Alertmanager 打到 /api/alerts/webhook 后由服务端按这里的配置转发；后台改 webhook 即时生效。
  app.get('/admin/monitor-notify', async () => feishuStatus());
  // 写 = 能把内部告警外发到外部群，与资金操作同级（requireSuper）；URL 白名单限飞书机器人域名（防外带）。
  app.put<{ Body: { url?: string; secret?: string } }>('/admin/monitor-notify', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    try {
      await setFeishuTarget(String(req.body?.url ?? ''), String(req.body?.secret ?? ''));
    } catch (e) { return sendErr(reply, e); }
    const status = await feishuStatus();
    await recordAudit({ action: 'admin.monitor.notify.update', payload: { configured: status.configured, by: actorAccountId(actor) } });
    return status;
  });
  app.post('/admin/monitor-notify/test', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const now = new Date();
    const r = await sendFeishuCard(formatAlertCard({
      status: 'firing',
      groupLabels: { category: 'api', severity: 'critical' },
      commonLabels: { environment: process.env.MONITOR_ENV_LABEL || '当前环境' },
      alerts: [{
        status: 'firing', startsAt: now.toISOString(),
        labels: { alertname: 'JunshiAlertChannelTest', severity: 'critical', category: 'api', instance: '运营后台模拟数据' },
        annotations: {
          title: '普通接口延迟严重（测试）',
          summary: '普通接口响应时间持续超过严重线，部分用户操作可能超时。',
          current: '接口 P95 0.82 秒', threshold: '严重线 0.50 秒', excess: '高于告警线 64%',
          impact: '测试消息，无真实业务影响。', action: '确认标题、P 级别、指标高亮与处置区排版符合预期。', dashboard: 'junshi-api',
        },
      }],
    }, {
      environment: process.env.MONITOR_ENV_LABEL,
      grafanaBaseUrl: process.env.MONITOR_GRAFANA_URL,
      timeZone: process.env.MONITOR_TIME_ZONE,
    }), { fresh: true });
    return r.sent ? { sent: true } : reply.code(502).send({ sent: false, reason: r.reason, error: '发送失败：' + (r.reason ?? '未知原因') });
  });

  // —— 套餐 ——
  // 2026-08-01：套餐目录**唯一的真相源就是这里**。代码侧不再有 syncPlans 之类的同步脚本
  //（它按 name 全字段 upsert，运营把入门版改 ¥99 之后任何一次全量同步都会打回代码里的 ¥68），
  // seedConfig.DEV_PLANS 降级为本地/测试夹具。所以运营必须能在后台**建档/改档/下架**，
  // 否则全新部署起来一个套餐都没有、付费转化路径直接断（无套餐用户被 planGate 全局禁写）。
  // ⚠️ 后台这一行的 `price` 是**挂牌价**（运营填的标价，也是 PATCH 回写的字段），与公开 `Plan.price`
  // ＝「此刻成交价」的语义不同。用户实际付多少看 effectivePrice；promotion 是原样复用的用户侧折扣对象，
  // 让运营在后台就能核对小程序上会显示成几折，而不是自己再算一遍。
  const adminPlanView = <T extends { autoRenewEnabled: boolean; wechatContractPlanId: string | null; autoRenewMode: string } & PlanRuleFields & PlanPricingFields>(p: T) => ({
    ...p,
    // Plan 的商业字段在 Prisma 里迁移期仍允许 null，但 AdminPlan 契约承诺这里都是可直接编辑的真值。
    // 若原样透传，catalog 表单保存时对 planFamilyKey / usageLabel 调 trim() 会直接在浏览器崩溃。
    planFamilyKey: planFamilyKey(p),
    tierRank: planTierRank(p),
    usageLevel: publicUsageLevel(p),
    usageLabel: publicUsageLabel(p),
    usageNormalPercent: p.usageNormalPercent ?? 50,
    usageNearPercent: p.usageNearPercent ?? 80,
    autoRenewAvailable: !!(papayConfigured() && p.autoRenewEnabled && p.wechatContractPlanId && p.autoRenewMode === 'delay_24h' && p.price > 0),
    promoActive: promoActive(p),
    effectivePrice: effectivePrice(p),
    promotion: planPromotion(p),
  });
  app.get('/admin/plans', async () => (await prisma.plan.findMany({ orderBy: { sort: 'asc' } })).map(adminPlanView));

  /** period 只认月/年：计费周期参与到期日推算与升级折算（proration），自由字符串会让两边同时算错。 */
  const PLAN_PERIODS = ['month', 'year'] as const;
  const USAGE_LEVELS = ['standard', '5x', '20x', 'custom'] as const;

  /** 请求体里的时间字段 → Date：空串/null 一律当「清空」，非法字符串明确报错而不是静默落 null。 */
  function parsePromoAt(value: unknown, field: string): Date | null {
    if (value === null || value === undefined || value === '') return null;
    const at = new Date(String(value));
    if (Number.isNaN(at.getTime())) throw Object.assign(new Error(`${field}格式非法`), { code: 'PLAN_PROMO_WINDOW_INVALID', statusCode: 400 });
    return at;
  }

  async function validatePlanCommercial(candidate: {
    id?: string; price: number; planFamilyKey: string; tierRank: number; usageLevel: string; usageLabel: string;
    tokenQuotaPerMonth: number; creditsPerMonth: number; agentCount: number;
    usageNormalPercent: number; usageNearPercent: number; syncFamilyBenefits?: boolean;
    autoRenewEnabled?: boolean; wechatContractPlanId?: string | null; autoRenewMode?: string;
    promoPrice?: number | null; promoStartsAt?: Date | null; promoEndsAt?: Date | null;
  }) {
    // 优惠价的护栏（读侧 planPricing 还会再兜一次底）：生效价必须恒为正，否则
    // price<=0（免费层不设到期）/ price<0（面议档禁止自助购买）这些语义会被优惠悄悄翻转。
    if (candidate.promoPrice !== null && candidate.promoPrice !== undefined) {
      if (candidate.price <= 0) throw Object.assign(new Error('只有正价套餐可以配置优惠价（面议档与免费档不支持）'), { code: 'PLAN_PROMO_UNSUPPORTED', statusCode: 400 });
      if (!Number.isInteger(candidate.promoPrice) || candidate.promoPrice < 1) throw Object.assign(new Error('优惠价必须是不小于 1 分的整数；要取消优惠请清空该字段'), { code: 'PLAN_PROMO_PRICE_INVALID', statusCode: 400 });
      if (candidate.promoPrice >= candidate.price) throw Object.assign(new Error('优惠价必须低于挂牌价，否则展示不出折扣'), { code: 'PLAN_PROMO_PRICE_INVALID', statusCode: 400 });
    }
    if (candidate.promoStartsAt && candidate.promoEndsAt && candidate.promoEndsAt.getTime() <= candidate.promoStartsAt.getTime()) {
      throw Object.assign(new Error('优惠结束时间必须晚于生效时间'), { code: 'PLAN_PROMO_WINDOW_INVALID', statusCode: 400 });
    }
    if (!candidate.planFamilyKey.trim()) throw Object.assign(new Error('方案分组标识必填'), { code: 'PLAN_FAMILY_REQUIRED', statusCode: 400 });
    if (!Number.isInteger(candidate.tierRank) || candidate.tierRank < 0 || candidate.tierRank > MAX_TIER_RANK) throw Object.assign(new Error(`商业档位必须是 0-${MAX_TIER_RANK} 的整数`), { code: 'PLAN_TIER_INVALID', statusCode: 400 });
    if (!(USAGE_LEVELS as readonly string[]).includes(candidate.usageLevel)) throw Object.assign(new Error('公开用量等级无效'), { code: 'PLAN_USAGE_LEVEL_INVALID', statusCode: 400 });
    if (!candidate.usageLabel.trim()) throw Object.assign(new Error('用户侧用量名称必填'), { code: 'PLAN_USAGE_LABEL_REQUIRED', statusCode: 400 });
    if (!(candidate.usageNormalPercent > 0 && candidate.usageNormalPercent < candidate.usageNearPercent && candidate.usageNearPercent < 100)) {
      throw Object.assign(new Error('用量状态阈值需满足 0 < 正常阈值 < 接近上限阈值 < 100'), { code: 'PLAN_USAGE_THRESHOLDS_INVALID', statusCode: 400 });
    }
    if (candidate.price < 0 && (candidate.usageLevel !== 'custom' || candidate.usageLabel !== '专属用量')) {
      throw Object.assign(new Error('企业私有化方案只能配置为「专属用量」'), { code: 'PLAN_ENTERPRISE_USAGE_INVALID', statusCode: 400 });
    }
    if (candidate.autoRenewEnabled) {
      if (candidate.price <= 0) throw Object.assign(new Error('只有正价套餐可开启自动续费'), { code: 'PLAN_AUTO_RENEW_PRICE_INVALID', statusCode: 400 });
      if (!/^\d{1,32}$/.test(candidate.wechatContractPlanId ?? '')) throw Object.assign(new Error('开启自动续费前必须填写微信委托代扣模板 ID'), { code: 'PLAN_CONTRACT_TEMPLATE_REQUIRED', statusCode: 400 });
      if (candidate.autoRenewMode !== 'delay_24h') throw Object.assign(new Error('当前只支持「通知后 24 小时扣费」模式'), { code: 'PLAN_AUTO_RENEW_MODE_INVALID', statusCode: 400 });
    }
    const others = await prisma.plan.findMany({ where: candidate.id ? { id: { not: candidate.id } } : {} });
    for (const other of others.filter((p) => p.planFamilyKey === candidate.planFamilyKey && !candidate.syncFamilyBenefits)) {
      if ((other.tierRank ?? candidate.tierRank) !== candidate.tierRank || (other.usageLevel ?? candidate.usageLevel) !== candidate.usageLevel
        || other.tokenQuotaPerMonth !== candidate.tokenQuotaPerMonth || other.creditsPerMonth !== candidate.creditsPerMonth || other.agentCount !== candidate.agentCount) {
        throw Object.assign(new Error(`同一方案分组的月付与年付必须保持档位、用量等级和月度权益一致（冲突：${other.name}）`), { code: 'PLAN_FAMILY_BENEFITS_MISMATCH', statusCode: 409 });
      }
    }
    const standards = others.filter((p) => p.usageLevel === 'standard' && (!candidate.syncFamilyBenefits || p.planFamilyKey !== candidate.planFamilyKey));
    if (candidate.usageLevel === 'standard' && standards.some((p) => p.tokenQuotaPerMonth !== candidate.tokenQuotaPerMonth)) {
      throw Object.assign(new Error('所有标准用量方案必须使用同一月度基线'), { code: 'PLAN_STANDARD_BASELINE_MISMATCH', statusCode: 409 });
    }
    const multiple = candidate.usageLevel === '5x' ? 5 : candidate.usageLevel === '20x' ? 20 : 0;
    if (multiple) {
      const baseline = standards[0]?.tokenQuotaPerMonth;
      if (baseline === undefined) throw Object.assign(new Error(`配置 ${multiple}x 用量前必须先配置标准用量基线`), { code: 'PLAN_STANDARD_BASELINE_REQUIRED', statusCode: 409 });
      if (candidate.tokenQuotaPerMonth < baseline * multiple) {
        const actual = baseline > 0 ? (candidate.tokenQuotaPerMonth / baseline).toFixed(2) : '0';
        throw Object.assign(new Error(`当前月度额度仅为标准档的 ${actual}x，不能标记为 ${multiple}x 用量`), { code: 'PLAN_USAGE_MULTIPLIER_MISMATCH', statusCode: 409 });
      }
    }
  }

  // 新建套餐：与改价同级风险（新档立刻对外可售）→ requireSuper + 审计。
  app.post<{ Body: { name?: string; price?: number; period?: string; planFamilyKey?: string; tierRank?: number; usageLevel?: string; usageLabel?: string; usageNormalPercent?: number; usageNearPercent?: number; creditsPerMonth?: number; tokenQuotaPerMonth?: number; agentCount?: number; featuresJson?: string[]; highlighted?: boolean; hidden?: boolean; sort?: number; autoRenewEnabled?: boolean; wechatContractPlanId?: string | null; autoRenewMode?: string; promoPrice?: number | null; promoStartsAt?: string | null; promoEndsAt?: string | null; promoLabel?: string | null } }>(
    '/admin/plans',
    async (req, reply) => {
      const actor = actorOf(req);
      try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
      const b = req.body ?? {};
      const name = typeof b.name === 'string' ? b.name.trim().slice(0, 60) : '';
      if (!name) return reply.code(400).send({ error: '套餐名称必填', code: 'PLAN_NAME_REQUIRED' });
      // 同名套餐会让「按 name 找档」的存量逻辑（TEST_DEFAULT_PLAN_NAME 等）撞车，直接拒。
      if (await prisma.plan.findFirst({ where: { name } })) {
        return reply.code(409).send({ error: `已存在同名套餐「${name}」`, code: 'PLAN_NAME_EXISTS' });
      }
      const period = typeof b.period === 'string' && (PLAN_PERIODS as readonly string[]).includes(b.period) ? b.period : 'month';
      // price：分；-1=面议（企业版语义，自助购买会 402 CONTACT_SALES），其余须 ≥0。
      const price = typeof b.price === 'number' && Number.isFinite(b.price) && (b.price >= 0 || Math.round(b.price) === -1)
        ? Math.round(b.price) : null;
      if (price === null) return reply.code(400).send({ error: '价格非法（分；-1=面议）', code: 'PLAN_PRICE_INVALID' });
      const num = (v: unknown, min: number) => typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.round(v) : null;
      // creditsPerMonth 允许负数（-1=不限量）；额度/助手数须 ≥0。
      const creditsPerMonth = typeof b.creditsPerMonth === 'number' && Number.isFinite(b.creditsPerMonth) ? Math.round(b.creditsPerMonth) : 0;
      const tokenQuotaPerMonth = typeof b.tokenQuotaPerMonth === 'number' && Number.isFinite(b.tokenQuotaPerMonth)
        && (b.tokenQuotaPerMonth >= 0 || Math.round(b.tokenQuotaPerMonth) === -1)
        ? Math.round(b.tokenQuotaPerMonth) : 0;
      const agentCount = num(b.agentCount, 0) ?? 0;
      const planFamilyKey = typeof b.planFamilyKey === 'string' ? b.planFamilyKey.trim().slice(0, 60) : '';
      const tierRank = num(b.tierRank, 0) ?? 0;
      const usageLevel = typeof b.usageLevel === 'string' ? b.usageLevel : '';
      const usageLabel = typeof b.usageLabel === 'string' ? b.usageLabel.trim().slice(0, 30) : '';
      const usageNormalPercent = num(b.usageNormalPercent, 1) ?? 50;
      const usageNearPercent = num(b.usageNearPercent, 1) ?? 80;
      const autoRenewEnabled = b.autoRenewEnabled === true;
      const wechatContractPlanId = typeof b.wechatContractPlanId === 'string' ? b.wechatContractPlanId.trim().slice(0, 32) || null : null;
      const autoRenewMode = 'delay_24h';
      // 优惠价（分）：null/省略=不做优惠。价格与生效窗口的合法性统一在 validatePlanCommercial 里判。
      const promoPrice = typeof b.promoPrice === 'number' && Number.isFinite(b.promoPrice) ? Math.round(b.promoPrice) : null;
      const promoLabel = typeof b.promoLabel === 'string' ? b.promoLabel.trim().slice(0, 20) || null : null;
      let promoStartsAt: Date | null; let promoEndsAt: Date | null;
      try {
        promoStartsAt = parsePromoAt(b.promoStartsAt, '优惠生效时间');
        promoEndsAt = parsePromoAt(b.promoEndsAt, '优惠结束时间');
      } catch (e) { return sendErr(reply, e); }
      try { await validatePlanCommercial({ price, planFamilyKey, tierRank, usageLevel, usageLabel, tokenQuotaPerMonth, creditsPerMonth, agentCount, usageNormalPercent, usageNearPercent, autoRenewEnabled, wechatContractPlanId, autoRenewMode, promoPrice, promoStartsAt, promoEndsAt }); }
      catch (e) { return sendErr(reply, e); }
      // sort 缺省排到末尾，避免新档默契插到第一个（前台按 sort 展示，第一档还兼作历史默认档语义）。
      const maxSort = (await prisma.plan.aggregate({ _max: { sort: true } }))._max.sort ?? -1;
      const plan = await prisma.plan.create({
        data: {
          name, price, period, planFamilyKey, tierRank, usageLevel, usageLabel, usageNormalPercent, usageNearPercent,
          creditsPerMonth, tokenQuotaPerMonth, agentCount,
          featuresJson: Array.isArray(b.featuresJson) ? b.featuresJson.map(String).slice(0, 20) : [],
          highlighted: b.highlighted === true,
          hidden: b.hidden === true,
          autoRenewEnabled, wechatContractPlanId, autoRenewMode,
          promoPrice, promoStartsAt, promoEndsAt, promoLabel,
          sort: num(b.sort, 0) ?? maxSort + 1,
        },
      });
      await recordAudit({
        action: 'admin.plan.create',
        payload: { by: actorName(actor), id: plan.id, name: plan.name, price: plan.price, period: plan.period, creditsPerMonth: plan.creditsPerMonth, tokenQuotaPerMonth: plan.tokenQuotaPerMonth, agentCount: plan.agentCount, hidden: plan.hidden, sort: plan.sort, promoPrice: plan.promoPrice, promoStartsAt: plan.promoStartsAt?.toISOString() ?? null, promoEndsAt: plan.promoEndsAt?.toISOString() ?? null },
      });
      return reply.code(201).send(adminPlanView(plan));
    },
  );
  // 改价直接影响营收：仅 owner/master（requireSuper，与资金三写同级）；字段白名单 + 数值校验
  //（此前 data: req.body 直透 prisma 属 mass-assignment 隐患）；审计带操作人与改前/改后快照。
  app.patch<{ Params: { id: string }; Body: { name?: string; price?: number; period?: string; planFamilyKey?: string; tierRank?: number; usageLevel?: string; usageLabel?: string; usageNormalPercent?: number; usageNearPercent?: number; creditsPerMonth?: number; tokenQuotaPerMonth?: number; agentCount?: number; featuresJson?: string[]; highlighted?: boolean; hidden?: boolean; sort?: number; syncFamilyBenefits?: boolean; autoRenewEnabled?: boolean; wechatContractPlanId?: string | null; autoRenewMode?: string; promoPrice?: number | null; promoStartsAt?: string | null; promoEndsAt?: string | null; promoLabel?: string | null } }>(
    '/admin/plans/:id',
    async (req, reply) => {
      const actor = actorOf(req);
      try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
      const before = await prisma.plan.findUnique({ where: { id: req.params.id } });
      if (!before) return reply.code(404).send({ error: '套餐不存在', code: 'PLAN_NOT_FOUND' });
      const b = req.body ?? {};
      const data: Prisma.PlanUpdateInput = {};
      if (typeof b.name === 'string' && b.name.trim()) data.name = b.name.trim().slice(0, 60);
      // price：分；-1=面议（admin 前端约定），其余须 ≥0
      if (typeof b.price === 'number' && Number.isFinite(b.price) && (b.price >= 0 || Math.round(b.price) === -1)) data.price = Math.round(b.price);
      // creditsPerMonth：负数=企业版不限量语义，放行任意整数
      if (typeof b.creditsPerMonth === 'number' && Number.isFinite(b.creditsPerMonth)) data.creditsPerMonth = Math.round(b.creditsPerMonth);
      if (typeof b.tokenQuotaPerMonth === 'number' && Number.isFinite(b.tokenQuotaPerMonth)
        && (b.tokenQuotaPerMonth >= 0 || Math.round(b.tokenQuotaPerMonth) === -1)) data.tokenQuotaPerMonth = Math.round(b.tokenQuotaPerMonth);
      if (typeof b.agentCount === 'number' && Number.isFinite(b.agentCount) && b.agentCount >= 0) data.agentCount = Math.round(b.agentCount);
      if (Array.isArray(b.featuresJson)) data.featuresJson = b.featuresJson.map(String).slice(0, 20);
      if (typeof b.highlighted === 'boolean') data.highlighted = b.highlighted;
      // period / hidden / sort 此前只能靠脚本改——脚本删掉后必须在这里补齐，否则运营配不出年付档和隐藏档。
      if (typeof b.period === 'string' && (PLAN_PERIODS as readonly string[]).includes(b.period)) data.period = b.period;
      if (typeof b.hidden === 'boolean') data.hidden = b.hidden;
      if (typeof b.sort === 'number' && Number.isFinite(b.sort) && b.sort >= 0) data.sort = Math.round(b.sort);
      if (typeof b.planFamilyKey === 'string') data.planFamilyKey = b.planFamilyKey.trim().slice(0, 60);
      if (typeof b.tierRank === 'number' && Number.isFinite(b.tierRank) && b.tierRank >= 0) data.tierRank = Math.round(b.tierRank);
      if (typeof b.usageLevel === 'string' && (USAGE_LEVELS as readonly string[]).includes(b.usageLevel)) data.usageLevel = b.usageLevel;
      if (typeof b.usageLabel === 'string') data.usageLabel = b.usageLabel.trim().slice(0, 30);
      if (typeof b.usageNormalPercent === 'number') data.usageNormalPercent = Math.round(b.usageNormalPercent);
      if (typeof b.usageNearPercent === 'number') data.usageNearPercent = Math.round(b.usageNearPercent);
      if (typeof b.autoRenewEnabled === 'boolean') data.autoRenewEnabled = b.autoRenewEnabled;
      if (typeof b.wechatContractPlanId === 'string' || b.wechatContractPlanId === null) data.wechatContractPlanId = b.wechatContractPlanId?.trim().slice(0, 32) || null;
      if (typeof b.autoRenewMode === 'string') data.autoRenewMode = b.autoRenewMode;
      // 优惠：显式传 null 才是「取消优惠」，不传则保持原样（PATCH 语义）。
      if (b.promoPrice === null) data.promoPrice = null;
      else if (typeof b.promoPrice === 'number' && Number.isFinite(b.promoPrice)) data.promoPrice = Math.round(b.promoPrice);
      if (typeof b.promoLabel === 'string' || b.promoLabel === null) data.promoLabel = b.promoLabel?.trim().slice(0, 20) || null;
      try {
        if (b.promoStartsAt !== undefined) data.promoStartsAt = parsePromoAt(b.promoStartsAt, '优惠生效时间');
        if (b.promoEndsAt !== undefined) data.promoEndsAt = parsePromoAt(b.promoEndsAt, '优惠结束时间');
      } catch (e) { return sendErr(reply, e); }
      const candidate = { ...before, ...data } as typeof before;
      try {
        await validatePlanCommercial({
          id: before.id, price: Number(candidate.price), planFamilyKey: String(candidate.planFamilyKey ?? ''), tierRank: Number(candidate.tierRank ?? 0),
          usageLevel: String(candidate.usageLevel ?? ''), usageLabel: String(candidate.usageLabel ?? ''),
          tokenQuotaPerMonth: Number(candidate.tokenQuotaPerMonth), creditsPerMonth: Number(candidate.creditsPerMonth), agentCount: Number(candidate.agentCount),
          usageNormalPercent: Number(candidate.usageNormalPercent), usageNearPercent: Number(candidate.usageNearPercent),
          syncFamilyBenefits: b.syncFamilyBenefits === true,
          autoRenewEnabled: Boolean(candidate.autoRenewEnabled), wechatContractPlanId: candidate.wechatContractPlanId, autoRenewMode: candidate.autoRenewMode,
          promoPrice: candidate.promoPrice, promoStartsAt: candidate.promoStartsAt, promoEndsAt: candidate.promoEndsAt,
        });
      } catch (e) { return sendErr(reply, e); }
      const plan = await prisma.$transaction(async (tx) => {
        const updated = await tx.plan.update({ where: { id: req.params.id }, data });
        if (b.syncFamilyBenefits === true && updated.planFamilyKey) {
          await tx.plan.updateMany({
            where: { id: { not: updated.id }, planFamilyKey: updated.planFamilyKey },
            data: {
              tierRank: updated.tierRank, usageLevel: updated.usageLevel, usageLabel: updated.usageLabel,
              usageNormalPercent: updated.usageNormalPercent, usageNearPercent: updated.usageNearPercent,
              creditsPerMonth: updated.creditsPerMonth, tokenQuotaPerMonth: updated.tokenQuotaPerMonth, agentCount: updated.agentCount,
            },
          });
        }
        return updated;
      });
      await recordAudit({
        action: 'admin.plan.update',
        payload: {
          by: actorName(actor), id: plan.id, name: plan.name,
          before: { price: before.price, period: before.period, creditsPerMonth: before.creditsPerMonth, tokenQuotaPerMonth: before.tokenQuotaPerMonth, agentCount: before.agentCount, hidden: before.hidden, sort: before.sort, promoPrice: before.promoPrice, promoStartsAt: before.promoStartsAt?.toISOString() ?? null, promoEndsAt: before.promoEndsAt?.toISOString() ?? null },
          after: { price: plan.price, period: plan.period, creditsPerMonth: plan.creditsPerMonth, tokenQuotaPerMonth: plan.tokenQuotaPerMonth, agentCount: plan.agentCount, hidden: plan.hidden, sort: plan.sort, promoPrice: plan.promoPrice, promoStartsAt: plan.promoStartsAt?.toISOString() ?? null, promoEndsAt: plan.promoEndsAt?.toISOString() ?? null },
          syncFamilyBenefits: b.syncFamilyBenefits === true, planFamilyKey: plan.planFamilyKey,
        },
      });
      return adminPlanView(plan);
    },
  );

  // 下架/删除套餐：**有用户在册就一律不删**（Plan 被 user.planId 引用，硬删会打断外键；
  // 且在册用户的权益锚点、续费、升级折算都要回读该档）。这条引用计数守卫替代了原先脚本里的同名逻辑。
  // 想让一个档停售但不影响在册用户 → 改 hidden=true（列表不返回、非白名单不可购）。
  app.delete<{ Params: { id: string } }>('/admin/plans/:id', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const plan = await prisma.plan.findUnique({ where: { id: req.params.id } });
    if (!plan) return reply.code(404).send({ error: '套餐不存在', code: 'PLAN_NOT_FOUND' });
    const refs = await prisma.user.count({ where: { planId: plan.id } });
    if (refs > 0) {
      return reply.code(409).send({
        error: `「${plan.name}」仍有 ${refs} 个用户在册，不能删除。先把这些用户改到其他套餐，或改为「隐藏」停售。`,
        code: 'PLAN_IN_USE',
        refs,
      });
    }
    await prisma.plan.delete({ where: { id: plan.id } });
    await recordAudit({
      action: 'admin.plan.delete',
      payload: { by: actorName(actor), id: plan.id, name: plan.name, price: plan.price, period: plan.period },
    });
    return { ok: true };
  });

  // V7-12：单次付费商品（SKU）目录——运营可改价/启停（module/service/storage 的 key、kind、grantsModuleKey
  // 走代码目录 admin:sync-content，不在此改）。
  // 2026-08-13 增购包：kind=credits(钻石) / quota(算力) 两类档位由运营在后台**自建**（POST/DELETE 只对这两类开放，
  // 数量在 metaJson.amount）——对外定价归运营不归代码，故不进 seedConfig.SKUS，也不受 admin:sync-content 影响。
  const PACK_KINDS = new Set(['credits', 'quota']);
  const adminSku = (s: { id: string; key: string; name: string; desc: string; priceFen: number; kind: string; grantsModuleKey: string | null; metaJson: unknown; enabled: boolean; sort: number }) => ({
    id: s.id, key: s.key, name: s.name, desc: s.desc, priceFen: s.priceFen, kind: s.kind,
    grantsModuleKey: s.grantsModuleKey,
    amount: PACK_KINDS.has(s.kind) ? skuPackAmount(s.metaJson) : null,
    enabled: s.enabled, sort: s.sort,
  });
  app.get('/admin/skus', async () => (await prisma.sku.findMany({ orderBy: { sort: 'asc' } })).map(adminSku));

  // 新建增购包档位。只允许 credits/quota：module/service/storage 的发放逻辑绑代码（grantsModuleKey / metaJson.bytes），
  // 后台凭空造一行只会得到「付了钱发不出权益」的商品，故 400 拒绝。
  app.post<{ Body: { kind?: string; name?: string; desc?: string; priceFen?: number; amount?: number; enabled?: boolean; sort?: number } }>(
    '/admin/skus',
    async (req, reply) => {
      const actor = actorOf(req);
      try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
      const b = req.body ?? {};
      const kind = String(b.kind ?? '').trim();
      if (!PACK_KINDS.has(kind)) {
        return reply.code(400).send({ error: '只能新建增购包（credits 钻石 / quota 算力）；其他类型商品走代码目录', code: 'SKU_KIND_NOT_ALLOWED' });
      }
      const name = String(b.name ?? '').trim().slice(0, 60);
      if (!name) return reply.code(400).send({ error: '名称必填', code: 'BAD_NAME' });
      const amount = Number(b.amount);
      if (!Number.isInteger(amount) || amount <= 0) {
        return reply.code(400).send({ error: '数量必须是正整数', code: 'BAD_AMOUNT' });
      }
      const priceFen = Number(b.priceFen);
      // 0 元档不建：免费发放走既有用户运营写口（补发钻石 / 调额度），别在售卖目录里开白送入口。
      if (!Number.isInteger(priceFen) || priceFen <= 0) {
        return reply.code(400).send({ error: '售价（分）必须是大于 0 的整数；免费发放请走用户额度/钻石运营操作', code: 'BAD_PRICE' });
      }
      // key 服务端生成（运营不填、也不该编）：随机短 id 防碰撞，冲突极小概率下由 @unique 兜底。
      const key = `pack-${kind}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
      let sku;
      try {
        sku = await prisma.sku.create({
          data: {
            key, name,
            desc: String(b.desc ?? '').trim().slice(0, 500),
            priceFen: Math.round(priceFen), kind,
            metaJson: { amount } as Prisma.InputJsonValue,
            enabled: typeof b.enabled === 'boolean' ? b.enabled : true,
            sort: typeof b.sort === 'number' ? Math.round(b.sort) : 0,
          },
        });
      } catch (e) { return sendErr(reply, e); }
      await recordAudit({
        action: 'admin.sku.create',
        payload: { by: actorName(actor), key: sku.key, kind, name: sku.name, priceFen: sku.priceFen, amount, enabled: sku.enabled, sort: sku.sort },
      });
      return reply.code(201).send(adminSku(sku));
    },
  );

  app.patch<{ Params: { key: string }; Body: { name?: string; desc?: string; priceFen?: number; amount?: number; enabled?: boolean; sort?: number } }>(
    '/admin/skus/:key',
    async (req, reply) => {
      // 改价/启停直接影响营收：仅 owner/master（与套餐改价、资金三写同级），审计带操作人与前后快照。
      const actor = actorOf(req);
      try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
      const existing = await prisma.sku.findUnique({ where: { key: req.params.key } });
      if (!existing) return reply.code(404).send({ error: 'SKU 不存在', code: 'SKU_NOT_FOUND' });
      const b = req.body ?? {};
      const data: Record<string, unknown> = {};
      if (typeof b.name === 'string') data.name = b.name.trim().slice(0, 60);
      if (typeof b.desc === 'string') data.desc = b.desc.trim().slice(0, 500);
      if (typeof b.priceFen === 'number' && b.priceFen >= 0) data.priceFen = Math.round(b.priceFen);
      if (typeof b.enabled === 'boolean') data.enabled = b.enabled;
      if (typeof b.sort === 'number') data.sort = Math.round(b.sort);
      // 数量只对增购包开放（storage 的 metaJson.bytes 归代码）。改动只影响新订单：已下单的按
      // buildOrderSnapshot 存的 metaJson 快照发放（见 markPaidAndApply / revokeOrderGrant）。
      if (b.amount !== undefined) {
        if (!PACK_KINDS.has(existing.kind)) {
          return reply.code(400).send({ error: '只有增购包（credits/quota）能改数量', code: 'SKU_AMOUNT_NOT_ALLOWED' });
        }
        if (!Number.isInteger(b.amount) || b.amount <= 0) {
          return reply.code(400).send({ error: '数量必须是正整数', code: 'BAD_AMOUNT' });
        }
        const meta = (existing.metaJson as Record<string, unknown> | null) ?? {};
        data.metaJson = { ...meta, amount: b.amount } as Prisma.InputJsonValue;
      }
      const sku = await prisma.sku.update({ where: { key: req.params.key }, data });
      await recordAudit({
        action: 'admin.sku.update',
        payload: {
          by: actorName(actor), key: sku.key,
          before: { priceFen: existing.priceFen, enabled: existing.enabled, amount: skuPackAmount(existing.metaJson) },
          after: { priceFen: sku.priceFen, enabled: sku.enabled, amount: skuPackAmount(sku.metaJson) },
        },
      });
      return adminSku(sku);
    },
  );

  // 删除增购包档位。只允许 credits/quota（其余归代码目录）；有历史订单挂着就不删——订单快照虽然自带
  // metaJson，但删了行会让订单页/对账失去商品来源，改用「停用」下架。
  app.delete<{ Params: { key: string } }>('/admin/skus/:key', async (req, reply) => {
    const actor = actorOf(req);
    try { requireSuper(actor); } catch (e) { return sendErr(reply, e, 403); }
    const existing = await prisma.sku.findUnique({ where: { key: req.params.key } });
    if (!existing) return reply.code(404).send({ error: 'SKU 不存在', code: 'SKU_NOT_FOUND' });
    if (!PACK_KINDS.has(existing.kind)) {
      return reply.code(400).send({ error: '只能删除增购包（credits/quota）；其他类型商品走代码目录', code: 'SKU_KIND_NOT_ALLOWED' });
    }
    const refs = await prisma.paymentOrder.count({ where: { skuKey: existing.key } });
    if (refs > 0) {
      return reply.code(409).send({
        error: `「${existing.name}」已有 ${refs} 笔订单，不能删除。改为「停用」即可下架。`,
        code: 'SKU_IN_USE',
        refs,
      });
    }
    await prisma.sku.delete({ where: { key: existing.key } });
    await recordAudit({
      action: 'admin.sku.delete',
      payload: { by: actorName(actor), key: existing.key, kind: existing.kind, name: existing.name, priceFen: existing.priceFen, amount: skuPackAmount(existing.metaJson) },
    });
    return { ok: true };
  });

  // ===== D-1 / WO-12：处方多来源漏斗报表（处方六态聚合 + 开通来源计数，一次两块） =====
  app.get<{ Querystring: { days?: string } }>('/admin/prescriptions/funnel', async (req): Promise<AdminPrescriptionFunnel> => {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const [prescriptions, activations] = await Promise.all([
      prescriptionFunnel(days),
      activationSourceCounts(days),
    ]);
    return { days, prescriptions, activations };
  });

  // ===== D-3-7：生态工具注册表（CRUD；enabled 控制是否可开方，appId 空则拒绝启用） =====
  const ecoView = (e: { id: string; name: string; desc: string; appId: string; path: string; enabled: boolean; sort: number; updatedAt: Date }): AdminEcoTool =>
    ({ id: e.id, name: e.name, desc: e.desc, appId: e.appId, path: e.path, enabled: e.enabled, sort: e.sort, updatedAt: isoSecond(e.updatedAt) });

  app.get('/admin/eco-tools', async (): Promise<AdminEcoTool[]> => {
    const rows = await prisma.ecoTool.findMany({ orderBy: [{ sort: 'asc' }, { createdAt: 'asc' }] });
    return rows.map(ecoView);
  });

  app.post<{ Body: AdminEcoToolCreate }>('/admin/eco-tools', async (req, reply): Promise<AdminEcoTool | void> => {
    const b = req.body ?? ({} as AdminEcoToolCreate);
    const id = String(b.id ?? '').trim();
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) return reply.code(400).send({ error: 'toolKey 需小写字母开头（可含数字与连字符）', code: 'ECO_KEY_INVALID' });
    if (!String(b.name ?? '').trim()) return reply.code(400).send({ error: '请填写名称', code: 'ECO_NAME_REQUIRED' });
    const exists = await prisma.ecoTool.findUnique({ where: { id } });
    if (exists) return reply.code(409).send({ error: 'toolKey 已存在', code: 'ECO_KEY_EXISTS' });
    const appId = String(b.appId ?? '').trim();
    const enabled = b.enabled === true;
    // 启用前必须有 appId（否则前端 navigateToMiniProgram 无目标）。
    if (enabled && !appId) return reply.code(400).send({ error: '启用前需先填目标小程序 appId', code: 'ECO_APPID_REQUIRED' });
    const row = await prisma.ecoTool.create({
      data: {
        id, name: String(b.name).trim().slice(0, 40), desc: String(b.desc ?? '').trim().slice(0, 300),
        appId, path: String(b.path ?? '').trim().slice(0, 200), enabled, sort: Number(b.sort) || 0,
      },
    });
    await recordAudit({ action: 'admin.ecoTool.create', payload: { id: row.id, enabled: row.enabled } });
    return ecoView(row);
  });

  app.patch<{ Params: { id: string }; Body: AdminEcoToolUpdate }>('/admin/eco-tools/:id', async (req, reply): Promise<AdminEcoTool | void> => {
    const existing = await prisma.ecoTool.findUnique({ where: { id: req.params.id } });
    if (!existing) return reply.code(404).send({ error: '生态工具不存在', code: 'ECO_NOT_FOUND' });
    const b = req.body ?? {};
    const data: Record<string, unknown> = {};
    if (typeof b.name === 'string') data.name = b.name.trim().slice(0, 40);
    if (typeof b.desc === 'string') data.desc = b.desc.trim().slice(0, 300);
    if (typeof b.appId === 'string') data.appId = b.appId.trim().slice(0, 64);
    if (typeof b.path === 'string') data.path = b.path.trim().slice(0, 200);
    if (typeof b.sort === 'number') data.sort = Math.round(b.sort);
    if (typeof b.enabled === 'boolean') data.enabled = b.enabled;
    // 启用（本次或维持）时必须有 appId：以「更新后的 appId」判定，防启用了却无跳转目标。
    const nextAppId = (data.appId as string | undefined) ?? existing.appId;
    const nextEnabled = (data.enabled as boolean | undefined) ?? existing.enabled;
    if (nextEnabled && !nextAppId) return reply.code(400).send({ error: '启用前需先填目标小程序 appId', code: 'ECO_APPID_REQUIRED' });
    const row = await prisma.ecoTool.update({ where: { id: req.params.id }, data });
    await recordAudit({ action: 'admin.ecoTool.update', payload: { id: row.id, enabled: row.enabled } });
    return ecoView(row);
  });

  app.delete<{ Params: { id: string } }>('/admin/eco-tools/:id', async (req, reply): Promise<{ ok: boolean } | void> => {
    const existing = await prisma.ecoTool.findUnique({ where: { id: req.params.id } });
    if (!existing) return reply.code(404).send({ error: '生态工具不存在', code: 'ECO_NOT_FOUND' });
    await prisma.ecoTool.delete({ where: { id: req.params.id } });
    await recordAudit({ action: 'admin.ecoTool.delete', payload: { id: req.params.id } });
    return { ok: true };
  });

  // —— WO-08：行业基准库运营维护（列表带行业筛选 / upsert / 删除；CSV 由前端逐行拆成 upsert）——
  const bmView = (b: {
    id: string; industry: string; revenueBand: string; metricKey: string; metricName: string; unit: string;
    p25: number | null; p50: number | null; p75: number | null; note: string | null; source: string | null; enabled: boolean; updatedAt: Date;
  }): AdminBenchmark => ({
    id: b.id, industry: b.industry, revenueBand: b.revenueBand, metricKey: b.metricKey, metricName: b.metricName, unit: b.unit,
    p25: b.p25, p50: b.p50, p75: b.p75, note: b.note, source: b.source, enabled: b.enabled, updatedAt: isoSecond(b.updatedAt),
  });
  const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  app.get<{ Querystring: { industry?: string } }>('/admin/benchmarks', async (req): Promise<AdminBenchmark[]> => {
    const industry = req.query.industry?.trim();
    const rows = await prisma.industryBenchmark.findMany({
      where: industry ? { industry } : undefined,
      orderBy: [{ industry: 'asc' }, { revenueBand: 'asc' }, { metricKey: 'asc' }],
    });
    return rows.map(bmView);
  });

  app.post<{ Body: AdminBenchmarkUpsert }>('/admin/benchmarks', async (req, reply): Promise<AdminBenchmark | void> => {
    const b = req.body ?? ({} as AdminBenchmarkUpsert);
    const industry = String(b.industry ?? '').trim();
    const metricKey = String(b.metricKey ?? '').trim();
    const metricName = String(b.metricName ?? '').trim();
    const unit = String(b.unit ?? '').trim();
    const revenueBand = String(b.revenueBand ?? '*').trim() || '*';
    if (!industry) return reply.code(400).send({ error: '请填写行业', code: 'BM_INDUSTRY_REQUIRED' });
    if (!metricKey) return reply.code(400).send({ error: '请填写指标 key', code: 'BM_KEY_REQUIRED' });
    if (!metricName) return reply.code(400).send({ error: '请填写指标名', code: 'BM_NAME_REQUIRED' });
    if (!unit) return reply.code(400).send({ error: '请填写单位', code: 'BM_UNIT_REQUIRED' });
    const data = {
      metricName: metricName.slice(0, 40), unit: unit.slice(0, 16),
      p25: numOrNull(b.p25), p50: numOrNull(b.p50), p75: numOrNull(b.p75),
      note: b.note != null ? String(b.note).trim().slice(0, 200) || null : null,
      source: b.source != null ? String(b.source).trim().slice(0, 200) || null : null,
      enabled: b.enabled !== false, // 缺省启用
    };
    // (industry,revenueBand,metricKey) 唯一 → upsert：命中即更新，未命中即建（CSV 重复导入幂等）。
    const row = await prisma.industryBenchmark.upsert({
      where: { industry_revenueBand_metricKey: { industry, revenueBand, metricKey } },
      update: data,
      create: { industry, revenueBand, metricKey, ...data },
    });
    await recordAudit({ action: 'admin.benchmark.upsert', payload: { id: row.id, industry, metricKey, hasP50: row.p50 != null } });
    return bmView(row);
  });

  app.delete<{ Params: { id: string } }>('/admin/benchmarks/:id', async (req, reply): Promise<{ ok: boolean } | void> => {
    const existing = await prisma.industryBenchmark.findUnique({ where: { id: req.params.id } });
    if (!existing) return reply.code(404).send({ error: '基准行不存在', code: 'BM_NOT_FOUND' });
    await prisma.industryBenchmark.delete({ where: { id: req.params.id } });
    await recordAudit({ action: 'admin.benchmark.delete', payload: { id: req.params.id, industry: existing.industry, metricKey: existing.metricKey } });
    return { ok: true };
  });
}

/**
 * @param products 只统计这些产品的钻石收支，并且**只返回在这些产品下有过流水的用户**。
 *                 省略 = 全部产品合计、全部用户（原行为，逐字节一致）。
 *
 * ⚠️ 只影响 `totalGranted` / `totalSpent`。**`creditBalance` 永远是全局余额** ——
 * 钱包只有一个，「爱速拍的余额」这个东西不存在；按产品切出来的那个数既不等于用户能花的钱，
 * 也不等于任何一笔真实负债。谁要是把它当余额显示，运营就会拿一个不存在的数去跟用户对账。
 *
 * 用户名单也跟着收窄，不只是数字：只被授予爱速拍的运营，不该在这一屏看见一堆只用过军师的人
 * 的姓名、手机号、会话数和成果数（codex 2026-09-11 审出）。
 */
async function buildAdminUsers(products?: readonly string[]): Promise<AdminUserItem[]> {
  // `undefined` = 不收窄（全量）；**空数组 = 收窄到「什么都没有」**，不是全量。
  // 这两者必须分开：一个没有任何产品授权的运营拿到的就是空数组，
  // 若在这里当成「没传过滤条件」，刚堵上的后门就原样又开了一遍。
  const scope = products ? new Set(products) : null;
  const since30 = new Date(now().getTime() - 30 * 864e5);
  const [users, sessions, deliverables, ledgers, tokenAgg, wallets] = await Promise.all([
    prisma.user.findMany({
      orderBy: { createdAt: 'desc' },
      // This endpoint returns a complete array; a silent 300-row cap made
      // older accounts disappear from both client search and account detail.
      include: { tenant: true, plan: true },
    }),
    prisma.session.groupBy({ by: ['userId'], _count: { _all: true }, _max: { updatedAt: true } }),
    prisma.deliverable.groupBy({ by: ['userId'], _count: { _all: true } }),
    // 排序必须与权威余额读取（services/credits.ts 的 balanceIn，[createdAt desc, id desc]）
    // 镜像一致。只按 createdAt 排的话，同一毫秒落的两行谁在后面由数据库决定 ——
    // 这一屏显示的余额会和用户真实余额对不上，而且时对时不对（codex 2026-09-11 审出）。
    prisma.creditLedger.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    // 近 30 天 token 用量：一次 groupBy（[userId,createdAt] 索引），避免 per-user N+1。
    prisma.tokenUsage.groupBy({ by: ['userId'], where: { userId: { not: null }, createdAt: { gte: since30 } }, _sum: { totalTokens: true } }),
    // 月度额度剩余：一次 findMany 取齐所有钱包（不触发 per-user 惰性重置，列表展示用原值）。
    prisma.tokenWallet.findMany({ select: { userId: true, quota: true, balance: true } }),
  ]);
  const sessionMap = new Map(sessions.map((s) => [s.userId, { count: s._count._all, lastAt: s._max.updatedAt }]));
  const deliverableMap = new Map(deliverables.map((d) => [d.userId, d._count._all]));
  const tokenMap = new Map(tokenAgg.map((t) => [t.userId as string, t._sum.totalTokens ?? 0]));
  const walletMap = new Map(wallets.map((w) => [w.userId, w.quota < 0 ? -1 : w.balance])); // -1=不限量
  const creditMap = new Map<string, { balance: number; granted: number; spent: number }>();
  // 收窄视角时，谁在这些产品下有过流水。用于把用户名单也一起收窄。
  const seen = new Set<string>();
  for (const l of ledgers) {
    const s = creditMap.get(l.userId) ?? { balance: 0, granted: 0, spent: 0 };
    // 余额是**全量**流水的最后一行，不受产品过滤影响 —— 钱包只有一个。
    // 这一行必须在 continue 之前：按产品过滤时若跳过了该用户最新的那笔，
    // 余额就会停在更早的一行，显示成一个历史上存在过、现在早已不是的数。
    s.balance = l.balance;
    creditMap.set(l.userId, s);
    if (scope && !scope.has(l.productCode ?? '')) continue;
    seen.add(l.userId);
    if (l.delta > 0) s.granted += l.delta;
    if (l.delta < 0) s.spent += Math.abs(l.delta);
  }
  return users.filter((u) => !scope || seen.has(u.id)).map((u) => {
    const sess = sessionMap.get(u.id);
    const credit = creditMap.get(u.id) ?? { balance: 0, granted: 0, spent: 0 };
    return {
      id: u.id,
      name: u.name,
      phone: displayPhone(u.phone),
      role: u.role,
      tenantId: u.tenantId,
      tenantName: u.tenant.name,
      planName: u.plan?.name ?? null,
      benmingColor: u.benmingColor,
      wechatLinked: !!u.wechatOpenId,
      createdAt: isoSecond(u.createdAt),
      lastSessionAt: sess?.lastAt ? isoSecond(sess.lastAt) : null,
      sessionCount: sess?.count ?? 0,
      deliverableCount: deliverableMap.get(u.id) ?? 0,
      creditBalance: credit.balance,
      totalGranted: credit.granted,
      totalSpent: credit.spent,
      tokenUsed30d: tokenMap.get(u.id) ?? 0,
      quotaRemaining: walletMap.has(u.id) ? (walletMap.get(u.id) as number) : null,
    };
  });
}

function displayPhone(phone: string): string {
  if ((phone.startsWith('wx_') || phone.startsWith('id_unbound_'))) return '微信账号';
  return phone;
}

// 订单号脱敏：只回尾 6 位（避免运营端泄露完整商户订单号）。
function tail6(s: string): string {
  return s.length <= 6 ? s : s.slice(-6);
}

function auditPayload(payload: Prisma.JsonValue | null): Record<string, unknown> {
  return payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
}

function nested(obj: Record<string, unknown>, ...keys: string[]): unknown {
  let cur: unknown = obj;
  for (const key of keys) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
    cur = (cur as Record<string, unknown>)[key];
  }
  return cur ?? null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function shortText(value: unknown, max = 80): string | null {
  const text = stringOrNull(value);
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function auditSummary(action: string, payload: Record<string, unknown>): string | null {
  const method = stringOrNull(payload.method);
  const path = stringOrNull(payload.path);
  const statusCode = numberOrNull(payload.statusCode);
  const ok = typeof payload.ok === 'boolean' ? payload.ok : null;
  const code = shortText(payload.code) ?? shortText(payload.errorCode);
  const error = shortText(payload.error);
  const phone = stringOrNull(payload.phoneMasked);
  const duration = numberOrNull(payload.durationMs);
  const result = ok === true ? '成功' : ok === false ? '失败' : statusCode && statusCode >= 400 ? '失败' : null;
  const target = method && path ? `${method} ${path}` : auditLabel(action);
  const parts = [
    result,
    target,
    statusCode ? `HTTP ${statusCode}` : null,
    duration !== null ? `${duration}ms` : null,
    phone ? `手机号 ${phone}` : null,
    code,
    error,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

function auditIcon(action: string): string {
  if (action.includes('agent')) return 'agent';
  if (action.includes('auth')) return 'user';
  if (action.includes('credit') || action.includes('generate') || action.includes('plan')) return 'crown';
  if (action.includes('http')) return 'clock';
  if (action.includes('ai')) return 'insight';
  return 'alert';
}

function auditLabel(action: string): string {
  const labels: Record<string, string> = {
    'auth.http': '登录 API 行为',
    'admin.http': '后台 API 行为',
    'auth.register': '手机号注册',
    'auth.login': '手机号登录',
    'auth.sms.send_attempt': '短信验证码尝试',
    'auth.login.attempt': '手机号登录尝试',
    'auth.wechat_register': '微信注册（历史）', // 手机号唯一身份后不再产生新记录，存量日志仍需可读
    'auth.wechat_login': '微信登录',
    'auth.wechat_login.attempt': '微信登录尝试',
    'auth.wechat_relinked': '微信身份改绑本账号',
    'auth.wechat_identity_detached': '微信身份被迁走',
    'auth.wechat_phone.attempt': '本机号登录尝试',
    'auth.carrier_onetap.attempt': '运营商一键登录尝试',
    'auth.onetap_register': '一键登录注册',
    'auth.onetap_login': '一键登录',
    'admin.agent.publish': '功能上架',
    'admin.agent.unpublish': '功能下架',
    'admin.agent.update': '智能体配置变更',
    'admin.agent.create': '新增智能体',
    'admin.user.agent.grant': '后台开通智能体',
    'admin.user.agent.revoke': '取消智能体开通',
    'user.agent.purchase': '用户解锁智能体',
    'admin.ai.update': '模型配置变更',
    'admin.account.init': '初始化后台账户',
    'admin.account.init_attempt': '后台初始化尝试',
    'admin.account.login': '后台账户登录',
    'admin.account.login_attempt': '后台登录尝试',
    'admin.account.password': '修改后台密码',
    'admin.account.password_attempt': '后台改密尝试',
    'user.plan.purchase': '用户购买套餐',
    'user.http': '用户 API 行为',
    'user.generate': '用户发起产出',
    'user.library.create': '用户存入方案库',
    'user.library.delete': '用户删除方案',
    'user.session.summarize': '用户生成纪要',
  };
  return labels[action] ?? action;
}
