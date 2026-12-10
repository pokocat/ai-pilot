// 运营方案 · 经营数据表格导入（xlsx / csv）。契约 docs/OPS_PLAN_SEGMENT4_CONTRACT.md §4.3。
// - 代码读表（受限 Worker），模型只回答「哪一项在哪个格子 / 哪一列加起来」，数由代码从格子里取。
// - 读出的值写进 ops_biz_metric，一律待确认、来源「文件」（sourceRef = 文件名）；对不上的项不写，不编。
// - 上传时就读一遍表（类型、大小、行列数当场报错），模型整理在后台跑，状态 processing →「AI 整理中」。
// - 与截图识别共用每天的识别次数（按用户生效中的那份开通）。
import { randomUUID } from 'node:crypto';
import { Prisma, type OpsBizImport } from '@prisma/client';
import { z } from 'zod';
import type { OpsBizImportView } from '../../../shared/contracts';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { dateKey, now } from './clock.js';
import { structuredMetered } from '../llm/gateway.js';
import { OPS_BIZ_METRICS, opsBizDefsFor, opsBizLabel, type OpsBizMetricDef } from '../data/opsPlan.js';
import { parseTable } from './docParse.js';
import { cellAddr, colName, type ParsedTable, type TableCell } from './tableParse.js';
import { chatImageStorageReady, getPrivateImage, putPrivateImage } from './chatImage.js';
import { OpsPlanError } from './opsPlanGrant.js';
import { appendBiz, periodLabel } from './opsBiz.js';
import { reserveRecognize, userForm } from './opsMetrics.js';
import { loadOpsPrompt } from './opsTopics.js';
import { isFeatureEnabled } from './featureFlag.js';

type Actor = { id: string; tenantId: string };

export const BIZ_IMPORT_MAX_BYTES = 5 * 1024 * 1024;
/** 能按「一列 / 一行加起来」得出的项：只有总额类。客单价、比例、天数加起来没有意义。 */
const SUMMABLE = new Set(['revenue']);
/** 卡在整理中超过这么久，定时任务接着做；最多做 3 次。 */
const STUCK_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;

// —— 模型：只做映射 ——

const mapSchema = z.object({
  items: z.array(z.object({
    key: z.string(),
    sheet: z.string().nullish(),
    cell: z.string().nullish(),
    sum: z.string().nullish(),
    month: z.string().nullish(),
  })).max(20).default([]),
});
export type BizImportMap = z.infer<typeof mapSchema>;
export type BizImportModel = (args: { system: string; user: string }) => Promise<{ data: BizImportMap | null; attempts: number; live: boolean }>;
const defaultModel: BizImportModel = (args) => structuredMetered(mapSchema, { system: args.system, user: args.user, maxChars: 4000, maxTokens: 800, allowAux: false });
let model: BizImportModel = defaultModel;
/** 测试用：替换映射模型。传 null 恢复。 */
export function __setOpsBizImportModelForTest(fn: BizImportModel | null): void { model = fn ?? defaultModel; }

/** 给模型看的表：每张表前 40 行、后 5 行，格子带地址。 */
export function tablePreview(t: ParsedTable): string {
  const out: string[] = [];
  for (const s of t.sheets) {
    const rows = s.rows;
    const show = rows.length > 45 ? [...rows.slice(0, 40).map((r, i) => [i, r] as const), ...rows.slice(-5).map((r, i) => [rows.length - 5 + i, r] as const)] : rows.map((r, i) => [i, r] as const);
    out.push(`【工作表：${s.name}】共 ${rows.length} 行${rows.length > 45 ? '（中间省略）' : ''}`);
    for (const [i, r] of show) {
      const cells = r.map((c, j) => (c == null ? null : `${colName(j)}${i + 1}=${String(c).slice(0, 40)}`)).filter(Boolean);
      if (cells.length) out.push(cells.join(' | '));
    }
  }
  return out.join('\n');
}

// —— 从格子取数 ——

