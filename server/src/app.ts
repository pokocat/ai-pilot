// 应用工厂：构建并注册所有路由的 Fastify 实例（不监听端口）。
// index.ts 用它来 listen；集成测试用它来 app.inject(...) 免端口直测。
import { hasActiveOpsGrant, hasOpsGrant, opsPlanEnabled } from './services/opsPlanGrant.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { serviceProfile, shouldRegister, shouldRunJunshiWorkers } from './serviceProfile.js';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { isAiTestMode, envNum } from './env.js';
import { authRoutes } from './routes/auth.js';
import { metaRoutes } from './routes/meta.js';
import { metricsRoutes } from './routes/metrics.js';
import { alertRoutes } from './routes/alerts.js';
import { agentRoutes } from './routes/agents.js';
import { profileRoutes } from './routes/profile.js';
import { quickscanRoutes } from './routes/quickscan.js';
import { journeyRoutes } from './routes/journey.js';
import { prescriptionRoutes } from './routes/prescriptions.js';
import { brandKitRoutes } from './routes/brandKit.js';
import { businessProfileRoutes } from './routes/businessProfile.js';
import { creativeRoutes } from './routes/creative.js';
import { bizMetricRoutes } from './routes/bizMetrics.js';
import { sayingRoutes } from './routes/sayings.js';
import { sessionRoutes } from './routes/sessions.js';
import { studioRoutes } from './routes/studio.js';
import { generationRoutes } from './routes/generations.js';
import { libraryRoutes } from './routes/library.js';
import { casefileRoutes } from './routes/casefiles.js';
import { battleRoutes } from './routes/battle.js';
import { dataSourceRoutes } from './routes/dataSources.js';
import { moduleRoutes } from './routes/modules.js';
import { searchRoutes } from './routes/search.js';
import { reminderRoutes } from './routes/reminders.js';
import { communityRoutes } from './routes/community.js';
import { wenceRoutes } from './routes/wence.js';
import { decisionRoutes } from './routes/decisions.js';
import { prophecyRoutes } from './routes/prophecies.js';
import { cardRoutes } from './routes/cards.js';
import { projectRoutes } from './routes/projects.js';
import { reportRoutes } from './routes/reports.js';
import { reportShareRoutes } from './routes/reportShare.js';
import { knowledgeRoutes } from './routes/knowledge.js';
import { knowledgePipelineRoutes } from './routes/knowledgePipeline.js';
import { memoryRoutes } from './routes/memories.js';
import { factRoutes } from './routes/facts.js';
import { graphRoutes } from './routes/graph.js';
import { planRoutes } from './routes/plans.js';
import { skuRoutes } from './routes/sku.js';
import { payRoutes } from './routes/pay.js';
import { wechatRoutes } from './routes/wechat.js';
import { adminRoutes } from './routes/admin.js';
import { adminAccountRoutes } from './routes/adminAccount.js';
import { adminReferralRoutes } from './routes/adminReferral.js';
import { adminDistributionRoutes } from './routes/adminDistribution.js';
import { adminInvitesRoutes } from './routes/adminInvites.js';
import { videoRoutes } from './routes/video.js';
import { registerHttpAudit } from './services/audit.js';
import { sandboxEnabled, assertSandboxSafe } from './services/sandbox.js';
import { enterNow } from './services/clock.js';
import { getRedis } from './services/redis.js';
import { JUNSHI_AUDIENCE, QUICKREEL_AUDIENCE } from './services/identity.js';
import { attachIdentityUser, identifyRequest } from './services/identityProvisioning.js';
import { isCorsOriginAllowed } from './services/cors.js';
import { studioWebRoutes } from './routes/studioWeb.js';
import { s2sRoutes } from './routes/s2s.js';
import { opsPlanRoutes } from './routes/opsPlan.js';
import { planGateState, PlanRequiredError } from './services/planGate.js';
import { PlanExpiredError } from './services/tokenQuota.js';
import {
  startEventLoopMonitor, noteRequestStart, noteRequestEnd, noteRequestAborted,
  noteHttpTiming, notePlanGateBlocked,
} from './services/metrics.js';
import { registerOverloadGate } from './services/overloadGate.js';

