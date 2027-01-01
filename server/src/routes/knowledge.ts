// 知识库路由：列表 / 文档上传 / 摄取（手动笔记）/ 详情(切片) / 重嵌 / 原件预览 / 混合检索 / 经营体检 / 删除。
import type { FastifyInstance } from 'fastify';
import { prisma } from '../db.js';
import { resolveUser } from '../services/context.js';
import {
  ingestKnowledge,
  listKnowledge,
  listKnowledgeDocs,
  getKnowledgeDetail,
  ingestUploadedFile,
  reembedItem,
  knowledgePreviewUrl,
  deleteKnowledge,
} from '../services/knowledge.js';
import { hybridSearch } from '../services/retrieval.js';
import { checkQuota, getQuota, ingestStagedFile, newBatchId } from '../services/knowledgePipeline.js';
import { ingestChatImage, imageExtFromMime, chatImageStorageReady, MAX_IMAGE_BYTES } from '../services/chatImage.js';
import { ImageNormalizeError, normalizeUploadedImage, renameForExt } from '../services/imageNormalize.js';
import { bestUploadName } from '../services/uploadName.js';
import { looksFinancial } from '../services/finParse.js';
import { runFinCheckup } from '../services/finCheckup.js';
import { isModuleEnabled } from '../services/modules.js';
import { isFeatureEnabled } from '../services/featureFlag.js';
import { BizProfileError } from '../services/businessProfile.js';
import { isLibraryOrigin, uploadToLibrary } from '../services/bizLibrary.js';
import { reserveQuota, assertPlanActive, type QuotaReservation } from '../services/tokenQuota.js';
import { structuredBillTokens } from '../llm/gateway.js';
import { cacheGet, cacheSet } from '../services/cache.js';
import { dateKey } from '../services/clock.js';
import type { AnalyzeResult, CreateKnowledgeRequest } from '../../../shared/contracts';

// WO-09 经营体检门禁/计费（吸取 P0-1 教训，对齐 quickscan/brandKit 口径）。
const FIN_DAILY_LIMIT = 3;   // 每用户每日体检次数（真实模型调用 + 成版，防资损）
const FIN_RATIO = 0.3;       // token 轴计费 ratio 低配（对齐 quickscan）
const FIN_EST_TOKENS = 1500; // 体检调用估算 token（structured() 暂不回传真实用量，走保守估算）
const DAY_MS = 24 * 60 * 60 * 1000;
function finDayKey(): string {
  return dateKey(); // 上海时区日历日（P1-4）
}


