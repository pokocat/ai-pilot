// 录音转文字：走 OpenAI 兼容的 /audio/transcriptions。没配就明确报错，不编造内容。
import { env } from '../env.js';

export const AUDIO_EXTS = ['mp3', 'm4a', 'wav', 'aac', 'ogg', 'flac', 'webm'];
const AUDIO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm',
};

type Transcriber = (file: { buf: Buffer; ext: string }) => Promise<string>;

const callService: Transcriber = async ({ buf, ext }) => {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buf)], { type: AUDIO_MIME[ext] ?? 'application/octet-stream' }), `audio.${ext}`);
  form.append('model', env.transcribeModel);
  form.append('response_format', 'json');
  const res = await fetch(`${env.transcribeBaseUrl.replace(/\/+$/, '')}/audio/transcriptions`, {
    method: 'POST', headers: { authorization: `Bearer ${env.transcribeApiKey}` }, body: form, signal: AbortSignal.timeout(env.transcribeTimeoutMs),
  });
  if (!res.ok) throw new Error(`转写服务返回 ${res.status}`);
  const body = await res.json() as { text?: unknown };
  if (typeof body.text !== 'string') throw new Error('转写服务没有返回文字');
  return body.text.trim();
};

let injected: Transcriber | null = null;
/** 测试 seam：换掉转写服务。传 null 恢复。 */
export function __setTranscriberForTest(fn: Transcriber | null): void { injected = fn; }

export const audioExt = (fileName: string): string | null => {
  const ext = (fileName.split('.').pop() ?? '').toLowerCase();
  return AUDIO_EXTS.includes(ext) ? ext : null;
};

export function transcribeReady(): boolean {
  return !!injected || !!(env.transcribeBaseUrl && env.transcribeApiKey && env.transcribeModel);
}

export function transcribeAudio(file: { buf: Buffer; ext: string }): Promise<string> {
  return (injected ?? callService)(file);
}
