// 资料专区：上传 → 读出文字（文档 / 图片 / 录音）→ 整理成一条条资料 → 用户核对 → 才对其他对话和制作生效。
// 确认前：正文只有带着这份文件的那段对话能引用（retrieval.resolveReferences），没有切片，检索不到；整理出的条目只在 biz_finding。
// 契约 docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md §10。
import { randomUUID } from 'node:crypto';
import type { BizFinding as FindingRow, KnowledgeItem, Prisma } from '@prisma/client';
import { z } from 'zod';
import type {
  BizFinding, BizLibraryConfirmRequest, BizLibraryErrorCode, BizLibraryFileOrigin, BizLibraryFileView, BizLibraryTextRequest,
  BizLibraryUploadResult, BizProfileGroupKey, BizProfileItemKey,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { BIZ_CATEGORIES, isBizCategory } from '../data/bizCategories.js';
import { BIZ_GROUPS, BIZ_ITEMS, BIZ_VALUE_MAX, bizGroup, bizGroupOf, bizGroupTitle, bizItemDef } from '../data/businessProfile.js';
import { observeImageBatch, structuredMetered } from '../llm/gateway.js';
import { BizProfileError, currentValues, dropDocumentFacts, normalizeBizText, normalizeWriteValue, putDocumentValueTx } from './businessProfile.js';
import { DOC_EXTS, IMAGE_EXTS, LIBRARY_FILE_MAX, libraryFile } from './bizLibraryView.js';
import { getPrivateImage, putPrivateImage } from './chatImage.js';
import { now } from './clock.js';
import { detectDocType, parseDocument } from './docParse.js';
import { ImageNormalizeError, normalizeUploadedImage } from './imageNormalize.js';
import { chunkAndEmbed } from './knowledge.js';
import { FREE_BYTES, FREE_DOCS, getQuota } from './knowledgePipeline.js';
import { loadOpsPrompt } from './opsTopics.js';
import { ossConfigured, ossDelete } from './ossUpload.js';
import { maskSensitive } from './sensitive.js';
import { audioExt, transcribeAudio, transcribeReady } from './transcribe.js';
import { bestUploadName, displayUploadName } from './uploadName.js';

type Actor = { id: string; tenantId: string };

const TEXT_SHOWN = 60_000;
const PASTE_MAX = 20_000;
const WINDOW = 12_000;
const WINDOWS = 4;
const ITEMS_MAX = 20;
/** 自动续做最多 3 次；用户点「重试」最多到 8 次。 */
const AUTO_ATTEMPTS = 3;
const MANUAL_ATTEMPTS = 8;
/** 超过这么久没做完，当作进程断了，定时任务接着做（录音转写最长 4 分钟）。 */
const STUCK_MS = 10 * 60_000;

const ORIGINS: BizLibraryFileOrigin[] = ['page', 'chat', 'mini', 'paste', 'asset'];
export const isLibraryOrigin = (v: unknown): v is BizLibraryFileOrigin => ORIGINS.includes(v as BizLibraryFileOrigin);

class ReadError extends Error { constructor(readonly code: BizLibraryErrorCode, message: string) { super(message); } }

// —— 模型 ——

const ExtractSchema = z.object({
  category: z.string().nullish(),
  items: z.array(z.object({ key: z.string().nullish(), group: z.string().nullish(), label: z.string().nullish(), value: z.string(), quote: z.string() })),
});
type Extracted = z.infer<typeof ExtractSchema>;
type Extractor = (args: { system: string; user: string; who: Actor }) => Promise<{ data: Extracted | null; live: boolean }>;
type ImageReader = (img: { mediaType: string; base64: string }, who: Actor) => Promise<{ text: string; live: boolean }>;

const defaultExtractor: Extractor = ({ system, user, who }) => structuredMetered(ExtractSchema, {
  // 用户在等着核对，不落到后台小模型。
  system, user, maxChars: WINDOW + 1_000, maxTokens: 4_000, timeoutMs: 120_000, temperature: 0, allowAux: false,
  usageMeta: { tenantId: who.tenantId, userId: who.id, agentKey: 'library:extract' },
});
const defaultImageReader: ImageReader = async (img, who) => {
  const out = await observeImageBatch({
    images: [{ index: 1, ...img }], userQuestion: '把这张图里的文字和内容记下来', system: loadOpsPrompt('library-image-read.md'), maxTokens: 3_000,
    usageMeta: { tenantId: who.tenantId, userId: who.id, agentKey: 'library:image' },
  });
  return { text: out.result, live: out.providerInvoked };
};
let extractor = defaultExtractor;
let imageReader = defaultImageReader;
/** 测试 seam：换掉整理和看图的模型。传 null 恢复。 */
export function __setLibraryModelsForTest(m: { extract?: Extractor | null; image?: ImageReader | null } | null): void {
  extractor = m?.extract ?? defaultExtractor;
  imageReader = m?.image ?? defaultImageReader;
}

// —— 上传 ——

const extOf = (name: string) => (name.split('.').pop() ?? '').toLowerCase();
const isImage = (name: string, mime?: string | null) => IMAGE_EXTS.includes(extOf(name)) || !!mime?.startsWith('image/');

function checkType(fileName: string, mime?: string): void {
  const ext = extOf(fileName);
  if (ext === 'xls') throw new BizProfileError('不支持 XLS 格式，请在 Excel 中另存为 XLSX 后上传', 400, 'UNSUPPORTED_FILE_TYPE');
  if (ext === 'doc' || ext === 'ppt') throw new BizProfileError(`不支持 ${ext.toUpperCase()} 格式，请另存为 ${ext.toUpperCase()}X 后上传`, 400, 'UNSUPPORTED_FILE_TYPE');
  if (audioExt(fileName)) {
    if (!transcribeReady()) throw new BizProfileError('暂不支持录音，请粘贴文字或上传文档', 400, 'UNSUPPORTED_FILE_TYPE');
    return;
  }
  if (!isImage(fileName, mime) && !DOC_EXTS.includes(ext) && !detectDocType(fileName, mime)) {
    throw new BizProfileError('支持 PDF、Word、Excel、PPT、文本和图片', 400, 'UNSUPPORTED_FILE_TYPE');
  }
}

async function create(user: Actor, f: { fileName: string; mime?: string; size: number; fileKey: string | null; origin: BizLibraryFileOrigin; projectId?: string | null; text?: string }): Promise<KnowledgeItem> {
  return prisma.$transaction(async (tx) => {
    // 同时传几份时逐份算额度，不会一起挤过 30 份。
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bizlib:${user.id}`}))`;
    const q = await getQuota({ tenantId: user.tenantId, userId: user.id }, tx);
    if (q.usedBytes + f.size > FREE_BYTES) throw new BizProfileError('本月存储空间已用完（200 MB）', 402, 'KNOWLEDGE_QUOTA');
    const full = q.usedDocs >= FREE_DOCS;
    const masked = f.text === undefined ? null : maskSensitive(f.text);
    return tx.knowledgeItem.create({
      data: {
        tenantId: user.tenantId, userId: user.id, projectId: f.projectId ?? null, kind: 'document', title: f.fileName, text: masked?.text ?? '',
        sourceType: 'upload', stage: 'staging', status: masked ? 'ready' : full ? 'ready' : 'parsing',
        fileName: f.fileName, fileType: extOf(f.fileName).slice(0, 12) || null, fileSize: f.size, fileKey: f.fileKey, tagsJson: [],
        origin: f.origin, sensitive: masked?.found.join(',') || null,
        ...(full
          ? { extractState: 'waiting', errorCode: 'QUOTA', error: `本月已整理 ${FREE_DOCS} 份，下月 1 日起可以整理` }
          : { extractState: 'queued', extractAt: now(), organizedAt: now() }),
      },
    });
  });
}

async function uploadResult(user: Actor, row: KnowledgeItem): Promise<BizLibraryUploadResult> {
  const same = await prisma.knowledgeItem.findFirst({
    where: { tenantId: user.tenantId, userId: user.id, sourceType: 'upload', fileName: row.fileName, id: { not: row.id } },
    orderBy: { createdAt: 'desc' }, select: { id: true, createdAt: true },
  });
  return { file: (await libraryFile(user, row.id))!, sameName: same ? { id: same.id, createdAt: same.createdAt.toISOString() } : null };
}

export async function uploadToLibrary(user: Actor, f: { buf: Buffer; fileName: string; mime?: string; origin: BizLibraryFileOrigin; projectId?: string | null }): Promise<BizLibraryUploadResult> {
  if (!f.buf.length) throw new BizProfileError('文件是空的', 400, 'EMPTY_FILE');
  if (f.buf.length > LIBRARY_FILE_MAX) throw new BizProfileError('单个文件不能超过 20 MB', 413, 'FILE_TOO_LARGE');
  checkType(f.fileName, f.mime);
  let fileKey: string | null = null;
  if (ossConfigured() || process.env.NODE_ENV === 'test') {
    const ext = extOf(f.fileName).replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
    fileKey = `${env.ossKeyPrefix ? `${env.ossKeyPrefix}/` : ''}kb/${user.tenantId}/${randomUUID()}.${ext}`;
    // 原文件存不下来就不往下走：以后要能查看、下载、重试。
    try { await putPrivateImage(fileKey, f.buf, f.mime || 'application/octet-stream'); }
    catch (e) {
      console.error('[library] 原文件保存失败：', (e as Error).message);
      throw new BizProfileError('文件没有保存成功，请重试', 503, 'UPLOAD_STORE_FAILED');
    }
  }
  let row: KnowledgeItem;
  try { row = await create(user, { ...f, size: f.buf.length, fileKey }); }
  catch (e) { if (fileKey) await ossDelete(fileKey).catch(() => {}); throw e; }
  if (row.extractState === 'queued') start(row.id, f.buf);
  return uploadResult(user, row);
}

/** 粘贴一段文字，和上传文件一样整理、核对。 */
export async function pasteToLibrary(user: Actor, body: BizLibraryTextRequest): Promise<BizLibraryUploadResult> {
  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!text) throw new BizProfileError('请先粘贴文字', 400, 'BIZ_PROFILE_EMPTY_VALUE');
  if ([...text].length > PASTE_MAX) throw new BizProfileError(`最多 ${PASTE_MAX} 字，更长的请上传文件`, 400, 'BIZ_PROFILE_VALUE_TOO_LONG');
  const title = (typeof body.title === 'string' ? body.title : '').replace(/[\\/\r\n]+/g, ' ').trim().slice(0, 40) || [...text.replace(/\s+/g, ' ')].slice(0, 16).join('');
  const row = await create(user, { fileName: `${title}.txt`, size: Buffer.byteLength(text), fileKey: null, origin: isLibraryOrigin(body.origin) ? body.origin : 'paste', text });
  if (row.extractState === 'queued') start(row.id);
  return uploadResult(user, row);
}

