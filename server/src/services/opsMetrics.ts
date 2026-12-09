// 运营方案 · 每条内容的数据与截图识别（第四段）。契约 docs/OPS_PLAN_SEGMENT4_CONTRACT.md §1–§3。
// - 每条内容、每个平台各一份，每次填写追加一条（ops_post_metric），最新一条是当前值；没传的项沿用上一条。
// - casefile_order.opsMetricsJson 只是缓存：每次写完按各平台当前值重算（计数相加，比例按播放加权）。
// - 截图识别只读截图上看得见的数字，读不出给 null；结果不入库，用户确认后带 recognitionId 走回填才入库。
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type {
  OpsMetricRecognition, OpsMetricSourceKind, OpsPlatform, OpsPostMetricKey, OpsPostMetrics, OpsTaskMetricsView,
} from '../../../shared/contracts';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { now, dateKey } from './clock.js';
import { structuredMetered } from '../llm/gateway.js';
import {
  OPS_PLATFORMS, OPS_PLATFORM_LABELS, OPS_POST_FIELD_BY_PLAN_METRIC, OPS_POST_FIELDS_ALWAYS, OPS_POST_METRICS,
  OPS_RECOGNIZE_DAILY_LIMIT, opsFunnelLabels, type OpsPlatformKey,
} from '../data/opsPlan.js';
import { OpsPlanError, snapshotOf, statusOf, userGrant } from './opsPlanGrant.js';
import { loadOpsPrompt } from './opsTopics.js';
import { normalizeUploadedImage, ImageNormalizeError } from './imageNormalize.js';
import { chatImageStorageReady, putPrivateImage } from './chatImage.js';
import { confirmedForms, profileSnapshot } from './businessProfile.js';
import type { OpsPlanGrant } from '@prisma/client';

type Actor = { id: string; tenantId: string };
type Tx = Prisma.TransactionClient;

const DEF = new Map(OPS_POST_METRICS.map((d) => [d.key, d]));
const RATE_KEYS = OPS_POST_METRICS.filter((d) => d.kind === 'rate').map((d) => d.key);
const COUNT_KEYS = OPS_POST_METRICS.filter((d) => d.kind === 'count').map((d) => d.key);

const pct = z.number().finite().min(0).max(100).optional();
const cnt = z.number().int().min(0).max(1_000_000_000).optional();
export const postMetricsSchema = z.object({
  plays: cnt, completionRate: pct, interactions: cnt, engagementRate: pct, localShare: pct,
  followersGained: cnt, profileVisits: cnt, leads: cnt, consults: cnt,
}).strict();

/** 第三段的 consults 照收，存成 leads；去掉空项。 */
export function normalizeMetrics(m: OpsPostMetrics): OpsPostMetrics {
  const out: OpsPostMetrics = {};
  for (const d of OPS_POST_METRICS) {
    const v = m[d.key];
    if (typeof v === 'number' && Number.isFinite(v)) out[d.key] = v;
  }
  if (out.leads === undefined && typeof m.consults === 'number') out.leads = m.consults;
  return out;
}

/** 各平台当前值合起来：计数相加；比例按播放加权（缺播放时退成简单平均），保留一位小数。 */
export function totalOf(list: OpsPostMetrics[]): OpsPostMetrics | null {
  if (!list.length) return null;
  const out: OpsPostMetrics = {};
  for (const k of COUNT_KEYS) {
    const has = list.filter((m) => typeof m[k] === 'number');
    if (has.length) out[k] = has.reduce((a, m) => a + (m[k] as number), 0);
  }
  for (const k of RATE_KEYS) {
    const has = list.filter((m) => typeof m[k] === 'number');
    if (!has.length) continue;
    const byPlays = has.every((m) => (m.plays ?? 0) > 0);
    const w = (m: OpsPostMetrics) => (byPlays ? m.plays! : 1);
    const total = has.reduce((a, m) => a + w(m), 0);
    out[k] = Math.round((has.reduce((a, m) => a + (m[k] as number) * w(m), 0) / total) * 10) / 10;
  }
  return Object.keys(out).length ? out : null;
}

