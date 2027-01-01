// 运营方案 · 企业资料与可跳过的建档（第一段）。契约：docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md §7。
// 两种登录（x-user-id / 账号中心令牌）都认；只读写本人 tenant+user 的数据。建档类写接口在 app.ts 的套餐闸里免套餐。
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Prisma } from '@prisma/client';
import type {
  BizFindingConfirmRequest,
  BizLibraryConfirmRequest,
  BizLibraryTextRequest,
  BizMemoEditRequest,
  BizOnboardingConfirmKnownRequest,
  BizOnboardingParseTextRequest,
  BizOnboardingUpdateRequest,
  BizProfileItemRefRequest,
  BizProfileItemWriteRequest,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { opsPlanEnabled } from '../services/opsPlanGrant.js';
import { resolveUser } from '../services/context.js';
import { recordAudit } from '../services/audit.js';
import { bizItemDef } from '../data/businessProfile.js';
import { bestUploadName } from '../services/uploadName.js';
import {
  BizProfileError,
  buildBusinessProfileView,
  confirmItem,
  confirmMemo,
  deleteItem,
  deleteMemo,
  editMemo,
  normalizeWriteValue,
  putChatValue,
  putUserValue,
} from '../services/businessProfile.js';
import {
  confirmFinding,
  confirmLibraryFile,
  deleteLibraryFile,
  dropFinding,
  editExtra,
  holdLibraryFile,
  isLibraryOrigin,
  keepTextOnly,
  libraryFileView,
  organizeLibraryFile,
  pasteToLibrary,
  replaceLibraryFile,
  uploadToLibrary,
} from '../services/bizLibrary.js';
import { searchLibrary } from '../services/bizLibraryView.js';
import {
  buildOnboardingView,
  confirmKnown,
  dismissMarketTip,
  parseFile,
  parseText,
  readOnboardingState,
  skipOnboarding,
  updateOnboarding,
} from '../services/bizOnboarding.js';

type User = Awaited<ReturnType<typeof resolveUser>>;

function sendError(reply: FastifyReply, e: unknown) {
  if (e instanceof BizProfileError) return reply.code(e.statusCode).send({ error: e.message, code: e.code });
  throw e;
}

async function profileView(user: User) {
  const state = await readOnboardingState(user.id);
  return buildBusinessProfileView(user, state.answerFactIds);
}

function defOrThrow(key: string) {
  const def = bizItemDef(key);
  if (!def) throw new BizProfileError('不认识的资料项', 400, 'BIZ_PROFILE_UNKNOWN_KEY');
  return def;
}

function audit(user: User, action: string, payload: Prisma.InputJsonObject = {}) {
  return recordAudit({ tenantId: user.tenantId, userId: user.id, action, payload });
}

export async function businessProfileRoutes(app: FastifyInstance) {
  // 运营方案开关（2026-12-12 统筹拍板，改掉第一段契约 §22「不加开关」）：这组接口唯一的调用方是声量AI 的运营方案页面，
  // 关着时和运营方案的用户接口同样回 404 OPS_PLAN_DISABLED。挂在 onRequest：先于鉴权、套餐闸和读 body（parse-file 不收上传）。
  // 只管本插件里的路由（没有 fastify-plugin 包装，钩子不外溢）。守卫 test/featureFlagDefaults.test.ts。
  app.addHook('onRequest', async (_req, reply) => {
    if (!(await opsPlanEnabled())) return reply.code(404).send({ error: '运营方案还没开放', code: 'OPS_PLAN_DISABLED' });
  });

  app.get('/business-profile', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    return profileView(user);
  });

  app.put<{ Params: { key: string }; Body: BizProfileItemWriteRequest }>('/business-profile/items/:key', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      const def = defOrThrow(req.params.key);
      const text = normalizeWriteValue(def, req.body?.value);
      if (req.body?.origin === 'chat') {
        const sessionId = typeof req.body.sessionId === 'string' ? req.body.sessionId : '';
        const own = sessionId ? await prisma.session.findFirst({ where: { id: sessionId, tenantId: user.tenantId, userId: user.id }, select: { id: true } }) : null;
        if (!own) throw new BizProfileError('需要带上本人的会话', 400, 'BIZ_PROFILE_SESSION_INVALID');
        await putChatValue(user, def, text, own.id);
        await audit(user, 'user.bizprofile.note', { key: def.key, sessionId: own.id });
      } else {
        await putUserValue(user, def, text);
        await audit(user, 'user.bizprofile.put', { key: def.key });
      }
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  app.post<{ Params: { key: string }; Body: BizProfileItemRefRequest }>('/business-profile/items/:key/confirm', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      const def = defOrThrow(req.params.key);
      await confirmItem(user, def, String(req.body?.ref ?? ''));
      await audit(user, 'user.bizprofile.confirm', { key: def.key });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  app.delete<{ Params: { key: string }; Querystring: { ref?: string } }>('/business-profile/items/:key', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      const def = defOrThrow(req.params.key);
      await deleteItem(user, def, String(req.query.ref ?? ''));
      await audit(user, 'user.bizprofile.delete', { key: def.key });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  app.post<{ Params: { id: string } }>('/business-profile/memo/:id/confirm', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      await confirmMemo(user, req.params.id);
      await audit(user, 'user.bizprofile.memo.confirm', { memoId: req.params.id });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  app.put<{ Params: { id: string }; Body: BizMemoEditRequest }>('/business-profile/memo/:id', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      await editMemo(user, req.params.id, String(req.body?.text ?? ''));
      await audit(user, 'user.bizprofile.memo.edit', { memoId: req.params.id });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  app.delete<{ Params: { id: string } }>('/business-profile/memo/:id', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      await deleteMemo(user, req.params.id);
      await audit(user, 'user.bizprofile.memo.delete', { memoId: req.params.id });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  // —— 资料专区：文件和从文件整理出来的内容（契约 §10） ——

  app.get<{ Querystring: { q?: string; category?: string; state?: string; after?: string } }>('/business-profile/library/files', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    return searchLibrary(user, req.query);
  });

  app.post<{ Querystring: { origin?: string } }>('/business-profile/library/files', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    let data;
    try { data = await req.file(); } catch { return reply.code(413).send({ error: '单个文件不能超过 20 MB', code: 'FILE_TOO_LARGE' }); }
    if (!data) return reply.code(400).send({ error: '没有收到文件', code: 'EMPTY_FILE' });
    let buf: Buffer;
    try { buf = await data.toBuffer(); } catch { return reply.code(413).send({ error: '单个文件不能超过 20 MB', code: 'FILE_TOO_LARGE' }); }
    const rawOriginal = (data.fields as Record<string, { value?: string } | undefined> | undefined)?.originalName?.value;
    try {
      const out = await uploadToLibrary(user, { buf, fileName: bestUploadName(rawOriginal, data.filename) || '待识别资料', mime: data.mimetype, origin: isLibraryOrigin(req.query.origin) ? req.query.origin : 'page' });
      await audit(user, 'user.bizlibrary.upload', { fileId: out.file.id, origin: out.file.origin ?? '' });
      return out;
    } catch (e) { return sendError(reply, e); }
  });

  app.post<{ Body: BizLibraryTextRequest }>('/business-profile/library/text', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      const out = await pasteToLibrary(user, req.body);
      await audit(user, 'user.bizlibrary.upload', { fileId: out.file.id, origin: out.file.origin ?? '' });
      return out;
    } catch (e) { return sendError(reply, e); }
  });

  app.get<{ Params: { id: string } }>('/business-profile/library/files/:id', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try { return await libraryFileView(user, req.params.id); } catch (e) { return sendError(reply, e); }
  });

  const fileAction = (path: string, action: string, run: (user: User, id: string, body: unknown) => Promise<unknown>) => {
    app.post<{ Params: { id: string }; Body: unknown }>(`/business-profile/library/files/:id/${path}`, async (req, reply) => {
      const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
      try {
        const out = await run(user, req.params.id, req.body ?? {});
        await audit(user, `user.bizlibrary.${action}`, { fileId: req.params.id });
        return out;
      } catch (e) { return sendError(reply, e); }
    });
  };
  fileAction('confirm', 'confirm', (user, id, body) => confirmLibraryFile(user, id, body as BizLibraryConfirmRequest));
  fileAction('hold', 'hold', holdLibraryFile);
  fileAction('organize', 'organize', organizeLibraryFile);
  fileAction('text-only', 'textOnly', keepTextOnly);
  fileAction('replace', 'replace', (user, id, body) => replaceLibraryFile(user, id, String((body as { old?: unknown }).old ?? '')));

  app.delete<{ Params: { id: string }; Querystring: { facts?: string } }>('/business-profile/library/files/:id', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      const facts = req.query.facts === 'remove' ? 'remove' : 'keep';
      const out = await deleteLibraryFile(user, req.params.id, facts);
      await audit(user, 'user.bizlibrary.delete', { fileId: req.params.id, facts, removed: out.removed });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  app.post<{ Params: { id: string }; Body: BizFindingConfirmRequest }>('/business-profile/findings/:id/confirm', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      await confirmFinding(user, req.params.id, req.body?.value);
      await audit(user, 'user.bizlibrary.finding.confirm', { findingId: req.params.id });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  // 目录外的资料改内容；目录里的项改 /items/:key。
  app.put<{ Params: { id: string }; Body: BizFindingConfirmRequest }>('/business-profile/findings/:id', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      await editExtra(user, req.params.id, req.body?.value);
      await audit(user, 'user.bizlibrary.finding.edit', { findingId: req.params.id });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  app.delete<{ Params: { id: string } }>('/business-profile/findings/:id', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      await dropFinding(user, req.params.id);
      await audit(user, 'user.bizlibrary.finding.delete', { findingId: req.params.id });
      return profileView(user);
    } catch (e) { return sendError(reply, e); }
  });

  // —— 建档 ——

  app.get('/business-profile/onboarding', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    return buildOnboardingView(user);
  });

  app.put<{ Body: BizOnboardingUpdateRequest }>('/business-profile/onboarding', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      const view = await updateOnboarding(user, req.body ?? {});
      await audit(user, 'user.bizonboarding.update', { status: view.status, done: !!req.body?.done });
      return view;
    } catch (e) { return sendError(reply, e); }
  });

  app.post('/business-profile/onboarding/skip', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    const view = await skipOnboarding(user);
    await audit(user, 'user.bizonboarding.skip');
    return view;
  });

  app.post<{ Body: BizOnboardingConfirmKnownRequest }>('/business-profile/onboarding/confirm-known', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      const view = await confirmKnown(user, req.body ?? {});
      await audit(user, 'user.bizonboarding.confirmKnown', { edited: Object.keys(req.body?.edits ?? {}) });
      return view;
    } catch (e) { return sendError(reply, e); }
  });

  app.post('/business-profile/onboarding/market-tip/dismiss', async (req) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    return dismissMarketTip(user);
  });

  app.post<{ Body: BizOnboardingParseTextRequest }>('/business-profile/onboarding/parse-text', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    try {
      const out = await parseText(user, req.body?.text);
      await audit(user, 'user.bizonboarding.parse', { by: 'text', missing: out.missing });
      return out;
    } catch (e) { return sendError(reply, e); }
  });

  app.post('/business-profile/onboarding/parse-file', async (req, reply) => {
    const user = await resolveUser(req.headers['x-user-id'] as string | undefined);
    let data;
    try { data = await req.file(); } catch { return reply.code(413).send({ error: '文件过大（上限 20MB）', code: 'FILE_TOO_LARGE' }); }
    if (!data) return reply.code(400).send({ error: '未收到文件', code: 'UNSUPPORTED_FILE_TYPE' });
    let buf: Buffer;
    try { buf = await data.toBuffer(); } catch { return reply.code(413).send({ error: '文件过大（上限 20MB）', code: 'FILE_TOO_LARGE' }); }
    const rawOriginal = (data.fields as Record<string, { value?: string } | undefined> | undefined)?.originalName?.value;
    const fileName = bestUploadName(rawOriginal, data.filename) || '企业介绍';
    try {
      const out = await parseFile(user, { buf, fileName, mime: data.mimetype });
      await audit(user, 'user.bizonboarding.parse', { by: 'file', missing: out.missing });
      return out;
    } catch (e) { return sendError(reply, e); }
  });
}