// —— 读文字、整理（后台） ——

const running = new Map<string, Promise<void>>();
function start(id: string, buf?: Buffer): void {
  const job = runLibraryFile(id, buf).catch((e) => console.error('[library] 整理失败：', (e as Error).message)).finally(() => { if (running.get(id) === job) running.delete(id); });
  running.set(id, job);
}
/** 测试用：等后台做完。 */
export async function __libraryIdleForTest(): Promise<void> { while (running.size) await Promise.all(running.values()); }

async function readText(row: KnowledgeItem, buf: Buffer, who: Actor): Promise<string> {
  const name = row.fileName ?? '';
  const audio = audioExt(name);
  if (audio) {
    if (!transcribeReady()) throw new ReadError('TRANSCRIBE_UNAVAILABLE', '录音暂时不能转成文字，请稍后重试');
    try { return await transcribeAudio({ buf, ext: audio }); }
    catch (e) { console.error('[library] 转写失败：', (e as Error).message); throw new ReadError('TRANSCRIBE_UNAVAILABLE', '录音没有转成文字，请重试'); }
  }
  if (isImage(name)) {
    let img;
    try { img = await normalizeUploadedImage(buf, { accept: ['jpg', 'png', 'webp'], maxBytes: 4 * 1024 * 1024 }); }
    catch (e) { throw new ReadError('PARSE_FAILED', e instanceof ImageNormalizeError ? e.message : '图片无法打开，请重新上传'); }
    let out;
    try { out = await imageReader({ mediaType: img.mime, base64: img.buf.toString('base64') }, who); }
    catch { throw new ReadError('AI_UNAVAILABLE', '图片识别暂时不可用，请稍后重试'); }
    if (!out.live) throw new ReadError('AI_UNAVAILABLE', '图片识别暂时不可用，请稍后重试');
    return /^没有识别到内容[。.]?$/.test(out.text.trim()) ? '' : out.text;
  }
  try { return (await parseDocument(buf, name)).text; }
  catch (e) {
    const msg = (e as Error).message ?? '';
    if (/没有|空|扫描|无文本|未提取/.test(msg)) return '';
    throw new ReadError('PARSE_FAILED', '文件无法打开，请检查后重新上传');
  }
}