/** 回填表单出哪几项：固定五项，再加方案任一阶段指标用到的同城占比 / 主页访问 / 互动率。 */
export function fieldsFor(row: OpsPlanGrant, form: string | null): OpsTaskMetricsView['fields'] {
  const keys = new Set<OpsPostMetricKey>(OPS_POST_FIELDS_ALWAYS);
  for (const s of snapshotOf(row).stages) {
    for (const m of s.metrics ?? []) {
      const f = OPS_POST_FIELD_BY_PLAN_METRIC[m.key];
      if (f) keys.add(f);
    }
  }
  return OPS_POST_METRICS.filter((d) => keys.has(d.key)).map((d) => ({
    key: d.key, label: d.key === 'leads' ? opsFunnelLabels(form)[0] : d.label, unit: d.unit,
  }));
}

/** 用户的经营形态：企业资料里已确认的第一个；没有为 null。 */
export async function userForm(user: Actor): Promise<string | null> {
  return confirmedForms(await profileSnapshot(user, []))[0] ?? null;
}

// —— 写 ——

type Entry = { platform: string; metricsJson: Prisma.JsonValue; source: string; createdAt: Date };

async function currentEntries(db: Tx | typeof prisma, taskId: string): Promise<Map<string, Entry>> {
  const rows = await db.opsPostMetric.findMany({
    where: { taskId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { platform: true, metricsJson: true, source: true, createdAt: true },
  });
  const cur = new Map<string, Entry>();
  for (const r of rows) if (!cur.has(r.platform)) cur.set(r.platform, r);
  return cur;
}

/** 追加一条并重算缓存。调用方负责校验任务归属。 */
export async function appendPostMetric(tx: Tx, args: {
  user: Actor; grantId: string; taskId: string; platform: OpsPlatformKey; metrics: OpsPostMetrics;
  source: OpsMetricSourceKind; recognitionId?: string | null;
}): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsmetric:${args.taskId}`}))`;
  const cur = await currentEntries(tx, args.taskId);
  const prev = (cur.get(args.platform)?.metricsJson as OpsPostMetrics | undefined) ?? {};
  const merged = { ...prev, ...normalizeMetrics(args.metrics) };
  await tx.opsPostMetric.create({
    data: {
      tenantId: args.user.tenantId, userId: args.user.id, grantId: args.grantId, taskId: args.taskId,
      platform: args.platform, metricsJson: merged as Prisma.InputJsonValue, source: args.source,
      recognitionId: args.recognitionId ?? null,
    },
  });
  cur.set(args.platform, { platform: args.platform, metricsJson: merged as Prisma.JsonValue, source: args.source, createdAt: now() });
  const total = totalOf([...cur.values()].map((e) => e.metricsJson as OpsPostMetrics));
  await tx.casefileOrder.update({ where: { id: args.taskId }, data: { opsMetricsJson: (total ?? Prisma.DbNull) as Prisma.InputJsonValue } });
}

const writeSchema = z.object({
  platform: z.enum(OPS_PLATFORMS),
  metrics: postMetricsSchema,
  recognitionId: z.string().min(1).max(40).nullish(),
}).strict();

async function ownTask(user: Actor, grantId: string, taskId: string) {
  const task = await prisma.casefileOrder.findFirst({
    where: { id: taskId, opsGrantId: grantId, userId: user.id }, select: { id: true, date: true, opsStatus: true },
  });
  if (!task) throw new OpsPlanError('没有这条任务', 404, 'OPS_PLAN_TASK_NOT_FOUND');
  return task;
}

export async function writeTaskMetrics(user: Actor, grantId: string, taskId: string, body: unknown): Promise<OpsTaskMetricsView> {
  const row = await userGrant(user, grantId);
  const parsed = writeSchema.safeParse(body ?? {});
  if (!parsed.success) throw new OpsPlanError(parsed.error.issues[0]?.message ?? '参数不合法', 400, 'BAD_REQUEST');
  const metrics = normalizeMetrics(parsed.data.metrics);
  if (!Object.keys(metrics).length) throw new OpsPlanError('至少填一项', 400, 'BAD_REQUEST');
  const task = await ownTask(user, row.id, taskId);
  if (statusOf(task) !== 'published' && task.date > dateKey(now())) {
    throw new OpsPlanError('这条还没发布，发布后再填数据', 409, 'OPS_TASK_NOT_PUBLISHED');
  }
  const recognitionId = parsed.data.recognitionId ?? null;
  if (recognitionId) {
    const rec = await prisma.opsMetricRecognition.findFirst({ where: { id: recognitionId, grantId: row.id, userId: user.id }, select: { id: true } });
    if (!rec) throw new OpsPlanError('没有这次识别', 404, 'OPS_RECOGNITION_NOT_FOUND');
  }
  await prisma.$transaction((tx) => appendPostMetric(tx, {
    user, grantId: row.id, taskId, platform: parsed.data.platform, metrics,
    source: recognitionId ? 'screenshot' : 'manual', recognitionId,
  }));
  return taskMetricsView(user, grantId, taskId);
}

