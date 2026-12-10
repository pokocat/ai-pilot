import { parentPort } from 'node:worker_threads';
import { parseDocumentInProcess } from './docParse.js';
import { parseTableInProcess } from './tableParse.js';

if (!parentPort) throw new Error('docParseWorker 只能在 Worker 中运行');

parentPort.once('message', async (message: { buffer: ArrayBuffer; fileName: string; mime?: string; mode?: 'table' }) => {
  try {
    const buf = Buffer.from(message.buffer);
    const value = message.mode === 'table'
      ? await parseTableInProcess(buf, message.fileName, message.mime)
      : await parseDocumentInProcess(buf, message.fileName, message.mime);
    parentPort?.postMessage({ ok: true, value });
  } catch (error) {
    parentPort?.postMessage({ ok: false, error: (error as Error).message || '文档解析失败' });
  }
});