/** 模型只看目录和正文；每条都要能在正文里找到原话，找不到的丢掉。 */
async function extract(text: string, who: Actor): Promise<{ category: string | null; items: { key: BizProfileItemKey | null; group: BizProfileGroupKey; label: string; value: string; quote: string }[] }> {
  const system = [
    loadOpsPrompt('library-extract.md'), '', '【资料项】', ...BIZ_ITEMS.map((d) => `${d.key}：${d.label}（分组 ${bizGroupOf(d.key).key}）`),
    '【分组】', ...BIZ_GROUPS.map((g) => `${g.key}：${g.title}`), '【类目】', ...BIZ_CATEGORIES.map((c) => `${c.key}：${c.label}，${c.hint}`),
  ].join('\n');
  const parts: string[] = [];
  for (let i = 0; i < text.length && parts.length < WINDOWS; i += WINDOW) parts.push(text.slice(i, i + WINDOW));
  const outs = await Promise.all(parts.map((p) => extractor({ system, user: p, who })));
  if (outs.every((o) => !o.data)) throw new ReadError('AI_UNAVAILABLE', '整理暂时没有完成，请重试');
  const items: Awaited<ReturnType<typeof extract>>['items'] = [];
  const seen = new Set<string>();
  outs.forEach((o, i) => {
    for (const raw of o.data?.items ?? []) {
      const quote = raw.quote.trim();
      if (!quote || !locate(parts[i], quote)) continue;
      const def = raw.key ? bizItemDef(raw.key) : null;
      const group = def ? bizGroupOf(def.key) : bizGroup(raw.group ?? '') ?? bizGroup('product')!;
      const label = def?.label ?? (raw.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 12);
      let value = maskSensitive(raw.value.replace(/\s+/g, ' ').trim()).text.slice(0, BIZ_VALUE_MAX);
      // 「不能说的话：不说……」：名称已经单独显示，内容里不再重复
      if (/^[：:]/.test(value.slice(label.length)) && value.startsWith(label)) value = value.slice(label.length + 1).trim();
      if (!label || !value || value.includes('号码已隐去')) continue;
      if (def) { try { value = normalizeWriteValue(def, value); } catch { continue; } }
      const id = def ? def.key : `x:${normalizeBizText(label)}`;
      if (seen.has(id) || items.length >= ITEMS_MAX) continue;
      seen.add(id);
      items.push({ key: def?.key ?? null, group: group.key, label, value, quote: quote.slice(0, 200) });
    }
  });
  const category = outs.map((o) => o.data?.category).find((c) => isBizCategory(c)) ?? null;
  return { category, items };
}

