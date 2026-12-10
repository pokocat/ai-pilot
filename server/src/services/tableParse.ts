// 表格读取（运营方案经营数据导入）：xlsx / csv → 工作表 × 行 × 列。只读数，不判断含义。
// 在 docParse 的受限 Worker 里跑（parseTable），超限只终止这一份文件。
import { detectDocType } from './docParse.js';

export type TableCell = string | number | null;
export interface ParsedTable { type: 'xlsx' | 'csv'; sheets: { name: string; rows: TableCell[][] }[] }

/** 上限：整份文件非空行数、列数、工作表数（只读前几张）。 */
export const TABLE_MAX_ROWS = 2000;
export const TABLE_MAX_COLS = 50;
export const TABLE_MAX_SHEETS = 5;

export class TableParseError extends Error {}

const pad = (n: number) => String(n).padStart(2, '0');
function cellOf(v: unknown): TableCell {
  if (v == null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : `${v.getUTCFullYear()}-${pad(v.getUTCMonth() + 1)}-${pad(v.getUTCDate())}`;
  const s = String(v).replace(/[\t\r\n]+/g, ' ').trim();
  return s ? s.slice(0, 200) : null;
}

function trimRows(rows: TableCell[][], counter: { rows: number }, sheet: string): TableCell[][] {
  // 去掉行尾空格子、整行空的照样占位（行号要和原表一致），末尾空行去掉。
  const out = rows.map((r) => {
    let end = r.length;
    while (end > 0 && r[end - 1] == null) end -= 1;
    if (end > TABLE_MAX_COLS) throw new TableParseError(`工作表「${sheet}」超过 ${TABLE_MAX_COLS} 列`);
    return r.slice(0, end);
  });
  while (out.length && !out[out.length - 1].length) out.pop();
  counter.rows += out.filter((r) => r.length).length;
  if (counter.rows > TABLE_MAX_ROWS) throw new TableParseError(`表格超过 ${TABLE_MAX_ROWS} 行，请只留要整理的部分`);
  return out;
}

/** RFC 4180：引号包字段、字段里的逗号和换行、"" 转义。 */
export function parseCsvText(text: string): string[][] {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? '';
  const sep = !firstLine.includes(',') && firstLine.includes('\t') ? '\t' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === sep) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** utf-8（去 BOM）解不通就按 GB18030（国内 Excel 另存的 csv 常见）。 */
export function decodeCsv(buf: Buffer): string {
  const utf8 = new TextDecoder('utf-8').decode(buf).replace(/^﻿/, '');
  if (!utf8.includes('�')) return utf8;
  try { return new TextDecoder('gb18030').decode(buf); } catch { return utf8; }
}

export async function parseTableInProcess(buf: Buffer, fileName: string, mime?: string): Promise<ParsedTable> {
  const type = detectDocType(fileName, mime);
  if (type !== 'xlsx' && type !== 'csv') throw new TableParseError('只支持 xlsx 和 csv 表格');
  const counter = { rows: 0 };
  if (type === 'csv') {
    const rows = parseCsvText(decodeCsv(buf)).map((r) => r.map(cellOf));
    const sheets = [{ name: 'Sheet1', rows: trimRows(rows, counter, 'Sheet1') }];
    if (!counter.rows) throw new TableParseError('表格是空的');
    return { type, sheets };
  }
  const mod = await import('read-excel-file/node');
  const all = await mod.default(buf);
  const sheets: ParsedTable['sheets'] = [];
  for (const s of all.slice(0, TABLE_MAX_SHEETS)) {
    sheets.push({ name: String(s.sheet), rows: trimRows(s.data.map((r) => r.map(cellOf)), counter, String(s.sheet)) });
  }
  if (!counter.rows) throw new TableParseError('表格是空的');
  return { type, sheets };
}

// —— 单元格地址 ——

/** 'B12' → { row: 11, col: 1 }（0 起）；不合法返回 null。 */
export function cellAddr(ref: string): { row: number; col: number } | null {
  const m = /^([A-Z]{1,2})(\d{1,5})$/.exec(ref.trim().toUpperCase());
  if (!m) return null;
  const col = [...m[1]].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
  const row = Number(m[2]) - 1;
  return row >= 0 && col >= 0 ? { row, col } : null;
}
export function colName(col: number): string {
  let s = '';
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
