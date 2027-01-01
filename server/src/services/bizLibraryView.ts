// 资料专区的文件列表（只读）。写入、整理、核对在 bizLibrary.ts。契约 docs/OPS_PLAN_BUSINESS_PROFILE_CONTRACT.md §3.1、§10。
import type { Prisma } from '@prisma/client';
import type { BizLibraryErrorCode, BizLibraryFile, BizLibraryFileOrigin, BizLibraryFileState, BizLibraryView } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { BIZ_CATEGORIES, bizCategoryLabel, isBizCategory } from '../data/bizCategories.js';
import { bizGroup } from '../data/businessProfile.js';
import { getQuota } from './knowledgePipeline.js';
import { AUDIO_EXTS, transcribeReady } from './transcribe.js';
import { bestUploadName, displayUploadName } from './uploadName.js';

type Actor = { id: string; tenantId: string };

export const LIBRARY_FILE_MAX = 20 * 1024 * 1024;
export const DOC_EXTS = ['pdf', 'docx', 'xlsx', 'pptx', 'csv', 'md', 'txt', 'html'];
export const IMAGE_EXTS = ['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'gif', 'bmp', 'tiff', 'avif'];

export function extLabel(fileType: string | null, fileName: string): string {
  const raw = (fileType || fileName.split('.').pop() || '').toLowerCase().replace(/^.*\//, '');
  const map: Record<string, string> = {
    docx: 'DOC', doc: 'DOC', xlsx: 'XLS', xls: 'XLS', csv: 'XLS', pptx: 'PPT', ppt: 'PPT',
    jpeg: 'JPG', jpg: 'JPG', png: 'PNG', pdf: 'PDF', md: 'MD', markdown: 'MD', txt: 'TXT', html: 'HTML',
    mp4: 'MP4', mp3: 'MP3', m4a: 'M4A', 'vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOC',
  };
  return map[raw] ?? (raw ? raw.slice(0, 4).toUpperCase() : '文件');
}

type StateRow = { stage: string; status: string; extractState: string | null };

export function fileState(r: StateRow): BizLibraryFileState {
  if (r.stage === 'confirmed') return r.status === 'failed' ? 'failed' : 'done';
  if (r.stage === 'unused') return 'unused';
  if (r.extractState) {
    if (r.extractState === 'waiting') return 'new';
    if (r.extractState === 'failed') return 'failed';
    return r.extractState === 'done' ? 'pending' : 'organizing';
  }
  if (r.status === 'failed') return 'failed';
  if (r.stage === 'optimized') return 'pending';
  return r.status === 'ready' ? 'new' : 'organizing';
}

const FILE_SELECT = {
  id: true, fileName: true, title: true, fileType: true, fileSize: true, fileKey: true, stage: true, status: true, bizCategory: true, batchId: true,
  error: true, errorCode: true, origin: true, extractState: true, sensitive: true, createdAt: true,
  findings: { select: { status: true, groupKey: true } },
} satisfies Prisma.KnowledgeItemSelect;

type FileRow = Prisma.KnowledgeItemGetPayload<{ select: typeof FILE_SELECT }>;

function toFile(r: FileRow): BizLibraryFile {
  const name = displayUploadName(bestUploadName(r.fileName, r.title));
  const category = isBizCategory(r.bizCategory) ? r.bizCategory : 'unknown';
  const state = fileState(r);
  const used = r.findings.filter((f) => f.status === 'confirmed');
  const onPage = (page: string) => used.filter((f) => bizGroup(f.groupKey)?.page === page).length;
  return {
    id: r.id, fileName: name, ext: extLabel(r.fileType, name), category, categoryLabel: bizCategoryLabel(category), state,
    extractedCount: r.extractState === 'done' ? r.findings.filter((f) => f.status !== 'removed').length : null,
    batchId: r.batchId,
    error: state === 'failed' || state === 'new' ? r.error ?? null : null,
    createdAt: r.createdAt.toISOString(),
    errorCode: state === 'failed' || state === 'new' ? (r.errorCode as BizLibraryErrorCode | null) : null,
    origin: r.origin as BizLibraryFileOrigin | null,
    size: r.fileSize,
    pendingItems: r.findings.filter((f) => f.status === 'pending').length,
    filled: { person: onPage('person'), company: onPage('company') },
    sensitive: !!r.sensitive,
    hasOriginal: !!r.fileKey,
    canOrganize: !!r.extractState && (state === 'failed' || state === 'new'),
  };
}

const mine = (user: Actor): Prisma.KnowledgeItemWhereInput => ({ tenantId: user.tenantId, userId: user.id, sourceType: 'upload' });

export async function libraryFile(user: Actor, id: string): Promise<BizLibraryFile | null> {
  const row = await prisma.knowledgeItem.findFirst({ where: { ...mine(user), id }, select: FILE_SELECT });
  return row ? toFile(row) : null;
}

const STATE_WHERE: Record<BizLibraryFileState, Prisma.KnowledgeItemWhereInput> = {
  done: { stage: 'confirmed', status: { not: 'failed' } },
  unused: { stage: 'unused' },
  pending: { stage: 'optimized', OR: [{ extractState: 'done' }, { extractState: null, status: { not: 'failed' } }] },
  new: { stage: 'staging', OR: [{ extractState: 'waiting' }, { extractState: null, status: 'ready' }] },
  organizing: { stage: 'staging', OR: [{ extractState: { in: ['queued', 'running'] } }, { extractState: null, status: { in: ['parsing', 'embedding'] } }] },
  failed: { OR: [{ extractState: 'failed', stage: { in: ['staging', 'optimized'] } }, { status: 'failed', OR: [{ extractState: null }, { stage: 'confirmed' }] }] },
};

/** 搜文件名和内容；一页 50 份，新的在前。 */
export async function searchLibrary(user: Actor, q: { q?: string; category?: string; state?: string; after?: string }): Promise<{ files: BizLibraryFile[]; next: string | null }> {
  const text = q.q?.trim().slice(0, 60);
  const and: Prisma.KnowledgeItemWhereInput[] = [mine(user)];
  if (text) and.push({ OR: ['fileName', 'title', 'text'].map((k) => ({ [k]: { contains: text, mode: 'insensitive' } })) });
  if (q.category === 'unknown') and.push({ OR: [{ bizCategory: null }, { bizCategory: 'unknown' }] });
  else if (q.category && isBizCategory(q.category)) and.push({ bizCategory: q.category });
  if (q.state && q.state in STATE_WHERE) and.push(STATE_WHERE[q.state as BizLibraryFileState]);
  const [at, id] = (q.after ?? '').split('_');
  const cursor = new Date(at ?? '');
  if (id && !Number.isNaN(+cursor)) and.push({ OR: [{ createdAt: { lt: cursor } }, { createdAt: cursor, id: { lt: id } }] });
  const rows = await prisma.knowledgeItem.findMany({ where: { AND: and }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 51, select: FILE_SELECT });
  const page = rows.slice(0, 50);
  const last = page.at(-1);
  return { files: page.map(toFile), next: rows.length > 50 && last ? `${last.createdAt.toISOString()}_${last.id}` : null };
}

const PASSAGE = 320;
/** 参谋查资料：在核对过的文件正文里找最对得上的几段原文。只比字面，不调模型；没核对的不给看。 */
export async function libraryPassages(user: Actor, query: string, take = 5): Promise<{ file: string; text: string }[]> {
  const q = query.toLowerCase().slice(0, 80);
  // 中文按两个字一组比，「冷冻多久」也能找到「冷冻可放两周」
  const keys = [...new Set([...(q.match(/[a-z0-9]{2,}/g) ?? []), ...(q.match(/[\u4e00-\u9fff]{2,}/g) ?? []).flatMap((w) => Array.from({ length: w.length - 1 }, (_, i) => w.slice(i, i + 2)))])];
  if (!keys.length) return [];
  const rows = await prisma.knowledgeItem.findMany({
    where: { ...mine(user), status: { not: 'failed' }, OR: [{ stage: 'confirmed' }, { extractState: null }] },
    orderBy: { createdAt: 'desc' }, take: 60, select: { fileName: true, title: true, text: true },
  });
  const found: { file: string; text: string; score: number }[] = [];
  for (const r of rows) {
    const file = displayUploadName(bestUploadName(r.fileName, r.title));
    const inName = keys.filter((k) => file.toLowerCase().includes(k)).length;
    for (let i = 0; i < Math.max(1, r.text.length); i += PASSAGE) {
      // 每段前后多带一点，一句话正好断在中间时两边都读得到
      const text = r.text.slice(Math.max(0, i - 40), i + PASSAGE + 40).trim();
      const low = text.toLowerCase();
      const hit = keys.filter((k) => low.includes(k)).length;
      if (text && hit + inName) found.push({ file, text, score: hit * 2 + inName });
    }
  }
  return found.sort((a, b) => b.score - a.score).slice(0, take).map(({ file, text }) => ({ file, text }));
}

export async function libraryView(user: Actor): Promise<BizLibraryView> {
  const where = mine(user);
  const [rows, grouped, staged, quota] = await Promise.all([
    prisma.knowledgeItem.findMany({ where, orderBy: { createdAt: 'desc' }, take: 200, select: FILE_SELECT }),
    prisma.knowledgeItem.groupBy({ by: ['bizCategory'], where, _count: { _all: true } }),
    prisma.knowledgeItem.groupBy({ by: ['stage', 'status', 'extractState'], where, _count: { _all: true } }),
    getQuota({ tenantId: user.tenantId, userId: user.id }),
  ]);
  const steps = { new: 0, organizing: 0, pending: 0, done: 0 };
  for (const g of staged) {
    const st = fileState(g);
    if (st in steps) steps[st as keyof typeof steps] += g._count._all;
  }
  const byCat = new Map<string, number>();
  for (const g of grouped) {
    const key = isBizCategory(g.bizCategory) ? g.bizCategory : 'unknown';
    byCat.set(key, (byCat.get(key) ?? 0) + g._count._all);
  }
  const audio = transcribeReady();
  return {
    steps,
    categories: BIZ_CATEGORIES.map((c) => ({ key: c.key, label: c.label, count: byCat.get(c.key) ?? 0 })),
    files: rows.map(toFile),
    quota,
    pendingCount: steps.pending,
    accept: { exts: [...DOC_EXTS, ...IMAGE_EXTS, ...(audio ? AUDIO_EXTS : [])], maxBytes: LIBRARY_FILE_MAX, audio },
  };
}