/** 在正文里找原话；空白、换行不一样也算。返回 [起, 止)。 */
export function locate(text: string, quote: string): [number, number] | null {
  const at = text.indexOf(quote);
  if (at >= 0) return [at, at + quote.length];
  const words = quote.split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return null;
  const m = new RegExp(words.join('\\s*')).exec(text);
  return m ? [m.index, m.index + m[0].length] : null;
}

/** 做一份：认领 → 读文字 → 整理 → 等核对。同一份同时只有一个在做；做到一半断了由定时任务接着做。 */
export async function runLibraryFile(id: string, given?: Buffer): Promise<void> {
  const before = await prisma.knowledgeItem.findUnique({ where: { id } });
  if (!before || !['queued', 'running'].includes(before.extractState ?? '')) return;
  const at = now();
  const claim = await prisma.knowledgeItem.updateMany({
    where: { id, extractState: before.extractState, extractAt: before.extractAt },
    data: { extractState: 'running', extractAt: at, extractAttempts: { increment: 1 }, error: null, errorCode: null },
  });
  if (!claim.count) return;
  const who = { id: before.userId, tenantId: before.tenantId };
  // 只有自己还占着才写结果：期间文件被删、被别处接手都不覆盖。
  const save = (data: Prisma.KnowledgeItemUpdateManyMutationInput) => prisma.knowledgeItem.updateMany({ where: { id, extractState: 'running', extractAt: at }, data });
  let hasText = !!before.text.trim();
  try {
    let text = before.text;
    if (!hasText) {
      const buf = given ?? (before.fileKey ? await getPrivateImage(before.fileKey) : null);
      if (!buf) throw new ReadError('ORIGINAL_MISSING', '原文件没有保存，请重新上传');
      const masked = maskSensitive((await readText(before, buf, who)).trim());
      if (!masked.text) throw new ReadError('NO_TEXT', '没有识别到文字，请上传更清晰的文件，或粘贴文字');
      text = masked.text;
      hasText = true;
      // 先把正文存下来：带着这份文件提问的那段对话不用等整理完。
      if (!(await save({ text, status: 'ready', sensitive: masked.found.join(',') || null })).count) return;
    }
    const got = await extract(text, who);
    const cur = await currentValues(who);
    const fresh = got.items.filter((i) => !i.key || normalizeBizText(cur.get(i.key)?.value ?? '') !== normalizeBizText(i.value));
    const name = displayUploadName(bestUploadName(before.fileName, before.title));
    await prisma.$transaction(async (tx) => {
      const done = await tx.knowledgeItem.updateMany({
        where: { id, extractState: 'running', extractAt: at },
        data: { extractState: 'done', stage: 'optimized', bizCategory: got.category ?? 'unknown' },
      });
      if (!done.count) return;
      await tx.bizFinding.deleteMany({ where: { documentId: id, status: 'pending' } });
      // 每条错开 1 毫秒，列出来的顺序和整理出的顺序一致。
      const base = Date.now();
      if (fresh.length) await tx.bizFinding.createMany({
        data: fresh.map((f, i) => ({
          tenantId: who.tenantId, userId: who.id, documentId: id, documentName: name, itemKey: f.key, groupKey: f.group, label: f.label, value: f.value, quote: f.quote,
          createdAt: new Date(base + i),
        })),
      });
    });
  } catch (e) {
    const known = e instanceof ReadError ? e : new ReadError('AI_UNAVAILABLE', '整理暂时没有完成，请重试');
    if (!(e instanceof ReadError)) console.error('[library] 整理出错：', (e as Error).message);
    // 文字都没读出来的不占本月份数；重试时再重新算
    await save({ extractState: 'failed', errorCode: known.code, error: known.message, status: hasText ? 'ready' : 'failed', ...(hasText ? {} : { organizedAt: null }) });
  }
}

