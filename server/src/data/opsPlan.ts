// 运营方案第二段的叫法与任务文字（唯一真相源）。key 与声量AI ops-plan-system-design.md §12.1 一致，
// 叫法照画板（Diagnose 的配比条、Kickoff 的第 1 周）。改文字只改这里。
import type { OpsContentType } from '../../../shared/contracts';

/** 配比五格，顺序固定（取整时余数相同按这个顺序）。 */
export const OPS_CONTENT_TYPES: { key: OpsContentType; label: string }[] = [
  { key: 'persona', label: '人设' },
  { key: 'knowledge', label: '干货' },
  { key: 'story', label: '剧情' },
  { key: 'seeding', label: '种草' },
  { key: 'ad', label: '广告' },
];

export const OPS_CONTENT_KEYS: OpsContentType[] = OPS_CONTENT_TYPES.map((t) => t.key);

export function opsContentLabel(key: string): string {
  return OPS_CONTENT_TYPES.find((t) => t.key === key)?.label ?? key;
}

/** 方案任务在案卷里的写法：fromAgent / tag / text。 */
export const OPS_ORDER_FROM = '运营方案';
export const opsOrderTag = (type: OpsContentType) => `运营方案 · ${opsContentLabel(type)}`;
export const opsOrderText = (stageName: string, type: OpsContentType) => `${stageName} · ${opsContentLabel(type)}`;

/** 没有进行中的案卷时按方案建的那份：来源标明是方案。 */
export const OPS_CASEFILE_SOURCE = '运营方案';

/** Kickoff：第 1 天准备素材、第 3 天发第一条 → 第一个阶段前留 2 天。阶段不足 3 天时不留。 */
export const OPS_PREP_DAYS = 2;

/** 诊断结论没有真实依据时的叫法（画板没画，契约第 9 节第 3 条）。前端显示用，服务端只给 kind。 */
export const OPS_GENERAL_BASIS_LABEL = '按行业一般情况';

// —— 第三段：素材、成片形式、任务状态（docs/OPS_PLAN_SEGMENT3_CONTRACT.md §1、§4） ——

/** 要不要你实拍素材：照 Plan 画板「素材」一栏按类型定。 */
export const OPS_MATERIAL_BY_TYPE: Record<OpsContentType, 'shoot' | 'ai'> = {
  persona: 'shoot', knowledge: 'shoot', story: 'ai', seeding: 'shoot', ad: 'ai',
};
export const OPS_MATERIAL_LABEL: Record<'shoot' | 'ai', string> = { shoot: '需要你拍摄', ai: 'Agent 制作' };

/** 成片形式：照 Plan 画板，平台由声量AI 定、这里不写。 */
export const OPS_DURATION_BY_TYPE: Record<OpsContentType, number> = { persona: 30, knowledge: 25, story: 15, seeding: 30, ad: 20 };
export const OPS_FORM = '竖屏视频';
export const opsFormatText = (t: OpsContentType) => `${OPS_DURATION_BY_TYPE[t]} 秒${OPS_FORM}`;

/** 不用拍的内容，素材一栏照 Plan 画板原话。 */
export const OPS_AI_MATERIAL_HINT: Partial<Record<OpsContentType, string>> = {
  story: 'Agent 用 AI 生成画面，使用企业的固定形象',
  ad: 'Agent 用店里已有素材和活动海报剪辑',
};

/** 计划发布时间：画板默认 19:00（北京时间），方案快照里没有这一项。 */
export const OPS_PUBLISH_HOUR = 19;

/** 任务状态（声量AI 制作回执 §14.4 推动）。 */
export const OPS_TASK_STATUSES = ['scheduled', 'making', 'review', 'approved', 'published', 'returned', 'failed'] as const;
export type OpsTaskStatusKey = typeof OPS_TASK_STATUSES[number];
export const OPS_STATUS_LABELS: Record<OpsTaskStatusKey, string> = {
  scheduled: '已排期', making: 'Agent 制作中', review: '待确认', approved: '待发布', published: '已发布', returned: '已退回', failed: '制作失败',
};
/** 需要拍、还没开始制作时的叫法（画板「待上传素材」）。 */
export const OPS_AWAITING_MATERIAL_LABEL = '待上传素材';
/** 还没开始制作：可以出 / 改选题、可以顺延。 */
export const OPS_OPEN_STATUSES: OpsTaskStatusKey[] = ['scheduled', 'returned'];

/** 回执事件 → 任务状态（声量AI ops-plan-system-design.md §14.4）。 */
export const OPS_RECEIPT_EVENTS = ['production_started', 'produced', 'approved', 'returned', 'published', 'production_failed'] as const;
export type OpsReceiptEvent = typeof OPS_RECEIPT_EVENTS[number];
export const OPS_STATUS_BY_EVENT: Record<OpsReceiptEvent, OpsTaskStatusKey> = {
  production_started: 'making', produced: 'review', approved: 'approved', returned: 'returned', published: 'published', production_failed: 'failed',
};

/** 没传素材顺延：截止时间 = 发布日前一天北京时间 20:00。 */
export const OPS_SHOOT_DEADLINE_HOUR = 20;

/** 周复盘对照用的指标叫法（key 与声量AI §12 一致）。 */
export const OPS_METRIC_LABELS: Record<string, string> = {
  plays: '播放', completion_rate: '完播率', engagement_rate: '互动率', followers: '粉丝', local_play_share: '同城播放占比',
  profile_visits: '主页访问', leads: '线索', consults: '咨询', deals: '成交',
};

/** 选题、周复盘每份开通每天最多调几次模型。 */
export const OPS_MODEL_DAILY_LIMIT = 5;