export async function knowledgeRoutes(app: FastifyInstance) {
  // 列表（KnowledgeItemT，租户级，可按项目/类型过滤）——供 @引用候选等既有用途。
  app.get<{ Querystring: { projectId?: string; kind?: string } }>('/knowledge', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    return listKnowledge(user.tenantId, { projectId: req.query.projectId, kind: req.query.kind });
  });

  // 文档视图（用户级：状态 + 文件元信息 + 切片数）——「我的资料库」用。
  app.get<{ Querystring: { projectId?: string } }>('/knowledge/docs', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    return listKnowledgeDocs(user.tenantId, user.id, { projectId: req.query.projectId });
  });

  // 混合检索（向量 + 关键词），用于检索预览 / @引用候选
  app.get<{ Querystring: { q?: string; projectId?: string } }>('/knowledge/search', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    const q = (req.query.q || '').trim();
    if (!q) return [];
    return hybridSearch({ tenantId: user.tenantId, userId: user.id, query: q, topK: 8 });
  });

  // 上传文档（multipart 单文件）→ 存原件 + 建 parsing item，立即返回 { id, status }，解析异步。
  // V7-06：staged=true 时走「待整理」通道——建 stage='staging' 条目 + docParse 存文本，**不切片不嵌入**
  //（对检索天然不可见），并挂 batchId（可由 query 传入以聚合「同批上传」；否则逐请求生成）；受本月免费额度门禁。
  // 非 staged（默认，如对话内上传）维持原行为：直入库 + 异步解析嵌入，既有动线不破坏。
  // 资料专区（2026-12-31）：带 origin（page | chat | mini | asset）的走「读文字 → 整理 → 核对」，核对前只有带着它的那段对话能引用；
  // 不带 origin 的老页面、老小程序照旧。
  app.post<{ Querystring: { projectId?: string; staged?: string; batchId?: string; origin?: string } }>('/knowledge/upload', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    let data;
    try {
      data = await req.file();
    } catch {
      return reply.code(413).send({ error: '文件过大（上限 20MB）' });
    }
    if (!data) return reply.code(400).send({ error: '未收到文件' });
    let buf: Buffer;
    try {
      buf = await data.toBuffer();
    } catch {
      return reply.code(413).send({ error: '文件过大（上限 20MB）' });
    }
    if (data.file.truncated || buf.length > 20 * 1024 * 1024) return reply.code(413).send({ error: '文件过大（上限 20MB）' });
    if (!buf.length) return reply.code(400).send({ error: '空文件' });

    // 新上传优先保存客户端传来的源文件名。微信临时路径不是源文件名，不能落库；
    // 老客户端没有 originalName 时，只有 multipart 文件名可用，若它也是临时名则交给展示层兜底。
    const rawOriginal = (data.fields as Record<string, { value?: string } | undefined> | undefined)?.originalName?.value;
    const fileName = bestUploadName(rawOriginal, data.filename) || '待识别资料';

    if (isLibraryOrigin(req.query.origin) && await isFeatureEnabled('ops-plan')) {
      try {
        const { file } = await uploadToLibrary(user, { buf, fileName, mime: data.mimetype, origin: req.query.origin, projectId: req.query.projectId ?? null });
        return { id: file.id, status: file.state === 'failed' ? 'failed' : 'parsing' };
      } catch (e) {
        if (e instanceof BizProfileError) return reply.code(e.statusCode).send({ error: e.message, code: e.code });
        throw e;
      }
    }

    const staged = req.query.staged === 'true' || req.query.staged === '1';
    if (staged) {
      try {
        return await ingestStagedFile({
          tenantId: user.tenantId,
          userId: user.id,
          projectId: req.query.projectId ?? null,
          fileName,
          mime: data.mimetype,
          buf,
          batchId: (req.query.batchId || '').trim() || newBatchId(),
        });
      } catch (e) {
        const err = e as Error & { statusCode?: number; code?: string };
        return reply.code(err.statusCode ?? 402).send({ error: err.message, code: err.code });
      }
    }

    // 非 staged（对话内上传）此前从不查额度，等于绕开了 30 份 / 200MB 的免费口径——
    // 从对话上传能无限往库里堆，智库上传却被拦。此处补上同一道门禁，两条动线一个口径。
    try {
      await checkQuota({ tenantId: user.tenantId, userId: user.id, addBytes: buf.length });
    } catch (e) {
      const err = e as Error & { statusCode?: number; code?: string };
      return reply.code(err.statusCode ?? 402).send({ error: err.message, code: err.code });
    }

    return ingestUploadedFile({
      tenantId: user.tenantId,
      userId: user.id,
      projectId: req.query.projectId ?? null,
      fileName,
      mime: data.mimetype,
      buf,
    });
  });

  // 聊天上传图片（multipart 单文件）→ 存原件（OSS 私有）+ 建 sourceType='image' 条目，立即返回 { id }。
  // 图片不解析/不切片/不嵌入、不进资料库列表与检索；发问时按 image ref 读回转 base64 交给多模态军师阅图。
  // 门禁：仅字节配额（图片不占「文档份数」，故不查份数上限）；生产 OSS 未配 → 503；测试落内存暂存照常返回。
  app.post<{ Querystring: { projectId?: string } }>('/chat/image-upload', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    if (!chatImageStorageReady() && process.env.NODE_ENV !== 'test') {
      return reply.code(503).send({ error: '图片存储未配置', code: 'OSS_NOT_CONFIGURED' });
    }
    let data;
    try {
      data = await req.file();
    } catch {
      return reply.code(413).send({ error: '图片超过 40MB，无法处理', code: 'IMAGE_TOO_LARGE' });
    }
    if (!data) return reply.code(400).send({ error: '未收到图片' });
    let raw: Buffer;
    try {
      raw = await data.toBuffer();
    } catch {
      return reply.code(413).send({ error: '图片超过 40MB，无法处理', code: 'IMAGE_TOO_LARGE' });
    }
    if (data.file.truncated) return reply.code(413).send({ error: '图片超过 40MB，无法处理', code: 'IMAGE_TOO_LARGE' });
    // 格式与大小由系统处理（services/imageNormalize.ts）：HEIC 等转 JPEG/PNG，超 10MB 自动压缩；
    // JPG/PNG/GIF/WebP 且不超限的原样保存。只有解不开、超过读取上限才报错。
    let image;
    try {
      image = await normalizeUploadedImage(raw, { accept: ['jpg', 'png', 'gif', 'webp'], maxBytes: MAX_IMAGE_BYTES });
    } catch (error) {
      if (error instanceof ImageNormalizeError) return reply.code(error.statusCode).send({ error: error.message, code: error.code });
      throw error;
    }
    const buf = image.buf;

    // 字节配额门禁（图片计入本月字节额度，但不计入文档份数——故不查 30 份上限）。
    const q = await getQuota({ tenantId: user.tenantId, userId: user.id });
    if (q.usedBytes + buf.length > q.freeBytes) {
      return reply.code(402).send({ error: '本月免费存储空间已用完（200MB）', code: 'KNOWLEDGE_QUOTA' });
    }

    const rawOriginal = (data.fields as Record<string, { value?: string } | undefined> | undefined)?.originalName?.value;
    try {
      return await ingestChatImage({
        tenantId: user.tenantId,
        userId: user.id,
        projectId: req.query.projectId ?? null,
        mime: image.mime,
        buf,
        fileName: image.converted ? renameForExt(rawOriginal || data.filename, image.ext) : (rawOriginal || data.filename || null),
      });
    } catch (error) {
      const detail = error as Error & { statusCode?: number; code?: string };
      return reply.code(detail.statusCode ?? 500).send({
        error: detail.statusCode && detail.statusCode < 500 ? detail.message : '图片处理失败，请稍后重试',
        code: detail.code ?? 'IMAGE_PROCESS_FAILED',
      });
    }
  });

  // 摄取一条知识（手动笔记 / 文本）
  app.post<{ Body: CreateKnowledgeRequest }>('/knowledge', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    const text = (req.body?.text || '').trim();
    if (!text) return reply.code(400).send({ error: '知识文本为空' });
    const item = await ingestKnowledge({
      tenantId: user.tenantId, userId: user.id, projectId: req.body.projectId ?? null,
      kind: req.body.kind ?? 'document', title: req.body.title ?? null, text,
      sourceType: (req.body.sourceType as 'manual') ?? 'manual', sourceId: req.body.sourceId ?? null,
      tags: req.body.tags ?? [],
    });
    return item;
  });

  // 详情（含切片正文 + 每片向量维度）
  app.get<{ Params: { id: string } }>('/knowledge/:id', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    const detail = await getKnowledgeDetail(user.tenantId, req.params.id);
    if (!detail) return reply.code(404).send({ error: '知识项不存在' });
    return detail;
  });

  // 重嵌（从已存正文重新切片+向量化）
  app.post<{ Params: { id: string } }>('/knowledge/:id/reembed', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    const detail = await getKnowledgeDetail(user.tenantId, req.params.id);
    if (!detail) return reply.code(404).send({ error: '知识项不存在' });
    return reembedItem(user.tenantId, req.params.id);
  });

  // 原件预览（有时限签名 URL）
  app.get<{ Params: { id: string } }>('/knowledge/:id/preview', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    const url = await knowledgePreviewUrl(user.tenantId, req.params.id);
    if (!url) return reply.code(404).send({ error: '无原件可预览' });
    return { url };
  });

  // 经营体检（WO-09）：财务/表格类知识条目 → 结构化派生指标 → 5 段体检报告成版。
  // 门禁：finance 模块（fin-checkup SKU）已购（未购 402 SKU_REQUIRED）；套餐未过期（assertPlanActive）。
  // 计费：reserveQuota(0.3) 预留 → 结构化调用按 P1-3 口径保守结算 → 失败 refund；每日 3 次限流。
  app.post<{ Params: { id: string } }>('/knowledge/:id/analyze', async (req, reply): Promise<AnalyzeResult | void> => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);

    const item = await prisma.knowledgeItem.findFirst({
      where: { id: req.params.id, tenantId: user.tenantId },
      select: { id: true, text: true, title: true, fileName: true, status: true, projectId: true },
    });
    if (!item) return reply.code(404).send({ error: '知识项不存在', code: 'NOT_FOUND' });
    if (item.status !== 'ready' || !looksFinancial(item.text)) {
      return reply.code(422).send({ error: '该资料不是可体检的财务/经营表', code: 'NOT_ANALYZABLE' });
    }

    // 门禁：fin-checkup 是「购买后解锁、可反复用」的 module 类 SKU（非一次性核销）——查 finance 模块是否已购。
    if (!(await isModuleEnabled(user.tenantId, user.id, 'finance'))) {
      return reply.code(402).send({ error: '经营体检需先购买', code: 'SKU_REQUIRED', skuKey: 'fin-checkup' });
    }

    // 限流 3/日（先于额度：超限的请求不应消耗额度/触发真实调用）。
    const rlKey = `fincheckup:rl:${user.id}:${finDayKey()}`;
    const used = (await cacheGet<number>(rlKey)) ?? 0;
    if (used >= FIN_DAILY_LIMIT) {
      return reply.code(429).send({ error: '今天的经营体检次数已用完，明天再来', code: 'RATE_LIMITED' });
    }

    await assertPlanActive(user.id); // 套餐过期 → PLAN_EXPIRED(403)
    let reservation: QuotaReservation | undefined;
    try {
      reservation = await reserveQuota(user.id, FIN_RATIO);
      const profile = await prisma.profile.findFirst({ where: { tenantId: user.tenantId }, orderBy: { updatedAt: 'desc' }, select: { industry: true } });
      const { reportId, version, ok, attempts } = await runFinCheckup({
        tenantId: user.tenantId,
        userId: user.id,
        itemId: item.id,
        projectId: item.projectId,
        title: `经营体检 · ${(item.title || item.fileName || '上传资料').slice(0, 40)}`,
        text: item.text,
        fileName: item.fileName,
        industry: profile?.industry ?? null,
      });
      // P1-3：校验失败但已真实调用（attempts>0）时按轮次保守结算，不因 mock 兜底而全额退。
      await reservation.settle(structuredBillTokens({ ok, attempts, estTokens: FIN_EST_TOKENS }), FIN_RATIO);
      await cacheSet(rlKey, used + 1, DAY_MS); // 仅成功后计一次限流
      return { reportId, version };
    } catch (err) {
      if (reservation) await reservation.refund().catch(() => {});
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>('/knowledge/:id', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    await deleteKnowledge(user.tenantId, req.params.id);
    return { ok: true };
  });
}