/** 格子 → 这一项的数。读不出、单位对不上返回 null。比例：带 % 的去掉；不带且 ≤1 的按小数换成百分数。 */
export function cellValue(c: TableCell, d: OpsBizMetricDef): number | null {
  if (c == null) return null;
  let v: number;
  let percent = false;
  if (typeof c === 'number') v = c;
  else {
    let s = c.replace(/[\s,，¥￥]/g, '').replace(/(元|天|次|人)$/, '');
    let mul = 1;
    if (s.endsWith('%')) { percent = true; s = s.slice(0, -1); }
    else if (s.endsWith('万')) { mul = 10_000; s = s.slice(0, -1); }
    if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
    v = Number(s) * mul;
  }
  if (!Number.isFinite(v) || v < 0) return null;
  if (d.kind === 'rate' && !percent && v <= 1) v *= 100;
  if (d.kind === 'rate' && v > 100) return null;
  if (d.kind === 'days' && v > 3650) return null;
  return Math.round(v * 100) / 100;
}

function sumRange(rows: TableCell[][], ref: string, d: OpsBizMetricDef): number | null {
  const [a, b] = ref.split(':').map((x) => cellAddr(x));
  if (!a || !b || (a.row !== b.row && a.col !== b.col)) return null;
  let total = 0;
  let n = 0;
  for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) {
    for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++) {
      const v = cellValue(rows[r]?.[c] ?? null, d);
      if (v != null) { total += v; n += 1; }
    }
  }
  return n ? Math.round(total * 100) / 100 : null;
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

const isText = (c: TableCell | undefined): c is string => typeof c === 'string' && c.trim() !== '' && !/^[-\d.,，%¥￥\s]+$/.test(c);
const unitScale = (text: string): number => {
  if (/[（(]\s*万\s*元?\s*[)）]|单位[:：]?\s*万|万元/.test(text)) return 10_000;
  if (/[（(]\s*千\s*元?\s*[)）]|单位[:：]?\s*千元|千元/.test(text)) return 1_000;
  return 1;
};

/**
 * 金额的单位写在表头或行名上（「出货金额(万元)」「总流水（万元）」「单位：万元」）时，格子里只有 86.5。
 * 2026-12-09 真实模型验证：模型映射对了，读出来却是 86.5 元。单位只看这一格的列头（往上第一格文字）、
 * 行名（往左第一格文字）和表最上面三行里的「单位：…」；格子自己写了「万」的不再乘。
 */
export function headerScale(rows: TableCell[][], row: number, col: number): number {
  const texts: string[] = [];
  for (let r = row - 1; r >= 0; r--) { const c = rows[r]?.[col]; if (isText(c)) { texts.push(c); break; } }
  for (let c = col - 1; c >= 0; c--) { const v = rows[row]?.[c]; if (isText(v)) { texts.push(v); break; } }
  for (let r = 0; r < Math.min(3, rows.length); r++) for (const c of rows[r] ?? []) if (isText(c) && /单位/.test(c)) texts.push(c);
  for (const t of texts) { const k = unitScale(t); if (k !== 1) return k; }
  return 1;
}
const ownUnit = (c: TableCell | undefined) => typeof c === 'string' && /[万千]/.test(c);

/** 按模型的映射从表里取数；格子空、不是数、地址不对的一律不取。 */
export function readMapped(t: ParsedTable, map: BizImportMap, form: string | null, today: string): { key: string; value: number; period: string; cell: string }[] {
  const defs = new Map(opsBizDefsFor(form).map((d) => [d.key, d] as const));
  const out: { key: string; value: number; period: string; cell: string }[] = [];
  for (const it of map.items) {
    const d = defs.get(it.key);
    if (!d || out.some((o) => o.key === d.key)) continue;
    const sheet = t.sheets.find((s) => s.name === it.sheet) ?? (t.sheets.length === 1 ? t.sheets[0] : null);
    if (!sheet) continue;
    let value: number | null = null;
    let cell = '';
    if (it.cell) {
      const a = cellAddr(it.cell);
      if (a) {
        const raw = sheet.rows[a.row]?.[a.col] ?? null;
        value = cellValue(raw, d);
        if (value != null && d.kind === 'money' && !ownUnit(raw)) value = Math.round(value * headerScale(sheet.rows, a.row, a.col) * 100) / 100;
        cell = it.cell.toUpperCase();
      }
    } else if (it.sum && SUMMABLE.has(d.key)) {
      value = sumRange(sheet.rows, it.sum.toUpperCase(), d);
      const a = cellAddr(it.sum.split(':')[0]);
      if (value != null && a && d.kind === 'money' && !ownUnit(sheet.rows[a.row]?.[a.col])) value = Math.round(value * headerScale(sheet.rows, a.row, a.col) * 100) / 100;
      cell = it.sum.toUpperCase();
    }
    if (value == null) continue;
    const month = it.month && MONTH.test(it.month) && it.month <= today.slice(0, 7) ? it.month : null;
    out.push({ key: d.key, value, period: month ? `month:${month}` : '', cell: `${sheet.name}!${cell}` });
  }
  return out;
}