/** 定时：进程断在半路的接着做；试了 3 次还没好就标失败，由用户决定重试。 */
export async function scanLibraryFiles(): Promise<void> {
  const stuck = await prisma.knowledgeItem.findMany({
    where: { extractState: { in: ['queued', 'running'] }, extractAt: { lt: new Date(+now() - STUCK_MS) } }, orderBy: { extractAt: 'asc' }, take: 10,
    select: { id: true, extractAttempts: true, extractState: true, extractAt: true, text: true },
  });
  for (const r of stuck) {
    if (running.has(r.id)) continue;
    if (r.extractAttempts < AUTO_ATTEMPTS) await runLibraryFile(r.id);
    else await prisma.knowledgeItem.updateMany({
      where: { id: r.id, extractState: r.extractState, extractAt: r.extractAt },
      data: { extractState: 'failed', errorCode: 'AI_UNAVAILABLE', error: '整理暂时没有完成，请重试', status: r.text.trim() ? 'ready' : 'failed' },
    });
  }
}

// —— 核对 ——

async function own(user: Actor, id: string): Promise<KnowledgeItem> {
  const row = await prisma.knowledgeItem.findFirst({ where: { id, tenantId: user.tenantId, userId: user.id, sourceType: 'upload' } });
  if (!row) throw new BizProfileError('这份文件不存在或已删除', 404, 'BIZ_FILE_NOT_FOUND');
  return row;
}