/**
 * 反代信任配置（压测 P0-0）。
 *
 * 原来 `Fastify({...})` 没设 trustProxy，`req.ip` 取 socket 对端地址；而生产 Nginx 是从 127.0.0.1 反代过来的
 * （见 deploy/nginx.conf.example），于是**所有用户的 req.ip 都是 127.0.0.1**。@fastify/rate-limit 默认按
 * req.ip 分桶，结果全站共用一个 300/min 的桶 ≈ 5 RPS，超出即 429——这是一条隐藏的吞吐天花板，
 * 而且 2026-07 那轮压测因为跑在 NODE_ENV=test（限流插件根本没注册）而结构性地测不到它。
 *
 * 默认 'loopback'：只信任本机反代传来的 X-Forwarded-For。这是对当前部署形态最安全的默认值——
 * 若进程被直接暴露到公网，来自外部的 XFF 一律不采信，避免客户端自报 IP 绕过限流。
 * 上 ALB / 多层反代后用 TRUST_PROXY 覆盖：填回源网段（逗号分隔 CIDR）或跳数（如 "2"）。
 * 显式 TRUST_PROXY=false 可关掉（仅用于直接暴露且不经任何反代的场景）。
 */
function trustProxyOption(): boolean | string | number {
  const raw = (process.env.TRUST_PROXY ?? '').trim();
  if (!raw) return 'loopback';
  if (raw === 'false') return false;
  if (raw === 'true') return true; // 无条件信任：仅在入口层已保证 XFF 可信时使用
  if (/^\d+$/.test(raw)) return Number(raw); // 跳数
  return raw; // CIDR / 网段列表，交给 proxy-addr 解析
}