// —— 上传、整理、查看 ——

async function activeGrantId(user: Actor): Promise<string> {
  const g = await prisma.opsPlanGrant.findFirst({
    where: { userId: user.id, tenantId: user.tenantId, status: 'active', OR: [{ endAt: null }, { endAt: { gt: now() } }] },
    orderBy: { createdAt: 'desc' }, select: { id: true },
  });
  if (!g) throw new OpsPlanError('运营方案还没开通或已到期', 409, 'OPS_PLAN_INACTIVE');
  return g.id;
}

type StoredResult = { read: { key: string; value: number; period: string; cell: string }[]; unmatched: string[] };

export async function toImportView(row: OpsBizImport, form: string | null): Promise<OpsBizImportView> {
  const r = row.resultJson as StoredResult | null;
  const defs = new Map(OPS_BIZ_METRICS.map((d) => [d.key, d] as const));
  return {
    id: row.id, fileName: row.fileName, status: row.status as OpsBizImportView['status'],
    read: (r?.read ?? []).filter((x) => defs.has(x.key)).map((x) => {
      const d = defs.get(x.key)!;
      return { key: x.key, label: opsBizLabel(d, form), unit: d.unit, value: x.value, periodLabel: periodLabel(x.period), cell: x.cell };
    }),
    error: row.error, createdAt: row.createdAt.toISOString(), finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}

/** 上传：当场读表（读不了当场报错），存原件，排一条整理。返回时还在整理中。 */
export async function startBizImport(user: Actor, file: { buf: Buffer; fileName: string; mime?: string }): Promise<OpsBizImport> {
  if (file.buf.length > BIZ_IMPORT_MAX_BYTES) throw new OpsPlanError('表格过大（上限 5MB）', 413, 'FILE_TOO_LARGE');
  const grantId = await activeGrantId(user);
  if (process.env.NODE_ENV === 'production' && !chatImageStorageReady()) throw new OpsPlanError('文件存储未配置，请直接填写', 503, 'STORAGE_UNAVAILABLE');
  let table: ParsedTable;
  try {
    table = await parseTable(file.buf, file.fileName, file.mime);
  } catch (e) {
    throw new OpsPlanError((e as Error).message || '这个表格读不了', 400, 'BAD_TABLE');
  }
  await reserveRecognize(grantId, '截图和表格');
  const key = `${env.ossKeyPrefix ? env.ossKeyPrefix + '/' : ''}opsbiz/${user.tenantId}/${randomUUID()}.${table.type}`;
  await putPrivateImage(key, file.buf, table.type === 'csv' ? 'text/csv' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  return prisma.opsBizImport.create({
    data: {
      tenantId: user.tenantId, userId: user.id, grantId, fileName: file.fileName.slice(0, 120), fileKey: key,
      fileType: table.type, fileSize: file.buf.length,
    },
  });
}

/** 整理一份：认领（processing 且次数没变）→ 读表 → 模型映射 → 代码取数 → 写待确认。 */
export async function processBizImport(id: string): Promise<void> {
  const row = await prisma.opsBizImport.findUnique({ where: { id } });
  if (!row || row.status !== 'processing') return;
  const claimed = await prisma.opsBizImport.updateMany({ where: { id, status: 'processing', attempts: row.attempts }, data: { attempts: row.attempts + 1 } });
  if (!claimed.count) return;
  const fail = (error: string) => prisma.opsBizImport.update({ where: { id }, data: { status: 'failed', error, finishedAt: now() } });
  try {
    const buf = await getPrivateImage(row.fileKey);
    if (!buf) { await fail('原文件找不到了，请重新上传'); return; }
    const table = await parseTable(buf, row.fileName);
    const user = { id: row.userId, tenantId: row.tenantId };
    const form = await userForm(user);
    const defs = opsBizDefsFor(form);
    const out = await model({
      system: loadOpsPrompt('ops-plan-biz-import.md'),
      user: `【要找的经营数据项】\n${defs.map((d) => `- ${d.key}：${opsBizLabel(d, form)}（${d.unit}）${SUMMABLE.has(d.key) ? '，可以按一列或一行加起来' : ''}`).join('\n')}\n\n今天是 ${dateKey(now())}。\n\n【表格】文件名：${row.fileName}\n${tablePreview(table)}`,
    });
    if (!out.live || !out.data) {
      if (row.attempts + 1 < MAX_ATTEMPTS && !out.live) {
        // 模型暂时不可用：留在整理中，定时任务过一会儿再做。
        await prisma.opsBizImport.update({ where: { id }, data: { error: '整理暂时不可用，稍后自动重试' } });
        return;
      }
      await fail('整理失败，可以重新上传或直接填');
      return;
    }
    const read = readMapped(table, out.data, form, dateKey(now()));
    await prisma.$transaction(async (tx) => {
      for (const r of read) {
        await appendBiz(tx, user, { key: r.key, value: r.value, period: r.period, status: 'pending', sourceKind: 'document', sourceRef: row.fileName });
      }
      const result: StoredResult = { read, unmatched: defs.map((d) => d.key).filter((k) => !read.some((r) => r.key === k)) };
      await tx.opsBizImport.update({ where: { id }, data: { status: 'done', error: null, finishedAt: now(), resultJson: result as unknown as Prisma.InputJsonValue } });
    });
  } catch (e) {
    await fail(e instanceof Error && e.message && !/prisma/i.test(e.message) ? `整理失败：${e.message.slice(0, 80)}` : '整理失败，可以重新上传或直接填');
  }
}

/** 定时任务：卡在整理中的接着做；做满次数还没好的记失败。 */
export async function scanBizImports(): Promise<number> {
  if (!(await isFeatureEnabled('ops-plan', false))) return 0;
  const stuck = await prisma.opsBizImport.findMany({
    where: { status: 'processing', updatedAt: { lt: new Date(now().getTime() - STUCK_MS) } }, orderBy: { createdAt: 'asc' }, take: 10, select: { id: true, attempts: true },
  });
  for (const s of stuck) {
    if (s.attempts >= MAX_ATTEMPTS) {
      await prisma.opsBizImport.update({ where: { id: s.id }, data: { status: 'failed', error: '整理失败，可以重新上传或直接填', finishedAt: now() } });
    } else await processBizImport(s.id);
  }
  return stuck.length;
}

export async function bizImportsView(user: Actor): Promise<{ items: OpsBizImportView[] }> {
  const rows = await prisma.opsBizImport.findMany({ where: { userId: user.id, tenantId: user.tenantId }, orderBy: { createdAt: 'desc' }, take: 20 });
  const form = await userForm(user);
  return { items: await Promise.all(rows.map((r) => toImportView(r, form))) };
}

export async function bizImportView(user: Actor, id: string): Promise<OpsBizImportView> {
  const row = await prisma.opsBizImport.findFirst({ where: { id, userId: user.id, tenantId: user.tenantId } });
  if (!row) throw new OpsPlanError('没有这份导入', 404, 'OPS_BIZ_IMPORT_NOT_FOUND');
  return toImportView(row, await userForm(user));
}

/** 数据页「数据来源」：还在整理的那份文件（画板「《11 月流水.xlsx》AI 整理中」）。 */
export async function processingImport(user: Actor): Promise<{ fileName: string } | null> {
  return prisma.opsBizImport.findFirst({ where: { userId: user.id, tenantId: user.tenantId, status: 'processing' }, orderBy: { createdAt: 'desc' }, select: { fileName: true } });
}