export async function libraryFileView(user: Actor, id: string): Promise<BizLibraryFileView> {
  const row = await own(user, id);
  const [file, rows, cur] = await Promise.all([
    libraryFile(user, id),
    prisma.bizFinding.findMany({ where: { documentId: id, userId: user.id, status: { not: 'removed' } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] }),
    currentValues(user),
  ]);
  const local = cur.get('business_forms')?.value.includes('本地门店') ?? false;
  const text = row.text.slice(0, TEXT_SHOWN);
  return { file: file!, text, textTruncated: row.text.length > text.length, items: rows.map((f) => toFinding(f, text, cur, local)) };
}

function toFinding(f: FindingRow, text: string, cur: Awaited<ReturnType<typeof currentValues>>, local: boolean): BizFinding {
  const span = f.quote ? locate(text, f.quote) : null;
  const now_ = f.itemKey && f.status === 'pending' ? cur.get(f.itemKey as BizProfileItemKey) : undefined;
  return {
    id: f.id, key: f.itemKey as BizProfileItemKey | null, group: f.groupKey as BizProfileGroupKey, groupTitle: bizGroupTitle(f.groupKey as BizProfileGroupKey, local),
    label: f.label, value: f.value, quote: f.quote, start: span?.[0] ?? null, end: span?.[1] ?? null, status: f.status as BizFinding['status'],
    current: now_ && normalizeBizText(now_.value) !== normalizeBizText(f.value) ? now_ : null,
  };
}

function cleanValue(f: FindingRow, value: unknown): string | null {
  if (value === undefined) return null;
  const def = f.itemKey ? bizItemDef(f.itemKey) : null;
  if (def) return normalizeWriteValue(def, value);
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new BizProfileError('内容不能为空', 400, 'BIZ_PROFILE_EMPTY_VALUE');
  if ([...text].length > BIZ_VALUE_MAX) throw new BizProfileError(`内容太长，最多 ${BIZ_VALUE_MAX} 字`, 400, 'BIZ_PROFILE_VALUE_TOO_LONG');
  return text;
}

/** 用一条：目录里的写进资料项，目录外的以这一行为准。已经处理过的不重复写。 */
async function applyFinding(user: Actor, f: FindingRow, edited: string | null): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const changed = edited !== null && normalizeBizText(edited) !== normalizeBizText(f.value);
    const value = edited ?? f.value;
    const hit = await tx.bizFinding.updateMany({ where: { id: f.id, status: 'pending' }, data: { status: 'confirmed', value, edited: changed, decidedAt: now() } });
    if (!hit.count) return;
    const def = f.itemKey ? bizItemDef(f.itemKey) : null;
    if (def) await tx.bizFinding.update({ where: { id: f.id }, data: { factId: await putDocumentValueTx(tx, user, def, value, changed ? null : f.documentId) } });
  });
}