// —— 读 ——

const HISTORY_LIMIT = 20;

export async function taskMetricsView(user: Actor, grantId: string, taskId: string): Promise<OpsTaskMetricsView> {
  const row = await userGrant(user, grantId);
  await ownTask(user, row.id, taskId);
  const rows = await prisma.opsPostMetric.findMany({
    where: { taskId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { platform: true, metricsJson: true, source: true, createdAt: true },
  });
  const byPlatform = new Map<string, typeof rows>();
  for (const r of rows) byPlatform.set(r.platform, [...(byPlatform.get(r.platform) ?? []), r]);
  const platforms = OPS_PLATFORMS.filter((p) => byPlatform.has(p)).map((p) => {
    const list = byPlatform.get(p)!;
    return {
      platform: p as OpsPlatform, label: OPS_PLATFORM_LABELS[p],
      current: list[0].metricsJson as OpsPostMetrics,
      source: list[0].source as OpsMetricSourceKind,
      at: list[0].createdAt.toISOString(),
      history: list.slice(0, HISTORY_LIMIT).map((h) => ({ metrics: h.metricsJson as OpsPostMetrics, source: h.source as OpsMetricSourceKind, at: h.createdAt.toISOString() })),
    };
  });
  return {
    taskId, fields: fieldsFor(row, await userForm(user)), platforms,
    total: totalOf(platforms.map((p) => p.current)),
  };
}

/** 数据页用：每条任务各平台的当前值、来源与最近填写时间。 */
export async function currentByGrant(grantId: string): Promise<Map<string, { platform: OpsPlatform; metrics: OpsPostMetrics; source: OpsMetricSourceKind; at: Date }[]>> {
  const rows = await prisma.opsPostMetric.findMany({
    where: { grantId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { taskId: true, platform: true, metricsJson: true, source: true, createdAt: true },
  });
  const out = new Map<string, { platform: OpsPlatform; metrics: OpsPostMetrics; source: OpsMetricSourceKind; at: Date }[]>();
  for (const r of rows) {
    const list = out.get(r.taskId) ?? [];
    if (list.some((x) => x.platform === r.platform)) continue;
    list.push({ platform: r.platform as OpsPlatform, metrics: r.metricsJson as OpsPostMetrics, source: r.source as OpsMetricSourceKind, at: r.createdAt });
    out.set(r.taskId, list);
  }
  return out;
}

// —— 截图识别 ——

const num = z.number().finite().nullable().optional();
export const recognizeSchema = z.object({
  platform: z.string().max(20).nullable().optional(),
  period: z.string().max(40).nullable().optional(),
  values: z.object({
    plays: num, completionRate: num, interactions: num, engagementRate: num, localShare: num,
    followersGained: num, profileVisits: num, leads: num, followers: num,
  }).partial(),
});
export type RecognizeRaw = z.infer<typeof recognizeSchema>;
export type RecognizeModel = (args: { system: string; user: string; image: { mediaType: string; base64: string } }) => Promise<{ data: RecognizeRaw | null; attempts: number; live: boolean }>;

const defaultRecognizeModel: RecognizeModel = (args) => structuredMetered(recognizeSchema, {
  system: args.system, user: args.user, maxChars: 2000, maxTokens: 600, allowAux: false, images: [args.image],
});
let recognizeModel: RecognizeModel = defaultRecognizeModel;
/** 测试用：替换识别模型。传 null 恢复。 */
export function __setOpsRecognizeModelForTest(fn: RecognizeModel | null): void { recognizeModel = fn ?? defaultRecognizeModel; }

/** 模型读出的值按单位核一遍：比例必须 0–100，计数必须是非负整数；不合格的当没读出。 */
export function cleanRecognized(raw: RecognizeRaw): OpsMetricRecognition['fields'] {
  const keys: (OpsPostMetricKey | 'followers')[] = [...OPS_POST_METRICS.map((d) => d.key), 'followers'];
  return keys.map((key) => {
    const v = raw.values?.[key];
    const def = key === 'followers' ? { label: '粉丝', kind: 'count' } : DEF.get(key)!;
    let value: number | null = typeof v === 'number' && Number.isFinite(v) ? v : null;
    if (value != null && def.kind === 'rate' && (value < 0 || value > 100)) value = null;
    if (value != null && def.kind === 'count' && (value < 0 || !Number.isInteger(value))) value = null;
    return { key, label: def.label, value };
  });
}

async function reserveRecognize(grantId: string): Promise<void> {
  const today = dateKey(now());
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`opsrecognize:${grantId}`}))`;
    const g = await tx.opsPlanGrant.findUnique({ where: { id: grantId }, select: { recognizeDate: true, recognizeCount: true } });
    const count = g?.recognizeDate === today ? g.recognizeCount : 0;
    if (count >= OPS_RECOGNIZE_DAILY_LIMIT) throw new OpsPlanError('今天识别截图的次数用完了，可以直接填', 429, 'RECOGNIZE_DAILY_LIMIT');
    await tx.opsPlanGrant.update({ where: { id: grantId }, data: { recognizeDate: today, recognizeCount: count + 1 } });
  });
}

export async function recognizeScreenshot(user: Actor, grantId: string, args: { buf: Buffer; taskId?: string | null }): Promise<OpsMetricRecognition> {
  const row = await userGrant(user, grantId);
  if (row.status !== 'active') throw new OpsPlanError('这份方案已撤销', 409, 'OPS_PLAN_REVOKED');
  if (args.taskId) await ownTask(user, row.id, args.taskId);
  // 生产没配对象存储时不落内存（会丢），和聊天图片同一口径。
  if (process.env.NODE_ENV === 'production' && !chatImageStorageReady()) throw new OpsPlanError('图片存储未配置，请直接填写', 503, 'STORAGE_UNAVAILABLE');
  let image;
  try {
    image = await normalizeUploadedImage(args.buf, { accept: ['jpg', 'png', 'webp', 'gif'], maxBytes: 10 * 1024 * 1024 });
  } catch (e) {
    if (e instanceof ImageNormalizeError) throw new OpsPlanError(e.message, e.statusCode === 413 ? 413 : 400, 'BAD_IMAGE');
    throw new OpsPlanError('不是能识别的图片', 400, 'BAD_IMAGE');
  }
  await reserveRecognize(row.id);
  const form = await userForm(user);
  const labels = opsFunnelLabels(form);
  const out = await recognizeModel({
    system: loadOpsPrompt('ops-plan-metrics-recognize.md'),
    user: `这是用户上传的短视频平台后台数据截图。第一步线索在这个用户这里叫「${labels[0]}」。请按要求读出数字。`,
    image: { mediaType: image.mime, base64: image.buf.toString('base64') },
  });
  if (!out.live) throw new OpsPlanError('识别暂时不可用，请直接填写', 503, 'AI_UNAVAILABLE');
  const fields = out.data ? cleanRecognized(out.data) : null;
  const readCount = fields ? fields.filter((f) => f.value != null).length : 0;
  if (!fields || !readCount) throw new OpsPlanError('这张图没读出数字，请换一张或直接填', 502, 'OPS_METRICS_UNREADABLE');
  const platform = out.data!.platform && (OPS_PLATFORMS as readonly string[]).includes(out.data!.platform) && out.data!.platform !== 'other'
    ? out.data!.platform as OpsPlatform : null;
  const key = `${env.ossKeyPrefix ? env.ossKeyPrefix + '/' : ''}opsmetric/${user.tenantId}/${randomUUID()}.${image.ext}`;
  await putPrivateImage(key, image.buf, image.mime);
  const rec = await prisma.opsMetricRecognition.create({
    data: {
      tenantId: user.tenantId, userId: user.id, grantId: row.id, taskId: args.taskId ?? null, imageKey: key,
      platform, period: out.data!.period ?? null, fieldsJson: fields as unknown as Prisma.InputJsonValue,
    },
  });
  return {
    recognitionId: rec.id, platform, period: out.data!.period ?? null,
    fields: fields.map((f) => (f.key === 'leads' ? { ...f, label: labels[0] } : f)), readCount,
  };
}