export async function buildApp(opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  // 启动期硬护栏：生产环境误开 PAY_SANDBOX → 拒绝启动（可测 seam 绝不漏到线上）。
  assertSandboxSafe();

  const app = Fastify({ logger: opts.logger ? { level: 'info' } : false, trustProxy: trustProxyOption() });

  // 兼容「Content-Type: application/json 但 body 为空」的 POST（如无 body 的 activate / 报告渲染等接口）。
  // fastify 5.x 默认对空 JSON body 抛 FST_ERR_CTP_EMPTY_JSON_BODY(400)；而前端/小程序的请求封装会无条件带
  // application/json 头，无 body 的 POST 就被拒。这里把空 body 解析成 {}，非空仍正常解析(非法 JSON → 400)。
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    // 保留原文供支付回调等需要验签的路由读取（req.rawBody）。
    (req as typeof req & { rawBody?: string }).rawBody = body as string;
    const s = (body as string).trim();
    if (!s) return done(null, {});
    try { done(null, JSON.parse(s)); }
    catch (err) { (err as Error & { statusCode?: number }).statusCode = 400; done(err as Error, undefined); }
  });

  // 跨域白名单（services/cors.ts）：CORS_ALLOWED_ORIGINS 或内置清单；非白名单 Origin 不回任何 CORS 头。
  // 不带 Origin 的请求（小程序、服务间调用）不受影响。SSE 走 raw.writeHead，另由 sseCorsHeaders 补头。
  await app.register(cors, { origin: (origin, cb) => cb(null, isCorsOriginAllowed(origin)) });
  // 知识库文档上传：单文件、≤20MB（解析器在 docParse 按需动态加载）。
  // 快出片视频素材允许 100MB；其余上传路由继续在自身 handler 按 5/10/20MB 业务上限二次校验。
  // 克隆上传当前有 7 个业务字段：kind/voiceSource/avatarId/voiceId/name/clientRequestId/expectedCredits。
  // 微信会连空的可选字段也逐项发出；上限仍为 5 时，排在最后的幂等号与确认报价会触发
  // ERR_STREAM_PREMATURE_CLOSE，最新版客户端反而被 BFF 拒成 422。保留 16 的有界上限，既容纳
  // 当前契约和少量演进余量，也不把 multipart 字段数完全放开。
  await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024, files: 1, fields: 16 } });

  // 全站限流（此前完全无 limit_req，SMS/AI 生成/下单等成本型接口零防刷，机器常态被扫描器扫——见售卖前体检 P1）。
  // 全局宽松兜底（正常用户远不会触及），成本/鉴权型路由用 route-level config.rateLimit 收紧（见 auth.ts 等）。
  // 测试(NODE_ENV=test)不启用，避免 app.inject 同源请求把套件打成 429。
  //
  // 压测 P0-0 修正：
  //   ① keyGenerator 改为「已登录按用户、未登录按 IP」。原来用插件默认的 req.ip，配合缺失的 trustProxy，
  //      全站会共用一个桶（见 trustProxyOption 注释）。按用户分桶后，成本闸才真正落到「每个人」头上，
  //      也不会被同一运营商 NAT 出口的大量小程序用户互相挤掉。
  //   ② 阈值提到 600/min 并可用 RATE_LIMIT_MAX 覆盖：分桶修对之后，原来的 300 是「每人 5 RPS」，
  //      对正常使用足够，但匿名 IP 桶要容纳 NAT 后的多个真人，故给一档余量。
  //   ③ 配了 REDIS_URL 时用 Redis store，多实例共享计数；否则内存 store（单实例有效）。
  if (!isAiTestMode()) {
    const redis = await getRedis();
    await app.register(rateLimit, {
      global: true,
      max: envNum('RATE_LIMIT_MAX', 600),
      timeWindow: process.env.RATE_LIMIT_WINDOW ?? '1 minute',
      ...(redis ? { redis } : {}),
      keyGenerator: (req) => {
        // identifyRequest 是纯计算、不查库（HMAC 校验 / 已缓存 JWKS 的 RS256 验签），
        // 放在限流键上开销可忽略；认不出来就退回 IP。
        // 老 `x-user-id` → `u:<userId>`（桶键一个字节不变）；账号中心 bearer → `id:<sub>`。
        return identifyRequest(req)?.key ?? `ip:${req.ip}`;
      },
      // 探活不能被限流吃掉（ALB / systemd / docker healthcheck 都打这几个路径）。
      // 用 startsWith 而非全等：req.url 带 query 时全等会失配。
      allowList: (req) => req.url.startsWith('/api/health'),
    });
  }

  // 过载主动降级（压测 P0-5）。压测实测：450 RPS 交付 450，800 RPS 只交付约 366——**过载时有效吞吐
  // 不升反降**（典型拥塞崩溃），且失败形态是「排队 + 10s 超时」而非进程崩溃。与其让所有人一起劣化到
  // P95 6.23s，不如让超出容量的少数请求快速 503。
  //
  // 阈值口径：450 RPS 稳态下 P95 ≈ 40ms → 在途约 18 个；越过悬崖后 P95 6.23s → 在途约 3000 个。
  // 默认 200 落在两者之间（对正常态有 10 倍余量，又能在排队刚形成时就介入）。设 0 关闭。
  //
  // 不计入的三类：
  //   ① 探活——被限流挡住或被过载计数误伤，会让健康实例被摘掉，正好帮倒忙。
  //   ② 长耗时 LLM 路径（SSE 的 /api/generate、同步的 /api/generate-sync、
  //      /api/brand-kit/generate、/api/me/dossier/generate）——它们一挂就是几十秒到几分钟，
  //      算进一个 200 的在途预算会瞬间占满，让这道闸对真正要防的「快接口排队」失去意义。
  //      这类请求的并发由 services/llmGate.ts 按上游配额单独管，本闸不重复管。
  //   ③ 外部 BFF 代理（/api/video/*）——同步等 aidrama，上游预算 AIDRAMA_CLIP_TIMEOUT_MS
  //      （生产 60s）。它与 ② 同性质：耗时由外部系统决定，不是本服务排队的信号。
  //      2026-08-12 补入：小程序把作品页升成一级 tab 后，每次进入都会打一次 /api/video/works，
  //      上游一慢就能把 200 个在途槽位耗在等外部上，把无关的快接口一起打成 503。
  //      这类请求的超时由网关层自己的预算兜，不靠本闸限流。
  const maxInFlight = envNum('MAX_IN_FLIGHT', 200);
  if (maxInFlight > 0 && !isAiTestMode()) {
    const isLongRunning = (url: string) => url.includes('/generate') || url.includes('/stream')
      || url.startsWith('/api/video/');
    registerOverloadGate(app, maxInFlight, (url) => isLongRunning(url)
      || url.startsWith('/api/health') || url.startsWith('/api/metrics'));
  }

  // 指标采集（压测方案 S-b / 优化计划 P1-2）：与过载闸分开计数——闸门那份刻意不含长耗时 LLM 路径
  // 与探活（否则一个 200 的在途预算会被几分钟的生成请求瞬间占满），而容量观测要的是**全量**在途。
  // 指标端点自身不计入，免得观测行为污染被观测的数字。
  startEventLoopMonitor();
  app.addHook('onRequest', async (req) => {
    if (req.url.startsWith('/api/metrics')) return;
    (req as typeof req & { __metered?: boolean }).__metered = true;
    noteRequestStart();
  });
  app.addHook('onResponse', async (req, reply) => {
    const r = req as typeof req & { __metered?: boolean };
    if (!r.__metered) return;
    r.__metered = false;
    noteRequestEnd(reply.statusCode);
    // 路由级时延直方图：route 用路由模板（/api/agents/:key）而非原始 URL，控标签基数；
    // 未命中路由的 404 归入 unmatched（扫描器噪声不该各占一条序列）。
    noteHttpTiming(req.method, req.routeOptions?.url ?? 'unmatched', reply.statusCode, reply.elapsedTime / 1000);
  });
  // 客户端提前断开（小程序切后台、SSE 被掐）不会走 onResponse，须单独归还在途计数。
  app.addHook('onRequestAbort', async (req) => {
    const r = req as typeof req & { __metered?: boolean };
    if (!r.__metered) return;
    r.__metered = false;
    noteRequestAborted();
  });

  // 可测性（沙箱专属）：用 x-test-now 头把本次请求的「现在」固定为指定时刻，快进到期/锚点重置做离线验证。
  // 仅 sandboxEnabled() 为真时注册，生产环境此 hook 完全不存在 → 时间不可被外部篡改。
  if (sandboxEnabled()) {
    app.addHook('onRequest', async (req) => {
      const raw = req.headers['x-test-now'];
      const v = Array.isArray(raw) ? raw[0] : raw;
      if (typeof v === 'string' && v.trim()) {
        const t = v.trim();
        const d = new Date(/^\d+$/.test(t) ? Number(t) : t);
        if (!Number.isNaN(d.getTime())) enterNow(d);
      }
    });
  }

  // 统一账号中心（aibuzz-id）令牌 → 本地登录态。**必须排在禁写闸之前**：套餐闸要拿到本地 userId。
  // 只在「没带 x-user-id 且带了 Authorization: Bearer」时才做事；ID_ISSUER 未配时整段是 no-op，
  // 老的 x-user-id 链路完全不受影响（军师小程序照旧）。
  app.addHook('onRequest', attachIdentityUser);

  // 商业化禁写闸（2026-07-28 去免费档改版）：无有效套餐的登录用户默认只读，写方法 403 PLAN_REQUIRED。
  // 放行前缀：auth（注册/登录本身写库）、付费转化全链路（plans/skus 下单+purchase、pay 支付回调/查单——
  // 只读用户必须永远付得了钱，否则没人能从只读变付费）、wechat（平台回调无用户态）、admin（ADMIN_TOKEN 独立门）。
  // 无套餐新用户另外只放行首次入局必需的精确路由：账号身份/本命色/建档与 quickscan 首判。
  // quickscan 路由内仍由 grace:'quickscan' 控制每日仅 1 次无额度保底；已过期用户不享受该例外。
  // 未带 token / token 无效的写请求不在此拦——各路由自身的 401 兜底，本闸只回答「这个已登录用户有没有开通」。
  // 应急开关：PLAN_WRITE_GATE=false 全局停用。
  if ((process.env.PLAN_WRITE_GATE ?? 'true') !== 'false') {
    const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
    // '/api/events' 是纯埋点写入，不是业务写：新注册用户在生产默认没有套餐（TEST_DEFAULT_PLAN_NAME 未配时），
    // 被本闸拦住的恰恰是问策入口改版要观测的那批人——漏斗分母会系统性缺口，且失败得毫无声响。
    // '/api/s2s/' 是服务间接口（机器令牌，没有用户态），本闸本来也认不出用户；显式列出免得以后误伤。
    const ALLOW_PREFIX = ['/api/auth/', '/api/pay/', '/api/plans/', '/api/skus/', '/api/wechat/', '/api/admin', '/api/events', '/api/s2s/'];
    const ALLOW_NONE_ONLY = new Set([
      'PUT /api/me',
      'PUT /api/me/color',
      'POST /api/me/avatar',
      'PUT /api/profile',
      'POST /api/quickscan',
    ]);
    // 运营方案 · 企业资料与建档：填资料是开通前就要能做的事（同 PUT /api/profile），无套餐放行；已过期照常拦。
    const ALLOW_NONE_PREFIX = ['/api/business-profile'];
    // 注销是法定退出能力，不属于商业写权限；无套餐与已过期账号都必须可用。
    // 运营方案开通前的诸葛对话：给还没开通的人问诊断和方案，不卖也不要求军师套餐，次数由运营开关限（第五段契约 §11）。
    const ALLOW_WITHOUT_PLAN = new Set(['DELETE /api/me', 'POST /api/studio/open', 'POST /api/studio/approve', 'POST /api/studio/cancel', 'POST /api/ops-plan/lobby/chat']);
    // 军师对话的改名、删除、标已读是管理自己的记录；方案到期后再发消息由路由回「方案已到期」，本闸不抢答成「没有军师套餐」。
    const OPS_CONVERSATION = /^(?:(?:PATCH|DELETE) \/api\/ops-plan\/conversations\/[^/]+|POST \/api\/ops-plan\/grants\/[^/]+\/(?:chat|advisor\/messages|advisor\/read))$/;
    // 声量AI 网页上的诸葛对话、参谋团对话能带图片和资料（第五段契约 §11.4）：上传也不要求军师套餐，额度照旧（30 份 / 200MB）。
    // 只认账号中心令牌（网页），小程序老登录态不变；开关 ops-plan 关着时照旧拦。
    const OPS_UPLOADS = new Set(['POST /api/chat/image-upload', 'POST /api/knowledge/upload']);
    app.addHook('onRequest', async (req, reply) => {
      if (!WRITE_METHODS.has(req.method)) return;
      if (!req.url.startsWith('/api/')) return;
      if (ALLOW_PREFIX.some((p) => req.url.startsWith(p))) return;
      // 与限流键同一把尺子：老 token 直接取 userId；账号中心 bearer 由上面的
      // attachIdentityUser 钩子解析完并写回 x-user-id，这里读到的就是本地 userId。
      const identity = identifyRequest(req);
      const userId = identity?.userId;
      if (!userId) return;
      const path = req.url.split('?', 1)[0];
      if (ALLOW_WITHOUT_PLAN.has(`${req.method} ${path}`) || OPS_CONVERSATION.test(`${req.method} ${path}`)) return;
      // 爱速拍（快出片）免套餐闸（WP-A2 / WORKPLAN §1.1「WP-A 实现口径」）：
      // 这个产品按**钻石**计量，不卖军师套餐，账号中心首登的新账号必然无套餐，
      // 照旧走本闸就会把整条出片链路 403 PLAN_REQUIRED 拦死。
      //
      // 放行面刻意收到最小：**同时**满足三条才免——
      //   ① 请求路径在 `/api/video/**`（军师自己的写路径一条都不放）；
      //   ② 身份来自**已验签**的账号中心令牌（`identifyRequest` 的 `aud` 只可能出自验过签的 JWT）；
      //   ③ 该令牌 `aud` 含 `quickreel-api`。
      // 军师自己的令牌（老 `x-user-id`、或 `aud` 只有 `junshi-api` 的账号中心令牌）`aud` 里没有它，
      // 行为一个字节不变。免的只是**套餐**这道闸：钻石余额（INSUFFICIENT_CREDITS）、内容审核、
      // 限流、各路由自身的 401/403 全都照常。
      if (path.startsWith('/api/video/') && identity.aud.includes(QUICKREEL_AUDIENCE)) return;
      const state = await planGateState(userId);
      // 运营方案（声量AI 卖的）和军师套餐分开：只买了运营方案、没有军师套餐（或军师套餐过期）的用户，
      // 运营方案自己的写接口（回填、选题、参谋团对话……）照常可用。docs/OPS_PLAN_SEGMENT5_CONTRACT.md §2.2。
      if (state !== 'active' && path.startsWith('/api/ops-plan/') && await hasActiveOpsGrant(userId)) return;
      // 资料是用户自己的：买过运营方案的，方案或军师套餐到期后仍能修改、核对、删除和下载（企业资料契约 §10.6）。
      if (state === 'expired' && path.startsWith('/api/business-profile/') && await hasOpsGrant(userId)) return;
      if (state !== 'active' && OPS_UPLOADS.has(`${req.method} ${path}`) && identity.aud.includes(JUNSHI_AUDIENCE) && await opsPlanEnabled()) return;
      if (state === 'none') {
        if (ALLOW_NONE_ONLY.has(`${req.method} ${path}`)) return;
        if (ALLOW_NONE_PREFIX.some((p) => path === p || path.startsWith(`${p}/`))) return;
        notePlanGateBlocked('none');
        const e = new PlanRequiredError();
        return reply.code(403).send({ error: e.message, code: e.code });
      }
      if (state === 'expired') {
        notePlanGateBlocked('expired');
        // 与 assertPlanActive 同一错误码：前端据 PLAN_EXPIRED 进只读态 + 续费引导，不能被本闸抢答成「未开通」。
        const e = new PlanExpiredError();
        return reply.code(403).send({ error: e.message, code: e.code });
      }
    });
  }

  registerHttpAudit(app);

  /* ── 路由注册：按服务档位挑 ──────────────────────────────────────────────
   * `SERVICE_PROFILE=quickreel` 起出来的进程只注册爱速拍真正用到的那几组
   * （src/serviceProfile.ts 里的白名单），可以单独发布、单独重启，不牵动军师。
   * 默认 all，与本档位上线之前逐字节一致。
   */
  const allProfile = serviceProfile() === 'all';

  if (shouldRegister('auth')) await app.register(authRoutes, { prefix: '/api' });
  if (shouldRegister('meta')) await app.register(metaRoutes, { prefix: '/api' });
  if (shouldRegister('metrics')) await app.register(metricsRoutes, { prefix: '/api' }); // Prometheus 指标（需 METRICS_TOKEN，未配则 404）
  if (shouldRegister('alerts')) await app.register(alertRoutes, { prefix: '/api' }); // Alertmanager 告警回传 → 飞书转发（同一把 METRICS_TOKEN）
  if (allProfile) await app.register(agentRoutes, { prefix: '/api' });
  if (allProfile) await app.register(profileRoutes, { prefix: '/api' });
  if (allProfile) await app.register(quickscanRoutes, { prefix: '/api' }); // 3 问速诊（WO-06：获客入口 → 初诊卡）
  if (allProfile) await app.register(journeyRoutes, { prefix: '/api' }); // 用户 journey 状态机（WO-07：全 tab「下一步」卡）
  if (allProfile) await app.register(prescriptionRoutes, { prefix: '/api' }); // 处方引擎（WO-12：诊断结论 → 生态工具的结构化桥）
  if (allProfile) await app.register(businessProfileRoutes, { prefix: '/api' }); // 运营方案 · 企业资料汇总与可跳过建档
  if (allProfile) await app.register(brandKitRoutes, { prefix: '/api' }); // 品牌资产包（WO-13：档案 → 数字人/短剧预填输入）
  if (allProfile) await app.register(creativeRoutes, { prefix: '/api' }); // 海报成品图（canvas_design：产物型技能 kind='artifact'）
  if (shouldRegister('video')) await app.register(videoRoutes, { prefix: '/api' }); // 快出片 BFF：军师鉴权/钻石账/审核 → aidrama clip
  if (allProfile) await app.register(bizMetricRoutes, { prefix: '/api' }); // 结构化经营周报（WO-10：报什么就能对比什么）
  if (allProfile) await app.register(sayingRoutes, { prefix: '/api' });
  if (allProfile) await app.register(sessionRoutes, { prefix: '/api' });
  if (allProfile) await app.register(generationRoutes, { prefix: '/api' });
  if (allProfile) await app.register(studioRoutes, { prefix: '/api' });
  if (allProfile) await app.register(studioWebRoutes, { prefix: '/api' }); // 声量AI 网页直连（账号中心 Bearer）
  if (allProfile) await app.register(s2sRoutes, { prefix: '/api' }); // 服务间：声量AI 代售套餐开通/对账（机器令牌）
  if (allProfile) await app.register(opsPlanRoutes, { prefix: '/api' }); // 运营方案第二段：诊断、开通通知、今天/计划页（FeatureFlag ops-plan，缺省关）
  if (allProfile) await app.register(libraryRoutes, { prefix: '/api' });
  if (allProfile) await app.register(casefileRoutes, { prefix: '/api' }); // 战略案卷（执行闭环：军令/回填）
  if (allProfile) await app.register(battleRoutes, { prefix: '/api' }); // V7-04：三势刷新 + 认可判断一键生成军令与报告
  if (allProfile) await app.register(decisionRoutes, { prefix: '/api' }); // 决策日志（M2：记账/验证/准确率）
  if (allProfile) await app.register(prophecyRoutes, { prefix: '/api' }); // 预言账本（M2：天机验证/命中率）
  if (allProfile) await app.register(cardRoutes, { prefix: '/api' }); // B 级卡片（M4：每日战报/天时日历/天命速写）
  if (allProfile) await app.register(projectRoutes, { prefix: '/api' });
  if (allProfile) await app.register(reportRoutes, { prefix: '/api' });
  if (allProfile) await app.register(reportShareRoutes, { prefix: '/api' }); // 公开报告页(无鉴权,凭 id 分享)
  if (allProfile) await app.register(knowledgeRoutes, { prefix: '/api' });
  if (allProfile) await app.register(knowledgePipelineRoutes, { prefix: '/api' }); // V7-06：智库三段式资料整理管道
  if (allProfile) await app.register(dataSourceRoutes, { prefix: '/api' }); // V7-07：数据源状态持久化 + 授权流程
  if (allProfile) await app.register(moduleRoutes, { prefix: '/api' }); // V7-08：能力/模块中心（目录×用户态 + tier 分流启用）
  if (allProfile) await app.register(searchRoutes, { prefix: '/api' }); // V7-14：跨域搜索
  if (allProfile) await app.register(reminderRoutes, { prefix: '/api' }); // V7-11：提醒日历（纯读派生）
  if (allProfile) await app.register(communityRoutes, { prefix: '/api' }); // V7-13：邀请码 / 社群服务 / 档案工作台
  if (allProfile) await app.register(wenceRoutes, { prefix: '/api' }); // 问策入口 WP1：提示词池下发 + 客户端埋点（两条均游客可用）
  if (allProfile) await app.register(memoryRoutes, { prefix: '/api' });
  if (allProfile) await app.register(factRoutes, { prefix: '/api' }); // 可审计客户事实确认；按钮不产生聊天消息
  if (allProfile) await app.register(graphRoutes, { prefix: '/api' });
  if (allProfile) await app.register(planRoutes, { prefix: '/api' });
  if (allProfile) await app.register(skuRoutes, { prefix: '/api' }); // V7-12：单次付费商品（SKU 下单，回调复用 pay 幂等底座）
  if (allProfile) await app.register(payRoutes, { prefix: '/api' }); // 支付回调（封装插件含原文 JSON 解析器，验签用）
  if (shouldRegister('wechat')) await app.register(wechatRoutes, { prefix: '/api' }); // 微信消息推送 URL 验签 / 可信接收
  if (allProfile) await app.register(adminAccountRoutes, { prefix: '/api' }); // 后台账户登录（公开 + 自证），不挂全局 requireAdmin
  if (allProfile) await app.register(adminRoutes, { prefix: '/api' });
  // 运营后台「邀请增长」三视图的只读聚合。单独封装（自挂同一把 requireAdmin）而不是塞进
  // adminRoutes：admin.ts 已 2900+ 行，三个投影各自要做一次成形，详见该文件头注释。
  if (allProfile) await app.register(adminReferralRoutes, { prefix: '/api' });
  // 运营后台「增长 · 代理分销」：代理名册 / 分销规则 / 佣金流水 / 结算单（同样自挂 requireAdmin）。
  if (allProfile) await app.register(adminDistributionRoutes, { prefix: '/api' });
  // 「增长」组的邀请关系账本 / 归因日志 / CSV / 运营补绑 / 邀请链（同样自挂 requireAdmin）。
  if (allProfile) await app.register(adminInvitesRoutes, { prefix: '/api' });

  // 创作任务 worker（海报成品图）：DB 队列 + FOR UPDATE SKIP LOCKED 抢占，2s 轮询。
  // test 环境内部直接 return（测试用 tickCreativeWorker 手动驱动）。功能开关在每轮 tick 里判
  // （后台 FeatureFlag 'creative-poster'，走 60s 缓存），所以运营放量/熔断都不需要重启进程。
  if (shouldRunJunshiWorkers()) {
    const { startCreativeWorker } = await import('./services/creative/worker.js');
    startCreativeWorker();
  }
  // 对话/成果生成 worker：HTTP/SSE 只负责建单与订阅，客户端离开不再中止真实生成。
  // test 环境不自动轮询，集成测试用 tickGenerationWorker 精确驱动。
  if (shouldRunJunshiWorkers()) {
    const { startGenerationWorker } = await import('./services/generationWorker.js');
    startGenerationWorker();
  }

  // 关闭时停 worker + 释放无头 Chromium（若曾懒启动过；test/未生成过则 no-op）。
  app.addHook('onClose', async () => {
    const { stopCreativeWorker } = await import('./services/creative/worker.js');
    stopCreativeWorker();
    const { stopGenerationWorker } = await import('./services/generationWorker.js');
    stopGenerationWorker();
    const { closePdfBrowser } = await import('./services/reportPdf.js');
    await closePdfBrowser();
  });

  await app.ready();
  return app;
}