const skipFinding = (id: string) => prisma.bizFinding.updateMany({ where: { id, status: 'pending' }, data: { status: 'skipped', decidedAt: now() } });

/** 核对完：列出来的按选择处理，没列的留着待确认；这份文件从此对所有对话和制作生效。 */
export async function confirmLibraryFile(user: Actor, id: string, body: BizLibraryConfirmRequest): Promise<BizLibraryFileView> {
  const row = await own(user, id);
  if (row.extractState && !['done'].includes(row.extractState)) throw new BizProfileError('这份文件还没有整理完', 409, 'BIZ_FILE_NOT_READY');
  if (row.stage === 'staging') throw new BizProfileError('这份文件还没有整理完', 409, 'BIZ_FILE_NOT_READY');
  if (row.sensitive) throw new BizProfileError('文件里有证件号或银行卡号，请先选择保留文字或删除文件', 409, 'BIZ_FILE_SENSITIVE');
  const picks = Array.isArray(body?.items) ? body.items : [];
  const rows = new Map((await prisma.bizFinding.findMany({ where: { documentId: id, userId: user.id } })).map((f) => [f.id, f]));
  // 先整体检查，再逐条写：有一条不合格就一条都不动。
  const plan = picks.map((p) => {
    const f = rows.get(String(p?.id));
    if (!f || !['use', 'keep'].includes(p.action)) throw new BizProfileError('核对的内容有变化，请刷新后重试', 409, 'BIZ_PROFILE_ITEM_CHANGED');
    return { f, use: p.action === 'use', value: p.action === 'use' ? cleanValue(f, p.value) : null };
  });
  for (const p of plan) { if (p.use) await applyFinding(user, p.f, p.value); else await skipFinding(p.f.id); }
  if (row.stage !== 'confirmed') {
    if (row.text.trim()) await chunkAndEmbed(id, user.tenantId, row.text);
    await prisma.knowledgeItem.updateMany({ where: { id, stage: { in: ['optimized', 'unused'] } }, data: { stage: 'confirmed', status: 'ready' } });
  }
  return libraryFileView(user, id);
}

/** 暂不使用：其他对话和制作都不读，条目不再提醒，之后还能再核对。 */
export async function holdLibraryFile(user: Actor, id: string): Promise<BizLibraryFileView> {
  await own(user, id);
  const hit = await prisma.knowledgeItem.updateMany({ where: { id, stage: { in: ['optimized', 'unused'] } }, data: { stage: 'unused' } });
  if (!hit.count) throw new BizProfileError('这份文件已经在使用，不需要的话可以删除', 409, 'BIZ_FILE_IN_USE');
  return libraryFileView(user, id);
}

/** 认出证件号、银行卡号后选「只保存其他内容」：原文件删掉，留隐去号码的文字。 */
export async function keepTextOnly(user: Actor, id: string): Promise<BizLibraryFileView> {
  const row = await own(user, id);
  if (row.sensitive) {
    await prisma.knowledgeItem.update({ where: { id }, data: { sensitive: null, fileKey: null } });
    if (row.fileKey) await ossDelete(row.fileKey).catch((e) => console.error('[library] 原文件删除失败：', (e as Error).message));
  }
  return libraryFileView(user, id);
}

/** 重试，或者把之前因为份数用完没整理的整理掉。 */
export async function organizeLibraryFile(user: Actor, id: string): Promise<BizLibraryFileView> {
  const row = await own(user, id);
  if (row.extractState !== 'failed' && row.extractState !== 'waiting') throw new BizProfileError('这份文件不需要重新整理', 409, 'BIZ_FILE_NOT_READY');
  if (row.extractAttempts >= MANUAL_ATTEMPTS) throw new BizProfileError('这份文件多次没有整理成功，请重新上传或粘贴文字', 429, 'BIZ_FILE_RETRY_LIMIT');
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bizlib:${user.id}`}))`;
    // 已经算过份数的重试不再算；没算过的要看这个月还有没有。
    if (!row.organizedAt && (await getQuota({ tenantId: user.tenantId, userId: user.id }, tx)).usedDocs >= FREE_DOCS) throw new BizProfileError(`本月已整理 ${FREE_DOCS} 份，下月 1 日起可以整理`, 402, 'KNOWLEDGE_QUOTA');
    await tx.knowledgeItem.updateMany({
      where: { id, extractState: row.extractState },
      data: { extractState: 'queued', extractAt: now(), organizedAt: row.organizedAt ?? now(), error: null, errorCode: null, status: row.text.trim() ? 'ready' : 'parsing' },
    });
  });
  start(id);
  return libraryFileView(user, id);
}

/** 删文件。facts='remove' 时由它填入的内容一起删；保留时来源显示「已删除」。 */
export async function deleteLibraryFile(user: Actor, id: string, facts: 'keep' | 'remove'): Promise<{ removed: number }> {
  const row = await own(user, id);
  const removed = await prisma.$transaction(async (tx) => {
    let n = 0;
    if (facts === 'remove') {
      n += await dropDocumentFacts(tx, user, id);
      n += (await tx.bizFinding.deleteMany({ where: { documentId: id, itemKey: null, status: 'confirmed', edited: false } })).count;
    }
    await tx.bizFinding.deleteMany({ where: { documentId: id, status: { in: ['pending', 'skipped', 'removed'] } } });
    await tx.knowledgeItem.delete({ where: { id } });
    return n;
  });
  if (row.fileKey) await ossDelete(row.fileKey).catch((e) => console.error('[library] 原文件删除失败：', (e as Error).message));
  return { removed };
}

/** 同名文件选「替换」：旧的删掉，它填入的内容先留着，新文件核对时再决定更新还是保留。 */
export async function replaceLibraryFile(user: Actor, id: string, oldId: string): Promise<BizLibraryFileView> {
  const [next, old] = [await own(user, id), await own(user, oldId)];
  if (id === oldId || next.fileName !== old.fileName) throw new BizProfileError('只能替换同名的文件', 409, 'BIZ_FILE_NOT_SAME_NAME');
  await deleteLibraryFile(user, oldId, 'keep');
  return libraryFileView(user, id);
}

// —— 单条 ——

async function ownFinding(user: Actor, id: string): Promise<FindingRow> {
  const f = await prisma.bizFinding.findFirst({ where: { id, tenantId: user.tenantId, userId: user.id, status: { not: 'removed' } } });
  if (!f) throw new BizProfileError('这一条不存在或已删除', 404, 'BIZ_PROFILE_ITEM_NOT_FOUND');
  return f;
}

export async function confirmFinding(user: Actor, id: string, value?: unknown): Promise<void> {
  const f = await ownFinding(user, id);
  await applyFinding(user, f, cleanValue(f, value));
}

/** 不要这一条（待确认的跳过，已确认的目录外资料删除）。 */
export async function dropFinding(user: Actor, id: string): Promise<void> {
  const f = await ownFinding(user, id);
  if (f.status === 'pending') await skipFinding(id);
  else if (!f.itemKey) await prisma.bizFinding.updateMany({ where: { id, status: 'confirmed' }, data: { status: 'removed', decidedAt: now() } });
}

export async function editExtra(user: Actor, id: string, value: unknown): Promise<void> {
  const f = await ownFinding(user, id);
  if (f.itemKey || f.status !== 'confirmed') throw new BizProfileError('这一条不存在或已删除', 404, 'BIZ_PROFILE_ITEM_NOT_FOUND');
  const text = cleanValue(f, value ?? '')!;
  await prisma.bizFinding.update({ where: { id }, data: { value: text, edited: true, decidedAt: now() } });
}
